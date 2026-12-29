// Aviso de hook fail-open que quebrou (#17619). A mensagem do erro fica de fora
// de propósito: a do `JSON.parse` e a do `execFileSync` repetem trechos do
// comando, que pode ter segredo.

/** Classe, código e `arquivo.mjs:linha:coluna` do erro, sem texto livre. */
export function hookFailureReason(err) {
  try {
    if (!(err instanceof Error)) return "valor lançado que não é Error";
    const name = /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
    const code = /^[A-Z0-9_]{1,40}$/.test(err.code) ? ` ${err.code}` : "";
    // O stack começa pela própria mensagem: pular antes de procurar o quadro.
    const stack = String(err.stack ?? "");
    const message = String(err.message ?? "");
    const at = message ? stack.indexOf(message) : -1;
    const frames = at >= 0 ? stack.slice(at + message.length) : message ? "" : stack;
    const where = /^\s+at [^\n]*?([\w.-]+\.mjs:\d+:\d+)\)?$/m.exec(frames)?.[1];
    return `${name}${code}${where ? ` em ${where}` : ""}`;
  } catch {
    return "erro ilegível";
  }
}

/**
 * Caminho comum do aviso de fail-open (#17625): stderr + `systemMessage`, campo
 * aceito na saída de qualquer evento de hook. Não decide nada e nunca lança.
 * `contextEvent` leva o aviso também ao modelo, no `additionalContext`.
 */
export function warnHookFailure(
  hook,
  err,
  { write = (s) => process.stdout.write(s), effect = "a chamada foi liberada sem conferir", contextEvent } = {},
) {
  const message = `${hook}: o hook falhou e ${effect} (fail-open): ${hookFailureReason(err)} (#17625).`;
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // stderr fechado: o systemMessage abaixo ainda sai
  }
  try {
    const context = contextEvent ? { hookSpecificOutput: { hookEventName: contextEvent, additionalContext: message } } : {};
    write(JSON.stringify({ systemMessage: message, ...context }));
  } catch {
    // stdout fechado: nada a fazer, e o hook continua sem bloquear
  }
}
