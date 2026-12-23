/**
 * Lambda do carrinho (extra): GET /api/cart e PUT /api/cart.
 *
 * Guarda o carrinho do cliente logado no servidor, para ele acompanhar a
 * pessoa em qualquer aparelho. Quem é o cliente vem do token do Cognito
 * (claim "sub"): cada um só lê e grava o próprio carrinho.
 *
 * A validação tem duas etapas:
 * 1. FORMATO: tamanho da lista, tipos, limites e os caracteres permitidos (id
 *    em minúsculas e hífen, tamanho só letras e números, como "P" ou "GG"). O
 *    QA de 23/12/2026 gravou um "<img onerror>" no tamanho, que era aceito por
 *    ser um texto qualquer de até 60 caracteres.
 * 2. CATÁLOGO: o produto precisa existir e ter aquele tamanho. Na 2ª rodada,
 *    o QA gravou produtoId "nao-existe" e tamanho "XXL", que passavam no
 *    formato. O catálogo é lido só para leitura e fica 60 s em memória, como
 *    no checkout. Preço não é guardado aqui: quem calcula é o checkout.
 */
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient());

export const LIMITES = { itens: 20, unidadesPorItem: 10 };
/** O carrinho some sozinho depois de 30 dias sem mudança (TTL do DynamoDB). */
const DIAS_PARA_EXPIRAR = 30;

const resposta = (statusCode, corpo) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  body: JSON.stringify(corpo),
});

/** id do produto: minúsculas, números e hífen (como "camisola-limonada"). */
const ID_PRODUTO = /^[a-z0-9-]{1,60}$/;
/** tamanho: só letras e números, até 6 ("P", "GG", "único"). */
const TAMANHO = /^[\p{L}\d]{1,6}$/u;
const confere = (regra, valor) => typeof valor === "string" && regra.test(valor);

// Catálogo em memória por 60 s (o mesmo cache do checkout).
let cacheCatalogo = { produtos: null, expiraEm: 0 };

async function catalogo() {
  if (cacheCatalogo.produtos && Date.now() < cacheCatalogo.expiraEm) return cacheCatalogo.produtos;
  const { Items = [] } = await dynamo.send(
    new QueryCommand({
      TableName: process.env.TABELA_PRODUTOS,
      IndexName: "GSI1",
      KeyConditionExpression: "GSI1PK = :catalogo",
      ExpressionAttributeValues: { ":catalogo": "CATALOG" },
    }),
  );
  cacheCatalogo = { produtos: new Map(Items.map((p) => [p.id, p])), expiraEm: Date.now() + 60_000 };
  return cacheCatalogo.produtos;
}

/**
 * Confere os itens contra o catálogo (Map id → produto): o produto existe e
 * tem o tamanho. Produto sem tamanhos aceita só "único", como no site.
 */
export function conferirNoCatalogo(itens, produtos) {
  for (const item of itens) {
    const produto = produtos.get(item.produtoId);
    if (!produto) return { erro: `O produto "${item.produtoId}" não existe na loja.` };
    const tamanhos = produto.tamanhos?.length ? produto.tamanhos : ["único"];
    if (!tamanhos.includes(item.tamanho)) return { erro: `${produto.nome}: o tamanho "${item.tamanho}" não está disponível.` };
  }
  return {};
}

/** Confere o formato dos itens. Devolve { erro } ou { itens } já limpos. */
export function validarItens(itens) {
  if (!Array.isArray(itens)) return { erro: "itens precisa ser uma lista." };
  if (itens.length > LIMITES.itens) return { erro: `O carrinho aceita no máximo ${LIMITES.itens} itens diferentes.` };
  for (const item of itens) {
    if (!confere(ID_PRODUTO, item?.produtoId) || !confere(TAMANHO, item?.tamanho)) {
      return { erro: "Cada item precisa de um produtoId e de um tamanho válidos." };
    }
    if (!Number.isInteger(item.quantidade) || item.quantidade < 1 || item.quantidade > LIMITES.unidadesPorItem) {
      return { erro: `A quantidade precisa ser de 1 a ${LIMITES.unidadesPorItem}.` };
    }
  }
  // Grava só os três campos conhecidos: nada além disso entra na tabela.
  return { itens: itens.map(({ produtoId, tamanho, quantidade }) => ({ produtoId, tamanho, quantidade })) };
}

export const handler = async (evento) => {
  const clienteId = evento?.requestContext?.authorizer?.jwt?.claims?.sub;
  if (!clienteId) return resposta(401, { erro: "Faça login para usar o carrinho salvo." });

  const chave = { PK: `CLIENTE#${clienteId}`, SK: "CARRINHO" };
  const metodo = evento.requestContext?.http?.method;

  if (metodo === "GET") {
    const { Item } = await dynamo.send(new GetCommand({ TableName: process.env.TABELA_CARRINHOS, Key: chave }));
    return resposta(200, { itens: Item?.itens ?? [], atualizadoEm: Item?.atualizadoEm ?? null });
  }

  if (metodo === "PUT") {
    let corpo;
    try {
      corpo = JSON.parse(evento.body ?? "");
    } catch {
      return resposta(400, { erro: "O corpo precisa ser um JSON válido." });
    }
    const { erro, itens } = validarItens(corpo?.itens);
    if (erro) return resposta(400, { erro });
    if (itens.length > 0) {
      const { erro: erroCatalogo } = conferirNoCatalogo(itens, await catalogo());
      if (erroCatalogo) return resposta(400, { erro: erroCatalogo });
    }

    const atualizadoEm = new Date().toISOString();
    await dynamo.send(
      new PutCommand({
        TableName: process.env.TABELA_CARRINHOS,
        Item: { ...chave, itens, atualizadoEm, expiraEm: Math.floor(Date.now() / 1000) + DIAS_PARA_EXPIRAR * 24 * 3600 },
      }),
    );
    return resposta(200, { itens, atualizadoEm });
  }

  return resposta(405, { erro: "Método não permitido." });
};
