/**
 * gerar-geo.mjs — prepara o catálogo para ser encontrado por buscadores e
 * assistentes de IA (GEO), a partir da única fonte de verdade:
 * infra/dados/produtos.json.
 *
 * Gera (e versiona no Git, para quem avalia ver o resultado):
 *   - produto/<id>.html  uma página por produto, com o conteúdo já no HTML
 *                        (nome, preço, descrição, fotos, tamanhos) e os dados
 *                        estruturados (JSON-LD Product + Offer + Breadcrumb).
 *                        Robôs não executam JavaScript: sem isso, só veriam a
 *                        "casca" da página.
 *   - sitemap.xml        a lista de páginas que vale a pena ler.
 *   - llms.txt           um resumo da loja em Markdown, para assistentes de IA.
 *   - index.html         o bloco entre <!-- geo:inicio --> e <!-- geo:fim -->:
 *                        JSON-LD da loja e a lista dos produtos.
 *
 * Nada aqui é inventado: cada campo vem do produtos.json. Os "atributos"
 * (peças, cor, estampa...) foram propostos pelo Amazon Bedrock e revisados
 * à mão antes de entrar no catálogo (ver infra/scripts/enriquecer-catalogo.mjs).
 *
 * Uso:
 *   node scripts/gerar-geo.mjs             gera/atualiza os arquivos
 *   node scripts/gerar-geo.mjs --conferir  só confere (falha se algo estiver
 *                                          desatualizado; roda no build e no CI)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CATALOGO = path.join(SITE, "..", "infra", "dados", "produtos.json");
const URL_LOJA = "https://dd63n35ax2yh8.cloudfront.net";
const MARCA = "Pijamoon";
const CONFERIR = process.argv.includes("--conferir");

const produtos = JSON.parse(fs.readFileSync(CATALOGO, "utf8"));

/* ------------------------------------------------------------------ */

const escapar = (texto) =>
  String(texto).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const capitalizar = (texto) => texto.charAt(0).toUpperCase() + texto.slice(1);
const preco = (valor) => `R$ ${valor.toFixed(2).replace(".", ",")}`;
const urlDoProduto = (p) => `${URL_LOJA}/produto/${p.id}.html`;
const fotos = (p) => [p.imagem, p.imagemCostas].filter(Boolean).map((img) => `${URL_LOJA}/${img}`);
/** A descrição sem o "floreio" depois do travessão: só o que o produto é. */
const descricaoObjetiva = (p) => p.descricao.split(" — ")[0].replace(/\.?$/, ".");
/** JSON-LD dentro de <script>: "</" quebraria a tag, então vira "<\/". */
const jsonLd = (objeto, recuo) =>
  JSON.stringify(objeto, null, 2).replace(/<\//g, "<\\/").split("\n").map((l) => recuo + l).join("\n");

/** Nome legível de cada atributo revisado (campo "atributos" do produtos.json). */
const NOMES_DOS_ATRIBUTOS = {
  pecas: "Peças",
  cor: "Cor",
  estampa: "Estampa",
  manga: "Manga",
  comprimento: "Comprimento",
  detalhes: "Detalhes",
  usoIndicado: "Uso indicado",
};

function dadosEstruturados(p) {
  const atributos = Object.entries(p.atributos ?? {})
    .filter(([chave, valor]) => NOMES_DOS_ATRIBUTOS[chave] && valor)
    .map(([chave, valor]) => ({ "@type": "PropertyValue", name: NOMES_DOS_ATRIBUTOS[chave], value: valor }));
  atributos.push({ "@type": "PropertyValue", name: "Tamanhos disponíveis", value: p.tamanhos.join(", ") });

  return [
    {
      "@context": "https://schema.org",
      "@type": "Product",
      name: p.nome,
      sku: p.id,
      brand: { "@type": "Brand", name: MARCA },
      image: fotos(p),
      description: descricaoObjetiva(p),
      category: capitalizar(p.categoria),
      additionalProperty: atributos,
      offers: {
        "@type": "Offer",
        url: urlDoProduto(p),
        price: p.preco.toFixed(2),
        priceCurrency: "BRL",
        availability: "https://schema.org/InStock",
        itemCondition: "https://schema.org/NewCondition",
      },
    },
    {
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Início", item: `${URL_LOJA}/index.html` },
        { "@type": "ListItem", position: 2, name: capitalizar(p.categoria), item: `${URL_LOJA}/index.html#vitrine` },
        { "@type": "ListItem", position: 3, name: p.nome, item: urlDoProduto(p) },
      ],
    },
  ];
}

/** Troca um trecho do modelo e falha alto se ele não existir (o modelo mudou). */
function trocar(html, antes, depois) {
  if (!html.includes(antes)) throw new Error(`gerar-geo: não achei no modelo: ${antes}`);
  return html.replace(antes, depois);
}

function paginaDoProduto(modelo, p) {
  const resumo = `${descricaoObjetiva(p)} Tamanhos ${p.tamanhos.join(", ")}. ${preco(p.preco)}.`;
  const [ld, migalhas] = dadosEstruturados(p);
  let html = modelo;
  html = trocar(html, "<title>Produto — Pijamoon</title>", `<title>${escapar(p.nome)} — ${MARCA}</title>`);
  html = trocar(
    html,
    `<meta name="description" content="Detalhes do pijama Pijamoon: fotos, tamanhos e preço.">`,
    [
      `<meta name="description" content="${escapar(resumo)}">`,
      `  <link rel="canonical" href="${urlDoProduto(p)}">`,
      `  <meta property="og:type" content="product">`,
      `  <meta property="og:title" content="${escapar(p.nome)} — ${MARCA}">`,
      `  <meta property="og:description" content="${escapar(resumo)}">`,
      `  <meta property="og:image" content="${fotos(p)[0]}">`,
      `  <meta property="og:url" content="${urlDoProduto(p)}">`,
      ``,
      `  <!-- Gerado por scripts/gerar-geo.mjs a partir de infra/dados/produtos.json.`,
      `       Não edite à mão: rode "npm run gerar:geo". Dados estruturados (schema.org):`,
      `       o que buscadores e assistentes de IA leem sem executar o JavaScript. -->`,
      `  <script type="application/ld+json">`,
      jsonLd(ld, "  "),
      `  </script>`,
      `  <script type="application/ld+json">`,
      jsonLd(migalhas, "  "),
      `  </script>`,
    ].join("\n"),
  );
  html = trocar(html, "<body>", `<body data-produto="${p.id}">`);
  // conteúdo já no HTML: quem não roda JavaScript lê o produto; o ts/produto.ts
  // redesenha tudo igual quando roda (e liga os botões)
  html = trocar(
    html,
    `<p class="produto-breadcrumb" id="breadcrumb"></p>`,
    `<p class="produto-breadcrumb" id="breadcrumb"><a href="../index.html">Início</a> / ${escapar(capitalizar(p.categoria))} / ${escapar(p.nome)}</p>`,
  );
  html = trocar(
    html,
    `<img id="detalheImagem" src="" alt="" class="produto-imagem">`,
    `<img id="detalheImagem" src="../${p.imagem}" alt="${escapar(p.nome)}" class="produto-imagem" width="600" height="900">`,
  );
  html = trocar(html, `<span class="produto-categoria" id="detalheCategoria"></span>`, `<span class="produto-categoria" id="detalheCategoria">${escapar(capitalizar(p.categoria))}</span>`);
  html = trocar(html, `<h1 id="detalheNome"></h1>`, `<h1 id="detalheNome">${escapar(p.nome)}</h1>`);
  html = trocar(html, `<p class="produto-preco" id="detalhePreco"></p>`, `<p class="produto-preco" id="detalhePreco">${preco(p.preco)}</p>`);
  html = trocar(
    html,
    `<div class="produto-tamanhos" id="detalheTamanhos" role="group" aria-labelledby="rotuloTamanho"></div>`,
    `<div class="produto-tamanhos" id="detalheTamanhos" role="group" aria-labelledby="rotuloTamanho">${p.tamanhos
      .map((t, i) => `<button type="button" class="tamanho-opcao${i === 0 ? " selecionado" : ""}" data-tamanho="${t}">${t}</button>`)
      // espaço entre os botões: quem lê só o texto vê "P M G GG", e não "PMGGG"
      // (o container é flex, então o espaço não muda nada na tela)
      .join(" ")}</div>`,
  );
  html = trocar(html, `<p class="produto-descricao" id="detalheDescricao"></p>`, `<p class="produto-descricao" id="detalheDescricao">${escapar(p.descricao)}</p>`);
  // A página do produto existe, então a mensagem "Produto não encontrado" não
  // vai no HTML: escondida ou não, um robô que lê só o texto a veria junto com
  // o produto e ficaria em dúvida. O ts/produto.ts escreve a mensagem se precisar.
  html = trocar(
    html,
    `<p class="erro" id="detalheErro" hidden>Produto não encontrado. <a href="../index.html">Voltar pra loja</a>.</p>`,
    `<p class="erro" id="detalheErro" hidden></p>`,
  );
  return html;
}

function sitemap() {
  const urls = [`${URL_LOJA}/index.html`, `${URL_LOJA}/como-fiz/index.html`, ...produtos.map(urlDoProduto)];
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!-- Gerado por scripts/gerar-geo.mjs. Não edite à mão. -->`,
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">`,
    ...urls.map((u) => `  <url><loc>${u}</loc></url>`),
    `</urlset>`,
    ``,
  ].join("\n");
}

function llmsTxt() {
  const linhas = [
    `# ${MARCA}`,
    ``,
    `> Loja online de pijamas. Preços em reais (BRL). Todos os pijamas nos tamanhos ${[...new Set(produtos.flatMap((p) => p.tamanhos))].join(", ")}.`,
    ``,
    `Este arquivo é gerado a partir do catálogo da loja (scripts/gerar-geo.mjs). Cada produto tem uma página com dados estruturados (schema.org Product e Offer).`,
    ``,
    `## Produtos`,
    ``,
    ...produtos.map((p) => `- [${p.nome}](${urlDoProduto(p)}): ${descricaoObjetiva(p)} ${capitalizar(p.categoria)}. ${preco(p.preco)}. Tamanhos ${p.tamanhos.join(", ")}.`),
    ``,
    `## Páginas`,
    ``,
    `- [Vitrine](${URL_LOJA}/index.html): todos os pijamas, com busca por significado ("algo fresquinho pro verão").`,
    `- [Como fiz](${URL_LOJA}/como-fiz/index.html): como a loja foi construída na AWS.`,
    `- [Sitemap](${URL_LOJA}/sitemap.xml)`,
    ``,
  ];
  return linhas.join("\n");
}

function blocoDaHome() {
  const loja = {
    "@context": "https://schema.org",
    "@type": "OnlineStore",
    name: MARCA,
    url: `${URL_LOJA}/index.html`,
    description: "Loja online de pijamas.",
    currenciesAccepted: "BRL",
  };
  const lista = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: `Pijamas ${MARCA}`,
    itemListElement: produtos.map((p, i) => ({ "@type": "ListItem", position: i + 1, url: urlDoProduto(p), name: p.nome })),
  };
  return [
    `<!-- geo:inicio (gerado por scripts/gerar-geo.mjs; não edite à mão) -->`,
    `  <link rel="sitemap" type="application/xml" href="sitemap.xml">`,
    `  <script type="application/ld+json">`,
    jsonLd(loja, "  "),
    `  </script>`,
    `  <script type="application/ld+json">`,
    jsonLd(lista, "  "),
    `  </script>`,
    `  <!-- geo:fim -->`,
  ].join("\n");
}

/* ------------------------------------------------------------------ */

const arquivos = new Map();
const modelo = fs.readFileSync(path.join(SITE, "produto", "index.html"), "utf8").replace(/\r\n/g, "\n");
for (const p of produtos) arquivos.set(path.join("produto", `${p.id}.html`), paginaDoProduto(modelo, p));
arquivos.set("sitemap.xml", sitemap());
arquivos.set("llms.txt", llmsTxt());

const home = fs.readFileSync(path.join(SITE, "index.html"), "utf8").replace(/\r\n/g, "\n");
const blocoAtual = /<!-- geo:inicio[\s\S]*?<!-- geo:fim -->/;
arquivos.set(
  "index.html",
  blocoAtual.test(home) ? home.replace(blocoAtual, blocoDaHome()) : trocar(home, "</head>", `  ${blocoDaHome()}\n</head>`),
);

// páginas de produto que sobraram (produto saiu do catálogo)
const esperadas = new Set(produtos.map((p) => `${p.id}.html`));
const sobrando = fs.readdirSync(path.join(SITE, "produto")).filter((f) => f.endsWith(".html") && f !== "index.html" && !esperadas.has(f));

const desatualizados = [...arquivos].filter(([rel, conteudo]) => {
  const caminho = path.join(SITE, rel);
  return !fs.existsSync(caminho) || fs.readFileSync(caminho, "utf8").replace(/\r\n/g, "\n") !== conteudo;
});

if (CONFERIR) {
  const problemas = [...desatualizados.map(([rel]) => rel), ...sobrando.map((f) => `produto/${f} (sobrando)`)];
  if (problemas.length) {
    console.error(`GEO desatualizado (rode "npm run gerar:geo"):\n  ${problemas.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`GEO em dia: ${produtos.length} páginas de produto, sitemap.xml, llms.txt e home.`);
} else {
  for (const [rel, conteudo] of desatualizados) fs.writeFileSync(path.join(SITE, rel), conteudo);
  for (const f of sobrando) fs.unlinkSync(path.join(SITE, "produto", f));
  console.log(`GEO: ${desatualizados.length} arquivo(s) atualizado(s), ${sobrando.length} removido(s).`);
}
