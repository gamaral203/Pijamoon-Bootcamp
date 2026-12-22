/** Chat da consultora virtual: a API é simulada (page.route); a de verdade usa o Bedrock. */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { vigiarErros, abrirVitrine } from "./ajuda";

const RESPOSTA = "Sugiro a Camisola Limonada, R$ 79,90: https://dd63n35ax2yh8.cloudfront.net/produto/camisola-limonada.html";

test.describe("Consultora virtual", () => {
  test("abre, manda a pergunta com o histórico e mostra a resposta com link do produto", async ({ page }) => {
    const erros = vigiarErros(page);
    const pedidos: { mensagem: string; historico: unknown[] }[] = [];
    await page.route("**/api/assistente", async (rota) => {
      pedidos.push(rota.request().postDataJSON());
      await rota.fulfill({ json: { resposta: RESPOSTA, fontes: [] } });
    });
    await abrirVitrine(page);

    const botao = page.locator(".assistente-botao");
    await botao.click();
    await expect(botao).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".assistente-msg-assistente").first()).toContainText("consultora virtual");

    await page.locator("#assistenteCampo").fill("quero um pijama fresquinho");
    await page.locator("#assistenteCampo").press("Enter");
    const resposta = page.locator(".assistente-msg-assistente").last();
    await expect(resposta).toContainText("Camisola Limonada, R$ 79,90");
    await expect(resposta.locator("a")).toHaveAttribute("href", /\/produto\/camisola-limonada\.html$/);
    expect(pedidos[0]).toEqual({ mensagem: "quero um pijama fresquinho", historico: [] });

    // segunda pergunta leva a conversa junto
    await page.locator("#assistenteCampo").fill("e no tamanho G?");
    await page.locator("#assistenteCampo").press("Enter");
    await expect(page.locator(".assistente-msg-cliente")).toHaveCount(2);
    expect(pedidos[1].historico).toEqual([
      { papel: "cliente", texto: "quero um pijama fresquinho" },
      { papel: "assistente", texto: RESPOSTA },
    ]);
    expect(erros).toEqual([]);
  });

  test("a sugestão pronta manda a pergunta, e a conversa continua ao trocar de página", async ({ page }) => {
    await page.route("**/api/assistente", (rota) => rota.fulfill({ json: { resposta: "Frete grátis a partir de R$ 150,00.", fontes: [] } }));
    await abrirVitrine(page);
    await page.locator(".assistente-botao").click();
    await page.locator(".assistente-sugestoes .chip", { hasText: "Qual o frete?" }).click();
    await expect(page.locator(".assistente-msg-assistente").last()).toHaveText("Frete grátis a partir de R$ 150,00.");

    await page.goto("/carrinho/index.html");
    await page.locator(".assistente-botao").click();
    await expect(page.locator(".assistente-msg-cliente")).toHaveText("Qual o frete?");
  });

  test("HTML na resposta do modelo aparece como texto, nunca vira código", async ({ page }) => {
    const ataque = '<img src=x onerror="window.invadido=1"> <a href="https://golpe.exemplo">clique</a>';
    await page.route("**/api/assistente", (rota) =>
      rota.fulfill({ json: { resposta: `${ataque} https://golpe.exemplo/pix`, fontes: [] } }),
    );
    await abrirVitrine(page);
    await page.locator(".assistente-botao").click();
    await page.locator("#assistenteCampo").fill("oi");
    await page.locator("#assistenteCampo").press("Enter");
    const resposta = page.locator(".assistente-msg-assistente").last();
    await expect(resposta).toContainText("<img src=x");
    await expect(resposta.locator("img, a")).toHaveCount(0); // link de fora da loja não vira link
    expect(await page.evaluate(() => (window as unknown as { invadido?: number }).invadido)).toBeUndefined();
  });

  test("link em Markdown vira link com o nome do produto; link de fora da loja fica como texto", async ({ page }) => {
    await page.route("**/api/assistente", (rota) =>
      rota.fulfill({
        json: {
          resposta: "Veja a [Camisola Limonada](https://dd63n35ax2yh8.cloudfront.net/produto/camisola-limonada.html). Ou [este site](https://golpe.exemplo).",
          fontes: [],
        },
      }),
    );
    await abrirVitrine(page);
    await page.locator(".assistente-botao").click();
    await page.locator("#assistenteCampo").fill("oi");
    await page.locator("#assistenteCampo").press("Enter");
    const resposta = page.locator(".assistente-msg-assistente").last();
    await expect(resposta.locator("a")).toHaveCount(1);
    await expect(resposta.locator("a")).toHaveText("Camisola Limonada");
    await expect(resposta).toContainText("Veja a Camisola Limonada. Ou este site (https://golpe.exemplo).");
  });

  test("limite de requisições e falha de rede viram mensagens amigáveis", async ({ page }) => {
    let vez = 0;
    await page.route("**/api/assistente", (rota) => (vez++ === 0 ? rota.fulfill({ status: 429, json: {} }) : rota.abort()));
    await abrirVitrine(page);
    await page.locator(".assistente-botao").click();
    await page.locator("#assistenteCampo").fill("oi");
    await page.locator("#assistenteCampo").press("Enter");
    await expect(page.locator(".assistente-msg-assistente").last()).toContainText("Muitas mensagens seguidas");
    await page.locator("#assistenteCampo").fill("oi de novo");
    await page.locator("#assistenteCampo").press("Enter");
    await expect(page.locator(".assistente-msg-assistente").last()).toContainText("Sem conexão");
  });

  test("Esc fecha o chat e devolve o foco ao botão; o painel aberto passa no axe", async ({ page }) => {
    await abrirVitrine(page);
    await page.locator(".assistente-botao").click();
    const { violations } = await new AxeBuilder({ page }).include(".assistente").withTags(["wcag2a", "wcag2aa"]).analyze();
    expect(violations.filter((v) => v.impact === "critical" || v.impact === "serious").map((v) => v.id)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(page.locator("#assistentePainel")).toBeHidden();
    await expect(page.locator(".assistente-botao")).toBeFocused();
  });
});

test.describe("Consultora virtual: fotos dos pijamas citados", () => {
  test("a resposta que cita pijamas mostra foto, nome e preço; id que não existe é ignorado", async ({ page }) => {
    const erros = vigiarErros(page);
    const resposta =
      "Opções até R$ 90: [Pijama Poá dos Sonhos](https://dd63n35ax2yh8.cloudfront.net/produto/pijama-poa-dos-sonhos.html), " +
      "[Camisola Limonada](https://dd63n35ax2yh8.cloudfront.net/produto/camisola-limonada.html) e " +
      "[um que não existe](https://dd63n35ax2yh8.cloudfront.net/produto/pijama-inventado.html). " +
      "De novo o Poá: https://dd63n35ax2yh8.cloudfront.net/produto/pijama-poa-dos-sonhos.html";
    await page.route("**/api/assistente", (rota) => rota.fulfill({ json: { resposta, fontes: [] } }));
    await abrirVitrine(page);

    await page.locator(".assistente-botao").click();
    await page.locator("#assistenteCampo").fill("presente até 90 reais");
    await page.locator("#assistenteCampo").press("Enter");

    const cards = page.locator(".assistente-produto");
    await expect(cards).toHaveCount(2); // sem repetir e sem o inventado
    await expect(cards.nth(0)).toContainText("Pijama Poá dos Sonhos");
    await expect(cards.nth(0)).toContainText("R$ 89,90");
    await expect(cards.nth(0)).toHaveAttribute("href", "/produto/pijama-poa-dos-sonhos.html");
    // a miniatura nítida, e não a foto grande de 900×1350
    await expect(cards.nth(1).locator("img")).toHaveAttribute("src", /^\/img\/produtos\/mini\/.+\.jpg$/);
    expect(await cards.nth(1).locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(240);

    // a conversa salva redesenha os cards ao trocar de página
    await page.goto("/como-fiz/index.html");
    await page.locator(".assistente-botao").click();
    await expect(page.locator(".assistente-produto")).toHaveCount(2);
    expect(erros).toEqual([]);
  });
});
