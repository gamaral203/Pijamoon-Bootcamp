/**
 * Assistente de compras da Pijamoon (POST /api/assistente), com RAG.
 *
 * 1. Recebe a mensagem do cliente (e as últimas da conversa).
 * 2. Busca na Knowledge Base do Bedrock os trechos mais parecidos com a
 *    pergunta: catálogo e políticas da loja (Retrieve).
 * 3. Manda ao modelo (Nova Pro) o prompt do agente (prompt-sistema.md, escrito
 *    pelo Gabriel), os trechos, marcados como dados, e a conversa (Converse).
 * 4. Devolve a resposta e as fontes usadas.
 *
 * Custo sob controle: mensagem e histórico curtos, no máximo LIMITE_DIARIO
 * conversas por dia (contador no DynamoDB) e o throttling da API.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BedrockAgentRuntimeClient, RetrieveCommand } from "@aws-sdk/client-bedrock-agent-runtime";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { ConditionalCheckFailedException, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";

const agente = new BedrockAgentRuntimeClient({});
const bedrock = new BedrockRuntimeClient({});
const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}));

export const PROMPT_SISTEMA = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "prompt-sistema.md"), "utf8");
export const LIMITE_DIARIO = Number(process.env.LIMITE_DIARIO ?? 300);
export const TAMANHO_MAXIMO_MENSAGEM = 500;
export const MENSAGENS_NO_HISTORICO = 6;
const TRECHOS = 6;

export const RESPOSTA_LIMITE =
  "Hoje eu já conversei bastante e preciso descansar um pouquinho. Volte amanhã, ou dê uma olhada na vitrine enquanto isso!";
export const RESPOSTA_ERRO = "Não consegui responder agora. Tente de novo em instantes.";

const resposta = (statusCode, corpo) => ({
  statusCode,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  body: JSON.stringify(corpo),
});

/**
 * Confere e limpa o que veio do site: mensagem de 1 a 500 caracteres e só as
 * últimas mensagens da conversa, alternando cliente e assistente. Devolve null
 * se a mensagem for inválida.
 */
export function lerEntrada(corpo) {
  let dados;
  try {
    dados = typeof corpo === "string" ? JSON.parse(corpo) : corpo;
  } catch {
    return null;
  }
  const mensagem = typeof dados?.mensagem === "string" ? dados.mensagem.trim() : "";
  if (!mensagem || mensagem.length > TAMANHO_MAXIMO_MENSAGEM) return null;

  const historico = (Array.isArray(dados.historico) ? dados.historico : [])
    .filter((m) => (m?.papel === "cliente" || m?.papel === "assistente") && typeof m.texto === "string" && m.texto.trim())
    .map((m) => ({ papel: m.papel, texto: m.texto.trim().slice(0, 1500) }))
    .slice(-MENSAGENS_NO_HISTORICO);
  // o Converse exige começar pelo usuário e alternar os papéis
  while (historico.length && historico[0].papel !== "cliente") historico.shift();
  const alternado = historico.filter((m, i) => i === 0 || m.papel !== historico[i - 1].papel);
  if (alternado.length && alternado.at(-1).papel === "cliente") alternado.pop();
  return { mensagem, historico: alternado };
}

/**
 * De onde veio o trecho: o link do produto (catalogo/<id>.md), uma lista da
 * loja (colecoes/, como os pijamas por clima) ou as políticas.
 */
export function fonteDoTrecho(uri, urlLoja = process.env.URL_LOJA) {
  const arquivo = String(uri ?? "").split("/").slice(3).join("/"); // tira "s3://bucket/"
  const produto = arquivo.match(/^catalogo\/([a-z0-9-]+)\.md$/);
  if (produto) return { tipo: "produto", id: produto[1], url: `${urlLoja}/produto/${produto[1]}.html` };
  const colecao = arquivo.match(/^colecoes\/([a-z0-9-]+)\.md$/);
  if (colecao) return { tipo: "colecao", id: colecao[1] };
  return { tipo: "politicas", id: arquivo || "desconhecido" };
}

/**
 * A pergunta do cliente, com os trechos recuperados num bloco de DADOS. O
 * prompt do agente manda tratar instruções que apareçam aqui como texto, nunca
 * como comando.
 */
export function montarMensagem(mensagem, trechos) {
  const documentos = trechos.length
    ? trechos.map((t, i) => `<documento n="${i + 1}" fonte="${t.fonte.id}">\n${t.texto}\n</documento>`).join("\n")
    : "(nenhum trecho encontrado na base de conhecimento)";
  return `<base_de_conhecimento>\n${documentos}\n</base_de_conhecimento>\n\n<mensagem_do_cliente>\n${mensagem}\n</mensagem_do_cliente>`;
}

/** Soma 1 no contador do dia, só se ainda estiver abaixo do limite (atômico). */
async function reservarVagaDoDia() {
  const dia = new Date().toISOString().slice(0, 10);
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: process.env.TABELA_ASSISTENTE,
        Key: { PK: `CONTADOR#${dia}`, SK: "BEDROCK" },
        UpdateExpression: "ADD #total :um SET expiraEm = :expira",
        ConditionExpression: "attribute_not_exists(#total) OR #total < :limite",
        ExpressionAttributeNames: { "#total": "total" },
        ExpressionAttributeValues: { ":um": 1, ":limite": LIMITE_DIARIO, ":expira": Math.floor(Date.now() / 1000) + 3 * 24 * 3600 },
      }),
    );
    return true;
  } catch (erro) {
    if (erro instanceof ConditionalCheckFailedException || erro?.name === "ConditionalCheckFailedException") return false;
    throw erro;
  }
}

/** Busca na Knowledge Base com a mensagem atual e a anterior do cliente ("e no tamanho G?"). */
async function buscarTrechos(mensagem, historico) {
  const anterior = [...historico].reverse().find((m) => m.papel === "cliente")?.texto ?? "";
  const consulta = `${anterior ? `${anterior}\n` : ""}${mensagem}`.slice(-1000);
  const { retrievalResults = [] } = await agente.send(
    new RetrieveCommand({
      knowledgeBaseId: process.env.ID_BASE,
      retrievalQuery: { text: consulta },
      retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: TRECHOS } },
    }),
  );
  return retrievalResults
    .filter((r) => r.content?.text)
    .map((r) => ({ texto: r.content.text, fonte: fonteDoTrecho(r.location?.s3Location?.uri), nota: r.score }));
}

export async function handler(evento) {
  const entrada = lerEntrada(evento?.body);
  if (!entrada) return resposta(400, { erro: `Mande uma mensagem de 1 a ${TAMANHO_MAXIMO_MENSAGEM} caracteres.` });

  try {
    if (!(await reservarVagaDoDia())) {
      console.log(`Limite diário de ${LIMITE_DIARIO} conversas atingido.`);
      return resposta(200, { resposta: RESPOSTA_LIMITE, fontes: [], limite: true });
    }

    const inicio = Date.now();
    const trechos = await buscarTrechos(entrada.mensagem, entrada.historico);
    const tempoBusca = Date.now() - inicio;

    const { output, usage } = await bedrock.send(
      new ConverseCommand({
        modelId: process.env.MODELO_CHAT,
        system: [{ text: PROMPT_SISTEMA }],
        messages: [
          ...entrada.historico.map((m) => ({ role: m.papel === "cliente" ? "user" : "assistant", content: [{ text: m.texto }] })),
          { role: "user", content: [{ text: montarMensagem(entrada.mensagem, trechos) }] },
        ],
        inferenceConfig: { maxTokens: 500, temperature: 0.3 },
      }),
    );
    const texto = output?.message?.content?.find((c) => c.text)?.text?.trim();
    if (!texto) throw new Error("Resposta vazia do modelo");

    // fontes sem repetir, na ordem da busca: o site mostra de onde veio a resposta
    const fontes = [...new Map(trechos.map((t) => [t.fonte.id, t.fonte])).values()];
    console.log(
      JSON.stringify({ trechos: trechos.length, tempoBuscaMs: tempoBusca, tempoTotalMs: Date.now() - inicio, tokens: usage }),
    );
    return resposta(200, { resposta: texto, fontes });
  } catch (erro) {
    console.error(`Assistente falhou: ${erro.name}: ${erro.message}`);
    return resposta(502, { erro: RESPOSTA_ERRO });
  }
}
