/**
 * run-tmpdir.ts (#16932) — um `TMPDIR` próprio por execução de teste, apagado
 * na saída: o que um teste esquecer (ou um filho dele) não fica no `/tmp`, que
 * no `300` é tmpfs. Também contém o cache do `tsx` dos processos filhos.
 * Execução morta por sinal deixa o diretório; `cleanup-tmp-300.ts` o recolhe.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const RUN_TMPDIR_PREFIX = "diaria-test-run-";

/** Cria o diretório e aponta `env` para ele (`TEMP`/`TMP` valem no Windows). */
export function useRunTmpDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = mkdtempSync(join(tmpdir(), RUN_TMPDIR_PREFIX));
  env.TMPDIR = env.TEMP = env.TMP = dir;
  process.once("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (e) {
      console.warn(`[run-tmpdir] sobrou ${dir}: ${(e as Error).message}`);
    }
  });
  return dir;
}
