/*
 * assistente.ts — o chat com a consultora virtual (assistente de compras com
 * RAG), num botão flutuante em todas as páginas da loja.
 *
 * O site só desenha a conversa: quem responde é a API (POST /api/assistente),
 * que busca no catálogo e nas políticas (Knowledge Base do Bedrock) e pergunta
 * ao modelo.
 *
 * Onde a conversa fica (cada pessoa vê só a sua):
 * - visitante: só no sessionStorage desta aba, e some ao fechar a aba;
 * - logado: no servidor, por conta (GET e PUT /api/assistente/conversa),
 *   e volta em qualquer aparelho; a aba guarda só uma cópia.
 * A cópia da aba sabe de quem é ("dono"). Entrou, saiu ou trocou de conta,
 * a conversa anterior é descartada: ninguém vê a conversa de outra pessoa.
 *
 * Segurança: a resposta do modelo é tratada como TEXTO (nunca vira HTML). Só
 * os links para a própria loja viram links clicáveis.
 */
(() => {
  interface MensagemChat {
    papel: "cliente" | "assistente";
    texto: string;
  }

  const CHAVE_CONVERSA = "pijamoon_conversa";
  const MAXIMO_GUARDADO = 30;
  const BOAS_VINDAS =
    "Oi! Sou a consultora virtual da Pijamoon. Posso sugerir pijamas, ajudar com o tamanho ou tirar dúvidas sobre entrega, trocas e pagamento.";
  /** Frases que a pílula vai "digitando" para mostrar o que dá para perguntar. */
  const EXEMPLOS = ["pijama pra dar de presente", "qual o frete?", "qual tamanho eu uso?", "pijama fresquinho pro verão"];
  const SUGESTOES = ["Quero um pijama fresquinho", "Qual o frete?", "Tenho 90 de busto, qual tamanho?"];

  /** De quem é a conversa: o e-mail da conta logada, ou "visitante". */
  const donoAtual = (): string => obterUsuario()?.email ?? "visitante";
  const mensagemValida = (m: unknown): m is MensagemChat =>
    !!m && typeof (m as MensagemChat).texto === "string" && ((m as MensagemChat).papel === "cliente" || (m as MensagemChat).papel === "assistente");

  const lerConversa = (): MensagemChat[] => {
    try {
      const salva = JSON.parse(sessionStorage.getItem(CHAVE_CONVERSA) ?? "null");
      // de outra pessoa (entrou, saiu ou trocou de conta) ou no formato antigo, sem dono: descarta
      if (!salva || salva.dono !== donoAtual() || !Array.isArray(salva.mensagens)) {
        sessionStorage.removeItem(CHAVE_CONVERSA);
        return [];
      }
      return salva.mensagens.filter(mensagemValida);
    } catch {
      return [];
    }
  };
  const salvarConversa = (conversa: MensagemChat[]) =>
    sessionStorage.setItem(CHAVE_CONVERSA, JSON.stringify({ dono: donoAtual(), mensagens: conversa.slice(-MAXIMO_GUARDADO) }));

  /** Logado e com o login carregado nesta página (js/auth.js): a conversa vai para o servidor. */
  const comConta = () => obterUsuario() !== null && typeof obterTokenValido === "function";

  /** Traz a conversa da conta (a do servidor vale, como no carrinho salvo). */
  async function carregarDaConta(): Promise<void> {
    if (!comConta()) return;
    const tamanhoAntes = conversa.length;
    try {
      const token = await obterTokenValido();
      if (!token) return;
      const r = await fetch("/api/assistente/conversa", { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) return;
      const { mensagens } = await r.json();
      // a pessoa já mandou mensagem enquanto carregava: fica a desta aba (vai ao servidor na resposta)
      if (!Array.isArray(mensagens) || esperando || conversa.length !== tamanhoAntes) return;
      conversa = mensagens.filter(mensagemValida).slice(-MAXIMO_GUARDADO);
      salvarConversa(conversa);
      if (!painel.hidden) desenharTudo();
    } catch {
      // sem conexão: segue com a cópia da aba
    }
  }

  /** Guarda a conversa na conta (a lista inteira, como o carrinho). */
  async function guardarNaConta(): Promise<void> {
    if (!comConta()) return;
    try {
      const token = await obterTokenValido();
      if (!token) return;
      await fetch("/api/assistente/conversa", {
        method: "PUT",
        headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ mensagens: conversa.slice(-MAXIMO_GUARDADO).map((m) => ({ papel: m.papel, texto: m.texto.slice(0, 4000) })) }),
      });
    } catch {
      // falha de rede: fica a cópia da aba, e vai junto na próxima resposta
    }
  }

  let conversa = lerConversa();
  let esperando = false;

  /* ------------------------------------------------------------------ */
  /* Janela                                                              */
  /* ------------------------------------------------------------------ */

  const raiz = document.createElement("div");
  raiz.className = "assistente";
  raiz.innerHTML = `
    <button type="button" class="pilula-ia assistente-botao" aria-expanded="false" aria-controls="assistentePainel">
      <span class="assistente-icone" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5Z"/><path class="assistente-brilho" d="M16.5 3.5v3M15 5h3M20 8.5v2M19 9.5h2"/></svg>
      </span>
      <span class="sr-only">assistente IA Pijamoon: perguntar à consultora virtual</span>
        <span class="assistente-chamada" aria-hidden="true">
        <span class="assistente-chamada-titulo">assistente IA Pijamoon</span>
        <span class="assistente-chamada-exemplo"><span class="assistente-digitado">${EXEMPLOS[0]}</span><span class="assistente-cursor"></span></span>
      </span>
      <svg class="assistente-seta" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
    </button>
    <section class="assistente-painel" id="assistentePainel" role="dialog" aria-label="Consultora virtual da Pijamoon" hidden>
      <header class="assistente-topo">
        <div>
          <p class="assistente-titulo">Consultora virtual</p>
          <p class="assistente-subtitulo">Responde com o catálogo e as políticas da loja</p>
        </div>
        <button type="button" class="assistente-fechar" aria-label="Fechar o chat">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </header>
      <div class="assistente-mensagens" role="log" aria-live="polite" aria-relevant="additions"></div>
      <div class="assistente-sugestoes"></div>
      <form class="assistente-form">
        <label class="sr-only" for="assistenteCampo">Sua mensagem</label>
        <input id="assistenteCampo" type="text" maxlength="500" autocomplete="off" placeholder="Escreva sua dúvida…">
        <button type="submit" class="assistente-enviar" aria-label="Enviar">
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
        </button>
      </form>
      <p class="assistente-aviso">Loja fictícia de estudo. A consultora é uma IA e pode errar.</p>
    </section>`;
  document.body.appendChild(raiz);

  const botao = raiz.querySelector<HTMLButtonElement>(".assistente-botao")!;
  const painel = raiz.querySelector<HTMLElement>(".assistente-painel")!;
  const lista = raiz.querySelector<HTMLDivElement>(".assistente-mensagens")!;
  const sugestoes = raiz.querySelector<HTMLDivElement>(".assistente-sugestoes")!;
  const form = raiz.querySelector<HTMLFormElement>(".assistente-form")!;
  const campo = raiz.querySelector<HTMLInputElement>("#assistenteCampo")!;

  /**
   * Efeito de digitação na pílula: escreve um exemplo, espera, apaga e passa
   * para o próximo. Quem prefere menos movimento vê só o primeiro exemplo.
   */
  function animarExemplos(): void {
    const alvo = raiz.querySelector<HTMLSpanElement>(".assistente-digitado")!;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frase = 0;
    let letras = EXEMPLOS[0].length;
    let apagando = true;
    const passo = () => {
      let espera = 500;
      if (!raiz.classList.contains("aberto")) {
        espera = apagando ? 35 : 75;
        letras += apagando ? -1 : 1;
        if (apagando && letras <= 0) {
          apagando = false;
          frase = (frase + 1) % EXEMPLOS.length;
          letras = 0;
          espera = 400;
        } else if (!apagando && letras >= EXEMPLOS[frase].length) {
          apagando = true;
          espera = 1800;
        }
        alvo.textContent = EXEMPLOS[frase].slice(0, letras);
      }
      window.setTimeout(passo, espera);
    };
    window.setTimeout(passo, 4000);
  }
  animarExemplos();

  /**
   * Monta o texto de uma mensagem SEM innerHTML: cada pedaço vira um nó de
   * texto, e só endereços da própria loja viram <a>. Assim, nada que o modelo
   * escreva vira código na página.
   */
  function preencherTexto(elemento: HTMLElement, texto: string): void {
    const loja = new URL("/", window.location.href).origin;
    const lojaNoAr = "https://dd63n35ax2yh8.cloudfront.net";
    const daLoja = (endereco: string) => endereco.startsWith(loja) || endereco.startsWith(lojaNoAr);
    const limpo = texto.replace(/\*\*/g, "");
    // links em Markdown ([texto](endereço)) ou endereços soltos
    const padrao = /\[([^\]\n]{1,80})\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)]+)/g;
    let posicao = 0;
    for (const achado of limpo.matchAll(padrao)) {
      elemento.append(document.createTextNode(limpo.slice(posicao, achado.index)));
      const [inteiro, rotulo, enderecoMarkdown, enderecoSolto] = achado;
      const endereco = (enderecoMarkdown ?? enderecoSolto).replace(/[.,;:!?]+$/, "");
      const sobra = enderecoSolto ? enderecoSolto.slice(endereco.length) : "";
      if (daLoja(endereco)) {
        const link = document.createElement("a");
        // link da loja no ar vira caminho local (funciona igual no teste local)
        link.href = endereco.replace(lojaNoAr, loja);
        link.textContent = rotulo ?? (/\/produto\//.test(endereco) ? "ver o pijama" : endereco);
        elemento.append(link, sobra);
      } else {
        // endereço de fora da loja: fica como texto, sem link
        elemento.append(document.createTextNode(rotulo ? `${rotulo} (${endereco})` : inteiro));
      }
      posicao = (achado.index ?? 0) + inteiro.length;
    }
    elemento.append(document.createTextNode(limpo.slice(posicao)));
  }

  /** O catálogo, buscado uma vez só e só quando a consultora cita um produto. */
  let catalogoDoChat: Promise<Produto[]> | null = null;
  const MAXIMO_PRODUTOS_NA_RESPOSTA = 3;

  /**
   * Os produtos que a resposta citou, pelo link (…/produto/<id>.html), na
   * ordem em que aparecem e sem repetir. Só o que a consultora recomendou de
   * fato vira card: nada é inventado aqui.
   */
  function produtosCitados(texto: string): string[] {
    const ids = Array.from(texto.matchAll(/\/produto\/([a-z0-9-]+)\.html/g), (achado) => achado[1]);
    return [...new Set(ids)].slice(0, MAXIMO_PRODUTOS_NA_RESPOSTA);
  }

  /** Cards com foto, nome e preço dos produtos citados, logo abaixo da resposta. */
  async function desenharProdutos(ids: string[], espaco: HTMLElement): Promise<void> {
    catalogoDoChat ??= carregarProdutos().catch(() => {
      catalogoDoChat = null; // tenta de novo na próxima resposta
      return [];
    });
    const porId = new Map((await catalogoDoChat).map((p) => [p.id, p]));
    for (const id of ids) {
      const p = porId.get(id);
      if (!p) continue;
      const card = document.createElement("a");
      card.className = "assistente-produto";
      card.href = linkDoProduto(p, "/");
      const foto = document.createElement("img");
      // miniatura nítida (gerada por scripts/gerar-miniaturas.mjs); sem ela, a foto grande
      foto.src = `/${p.imagem.replace(/^img\/produtos\//, "img/produtos/mini/")}`;
      foto.addEventListener("error", () => (foto.src = `/${p.imagem}`), { once: true });
      foto.width = 72;
      foto.height = 108;
      foto.alt = "";
      foto.loading = "lazy";
      const texto = document.createElement("span");
      texto.className = "assistente-produto-texto";
      const nome = document.createElement("span");
      nome.className = "assistente-produto-nome";
      nome.textContent = p.nome;
      const preco = document.createElement("span");
      preco.className = "assistente-produto-preco";
      preco.textContent = formatarPreco(p.preco);
      const ver = document.createElement("span");
      ver.className = "assistente-produto-ver";
      ver.textContent = "ver o pijama";
      texto.append(nome, preco, ver);
      card.append(foto, texto);
      espaco.appendChild(card);
    }
    if (espaco.childElementCount === 0) espaco.remove();
    lista.scrollTop = lista.scrollHeight;
  }

  function desenharMensagem(m: MensagemChat): HTMLElement {
    const bolha = document.createElement("p");
    bolha.className = `assistente-msg assistente-msg-${m.papel}`;
    preencherTexto(bolha, m.texto);
    lista.appendChild(bolha);

    // resposta que cita pijamas: os cards entram logo abaixo dela
    const ids = m.papel === "assistente" ? produtosCitados(m.texto) : [];
    if (ids.length > 0) {
      const espaco = document.createElement("div");
      espaco.className = "assistente-produtos";
      lista.appendChild(espaco);
      void desenharProdutos(ids, espaco);
    }

    lista.scrollTop = lista.scrollHeight;
    return bolha;
  }

  function desenharTudo(): void {
    lista.replaceChildren();
    desenharMensagem({ papel: "assistente", texto: BOAS_VINDAS });
    conversa.forEach(desenharMensagem);
    sugestoes.replaceChildren();
    if (conversa.length === 0) {
      for (const texto of SUGESTOES) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.textContent = texto;
        chip.addEventListener("click", () => enviar(texto));
        sugestoes.appendChild(chip);
      }
    }
  }

  function abrir(): void {
    painel.hidden = false;
    botao.setAttribute("aria-expanded", "true");
    raiz.classList.add("aberto");
    desenharTudo();
    campo.focus();
  }

  function fechar(): void {
    painel.hidden = true;
    botao.setAttribute("aria-expanded", "false");
    raiz.classList.remove("aberto");
    botao.focus();
  }

  /* ------------------------------------------------------------------ */
  /* Conversa                                                            */
  /* ------------------------------------------------------------------ */

  async function enviar(texto: string): Promise<void> {
    const mensagem = texto.trim().slice(0, 500);
    if (!mensagem || esperando) return;
    esperando = true;
    form.classList.add("esperando");
    sugestoes.replaceChildren();

    const historico = conversa.slice(-6);
    conversa.push({ papel: "cliente", texto: mensagem });
    salvarConversa(conversa);
    desenharMensagem({ papel: "cliente", texto: mensagem });
    campo.value = "";

    const digitando = desenharMensagem({ papel: "assistente", texto: "Procurando no catálogo…" });
    digitando.classList.add("assistente-digitando");

    let resposta = "Não consegui responder agora. Tente de novo em instantes.";
    try {
      const r = await fetch("/api/assistente", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mensagem, historico }),
      });
      const corpo = await r.json().catch(() => ({}));
      if (r.status === 429) resposta = "Muitas mensagens seguidas. Espere um instante e tente de novo.";
      else if (typeof corpo.resposta === "string") resposta = corpo.resposta;
      else if (typeof corpo.erro === "string") resposta = corpo.erro;
    } catch {
      resposta = "Sem conexão com a loja agora. Confira sua internet e tente de novo.";
    }

    digitando.remove();
    conversa.push({ papel: "assistente", texto: resposta });
    salvarConversa(conversa);
    void guardarNaConta();
    desenharMensagem({ papel: "assistente", texto: resposta });
    esperando = false;
    form.classList.remove("esperando");
    campo.focus();
  }

  botao.addEventListener("click", () => (painel.hidden ? abrir() : fechar()));
  raiz.querySelector(".assistente-fechar")!.addEventListener("click", fechar);
  raiz.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !painel.hidden) fechar();
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    void enviar(campo.value);
  });

  void carregarDaConta();

  // o painel de busca (ts/busca-painel.ts) abre a consultora pela pílula dele,
  // às vezes já com uma pergunta digitada
  document.addEventListener("pijamoon:abrir-assistente", (e) => {
    const pergunta = ((e as CustomEvent<{ pergunta?: string }>).detail?.pergunta ?? "").trim();
    if (painel.hidden) abrir();
    if (pergunta) void enviar(pergunta);
  });
})();
