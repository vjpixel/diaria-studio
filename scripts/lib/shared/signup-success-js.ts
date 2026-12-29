/**
 * signup-success-js.ts (#17707)
 *
 * Trecho client-side do estado de SUCESSO dos formulários de cadastro: sobra
 * só a mensagem. Esconde os filhos diretos do form (não só `input`/`button`,
 * que deixava rótulos e consentimento soltos), então o elemento de status
 * precisa ser filho DIRETO do `<form>`. Espera `form` e `status` no escopo.
 */
export function signupSuccessCollapseJs(): string {
  return `var fields = form.querySelectorAll("input, button");
            for (var i = 0; i < fields.length; i++) fields[i].disabled = true;
            var blocks = form.children;
            for (var j = 0; status && j < blocks.length; j++) {
              if (blocks[j] !== status) blocks[j].style.display = "none";
            }`;
}
