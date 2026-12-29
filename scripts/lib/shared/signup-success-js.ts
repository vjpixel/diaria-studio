/**
 * signup-success-js.ts (#17707)
 *
 * Trecho client-side do estado de SUCESSO dos formulários de cadastro: sobra
 * só a mensagem. Esconde os filhos diretos do form (não só `input`/`button`,
 * que deixava rótulos e consentimento soltos), então o elemento de status
 * precisa ser filho DIRETO do `<form>`. Espera `form` e `status` no escopo.
 *
 * #17714: o form encolhe e o botão some, então o foco vai para a mensagem e a
 * página rola até ela. `preventScroll` deixa só a rolagem suave; o
 * `aria-live="off"` (só se o foco pegou) evita o leitor de tela ler duas vezes.
 * A mensagem não é controle, então não mostra contorno de foco.
 */
export function signupSuccessCollapseJs(): string {
  return `var fields = form.querySelectorAll("input, button");
            for (var i = 0; i < fields.length; i++) fields[i].disabled = true;
            var blocks = form.children;
            for (var j = 0; status && j < blocks.length; j++) {
              if (blocks[j] !== status) blocks[j].style.display = "none";
            }
            if (status && status.focus) {
              status.setAttribute("tabindex", "-1");
              status.style.outline = "none";
              status.focus({ preventScroll: true });
              if (document.activeElement === status) status.setAttribute("aria-live", "off");
            }
            if (status && status.scrollIntoView) status.scrollIntoView({ behavior: "smooth", block: "center" });`;
}
