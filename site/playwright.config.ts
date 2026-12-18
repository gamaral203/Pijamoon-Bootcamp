/**
 * Testes do front (Playwright): abrem o site num Chromium de verdade, servido
 * por testes/servidor.mjs, sem AWS. As chamadas de API que cada teste precisa
 * são simuladas com page.route. Rodar: npm run test:front
 */
import { defineConfig, devices } from "@playwright/test";

const PORTA = 4173;

export default defineConfig({
  testDir: "testes",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? "github" : "list",
  use: {
    baseURL: `http://localhost:${PORTA}`,
    reducedMotion: "reduce",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] }, grepInvert: /@celular/ },
    { name: "celular", use: { ...devices["Pixel 7"] }, grep: /@celular/ },
  ],
  webServer: {
    command: "node testes/servidor.mjs",
    url: `http://localhost:${PORTA}/index.html`,
    reuseExistingServer: !process.env.CI,
    env: { PORTA: String(PORTA) },
  },
});
