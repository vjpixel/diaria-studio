/**
 * cli-in-process.ts (#14599) — roda o `main(argv)` SÍNCRONO de um script CLI
 * no mesmo processo, com o mesmo contrato do spawn: exit code + stdout +
 * stderr como texto.
 *
 * Por que existe: no Neo cada `npx tsx` relê `node_modules` e o cache do tsx,
 * e o Defender escaneia de novo (medições na #14525). Os runners de etapa
 * agrupam passos num processo só; para os scripts cujo `main` usa
 * `process.exit` espalhado (lints, validadores), reescrever cada um para
 * devolver `{ code, stdout, stderr }` seria uma refatoração por script. Este
 * helper intercepta, só durante a chamada:
 *
 *   - `process.stdout.write`/`process.stderr.write` — o `console.*` passa por
 *     eles, então o texto capturado é o mesmo que o processo filho escreveria;
 *   - `process.exit(code)` — vira um throw de `CliExitSignal`, que desenrola o
 *     `main` como o fim do processo faria. A PRIMEIRA chamada vale (como no
 *     processo real, onde ela mata tudo): se um `try/catch` do próprio `main`
 *     engolir o sinal, o que ele escrever depois não é capturado e um segundo
 *     `process.exit` não muda o código;
 *   - `process.env` — snapshot e restauração (o spawn isolaria as escritas);
 *   - `process.exitCode` — salvo e restaurado; `main` que termina sem
 *     `process.exit` sai com o `exitCode` que deixou (default 0).
 *
 * Exceção não tratada (que não seja o sinal) vira exit 1 com o erro no
 * stderr, como o Node faria. Tudo é restaurado no `finally`, mesmo em erro.
 *
 * Limites, de propósito: só `main` síncrono (uma Promise devolvida é erro —
 * o processo filho esperaria o event loop, o in-process não) e só scripts
 * sem estado global mutável entre chamadas. Quem usa decide o contrato de
 * argv que vale (ex.: `scripts/stage-4-checks-run.ts`).
 */
import { format } from "node:util";

export interface InProcessCliResult {
  code: number;
  stdout: string;
  stderr: string;
}

export class CliExitSignal extends Error {
  constructor(public readonly exitCode: number) {
    super(`process.exit(${exitCode}) interceptado (cli-in-process)`);
    this.name = "CliExitSignal";
  }
}

type WriteFn = typeof process.stdout.write;

function chunkToString(chunk: unknown, encoding?: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) {
    const enc = typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8";
    return Buffer.from(chunk).toString(enc);
  }
  return String(chunk);
}

export function runCliInProcess(fn: () => unknown): InProcessCliResult {
  let stdout = "";
  let stderr = "";
  let exitRequested: number | undefined;

  const savedOut = process.stdout.write;
  const savedErr = process.stderr.write;
  const savedExit = process.exit;
  const savedExitCode = process.exitCode;
  // `main` pode escrever no process.env (ex.: loadProjectEnv do check-invariants);
  // o spawn isolaria isso no filho, então restauramos ao fim (#15815).
  const savedEnv = { ...process.env };

  const makeWriter = (target: "out" | "err"): WriteFn =>
    ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      if (exitRequested === undefined) {
        const text = chunkToString(chunk, encoding);
        if (target === "out") stdout += text;
        else stderr += text;
      }
      const done = typeof encoding === "function" ? encoding : cb;
      if (typeof done === "function") (done as () => void)();
      return true;
    }) as WriteFn;

  process.stdout.write = makeWriter("out");
  process.stderr.write = makeWriter("err");
  process.exitCode = undefined;
  process.exit = ((code?: number | string | null) => {
    if (exitRequested === undefined) {
      const n = code === undefined || code === null ? Number(process.exitCode ?? 0) : Number(code);
      exitRequested = Number.isFinite(n) ? n : 1;
    }
    throw new CliExitSignal(exitRequested);
  }) as typeof process.exit;

  let code: number;
  try {
    const ret = fn();
    if (ret && typeof (ret as { then?: unknown }).then === "function") {
      throw new Error("runCliInProcess: main assíncrono não é suportado (só main síncrono)");
    }
    code = exitRequested ?? Number(process.exitCode ?? 0);
  } catch (e) {
    if (exitRequested !== undefined) {
      code = exitRequested;
    } else {
      stderr += format(e) + "\n";
      code = 1;
    }
  } finally {
    process.stdout.write = savedOut;
    process.stderr.write = savedErr;
    process.exit = savedExit;
    process.exitCode = savedExitCode;
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (process.env[k] !== v) process.env[k] = v;
    }
  }
  return { code, stdout, stderr };
}

/**
 * Contrato de crash do `check-invariants` (`isMainModule`: `console.error("Fatal:", e);
 * process.exit(2)`), dado ao `main` rodado in-process (#14599). Sem isto,
 * `runCliInProcess` converte a exceção em exit 1, que o playbook lê como
 * "violations para o editor corrigir"; no spawn o mesmo crash sai 2. O
 * `CliExitSignal` (o `process.exit` interceptado) passa intacto.
 */
export function fatalAsExit2<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => unknown {
  return (...args: A) => {
    try {
      return fn(...args);
    } catch (e) {
      if (e instanceof CliExitSignal) throw e;
      console.error("Fatal:", e);
      process.exit(2);
    }
  };
}

/**
 * Contrato de crash do `runMain` (`exit-handler.ts`: `[error] msg` + stack no
 * stderr, `exitCode` 1), para o `main` síncrono de um CLI que o usa, rodado
 * in-process (#14599). O `CliExitSignal` passa intacto.
 */
export function asRunMain<A extends unknown[]>(fn: (...args: A) => unknown): (...args: A) => unknown {
  return (...args: A) => {
    try {
      return fn(...args);
    } catch (e) {
      if (e instanceof CliExitSignal) throw e;
      console.error("[error]", e instanceof Error ? e.message : String(e));
      if (e instanceof Error && e.stack) console.error(e.stack);
      process.exitCode = 1;
    }
  };
}
