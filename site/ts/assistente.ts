/*
 * assistente.ts — o chat com a consultora virtual (assistente de compras com
 * RAG), num botão flutuante em todas as páginas da loja.
 *
 * O site só desenha a conversa: quem responde é a API (POST /api/assistente),
 * que busca no catálogo e nas políticas (Knowledge Base do Bedrock) e pergunta
 * ao modelo. A conversa fica no sessionStorage: some ao fechar a aba.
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
  const SUGESTOES = ["Quero um pijama fresquinho", "Qual o frete?", "Tenho 90 de busto, qual tamanho?"];

  const lerConversa = (): MensagemChat[] => {
    try {
      const salva = JSON.parse(sessionStorage.getItem(CHAVE_CONVERSA) ?? "[]");
      return Array.isArray(salva) ? salva.filter((m) => m && typeof m.texto === "string") : [];
    } catch {
      return [];
    }
  };
  const salvarConversa = (conversa: MensagemChat[]) =>
    sessionStorage.setItem(CHAVE_CONVERSA, JSON.stringify(conversa.slice(-MAXIMO_GUARDADO)));

  let conversa = lerConversa();
  let esperando = false;

  /* ------------------------------------------------------------------ */
  /* Janela                                                              */
  /* ------------------------------------------------------------------ */

  const raiz = document.createElement("div");
  raiz.className = "assistente";
  raiz.innerHTML = `
    <button type="button" class="assistente-botao" aria-expanded="false" aria-controls="assistentePainel" aria-label="Ajuda para escolher (chat com a consultora virtual)">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12Z"/><path d="M8.5 12h.01M12 12h.01M15.5 12h.01"/></svg>
      <span>Ajuda para escolher</span>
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

  function desenharMensagem(m: MensagemChat): HTMLElement {
    const bolha = document.createElement("p");
    bolha.className = `assistente-msg assistente-msg-${m.papel}`;
    preencherTexto(bolha, m.texto);
    lista.appendChild(bolha);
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
})();
