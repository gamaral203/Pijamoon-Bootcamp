import * as cdk from 'aws-cdk-lib/core';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { PijamoonStack } from '../lib/pijamoon-stack';

// Lambda da busca sem AWS: DynamoDB e Bedrock são falsos.
const enviarDynamo = jest.fn();
const enviarBedrock = jest.fn();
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
  '@aws-sdk/client-bedrock-runtime',
  () => ({ BedrockRuntimeClient: jest.fn(() => ({ send: enviarBedrock })), InvokeModelCommand: jest.fn((e) => e) }),
  { virtual: true },
);

process.env.TABELA_PRODUTOS = 'produtos';
process.env.TABELA_BUSCA = 'busca';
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

/** Os textos que foram ao Bedrock, na ordem. */
const textosEnviados = () => enviarBedrock.mock.calls.map(([c]: any) => JSON.parse(c.body).inputText);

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
  // Titan v2 falso: um texto por chamada, resposta em bytes (como o SDK devolve)
  enviarBedrock.mockReset().mockImplementation(async (c: any) => {
    const { inputText } = JSON.parse(c.body);
    const produto = PRODUTOS.find((p) => inputText.startsWith(p.nome));
    const embedding = produto ? VETOR[produto.id] : vetorDaPergunta(inputText);
    return { body: new TextEncoder().encode(JSON.stringify({ embedding })) };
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
    // 3 produtos (uma chamada cada) + 2 perguntas diferentes
    expect(enviarBedrock).toHaveBeenCalledTimes(5);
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

  test('sem permissão no Bedrock, usa a busca por palavras', async () => {
    enviarBedrock.mockRejectedValue(Object.assign(new Error('negado'), { name: 'AccessDeniedException' }));
    expect((await corpo('canelados')).modo).toBe('palavras');
  });

  test('se o Bedrock falhar, usa a busca por palavras', async () => {
    enviarBedrock.mockRejectedValue(Object.assign(new Error('lento'), { name: 'ThrottlingException' }));
    const { modo, resultados } = await corpo('inverno');
    expect(modo).toBe('palavras');
    expect(resultados[0].id).toBe('pijama-estrelas');
  });

  test('vetores e perguntas ficam guardados: uma Lambda nova não volta ao Bedrock', async () => {
    await corpo('algo fresquinho pro verão'); // 1ª Lambda: calcula produtos + pergunta
    expect(enviarBedrock).toHaveBeenCalledTimes(4);

    carregarLambda(); // "cold start": memória zerada, mas a tabela continua
    enviarBedrock.mockClear();
    const { modo, resultados } = await corpo('algo fresquinho pro verão');
    expect(modo).toBe('semantica');
    expect(resultados[0].id).toBe('camisola-limonada');
    expect(enviarBedrock).not.toHaveBeenCalled(); // tudo veio do DynamoDB
    expect(contador.total).toBe(1); // e a pergunta repetida não gastou o limite do dia
  });

  test('produto com texto alterado é recalculado; os outros não', async () => {
    await corpo('verão');
    carregarLambda();
    enviarBedrock.mockClear();
    PRODUTOS[1].descricao = 'Regata e short canelados, agora em algodão.';
    try {
      await corpo('verão');
      const textos = textosEnviados();
      expect(textos).toHaveLength(1);
      expect(textos[0]).toContain('Pijama Canela Aconchego');
    } finally {
      PRODUTOS[1].descricao = 'Regata e short canelados.';
    }
  });

  test('vetor guardado como binário volta igual (Float32)', () => {
    const v = [0.25, -1, 0.5];
    expect(busca.binarioParaVetor(busca.vetorParaBinario(v))).toEqual(v);
    expect(busca.vetorParaBinario(new Array(1024).fill(0.1)).byteLength).toBe(1024 * 4);
  });

  test('chama o Titan v2 com 1024 dimensões e vetor normalizado', async () => {
    await corpo('verão');
    const [comando] = enviarBedrock.mock.calls[0];
    expect(comando.modelId).toBe('amazon.titan-embed-text-v2:0');
    expect(JSON.parse(comando.body)).toMatchObject({ dimensions: 1024, normalize: true });
  });

  test.each([[undefined], ['a'], ['x'.repeat(101)]])('recusa busca vazia, curta ou longa demais (%s)', async (q) => {
    expect((await pedir(q as any)).statusCode).toBe(400);
  });

  test('o corte usa as pontuações reais da loja (Titan v2): fica o que está perto do melhor', () => {
    // pontuações medidas com o catálogo de verdade e o Titan v2 (21/12/2026)
    const frio = [
      { id: 'pijama-ursinho-de-inverno', pontuacao: 0.595 },
      { id: 'pijama-jardim-encantado', pontuacao: 0.529 },
      { id: 'pijama-margaridas-da-noite', pontuacao: 0.52 },
      { id: 'pijama-nuvem-de-coracao', pontuacao: 0.4 },
    ];
    expect(busca.escolherResultados(frio).map((r: any) => r.id)).toEqual(['pijama-ursinho-de-inverno', 'pijama-jardim-encantado', 'pijama-margaridas-da-noite']);

    const camisola = [
      { id: 'camisola-limonada', pontuacao: 0.458 },
      { id: 'pijama-laco-de-lua', pontuacao: 0.263 },
    ];
    expect(busca.escolherResultados(camisola).map((r: any) => r.id)).toEqual(['camisola-limonada']);

    // busca de uma palavra só tem nota baixa, mas ainda entra ("calor")
    expect(busca.escolherResultados([{ id: 'pijama-canela-aconchego', pontuacao: 0.208 }])).toHaveLength(1);
    // nada no catálogo tem manga longa: melhor nota 0,169, nenhum resultado
    expect(busca.escolherResultados([{ id: 'pijama-laco-de-lua', pontuacao: 0.169 }])).toEqual([]);
  });

  test('o texto do produto leva a ficha técnica (peças, manga, estampa)', () => {
    const texto = busca.textoDoProduto({
      nome: 'Pijama Jardim',
      categoria: 'longo',
      descricao: 'Floral.',
      atributos: { pecas: 'camiseta e calça comprida', manga: 'manga curta', estampa: 'florzinhas', usoIndicado: 'não entra' },
    });
    expect(texto).toContain('Peças: camiseta e calça comprida.');
    expect(texto).toContain('Manga: manga curta.');
    expect(texto).toContain('Estampa: florzinhas.');
    expect(texto).not.toContain('não entra');
  });

  test('o texto do produto leva o "indicado para"', () => {
    const texto = busca.textoDoProduto({ nome: 'Camisola Limonada', categoria: 'camisola', descricao: 'Leve.', indicadoPara: 'calor, verão' });
    expect(texto).toContain('Indicado para: calor, verão');
  });

  describe('busca híbrida com o catálogo de verdade (infra/dados/produtos.json)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const catalogo = require('../dados/produtos.json');
    // Com uma palavra só, as notas semânticas reais ficam muito próximas umas
    // das outras. Aqui a parte semântica é igual para todos (empate), para
    // provar que só o bônus de palavras já põe os produtos certos em primeiro.
    const vencedores = (pergunta: string) => {
      const palavras = busca.palavrasDaPergunta(pergunta);
      const pontuados = catalogo.map((p: any) => ({ id: p.id, pontuacao: 0.3 + busca.BONUS_POR_PALAVRAS * busca.fracaoDePalavras(p, palavras) }));
      const melhor = Math.max(...pontuados.map((r: any) => r.pontuacao));
      return pontuados.filter((r: any) => r.pontuacao === melhor && melhor > 0.3).map((r: any) => r.id).sort();
    };

    test.each([
      ['calor', ['camisola-limonada', 'pijama-canela-aconchego', 'pijama-estrelas-xadrez', 'pijama-lacinhos-de-coracao', 'pijama-nuvem-de-coracao', 'pijama-poa-dos-sonhos', 'pijama-ursinho-dorminhoco']],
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

  test('a Lambda de busca só pode gerar embeddings com o Titan v2, e não lê mais o SSM', () => {
    const policies = template.findResources('AWS::IAM::Policy', { Properties: { PolicyName: Match.stringLikeRegexp('FuncaoBusca') } });
    const declaracoes = Object.values(policies).flatMap((p: any) => p.Properties.PolicyDocument.Statement);
    const bedrock = declaracoes.find((d: any) => d.Action === 'bedrock:InvokeModel');
    expect(JSON.stringify(bedrock.Resource)).toContain('foundation-model/amazon.titan-embed-text-v2:0');
    expect(JSON.stringify(declaracoes)).not.toContain('ssm:');
  });

  test('a Lambda de busca tem 512 MB (acorda mais rápido)', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Description: Match.stringLikeRegexp('Titan v2'),
      MemorySize: 512,
    });
  });
});
