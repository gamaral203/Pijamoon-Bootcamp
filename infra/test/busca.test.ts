import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PijamoonStack } from '../lib/pijamoon-stack';

// Lambda da busca sem AWS e sem OpenAI: SSM, DynamoDB e fetch são falsos.
const enviarDynamo = jest.fn();
const enviarSsm = jest.fn();
const contador = { total: 0 };
// A tabela de busca falsa: guarda vetores e perguntas entre "Lambdas" (sobrevive ao carregarLambda)
const tabela = new Map<string, any>();
const chaveDe = (k: any) => `${k.PK}|${k.SK}`;

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }), { virtual: true });
jest.mock(
  '@aws-sdk/lib-dynamodb',
  () => ({
    DynamoDBDocumentClient: { from: () => ({ send: enviarDynamo }) },
    QueryCommand: jest.fn((e) => ({ tipo: 'query', ...e })),
    UpdateCommand: jest.fn((e) => ({ tipo: 'update', ...e })),
    GetCommand: jest.fn((e) => ({ tipo: 'get', ...e })),
    PutCommand: jest.fn((e) => ({ tipo: 'put', ...e })),
    BatchGetCommand: jest.fn((e) => ({ tipo: 'batchGet', ...e })),
    BatchWriteCommand: jest.fn((e) => ({ tipo: 'batchWrite', ...e })),
  }),
  { virtual: true },
);
jest.mock(
  '@aws-sdk/client-ssm',
  () => ({ SSMClient: jest.fn(() => ({ send: enviarSsm })), GetParameterCommand: jest.fn((e) => e) }),
  { virtual: true },
);

process.env.TABELA_PRODUTOS = 'produtos';
process.env.TABELA_BUSCA = 'busca';
process.env.PARAMETRO_CHAVE = '/pijamoon/openai-api-key';
process.env.LIMITE_DIARIO = '3';

const PRODUTOS = [
  { id: 'camisola-limonada', nome: 'Camisola Limonada', categoria: 'camisola', descricao: 'Camisola de alcinha, fresquinha e leve para noites quentes.' },
  { id: 'pijama-canela', nome: 'Pijama Canela Aconchego', categoria: 'americano', descricao: 'Regata e short canelados.' },
  { id: 'pijama-estrelas', nome: 'Pijama Estrelas Xadrez', categoria: 'longo', descricao: 'Calça e blusa de manga longa, quentinho para o inverno.' },
];
// Vetores falsos de 3 dimensões: "verão" fica perto da camisola, "inverno" perto das estrelas.
const VETOR: Record<string, number[]> = {
  'camisola-limonada': [1, 0.1, 0],
  'pijama-canela': [0.6, 0.6, 0],
  'pijama-estrelas': [0, 0.1, 1],
};
const vetorDaPergunta = (texto: string) => (/ver[aã]o|calor|fresc/i.test(texto) ? [1, 0, 0] : /inverno|frio/i.test(texto) ? [0, 0, 1] : [0.3, 0.3, 0.3]);

const fetchFalso = jest.fn();
(global as any).fetch = fetchFalso;

/* eslint-disable @typescript-eslint/no-require-imports */
let busca: any;
const carregarLambda = () => {
  jest.isolateModules(() => {
    busca = require('../../backend/busca/index.mjs');
  });
};
/* eslint-enable @typescript-eslint/no-require-imports */

const pedir = (q?: string) => busca.handler({ queryStringParameters: q === undefined ? undefined : { q } });
const corpo = async (q: string) => JSON.parse((await pedir(q)).body);

beforeEach(() => {
  contador.total = 0;
  tabela.clear();
  enviarSsm.mockReset().mockResolvedValue({ Parameter: { Value: 'sk-teste' } });
  enviarDynamo.mockReset().mockImplementation(async (c: any) => {
    if (c.tipo === 'query') return { Items: PRODUTOS };
    if (c.tipo === 'get') return { Item: tabela.get(chaveDe(c.Key)) };
    if (c.tipo === 'put') return tabela.set(chaveDe(c.Item), c.Item), {};
    if (c.tipo === 'batchGet') {
      const [[nome, { Keys }]] = Object.entries<any>(c.RequestItems);
      return { Responses: { [nome]: Keys.map((k: any) => tabela.get(chaveDe(k))).filter(Boolean) } };
    }
    if (c.tipo === 'batchWrite') {
      for (const { PutRequest } of Object.values<any>(c.RequestItems)[0]) tabela.set(chaveDe(PutRequest.Item), PutRequest.Item);
      return {};
    }
    // contador diário com a condição do limite (e a palavra reservada por apelido)
    expect(c.UpdateExpression).toContain('#total');
    if (contador.total >= c.ExpressionAttributeValues[':limite']) {
      throw Object.assign(new Error('limite'), { name: 'ConditionalCheckFailedException' });
    }
    contador.total += 1;
    return {};
  });
  fetchFalso.mockReset().mockImplementation(async (_url: string, opcoes: any) => {
    const { input } = JSON.parse(opcoes.body);
    const data = input.map((texto: string, index: number) => {
      const produto = PRODUTOS.find((p) => texto.startsWith(p.nome));
      return { index, embedding: produto ? VETOR[produto.id] : vetorDaPergunta(texto) };
    });
    return { ok: true, json: async () => ({ data }) };
  });
  carregarLambda(); // memória limpa a cada teste (vetores e cache)
});

describe('Lambda da busca', () => {
  test('acha por significado: "algo fresquinho pro verão" traz a camisola primeiro', async () => {
    const { modo, resultados } = await corpo('algo fresquinho pro verão');
    expect(modo).toBe('semantica');
    expect(resultados[0].id).toBe('camisola-limonada');
    expect(resultados.map((r: any) => r.id)).not.toContain('pijama-estrelas');
  });

  test('"pijama para o frio" traz o de inverno', async () => {
    expect((await corpo('pijama para o frio')).resultados[0].id).toBe('pijama-estrelas');
  });

  test('os vetores dos produtos são calculados uma vez; pergunta repetida não gasta de novo', async () => {
    await corpo('algo fresquinho pro verão');
    await corpo('Algo fresquinho pro VERÃO'); // mesma pergunta normalizada
    await corpo('pijama para o frio');
    // 1 chamada para os produtos + 2 perguntas diferentes
    expect(fetchFalso).toHaveBeenCalledTimes(3);
    expect(contador.total).toBe(2);
  });

  test('passado o limite do dia, cai para a busca por palavras', async () => {
    await corpo('verão 1');
    await corpo('verão 2');
    await corpo('verão 3');
    const { modo, resultados } = await corpo('camisola de alcinha'); // 4ª pergunta, limite = 3
    expect(modo).toBe('palavras');
    expect(resultados[0].id).toBe('camisola-limonada');
  });

  test('sem a chave no SSM, usa a busca por palavras', async () => {
    enviarSsm.mockRejectedValue(Object.assign(new Error('não existe'), { name: 'ParameterNotFound' }));
    expect((await corpo('canelados')).modo).toBe('palavras');
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  test('se a OpenAI falhar, usa a busca por palavras', async () => {
    fetchFalso.mockResolvedValue({ ok: false, status: 429 });
    const { modo, resultados } = await corpo('inverno');
    expect(modo).toBe('palavras');
    expect(resultados[0].id).toBe('pijama-estrelas');
  });

  test('vetores e perguntas ficam guardados: uma Lambda nova não volta à OpenAI', async () => {
    await corpo('algo fresquinho pro verão'); // 1ª Lambda: calcula produtos + pergunta
    expect(fetchFalso).toHaveBeenCalledTimes(2);

    carregarLambda(); // "cold start": memória zerada, mas a tabela continua
    fetchFalso.mockClear();
    const { modo, resultados } = await corpo('algo fresquinho pro verão');
    expect(modo).toBe('semantica');
    expect(resultados[0].id).toBe('camisola-limonada');
    expect(fetchFalso).not.toHaveBeenCalled(); // tudo veio do DynamoDB
    expect(contador.total).toBe(1); // e a pergunta repetida não gastou o limite do dia
  });

  test('produto com texto alterado é recalculado; os outros não', async () => {
    await corpo('verão');
    carregarLambda();
    fetchFalso.mockClear();
    PRODUTOS[1].descricao = 'Regata e short canelados, agora em algodão.';
    try {
      await corpo('verão');
      const textos = fetchFalso.mock.calls.flatMap(([, o]: any) => JSON.parse(o.body).input);
      expect(textos).toHaveLength(1);
      expect(textos[0]).toContain('Pijama Canela Aconchego');
    } finally {
      PRODUTOS[1].descricao = 'Regata e short canelados.';
    }
  });

  test('vetor guardado como binário volta igual (Float32)', () => {
    const v = [0.25, -1, 0.5];
    expect(busca.binarioParaVetor(busca.vetorParaBinario(v))).toEqual(v);
    expect(busca.vetorParaBinario(new Array(1536).fill(0.1)).byteLength).toBe(1536 * 4);
  });

  test('a chave vai só no cabeçalho para a OpenAI, com o modelo de embeddings', async () => {
    await corpo('verão');
    const [url, opcoes] = fetchFalso.mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/embeddings');
    expect(opcoes.headers.authorization).toBe('Bearer sk-teste');
    expect(JSON.parse(opcoes.body).model).toBe('text-embedding-3-small');
  });

  test.each([[undefined], ['a'], ['x'.repeat(101)]])('recusa busca vazia, curta ou longa demais (%s)', async (q) => {
    expect((await pedir(q as any)).statusCode).toBe(400);
  });

  test('o corte usa as pontuações reais da loja: "pijama para o frio" traz só o de calça', () => {
    // pontuações medidas na loja de verdade (text-embedding-3-small)
    const frio = [
      { id: 'pijama-jardim-encantado', pontuacao: 0.647 },
      { id: 'pijama-poa-dos-sonhos', pontuacao: 0.569 },
      { id: 'camisola-limonada', pontuacao: 0.41 },
    ];
    expect(busca.escolherResultados(frio).map((r: any) => r.id)).toEqual(['pijama-jardim-encantado']);

    const flores = [
      { id: 'pijama-jardim-encantado', pontuacao: 0.376 },
      { id: 'pijama-poa-dos-sonhos', pontuacao: 0.334 },
      { id: 'pijama-laco-de-lua', pontuacao: 0.322 },
      { id: 'camisola-limonada', pontuacao: 0.311 },
    ];
    expect(busca.escolherResultados(flores).map((r: any) => r.id)).toEqual(['pijama-jardim-encantado']);

    // nada parecido de verdade (abaixo do mínimo): nenhum resultado
    expect(busca.escolherResultados([{ id: 'x', pontuacao: 0.15 }])).toEqual([]);
  });

  test('o texto do produto leva o "indicado para"', () => {
    const texto = busca.textoDoProduto({ nome: 'Camisola Limonada', categoria: 'camisola', descricao: 'Leve.', indicadoPara: 'calor, verão' });
    expect(texto).toContain('Indicado para: calor, verão');
  });

  describe('busca híbrida com o catálogo de verdade (infra/dados/produtos.json)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const catalogo = require('../dados/produtos.json');
    // Com uma palavra só, as notas semânticas reais ficavam a ~0,02 umas das
    // outras. Aqui a parte semântica é igual para todos (empate), para provar
    // que só o bônus de palavras já põe os produtos certos na frente.
    const vencedores = (pergunta: string) => {
      const palavras = busca.palavrasDaPergunta(pergunta);
      const pontuados = catalogo.map((p: any) => ({ id: p.id, pontuacao: 0.3 + busca.BONUS_POR_PALAVRAS * busca.fracaoDePalavras(p, palavras) }));
      return busca.escolherResultados(pontuados).map((r: any) => r.id).sort();
    };

    test.each([
      ['calor', ['camisola-limonada', 'pijama-canela-aconchego', 'pijama-estrelas-xadrez', 'pijama-lacinhos-de-coracao', 'pijama-poa-dos-sonhos', 'pijama-ursinho-dorminhoco']],
      ['ursinho', ['pijama-ursinho-de-inverno', 'pijama-ursinho-dorminhoco']],
      ['frio', ['pijama-jardim-encantado', 'pijama-margaridas-da-noite', 'pijama-ursinho-de-inverno']],
      ['inverno', ['pijama-jardim-encantado', 'pijama-margaridas-da-noite', 'pijama-ursinho-de-inverno']],
      ['flores', ['pijama-jardim-encantado', 'pijama-margaridas-da-noite']],
      ['algo fresquinho pro verão', ['camisola-limonada']],
      ['quero dormir de calça', ['pijama-jardim-encantado', 'pijama-margaridas-da-noite', 'pijama-ursinho-de-inverno']],
      ['algo clássico e elegante', ['pijama-laco-de-lua']],
    ])('"%s" → %j', (pergunta, esperados) => {
      expect(vencedores(pergunta)).toEqual(esperados);
    });

    test('palavras vazias e "pijama" não contam (aparecem em todos os produtos)', () => {
      expect(busca.palavrasDaPergunta('Quero um pijama para o calor')).toEqual(['calor']);
    });
  });

  test('a busca por palavras ignora acentos e maiúsculas', () => {
    expect(busca.buscarPorPalavras(PRODUTOS, 'INVERNO quentinho')[0].id).toBe('pijama-estrelas');
    expect(busca.normalizar('Verão')).toBe('verao');
  });
});

describe('infra da busca', () => {
  const template = Template.fromStack(new PijamoonStack(new cdk.App(), 'TesteBusca'));

  test('a rota de busca é aberta, como o catálogo', () => {
    const [rota] = Object.values(template.findResources('AWS::ApiGatewayV2::Route', { Properties: { RouteKey: 'GET /api/products/search' } }));
    expect(rota.Properties.AuthorizationType ?? 'NONE').toBe('NONE');
  });

  test('a Lambda de busca só lê o parâmetro da chave da OpenAI', () => {
    const policies = template.findResources('AWS::IAM::Policy', { Properties: { PolicyName: Match.stringLikeRegexp('FuncaoBusca') } });
    const declaracao = Object.values(policies)
      .flatMap((p: any) => p.Properties.PolicyDocument.Statement)
      .find((d: any) => d.Action === 'ssm:GetParameter');
    expect(JSON.stringify(declaracao.Resource)).toContain('parameter/pijamoon/openai-api-key');
  });
});
