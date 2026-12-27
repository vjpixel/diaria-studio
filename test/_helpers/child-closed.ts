import type { ChildProcess } from "node:child_process";

/**
 * Exit code do filho no evento `close` (-1 se morto por sinal).
 *
 * Chamar LOGO APÓS o `spawn`, antes de qualquer `await`: o evento não é
 * reemitido, e um ouvinte tardio deixa o teste pendurado (#17214).
 */
export function childClosed(child: ChildProcess): Promise<number> {
  return new Promise((r) => child.once("close", (code) => r(code ?? -1)));
}
