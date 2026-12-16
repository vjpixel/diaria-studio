/**
 * cli-step-exec.ts (#14599) — executor de "passo de CLI" com dois caminhos de
 * mesmo contrato (`{ code, stdout, stderr }`): o `main(argv)` do script no
 * MESMO processo (`runCliInProcess`) ou o processo filho de sempre
 * (`node --import tsx`), que é o fallback (`--spawn`) e a referência dos
 * testes de equivalência.
 *
 * Usado por `scripts/stage-4-local-run.ts`. O `scripts/stage-4-checks-run.ts`
 * tem a própria cópia desse par (anterior a este módulo); se um dia os dois
 * convergirem, é só trocar lá os dois por estes.
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { runCliInProcess, type InProcessCliResult } from "./cli-in-process.ts";

export type StepResult = InProcessCliResult;

/** Executa `script` (path relativo ao root, com `/`) com `args`. */
export type ExecFn = (scriptRelPath: string, args: string[]) => StepResult;

export function spawnStepExec(rootDir: string): ExecFn {
  return (scriptRelPath, args) => {
    const abs = resolve(rootDir, ...scriptRelPath.split("/"));
    const r = spawnSync(process.execPath, ["--import", "tsx", abs, ...args], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (r.error || r.status === null) {
      return {
        code: 1,
        stdout: r.stdout ?? "",
        stderr: (r.stderr ?? "") + `\nERRO: o passo nao executou (falha de spawn): ${r.error?.message ?? "status null"}\n`,
      };
    }
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

/** `mains`: script → `main(argv)` síncrono. Script fora do mapa cai no spawn. */
export function inProcessStepExec(rootDir: string, mains: Record<string, (argv: string[]) => unknown>): ExecFn {
  const fallback = spawnStepExec(rootDir);
  return (scriptRelPath, args) => {
    const main = mains[scriptRelPath];
    if (!main) return fallback(scriptRelPath, args);
    return runCliInProcess(() => main(args));
  };
}

/** JSON do stdout, ou `undefined` (vazio, não-JSON). */
export function parseJsonStdout(stdout: string): unknown {
  const t = stdout.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}
