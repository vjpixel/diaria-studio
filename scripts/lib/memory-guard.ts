/**
 * scripts/lib/memory-guard.ts (#16803, passo 3)
 *
 * Lógica PURA do guard de memória que o `/diaria-overnight` roda antes de
 * despachar (I/O em `scripts/check-memory-guard.ts`), no molde do
 * `disk-space-guard.ts`.
 *
 * Mede `MemAvailable` de `/proc/meminfo`, não `MemFree`: a segunda ignora o
 * cache de página que o kernel devolve sob pressão e recusaria onda à toa.
 * Valores em GiB, mesmo quando a flag diz `gb`.
 *
 * Passar no limiar não basta para abrir a onda inteira: cada unidade roda `tsc`
 * e testes. Os 4 GiB vêm do `tsc` 5.9 (medido no `300` em 24/12/2026); o 7 usa
 * 2,4 GiB, mas a unidade inteira não foi medida de novo (#17545). Por isso o guard
 * também calcula quantas unidades cabem (`computeSlots`), descontando o que
 * um `run-heavy` ativo ainda pode consumir (`heavyPendingBytes`, #16847).
 */

export const DEFAULT_MIN_AVAILABLE_GB = 8;
export const ENV_MIN_AVAILABLE_GB = "DIARIA_MEM_GUARD_MIN_AVAILABLE_GB";
export const MIN_AVAILABLE_FLAG = "min-available-gb";
export const UNITS_IN_FLIGHT_FLAG = "units-in-flight";
/** Folga fora das unidades e custo de cada uma, em GiB. */
export const RESERVE_GB = 4;
export const PER_UNIT_GB = 4;

const GIB = 1024 * 1024 * 1024;

export interface MemoryUsage {
  availableBytes: number;
  /** `null` quando o campo não veio; só a mensagem e o registro usam. */
  totalBytes: number | null;
  swapFreeBytes: number | null;
}

export type MemoryGuardVerdict = "ok" | "low" | "sem-vaga" | "unknown" | "flag-invalida";

/** Pura. `null` quando não há `MemAvailable` legível; nunca assume zero. */
export function parseMeminfo(text: string): MemoryUsage | null {
  const bytes = (field: string): number | null => {
    const m = new RegExp(`^${field}:[ \\t]+(\\d+)[ \\t]+kB[ \\t\\r]*$`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const availableBytes = bytes("MemAvailable");
  if (availableBytes === null) return null;
  return { availableBytes, totalBytes: bytes("MemTotal"), swapFreeBytes: bytes("SwapFree") };
}

/** Argumentos do `systemctl` que alimentam `heavyPendingBytes`. */
export const HEAVY_SCOPES_ARGS = [
  "--user",
  "show",
  "diaria-heavy-*.scope",
  "--property=ActiveState,MemoryMax,MemoryCurrent",
];

/**
 * Pura. Quanto os scopes do `run-heavy` ainda podem pedir, a partir da saída de
 * `systemctl show` (um bloco `Campo=valor` por unit, separados por linha vazia).
 * Vale o MAIOR `MemoryMax - MemoryCurrent`, não a soma: o `flock` roda um por
 * vez, e somar os da fila descontaria memória que nunca é pedida ao mesmo
 * tempo. Sem `MemoryCurrent` legível conta o teto inteiro.
 */
export function heavyPendingBytes(showOutput: string): number {
  let pending = 0;
  for (const block of showOutput.split(/\n\s*\n/)) {
    const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(block)?.[1].trim() ?? "";
    const max = field("MemoryMax");
    if (!["active", "activating"].includes(field("ActiveState")) || !/^\d+$/.test(max)) continue;
    const current = field("MemoryCurrent");
    pending = Math.max(pending, Number(max) - (/^\d+$/.test(current) ? Number(current) : 0));
  }
  return pending;
}

/**
 * Pura. Quantas unidades ainda cabem. As em voo são descontadas mesmo que já
 * estejam consumindo memória (contam duas vezes): algumas ainda não chegaram
 * ao `tsc`, e errar para menos é o lado seguro.
 */
export function computeSlots(availableBytes: number, unitsInFlight: number, heavyPending = 0): number {
  const fit = Math.floor((availableBytes - heavyPending - RESERVE_GB * GIB) / (PER_UNIT_GB * GIB));
  return Math.max(0, fit - unitsInFlight);
}

/** Pura. Leitura inválida é `unknown`, nunca `ok`. */
export function evaluateMemory(
  usage: MemoryUsage | null,
  minAvailableBytes: number,
  unitsInFlight = 0,
  heavyPending = 0,
): MemoryGuardVerdict {
  if (usage === null || !Number.isFinite(usage.availableBytes) || usage.availableBytes < 0) return "unknown";
  if (usage.availableBytes < minAvailableBytes) return "low";
  return computeSlots(usage.availableBytes, unitsInFlight, heavyPending) === 0 ? "sem-vaga" : "ok";
}

/** Flag > variável de ambiente > default. Valor inválido cai no próximo nível e entra em `warnings`. */
export function resolveMinAvailableBytes(
  args: Record<string, string | undefined>,
  env: Record<string, string | undefined>,
): { minAvailableBytes: number; warnings: string[] } {
  const warnings: string[] = [];
  for (const [source, raw] of [
    [`--${MIN_AVAILABLE_FLAG}`, args[MIN_AVAILABLE_FLAG]],
    [ENV_MIN_AVAILABLE_GB, env[ENV_MIN_AVAILABLE_GB]],
  ] as const) {
    if (raw === undefined) continue;
    const n = raw.trim() === "" ? NaN : Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      warnings.push(`${source}=${raw} inválido, ignorado`);
      continue;
    }
    return { minAvailableBytes: n * GIB, warnings };
  }
  return { minAvailableBytes: DEFAULT_MIN_AVAILABLE_GB * GIB, warnings };
}

/**
 * Inteiro >= 0. Ausente é `null` com aviso (a conta usa 0, o registro não finge
 * que alguém informou 0). Inválido vem em `error`: virar 0 liberaria vagas.
 */
export function resolveUnitsInFlight(args: Record<string, string | undefined>): {
  unitsInFlight: number | null;
  warnings: string[];
  error?: string;
} {
  const raw = args[UNITS_IN_FLIGHT_FLAG];
  if (raw === undefined) {
    return { unitsInFlight: null, warnings: [`sem --${UNITS_IN_FLIGHT_FLAG}: vagas calculadas sem descontar ninguém`] };
  }
  if (/^\d+$/.test(raw.trim())) return { unitsInFlight: Number(raw), warnings: [] };
  return { unitsInFlight: null, warnings: [], error: `--${UNITS_IN_FLIGHT_FLAG}=${raw} inválido` };
}

/** Nome de flag errado cairia calado no default; só avisa. */
export function unknownFlagWarnings(args: Record<string, string | undefined>): string[] {
  const known: string[] = [MIN_AVAILABLE_FLAG, UNITS_IN_FLIGHT_FLAG, "plan", "session-id"];
  return Object.keys(args)
    .filter((k) => !known.includes(k))
    .map((k) => `flag desconhecida --${k}, ignorada`);
}

/** GiB com duas casas; `null` quando o campo não veio. */
export function toGib(bytes: number | null): number | null {
  return bytes === null ? null : Math.round((bytes / GIB) * 100) / 100;
}

export function describeMemory(usage: MemoryUsage, minAvailableBytes: number): string {
  const gib = (b: number) => `${(b / GIB).toFixed(2)} GiB`;
  const total = usage.totalBytes === null ? "" : ` de ${gib(usage.totalBytes)}`;
  const swap = usage.swapFreeBytes === null ? "" : `, SwapFree ${gib(usage.swapFreeBytes)}`;
  return `MemAvailable ${gib(usage.availableBytes)}${total}${swap} (limiar ${gib(minAvailableBytes)})`;
}
