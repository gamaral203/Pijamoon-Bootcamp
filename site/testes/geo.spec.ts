/**
 * GEO: o catálogo precisa ser lido por buscadores e assistentes de IA, que
 * NÃO executam JavaScript. Estes testes abrem as páginas com o JavaScript
 * desligado e conferem que tudo bate com o catálogo (infra/dados/produtos.json).
 */
import { test, expect } from "@playwright/test";
import catalogo from "../../infra/dados/produtos.json" with { type: "json" };

const URL_LOJA = "https://dd63n35ax2yh8.cloudfront.net";
const preco = (valor: number) => `R$ ${valor.toFixed(2).replace(".", ",")}`;

test.describe("GEO: catálogo legível sem JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  for (const produto of catalogo) {
    test(`${produto.id}: conteúdo no HTML e JSON-LD fiel ao catálogo`, async ({ page }) => {
      const resposta = await page.goto(`/produto/${produto.id}.html`);
      expect(resposta?.status()).toBe(200);

      // o que um robô lê sem rodar JavaScript
      await expect(page.locator("h1")).toHaveText(produto.nome);
      await expect(page.locator("#detalhePreco")).toHaveText(preco(produto.preco));
      await expect(page.locator(".tamanho-opcao")).toHaveText(produto.tamanhos);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", `${URL_LOJA}/produto/${produto.id}.html`);

      const blocos = await page.locator('script[type="application/ld+json"]').allTextContents();
      const [ld, migalhas] = blocos.map((b) => JSON.parse(b));
      expect(ld["@type"]).toBe("Product");
      expect(ld.name).toBe(produto.nome);
      expect(ld.sku).toBe(produto.id);
      expect(ld.offers.price).toBe(produto.preco.toFixed(2));
      expect(ld.offers.priceCurrency).toBe("BRL");
      expect(ld.offers.url).toBe(`${URL_LOJA}/produto/${produto.id}.html`);
      expect(ld.image[0]).toBe(`${URL_LOJA}/${produto.imagem}`);
      expect(produto.descricao.startsWith(ld.description.replace(/\.$/, ""))).toBe(true);
      const tamanhos = ld.additionalProperty.find((a: { name: string }) => a.name === "Tamanhos disponíveis");
      expect(tamanhos.value).toBe(produto.tamanhos.join(", "));
      expect(migalhas["@type"]).toBe("BreadcrumbList");
    });
  }

  test("só o texto da página (como um robô lê) traz os tamanhos separados e nenhum \"não encontrado\"", async ({ request }) => {
    for (const p of catalogo) {
      const html = await (await request.get(`/produto/${p.id}.html`)).text();
      const texto = html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
      expect(texto).toContain(p.tamanhos.join(" "));
      expect(texto).not.toContain("não encontrado");
    }
  });

  test("sitemap.xml lista a home e todas as páginas de produto", async ({ request }) => {
    const xml = await (await request.get("/sitemap.xml")).text();
    expect(xml).toContain(`<loc>${URL_LOJA}/index.html</loc>`);
    for (const p of catalogo) expect(xml).toContain(`<loc>${URL_LOJA}/produto/${p.id}.html</loc>`);
  });

  test("llms.txt resume a loja com link e preço de cada produto", async ({ request }) => {
    const texto = await (await request.get("/llms.txt")).text();
    expect(texto.startsWith("# Pijamoon")).toBe(true);
    for (const p of catalogo) expect(texto).toContain(`[${p.nome}](${URL_LOJA}/produto/${p.id}.html)`);
    for (const p of catalogo) expect(texto).toContain(preco(p.preco));
  });

  test("robots.txt libera os buscadores e aponta o sitemap", async ({ request }) => {
    const robots = await (await request.get("/robots.txt")).text();
    expect(robots).toContain(`Sitemap: ${URL_LOJA}/sitemap.xml`);
    expect(robots).toMatch(/User-agent: \*\r?\nDisallow: \/api\//);
  });

  test("a home tem o JSON-LD da loja e a lista dos produtos", async ({ page }) => {
    await page.goto("/index.html");
    const blocos = (await page.locator('script[type="application/ld+json"]').allTextContents()).map((b) => JSON.parse(b));
    expect(blocos.find((b) => b["@type"] === "OnlineStore")?.name).toBe("Pijamoon");
    const lista = blocos.find((b) => b["@type"] === "ItemList");
    expect(lista.itemListElement).toHaveLength(catalogo.length);
  });
});

test("na vitrine, o card leva para a página estática do produto", async ({ page }) => {
  await page.goto("/index.html");
  const link = page.locator(".produto-card .produto-link").first();
  await expect(link).toHaveAttribute("href", /^produto\/[a-z0-9-]+\.html$/);
  await link.click();
  await expect(page.locator("#botaoAdicionar")).toBeVisible();
  await expect(page.locator("h1")).not.toBeEmpty();
});
