/**
 * Avisa os buscadores do IndexNow (Bing, Yandex e outros; a busca do ChatGPT
 * usa o índice do Bing) que as páginas do sitemap existem ou mudaram.
 *
 * Como funciona: a chave fica publicada na raiz do site (c83640d12db4574a47eeabe2ded68efc.txt),
 * o que prova que quem avisa é dono do domínio. Rode depois do deploy:
 *   npm run avisar:buscadores
 * Resposta 200 ou 202 = recebido. Não garante indexação, só pede a visita.
 */
const URL_LOJA = "https://dd63n35ax2yh8.cloudfront.net";
const CHAVE = "c83640d12db4574a47eeabe2ded68efc";

const sitemap = await (await fetch(`${URL_LOJA}/sitemap.xml`)).text();
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
if (urls.length === 0) throw new Error("indexnow: o sitemap publicado veio sem URLs");

const chavePublicada = await (await fetch(`${URL_LOJA}/${CHAVE}.txt`)).text();
if (chavePublicada.trim() !== CHAVE) throw new Error("indexnow: a chave ainda não está no ar (faça o deploy antes)");

const resposta = await fetch("https://api.indexnow.org/indexnow", {
  method: "POST",
  headers: { "content-type": "application/json; charset=utf-8" },
  body: JSON.stringify({ host: new URL(URL_LOJA).host, key: CHAVE, keyLocation: `${URL_LOJA}/${CHAVE}.txt`, urlList: urls }),
});
console.log(`IndexNow: ${urls.length} URL(s) enviadas, resposta ${resposta.status} ${resposta.statusText}`);
if (!resposta.ok) {
  console.log(await resposta.text());
  process.exit(1);
}
