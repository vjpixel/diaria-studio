/**
 * scripts/check-memory-guard.ts (#16803, passo 3)
 *
 * Guard de memória disponível antes de cada despacho do `/diaria-overnight`.
 * Só mede e responde: não mata processo nem limpa nada. Lógica pura em
 * `scripts/lib/memory-guard.ts`.
 *
 * As vagas descontam o que um `diaria-heavy-*.scope` ativo ainda pode pedir
 * (#16847, `heavy_pending_gib`). Sem `systemctl`, avisa, não desconta e grava
 * `null` (não mediu é diferente de 0, #16960).
 *
 * Origem: rodada de 24/12/2026, o `300` ficou sem memória e a sessão do Claude
 * caiu junto.
 *
 * Uso:
 *   npx tsx scripts/check-memory-guard.ts [--min-available-gb N] [--units-in-flight N] [--plan {plan.json}] [--session-id ID]
 *
 * `--plan` anexa a medição a `memory_checks` do `plan.json`, em todo veredito,
 * com `source: "check-memory-guard"` (#17225). Falha ao gravar só avisa no
 * stderr: o exit code é sempre o veredito de memória.
 *
 * Plano cujo `session_id` é de outra sessão não é gravado (#17287). A sessão
 * vem de `--session-id` ou de `CLAUDE_CODE_SESSION_ID` (o hook
 * `inject-session-id.mjs` não cobre este script). Sessão desconhecida grava no
 * plano informado e avisa que o dono não foi conferido.
 *
 * Confere também a ocupação do `/tmp` (#17598), com o limiar do alarme
 * `tmp-disk-alarm.ts`: grava `tmp_occupancy_pct` na linha JSON e, acima dele,
 * avisa no stderr com os maiores ocupantes. Só avisa, o exit não muda.
 *
 * Limiar também por ambiente: `DIARIA_MEM_GUARD_MIN_AVAILABLE_GB` (default 8).
 *
 * stdout traz sempre uma linha JSON, o registro de `memory_checks` do
 * `plan.json` (`vagas` = quantas unidades ainda cabem); o texto para humano vai
 * no stderr. Exit 1 sem essa linha é falha do Node/tsx, não veredito do guard.
 *
 * Com 0 em voo, limiar abaixo de 8 não muda o que é despachado: reserva mais
 * uma unidade já somam 8 GiB.
 *
 * Saída:
 *   0 — memória ok: pode despachar até `vagas` unidades.
 *   1 — abaixo do limiar ou sem vaga: NÃO despachar agora; esperar e medir de
 *       novo. Ao contrário do disco, a memória volta quando uma unidade em voo
 *       termina. Também `--units-in-flight` inválido (`flag-invalida`, com
 *       `motivo` na linha JSON): corrigir o comando.
 *   2 — não deu para medir (sem `/proc/meminfo`, ex.: Windows e macOS): aviso,
 *       o coordenador segue.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statfsSync } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgsWithTrueDefault as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveAgainstMainCheckout } from "./lib/main-checkout-root.ts";
import { writePlanJsonAtomic } from "./lib/plan-local-shadow.ts";
import { currentSessionId } from "./lib/session-transcript.ts";
import { recoverPlanFromSafeBackupWithWarning } from "./lib/plan-safe-backup.ts";
import {
  computeSlots,
  describeMemory,
  evaluateMemory,
  heavyPendingBytes,
  HEAVY_SCOPES_ARGS,
  parseMeminfo,
  resolveMinAvailableBytes,
  resolveUnitsInFlight,
  toGib,
  unknownFlagWarnings,
  type MemoryGuardVerdict,
  type MemoryUsage,
} from "./lib/memory-guard.ts";
import {
  evaluateTmpDiskAlarm,
  formatTmpOccupants,
  selectTmpOccupants,
  type TmpDiskUsage,
  type TmpOccupant,
} from "./lib/tmp-disk-alarm.ts";
import { collectTmpOccupants } from "./tmp-disk-alarm.ts";
refuseDryRunEntrypoint(import.meta.url, "check-memory-guard.ts"); // #17821

export interface MemoryGuardDeps {
  readMeminfo: () => string;
  /** Saída de `systemctl <HEAVY_SCOPES_ARGS>`; vazia sem scope ativo. */
  readHeavyScopes: () => string;
  /** stdout: só a linha JSON do registro. */
  log: (msg: string) => void;
  warn: (msg: string) => void;
  now?: () => Date;
  /** Ocupação do `/tmp` (#17598); ausente = não confere. */
  readTmpUsage?: () => TmpDiskUsage;
  listTmpOccupants?: () => TmpOccupant[];
}

/** Aviso de `/tmp` acima do limiar, comum ao guard e à gravação da onda. */
export function tmpAlarmMessage(pct: number): string {
  return (
    `/tmp em ${pct}%, acima do limiar do alarme (a cota estoura perto de 80%): não abrir clone nem cópia em /tmp ` +
    "ou no scratchpad; mandar para a pasta temporária da rodada e mover para lá as cópias que já existem."
  );
}

/** Falha aqui não descarta a medição já feita. */
function warnTmpOccupants(deps: MemoryGuardDeps): void {
  try {
    for (const line of formatTmpOccupants(selectTmpOccupants(deps.listTmpOccupants?.() ?? []))) {
      deps.warn(`[mem-guard] ${line}`);
    }
  } catch (e) {
    deps.warn(`[mem-guard] não listei os ocupantes do /tmp: ${(e as Error).message}`);
  }
}

/** Mede o `/tmp`. `null` = não mediu. Nunca lança: falha só avisa. */
function checkTmp(deps: MemoryGuardDeps): { pct: number; alarm: boolean } | null {
  if (!deps.readTmpUsage) return null;
  try {
    const evaluation = evaluateTmpDiskAlarm(deps.readTmpUsage());
    const pct = Math.round(evaluation.occupancyPct * 100);
    if (evaluation.triggered) {
      deps.warn(`[mem-guard] ${tmpAlarmMessage(pct)}`);
      warnTmpOccupants(deps);
    }
    return { pct, alarm: evaluation.triggered };
  } catch (e) {
    // Sem /tmp (Windows) não há o que conferir.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      deps.warn(`[mem-guard] não medi o /tmp: ${(e as Error).message}`);
    }
    return null;
  }
}

/** Anexa a linha medida a `memory_checks`. Nunca lança: o exit code é o veredito. */
function appendToPlan(rawPath: string, line: string, sessionId: string | null, warn: (msg: string) => void): void {
  const skip = (why: string) => warn(`[mem-guard] medição não gravada no plano: ${why}`);
  // `parseArgsWithTrueDefault` devolve "true" para a flag sem valor.
  if (rawPath === "" || rawPath === "true") return skip("--plan sem caminho");
  try {
    const planPath = resolveAgainstMainCheckout(rawPath);
    recoverPlanFromSafeBackupWithWarning(planPath);
    const plan: unknown = JSON.parse(readFileSync(planPath, "utf8"));
    if (plan === null || typeof plan !== "object" || Array.isArray(plan)) return skip("raiz não é um objeto");
    const owner = (plan as Record<string, unknown>).session_id;
    const owned = typeof owner === "string" && owner !== "";
    if (owned && sessionId !== null && owner !== sessionId) {
      return skip(
        `${planPath} é da sessão ${owner}, não desta (${sessionId}); ` +
          "use o plan.json desta rodada (caminho resolvido, com sufixo)",
      );
    }
    // `writePlanJsonAtomic` descarta a escrita em plano de overnight encerrado sem lançar.
    if (basename(dirname(dirname(planPath))) === "overnight" && (plan as Record<string, unknown>).ended_at) {
      return skip("plano encerrado (ended_at); não copiar à mão");
    }
    const checks = (plan as Record<string, unknown>).memory_checks ?? [];
    if (!Array.isArray(checks)) return skip("memory_checks não é um array");
    const entry = { ...JSON.parse(line), source: "check-memory-guard" };
    writePlanJsonAtomic(planPath, JSON.stringify({ ...plan, memory_checks: [...checks, entry] }, null, 2) + "\n");
    if (owned && sessionId === null) {
      warn(`[mem-guard] sessão desconhecida: medição gravada em ${planPath} sem conferir o dono (sessão ${owner})`);
    }
  } catch (e) {
    skip((e as Error).message);
  }
}

/** Núcleo injetável; devolve o exit code. */
export function runMemoryGuard(
  args: Record<string, string>,
  env: Record<string, string | undefined>,
  deps: MemoryGuardDeps,
): number {
  const threshold = resolveMinAvailableBytes(args, env);
  const inFlight = resolveUnitsInFlight(args);
  // Flag sem valor chega como "true".
  const flagId = args["session-id"] === "true" ? "" : (args["session-id"] ?? "").trim();
  const sessionId = flagId || currentSessionId(env);
  const { minAvailableBytes } = threshold;
  const { unitsInFlight } = inFlight;
  for (const w of [...unknownFlagWarnings(args), ...threshold.warnings, ...inFlight.warnings]) {
    deps.warn(`[mem-guard] ${w}`);
  }

  let heavyPending: number | null = null;
  const slotsFor = (usage: MemoryUsage) =>
    computeSlots(usage.availableBytes, unitsInFlight ?? 0, heavyPending ?? 0);
  const record = (veredito: MemoryGuardVerdict, usage: MemoryUsage | null, motivo?: string) => {
    const tmp = checkTmp(deps);
    const line = JSON.stringify({
      at: (deps.now?.() ?? new Date()).toISOString(),
      veredito,
      mem_available_gib: toGib(usage?.availableBytes ?? null),
      swap_free_gib: toGib(usage?.swapFreeBytes ?? null),
      min_available_gib: toGib(minAvailableBytes),
      units_in_flight: unitsInFlight,
      heavy_pending_gib: toGib(heavyPending),
      vagas: usage === null ? null : slotsFor(usage),
      motivo,
      tmp_occupancy_pct: tmp?.pct,
      tmp_alarm: tmp?.alarm,
    });
    deps.log(line);
    if (args.plan !== undefined) appendToPlan(args.plan, line, sessionId, deps.warn);
  };
  const unknown = (why: string): number => {
    deps.warn(`[mem-guard] ${why}; seguindo sem o guard (exit 2).`);
    record("unknown", null);
    return 2;
  };

  if (inFlight.error !== undefined) {
    deps.warn(`[mem-guard] ${inFlight.error}; recusado, corrigir o comando (exit 1).`);
    record("flag-invalida", null, inFlight.error);
    return 1;
  }

  let text: string;
  try {
    text = deps.readMeminfo();
  } catch (e) {
    return unknown(`não deu para ler /proc/meminfo: ${(e as Error).message}`);
  }
  const usage = parseMeminfo(text);
  if (usage !== null) {
    try {
      heavyPending = heavyPendingBytes(deps.readHeavyScopes());
    } catch (e) {
      deps.warn(`[mem-guard] não li os scopes do run-heavy, vagas sem esse desconto: ${(e as Error).message}`);
    }
  }
  const verdict = evaluateMemory(usage, minAvailableBytes, unitsInFlight ?? 0, heavyPending ?? 0);
  if (usage === null || verdict === "unknown") return unknown("/proc/meminfo sem MemAvailable legível");
  if (usage.totalBytes !== null && minAvailableBytes >= usage.totalBytes) {
    deps.warn("[mem-guard] limiar >= MemTotal: nunca vai passar nesta máquina; conferir a flag e a env.");
  }
  record(verdict, usage);
  const heavy = heavyPending !== null && heavyPending > 0 ? `, run-heavy ainda pode pedir ${toGib(heavyPending)} GiB` : "";
  const detail = describeMemory(usage, minAvailableBytes) + heavy;
  if (verdict === "ok") {
    deps.warn(`[mem-guard] ok: ${detail}; vagas: ${slotsFor(usage)}`);
    return 0;
  }
  const cause = verdict === "low" ? "memória BAIXA" : `sem vaga para outra unidade (${unitsInFlight ?? 0} em voo)`;
  deps.warn(`[mem-guard] ${cause}: ${detail}. Não despachar agora; esperar e medir de novo.`);
  return 1;
}

/** I/O real da máquina, compartilhado com `record-overnight-wave.ts` (#17213). */
export function systemMemoryGuardDeps(): MemoryGuardDeps {
  return {
    readMeminfo: () => readFileSync("/proc/meminfo", "utf8"),
    readHeavyScopes: () =>
      execFileSync("systemctl", HEAVY_SCOPES_ARGS, {
        encoding: "utf8",
        timeout: 10_000,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      }),
    log: (m) => console.log(m),
    warn: (m) => console.warn(m),
    readTmpUsage: () => {
      const stat = statfsSync("/tmp");
      return { totalBlocks: stat.blocks, availableBlocks: stat.bavail };
    },
    listTmpOccupants: () => collectTmpOccupants("/tmp"),
  };
}

if (isMainModule(import.meta.url)) {
  process.exitCode = runMemoryGuard(parseArgs(process.argv.slice(2)), process.env, systemMemoryGuardDeps());
}
