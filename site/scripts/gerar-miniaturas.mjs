/**
 * Gera as miniaturas das fotos dos produtos (img/produtos/mini/), usadas nos
 * cards pequenos do chat da consultora.
 *
 * Por quê: as fotos têm 900×1350 e o card mostra 72×108. Reduzir 12 vezes de
 * uma vez deixa a foto serrilhada ("pixelada") no navegador. A miniatura é
 * reduzida aos poucos (metade por vez, com suavização de alta qualidade), em
 * 240×360: nítida até em tela de alta densidade (3×) e com ~15 KB.
 *
 * Usa o Chromium do Playwright (já instalado para os testes): não precisa de
 * biblioteca de imagem. Rode de novo quando entrar foto nova:
 *   npm run gerar:miniaturas
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const SITE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGEM = path.join(SITE, "img", "produtos");
const DESTINO = path.join(ORIGEM, "mini");
const LARGURA = 240;
const ALTURA = 360;

fs.mkdirSync(DESTINO, { recursive: true });
const fotos = fs.readdirSync(ORIGEM).filter((nome) => /\.jpe?g$/i.test(nome));

const navegador = await chromium.launch();
const pagina = await navegador.newPage();
for (const nome of fotos) {
  const dados = `data:image/jpeg;base64,${fs.readFileSync(path.join(ORIGEM, nome)).toString("base64")}`;
  const base64 = await pagina.evaluate(
    async ({ dados, largura, altura }) => {
      const img = new Image();
      img.src = dados;
      await img.decode();
      // recorta no centro para a proporção 2:3 (as fotos já são 2:3; é só garantia)
      const proporcao = largura / altura;
      let sw = img.naturalWidth;
      let sh = img.naturalHeight;
      if (sw / sh > proporcao) sw = Math.round(sh * proporcao);
      else sh = Math.round(sw / proporcao);
      let origem = document.createElement("canvas");
      origem.width = sw;
      origem.height = sh;
      origem.getContext("2d").drawImage(img, (img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh, 0, 0, sw, sh);
      // metade por vez até chegar perto do tamanho final, e depois o passo final
      while (origem.width / 2 >= largura) {
        const menor = document.createElement("canvas");
        menor.width = Math.round(origem.width / 2);
        menor.height = Math.round(origem.height / 2);
        const ctx = menor.getContext("2d");
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(origem, 0, 0, menor.width, menor.height);
        origem = menor;
      }
      const final = document.createElement("canvas");
      final.width = largura;
      final.height = altura;
      const ctx = final.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(origem, 0, 0, largura, altura);
      return final.toDataURL("image/jpeg", 0.86).split(",")[1];
    },
    { dados, largura: LARGURA, altura: ALTURA },
  );
  fs.writeFileSync(path.join(DESTINO, nome), Buffer.from(base64, "base64"));
}
await navegador.close();
console.log(`${fotos.length} miniaturas em img/produtos/mini/ (${LARGURA}×${ALTURA}).`);
