/**
 * app.ts — lógica da vitrine (index.html): hero em carrossel, busca, filtro
 * por categoria e a grade de produtos.
 *
 * Tudo dentro de um único (function () { ... })() (uma IIFE — "Immediately
 * Invoked Function Expression") pra não vazar nenhuma dessas variáveis/
 * funções pro escopo global. Sem isso, se produto.ts também tivesse uma
 * variável chamada "catalogo", o TypeScript reclamaria de redeclaração —
 * mesmo os dois nunca rodando na mesma página — porque sem bundler/módulos
 * ele compila todo o projeto como se fosse um escopo só. Só shared.ts fica
 * de fato global, de propósito, porque as outras páginas precisam dele.
 */
(function () {
  // --- Referências aos elementos do HTML que este script manipula ---
  const containerProdutos = document.getElementById("produtos") as HTMLDivElement;
  const campoBusca = document.getElementById("busca") as HTMLInputElement;
  const formBusca = campoBusca.form as HTMLFormElement;
  const statusBusca = document.getElementById("status") as HTMLParagraphElement;
  const vitrine = document.getElementById("vitrine") as HTMLElement;

  const hero = document.getElementById("hero") as HTMLElement;
  const heroSlides = document.getElementById("heroSlides") as HTMLDivElement;
  const heroLegenda = document.getElementById("heroLegenda") as HTMLAnchorElement;
  const heroLegendaNome = document.getElementById("heroLegendaNome") as HTMLSpanElement;

  const categoriasLista = document.getElementById("categoriasLista") as HTMLUListElement;
  const filtrosCategoria = document.getElementById("filtrosCategoria") as HTMLDivElement;

  // catalogo guarda os produtos depois do fetch; categoriaAtual é o filtro ativo no momento
  let catalogo: Produto[] = [];
  let categoriaAtual = "todas";

  const reduzirMovimento = window.matchMedia("(prefers-reduced-motion: reduce)");
  const comportamentoRolagem = (): ScrollBehavior => (reduzirMovimento.matches ? "auto" : "smooth");

  /* ============================================================
   * Hero: carrossel com as fotos da coleção
   * ============================================================
   * As fotos são as mesmas "imagem" de cada produto do catálogo (nada de
   * foto extra). O carrossel troca sozinho a cada 6 s. Só fica parado se a
   * pessoa pediu para reduzir movimento no sistema (acessibilidade).
   */

  let heroProdutos: Produto[] = [];
  let heroIndice = 0;
  let heroTimer: number | undefined;

  function irParaSlideHero(indice: number): void {
    const slides = heroSlides.querySelectorAll<HTMLImageElement>(".hero-slide");
    if (slides.length === 0) return;

    heroIndice = (indice + slides.length) % slides.length;
    slides.forEach((slide, i) => slide.classList.toggle("ativo", i === heroIndice));

    // a legenda em cima da foto diz qual pijama é, e leva até ele
    const produto = heroProdutos[heroIndice];
    heroLegenda.href = linkDoProduto(produto);
    heroLegendaNome.textContent = produto.nome;
    heroLegenda.hidden = false;
  }

  function pararAutoplayHero(): void {
    if (heroTimer !== undefined) {
      window.clearInterval(heroTimer);
      heroTimer = undefined;
    }
  }

  function iniciarAutoplayHero(): void {
    pararAutoplayHero();
    if (reduzirMovimento.matches || heroProdutos.length < 2) return;
    heroTimer = window.setInterval(() => irParaSlideHero(heroIndice + 1), 6000);
  }

  function renderizarHero(produtos: Produto[]): void {
    if (produtos.length === 0) return;
    heroProdutos = produtos;

    heroSlides.innerHTML = produtos
      .map((produto, i) => {
        const foco = produto.focoHero ?? 45;
        const prioridade = i === 0 ? `loading="eager" fetchpriority="high"` : `loading="lazy"`;
        return `<img src="${produto.imagem}" alt="" class="hero-slide${i === 0 ? " ativo" : ""}" style="object-position: center ${foco}%" ${prioridade} decoding="async">`;
      })
      .join("");

    // o fundo "carregando" some quando a primeira foto chega
    const primeira = heroSlides.querySelector("img");
    const marcarCarregada = () => hero.classList.add("carregado");
    if (primeira?.complete) marcarCarregada();
    else primeira?.addEventListener("load", marcarCarregada, { once: true });

    irParaSlideHero(0);
    iniciarAutoplayHero();
  }

  reduzirMovimento.addEventListener("change", iniciarAutoplayHero);

  /* ============================================================
   * Categorias: menu do cabeçalho + "chips" em cima da vitrine
   * ============================================================
   * Os dois mostram a mesma escolha. As categorias saem do próprio
   * catálogo (uma categoria nova no banco aparece sozinha aqui).
   */

  const rotuloCategoria = (c: string) => (c === "todas" ? "Todas" : capitalizar(c));

  function popularCategorias(produtos: Produto[]): void {
    const categorias = ["todas", ...categoriasDoCatalogo(produtos)];
    categoriasLista.innerHTML = categorias
      .map((c) => `<li><button type="button" class="categoria-link" data-categoria="${c}">${rotuloCategoria(c)}</button></li>`)
      .join("");
    filtrosCategoria.innerHTML = categorias
      .map((c) => `<button type="button" class="chip" data-categoria="${c}" aria-pressed="false">${rotuloCategoria(c)}</button>`)
      .join("");
    marcarCategoria();
  }

  function marcarCategoria(): void {
    categoriasLista.querySelectorAll<HTMLButtonElement>(".categoria-link").forEach((botao) => {
      const ativo = botao.dataset.categoria === categoriaAtual;
      botao.classList.toggle("ativo", ativo);
      if (ativo) botao.setAttribute("aria-current", "true");
      else botao.removeAttribute("aria-current");
    });
    filtrosCategoria.querySelectorAll<HTMLButtonElement>(".chip").forEach((chip) => {
      const ativo = chip.dataset.categoria === categoriaAtual;
      chip.classList.toggle("ativo", ativo);
      chip.setAttribute("aria-pressed", String(ativo));
    });
  }

  function selecionarCategoria(categoria: string, rolarAteVitrine: boolean): void {
    categoriaAtual = categoria;
    marcarCategoria();
    fecharMenusSuspensos();
    ultimaPergunta = "";
    aplicarFiltros();
    if (rolarAteVitrine) vitrine.scrollIntoView({ behavior: comportamentoRolagem(), block: "start" });
  }

  // menu do cabeçalho: escolhe e desce até a vitrine
  categoriasLista.addEventListener("click", (evento: MouseEvent) => {
    const botao = (evento.target as Element).closest<HTMLButtonElement>(".categoria-link");
    if (botao?.dataset.categoria) selecionarCategoria(botao.dataset.categoria, true);
  });

  // chips: já estão na vitrine, só filtram
  filtrosCategoria.addEventListener("click", (evento: MouseEvent) => {
    const chip = (evento.target as Element).closest<HTMLButtonElement>(".chip");
    if (chip?.dataset.categoria) selecionarCategoria(chip.dataset.categoria, false);
  });

  /* ============================================================
   * Grade de produtos
   * ============================================================ */

  const iconeAnterior = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>`;
  const iconeProxima = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>`;
  const iconeSeta = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>`;
  const iconeLua = `<svg viewBox="0 0 24 24" width="56" height="56" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79Z"/></svg>`;

  /**
   * Monta o card de um produto. O nome é um link que "estica" por cima do
   * card inteiro (via CSS): clicar em qualquer lugar abre a página do
   * produto, e ainda funciona abrir em nova aba, usar o teclado e o leitor
   * de tela. As setinhas de trocar foto ficam por cima desse link.
   */
  function criarCardProduto(produto: Produto, indice: number, animar: boolean): HTMLElement {
    const card = document.createElement("article");
    card.className = animar ? "produto-card revelar" : "produto-card";
    card.style.setProperty("--atraso", `${(indice % 4) * 80}ms`);

    const temSegundaFoto = Boolean(produto.imagemCostas);

    card.innerHTML = `
      <div class="produto-imagem-wrapper">
        <img src="${produto.imagem}" alt="${produto.nome}, foto principal" loading="lazy" decoding="async" width="600" height="800" class="produto-imagem">
        ${temSegundaFoto ? `
          <img alt="${produto.nome}, segunda foto" aria-hidden="true" decoding="async" width="600" height="800" class="produto-imagem produto-imagem-2">
          <button type="button" class="btn-alternar-foto btn-anterior" aria-label="Foto anterior de ${produto.nome}">${iconeAnterior}</button>
          <button type="button" class="btn-alternar-foto btn-proxima" aria-label="Próxima foto de ${produto.nome}">${iconeProxima}</button>
          <div class="produto-fotos-dots" aria-hidden="true">
            <span class="dot ativo"></span>
            <span class="dot"></span>
          </div>
        ` : ""}
      </div>
      <div class="produto-info">
        <span class="produto-categoria">${capitalizar(produto.categoria)}</span>
        <h3 class="produto-nome"><a class="produto-link" href="${linkDoProduto(produto)}">${produto.nome}</a></h3>
        <p class="produto-descricao">${produto.descricao}</p>
        <div class="produto-rodape">
          <p class="produto-preco">${formatarPreco(produto.preco)}</p>
          <span class="produto-cta" aria-hidden="true"><span class="produto-cta-texto">Ver detalhes</span>${iconeSeta}</span>
        </div>
      </div>
    `;

    if (temSegundaFoto) {
      // As duas fotos ficam empilhadas; a segunda aparece com um fade (CSS)
      // quando o wrapper ganha a classe "mostrando-2".
      const wrapper = card.querySelector<HTMLDivElement>(".produto-imagem-wrapper")!;
      const foto1 = card.querySelector<HTMLImageElement>(".produto-imagem")!;
      const foto2 = card.querySelector<HTMLImageElement>(".produto-imagem-2")!;
      const pontos = card.querySelectorAll<HTMLSpanElement>(".dot");

      // A segunda foto só é baixada quando alguém mostra interesse no card
      // (hover ou setinha): a vitrine abre sem pesar o dobro.
      const carregarSegunda = () => {
        if (!foto2.getAttribute("src")) foto2.src = produto.imagemCostas as string;
      };

      const mostrarFoto = (indice: number) => {
        if (indice === 1) carregarSegunda();
        wrapper.classList.toggle("mostrando-2", indice === 1);
        foto1.setAttribute("aria-hidden", String(indice === 1));
        foto2.setAttribute("aria-hidden", String(indice === 0));
        pontos.forEach((ponto, i) => ponto.classList.toggle("ativo", i === indice));
      };
      const alternar = () => mostrarFoto(wrapper.classList.contains("mostrando-2") ? 0 : 1);

      card.querySelector(".btn-anterior")!.addEventListener("click", alternar);
      card.querySelector(".btn-proxima")!.addEventListener("click", alternar);

      // Mouse em cima do card: mostra a segunda foto; saiu, volta à principal.
      // Só para mouse de verdade: no toque, o "hover" emulado atrapalharia.
      card.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") mostrarFoto(1); });
      card.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") mostrarFoto(0); });
    }

    return card;
  }

  /** Cards "fantasma" que piscam enquanto os produtos não chegam. */
  function mostrarEsqueletos(quantidade: number): void {
    containerProdutos.setAttribute("aria-busy", "true");
    containerProdutos.innerHTML = Array.from({ length: quantidade }, () => `
      <div class="card-esqueleto" aria-hidden="true">
        <div class="esq-imagem"></div>
        <div class="esq-linha esq-curta"></div>
        <div class="esq-linha"></div>
        <div class="esq-linha esq-media"></div>
      </div>`).join("");
  }

  /** Nenhum produto: explica o que fazer e oferece voltar para todos. */
  function mostrarVazio(): void {
    const comBusca = campoBusca.value.trim().length > 0;
    containerProdutos.innerHTML = `
      <div class="vazio">
        ${iconeLua}
        <p class="vazio-titulo">Nenhum pijama por aqui</p>
        <p class="vazio-texto">${comBusca
          ? "Tente outras palavras ou aperte Enter: a busca inteligente entende o que você quis dizer."
          : "Nenhum pijama nesta categoria por enquanto."}</p>
        <button type="button" class="botao botao-secundario" id="botaoVerTodos">Ver todos os pijamas</button>
      </div>`;
    statusBusca.textContent = "Nenhum pijama encontrado.";

    document.getElementById("botaoVerTodos")!.addEventListener("click", () => {
      campoBusca.value = "";
      selecionarCategoria("todas", false);
      campoBusca.focus();
    });
  }

  /** Limpa a grade e desenha um card por produto, ou o estado "vazio". */
  function renderizarProdutos(lista: Produto[], animar = false): void {
    containerProdutos.removeAttribute("aria-busy");
    containerProdutos.innerHTML = "";

    if (lista.length === 0) {
      mostrarVazio();
      return;
    }

    lista.forEach((produto, i) => containerProdutos.appendChild(criarCardProduto(produto, i, animar)));
    statusBusca.textContent = lista.length === 1 ? "1 pijama encontrado." : `${lista.length} pijamas encontrados.`;
    if (animar) revelarAoRolar();
  }

  /** Os cards aparecem suavemente quando entram na tela (só na primeira montagem). */
  function revelarAoRolar(): void {
    const cards = containerProdutos.querySelectorAll<HTMLElement>(".revelar");
    if (!("IntersectionObserver" in window)) {
      cards.forEach((card) => card.classList.add("visivel"));
      return;
    }
    const observador = new IntersectionObserver((entradas) => {
      for (const entrada of entradas) {
        if (!entrada.isIntersecting) continue;
        const card = entrada.target;
        card.classList.add("visivel");
        observador.unobserve(card);
        // terminou de aparecer: volta a ser um card comum (o hover fica rápido de novo)
        card.addEventListener("transitionend", () => card.classList.remove("revelar", "visivel"), { once: true });
      }
    }, { rootMargin: "0px 0px -40px 0px" });
    cards.forEach((card) => observador.observe(card));
  }

  /* ============================================================
   * Busca + filtro por categoria
   * ============================================================ */

  /**
   * Aplica os dois filtros juntos (texto da busca E categoria selecionada)
   * sobre o catálogo completo, e redesenha a grade com o resultado. Chamada
   * toda vez que o usuário digita na busca ou troca de categoria.
   */
  function aplicarFiltros(): void {
    const termo = campoBusca.value.trim().toLowerCase();

    const filtrado = catalogo.filter((produto) => {
      const bateCategoria = categoriaAtual === "todas" || produto.categoria === categoriaAtual;
      const bateBusca = produto.nome.toLowerCase().includes(termo);
      return bateCategoria && bateBusca;
    });

    if (buscaAgendada) clearTimeout(buscaAgendada);

    // O filtro por nome não achou nada? Tenta pelo significado, depois de uma
    // pausa na digitação (debounce): assim não vai uma busca por letra.
    // Enquanto isso, a grade mostra os "fantasmas" em vez de "nenhum".
    if (termo.length >= 3 && filtrado.length === 0) {
      mostrarEsqueletos(3);
      statusBusca.textContent = "Procurando pelo significado…";
      buscaAgendada = setTimeout(() => buscarPorSignificado(campoBusca.value.trim()), 400);
      return;
    }

    renderizarProdutos(filtrado);
  }

  /* ============================================================
   * Busca inteligente (semântica)
   * ============================================================ */

  let buscaAgendada: ReturnType<typeof setTimeout> | null = null;
  let ultimaPergunta = "";

  /**
   * Procura pelo SIGNIFICADO, e não pelas palavras: "algo fresquinho pro
   * verão" acha a camisola de alcinha. Quem faz a mágica é a API
   * (GET /api/products/search, com embeddings do Titan v2 no Bedrock); aqui o site só
   * mostra os produtos na ordem que ela devolveu. Se a API não puder usar o
   * Bedrock, ela mesma responde com a busca por palavras (modo "palavras").
   */
  async function buscarPorSignificado(pergunta: string): Promise<void> {
    if (pergunta.length < 2 || pergunta === ultimaPergunta) return;
    ultimaPergunta = pergunta;
    statusBusca.textContent = "Procurando pelo significado…";

    try {
      const resposta = await fetch(`/api/products/search?q=${encodeURIComponent(pergunta)}`);
      if (!resposta.ok) throw new Error(String(resposta.status));
      const { modo, resultados }: { modo: string; resultados: { id: string }[] } = await resposta.json();

      // a pessoa continuou digitando enquanto a resposta vinha: ignora a velha
      if (campoBusca.value.trim() !== pergunta) return;

      const porId = new Map(catalogo.map((produto) => [produto.id, produto]));
      const lista = resultados
        .map((r) => porId.get(r.id))
        .filter((produto): produto is Produto => produto !== undefined)
        .filter((produto) => categoriaAtual === "todas" || produto.categoria === categoriaAtual);

      renderizarProdutos(lista);
      if (lista.length > 0 && modo === "semantica") {
        statusBusca.textContent = `✨ ${lista.length === 1 ? "1 pijama" : `${lista.length} pijamas`} pela busca inteligente.`;
      }
      // A busca fica no cabeçalho e a vitrine fica abaixo do carrossel: rola até
      // os resultados, senão quem buscou não vê nada mudar na tela.
      statusBusca.scrollIntoView({ behavior: comportamentoRolagem(), block: "start" });
    } catch {
      // sem conexão ou limite da API: fica o resultado do filtro por nome
      if (campoBusca.value.trim() !== pergunta) return;
      renderizarProdutos(catalogo.filter((p) => p.nome.toLowerCase().includes(pergunta.toLowerCase())));
      statusBusca.textContent = "Não deu para usar a busca inteligente agora.";
    }
  }

  /* ============================================================
   * Inicialização da página
   * ============================================================ */

  /** Erro ao carregar o catálogo: mensagem clara e um botão para tentar de novo. */
  function mostrarErroCatalogo(): void {
    containerProdutos.removeAttribute("aria-busy");
    containerProdutos.innerHTML = `
      <div class="vazio">
        ${iconeLua}
        <p class="vazio-titulo">Não deu para carregar os pijamas agora</p>
        <p class="vazio-texto">Confira sua conexão e tente de novo em instantes.</p>
        <button type="button" class="botao botao-primario" id="botaoTentarDeNovo">Tentar de novo</button>
      </div>`;
    statusBusca.textContent = "Erro ao carregar os produtos.";
    document.getElementById("botaoTentarDeNovo")!.addEventListener("click", carregarCatalogo);
  }

  /** Busca o catálogo e monta hero, menus e vitrine. */
  async function carregarCatalogo(): Promise<void> {
    mostrarEsqueletos(4);
    statusBusca.textContent = "Carregando os pijamas…";

    try {
      catalogo = await carregarProdutos();
    } catch (erro) {
      console.error(erro);
      mostrarErroCatalogo();
      return;
    }

    // ?categoria=... vem dos links do menu nas outras páginas
    const parametros = new URLSearchParams(window.location.search);
    const categoriaDaUrl = parametros.get("categoria");
    if (categoriaDaUrl && catalogo.some((p) => p.categoria === categoriaDaUrl)) categoriaAtual = categoriaDaUrl;

    renderizarHero(catalogo);
    preencherMenuColecao(catalogo);
    popularCategorias(catalogo);

    // ?q=... vem da busca feita no cabeçalho das outras páginas
    const perguntaDaUrl = (parametros.get("q") ?? "").trim().slice(0, 100);
    if (perguntaDaUrl) {
      campoBusca.value = perguntaDaUrl;
      aplicarFiltros();
      if (buscaAgendada) clearTimeout(buscaAgendada);
      buscarPorSignificado(perguntaDaUrl);
      return;
    }

    const filtrado = catalogo.filter((p) => categoriaAtual === "todas" || p.categoria === categoriaAtual);
    renderizarProdutos(filtrado, true);
    if (categoriaDaUrl) vitrine.scrollIntoView({ block: "start" });
  }

  /** O texto da busca mudou: refaz o filtro (e a busca inteligente pode rodar de novo). */
  function quandoTextoMudar(): void {
    ultimaPergunta = "";
    aplicarFiltros();
  }

  // "input": digitar ou apagar pelo teclado.
  // "search": o "x" de limpar dentro do campo (e o Esc). O <input type="search">
  // esvazia o campo e dispara só este evento; sem ouvir ele, o campo ficava
  // vazio e a vitrine continuava mostrando o resultado da busca anterior.
  campoBusca.addEventListener("input", quandoTextoMudar);
  campoBusca.addEventListener("search", quandoTextoMudar);

  // Enter = busca inteligente na hora, mesmo que o filtro por nome tenha achado algo.
  // Na home o formulário não navega: a busca acontece aqui mesmo.
  formBusca.addEventListener("submit", (evento: SubmitEvent) => {
    evento.preventDefault();
    if (buscaAgendada) clearTimeout(buscaAgendada);
    const pergunta = campoBusca.value.trim();
    if (pergunta) buscarPorSignificado(pergunta);
  });

  atualizarHeaderConta();
  carregarCatalogo();
})();
