/*
 * busca-painel.ts — o painel de busca que desce do topo ao clicar na busca do
 * cabeçalho (inspirado na busca da Natura).
 *
 * - A barra vai para o centro e se "completa sozinha" com exemplos
 *   ("estou buscando por pijama de ursinho"), mostrando o que dá para buscar.
 * - Ao lado, a pílula da consultora virtual: abre o chat (e, se já houver
 *   texto digitado, manda esse texto como pergunta).
 * - Logo abaixo, chips de "buscas populares": um clique já faz a busca.
 * - Embaixo, os pijamas da loja, filtrados pelo nome enquanto se digita.
 *   Nenhum nome bate? Depois de uma pausa na digitação, o painel pergunta à
 *   busca inteligente e mostra o que ela achou ("algo fresco" → camisola).
 * - Enter faz a busca de sempre (a do cabeçalho): na home, a busca
 *   inteligente; nas outras páginas, leva para a home com ?q=...
 *
 * Na home, o texto digitado aqui também vai para o campo do cabeçalho, então
 * a vitrine filtra na hora por trás do painel, como antes.
 */
(() => {
  const campoCabecalho = document.getElementById("busca") as HTMLInputElement | null;
  const formCabecalho = campoCabecalho?.form;
  if (!campoCabecalho || !formCabecalho) return;

  // "index.html" na home, "../index.html" nas outras páginas: a raiz é o resto
  const raiz = (formCabecalho.getAttribute("action") ?? "index.html").replace(/index\.html$/, "");
  const MAXIMO_CARDS = 8;
  const EXEMPLOS_BUSCA = ["pijama de ursinho", "camisola fresquinha", "pijama de calça", "estampa de flores", "presente pra mãe"];
  const BUSCAS_POPULARES = ["pijama de ursinho", "camisola", "pijama de calça", "estampa de flores", "presente pra namorada", "algo fresquinho pro verão"];
  const EXEMPLOS_ASSISTENTE = ["qual tamanho eu uso?", "pijama pra dar de presente", "qual o frete?", "pijama fresquinho pro verão"];
  const ICONE_LUPA = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`;

  const painel = document.createElement("div");
  painel.className = "painel-busca";
  painel.hidden = true;
  painel.innerHTML = `
    <div class="painel-busca-fundo"></div>
    <section class="painel-busca-folha" role="dialog" aria-modal="true" aria-label="Buscar pijamas">
      <div class="painel-busca-topo">
        <div class="painel-busca-logo"></div>
        <div class="painel-busca-centro">
        <form class="painel-busca-form" role="search">
          <label class="sr-only" for="buscaPainel">Buscar pijamas</label>
          <input type="search" id="buscaPainel" maxlength="100" autocomplete="off" placeholder="estou buscando por ${EXEMPLOS_BUSCA[0]}">
          <button type="submit" class="painel-busca-lupa" aria-label="Buscar">${ICONE_LUPA}</button>
        </form>
        <button type="button" class="pilula-ia painel-busca-ia">
          <span class="assistente-icone" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/><path class="assistente-brilho" d="M16.5 3.5v3M15 5h3M20 8.5v2M19 9.5h2"/></svg>
          </span>
          <span class="sr-only">assistente IA Pijamoon: perguntar à consultora virtual</span>
        <span class="assistente-chamada" aria-hidden="true">
            <span class="assistente-chamada-titulo">assistente IA Pijamoon</span>
            <span class="assistente-chamada-exemplo"><span class="painel-busca-ia-texto">${EXEMPLOS_ASSISTENTE[0]}</span><span class="assistente-cursor"></span></span>
          </span>
          <svg class="assistente-seta" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </button>
        </div>
        <button type="button" class="painel-busca-fechar" aria-label="Fechar a busca">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
      <div class="painel-busca-populares">
        <p class="painel-busca-subtitulo" id="buscasPopulares">buscas populares</p>
        <div class="painel-busca-chips" role="group" aria-labelledby="buscasPopulares"></div>
      </div>
      <p class="painel-busca-titulo">comece pelos mais amados</p>
      <div class="painel-busca-lista" aria-live="polite"></div>
    </section>`;
  document.body.appendChild(painel);

  const folha = painel.querySelector<HTMLElement>(".painel-busca-folha")!;
  const form = painel.querySelector<HTMLFormElement>(".painel-busca-form")!;
  const campo = painel.querySelector<HTMLInputElement>("#buscaPainel")!;
  const titulo = painel.querySelector<HTMLParagraphElement>(".painel-busca-titulo")!;
  const lista = painel.querySelector<HTMLDivElement>(".painel-busca-lista")!;
  const textoIa = painel.querySelector<HTMLSpanElement>(".painel-busca-ia-texto")!;
  const botaoIa = painel.querySelector<HTMLButtonElement>(".painel-busca-ia")!;

  // a mesma logo do cabeçalho, no canto do painel (como na Natura)
  const logo = document.querySelector<HTMLAnchorElement>("header .logo");
  if (logo) painel.querySelector(".painel-busca-logo")!.appendChild(logo.cloneNode(true));

  // buscas populares: um clique já faz a busca (a mesma do Enter)
  const chips = painel.querySelector<HTMLDivElement>(".painel-busca-chips")!;
  for (const termo of BUSCAS_POPULARES) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.textContent = termo;
    chip.addEventListener("click", () => {
      campo.value = termo;
      form.requestSubmit();
    });
    chips.appendChild(chip);
  }

  let produtos: Produto[] | null = null;
  let ignorarProximoFoco = false;
  let buscaAgendada: number | undefined;
  const semAcento = (texto: string) => texto.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

  /* ------------------------------------------------------------------ */
  /* Vitrine do painel                                                   */
  /* ------------------------------------------------------------------ */

  /** Uma frase no lugar dos cards (procurando, nada achado). */
  function mostrarAviso(texto: string): void {
    lista.replaceChildren();
    lista.classList.add("com-aviso");
    const aviso = document.createElement("p");
    aviso.className = "painel-busca-vazio";
    aviso.textContent = texto;
    lista.appendChild(aviso);
  }

  function desenharCards(): void {
    window.clearTimeout(buscaAgendada);
    if (!produtos) return;
    const pergunta = campo.value.trim();
    const termo = semAcento(pergunta);
    const achados = termo
      ? produtos.filter((p) => semAcento(`${p.nome} ${p.categoria}`).includes(termo))
      : produtos;

    titulo.textContent = termo ? `pijamas com “${pergunta}”` : "comece pelos mais amados";

    if (achados.length > 0) return mostrarProdutos(achados);
    if (pergunta.length < 3) return mostrarAviso("Continue digitando…");

    // nenhum nome bate: pergunta à busca inteligente depois de uma pausa
    titulo.textContent = `pijamas para “${pergunta}”`;
    mostrarAviso("Procurando pelo significado…");
    buscaAgendada = window.setTimeout(() => void buscarPorSignificado(pergunta), 400);
  }

  async function buscarPorSignificado(pergunta: string): Promise<void> {
    try {
      const { resultados } = await buscarNaApi(pergunta);
      if (campo.value.trim() !== pergunta || !produtos) return; // a pessoa já digitou outra coisa
      const porId = new Map(produtos.map((p) => [p.id, p]));
      const achados = resultados.map((r) => porId.get(r.id)).filter((p): p is Produto => p !== undefined);
      if (achados.length > 0) return mostrarProdutos(achados);
      mostrarAviso(
        botaoIa.hidden
          ? "Não achei pijamas com isso. Tente outras palavras, como “pijama de calça” ou “estampa de flores”."
          : "Não achei pijamas com isso. Tente outras palavras ou pergunte à assistente IA, aqui em cima.",
      );
    } catch {
      if (campo.value.trim() !== pergunta) return;
      mostrarAviso("Não deu para usar a busca inteligente agora. Tente buscar pelo nome do pijama.");
    }
  }

  function mostrarProdutos(achados: Produto[]): void {
    lista.replaceChildren();
    lista.classList.remove("com-aviso");
    for (const p of achados.slice(0, MAXIMO_CARDS)) {
      const card = document.createElement("a");
      card.className = "painel-busca-card";
      card.href = linkDoProduto(p, raiz);
      const foto = document.createElement("img");
      foto.src = `${raiz}${p.imagem}`;
      foto.alt = "";
      foto.loading = "lazy";
      const nome = document.createElement("span");
      nome.className = "painel-busca-card-nome";
      nome.textContent = p.nome;
      const preco = document.createElement("span");
      preco.className = "painel-busca-card-preco";
      preco.textContent = formatarPreco(p.preco);
      card.append(foto, nome, preco);
      lista.appendChild(card);
    }
  }

  async function garantirProdutos(): Promise<void> {
    if (produtos) return;
    try {
      produtos = await carregarProdutos();
      desenharCards();
    } catch {
      titulo.textContent = "Não deu para carregar os pijamas agora. A busca continua funcionando.";
    }
  }

  /* ------------------------------------------------------------------ */
  /* Exemplos "se digitando"                                             */
  /* ------------------------------------------------------------------ */

  /** Escreve e apaga as frases em sequência, só enquanto o painel está aberto. */
  function animar(frases: string[], escrever: (texto: string) => void, podeEscrever: () => boolean): void {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frase = 0;
    let letras = frases[0].length;
    let apagando = true;
    const passo = () => {
      let espera = 400;
      if (!painel.hidden && podeEscrever()) {
        espera = apagando ? 35 : 75;
        letras += apagando ? -1 : 1;
        if (apagando && letras <= 0) {
          apagando = false;
          frase = (frase + 1) % frases.length;
          letras = 0;
          espera = 350;
        } else if (!apagando && letras >= frases[frase].length) {
          apagando = true;
          espera = 1700;
        }
        escrever(frases[frase].slice(0, letras));
      }
      window.setTimeout(passo, espera);
    };
    window.setTimeout(passo, 1500);
  }
  animar(EXEMPLOS_BUSCA, (t) => (campo.placeholder = `estou buscando por ${t}`), () => campo.value === "");
  animar(EXEMPLOS_ASSISTENTE, (t) => (textoIa.textContent = t), () => true);

  /* ------------------------------------------------------------------ */
  /* Abrir e fechar                                                      */
  /* ------------------------------------------------------------------ */

  /** Tudo da página fica "inerte" (sem foco nem clique) enquanto o painel está aberto. */
  const forasDoPainel = () =>
    Array.from(document.body.children).filter((el) => el !== painel && !el.classList.contains("assistente")) as HTMLElement[];

  function abrir(): void {
    if (!painel.hidden) return;
    campo.value = campoCabecalho!.value;
    // páginas sem a consultora (login, checkout): a pílula não aparece
    botaoIa.hidden = !document.querySelector(".assistente");
    painel.hidden = false;
    forasDoPainel().forEach((el) => (el.inert = true));
    document.documentElement.classList.add("painel-busca-aberto");
    requestAnimationFrame(() => painel.classList.add("visivel"));
    campo.focus();
    desenharCards();
    void garantirProdutos();
  }

  function fechar(devolverFoco = true): void {
    if (painel.hidden) return;
    painel.classList.remove("visivel");
    painel.hidden = true;
    forasDoPainel().forEach((el) => (el.inert = false));
    document.documentElement.classList.remove("painel-busca-aberto");
    if (devolverFoco) {
      ignorarProximoFoco = true; // o foco volta ao campo do cabeçalho sem reabrir o painel
      campoCabecalho!.focus();
    }
  }

  campoCabecalho.addEventListener("focus", () => {
    if (ignorarProximoFoco) {
      ignorarProximoFoco = false;
      return;
    }
    abrir();
  });
  campoCabecalho.addEventListener("click", abrir);

  // o texto do painel vai para o campo do cabeçalho: na home, a vitrine filtra por trás
  campo.addEventListener("input", () => {
    campoCabecalho!.value = campo.value;
    campoCabecalho!.dispatchEvent(new Event("input", { bubbles: true }));
    desenharCards();
  });
  campo.addEventListener("search", () => {
    campoCabecalho!.value = campo.value;
    campoCabecalho!.dispatchEvent(new Event("search"));
    desenharCards();
  });

  // Enter: a busca de sempre, pelo formulário do cabeçalho
  form.addEventListener("submit", (evento) => {
    evento.preventDefault();
    const pergunta = campo.value.trim();
    if (!pergunta) return;
    campoCabecalho!.value = pergunta;
    fechar(false);
    formCabecalho.requestSubmit();
  });

  // pílula: abre a consultora (e manda o que já foi digitado, se houver)
  botaoIa.addEventListener("click", () => {
    const pergunta = campo.value.trim();
    fechar(false);
    document.dispatchEvent(new CustomEvent("pijamoon:abrir-assistente", { detail: { pergunta } }));
  });

  painel.querySelector(".painel-busca-fechar")!.addEventListener("click", () => fechar());
  painel.querySelector(".painel-busca-fundo")!.addEventListener("click", () => fechar());
  folha.addEventListener("keydown", (e) => {
    if (e.key === "Escape") fechar();
  });
})();
