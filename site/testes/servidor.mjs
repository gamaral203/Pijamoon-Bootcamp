/**
 * Servidor dos testes do front: serve a pasta site/ como o CloudFront serviria,
 * sem falar com a AWS.
 *
 * - GET /api/products devolve o catálogo do repositório (infra/dados/produtos.json).
 * - /js/config.js é falso (no ar, quem gera é o deploy).
 * - Qualquer outra rota /api responde 404: cada teste simula o que precisa
 *   com page.route (busca inteligente, sessão, pedidos...).
 * - Caminho inexistente devolve a página 404.html, como o CloudFront liberado.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOGO = path.join(SITE, "..", "infra", "dados", "produtos.json");
const PORTA = Number(process.env.PORTA ?? 4173);
const TIPOS = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript",
  ".css": "text/css",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json",
};
const CONFIG = `window.PIJAMOON_CONFIG = { regiao: "us-east-1", idClienteCognito: "cliente-de-teste", idUserPool: "us-east-1_Teste" };`;

http
  .createServer((req, res) => {
    const caminho = decodeURIComponent(new URL(req.url, "http://x").pathname);

    if (caminho === "/api/products") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(fs.readFileSync(CATALOGO));
    }
    if (caminho.startsWith("/api/")) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end('{"erro":"rota não simulada no servidor de testes"}');
    }
    if (caminho === "/js/config.js") {
      res.writeHead(200, { "content-type": TIPOS[".js"] });
      return res.end(CONFIG);
    }

    let arquivo = path.join(SITE, caminho);
    if (!arquivo.startsWith(SITE)) arquivo = "";
    if (arquivo && fs.existsSync(arquivo) && fs.statSync(arquivo).isDirectory()) arquivo = path.join(arquivo, "index.html");
    if (!arquivo || !fs.existsSync(arquivo)) {
      res.writeHead(404, { "content-type": TIPOS[".html"] });
      return res.end(fs.readFileSync(path.join(SITE, "404.html")));
    }
    res.writeHead(200, { "content-type": TIPOS[path.extname(arquivo)] ?? "application/octet-stream" });
    fs.createReadStream(arquivo).pipe(res);
  })
  .listen(PORTA, () => console.log(`servidor de testes em http://localhost:${PORTA}/`));
