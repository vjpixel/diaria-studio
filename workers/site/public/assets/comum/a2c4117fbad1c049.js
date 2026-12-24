
(function () {
  var modal = document.getElementById("diaria-cta-modal");
  if (!modal) return;

  // localStorage lança em janela privada / cookies bloqueados. O default em
  // QUALQUER erro é mostrar o modal — nunca deixar a página quebrar, e nunca
  // silenciar o convite por um detalhe de armazenamento.
  function jaDispensou() {
    try { return window.localStorage.getItem("diaria:cta-modal:v1") === "1"; }
    catch (e) { return false; }
  }
  function marcarDispensado() {
    try { window.localStorage.setItem("diaria:cta-modal:v1", "1"); } catch (e) {}
  }
  if (jaDispensou()) return;

  var focoAnterior = null;
  var aberto = false;

  function abrir() {
    if (aberto || jaDispensou()) return;
    aberto = true;
    focoAnterior = document.activeElement;
    modal.hidden = false;
    var input = modal.querySelector('input[type="email"]');
    if (input && typeof input.focus === "function") input.focus();
  }

  function fechar() {
    if (!aberto) return;
    aberto = false;
    modal.hidden = true;
    marcarDispensado();
    if (focoAnterior && typeof focoAnterior.focus === "function") focoAnterior.focus();
  }

  var botao = document.getElementById("diaria-cta-close");
  if (botao) botao.addEventListener("click", fechar);
  // Clique no fundo escuro fecha; clique DENTRO do card não.
  modal.addEventListener("click", function (ev) { if (ev.target === modal) fechar(); });
  document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") fechar(); });

  // Assinou pelo modal: fecha sozinho e não volta. O envio é assíncrono, então
  // observa o status que o signupFormScript escreve, em vez do submit.
  var formModal = modal.querySelector("form.signup");
  var status = formModal && formModal.querySelector(".signup-status");
  if (status && typeof window.MutationObserver === "function") {
    new window.MutationObserver(function () {
      if (status.className.indexOf("ok") >= 0 && status.textContent.indexOf("Enviando") < 0) {
        setTimeout(fechar, 2500);
      }
    }).observe(status, { attributes: true, childList: true, subtree: true });
  }
  // Assinou pelo RODAPÉ antes de chegar aos 50%: não faz sentido pedir de novo.
  document.querySelectorAll("form.signup").forEach(function (f) {
    if (f === formModal) return;
    var st = f.querySelector(".signup-status");
    if (!st || typeof window.MutationObserver !== "function") return;
    new window.MutationObserver(function () {
      // A MESMA guarda de "Enviando" do observer do modal, e pela mesma razão:
      // signupFormScript chama setStatus("Enviando…", true) no INÍCIO do
      // envio, e esse true já grava a classe ok. Sem a guarda, clicar em
      // enviar marcava a dispensa na hora — mesmo que o envio falhasse por
      // rede, timeout ou 4xx. O leitor não assinava E perdia o convite para
      // sempre naquele navegador, em silêncio: é a falha desta PR inteira,
      // reproduzida no escopo de um visitante.
      if (st.className.indexOf("ok") >= 0 && st.textContent.indexOf("Enviando") < 0) marcarDispensado();
    }).observe(st, { attributes: true, childList: true, subtree: true });
  });

  function alturaRolavel() {
    var d = document.documentElement;
    var b = document.body;
    return Math.max(d.scrollHeight || 0, b ? b.scrollHeight || 0 : 0);
  }

  function posicaoAtual() {
    return window.pageYOffset || document.documentElement.scrollTop || 0;
  }

  // Chegada no meio da página (#11003): link com âncora (/p/{slug}#d2) ou
  // rolagem restaurada pelo navegador. Os 50% contados do topo já estariam
  // vencidos na chegada e o modal abriria antes de a pessoa ler uma linha.
  // Nesse caso: (1) nada conta antes de um gesto de rolagem do PRÓPRIO
  // leitor, porque o salto até a âncora e o reajuste de layout também
  // disparam scroll; (2) a medida passa a ser a metade do que resta da
  // página a partir do ponto em que ele estava quando começou a rolar.
  var hash = "";
  try { hash = decodeURIComponent((window.location && window.location.hash) || "").slice(1); } catch (e) {}
  var chegadaNoMeio = posicaoAtual() > 0 || (!!hash && !!document.getElementById(hash));
  var gestoDoLeitor = !chegadaNoMeio;
  var chegada = 0;

  function marcarGesto() {
    if (gestoDoLeitor) return;
    gestoDoLeitor = true;
    chegada = posicaoAtual();
  }
  if (chegadaNoMeio) {
    ["wheel", "touchmove", "keydown", "mousedown"].forEach(function (tipo) {
      window.addEventListener(tipo, marcarGesto, { passive: true });
    });
  }

  function verificar() {
    var vh = window.innerHeight || 0;
    var total = alturaRolavel();
    // Página curta: 50% chegaria quase junto com o load, e o modal voltaria a
    // ser o pop-up imediato que o gatilho existe para evitar.
    if (!vh || total < vh * 1.6) return;
    if (!gestoDoLeitor) return;
    var y = posicaoAtual();
    var limiar = 0.5;
    if (chegada > 0) {
      // Só conta o que fica ABAIXO da chegada: subir para reler o começo
      // não aproxima o modal.
      if (y <= chegada) return;
      var lidoNaChegada = Math.min(1, (chegada + vh) / total);
      limiar = Math.max(limiar, lidoNaChegada + 0.5 * (1 - lidoNaChegada));
    }
    if ((y + vh) / total >= limiar) {
      abrir();
      window.removeEventListener("scroll", verificar);
    }
  }

  window.addEventListener("scroll", verificar, { passive: true });
  verificar();
})();
