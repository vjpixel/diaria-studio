/**
 * scripts/lib/memory-guard.ts (#16803, passo 3)
 *
 * Lógica PURA do guard de memória que o `/diaria-overnight` roda antes de
 * abrir cada onda (I/O em `scripts/check-memory-guard.ts`), no molde do
 * `disk-space-guard.ts`.
 *
 * Mede `MemAvailable` de `/proc/meminfo`, não `MemFree`: a segunda ignora o
 * cache de página que o kernel devolve sob pressão e recusaria onda à toa.
 * Valores em GiB, mesmo quando a flag diz `gb`.
 */

export const DEFAULT_MIN_AVAILABLE_GB = 8;
export const ENV_MIN_AVAILABLE_GB = "DIARIA_MEM_GUARD_MIN_AVAILABLE_GB";
export const MIN_AVAILABLE_FLAG = "min-available-gb";

const GIB = 1024 * 1024 * 1024;

export interface MemoryUsage {
  availableBytes: number;
  /** `null` quando `MemTotal` não veio; só entra na mensagem. */
  totalBytes: number | null;
}

export type MemoryGuardVerdict = "ok" | "low" | "unknown";

/** Pura. `null` quando não há `MemAvailable` legível; nunca assume zero. */
export function parseMeminfo(text: string): MemoryUsage | null {
  const bytes = (field: string): number | null => {
    const m = new RegExp(`^${field}:[ \\t]+(\\d+)[ \\t]+kB[ \\t\\r]*$`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  const availableBytes = bytes("MemAvailable");
  if (availableBytes === null) return null;
  return { availableBytes, totalBytes: bytes("MemTotal") };
}

/** Pura. Leitura inválida é `unknown`, nunca `ok`. */
export function evaluateMemory(usage: MemoryUsage | null, minAvailableBytes: number): MemoryGuardVerdict {
  if (usage === null || !Number.isFinite(usage.availableBytes) || usage.availableBytes < 0) return "unknown";
  return usage.availableBytes < minAvailableBytes ? "low" : "ok";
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

export function describeMemory(usage: MemoryUsage, minAvailableBytes: number): string {
  const gib = (b: number) => `${(b / GIB).toFixed(1)} GiB`;
  const total = usage.totalBytes === null ? "" : ` de ${gib(usage.totalBytes)}`;
  return `MemAvailable ${gib(usage.availableBytes)}${total} (limiar ${gib(minAvailableBytes)})`;
}
