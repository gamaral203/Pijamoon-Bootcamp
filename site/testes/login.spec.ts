/**
 * Login com SRP contra um "Cognito de mentira": o teste faz o papel do
 * servidor (salt, verificador, desafio B) e confere a prova que o navegador
 * manda. Se a matemática do ts/srp.ts estiver errada, a assinatura não bate.
 */
import { test, expect, type Page } from "@playwright/test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { vigiarErros } from "./ajuda";

// Pega N, g e as contas do próprio srp.js compilado (o mesmo que roda no navegador).
const srp = vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, "..", "js", "srp.js"), "utf8") + "\n;({ SRP_N, SRP_G, potenciaModular, hexComPadding })",
  { crypto: globalThis.crypto, atob, btoa, TextEncoder },
);
const { SRP_N: N, SRP_G: g, potenciaModular: pm, hexComPadding: pad } = srp as {
  SRP_N: bigint; SRP_G: bigint; potenciaModular: (b: bigint, e: bigint, m: bigint) => bigint; hexComPadding: (n: bigint) => string;
};
const H = (hex: string) => BigInt("0x" + createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex"));

const POOL = "Teste"; // parte depois do "_" em us-east-1_Teste (testes/servidor.mjs)
const USUARIO = "id-interno-123";
const EMAIL = "cliente@exemplo.com";
const SENHA = "SenhaBoa123";

/** Um JWT de mentira: o site só lê as claims (quem confere a assinatura é o API Gateway). */
function jwtFalso(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64(claims)}.assinatura`;
}
const ID_TOKEN = jwtFalso({ email: EMAIL, name: "Cliente Teste", exp: Math.floor(Date.now() / 1000) + 3600 });
const REFRESH = "refresh-token-de-teste-bem-comprido";

/** Simula o Cognito (InitiateAuth + RespondToAuthChallenge) e a /api/sessao. */
async function simularCognito(page: Page, senhaCadastrada: string) {
  const salt = randomBytes(16).toString("hex");
  const x = H(pad(BigInt("0x" + salt)) + createHash("sha256").update(`${POOL}${USUARIO}:${senhaCadastrada}`).digest("hex"));
  const v = pm(g, x, N);
  const k = H(pad(N) + pad(g));
  const b = BigInt("0x" + randomBytes(64).toString("hex"));
  const B = (k * v + pm(g, b, N)) % N;
  const secretBlock = randomBytes(32).toString("base64");
  let A = 0n;
  const chamadas = { sessao: [] as unknown[], senhaEnviada: false };

  await page.route("https://cognito-idp.us-east-1.amazonaws.com/", async (rota) => {
    const acao = rota.request().headers()["x-amz-target"];
    const corpo = rota.request().postDataJSON();
    if (JSON.stringify(corpo).includes(SENHA) || JSON.stringify(corpo).includes(senhaCadastrada)) chamadas.senhaEnviada = true;

    if (acao.endsWith("InitiateAuth")) {
      expect(corpo.AuthFlow).toBe("USER_SRP_AUTH");
      A = BigInt("0x" + corpo.AuthParameters.SRP_A);
      return rota.fulfill({
        contentType: "application/x-amz-json-1.1",
        json: { ChallengeName: "PASSWORD_VERIFIER", ChallengeParameters: { USER_ID_FOR_SRP: USUARIO, SALT: salt, SRP_B: B.toString(16), SECRET_BLOCK: secretBlock } },
      });
    }

    // RespondToAuthChallenge: confere a prova como o Cognito faria
    const r = corpo.ChallengeResponses;
    const u = H(pad(A) + pad(B));
    const S = pm((A * pm(v, u, N)) % N, b, N);
    const prk = createHmac("sha256", Buffer.from(pad(u), "hex")).update(Buffer.from(pad(S), "hex")).digest();
    const chave = createHmac("sha256", prk).update(Buffer.concat([Buffer.from("Caldera Derived Key"), Buffer.from([1])])).digest().subarray(0, 16);
    const esperado = createHmac("sha256", chave)
      .update(Buffer.concat([Buffer.from(POOL), Buffer.from(USUARIO), Buffer.from(secretBlock, "base64"), Buffer.from(r.TIMESTAMP)]))
      .digest("base64");

    if (r.PASSWORD_CLAIM_SIGNATURE !== esperado) {
      return rota.fulfill({ status: 400, contentType: "application/x-amz-json-1.1", json: { __type: "NotAuthorizedException", message: "Incorrect username or password." } });
    }
    return rota.fulfill({
      contentType: "application/x-amz-json-1.1",
      json: { AuthenticationResult: { IdToken: ID_TOKEN, RefreshToken: REFRESH, AccessToken: "acesso", ExpiresIn: 3600 } },
    });
  });

  await page.route("**/api/sessao", async (rota) => {
    chamadas.sessao.push({ metodo: rota.request().method(), cabecalho: rota.request().headers()["x-pijamoon-sessao"], corpo: rota.request().postDataJSON() });
    return rota.fulfill({ json: { idToken: ID_TOKEN } });
  });
  return chamadas;
}

async function entrar(page: Page, senha: string) {
  await page.goto("/login/index.html");
  await page.locator("#entrarEmail").fill(EMAIL);
  await page.locator("#entrarSenha").fill(senha);
  await page.locator("#formEntrar button[type=submit]").click();
}

test.describe("Login (SRP + sessão em cookie)", () => {
  test("senha certa: entra, a senha não sai do navegador e nenhum token fica no localStorage", async ({ page }) => {
    const erros = vigiarErros(page);
    const chamadas = await simularCognito(page, SENHA);
    await entrar(page, SENHA);

    await expect(page).not.toHaveURL(/\/login\//);
    await expect(page.locator("#contaNome")).toContainText("Cliente");
    expect(chamadas.senhaEnviada).toBe(false);

    // o refresh token foi UMA vez para /api/sessao, com o cabeçalho anti-CSRF
    expect(chamadas.sessao).toEqual([{ metodo: "POST", cabecalho: "1", corpo: { refreshToken: REFRESH } }]);

    const guardado = await page.evaluate(() => JSON.stringify(localStorage));
    expect(guardado).not.toContain(REFRESH);
    expect(guardado).not.toContain(ID_TOKEN);
    expect(erros).toEqual([]);
  });

  test("senha errada: o Cognito recusa a prova e o site mostra o erro", async ({ page }) => {
    await simularCognito(page, SENHA);
    await entrar(page, "SenhaErrada99");
    await expect(page.locator("#loginMensagem")).toBeVisible();
    await expect(page).toHaveURL(/\/login\//);
  });

  test("sair apaga perfil e sacola do navegador e encerra a sessão no servidor", async ({ page }) => {
    const chamadas = await simularCognito(page, SENHA);
    await page.route("**/api/cart", (rota) => rota.fulfill({ json: { itens: [] } }));
    await entrar(page, SENHA);
    await expect(page.locator("#contaNome")).toContainText("Cliente");

    await page.evaluate(() => localStorage.setItem("pijamoon_carrinho", JSON.stringify([{ produtoId: "x", tamanho: "M", quantidade: 1 }])));
    await page.evaluate(() => (window as unknown as { sairUsuario: () => void }).sairUsuario());

    const guardado = await page.evaluate(() => Object.keys(localStorage));
    expect(guardado).not.toContain("pijamoon_perfil");
    expect(guardado).not.toContain("pijamoon_carrinho");
    await expect.poll(() => chamadas.sessao.some((c) => (c as { metodo: string }).metodo === "DELETE")).toBe(true);
  });
});
