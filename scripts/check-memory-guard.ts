/**
 * scripts/check-memory-guard.ts (#16803, passo 3)
 *
 * Guard de memória disponível antes de abrir cada onda do `/diaria-overnight`.
 * Só mede e responde: não mata processo nem limpa nada. Lógica pura em
 * `scripts/lib/memory-guard.ts`.
 *
 * Origem: rodada de 24/12/2026, o `300` ficou sem memória e a sessão do Claude
 * caiu junto.
 *
 * Uso:
 *   npx tsx scripts/check-memory-guard.ts [--min-available-gb N]
 *
 * Limiar também por ambiente: `DIARIA_MEM_GUARD_MIN_AVAILABLE_GB` (default 8).
 *
 * Saída:
 *   0 — memória ok: pode abrir a onda.
 *   1 — abaixo do limiar: NÃO despachar agora; esperar e medir de novo. Ao
 *       contrário do disco, a memória volta quando uma unidade em voo termina,
 *       então não encerra a rodada.
 *   2 — não deu para medir (sem `/proc/meminfo`, ex.: Windows e macOS): aviso,
 *       o coordenador segue.
 */
import { readFileSync } from "node:fs";
import { parseArgsWithTrueDefault as parseArgs, isMainModule } from "./lib/cli-args.ts";
import {
  describeMemory,
  evaluateMemory,
  parseMeminfo,
  resolveMinAvailableBytes,
} from "./lib/memory-guard.ts";

export interface MemoryGuardDeps {
  readMeminfo: () => string;
  log: (msg: string) => void;
  warn: (msg: string) => void;
}

/** Núcleo injetável; devolve o exit code. */
export function runMemoryGuard(
  args: Record<string, string>,
  env: Record<string, string | undefined>,
  deps: MemoryGuardDeps,
): number {
  const { minAvailableBytes, warnings } = resolveMinAvailableBytes(args, env);
  for (const w of warnings) deps.warn(`[mem-guard] ${w}`);

  let text: string;
  try {
    text = deps.readMeminfo();
  } catch (e) {
    deps.warn(`[mem-guard] não deu para ler /proc/meminfo: ${(e as Error).message}; seguindo sem o guard (exit 2).`);
    return 2;
  }
  const usage = parseMeminfo(text);
  const verdict = evaluateMemory(usage, minAvailableBytes);
  if (usage === null || verdict === "unknown") {
    deps.warn("[mem-guard] /proc/meminfo sem MemAvailable legível; seguindo sem o guard (exit 2).");
    return 2;
  }
  if (verdict === "ok") {
    deps.log(`[mem-guard] ok: ${describeMemory(usage, minAvailableBytes)}`);
    return 0;
  }
  deps.warn(
    `[mem-guard] memória BAIXA: ${describeMemory(usage, minAvailableBytes)}. ` +
      "Não despachar agora; esperar e medir de novo.",
  );
  return 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runMemoryGuard(parseArgs(process.argv.slice(2)), process.env, {
    readMeminfo: () => readFileSync("/proc/meminfo", "utf8"),
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
  });
}
