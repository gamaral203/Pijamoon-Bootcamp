/**
 * Lambda da busca semântica: GET /api/products/search?q=...
 *
 * A busca comum procura PALAVRAS ("pijama" acha "pijama"). A semântica
 * procura SIGNIFICADO ("algo fresquinho pro verão" acha a camisola de
 * alcinha), usando embeddings do Amazon Titan v2 (Bedrock): cada texto vira uma lista de
 * números (um ponto num "mapa de significados"), e textos parecidos ficam
 * perto um do outro. Buscar é achar os produtos mais perto da pergunta.
 *
 * Sem banco vetorial: com uma dezena de produtos, os vetores cabem na
 * memória da Lambda e a comparação (similaridade de cosseno) leva
 * microssegundos.
 *
 * Cuidados com custo, tempo e falha:
 * - o vetor de cada produto é calculado UMA vez e guardado no DynamoDB
 *   (chave = produto + hash do texto): só um produto novo ou com texto
 *   alterado vai ao Bedrock;
 * - perguntas repetidas também ficam guardadas (memória + DynamoDB, 30 dias):
 *   não gastam de novo, nem depois que a Lambda reinicia;
 * - o Bedrock fica na mesma região da Lambda e usa a permissão da própria
 *   função (IAM): não há chave para guardar nem chamada pela internet. Antes
 *   (com a OpenAI), a primeira busca levava ~5 s: ler a chave no SSM + ir à
 *   OpenAI pela internet;
 * - no máximo LIMITE_DIARIO buscas novas por dia no Bedrock (contador no DynamoDB);
 * - Bedrock fora do ar ou limite atingido: busca comum por palavras.
 *   A loja nunca quebra por causa da busca.
 */
import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  BatchGetCommand,
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient());
const bedrock = new BedrockRuntimeClient();

export const MODELO = process.env.MODELO_EMBEDDING ?? "amazon.titan-embed-text-v2:0";
/** Tamanho do vetor do Titan v2 (aceita 256, 512 ou 1024). */
export const DIMENSOES = 1024;
export const LIMITE_DIARIO = Number(process.env.LIMITE_DIARIO ?? 500);

/* ------------------------------------------------------------------ */
/* Estado em memória (sobrevive entre invocações do mesmo ambiente)    */
/* ------------------------------------------------------------------ */
let catalogo = { produtos: null, vetores: null, expiraEm: 0 };
const cachePerguntas = new Map(); // pergunta normalizada → vetor
const vetoresPorChave = new Map(); // "id|hash do texto" → vetor (não some quando o catálogo recarrega)

/** Por quanto tempo uma pergunta fica guardada no DynamoDB. */
const DIAS_PERGUNTA_GUARDADA = 30;

/** Hash curto de um texto: muda o texto (ou o modelo), muda a chave. */
export const hashDe = (texto) => createHash("sha256").update(`${MODELO}|${texto}`).digest("hex").slice(0, 16);

/**
 * Vetor ↔ binário: 1024 números viram 4 KB (Float32), em vez de ~20 KB como
 * lista de números do DynamoDB.
 */
export const vetorParaBinario = (vetor) => new Uint8Array(new Float32Array(vetor).buffer);
export const binarioParaVetor = (binario) => Array.from(new Float32Array(Uint8Array.from(binario).buffer));

/** Tira acentos e maiúsculas: "Verão" e "verao" viram a mesma coisa. */
export const normalizar = (texto) =>
  String(texto ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/** Como cada campo da ficha técnica aparece no texto do produto. */
const NOMES_DOS_ATRIBUTOS = { pecas: "Peças", manga: "Manga", comprimento: "Comprimento", cor: "Cor", estampa: "Estampa", detalhes: "Detalhes" };

/**
 * O texto de cada produto que vira vetor: nome, categoria, descrição, o
 * "indicado para" (calor/frio, ocasião, estilo) e a ficha técnica (peças,
 * manga, comprimento, cor, estampa). O "indicado para" existe para a busca:
 * as descrições falam de temperatura de forma parecida, e sem o contexto
 * explícito "calor" e "frio" ficavam perto dos mesmos produtos. A ficha faz
 * "manga longa" ou "short" acharem o produto mesmo quando a descrição não
 * usa essas palavras.
 */
export const textoDoProduto = (p) => {
  const ficha = Object.entries(NOMES_DOS_ATRIBUTOS)
    .filter(([campo]) => p.atributos?.[campo])
    .map(([campo, nome]) => `${nome}: ${p.atributos[campo]}.`)
    .join(" ");
  return `${p.nome}. Categoria: ${p.categoria}. ${p.descricao ?? ""} Indicado para: ${p.indicadoPara ?? ""}.${ficha ? " " + ficha : ""}`;
};

/**
 * Busca HÍBRIDA: a nota de cada produto é a similaridade semântica (o
 * significado) mais um bônus pelas palavras da pergunta que aparecem no texto
 * dele. Com uma palavra só ("calor"), as notas semânticas ficam muito
 * próximas entre si; aí o bônus decide ("calor" está no "indicado para" dos
 * pijamas de verão, e não no de inverno). Em frases sem palavra em comum
 * ("presente pra minha namorada"), quem resolve é a parte semântica.
 */
export const BONUS_POR_PALAVRAS = 0.1;

/** Palavras que não ajudam a separar um produto do outro. */
const PALAVRAS_VAZIAS = new Set(["algo", "para", "pra", "pro", "com", "uma", "que", "quero", "minha", "meu", "dos", "das", "pijama", "pijamas"]);

/** As palavras que contam na pergunta: sem acento, com 3+ letras e sem as vazias. */
export const palavrasDaPergunta = (pergunta) =>
  normalizar(pergunta).split(/[^a-z0-9]+/).filter((p) => p.length >= 3 && !PALAVRAS_VAZIAS.has(p));

/**
 * Fração das palavras da pergunta que aparecem no produto. Compara o começo
 * da palavra (até 5 letras), então "fresquinho" casa com "fresquinha" e
 * "flores" com "flores".
 */
export function fracaoDePalavras(produto, palavras) {
  if (palavras.length === 0) return 0;
  const termos = normalizar(textoDoProduto(produto)).split(/[^a-z0-9]+/);
  const acertos = palavras.filter((palavra) => {
    const raiz = palavra.slice(0, 5);
    return termos.some((termo) => termo.startsWith(raiz));
  }).length;
  return acertos / palavras.length;
}

export function cosseno(a, b) {
  let produto = 0;
  let normaA = 0;
  let normaB = 0;
  for (let i = 0; i < a.length; i++) {
    produto += a[i] * b[i];
    normaA += a[i] * a[i];
    normaB += b[i] * b[i];
  }
  return produto / (Math.sqrt(normaA) * Math.sqrt(normaB));
}

/**
 * Transforma textos em vetores com o Titan v2. O modelo recebe um texto por
 * chamada, então os textos vão em paralelo. "normalize" deixa todo vetor com
 * tamanho 1 (o cosseno continua funcionando igual).
 */
async function gerarVetores(textos) {
  return Promise.all(
    textos.map(async (texto) => {
      const r = await bedrock.send(
        new InvokeModelCommand({
          modelId: MODELO,
          contentType: "application/json",
          accept: "application/json",
          body: JSON.stringify({ inputText: texto, dimensions: DIMENSOES, normalize: true }),
        }),
        { abortSignal: AbortSignal.timeout(5000) },
      );
      return JSON.parse(new TextDecoder().decode(r.body)).embedding;
    }),
  );
}

async function carregarCatalogo() {
  if (catalogo.produtos && Date.now() < catalogo.expiraEm) return catalogo;
  const { Items = [] } = await dynamo.send(
    new QueryCommand({
      TableName: process.env.TABELA_PRODUTOS,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :catalogo",
      ExpressionAttributeValues: { ":catalogo": "CATALOG" },
    }),
  );
  catalogo = { produtos: Items, vetores: null, expiraEm: Date.now() + 10 * 60_000 };
  return catalogo;
}

/** Reserva uma busca no limite do dia (contador atômico, como o do Bedrock). */
async function reservarBuscaDoDia() {
  const dia = new Date().toISOString().slice(0, 10);
  try {
    await dynamo.send(
      new UpdateCommand({
        TableName: process.env.TABELA_BUSCA,
        Key: { PK: `CONTADOR#${dia}`, SK: "BEDROCK" },
        // "total" é palavra reservada do DynamoDB: entra pelo apelido #total
        UpdateExpression: "ADD #total :um SET expiraEm = :expira",
        ConditionExpression: "attribute_not_exists(#total) OR #total < :limite",
        ExpressionAttributeNames: { "#total": "total" },
        ExpressionAttributeValues: { ":um": 1, ":limite": LIMITE_DIARIO, ":expira": Math.floor(Date.now() / 1000) + 3 * 86400 },
      }),
    );
    return true;
  } catch (erro) {
    if (erro?.name === "ConditionalCheckFailedException") return false;
    throw erro;
  }
}

/** Busca comum (sem o Bedrock): só as palavras da pergunta que aparecem no produto. */
export function buscarPorPalavras(produtos, pergunta) {
  const palavras = palavrasDaPergunta(pergunta);
  return produtos
    .map((p) => ({ id: p.id, pontuacao: fracaoDePalavras(p, palavras) }))
    .filter((r) => r.pontuacao > 0)
    .sort((a, b) => b.pontuacao - a.pontuacao);
}

/**
 * Fica com os produtos realmente parecidos: acima de um mínimo e perto do
 * melhor resultado (senão, toda busca devolveria o catálogo inteiro).
 *
 * Os números vieram de buscas reais com o catálogo da loja e o Titan v2
 * (21/12/2026). As notas do Titan ficam mais espalhadas que as da OpenAI, então
 * a folga é proporcional ao melhor (80% dele), e não fixa: "pijama para o
 * frio" (0,595 / 0,529 / 0,520 e depois 0,400) traz os 3 pijamas de calça, e
 * "camisola" (0,458 e depois 0,263) traz só a camisola. O mínimo (0,18) deixa
 * de fora o que nada no catálogo tem, como "manga longa" (melhor nota 0,169),
 * e ainda aceita buscas de uma palavra só, que têm notas baixas ("calor": 0,208).
 */
export const CORTE = { minimo: 0.18, proporcaoDoMelhor: 0.8 };

export function escolherResultados(pontuados) {
  const ordenados = [...pontuados].sort((a, b) => b.pontuacao - a.pontuacao);
  const melhor = ordenados[0]?.pontuacao ?? 0;
  return ordenados.filter((r) => r.pontuacao >= CORTE.minimo && r.pontuacao >= melhor * CORTE.proporcaoDoMelhor).slice(0, 6);
}

/**
 * Os vetores dos produtos, na ordem do catálogo. Procura na memória, depois
 * no DynamoDB, e só calcula no Bedrock o que faltar (produto novo ou texto
 * alterado), guardando o resultado para as próximas Lambdas.
 */
async function vetoresDosProdutos(produtos) {
  const chaves = produtos.map((p) => ({ PK: `VETOR#${p.id}`, SK: hashDe(textoDoProduto(p)) }));
  const nome = (k) => `${k.PK.slice(6)}|${k.SK}`;

  const faltando = chaves.filter((k) => !vetoresPorChave.has(nome(k)));
  if (faltando.length > 0) {
    const { Responses } = await dynamo.send(
      new BatchGetCommand({ RequestItems: { [process.env.TABELA_BUSCA]: { Keys: faltando } } }),
    );
    for (const item of Responses?.[process.env.TABELA_BUSCA] ?? []) {
      vetoresPorChave.set(nome(item), binarioParaVetor(item.vetor));
    }
  }

  const aCalcular = produtos.filter((_, i) => !vetoresPorChave.has(nome(chaves[i])));
  if (aCalcular.length > 0) {
    const novos = await gerarVetores(aCalcular.map(textoDoProduto));
    const itens = aCalcular.map((p, i) => {
      const k = chaves[produtos.indexOf(p)];
      vetoresPorChave.set(nome(k), novos[i]);
      return { PutRequest: { Item: { ...k, vetor: vetorParaBinario(novos[i]) } } };
    });
    // Guardar é "melhor esforço": se falhar, a busca segue e tenta guardar na próxima.
    for (let i = 0; i < itens.length; i += 25) {
      await dynamo
        .send(new BatchWriteCommand({ RequestItems: { [process.env.TABELA_BUSCA]: itens.slice(i, i + 25) } }))
        .catch((erro) => console.error(`Não consegui guardar os vetores (${erro.name}).`));
    }
  }

  return chaves.map((k) => vetoresPorChave.get(nome(k)));
}

/** Vetor de uma pergunta: memória → DynamoDB → Bedrock (gasta 1 do limite do dia). */
async function vetorDaPergunta(pergunta) {
  const normalizada = normalizar(pergunta);
  const naMemoria = cachePerguntas.get(normalizada);
  if (naMemoria) return naMemoria;

  const k = { PK: `PERGUNTA#${hashDe(normalizada)}`, SK: MODELO };
  const guardada = await dynamo.send(new GetCommand({ TableName: process.env.TABELA_BUSCA, Key: k })).catch(() => ({}));
  let vetor = guardada?.Item ? binarioParaVetor(guardada.Item.vetor) : null;

  if (!vetor) {
    if (!(await reservarBuscaDoDia())) return null; // limite do dia: cai para palavras
    [vetor] = await gerarVetores([pergunta]);
    const expiraEm = Math.floor(Date.now() / 1000) + DIAS_PERGUNTA_GUARDADA * 86400;
    await dynamo
      .send(new PutCommand({ TableName: process.env.TABELA_BUSCA, Item: { ...k, vetor: vetorParaBinario(vetor), expiraEm } }))
      .catch((erro) => console.error(`Não consegui guardar a pergunta (${erro.name}).`));
  }

  if (cachePerguntas.size >= 200) cachePerguntas.delete(cachePerguntas.keys().next().value);
  cachePerguntas.set(normalizada, vetor);
  return vetor;
}

async function buscarPorSignificado(produtos, pergunta) {
  // os dois em paralelo: vetores do catálogo e vetor da pergunta
  const [vetoresProdutos, vetor] = await Promise.all([vetoresDosProdutos(produtos), vetorDaPergunta(pergunta)]);
  if (!vetor) return null;
  catalogo.vetores = vetoresProdutos;

  // nota híbrida: significado (cosseno) + bônus pelas palavras que aparecem no produto
  const palavras = palavrasDaPergunta(pergunta);
  const pontuados = produtos.map((p, i) => {
    const nota = cosseno(vetor, catalogo.vetores[i]) + BONUS_POR_PALAVRAS * fracaoDePalavras(p, palavras);
    return { id: p.id, pontuacao: Math.round(nota * 1000) / 1000 };
  });
  return escolherResultados(pontuados);
}

const resposta = (statusCode, corpo) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  body: JSON.stringify(corpo),
});

export const handler = async (evento) => {
  const pergunta = String(evento.queryStringParameters?.q ?? "").trim();
  if (pergunta.length < 2 || pergunta.length > 100) {
    return resposta(400, { erro: "A busca precisa ter de 2 a 100 caracteres." });
  }

  const { produtos } = await carregarCatalogo();

  try {
    const resultados = await buscarPorSignificado(produtos, pergunta);
    if (resultados) return resposta(200, { modo: "semantica", resultados });
  } catch (erro) {
    console.error(`Busca semântica falhou (${erro.name}: ${erro.message}): usando a busca por palavras.`);
  }
  return resposta(200, { modo: "palavras", resultados: buscarPorPalavras(produtos, pergunta) });
};
