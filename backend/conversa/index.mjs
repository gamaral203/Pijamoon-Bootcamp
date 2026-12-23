/**
 * Lambda da conversa com a consultora: GET e PUT /api/assistente/conversa.
 *
 * Guarda no servidor a conversa do cliente LOGADO com a consultora virtual,
 * para ela ser só dele: volta em qualquer aparelho em que ele entrar, e nada
 * fica no navegador depois que ele sai da conta. Quem é o cliente vem do
 * token do Cognito (claim "sub"): cada um só lê e grava a própria conversa.
 *
 * Visitante (sem login) não passa por aqui: a conversa dele fica só na aba
 * do navegador e some quando ela fecha.
 *
 * A validação é de FORMATO: papel ("cliente" ou "assistente"), texto e
 * limites de tamanho. Só esses dois campos entram na tabela.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient());

/** 30 mensagens: o mesmo que o site mostra. Texto até 4.000 caracteres (as respostas têm poucas frases). */
export const LIMITES = { mensagens: 30, textoMax: 4000 };
/** A conversa some sozinha depois de 30 dias sem mensagem nova (TTL do DynamoDB). */
const DIAS_PARA_EXPIRAR = 30;

const resposta = (statusCode, corpo) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(corpo),
});

/** Confere o formato das mensagens. Devolve { erro } ou { mensagens } já limpas. */
export function validarMensagens(mensagens) {
  if (!Array.isArray(mensagens)) return { erro: "mensagens precisa ser uma lista." };
  if (mensagens.length > LIMITES.mensagens) return { erro: `A conversa guarda no máximo ${LIMITES.mensagens} mensagens.` };
  for (const m of mensagens) {
    if (m?.papel !== "cliente" && m?.papel !== "assistente") return { erro: 'Cada mensagem precisa de papel "cliente" ou "assistente".' };
    if (typeof m.texto !== "string" || m.texto.length === 0 || m.texto.length > LIMITES.textoMax) {
      return { erro: `Cada mensagem precisa de um texto de 1 a ${LIMITES.textoMax} caracteres.` };
    }
  }
  return { mensagens: mensagens.map(({ papel, texto }) => ({ papel, texto })) };
}

export const handler = async (evento) => {
  const clienteId = evento?.requestContext?.authorizer?.jwt?.claims?.sub;
  if (!clienteId) return resposta(401, { erro: "Faça login para guardar a conversa." });

  const chave = { PK: `CLIENTE#${clienteId}`, SK: "CONVERSA" };
  const metodo = evento.requestContext?.http?.method;

  if (metodo === "GET") {
    const { Item } = await dynamo.send(new GetCommand({ TableName: process.env.TABELA_CONVERSAS, Key: chave }));
    return resposta(200, { mensagens: Item?.mensagens ?? [], atualizadoEm: Item?.atualizadoEm ?? null });
  }

  if (metodo === "PUT") {
    let corpo;
    try {
      corpo = JSON.parse(evento.body ?? "");
    } catch {
      return resposta(400, { erro: "O corpo precisa ser um JSON válido." });
    }
    const { erro, mensagens } = validarMensagens(corpo?.mensagens);
    if (erro) return resposta(400, { erro });

    const atualizadoEm = new Date().toISOString();
    await dynamo.send(
      new PutCommand({
        TableName: process.env.TABELA_CONVERSAS,
        Item: { ...chave, mensagens, atualizadoEm, expiraEm: Math.floor(Date.now() / 1000) + DIAS_PARA_EXPIRAR * 24 * 3600 },
      }),
    );
    return resposta(200, { mensagens, atualizadoEm });
  }

  return resposta(405, { erro: "Método não permitido." });
};
