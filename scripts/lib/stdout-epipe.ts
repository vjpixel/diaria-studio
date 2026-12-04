/**
 * stdout-epipe.ts (#14740) — saída cortada pelo leitor (`script | head -n 5`)
 * não derruba o script.
 *
 * Quando o leitor do pipe fecha antes do fim, a próxima escrita em
 * `process.stdout` emite `error` com `EPIPE`. Sem listener, o Node lança
 * `Unhandled 'error' event` e o processo morre no meio, sem gravar o que viria
 * depois do `console.log` (snapshot, state, cursor). Com o guard, o EPIPE é
 * engolido: o resto da saída se perde (o leitor já foi embora, é o que ele
 * pediu) e o script termina o trabalho com o exit code que teria.
 *
 * Qualquer outro erro de escrita (disco cheio num redirect, por exemplo) é
 * relançado: só o leitor que foi embora é benigno.
 */

/** Escrita depois do EPIPE: o stream já foi destruído e devolve este código. */
const BENIGN_AFTER_EPIPE = new Set(["EPIPE", "ERR_STREAM_DESTROYED"]);

export interface ErrorEmitter {
  on(event: "error", listener: (err: NodeJS.ErrnoException) => void): unknown;
}

/** Pura: o erro de escrita é de leitor que fechou o pipe? */
export function isBenignPipeError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && BENIGN_AFTER_EPIPE.has(code);
}

/**
 * Instala o listener de `error` que engole EPIPE em `stream` (default
 * `process.stdout`). Idempotente por stream. Chamar no início do `main`.
 */
const guarded = new WeakSet<object>();
export function ignoreStdoutEpipe(stream: ErrorEmitter = process.stdout): void {
  if (guarded.has(stream)) return;
  guarded.add(stream);
  stream.on("error", (err) => {
    if (isBenignPipeError(err)) return;
    throw err;
  });
}
