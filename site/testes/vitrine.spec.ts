import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import catalogo from "../../infra/dados/produtos.json" with { type: "json" };
import { vigiarErros, abrirVitrine } from "./ajuda";

test.describe("Vitrine", () => {
  test("mostra um card para cada produto do catálogo, sem erro no console", async ({ page }) => {
    const erros = vigiarErros(page);
    await abrirVitrine(page);
    await expect(page.locator(".produto-card")).toHaveCount(catalogo.length);
    expect(erros).toEqual([]);
  });

  test("o filtro de categoria mostra só os produtos dela, e 'todas' volta tudo", async ({ page }) => {
    await abrirVitrine(page);
    const daCategoria = catalogo.filter((p) => p.categoria === "camisola");

    await page.locator('#filtrosCategoria .chip[data-categoria="camisola"]').click();
    await expect(page.locator(".produto-card")).toHaveCount(daCategoria.length);
    await expect(page.locator('#filtrosCategoria .chip[data-categoria="camisola"]')).toHaveAttribute("aria-pressed", "true");

    await page.locator('#filtrosCategoria .chip[data-categoria="todas"]').click();
    await expect(page.locator(".produto-card")).toHaveCount(catalogo.length);
  });

  test("a busca por nome filtra na hora, sem chamar a API", async ({ page }) => {
    let chamouApi = false;
    await page.route("**/api/products/search**", (rota) => {
      chamouApi = true;
      return rota.abort();
    });
    await abrirVitrine(page);

    await page.locator("#busca").fill("ursinho");
    const esperados = catalogo.filter((p) => p.nome.toLowerCase().includes("ursinho"));
    await expect(page.locator(".produto-card")).toHaveCount(esperados.length);
    expect(chamouApi).toBe(false);

    await page.locator("#busca").fill("");
    await expect(page.locator(".produto-card")).toHaveCount(catalogo.length);
  });

  test("sem resultado por nome, usa a busca inteligente e mostra na ordem da API", async ({ page }) => {
    const ordem = ["camisola-limonada", "pijama-margaridas-da-noite"];
    await page.route("**/api/products/search**", (rota) =>
      rota.fulfill({ json: { modo: "semantica", resultados: ordem.map((id) => ({ id })) } }),
    );
    await abrirVitrine(page);

    await page.locator("#busca").fill("algo fresquinho pro verão");
    await expect(page.locator(".produto-card")).toHaveCount(2);
    await expect(page.locator(".produto-card .produto-nome")).toHaveText(
      ordem.map((id) => catalogo.find((p) => p.id === id)!.nome),
    );
    await expect(page.locator("#status")).toContainText("busca inteligente");
  });

  test("se a busca inteligente falhar, avisa e não quebra a vitrine", async ({ page }) => {
    await page.route("**/api/products/search**", (rota) => rota.fulfill({ status: 503, json: {} }));
    await abrirVitrine(page);

    await page.locator("#busca").fill("qualquer coisa estranha");
    await expect(page.locator("#status")).toContainText("Não deu para usar a busca inteligente");
  });

  test("passar o mouse no card troca para a segunda foto, e sair volta", async ({ page }) => {
    await abrirVitrine(page);
    const card = page.locator(".produto-card").filter({ hasText: "Camisola Limonada" });
    const wrapper = card.locator(".produto-imagem-wrapper");

    await card.hover();
    await expect(wrapper).toHaveClass(/mostrando-2/);
    await expect(card.locator(".produto-imagem-2")).toHaveAttribute("src", /.+/);

    await page.mouse.move(0, 0);
    await expect(wrapper).not.toHaveClass(/mostrando-2/);
  });

  test("o botão de tema troca para o escuro e lembra na próxima visita", async ({ page }) => {
    await abrirVitrine(page);
    const temaAntes = await page.locator("html").getAttribute("data-tema");

    await page.locator("#botaoTema").click();
    const temaDepois = await page.locator("html").getAttribute("data-tema");
    expect(temaDepois).not.toBe(temaAntes);

    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-tema", temaDepois!);
  });

  test("não tem problema grave de acessibilidade (axe)", async ({ page }) => {
    await abrirVitrine(page);
    const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
    const graves = violations.filter((v) => v.impact === "critical" || v.impact === "serious");
    expect(graves.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
  });

  test("@celular o menu abre como gaveta e fecha com Esc", async ({ page }) => {
    await abrirVitrine(page);
    const botao = page.locator("#botaoMenu");
    await botao.click();
    await expect(page.locator("body")).toHaveClass(/menu-aberto/);
    await expect(botao).toHaveAttribute("aria-expanded", "true");

    await page.keyboard.press("Escape");
    await expect(page.locator("body")).not.toHaveClass(/menu-aberto/);
  });
});
