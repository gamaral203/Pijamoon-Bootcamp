/** Utilidades comuns aos testes do front. */
import { expect, type Page } from "@playwright/test";

/**
 * Junta os erros do console e as exceções da página. Cada teste confere no fim
 * que a lista ficou vazia: erro de JavaScript é bug, mesmo sem quebrar a tela.
 */
export function vigiarErros(page: Page): string[] {
  const erros: string[] = [];
  page.on("pageerror", (e) => erros.push(`exceção: ${e.message}`));
  page.on("console", (msg) => {
    // 404 de API que o teste não simulou é esperado (ex.: carrinho do servidor sem login)
    if (msg.type() === "error" && !msg.text().includes("404")) erros.push(`console: ${msg.text()}`);
  });
  return erros;
}

/** Abre a vitrine e espera os cards do catálogo aparecerem. */
export async function abrirVitrine(page: Page): Promise<void> {
  await page.goto("/index.html");
  await expect(page.locator(".produto-card").first()).toBeVisible();
}
