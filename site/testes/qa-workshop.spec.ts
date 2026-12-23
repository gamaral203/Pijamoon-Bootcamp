/**
 * Os achados do QA exploratório de 23/12/2026 (relatório do agente de QA,
 * depois do workshop), um teste por achado corrigido no front. Os da API
 * (sacola e checkout) e o das fontes da consultora estão nos testes da infra.
 */
import { test, expect, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import catalogo from "../../infra/dados/produtos.json" with { type: "json" };
import { vigiarErros } from "./ajuda";

const produto = catalogo.find((p) => p.id === "pijama-poa-dos-sonhos")!;
const preco = (valor: number) => valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" }).replace(/\s/g, " ");

/** Grava a sacola direto no localStorage, como o QA fez pelo console. */
async function gravarSacola(page: Page, itens: unknown[]) {
  await page.goto("/index.html");
  await page.evaluate((lista) => localStorage.setItem("pijamoon_carrinho", JSON.stringify(lista)), itens);
}

test.describe("QA de 23/12: sacola", () => {
  test("#1 HTML no tamanho não executa: o item é descartado e nada vira código", async ({ page }) => {
    const erros = vigiarErros(page);
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "<img src=x onerror=window.__xss=1>", quantidade: 1 }]);
    await page.goto("/carrinho/index.html");
    await expect(page.locator("#carrinhoVazio")).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await expect(page.locator(".carrinho-item-tamanho img")).toHaveCount(0);
    expect(erros).toEqual([]);
  });

  test("#2 quantidade negativa, quebrada e tamanho que não existe saem da sacola, com aviso", async ({ page }) => {
    await gravarSacola(page, [
      { produtoId: "camisola-limonada", tamanho: "P", quantidade: -3 },
      { produtoId: "pijama-laco-de-lua", tamanho: "M", quantidade: 1.5 },
      { produtoId: "pijama-laco-de-lua", tamanho: "XXL", quantidade: 1 },
      { produtoId: "produto-que-nao-existe", tamanho: "M", quantidade: 1 },
      { produtoId: produto.id, tamanho: "M", quantidade: 2 },
    ]);
    await page.goto("/carrinho/index.html");
    await expect(page.locator(".carrinho-item")).toHaveCount(1);
    await expect(page.locator("#carrinhoTotal")).toHaveText(preco(produto.preco * 2));
    await expect(page.locator("#badgeCarrinho")).toHaveText("2");
    await expect(page.locator("#avisoFlutuante")).toContainText("não eram válidos");
    // a sacola salva também foi limpa
    const salva = await page.evaluate(() => JSON.parse(localStorage.getItem("pijamoon_carrinho") ?? "[]"));
    expect(salva).toEqual([{ produtoId: produto.id, tamanho: "M", quantidade: 2 }]);
  });

  test("#2 o badge nunca mostra número quebrado", async ({ page }) => {
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "M", quantidade: 0.5 }]);
    await page.reload();
    await expect(page.locator("#badgeCarrinho")).toBeHidden();
  });

  test("#3 a página do produto para em 10 unidades, e a sacola avisa no limite", async ({ page }) => {
    await page.goto(`/produto/index.html?id=${produto.id}`);
    await page.locator('.tamanho-opcao[data-tamanho="M"]').click();
    for (let i = 0; i < 12; i++) {
      if (await page.locator("#qtdMais").isDisabled()) break;
      await page.locator("#qtdMais").click();
    }
    await expect(page.locator("#qtdValor")).toHaveText("10");
    await expect(page.locator("#qtdMais")).toBeDisabled();

    await page.locator("#botaoAdicionar").click();
    await expect(page.locator("#badgeCarrinho")).toHaveText("10");

    // mais uma vez: já tem 10, nada entra, e a página avisa (antes cortava calada)
    await page.waitForTimeout(1300); // o botão fica travado 1,2 s depois de adicionar
    await page.locator("#botaoAdicionar").click();
    await expect(page.locator("#avisoFlutuante")).toContainText("máximo por item");
    await expect(page.locator("#badgeCarrinho")).toHaveText("10");
  });

  test("#3 na sacola, o + para em 10", async ({ page }) => {
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "M", quantidade: 10 }]);
    await page.goto("/carrinho/index.html");
    await expect(page.locator(".btn-qtd-mais")).toBeDisabled();
  });

  test("#4 o − para em 1, e a lixeira tira o item com opção de desfazer", async ({ page }) => {
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "M", quantidade: 1 }]);
    await page.goto("/carrinho/index.html");
    await expect(page.locator(".btn-qtd-menos")).toBeDisabled();

    await page.locator(".carrinho-item-remover").click();
    await expect(page.locator("#carrinhoVazio")).toBeVisible();
    await expect(page.locator("#avisoFlutuante")).toContainText(`${produto.nome} (M) saiu da sacola.`);

    await page.locator("#avisoFlutuante button", { hasText: "Desfazer" }).click();
    await expect(page.locator(".carrinho-item")).toHaveCount(1);
    await expect(page.locator("#carrinhoTotal")).toHaveText(preco(produto.preco));
  });
});

test.describe("QA de 23/12: conteúdo e layout", () => {
  test("#5 o site e as políticas dizem a mesma coisa: frete grátis, sem desconto no Pix, atendimento por e-mail", async ({ page }) => {
    await page.goto("/index.html");
    const beneficios = page.locator(".beneficios-lista");
    await expect(beneficios).toContainText("Frete grátis");
    await expect(beneficios).toContainText("Atendimento por e-mail");
    await expect(beneficios).not.toContainText("WhatsApp");
    await expect(beneficios).not.toContainText("combinado");

    const politicas = fs.readFileSync(path.join(__dirname, "..", "..", "infra", "conhecimento", "politicas.md"), "utf8");
    expect(politicas).toContain("O frete é grátis em qualquer compra");
    expect(politicas).toContain("não há desconto no Pix");
    expect(politicas).not.toMatch(/R\$ 19,90|5% de desconto|parcel.*3 vezes|Boleto:|WhatsApp/i);
  });

  test("#6 em 1366×800, o menu Coleção cabe na tela e rola por dentro até o último item", async ({ page }) => {
    await page.setViewportSize({ width: 1366, height: 800 });
    await page.goto("/index.html");
    await page.locator(".nav-gatilho", { hasText: "Coleção" }).click();
    const painel = page.locator(".nav-painel.aberto");
    await expect(painel).toBeVisible();
    const caixa = (await painel.boundingBox())!;
    expect(caixa.y + caixa.height).toBeLessThanOrEqual(800);

    const ultimo = painel.locator("a").last();
    await ultimo.scrollIntoViewIfNeeded();
    await expect(ultimo).toBeInViewport();
  });

  test("@celular #9 com o menu aberto, a pílula da consultora sai da frente; fechada, ela é só o botão redondo", async ({ page }) => {
    await page.goto("/index.html");
    const botao = page.locator(".assistente-botao");
    await expect(botao).toBeVisible();
    expect((await botao.boundingBox())!.width).toBeLessThan(80);

    await page.locator(".menu-toggle, #botaoMenu, [aria-controls='navegacao']").first().click();
    await expect(page.locator("body")).toHaveClass(/menu-aberto/);
    await expect(botao).toBeHidden();
  });

  test("#9 o rodapé deixa espaço para a pílula: o último texto da página não fica atrás dela", async ({ page }) => {
    await page.goto("/index.html");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    const pilula = (await page.locator(".assistente-botao").boundingBox())!;
    const ultimoTexto = (await page.locator(".rodape-interno").boundingBox())!;
    expect(ultimoTexto.y + ultimoTexto.height).toBeLessThanOrEqual(pilula.y + 1);
  });
});

test.describe("QA de 23/12: esqueci minha senha (#10)", () => {
  test("pede o código, cria a senha nova no Cognito e não revela se o e-mail tem conta", async ({ page }) => {
    const chamadas: { acao: string; corpo: Record<string, unknown> }[] = [];
    await page.route("https://cognito-idp.us-east-1.amazonaws.com/", async (rota) => {
      const acao = String(rota.request().headers()["x-amz-target"]).split(".").pop()!;
      chamadas.push({ acao, corpo: rota.request().postDataJSON() });
      if (acao === "ForgotPassword") return rota.fulfill({ json: { CodeDeliveryDetails: { DeliveryMedium: "EMAIL" } } });
      if (acao === "ConfirmForgotPassword") return rota.fulfill({ json: {} });
      // o login depois da senha nova (SRP) não é o assunto deste teste
      return rota.fulfill({ status: 400, json: { __type: "NotAuthorizedException" } });
    });

    await page.goto("/login/index.html");
    await page.locator("#entrarEmail").fill("cliente@exemplo.com");
    await page.locator("#botaoEsqueci").click();
    await expect(page.locator("#formEsqueci")).toBeVisible();
    await expect(page.locator("#esqueciEmail")).toHaveValue("cliente@exemplo.com"); // já vem preenchido

    await page.locator("#formEsqueci button[type=submit]").click();
    await expect(page.locator("#formNovaSenha")).toBeVisible();
    await expect(page.locator("#novaSenhaTexto")).toContainText("Se houver uma conta com cliente@exemplo.com");

    await page.locator("#novaSenhaCodigo").fill("123456");
    await page.locator("#novaSenhaSenha").fill("senhanova123");
    await page.locator("#formNovaSenha button[type=submit]").click();
    await expect.poll(() => chamadas.map((c) => c.acao)).toContain("ConfirmForgotPassword");

    expect(chamadas[0]).toEqual({ acao: "ForgotPassword", corpo: { ClientId: "cliente-de-teste", Username: "cliente@exemplo.com" } });
    expect(chamadas.find((c) => c.acao === "ConfirmForgotPassword")!.corpo).toEqual({
      ClientId: "cliente-de-teste", Username: "cliente@exemplo.com", ConfirmationCode: "123456", Password: "senhanova123",
    });
  });

  test("código errado mostra o erro na tela", async ({ page }) => {
    await page.route("https://cognito-idp.us-east-1.amazonaws.com/", async (rota) => {
      const acao = String(rota.request().headers()["x-amz-target"]).split(".").pop();
      if (acao === "ForgotPassword") return rota.fulfill({ json: {} });
      return rota.fulfill({ status: 400, json: { __type: "CodeMismatchException" } });
    });
    await page.goto("/login/index.html");
    await page.locator("#botaoEsqueci").click();
    await page.locator("#esqueciEmail").fill("cliente@exemplo.com");
    await page.locator("#formEsqueci button[type=submit]").click();
    await page.locator("#novaSenhaCodigo").fill("000000");
    await page.locator("#novaSenhaSenha").fill("senhanova123");
    await page.locator("#formNovaSenha button[type=submit]").click();
    await expect(page.locator("#loginMensagem")).toHaveText("Código incorreto. Confira o e-mail e tente de novo.");
  });
});

test.describe("QA de 23/12: checkout", () => {
  const entrar = (page: Page) =>
    page.evaluate(() => localStorage.setItem("pijamoon_perfil", JSON.stringify({ email: "qa@example.com", nome: "QA" })));

  test("com a sacola vazia, o formulário não aparece antes de voltar para a sacola", async ({ page }) => {
    await page.goto("/index.html");
    await entrar(page);
    await page.addInitScript(() => {
      // anota se o formulário chegou a ficar visível em algum momento
      new MutationObserver(() => {
        const form = document.getElementById("checkoutConteudo");
        if (form && !form.hidden) sessionStorage.setItem("formApareceu", "sim");
      }).observe(document, { subtree: true, childList: true, attributes: true });
    });
    await page.goto("/checkout/index.html");
    await page.waitForURL(/carrinho\/index\.html/);
    expect(await page.evaluate(() => sessionStorage.getItem("formApareceu"))).toBeNull();
  });

  test("com itens, o formulário aparece normalmente", async ({ page }) => {
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "M", quantidade: 1 }]);
    await entrar(page);
    await page.goto("/checkout/index.html");
    await expect(page.locator("#checkoutConteudo")).toBeVisible();
  });

  test("se o navegador bloquear a cópia, o código Pix fica selecionado e aparece um aviso", async ({ page }) => {
    await gravarSacola(page, [{ produtoId: produto.id, tamanho: "M", quantidade: 1 }]);
    await entrar(page);
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("bloqueado")) } });
    });
    await page.goto("/checkout/index.html");
    await page.locator("#metodoPix").check();
    await page.locator("#botaoCopiarPix").click();
    await expect(page.locator(".aviso-flutuante")).toContainText("copie com Ctrl+C");
    const selecionado = await page.evaluate(() => window.getSelection()?.toString());
    expect(selecionado).toBe(await page.locator("#codigoPix").textContent());
  });
});
