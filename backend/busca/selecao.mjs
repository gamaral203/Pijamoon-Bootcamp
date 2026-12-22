/**
 * A segunda etapa da busca: o Amazon Nova Pro LÊ a ficha dos produtos e
 * escolhe os que atendem à pergunta.
 *
 * Por que não só os embeddings: eles medem "parecido", não "atende". Com
 * perguntas informais ("algo fresco") as notas ficam todas baixas e nada passa
 * do corte; com "algo quentinho" o mais "parecido" era um pijama de short; e
 * "manga longa" trazia produtos de manga curta. Um modelo de linguagem confere
 * a ficha campo a campo.
 *
 * O truque para ele não inventar: antes da lista, a resposta obriga o modelo a
 * dizer QUAL característica a busca pede e SE algum produto a tem escrita na
 * ficha. Quando ele mesmo responde "nenhum tem" (seda, listras, manga longa),
 * o código devolve a lista vazia, mesmo que ele tenha sugerido ids. Medido em
 * 16 buscas de teste (21/12/2026): sem essa etapa o Nova Pro errou 3, com ela
 * acertou as 16. O Nova Lite, mais barato, errou metade com o mesmo pedido.
 *
 * Funções puras (sem AWS): montam o pedido do Converse e leem a resposta. Os
 * testes e o script de calibração usam as mesmas funções da Lambda.
 */

export const MODELO_SELECAO = process.env.MODELO_SELECAO ?? "amazon.nova-pro-v1:0";

/** Quantos produtos a busca devolve, no máximo. */
export const MAXIMO_ESCOLHIDOS = 4;

export const INSTRUCOES = [
  "Você escolhe os produtos de uma loja de pijamas que atendem à busca de um cliente.",
  "Regras:",
  "- Use só as informações de cada produto (peças, manga, comprimento, cor, estampa, indicado para). Não invente características.",
  "- Inclua um produto só se ele atende à busca de verdade. Não complete a lista: é melhor devolver 1 produto certo, ou nenhum, do que vários duvidosos.",
  '- Se a busca pede uma característica concreta (material, tipo de manga, comprimento, cor, estampa ou peça), confira o campo correspondente de cada produto e inclua só os que têm essa característica escrita lá. Se nenhum tem, devolva a lista vazia. Exemplo: para "pijama de veludo", nenhum produto cita veludo, então a resposta é [].',
  "- As fichas não dizem para quem é o pijama: buscas por público (masculino, feminino, infantil, adulto) não têm produto com essa característica, e a resposta é [].",
  "- Temperatura: fresco, fresquinho, leve, calor e verão pedem peças curtas (short, regata, alcinha, camisola); quentinho, frio e inverno pedem calça comprida.",
  "- Busca pelo tipo de peça (camisola, short, calça) traz só os produtos com essa peça.",
  "- Pedidos vagos (presente, fofo, confortável, bonito) aceitam até 4 produtos que combinem com o pedido.",
  `- Devolva no máximo ${MAXIMO_ESCOLHIDOS} ids, do mais para o menos adequado, sem repetir.`,
].join("\n");

/** Uma linha por produto, só com o que o modelo pode usar. */
export const fichaDoProduto = (p) => {
  const a = p.atributos ?? {};
  return `${p.id}: ${p.nome}. Peças: ${a.pecas ?? "-"}. Manga: ${a.manga ?? "-"}. Comprimento: ${a.comprimento ?? "-"}. Cor: ${a.cor ?? "-"}. Estampa: ${a.estampa ?? "-"}. Indicado para: ${p.indicadoPara ?? "-"}.`;
};

/** Produtos sempre na mesma ordem: a mesma pergunta gera o mesmo pedido. */
const emOrdem = (produtos) => [...produtos].sort((a, b) => a.id.localeCompare(b.id));

/** Muda qualquer ficha, muda este texto (entra na chave do cache de resultados). */
export const textoDoCatalogo = (produtos) => emOrdem(produtos).map(fichaDoProduto).join("\n");

const FERRAMENTA = {
  name: "resultado",
  description: "Os produtos que atendem à busca.",
  inputSchema: {
    json: {
      type: "object",
      properties: {
        caracteristica: {
          type: "string",
          description: "A característica concreta que a busca pede (material, manga, comprimento, cor, estampa, peça, público), ou vazio se a busca é vaga ou só fala de clima/ocasião",
        },
        algum_produto_tem: {
          type: "boolean",
          description: "Se a busca pede uma característica concreta: algum produto tem essa característica escrita na ficha? Se a busca é vaga, true",
        },
        ids: { type: "array", items: { type: "string" } },
      },
      required: ["caracteristica", "algum_produto_tem", "ids"],
    },
  },
};

/** O pedido do Converse (sem o modelId). Resposta estruturada: a ferramenta é obrigatória. */
export function montarPedido(produtos, pergunta) {
  return {
    system: [{ text: INSTRUCOES }],
    messages: [{ role: "user", content: [{ text: `Busca: "${pergunta}"\n\nProdutos:\n${textoDoCatalogo(produtos)}` }] }],
    toolConfig: { tools: [{ toolSpec: FERRAMENTA }], toolChoice: { tool: { name: "resultado" } } },
    inferenceConfig: { maxTokens: 200, temperature: 0 },
  };
}

/**
 * Lê a resposta do Converse e devolve os ids escolhidos, já conferidos: só
 * ids que existem no catálogo, sem repetir, no máximo MAXIMO_ESCOLHIDOS.
 * Resposta sem a ferramenta é erro (a Lambda cai para os embeddings).
 */
export function lerEscolha(resposta, produtos) {
  const uso = resposta?.output?.message?.content?.find((parte) => parte.toolUse)?.toolUse;
  if (!uso?.input || !Array.isArray(uso.input.ids)) throw new Error("O modelo respondeu sem a lista de produtos.");
  if (uso.input.algum_produto_tem === false) return [];
  const existentes = new Set(produtos.map((p) => p.id));
  return [...new Set(uso.input.ids)].filter((id) => existentes.has(id)).slice(0, MAXIMO_ESCOLHIDOS);
}
