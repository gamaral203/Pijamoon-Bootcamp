/** Painel de busca que desce do topo ao clicar na busca do cabeçalho. */
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import catalogo from "../../infra/dados/produtos.json" with { type: "json" };
import { vigiarErros, abrirVitrine } from "./ajuda";

test.describe("Painel de busca", () => {
  test("clicar na busca abre o painel com os pijamas, e o resto da página fica inerte", async ({ page }) => {
    const erros = vigiarErros(page);
    await abrirVitrine(page);

    await page.locator("#busca").click();
    const painel = page.getByRole("dialog", { name: "Buscar pijamas" });
    await expect(painel).toBeVisible();
    await expect(page.locator("#buscaPainel")).toBeFocused();
    await expect(page.locator(".painel-busca-card")).toHaveCount(Math.min(8, catalogo.length));
    await expect(page.locator(".painel-busca-titulo")).toHaveText("comece pelos mais amados");
    expect(await page.locator("main").evaluate((el) => (el as HTMLElement).inert)).toBe(true);
    // a pílula da consultora aparece no painel, e a do canto sai
    await expect(page.locator(".painel-busca-ia")).toBeVisible();
    await expect(page.locator(".assistente-botao")).toBeHidden();
    expect(erros).toEqual([]);
  });

  test("digitar filtra os cards pelo nome; sem nome parecido, mostra o que a busca inteligente achou", async ({ page }) => {
    const chamadas: string[] = [];
    await page.route("**/api/products/search**", (rota) => {
      chamadas.push(new URL(rota.request().url()).searchParams.get("q")!);
      return rota.fulfill({ json: { modo: "semantica", resultados: [{ id: "camisola-limonada" }, { id: "pijama-canela-aconchego" }] } });
    });
    await abrirVitrine(page);
    await page.locator("#busca").click();

    await page.locator("#buscaPainel").fill("ursinho");
    const ursinhos = catalogo.filter((p) => p.nome.toLowerCase().includes("ursinho"));
    await expect(page.locator(".painel-busca-card")).toHaveCount(ursinhos.length);
    await expect(page.locator(".painel-busca-titulo")).toHaveText("pijamas com “ursinho”");
    await expect(page.locator(".painel-busca-card").first()).toHaveAttribute("href", /produto\/.+\.html$/);

    await page.locator("#buscaPainel").fill("algo fresco");
    await expect(page.locator(".painel-busca-titulo")).toHaveText("pijamas para “algo fresco”");
    await expect(page.locator(".painel-busca-card-nome")).toHaveText(["Camisola Limonada", "Pijama Canela Aconchego"]);
    // o painel e a vitrine por trás dele buscaram a mesma coisa: uma chamada só
    expect(chamadas).toEqual(["algo fresco"]);
  });

  test("a busca inteligente não achou nada: o aviso ocupa a largura e sugere a assistente", async ({ page }) => {
    await page.route("**/api/products/search**", (rota) => rota.fulfill({ json: { modo: "semantica", resultados: [] } }));
    await abrirVitrine(page);
    await page.locator("#busca").click();

    await page.locator("#buscaPainel").fill("pijama de seda");
    const aviso = page.locator(".painel-busca-vazio");
    await expect(aviso).toContainText("Não achei pijamas com isso");
    await expect(aviso).toContainText("assistente IA");
    const larguraAviso = (await aviso.boundingBox())!.width;
    const larguraLista = (await page.locator(".painel-busca-lista").boundingBox())!.width;
    expect(larguraAviso).toBeGreaterThan(larguraLista * 0.9);
  });

  test("se a busca inteligente falhar, o painel avisa sem quebrar", async ({ page }) => {
    await page.route("**/api/products/search**", (rota) => rota.fulfill({ status: 503, json: {} }));
    await abrirVitrine(page);
    await page.locator("#busca").click();
    await page.locator("#buscaPainel").fill("algo estranho");
    await expect(page.locator(".painel-busca-vazio")).toContainText("Não deu para usar a busca inteligente");
  });

  test("Enter fecha o painel e faz a busca inteligente na vitrine", async ({ page }) => {
    await page.route("**/api/products/search**", (rota) =>
      rota.fulfill({ json: { modo: "semantica", resultados: [{ id: "camisola-limonada" }] } }),
    );
    await abrirVitrine(page);
    await page.locator("#busca").click();
    await page.locator("#buscaPainel").fill("camisola");
    await page.locator("#buscaPainel").press("Enter");

    await expect(page.locator(".painel-busca")).toBeHidden();
    await expect(page.locator("#busca")).toHaveValue("camisola");
    await expect(page.locator(".produto-card")).toHaveCount(1);
    await expect(page.locator("#status")).toContainText("busca inteligente");
  });

  test("tem a logo da loja e as buscas populares; um chip já faz a busca", async ({ page }) => {
    let pergunta = "";
    await page.route("**/api/products/search**", (rota) => {
      pergunta = new URL(rota.request().url()).searchParams.get("q") ?? "";
      return rota.fulfill({ json: { modo: "semantica", resultados: [{ id: "pijama-jardim-encantado" }] } });
    });
    await abrirVitrine(page);
    await page.locator("#busca").click();

    await expect(page.locator(".painel-busca-logo .logo")).toBeVisible();
    const chips = page.getByRole("group", { name: "buscas populares" }).getByRole("button");
    await expect(chips).toHaveCount(6);

    await chips.filter({ hasText: "pijama de calça" }).click();
    await expect(page.locator(".painel-busca")).toBeHidden();
    await expect(page.locator(".produto-card")).toHaveCount(1);
    expect(pergunta).toBe("pijama de calça");
  });

  test("Esc fecha e devolve o foco à busca do cabeçalho sem reabrir; o painel passa no axe", async ({ page }) => {
    await abrirVitrine(page);
    await page.locator("#busca").click();
    await expect(page.locator(".painel-busca-card").first()).toBeVisible();

    const acessibilidade = await new AxeBuilder({ page }).include(".painel-busca-folha").analyze();
    expect(acessibilidade.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html.slice(0, 120)).join(" | ")}`)).toEqual([]);

    await page.keyboard.press("Escape");
    await expect(page.locator(".painel-busca")).toBeHidden();
    await expect(page.locator("#busca")).toBeFocused();
    expect(await page.locator("main").evaluate((el) => (el as HTMLElement).inert)).toBe(false);
  });

  test("a pílula do painel abre a consultora já com o que foi digitado", async ({ page }) => {
    const pedidos: { mensagem: string }[] = [];
    await page.route("**/api/assistente", async (rota) => {
      pedidos.push(rota.request().postDataJSON());
      await rota.fulfill({ json: { resposta: "Sugiro o Pijama Jardim Encantado.", fontes: [] } });
    });
    await abrirVitrine(page);
    await page.locator("#busca").click();
    await page.locator("#buscaPainel").fill("presente pra minha mãe");
    await page.locator(".painel-busca-ia").click();

    await expect(page.locator(".painel-busca")).toBeHidden();
    await expect(page.locator(".assistente-msg-cliente")).toHaveText("presente pra minha mãe");
    await expect(page.locator(".assistente-msg-assistente").last()).toContainText("Jardim Encantado");
    expect(pedidos[0].mensagem).toBe("presente pra minha mãe");
  });

  test("numa página de produto, Enter leva para a vitrine com a busca", async ({ page }) => {
    await page.route("**/api/products/search**", (rota) =>
      rota.fulfill({ json: { modo: "semantica", resultados: [{ id: "camisola-limonada" }] } }),
    );
    await page.goto("/produto/camisola-limonada.html");
    await page.locator("#busca").click();
    await page.locator("#buscaPainel").fill("camisola");
    await page.locator("#buscaPainel").press("Enter");

    await expect(page).toHaveURL(/index\.html\?q=camisola/);
    await expect(page.locator(".produto-card")).toHaveCount(1);
  });
});
