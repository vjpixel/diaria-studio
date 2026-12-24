/**
 * scripts/check-memory-guard.ts (#16803, passo 3)
 *
 * Guard de memória disponível antes de cada despacho do `/diaria-overnight`.
 * Só mede e responde: não mata processo nem limpa nada. Lógica pura em
 * `scripts/lib/memory-guard.ts`.
 *
 * Origem: rodada de 24/12/2026, o `300` ficou sem memória e a sessão do Claude
 * caiu junto.
 *
 * Uso:
 *   npx tsx scripts/check-memory-guard.ts [--min-available-gb N] [--units-in-flight N]
 *
 * Limiar também por ambiente: `DIARIA_MEM_GUARD_MIN_AVAILABLE_GB` (default 8).
 *
 * stdout traz sempre uma linha JSON, o registro de `memory_checks` do
 * `plan.json` (`vagas` = quantas unidades ainda cabem); o texto para humano vai
 * no stderr. Exit 1 sem essa linha é falha do Node/tsx, não veredito do guard.
 *
 * Saída:
 *   0 — memória ok: pode despachar até `vagas` unidades.
 *   1 — abaixo do limiar ou sem vaga: NÃO despachar agora; esperar e medir de
 *       novo. Ao contrário do disco, a memória volta quando uma unidade em voo
 *       termina.
 *   2 — não deu para medir (sem `/proc/meminfo`, ex.: Windows e macOS): aviso,
 *       o coordenador segue.
 */
import { readFileSync } from "node:fs";
import { parseArgsWithTrueDefault as parseArgs, isMainModule } from "./lib/cli-args.ts";
import {
  computeSlots,
  describeMemory,
  evaluateMemory,
  parseMeminfo,
  resolveMinAvailableBytes,
  resolveUnitsInFlight,
  toGib,
  type MemoryGuardVerdict,
  type MemoryUsage,
} from "./lib/memory-guard.ts";

export interface MemoryGuardDeps {
  readMeminfo: () => string;
  /** stdout: só a linha JSON do registro. */
  log: (msg: string) => void;
  warn: (msg: string) => void;
  now?: () => Date;
}

/** Núcleo injetável; devolve o exit code. */
export function runMemoryGuard(
  args: Record<string, string>,
  env: Record<string, string | undefined>,
  deps: MemoryGuardDeps,
): number {
  const threshold = resolveMinAvailableBytes(args, env);
  const inFlight = resolveUnitsInFlight(args);
  const { minAvailableBytes } = threshold;
  const { unitsInFlight } = inFlight;
  for (const w of [...threshold.warnings, ...inFlight.warnings]) deps.warn(`[mem-guard] ${w}`);

  const record = (veredito: MemoryGuardVerdict, usage: MemoryUsage | null) =>
    deps.log(
      JSON.stringify({
        at: (deps.now?.() ?? new Date()).toISOString(),
        veredito,
        mem_available_gib: toGib(usage?.availableBytes ?? null),
        swap_free_gib: toGib(usage?.swapFreeBytes ?? null),
        min_available_gib: toGib(minAvailableBytes),
        units_in_flight: unitsInFlight,
        vagas: usage === null ? null : computeSlots(usage.availableBytes, unitsInFlight),
      }),
    );
  const unknown = (why: string): number => {
    deps.warn(`[mem-guard] ${why}; seguindo sem o guard (exit 2).`);
    record("unknown", null);
    return 2;
  };

  let text: string;
  try {
    text = deps.readMeminfo();
  } catch (e) {
    return unknown(`não deu para ler /proc/meminfo: ${(e as Error).message}`);
  }
  const usage = parseMeminfo(text);
  const verdict = evaluateMemory(usage, minAvailableBytes, unitsInFlight);
  if (usage === null || verdict === "unknown") return unknown("/proc/meminfo sem MemAvailable legível");
  if (usage.totalBytes !== null && minAvailableBytes >= usage.totalBytes) {
    deps.warn("[mem-guard] limiar >= MemTotal: nunca vai passar nesta máquina; conferir a flag e a env.");
  }
  record(verdict, usage);
  const detail = describeMemory(usage, minAvailableBytes);
  if (verdict === "ok") {
    deps.warn(`[mem-guard] ok: ${detail}; vagas: ${computeSlots(usage.availableBytes, unitsInFlight)}`);
    return 0;
  }
  const cause = verdict === "low" ? "memória BAIXA" : `sem vaga para outra unidade (${unitsInFlight} em voo)`;
  deps.warn(`[mem-guard] ${cause}: ${detail}. Não despachar agora; esperar e medir de novo.`);
  return 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runMemoryGuard(parseArgs(process.argv.slice(2)), process.env, {
    readMeminfo: () => readFileSync("/proc/meminfo", "utf8"),
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
  });
}
