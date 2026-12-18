/**
 * Lambda da sessão: guarda o login num cookie que o JavaScript NÃO lê.
 *
 * Antes, os tokens do Cognito ficavam no localStorage do navegador. Qualquer
 * script da página lê o localStorage: se um dia entrasse um script malicioso
 * (XSS), ele levaria o refresh token, que vale 30 dias. Agora:
 *
 *   - o refresh token vai para um cookie HttpOnly (o JavaScript não enxerga),
 *     Secure (só HTTPS) e SameSite=Strict (outro site não consegue usá-lo);
 *   - o ID token (vale 1 hora) fica só na memória da página;
 *   - a cada página, o site pede um ID token novo aqui, e esta Lambda usa o
 *     cookie para pedir ao Cognito.
 *
 * Rotas (sem o authorizer: quem prova a identidade é o próprio cookie):
 *   POST   /api/sessao          { refreshToken } → guarda no cookie, devolve { idToken }
 *   POST   /api/sessao/renovar  (cookie)         → devolve { idToken }
 *   DELETE /api/sessao          (cookie)         → revoga o token e apaga o cookie
 *
 * Contra CSRF, além do SameSite=Strict, toda chamada precisa do cabeçalho
 * "x-pijamoon-sessao": um formulário de outro site não consegue mandá-lo, e
 * um fetch de outro site com ele esbarra no CORS (a API não libera).
 *
 * Nenhuma permissão da AWS: as operações usadas (InitiateAuth com
 * REFRESH_TOKEN_AUTH e RevokeToken) são públicas, só pedem o app client.
 */

const NOME_COOKIE = "pijamoon_sessao";
/** O cookie só vai nas chamadas de sessão, não no resto da API. */
const CAMINHO_COOKIE = "/api/sessao";
/** Mesma validade do refresh token no Cognito (ver infra/lib/autenticacao.ts). */
const VALIDADE_SEGUNDOS = 30 * 24 * 60 * 60;
export const CABECALHO_OBRIGATORIO = "x-pijamoon-sessao";

const cookieSessao = (valor, maxAge) =>
  `${NOME_COOKIE}=${valor}; Max-Age=${maxAge}; Path=${CAMINHO_COOKIE}; HttpOnly; Secure; SameSite=Strict`;

const resposta = (statusCode, corpo, cookies) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store" },
  ...(cookies ? { cookies } : {}),
  body: corpo === undefined ? "" : JSON.stringify(corpo),
});

/** Lê o refresh token do cookie (o API Gateway entrega os cookies numa lista). */
export function lerCookie(evento) {
  for (const cookie of evento.cookies ?? []) {
    const [nome, ...resto] = cookie.split("=");
    if (nome.trim() === NOME_COOKIE) return resto.join("=").trim() || null;
  }
  return null;
}

async function chamarCognito(operacao, corpo) {
  const resposta = await fetch(`https://cognito-idp.${process.env.AWS_REGION}.amazonaws.com/`, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": `AWSCognitoIdentityProviderService.${operacao}`,
    },
    body: JSON.stringify({ ClientId: process.env.ID_CLIENTE_COGNITO, ...corpo }),
    signal: AbortSignal.timeout(5000),
  });
  const dados = await resposta.json().catch(() => ({}));
  if (!resposta.ok) {
    const tipo = String(dados.__type ?? "Desconhecido").split("#").pop();
    throw Object.assign(new Error(`Cognito: ${tipo}`), { tipo });
  }
  return dados;
}

/** Troca o refresh token por um ID token novo. Lança erro se o token não vale mais. */
async function renovar(refreshToken) {
  const { AuthenticationResult } = await chamarCognito("InitiateAuth", {
    AuthFlow: "REFRESH_TOKEN_AUTH",
    AuthParameters: { REFRESH_TOKEN: refreshToken },
  });
  return AuthenticationResult.IdToken;
}

/** Token inválido/vencido (sessão acabou) × falha nossa ou do Cognito (tente de novo). */
const sessaoAcabou = (erro) => erro?.tipo === "NotAuthorizedException";

export const handler = async (evento) => {
  if (evento.headers?.[CABECALHO_OBRIGATORIO] !== "1") {
    return resposta(403, { erro: "Chamada de sessão sem o cabeçalho esperado." });
  }
  const metodo = evento.requestContext?.http?.method;
  const caminho = evento.rawPath;

  try {
    // Logo depois do login: o site entrega o refresh token UMA vez, e ele vai
    // para o cookie. Confere com o Cognito antes de guardar.
    if (metodo === "POST" && caminho === "/api/sessao") {
      let refreshToken;
      try {
        refreshToken = JSON.parse(evento.body ?? "").refreshToken;
      } catch {
        refreshToken = null;
      }
      if (typeof refreshToken !== "string" || refreshToken.length < 20 || refreshToken.length > 4000) {
        return resposta(400, { erro: "refreshToken ausente ou inválido." });
      }
      const idToken = await renovar(refreshToken);
      return resposta(200, { idToken }, [cookieSessao(refreshToken, VALIDADE_SEGUNDOS)]);
    }

    // A cada página: ID token novo a partir do cookie.
    if (metodo === "POST" && caminho === "/api/sessao/renovar") {
      const refreshToken = lerCookie(evento);
      if (!refreshToken) return resposta(401, { erro: "Sem sessão." });
      return resposta(200, { idToken: await renovar(refreshToken) });
    }

    // Sair: revoga o refresh token no Cognito (ele deixa de valer em qualquer
    // lugar) e apaga o cookie. Revogar é melhor esforço: o cookie sai de qualquer jeito.
    if (metodo === "DELETE" && caminho === "/api/sessao") {
      const refreshToken = lerCookie(evento);
      if (refreshToken) {
        await chamarCognito("RevokeToken", { Token: refreshToken }).catch((erro) =>
          console.error(`Não consegui revogar o token (${erro.tipo ?? erro.name}).`),
        );
      }
      return resposta(204, undefined, [cookieSessao("", 0)]);
    }

    return resposta(404, { erro: "Rota de sessão desconhecida." });
  } catch (erro) {
    if (sessaoAcabou(erro)) {
      // refresh token vencido ou revogado: a sessão acabou, e o cookie sai junto
      return resposta(401, { erro: "Sessão encerrada. Entre de novo." }, [cookieSessao("", 0)]);
    }
    console.error(`Falha na sessão (${erro.tipo ?? erro.name}).`);
    return resposta(502, { erro: "Não foi possível falar com o login agora." });
  }
};
