/**
 * shared.ts — código que TODAS as páginas usam.
 *
 * Este arquivo não tem import/export porque o projeto não usa bundler nem
 * módulos: cada página HTML carrega este script ANTES do seu próprio script
 * de página (app.ts, produto.ts, login.ts, carrinho.ts, checkout.ts), via
 * duas tags <script> em sequência. Como os dois rodam no mesmo escopo global
 * do navegador, tudo que é declarado aqui (a interface Produto, as funções)
 * fica disponível pro script da página seguinte usar direto, sem precisar
 * importar nada.
 *
 * Se você abrir qualquer outro .ts e ver uma função sendo chamada sem estar
 * declarada naquele arquivo, ela provavelmente está aqui.
 */

/** Formato de um produto no catálogo (o que GET /api/products devolve). */
interface Produto {
  id: string;
  nome: string;
  categoria: string;
  preco: number;
  descricao: string;
  imagem: string;
  /** Foto de costas — nem todo produto tem, por isso o "?" (opcional). */
  imagemCostas?: string;
  /** Ponto de foco vertical (0 a 100) usado só no carrossel do hero — ver ts/app.ts. */
  focoHero?: number;
  /** Tamanhos disponíveis (ex: ["P","M","G","GG"]) — usado na página de produto. */
  tamanhos?: string[];
}

/**
 * Busca o catálogo inteiro na API da loja (GET /api/products), servida pelo
 * mesmo domínio do site: CloudFront (/api/*) → API Gateway → Lambda → DynamoDB. A API
 * já devolve cada item no formato da interface Produto, então nenhum outro
 * arquivo (app.ts, produto.ts, carrinho.ts, checkout.ts) precisou mudar.
 */
async function carregarProdutos(): Promise<Produto[]> {
  const resposta = await fetch("/api/products");

  if (!resposta.ok) {
    throw new Error(`Falha ao carregar catálogo: ${resposta.status}`);
  }

  return resposta.json();
}

/** O que a busca inteligente (GET /api/products/search) devolve. */
interface RespostaBusca {
  modo: string;
  resultados: { id: string }[];
}

const buscasEmAndamento = new Map<string, Promise<RespostaBusca>>();

/**
 * Busca inteligente na API. A mesma pergunta feita ao mesmo tempo (o painel
 * de busca e a vitrine por trás dele) vira UMA chamada só: as duas telas
 * recebem a mesma promessa. Se falhar, sai do mapa para poder tentar de novo.
 */
function buscarNaApi(pergunta: string): Promise<RespostaBusca> {
  const guardada = buscasEmAndamento.get(pergunta);
  if (guardada) return guardada;
  const busca = fetch(`/api/products/search?q=${encodeURIComponent(pergunta)}`).then((resposta) => {
    if (!resposta.ok) throw new Error(String(resposta.status));
    return resposta.json() as Promise<RespostaBusca>;
  });
  buscasEmAndamento.set(pergunta, busca);
  busca.catch(() => buscasEmAndamento.delete(pergunta));
  return busca;
}

/** Formata um número em Real: 89.9 → "R$ 89,90". */
function formatarPreco(valor: number): string {
  return valor.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

/** Deixa a primeira letra maiúscula: "alcinha" → "Alcinha". Usado nas categorias. */
function capitalizar(texto: string): string {
  return texto.charAt(0).toUpperCase() + texto.slice(1);
}

/* ============================================================
 * Usuário e carrinho
 * ============================================================
 * Login com Amazon Cognito (ver ts/auth.ts e ts/srp.ts). Depois do feedback
 * do Desafio 1, nenhum token fica mais no localStorage:
 *
 *   - o refresh token (30 dias) fica num cookie HttpOnly, que o JavaScript
 *     não lê (guardado pela Lambda backend/sessao);
 *   - o ID token (1 hora) fica só na memória desta página (idTokenEmMemoria)
 *     e é pedido de novo a cada página;
 *   - no localStorage fica só o "perfil" (nome e e-mail), para o cabeçalho
 *     mostrar quem está logado sem esperar a rede. Não é credencial: sem o
 *     cookie, ele não abre nada na API.
 *
 * O ID token é um JWT: um JSON assinado, que qualquer um consegue LER, mas
 * ninguém consegue ALTERAR sem invalidar a assinatura (quem confere é o API Gateway).
 *
 * O carrinho continua no localStorage do visitante (carrinho no back-end é
 * um extra do roadmap).
 * ============================================================ */

interface Usuario {
  nome: string;
  email: string;
}

/** Um item guardado no carrinho: qual produto, em qual tamanho, quantos. */
interface ItemCarrinho {
  produtoId: string;
  tamanho: string;
  quantidade: number;
}

/** Chaves usadas no localStorage do navegador — nomes prefixados "pijamoon_"
 *  pra não colidir com nada de outro site guardado no mesmo navegador. */
const CHAVE_PERFIL = "pijamoon_perfil";
const CHAVE_CARRINHO = "pijamoon_carrinho";
/** Onde os tokens ficavam ANTES do ajuste: só é lido para migrar e apagar. */
const CHAVE_SESSAO_ANTIGA = "pijamoon_sessao";
/** Chave do login simulado antigo: só é apagada, para não sobrar lixo. */
const CHAVE_USUARIO_ANTIGA = "pijamoon_usuario";

/**
 * Lê o conteúdo (as "claims") de um JWT. O token tem três partes separadas
 * por ponto (cabeçalho.conteúdo.assinatura), e o conteúdo é um JSON em
 * Base64URL. Isto só LÊ o token: quem confere a assinatura é o API Gateway.
 */
function lerClaimsDoToken(token: string): Record<string, unknown> | null {
  try {
    const base64 = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)); // TextDecoder: acentos do nome em UTF-8
  } catch {
    return null;
  }
}

/** O ID token desta página (só em memória: some ao trocar de página). */
let idTokenEmMemoria: string | null = null;

/** Perfil a partir das claims do ID token (nome e e-mail), ou null. */
function perfilDoToken(idToken: string): Usuario | null {
  const claims = lerClaimsDoToken(idToken);
  if (!claims || typeof claims.email !== "string") return null;
  return { nome: typeof claims.name === "string" ? claims.name : claims.email, email: claims.email };
}

/** Guarda o ID token novo na memória e o perfil (nome e e-mail) no localStorage. */
function definirSessao(idToken: string): void {
  idTokenEmMemoria = idToken;
  const perfil = perfilDoToken(idToken);
  if (perfil) localStorage.setItem(CHAVE_PERFIL, JSON.stringify(perfil));
  localStorage.removeItem(CHAVE_USUARIO_ANTIGA);
}

/**
 * O usuário logado (pelo perfil guardado), ou null. Quem ainda tem os tokens
 * no formato antigo continua logado: o perfil sai do ID token antigo, e o
 * refresh token antigo vira cookie na primeira chamada (ver ts/auth.ts).
 */
function obterUsuario(): Usuario | null {
  try {
    const perfil = JSON.parse(localStorage.getItem(CHAVE_PERFIL) ?? "null");
    if (perfil && typeof perfil.email === "string" && typeof perfil.nome === "string") return perfil;
  } catch {
    // localStorage editado à mão: trata como "não logado" em vez de quebrar a página
  }
  try {
    const antiga = JSON.parse(localStorage.getItem(CHAVE_SESSAO_ANTIGA) ?? "null");
    return antiga?.idToken && antiga?.refreshToken ? perfilDoToken(antiga.idToken) : null;
  } catch {
    return null;
  }
}

/**
 * Sair: apaga o perfil e o token da memória, pede ao servidor para revogar o
 * login e apagar o cookie, e limpa o carrinho DO NAVEGADOR (o da conta segue
 * salvo no servidor e volta no próximo login). Sem isso, quem usasse o mesmo
 * navegador depois veria a sacola da conta anterior, e ela se juntaria à
 * sacola de outra conta no login seguinte.
 */
function sairUsuario(): void {
  idTokenEmMemoria = null;
  for (const chave of [CHAVE_PERFIL, CHAVE_SESSAO_ANTIGA, CHAVE_USUARIO_ANTIGA, CHAVE_CARRINHO, "pijamoon_mesclar_carrinho"]) {
    localStorage.removeItem(chave);
  }
  // a conversa com a consultora também sai daqui (a de quem é logado continua na conta, no servidor)
  sessionStorage.removeItem("pijamoon_conversa");
  // keepalive: o pedido termina mesmo que a página mude logo em seguida
  fetch("/api/sessao", { method: "DELETE", headers: { "x-pijamoon-sessao": "1" }, keepalive: true }).catch(() => {
    // sem rede: o cookie vence sozinho; o perfil e o carrinho já saíram daqui
  });
}

/** Lê a lista de itens do carrinho, ou array vazio se não tiver nada salvo. */
/** Limites da sacola, os mesmos da API (backend/carrinho e backend/checkout). */
const MAX_UNIDADES_POR_ITEM = 10;
const MAX_ITENS_NA_SACOLA = 20;

/**
 * Confere o FORMATO de um item vindo do localStorage ou do servidor: id e
 * tamanho só com letras, números e hífen, quantidade inteira de 1 a 10.
 * O localStorage é editável por qualquer um (e por qualquer script), então
 * nada dele entra na tela sem passar por aqui. Se o tamanho existe naquele
 * produto, quem confere é a página, com o catálogo (tamanhoDoProduto).
 */
function itemDeSacolaValido(item: unknown): item is ItemCarrinho {
  const i = item as Partial<ItemCarrinho> | null;
  return (
    typeof i?.produtoId === "string" && /^[a-z0-9-]{1,60}$/.test(i.produtoId) &&
    typeof i.tamanho === "string" && /^[\p{L}\d]{1,6}$/u.test(i.tamanho) &&
    Number.isInteger(i.quantidade) && (i.quantidade as number) >= 1 && (i.quantidade as number) <= MAX_UNIDADES_POR_ITEM
  );
}

/** O tamanho existe neste produto? (produto sem tamanhos aceita só "único") */
function tamanhoDoProduto(produto: Produto, tamanho: string): boolean {
  return produto.tamanhos?.length ? produto.tamanhos.includes(tamanho) : tamanho === "único";
}

/** Lê a sacola do localStorage, descartando o que não tem o formato certo. */
function obterCarrinho(): ItemCarrinho[] {
  const bruto = localStorage.getItem(CHAVE_CARRINHO);
  if (!bruto) return [];
  try {
    const lista: unknown = JSON.parse(bruto);
    return Array.isArray(lista) ? lista.filter(itemDeSacolaValido).slice(0, MAX_ITENS_NA_SACOLA) : [];
  } catch {
    return [];
  }
}

/** Troca &, <, >, " e ' pelas entidades HTML: o texto aparece como texto, nunca como código. */
function escaparHtml(texto: unknown): string {
  return String(texto).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Sobrescreve o carrinho inteiro no localStorage com a lista dada. */
function salvarCarrinho(itens: ItemCarrinho[]): void {
  localStorage.setItem(CHAVE_CARRINHO, JSON.stringify(itens));
  // avisa quem estiver ouvindo (ts/carrinho-sync.ts envia para o servidor)
  window.dispatchEvent(new CustomEvent("pijamoon:carrinho-mudou"));
}

/**
 * Adiciona um produto ao carrinho. Se o mesmo produto+tamanho já estiver lá
 * (ex: usuário volta na mesma peça e clica "adicionar" de novo), soma a
 * quantidade em vez de criar uma linha duplicada.
 */
/**
 * Põe o item na sacola, sem passar de 10 unidades por item. Devolve quantas
 * unidades entraram de fato (0 se já havia 10), para a página avisar.
 */
function adicionarAoCarrinho(produtoId: string, tamanho: string, quantidade: number): number {
  const itens = obterCarrinho();
  const existente = itens.find((item) => item.produtoId === produtoId && item.tamanho === tamanho);
  const jaTinha = existente?.quantidade ?? 0;
  const entram = Math.max(0, Math.min(quantidade, MAX_UNIDADES_POR_ITEM - jaTinha));
  if (entram === 0) return 0;

  if (existente) {
    existente.quantidade += entram;
  } else {
    if (itens.length >= MAX_ITENS_NA_SACOLA) return 0;
    itens.push({ produtoId, tamanho, quantidade: entram });
  }

  salvarCarrinho(itens);
  return entram;
}

/** Soma a quantidade de todos os itens — é o número que aparece no badge do carrinho. */
function contarItensCarrinho(): number {
  return obterCarrinho().reduce((total, item) => total + item.quantidade, 0);
}

/**
 * Atualiza o ícone de conta (entrar/sair), o nome ao lado dele, o número no
 * ícone de carrinho, e o botão de tema — tudo no cabeçalho. Chamada no
 * início de toda página que tem esses elementos (ver o "iniciar"/"iniciarX"
 * de cada script de página).
 *
 * "raiz" é o prefixo relativo pra voltar até a raiz do site: vazio na home
 * (index.html), "../" nas páginas de um nível abaixo (produto/, login/,
 * carrinho/, checkout/) — é assim que um mesmo botão "Entrar" sabe navegar
 * pra "login/index.html" estando na home, ou "../login/index.html" estando
 * dentro de produto/index.html.
 */
function atualizarHeaderConta(raiz: string = ""): void {
  const botaoConta = document.getElementById("botaoConta") as HTMLButtonElement | null;
  const contaNome = document.getElementById("contaNome") as HTMLSpanElement | null;
  const badgeCarrinho = document.getElementById("badgeCarrinho") as HTMLSpanElement | null;

  if (botaoConta) {
    const usuario = obterUsuario();

    if (usuario) {
      // logado: o botão de "entrar" vira "sair", mostra o primeiro nome,
      // e o clique passa a deslogar em vez de ir pra tela de login
      const primeiroNome = usuario.nome.split(" ")[0];
      botaoConta.title = `Sair (${primeiroNome})`;
      botaoConta.setAttribute("aria-label", `Sair (${primeiroNome})`);
      botaoConta.classList.add("logado");
      botaoConta.onclick = () => {
        sairUsuario();
        window.location.href = `${raiz}index.html`;
      };

      if (contaNome) {
        contaNome.textContent = primeiroNome;
        contaNome.hidden = false;
      }
      mostrarLinkPedidos(raiz, true);
    } else {
      // deslogado: botão volta a ser "entrar" e leva pra tela de login
      botaoConta.title = "Entrar";
      botaoConta.setAttribute("aria-label", "Entrar");
      botaoConta.classList.remove("logado");
      botaoConta.onclick = () => {
        window.location.href = `${raiz}login/index.html`;
      };

      if (contaNome) {
        contaNome.textContent = "";
        contaNome.hidden = true;
      }
      mostrarLinkPedidos(raiz, false);
    }
  }

  if (badgeCarrinho) {
    const total = contarItensCarrinho();
    badgeCarrinho.textContent = String(total);
    // esconde a bolinha do badge quando o carrinho está vazio, em vez de mostrar "0"
    badgeCarrinho.hidden = total === 0;
    // o número subiu (alguém acabou de pôr algo na sacola): a bolinha "pula"
    if (ultimoTotalCarrinho >= 0 && total > ultimoTotalCarrinho) {
      badgeCarrinho.classList.remove("pulou");
      void badgeCarrinho.offsetWidth; // reinicia a animação
      badgeCarrinho.classList.add("pulou");
    }
    ultimoTotalCarrinho = total;
  }

  atualizarBotaoTema();
  ligarCabecalho(raiz);
}

/** Último número mostrado na sacola (-1 = ainda não mostrou nenhum). */
let ultimoTotalCarrinho = -1;

/**
 * Mostra (ou esconde) o ícone "Meus pedidos" no cabeçalho, ao lado do nome.
 * Ele é criado por código, e não escrito em cada HTML, porque só existe
 * para quem está logado.
 */
function mostrarLinkPedidos(raiz: string, visivel: boolean): void {
  let link = document.getElementById("linkPedidos") as HTMLAnchorElement | null;
  if (!visivel) {
    link?.remove();
    return;
  }
  if (link) return;

  const contaNome = document.getElementById("contaNome");
  if (!contaNome) return;
  link = document.createElement("a");
  link.id = "linkPedidos";
  link.className = "icone-header";
  link.href = `${raiz}pedidos/index.html`;
  link.title = "Meus pedidos";
  link.setAttribute("aria-label", "Meus pedidos");
  // ícone de "recibo": uma folha com linhas
  link.innerHTML =
    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2h12v20l-3-2-3 2-3-2-3 2V2Z"/><path d="M9 7h6M9 11h6M9 15h4"/></svg>';
  if (window.location.pathname.includes("/pedidos/")) link.classList.add("ativo");
  contaNome.after(link);
}

/* ============================================================
 * Modo escuro
 * ============================================================
 * Alternável por um botão no cabeçalho e salvo no localStorage. O <head> de
 * cada página já aplica o tema salvo antes do CSS carregar (um scriptzinho
 * inline, pra evitar o "flash" de tema claro que trocaria pra escuro um
 * instante depois) — aqui só cuidamos do botão em si e da troca em tempo
 * real. As cores de cada tema ficam no css/style.css, em variáveis CSS que
 * mudam de valor conforme o atributo data-tema no <html>.
 * ============================================================ */

const CHAVE_TEMA = "pijamoon_tema";

/** Ícone de lua — mostrado quando o tema ATUAL é claro (clique troca pra escuro). */
const ICONE_LUA = `
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/>
  </svg>
`;

/** Ícone de sol — mostrado quando o tema ATUAL é escuro (clique troca pra claro). */
const ICONE_SOL = `
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="4"/>
    <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>
  </svg>
`;

/** Lê o tema salvo no localStorage ("escuro" ou "claro", padrão claro). */
function temaAtual(): string {
  return localStorage.getItem(CHAVE_TEMA) === "escuro" ? "escuro" : "claro";
}

/**
 * Aplica um tema: seta o atributo data-tema no <html> (é isso que o CSS lê
 * pra trocar as variáveis de cor — ver :root[data-tema="escuro"] no
 * style.css), salva a escolha, e atualiza o ícone do botão.
 */
function aplicarTema(tema: string): void {
  document.documentElement.dataset.tema = tema;
  localStorage.setItem(CHAVE_TEMA, tema);
  atualizarBotaoTema();
}

/** Troca claro↔escuro. Chamada quando o usuário clica no botão de tema. */
function alternarTema(): void {
  aplicarTema(temaAtual() === "escuro" ? "claro" : "escuro");
}

/** Atualiza o ícone/tooltip do botão de tema pra refletir o tema atual, e liga o clique nele. */
function atualizarBotaoTema(): void {
  const botaoTema = document.getElementById("botaoTema") as HTMLButtonElement | null;
  if (!botaoTema) return;

  const escuro = temaAtual() === "escuro";
  botaoTema.innerHTML = escuro ? ICONE_SOL : ICONE_LUA;
  botaoTema.title = escuro ? "Modo claro" : "Modo escuro";
  botaoTema.setAttribute("aria-label", botaoTema.title);
  botaoTema.onclick = alternarTema;
}

/* ============================================================
 * Cabeçalho: menus "Coleção" e "Categorias" e o menu do celular
 * ============================================================
 * O cabeçalho é o mesmo HTML nas 7 páginas. Os dois menus suspensos são
 * botões que abrem um painel (aria-expanded diz se está aberto). No
 * celular, a navegação inteira vira uma gaveta que sai da esquerda.
 *
 * Os painéis são preenchidos com o catálogo. A home já tem o catálogo e
 * preenche na hora (ver ts/app.ts); nas outras páginas, ele só é buscado
 * quando a pessoa abre um dos menus, para não gastar uma chamada à API
 * à toa.
 * ============================================================ */

/** true depois que os menus do cabeçalho receberam a lista de produtos. */
let menusDoCabecalhoPreenchidos = false;
let cabecalhoLigado = false;

/** Link para a página de um produto, a partir da raiz do site. */
function linkDoProduto(produto: Produto, raiz: string = ""): string {
  // página estática de cada produto (gerada por scripts/gerar-geo.mjs): o
  // mesmo endereço que buscadores e assistentes de IA encontram no sitemap
  return `${raiz}produto/${encodeURIComponent(produto.id)}.html`;
}

/** Categorias presentes no catálogo, sem repetir, em ordem alfabética. */
function categoriasDoCatalogo(produtos: Produto[]): string[] {
  return [...new Set(produtos.map((p) => p.categoria))].sort();
}

/** Menu "Coleção": uma linha por produto, com foto, nome e preço. */
function preencherMenuColecao(produtos: Produto[], raiz: string = ""): void {
  const lista = document.getElementById("colecaoLista");
  if (!lista) return;
  lista.innerHTML = produtos
    .map(
      (p) => `
      <li>
        <a class="colecao-link" href="${linkDoProduto(p, raiz)}">
          <img src="${raiz}${p.imagem}" alt="" width="44" height="58" loading="lazy" decoding="async">
          <span class="colecao-nome">${p.nome}</span>
          <span class="colecao-preco">${formatarPreco(p.preco)}</span>
        </a>
      </li>`,
    )
    .join("");
  menusDoCabecalhoPreenchidos = true;
}

/** Menu "Categorias" fora da home: cada categoria é um link para a vitrine já filtrada. */
function preencherMenuCategoriasComLinks(produtos: Produto[], raiz: string): void {
  const lista = document.getElementById("categoriasLista");
  if (!lista) return;
  lista.innerHTML = ["todas", ...categoriasDoCatalogo(produtos)]
    .map((c) => {
      const href = c === "todas" ? `${raiz}index.html#vitrine` : `${raiz}index.html?categoria=${encodeURIComponent(c)}#vitrine`;
      return `<li><a class="categoria-link" href="${href}">${c === "todas" ? "Todas" : capitalizar(c)}</a></li>`;
    })
    .join("");
}

/** Busca o catálogo e preenche os dois menus (só fora da home, e só uma vez). */
async function preencherMenusSobDemanda(raiz: string): Promise<void> {
  if (menusDoCabecalhoPreenchidos) return;
  menusDoCabecalhoPreenchidos = true; // evita duas buscas se abrir os dois menus rápido
  try {
    const produtos = await carregarProdutos();
    preencherMenuColecao(produtos, raiz);
    preencherMenuCategoriasComLinks(produtos, raiz);
  } catch {
    menusDoCabecalhoPreenchidos = false; // deixa tentar de novo na próxima abertura
    for (const id of ["colecaoLista", "categoriasLista"]) {
      const lista = document.getElementById(id);
      if (lista) lista.innerHTML = `<li class="nav-painel-aviso">Não deu para carregar agora.</li>`;
    }
  }
}

/** Fecha os menus suspensos abertos (menos o "exceto", se informado). */
function fecharMenusSuspensos(exceto?: HTMLElement): void {
  document.querySelectorAll<HTMLButtonElement>(".nav-gatilho[aria-expanded='true']").forEach((gatilho) => {
    if (gatilho === exceto) return;
    gatilho.setAttribute("aria-expanded", "false");
    document.getElementById(gatilho.getAttribute("aria-controls") ?? "")?.classList.remove("aberto");
  });
}

/** Partes da página que ficam "inertes" (sem foco nem clique) com a gaveta aberta. */
const FORA_DA_GAVETA = "main, footer, .cabecalho-busca, .cabecalho-acoes, .logo, #botaoMenu, .pular-conteudo";

function abrirMenuCelular(): void {
  document.body.classList.add("menu-aberto");
  document.getElementById("botaoMenu")?.setAttribute("aria-expanded", "true");
  const fundo = document.getElementById("menuFundo");
  if (fundo) fundo.hidden = false;
  document.querySelectorAll<HTMLElement>(FORA_DA_GAVETA).forEach((el) => (el.inert = true));
  document.getElementById("botaoFecharMenu")?.focus();
}

function fecharMenuCelular(devolverFoco: boolean): void {
  if (!document.body.classList.contains("menu-aberto")) return;
  document.body.classList.remove("menu-aberto");
  const botaoMenu = document.getElementById("botaoMenu");
  botaoMenu?.setAttribute("aria-expanded", "false");
  const fundo = document.getElementById("menuFundo");
  if (fundo) fundo.hidden = true;
  document.querySelectorAll<HTMLElement>(FORA_DA_GAVETA).forEach((el) => (el.inert = false));
  if (devolverFoco) botaoMenu?.focus();
}

/** Liga os menus do cabeçalho. Roda uma vez por página (chamada por atualizarHeaderConta). */
function ligarCabecalho(raiz: string): void {
  if (cabecalhoLigado || !document.querySelector(".cabecalho")) return;
  cabecalhoLigado = true;

  document.querySelectorAll<HTMLButtonElement>(".nav-gatilho").forEach((gatilho) => {
    gatilho.addEventListener("click", () => {
      const painel = document.getElementById(gatilho.getAttribute("aria-controls") ?? "");
      if (!painel) return;
      const abrir = gatilho.getAttribute("aria-expanded") !== "true";
      fecharMenusSuspensos(gatilho);
      gatilho.setAttribute("aria-expanded", String(abrir));
      painel.classList.toggle("aberto", abrir);
      if (abrir) preencherMenusSobDemanda(raiz);
    });
  });

  // clicar fora fecha o menu; clicar num link de dentro também (ele leva a outro lugar)
  document.addEventListener("click", (evento) => {
    const alvo = evento.target as Element;
    if (!alvo.closest(".nav-item") || alvo.closest(".nav-painel a")) fecharMenusSuspensos();
  });

  // Esc fecha primeiro o menu suspenso, depois a gaveta do celular
  document.addEventListener("keydown", (evento) => {
    if (evento.key !== "Escape") return;
    const aberto = document.querySelector<HTMLButtonElement>(".nav-gatilho[aria-expanded='true']");
    if (aberto) {
      fecharMenusSuspensos();
      aberto.focus();
    } else {
      fecharMenuCelular(true);
    }
  });

  document.getElementById("botaoMenu")?.addEventListener("click", abrirMenuCelular);
  document.getElementById("botaoFecharMenu")?.addEventListener("click", () => fecharMenuCelular(true));
  document.getElementById("menuFundo")?.addEventListener("click", () => fecharMenuCelular(false));
  document.getElementById("menuPrincipal")?.addEventListener("click", (evento) => {
    if ((evento.target as Element).closest("a, .categoria-link")) fecharMenuCelular(false);
  });
  // a tela cresceu até o layout de computador com a gaveta aberta: fecha
  window.matchMedia("(min-width: 1024px)").addEventListener("change", (m) => {
    if (m.matches) fecharMenuCelular(false);
  });

  // sombra discreta no cabeçalho quando a página rola
  const cabecalho = document.querySelector(".cabecalho") as HTMLElement;
  const marcarRolagem = () => cabecalho.classList.toggle("rolou", window.scrollY > 8);
  window.addEventListener("scroll", marcarRolagem, { passive: true });
  marcarRolagem();
}

/* ============================================================
 * Aviso flutuante ("Adicionado à sacola")
 * ============================================================ */

let avisoTimer: number | undefined;

/**
 * Mostra um aviso curto no rodapé da tela, com uma ação opcional: um link
 * ("Ver sacola") ou um botão ("Desfazer"). Some sozinho. O texto entra com
 * textContent, nunca como HTML.
 */
function mostrarAviso(
  mensagem: string,
  acao?: { texto: string; href: string } | { texto: string; aoClicar: () => void },
  duracaoMs = 4000,
): void {
  let aviso = document.getElementById("avisoFlutuante");
  if (!aviso) {
    aviso = document.createElement("div");
    aviso.id = "avisoFlutuante";
    aviso.className = "aviso-flutuante";
    aviso.setAttribute("role", "status");
    document.body.appendChild(aviso);
  }
  aviso.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;
  const texto = document.createElement("span");
  texto.textContent = mensagem;
  aviso.appendChild(texto);
  if (acao && "href" in acao) {
    const link = document.createElement("a");
    link.href = acao.href;
    link.textContent = acao.texto;
    aviso.appendChild(link);
  } else if (acao) {
    const botao = document.createElement("button");
    botao.type = "button";
    botao.className = "aviso-flutuante-acao";
    botao.textContent = acao.texto;
    botao.addEventListener("click", () => {
      aviso!.classList.remove("visivel");
      acao.aoClicar();
    });
    aviso.appendChild(botao);
  }
  aviso.classList.remove("visivel");
  void aviso.offsetWidth;
  aviso.classList.add("visivel");
  window.clearTimeout(avisoTimer);
  avisoTimer = window.setTimeout(() => aviso!.classList.remove("visivel"), duracaoMs);
}
