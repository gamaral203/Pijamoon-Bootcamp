// Lambda da sessão sem AWS: o Cognito é um fetch falso.
const fetchFalso = jest.fn();
(global as any).fetch = fetchFalso;
process.env.AWS_REGION = 'us-east-1';
process.env.ID_CLIENTE_COGNITO = 'cliente-teste';

/* eslint-disable @typescript-eslint/no-require-imports */
const sessao = require('../../backend/sessao/index.mjs');
/* eslint-enable @typescript-eslint/no-require-imports */

const REFRESH = 'refresh-token-de-teste-com-mais-de-vinte-caracteres';
const evento = (metodo: string, caminho: string, extra: Record<string, unknown> = {}) => ({
  rawPath: caminho,
  requestContext: { http: { method: metodo } },
  headers: { 'x-pijamoon-sessao': '1' },
  ...extra,
});
const respostaCognito = (status: number, corpo: unknown) => ({ ok: status < 400, status, json: async () => corpo });

beforeEach(() => {
  fetchFalso.mockReset().mockResolvedValue(respostaCognito(200, { AuthenticationResult: { IdToken: 'id-token-novo' } }));
});

describe('Lambda da sessão', () => {
  test('guarda o refresh token num cookie HttpOnly, Secure, SameSite=Strict, só no caminho da sessão', async () => {
    const r = await sessao.handler(evento('POST', '/api/sessao', { body: JSON.stringify({ refreshToken: REFRESH }) }));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ idToken: 'id-token-novo' });
    const [cookie] = r.cookies;
    expect(cookie).toContain(`pijamoon_sessao=${REFRESH}`);
    for (const parte of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/sessao', 'Max-Age=2592000']) expect(cookie).toContain(parte);
    expect(r.headers['cache-control']).toBe('no-store');
  });

  test('confere o refresh token com o Cognito antes de guardar', async () => {
    fetchFalso.mockResolvedValue(respostaCognito(400, { __type: 'NotAuthorizedException' }));
    const r = await sessao.handler(evento('POST', '/api/sessao', { body: JSON.stringify({ refreshToken: REFRESH }) }));
    expect(r.statusCode).toBe(401);
    expect(r.cookies[0]).toContain('Max-Age=0'); // não guarda token inválido
  });

  test('renova o ID token a partir do cookie, sem o token passar pelo JavaScript', async () => {
    const r = await sessao.handler(evento('POST', '/api/sessao/renovar', { cookies: ['tema=escuro', `pijamoon_sessao=${REFRESH}`] }));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ idToken: 'id-token-novo' });
    const [url, opcoes] = fetchFalso.mock.calls[0];
    expect(url).toBe('https://cognito-idp.us-east-1.amazonaws.com/');
    expect(opcoes.headers['x-amz-target']).toBe('AWSCognitoIdentityProviderService.InitiateAuth');
    expect(JSON.parse(opcoes.body)).toEqual({
      ClientId: 'cliente-teste',
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      AuthParameters: { REFRESH_TOKEN: REFRESH },
    });
  });

  test('sem cookie, ou com o token vencido/revogado, responde 401 e apaga o cookie', async () => {
    expect((await sessao.handler(evento('POST', '/api/sessao/renovar'))).statusCode).toBe(401);
    fetchFalso.mockResolvedValue(respostaCognito(400, { __type: 'com.amazonaws#NotAuthorizedException' }));
    const r = await sessao.handler(evento('POST', '/api/sessao/renovar', { cookies: [`pijamoon_sessao=${REFRESH}`] }));
    expect(r.statusCode).toBe(401);
    expect(r.cookies[0]).toMatch(/^pijamoon_sessao=; Max-Age=0/);
  });

  test('Cognito fora do ar não derruba a sessão: 502, e o cookie fica', async () => {
    fetchFalso.mockRejectedValue(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    const r = await sessao.handler(evento('POST', '/api/sessao/renovar', { cookies: [`pijamoon_sessao=${REFRESH}`] }));
    expect(r.statusCode).toBe(502);
    expect(r.cookies).toBeUndefined();
  });

  test('sair revoga o token no Cognito e apaga o cookie', async () => {
    const r = await sessao.handler(evento('DELETE', '/api/sessao', { cookies: [`pijamoon_sessao=${REFRESH}`] }));
    expect(r.statusCode).toBe(204);
    expect(r.cookies[0]).toContain('Max-Age=0');
    const [, opcoes] = fetchFalso.mock.calls[0];
    expect(opcoes.headers['x-amz-target']).toBe('AWSCognitoIdentityProviderService.RevokeToken');
    expect(JSON.parse(opcoes.body)).toEqual({ ClientId: 'cliente-teste', Token: REFRESH });
  });

  test('sair apaga o cookie mesmo se a revogação falhar', async () => {
    fetchFalso.mockRejectedValue(new Error('fora do ar'));
    const r = await sessao.handler(evento('DELETE', '/api/sessao', { cookies: [`pijamoon_sessao=${REFRESH}`] }));
    expect(r.statusCode).toBe(204);
    expect(r.cookies[0]).toContain('Max-Age=0');
  });

  test('sem o cabeçalho anti-CSRF, recusa sem nem olhar o cookie', async () => {
    const r = await sessao.handler({ ...evento('POST', '/api/sessao/renovar', { cookies: [`pijamoon_sessao=${REFRESH}`] }), headers: {} });
    expect(r.statusCode).toBe(403);
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  test.each([[undefined], ['{}'], ['não é json'], [JSON.stringify({ refreshToken: 'curto' })]])('recusa corpo inválido (%s)', async (body) => {
    const r = await sessao.handler(evento('POST', '/api/sessao', { body }));
    expect(r.statusCode).toBe(400);
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  test('lerCookie acha o cookie certo no meio de outros', () => {
    expect(sessao.lerCookie({ cookies: ['a=1', ' pijamoon_sessao=abc=def', 'b=2'] })).toBe('abc=def');
    expect(sessao.lerCookie({})).toBeNull();
  });
});
