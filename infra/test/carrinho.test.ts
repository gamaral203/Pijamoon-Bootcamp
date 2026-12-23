import * as cdk from 'aws-cdk-lib/core';
import { Template } from 'aws-cdk-lib/assertions';
import { PijamoonStack } from '../lib/pijamoon-stack';

// Lambda do carrinho sem AWS: o DynamoDB é um falso em memória.
const tabela = new Map<string, any>();
const enviar = jest.fn();

jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }), { virtual: true });
jest.mock(
  '@aws-sdk/lib-dynamodb',
  () => ({
    DynamoDBDocumentClient: { from: () => ({ send: enviar }) },
    GetCommand: jest.fn((e) => ({ tipo: 'get', ...e })),
    PutCommand: jest.fn((e) => ({ tipo: 'put', ...e })),
    QueryCommand: jest.fn((e) => ({ tipo: 'query', ...e })),
  }),
  { virtual: true },
);

process.env.TABELA_CARRINHOS = 'carrinhos';
process.env.TABELA_PRODUTOS = 'produtos';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const produtos = require('../dados/produtos.json');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handler, validarItens, LIMITES } = require('../../backend/carrinho/index.mjs');

const evento = (metodo: string, sub: string | null, corpo?: unknown) => ({
  body: corpo === undefined ? undefined : JSON.stringify(corpo),
  requestContext: { http: { method: metodo }, ...(sub && { authorizer: { jwt: { claims: { sub } } } }) },
});
const ITEM = { produtoId: 'camisola-limonada', tamanho: 'M', quantidade: 2 };

beforeEach(() => {
  tabela.clear();
  enviar.mockReset().mockImplementation(async (c: any) => {
    const k = `${c.Key?.PK ?? c.Item?.PK}|${c.Key?.SK ?? c.Item?.SK}`;
    if (c.tipo === 'query') return { Items: produtos };
    if (c.tipo === 'get') return { Item: tabela.get(k) };
    tabela.set(k, c.Item);
    return {};
  });
});

describe('Lambda do carrinho', () => {
  test('grava e lê o carrinho do dono do token', async () => {
    expect((await handler(evento('PUT', 'sub-ana', { itens: [ITEM] }))).statusCode).toBe(200);
    const lido = await handler(evento('GET', 'sub-ana'));
    expect(JSON.parse(lido.body).itens).toEqual([ITEM]);
  });

  test('cada cliente vê só o próprio carrinho', async () => {
    await handler(evento('PUT', 'sub-ana', { itens: [ITEM] }));
    expect(JSON.parse((await handler(evento('GET', 'sub-bruno'))).body).itens).toEqual([]);
  });

  test('o carrinho expira sozinho (TTL) e só guarda os campos conhecidos', async () => {
    await handler(evento('PUT', 'sub-ana', { itens: [{ ...ITEM, preco: 0.01, extra: '<script>' }] }));
    const gravado = tabela.get('CLIENTE#sub-ana|CARRINHO');
    expect(gravado.itens).toEqual([ITEM]);
    expect(gravado.expiraEm).toBeGreaterThan(Date.now() / 1000);
  });

  test.each([
    ['lista grande demais', { itens: Array.from({ length: LIMITES.itens + 1 }, () => ITEM) }],
    ['quantidade zero', { itens: [{ ...ITEM, quantidade: 0 }] }],
    ['quantidade quebrada', { itens: [{ ...ITEM, quantidade: 1.5 }] }],
    ['sem tamanho', { itens: [{ produtoId: 'x', quantidade: 1 }] }],
    ['HTML no tamanho (QA 23/12)', { itens: [{ ...ITEM, tamanho: '<img src=x onerror=window.__xss=1>' }] }],
    ['tamanho comprido demais', { itens: [{ ...ITEM, tamanho: 'GGGGGGG' }] }],
    ['id com caracteres estranhos', { itens: [{ ...ITEM, produtoId: '"><script>' }] }],
    ['quantidade negativa', { itens: [{ ...ITEM, quantidade: -3 }] }],
    ['quantidade acima de 10', { itens: [{ ...ITEM, quantidade: 11 }] }],
    ['produto que não existe (QA 2ª rodada)', { itens: [{ ...ITEM, produtoId: 'nao-existe' }] }],
    ['tamanho que o produto não tem (QA 2ª rodada)', { itens: [{ ...ITEM, tamanho: 'XXL' }] }],
    ['"único" em produto que tem tamanhos', { itens: [{ ...ITEM, tamanho: 'único' }] }],
    ['itens não é lista', { itens: 'tudo' }],
  ])('recusa %s com 400', async (_nome, corpo) => {
    expect((await handler(evento('PUT', 'sub-ana', corpo))).statusCode).toBe(400);
    expect(tabela.size).toBe(0);
  });

  test('sem token, 401', async () => {
    expect((await handler(evento('GET', null))).statusCode).toBe(401);
  });

  test('aceita os tamanhos do catálogo e o "único"', () => {
    for (const tamanho of ['P', 'M', 'G', 'GG', 'único']) {
      expect(validarItens([{ ...ITEM, tamanho }])).toEqual({ itens: [{ ...ITEM, tamanho }] });
    }
  });

  test('a recusa por catálogo diz qual produto ou tamanho falhou', async () => {
    const r = await handler(evento('PUT', 'sub-ana', { itens: [{ ...ITEM, tamanho: 'XXL' }] }));
    expect(JSON.parse(r.body).erro).toBe('Camisola Limonada: o tamanho "XXL" não está disponível.');
  });

  test('carrinho vazio é válido (depois da compra)', () => {
    expect(validarItens([])).toEqual({ itens: [] });
  });
});

describe('infra do carrinho', () => {
  const template = Template.fromStack(new PijamoonStack(new cdk.App(), 'TesteCarrinho'));

  test('GET e PUT /api/cart exigem login', () => {
    for (const rota of ['GET /api/cart', 'PUT /api/cart']) {
      template.hasResourceProperties('AWS::ApiGatewayV2::Route', { RouteKey: rota, AuthorizationType: 'JWT' });
    }
  });

  test('a Lambda do carrinho lê o catálogo, mas não grava nele', () => {
    const politicas = template.findResources('AWS::IAM::Policy');
    const doCarrinho = Object.entries(politicas).filter(([id]) => id.startsWith('CarrinhoFuncaoCarrinho'));
    const texto = JSON.stringify(doCarrinho);
    expect(texto).toContain('TabelaProdutos');
    const acoesNoCatalogo = doCarrinho
      .flatMap(([, p]: any) => p.Properties.PolicyDocument.Statement)
      .filter((d: any) => JSON.stringify(d.Resource).includes('TabelaProdutos'))
      .flatMap((d: any) => [].concat(d.Action));
    expect(acoesNoCatalogo.some((a: string) => /PutItem|UpdateItem|DeleteItem|BatchWrite/.test(a))).toBe(false);
  });

  test('a tabela de carrinhos tem TTL', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TimeToLiveSpecification: { AttributeName: 'expiraEm', Enabled: true },
      KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }],
    });
  });
});
