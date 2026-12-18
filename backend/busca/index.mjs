/**
 * Lambda da busca semântica: GET /api/products/search?q=...
 *
 * A busca comum procura PALAVRAS ("pijama" acha "pijama"). A semântica
 * procura SIGNIFICADO ("algo fresquinho pro verão" acha a camisola de
 * alcinha), usando embeddings da OpenAI: cada texto vira uma lista de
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
 *   alterado vai à OpenAI. Antes, a primeira busca de cada Lambda (e de novo
 *   a cada 10 minutos) recalculava o catálogo inteiro e levava ~4,7 s;
 * - perguntas repetidas também ficam guardadas (memória + DynamoDB, 30 dias):
 *   não gastam de novo, nem depois que a Lambda reinicia;
 * - a chave no SSM e o catálogo são lidos em paralelo;
 * - no máximo LIMITE_DIARIO buscas por dia na OpenAI (contador no DynamoDB);
 * - sem chave, OpenAI fora do ar ou limite atingido: busca comum por palavras.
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
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient());
const ssm = new SSMClient();

export const MODELO = "text-embedding-3-small";
export const LIMITE_DIARIO = Number(process.env.LIMITE_DIARIO ?? 500);
const URL_OPENAI = "https://api.openai.com/v1/embeddings";

/* ------------------------------------------------------------------ */
/* Estado em memória (sobrevive entre invocações do mesmo ambiente)    */
/* ------------------------------------------------------------------ */
let chaveOpenAi; // undefined = ainda não lida; null = não existe (por enquanto)
let chaveLidaEm = 0;
let catalogo = { produtos: null, vetores: null, expiraEm: 0 };
const cachePerguntas = new Map(); // pergunta normalizada → vetor
const vetoresPorChave = new Map(); // "id|hash do texto" → vetor (não some quando o catálogo recarrega)

/** Por quanto tempo uma pergunta fica guardada no DynamoDB. */
const DIAS_PERGUNTA_GUARDADA = 30;

/** Hash curto de um texto: muda o texto (ou o modelo), muda a chave. */
export const hashDe = (texto) => createHash("sha256").update(`${MODELO}|${texto}`).digest("hex").slice(0, 16);

/**
 * Vetor ↔ binário: 1536 números viram 6 KB (Float32), em vez de ~30 KB como
 * lista de números do DynamoDB.
 */
export const vetorParaBinario = (vetor) => new Uint8Array(new Float32Array(vetor).buffer);
export const binarioParaVetor = (binario) => Array.from(new Float32Array(Uint8Array.from(binario).buffer));

/** Tira acentos e maiúsculas: "Verão" e "verao" viram a mesma coisa. */
export const normalizar = (texto) =>
  String(texto ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

/**
 * O texto de cada produto que vira vetor: nome, categoria, descrição e o
 * "indicado para" (calor/frio, ocasião, estilo). Esse último campo existe
 * para a busca: as descrições falam de temperatura de forma parecida, e sem
 * o contexto explícito "calor" e "frio" ficavam perto dos mesmos produtos.
 */
export const textoDoProduto = (p) =>
  `${p.nome}. Categoria: ${p.categoria}. ${p.descricao ?? ""} Indicado para: ${p.indicadoPara ?? ""}.`;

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

async function lerChave() {
  // Achou a chave: guarda. Não achou: tenta de novo a cada 5 minutos (ela
  // pode ser cadastrada depois que esta Lambda já estava ligada).
  if (chaveOpenAi || (chaveOpenAi === null && Date.now() - chaveLidaEm < 5 * 60_000)) return chaveOpenAi;
  chaveLidaEm = Date.now();
  try {
    const { Parameter } = await ssm.send(
      new GetParameterCommand({ Name: process.env.PARAMETRO_CHAVE, WithDecryption: true }),
    );
    chaveOpenAi = Parameter?.Value || null;
  } catch (erro) {
    console.error(`Chave da OpenAI indisponível (${erro.name}): usando a busca por palavras.`);
    chaveOpenAi = null;
  }
  return chaveOpenAi;
}

async function gerarVetores(chave, textos) {
  const resposta = await fetch(URL_OPENAI, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${chave}` },
    body: JSON.stringify({ model: MODELO, input: textos }),
    signal: AbortSignal.timeout(5000),
  });
  if (!resposta.ok) throw new Error(`OpenAI respondeu ${resposta.status}`);
  const { data } = await resposta.json();
  return data.sort((a, b) => a.index - b.index).map((item) => item.embedding);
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
        Key: { PK: `CONTADOR#${dia}`, SK: "OPENAI" },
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

/** Busca comum (sem a OpenAI): só as palavras da pergunta que aparecem no produto. */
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
 * Os números vieram de buscas reais na loja: com folga de 0,08, "pijama para
 * o frio" trazia também um pijama de short, e "estampa de flores", 5 dos 6
 * produtos. Com 0,04, cada busca traz só o que faz sentido. O mínimo é baixo
 * (0,2) porque buscas de uma palavra só ("calor") têm similaridade menor.
 */
export const CORTE = { minimo: 0.2, folgaDoMelhor: 0.04 };

export function escolherResultados(pontuados) {
  const ordenados = [...pontuados].sort((a, b) => b.pontuacao - a.pontuacao);
  const melhor = ordenados[0]?.pontuacao ?? 0;
  return ordenados.filter((r) => r.pontuacao >= CORTE.minimo && r.pontuacao >= melhor - CORTE.folgaDoMelhor).slice(0, 6);
}

/**
 * Os vetores dos produtos, na ordem do catálogo. Procura na memória, depois
 * no DynamoDB, e só calcula na OpenAI o que faltar (produto novo ou texto
 * alterado), guardando o resultado para as próximas Lambdas.
 */
async function vetoresDosProdutos(chave, produtos) {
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
    const novos = await gerarVetores(chave, aCalcular.map(textoDoProduto));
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

/** Vetor de uma pergunta: memória → DynamoDB → OpenAI (gasta 1 do limite do dia). */
async function vetorDaPergunta(chave, pergunta) {
  const normalizada = normalizar(pergunta);
  const naMemoria = cachePerguntas.get(normalizada);
  if (naMemoria) return naMemoria;

  const k = { PK: `PERGUNTA#${hashDe(normalizada)}`, SK: MODELO };
  const guardada = await dynamo.send(new GetCommand({ TableName: process.env.TABELA_BUSCA, Key: k })).catch(() => ({}));
  let vetor = guardada?.Item ? binarioParaVetor(guardada.Item.vetor) : null;

  if (!vetor) {
    if (!(await reservarBuscaDoDia())) return null; // limite do dia: cai para palavras
    [vetor] = await gerarVetores(chave, [pergunta]);
    const expiraEm = Math.floor(Date.now() / 1000) + DIAS_PERGUNTA_GUARDADA * 86400;
    await dynamo
      .send(new PutCommand({ TableName: process.env.TABELA_BUSCA, Item: { ...k, vetor: vetorParaBinario(vetor), expiraEm } }))
      .catch((erro) => console.error(`Não consegui guardar a pergunta (${erro.name}).`));
  }

  if (cachePerguntas.size >= 200) cachePerguntas.delete(cachePerguntas.keys().next().value);
  cachePerguntas.set(normalizada, vetor);
  return vetor;
}

async function buscarPorSignificado(chave, produtos, pergunta) {
  // os dois em paralelo: vetores do catálogo e vetor da pergunta
  const [vetoresProdutos, vetor] = await Promise.all([vetoresDosProdutos(chave, produtos), vetorDaPergunta(chave, pergunta)]);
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

  // catálogo e chave em paralelo: na primeira chamada, um não espera o outro
  const [{ produtos }, chave] = await Promise.all([carregarCatalogo(), lerChave()]);

  if (chave) {
    try {
      const resultados = await buscarPorSignificado(chave, produtos, pergunta);
      if (resultados) return resposta(200, { modo: "semantica", resultados });
    } catch (erro) {
      console.error(`Busca semântica falhou (${erro.message}): usando a busca por palavras.`);
    }
  }
  return resposta(200, { modo: "palavras", resultados: buscarPorPalavras(produtos, pergunta) });
};
