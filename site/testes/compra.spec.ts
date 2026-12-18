import { test, expect } from "@playwright/test";
import catalogo from "../../infra/dados/produtos.json" with { type: "json" };
import { vigiarErros } from "./ajuda";

const produto = catalogo.find((p) => p.id === "pijama-margaridas-da-noite")!;
const preco = (valor: number) => valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }).replace(/\s/g, " ");

test.describe("Produto e sacola", () => {
  test("a página do produto mostra nome, preço e tamanhos do catálogo", async ({ page }) => {
    const erros = vigiarErros(page);
    await page.goto(`/produto/index.html?id=${produto.id}`);
    await expect(page.locator("#detalheNome")).toHaveText(produto.nome);
    await expect(page.locator("#detalhePreco")).toHaveText(preco(produto.preco));
    await expect(page.locator(".tamanho-opcao")).toHaveText(produto.tamanhos);
    expect(erros).toEqual([]);
  });

  test("a página fixa com JSON-LD mostra o mesmo produto e o JSON-LD bate com o catálogo", async ({ page }) => {
    await page.goto(`/produto/${produto.id}.html`);
    await expect(page.locator("#detalheNome")).toHaveText(produto.nome);

    const jsonLd = JSON.parse((await page.locator('script[type="application/ld+json"]').textContent())!);
    expect(jsonLd.name).toBe(produto.nome);
    expect(jsonLd.offers.price).toBe(produto.preco.toFixed(2));
    expect(jsonLd.offers.priceCurrency).toBe("BRL");
  });

  test("produto que não existe mostra aviso, não quebra", async ({ page }) => {
    await page.goto("/produto/index.html?id=nao-existe");
    await expect(page.locator("#detalheErro")).toBeVisible();
  });

  test("adicionar à sacola: badge, itens, quantidade, total e remover", async ({ page }) => {
    await page.goto(`/produto/index.html?id=${produto.id}`);
    await page.locator('.tamanho-opcao[data-tamanho="G"]').click();
    await page.locator("#qtdMais").click(); // 2 unidades
    await page.locator("#botaoAdicionar").click();
    await expect(page.locator("#badgeCarrinho")).toHaveText("2");

    await page.goto("/carrinho/index.html");
    const item = page.locator(".carrinho-item");
    await expect(item).toHaveCount(1);
    await expect(item.locator(".carrinho-item-tamanho")).toHaveText("Tamanho: G");
    await expect(page.locator("#carrinhoTotal")).toContainText(preco(produto.preco * 2));

    await item.locator(".btn-qtd-mais").click();
    await expect(page.locator("#carrinhoTotal")).toContainText(preco(produto.preco * 3));

    await item.locator(".carrinho-item-remover").click();
    await expect(page.locator("#carrinhoVazio")).toBeVisible();
  });

  test("finalizar sem login leva para o login e volta para o checkout", async ({ page }) => {
    await page.goto(`/produto/index.html?id=${produto.id}`);
    await page.locator("#botaoAdicionar").click();
    await page.goto("/carrinho/index.html");
    await page.locator("#botaoFinalizar").click();
    await expect(page).toHaveURL(/\/login\/.*next=/);
  });

  test("caminho que não existe mostra a página 404 da loja", async ({ page }) => {
    const resposta = await page.goto("/nao/existe.html");
    expect(resposta?.status()).toBe(404);
    await expect(page.locator(".pagina-404")).toContainText("Esta página foi dormir");
  });
});
