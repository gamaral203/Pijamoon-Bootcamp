/**
 * enriquecer-catalogo.mjs — enriquecimento do catálogo com o Amazon Bedrock.
 *
 * Para cada produto, manda ao modelo a FOTO e a DESCRIÇÃO e pede os atributos
 * que dão para ser vistos ou lidos (peças, cor, estampa, manga, comprimento,
 * uso indicado). O modelo também diz de onde tirou cada um (foto ou descrição).
 *
 * O resultado NÃO entra direto no catálogo: vai para
 * infra/dados/enriquecimento-proposto.json, uma pessoa revisa e só então os
 * atributos aprovados viram o campo "atributos" do produtos.json. Atributo
 * inventado vira resposta errada citando a loja (busca, chatbot, assistentes).
 *
 * Roda à mão, fora do deploy (custa centavos):
 *   node infra/scripts/enriquecer-catalogo.mjs --profile desafio
 *
 * Usa o AWS CLI (bedrock-runtime converse), sem dependência nova no projeto.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CATALOGO = path.join(RAIZ, "infra", "dados", "produtos.json");
const SAIDA = path.join(RAIZ, "infra", "dados", "enriquecimento-proposto.json");
const MODELO = "amazon.nova-lite-v1:0"; // lê imagem; o Claude no Bedrock exige um formulário que a conta da academia não tem
const perfil = process.argv.includes("--profile") ? process.argv[process.argv.indexOf("--profile") + 1] : undefined;

const INSTRUCOES = `Você ajuda a montar a ficha técnica de pijamas de uma loja online.
Recebe a FOTO e a DESCRIÇÃO de um produto e preenche os atributos pela ferramenta "ficha_tecnica".

Regras:
- Use só o que está VISÍVEL na foto ou ESCRITO na descrição. Nunca deduza tecido, composição, medidas, origem ou cuidados de lavagem.
- Se não tiver certeza de um atributo, deixe-o vazio ("") e explique em "duvidas".
- Para cada atributo preenchido, diga a fonte: "descricao", "foto" ou "ambas".
- Escreva em português do Brasil, em minúsculas, curto e objetivo (sem adjetivos de marketing).
- "usoIndicado" só se a descrição disser (ex.: "noites quentes", "noites frias").`;

const FERRAMENTA = {
  toolSpec: {
    name: "ficha_tecnica",
    description: "Atributos objetivos do pijama, tirados da foto e da descrição.",
    inputSchema: {
      json: {
        type: "object",
        properties: {
          pecas: { type: "string", description: 'ex.: "camisa de botão e calça comprida"' },
          cor: { type: "string", description: "cor ou cores principais" },
          estampa: { type: "string", description: 'ex.: "margaridas brancas"; "lisa" se não tiver' },
          manga: { type: "string", description: 'ex.: "alcinha", "regata", "manga curta"' },
          comprimento: { type: "string", description: 'parte de baixo ou da camisola: "short", "calça comprida", "curta"' },
          usoIndicado: { type: "string", description: "só se a descrição disser" },
          fontes: {
            type: "object",
            description: 'para cada atributo preenchido: "descricao", "foto" ou "ambas"',
            additionalProperties: { type: "string" },
          },
          duvidas: { type: "string", description: "o que ficou incerto, ou vazio" },
        },
        required: ["pecas", "cor", "estampa", "manga", "comprimento", "usoIndicado", "fontes", "duvidas"],
      },
    },
  },
};

function perguntarAoBedrock(produto) {
  const foto = fs.readFileSync(path.join(RAIZ, "site", produto.imagem)).toString("base64");
  const entrada = {
    modelId: MODELO,
    system: [{ text: INSTRUCOES }],
    messages: [
      {
        role: "user",
        content: [
          { image: { format: "jpeg", source: { bytes: foto } } },
          { text: `Produto: ${produto.nome}\nCategoria na loja: ${produto.categoria}\nDescrição: ${produto.descricao}` },
        ],
      },
    ],
    toolConfig: { tools: [FERRAMENTA], toolChoice: { tool: { name: "ficha_tecnica" } } },
    inferenceConfig: { maxTokens: 600, temperature: 0 },
  };
  // a foto vai num arquivo: na linha de comando ela passaria do limite de tamanho
  const arquivo = path.join(os.tmpdir(), `enriquecer-${produto.id}.json`);
  // só ASCII (acentos como \\u00e7): o AWS CLI no Windows lê o arquivo na codificação do sistema
  fs.writeFileSync(arquivo, JSON.stringify(entrada).replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`));
  try {
    const args = ["bedrock-runtime", "converse", "--region", "us-east-1", "--cli-input-json", `file://${arquivo}`, "--output", "json"];
    if (perfil) args.push("--profile", perfil);
    const resposta = JSON.parse(execFileSync("aws", args, {
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      // a resposta em UTF-8 (no Windows, o CLI usaria a codificação do sistema e estragaria os acentos)
      env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
    }));
    const uso = resposta.output.message.content.find((c) => c.toolUse)?.toolUse;
    if (!uso) throw new Error("o modelo não usou a ferramenta");
    return { ...uso.input, tokens: resposta.usage };
  } finally {
    fs.rmSync(arquivo, { force: true });
  }
}

const produtos = JSON.parse(fs.readFileSync(CATALOGO, "utf8"));
const propostas = {};
let tokensEntrada = 0;
let tokensSaida = 0;
for (const produto of produtos) {
  process.stdout.write(`${produto.id}... `);
  const { tokens, ...proposta } = perguntarAoBedrock(produto);
  propostas[produto.id] = proposta;
  tokensEntrada += tokens.inputTokens;
  tokensSaida += tokens.outputTokens;
  console.log("ok");
}

fs.writeFileSync(
  SAIDA,
  JSON.stringify(
    {
      gerado: new Date().toISOString().slice(0, 10),
      modelo: MODELO,
      tokens: { entrada: tokensEntrada, saida: tokensSaida },
      aviso: "Proposta do Bedrock para revisão humana. Só os atributos aprovados entram em produtos.json (campo atributos).",
      produtos: propostas,
    },
    null,
    2,
  ) + "\n",
);
console.log(`\nProposta em ${path.relative(RAIZ, SAIDA)} (${tokensEntrada} tokens de entrada, ${tokensSaida} de saída).`);
