/**
 * carrinho.ts — lógica da página do carrinho (carrinho/index.html).
 *
 * O carrinho em si (obterCarrinho/salvarCarrinho, em shared.ts) já existe
 * antes desta página rodar — ela só é responsável por MOSTRAR o que está
 * salvo no localStorage, e por deixar mudar quantidade/remover item. Quem
 * primeiro coloca item no carrinho é a página de produto (ts/produto.ts).
 */
(function () {
  // RAIZ = como voltar da pasta carrinho/ até a raiz do site
  const RAIZ = "../";

  const carrinhoVazio = document.getElementById("carrinhoVazio") as HTMLParagraphElement;
  const carrinhoConteudo = document.getElementById("carrinhoConteudo") as HTMLDivElement;
  const carrinhoLista = document.getElementById("carrinhoLista") as HTMLDivElement;
  const carrinhoTotal = document.getElementById("carrinhoTotal") as HTMLElement;
  const avisoLogin = document.getElementById("avisoLogin") as HTMLParagraphElement;
  const botaoFinalizar = document.getElementById("botaoFinalizar") as HTMLButtonElement;

  const iconeRemover = `
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M3 6h18"/>
      <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
      <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
    </svg>
  `;

  // catálogo completo, carregado uma vez em iniciarCarrinho() — o carrinho
  // salvo só guarda {produtoId, tamanho, quantidade}; pra mostrar nome, foto
  // e preço de cada item, precisa cruzar com o catálogo
  let catalogo: Produto[] = [];

  /**
   * Soma ou tira uma unidade, sempre entre 1 e 10 (os mesmos limites da API).
   * O "−" não remove o item: para tirar da sacola, é a lixeira, que permite
   * desfazer. Igual à página de produto, onde o "−" para em 1.
   */
  function mudarQuantidade(produtoId: string, tamanho: string, delta: number): void {
    const itens = obterCarrinho();
    const item = itens.find((i) => i.produtoId === produtoId && i.tamanho === tamanho);
    if (!item) return;

    item.quantidade = Math.min(MAX_UNIDADES_POR_ITEM, Math.max(1, item.quantidade + delta));
    salvarCarrinho(itens);
    renderizarCarrinho(); // redesenha tudo (linhas, total, etc.) com o carrinho atualizado
  }

  /** Tira o item da sacola e oferece "Desfazer" por 6 segundos. */
  function removerItem(produtoId: string, tamanho: string): void {
    const antes = obterCarrinho();
    const removido = antes.find((i) => i.produtoId === produtoId && i.tamanho === tamanho);
    if (!removido) return;
    salvarCarrinho(antes.filter((i) => i !== removido));
    renderizarCarrinho();

    const nome = catalogo.find((p) => p.id === produtoId)?.nome ?? "O item";
    mostrarAviso(`${nome} (${tamanho}) saiu da sacola.`, {
      texto: "Desfazer",
      aoClicar: () => {
        salvarCarrinho(antes);
        renderizarCarrinho();
      },
    }, 6000);
  }

  /**
   * Itens que dá para mostrar: produto do catálogo e tamanho daquele produto.
   * Se algum item salvo não passar (sacola editada à mão, produto que saiu do
   * catálogo), ele sai da sacola salva e a página avisa. Só limpa com o
   * catálogo carregado: se a API falhar, a sacola fica como está.
   */
  function itensValidos(): ItemCarrinho[] {
    const salvos = obterCarrinho();
    if (catalogo.length === 0) return salvos;
    const validos = salvos.filter((item) => {
      const produto = catalogo.find((p) => p.id === item.produtoId);
      return produto !== undefined && tamanhoDoProduto(produto, item.tamanho);
    });
    const bruto = localStorage.getItem(CHAVE_CARRINHO);
    const totalSalvo = (() => { try { const l = JSON.parse(bruto ?? "[]"); return Array.isArray(l) ? l.length : 0; } catch { return 0; } })();
    if (validos.length !== totalSalvo) {
      salvarCarrinho(validos);
      mostrarAviso("Alguns itens da sacola não eram válidos e foram tirados.", undefined, 6000);
    }
    return validos;
  }

  /**
   * Um único listener no container da lista (delegação de evento) em vez de
   * um por botão de cada linha: as linhas são recriadas toda vez que
   * renderizarCarrinho roda, então conectar eventos individualmente exigiria
   * reconectar tudo de novo a cada redesenho. Aqui, o clique "borbulha" até
   * o container, e closest() descobre em qual linha e em qual botão
   * aconteceu o clique.
   */
  carrinhoLista.addEventListener("click", (evento: MouseEvent) => {
    const alvo = evento.target as HTMLElement;
    const linha = alvo.closest<HTMLDivElement>(".carrinho-item");
    if (!linha) return;

    const produtoId = linha.dataset.id as string;
    const tamanho = linha.dataset.tamanho as string;

    if (alvo.closest(".btn-qtd-mais")) mudarQuantidade(produtoId, tamanho, 1);
    if (alvo.closest(".btn-qtd-menos")) mudarQuantidade(produtoId, tamanho, -1);
    if (alvo.closest(".carrinho-item-remover")) removerItem(produtoId, tamanho);
  });

  /**
   * Redesenha a página inteira a partir do que está salvo no carrinho: se
   * estiver vazio, mostra a mensagem de "carrinho vazio"; senão, monta uma
   * linha por item (foto, nome, tamanho, quantidade, subtotal, botão de
   * remover) e soma o total geral.
   */
  function renderizarCarrinho(): void {
    const itens = itensValidos();

    if (itens.length === 0) {
      carrinhoVazio.hidden = false;
      carrinhoConteudo.hidden = true;
      atualizarHeaderConta(RAIZ);
      return;
    }

    carrinhoVazio.hidden = true;
    carrinhoConteudo.hidden = false;

    let total = 0;

    carrinhoLista.innerHTML = itens
      .map((item) => {
        const produto = catalogo.find((p) => p.id === item.produtoId);
        if (!produto) return ""; // defensivo: produto pode ter sumido do catálogo

        const subtotal = produto.preco * item.quantidade;
        total += subtotal;

        // tudo o que entra no HTML passa por escaparHtml: o que vem do
        // localStorage ou da API aparece como texto, nunca como código
        const link = escaparHtml(linkDoProduto(produto, RAIZ));
        return `
          <div class="carrinho-item" data-id="${escaparHtml(produto.id)}" data-tamanho="${escaparHtml(item.tamanho)}">
            <a href="${link}" class="carrinho-item-imagem">
              <img src="${escaparHtml(RAIZ + produto.imagem)}" alt="${escaparHtml(produto.nome)}">
            </a>
            <div class="carrinho-item-info">
              <a href="${link}" class="carrinho-item-nome">${escaparHtml(produto.nome)}</a>
              <span class="carrinho-item-tamanho">Tamanho: ${escaparHtml(item.tamanho)}</span>
              <span class="carrinho-item-preco-unit">${formatarPreco(produto.preco)} cada</span>
            </div>
            <div class="produto-quantidade carrinho-item-qtd">
              <button type="button" class="btn-qtd-menos" aria-label="Diminuir quantidade" ${item.quantidade <= 1 ? "disabled" : ""}>&minus;</button>
              <span>${item.quantidade}</span>
              <button type="button" class="btn-qtd-mais" aria-label="Aumentar quantidade" ${item.quantidade >= MAX_UNIDADES_POR_ITEM ? "disabled" : ""}>+</button>
            </div>
            <div class="carrinho-item-acoes">
              <strong class="carrinho-item-subtotal">${formatarPreco(subtotal)}</strong>
              <button type="button" class="carrinho-item-remover" aria-label="Remover ${escaparHtml(produto.nome)} da sacola">${iconeRemover}</button>
            </div>
          </div>
        `;
      })
      .join("");

    carrinhoTotal.textContent = formatarPreco(total);
    // avisoLogin (banner "você precisa entrar pra finalizar") só aparece se ninguém estiver logado
    avisoLogin.hidden = Boolean(obterUsuario());

    atualizarHeaderConta(RAIZ);
  }

  /**
   * "Finalizar compra": aqui mora a regra que Gabriel pediu — é preciso
   * estar logado. Sem login, manda pra tela de login com
   * "?next=checkout/index.html", pra voltar direto pro checkout depois de
   * entrar. Com login, segue pro checkout (endereço + pagamento) — o
   * carrinho só é de fato esvaziado lá, quando o pagamento simulado é
   * "confirmado" (ver ts/checkout.ts).
   */
  function finalizarCompra(): void {
    if (!obterUsuario()) {
      window.location.href = `${RAIZ}login/index.html?next=checkout/index.html`;
      return;
    }

    window.location.href = `${RAIZ}checkout/index.html`;
  }

  botaoFinalizar.addEventListener("click", finalizarCompra);

  /** Ponto de entrada: sincroniza o cabeçalho, carrega o catálogo (pra cruzar com o carrinho salvo) e desenha a página. */
  async function iniciarCarrinho(): Promise<void> {
    atualizarHeaderConta(RAIZ);
    // logado: espera o carrinho salvo no servidor (ts/carrinho-sync.ts)
    [catalogo] = await Promise.all([carregarProdutos(), carrinhoSincronizado]);
    atualizarHeaderConta(RAIZ);
    renderizarCarrinho();
  }

  iniciarCarrinho();
})();
