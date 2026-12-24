/** Um guard do despachante único de PreToolUse/Bash (#14045). */
export interface DispatchGuard {
  /** Nome do arquivo em `.claude/hooks/`. */
  file: string;
  /** `worker`: exporta `runHook(data, write)` e roda numa Worker; `spawn-if-applies`: exporta `appliesTo(payload)` e roda como processo filho quando se aplica. */
  mode: "worker" | "spawn-if-applies";
  /** Teto de tempo do guard, em ms (o `timeout` antigo do settings.json). */
  timeoutMs: number;
  /** Só `spawn-if-applies`: `"run"` roda o guard quando o `appliesTo` lança (fail-closed). */
  onFilterError?: "run" | "skip";
  /** Só `spawn-if-applies`: `"deny"` nega quando o CLI passa do teto e o filtro confirmou (#16747). */
  onTimeout?: "deny";
  /** A falha do guard vai também no `additionalContext`. */
  failureAsContext?: boolean;
}

export interface GuardRun {
  /** Saídas cruas, na ordem dos guards (`""` para pendente encerrado numa saída antecipada). */
  outputs: string[];
  /** Falhas de guard (carga, exceção, teto, filtro), uma por linha. */
  notices: string[];
  /** Falhas de guard com `failureAsContext`, que vão também no `additionalContext`. */
  contextNotices: string[];
  /** `true` quando um deny saiu antes de todos terminarem. */
  early: boolean;
}

export const GUARDS: readonly DispatchGuard[];
export const STARTUP_MARGIN_MS: number;
export const TIMEOUT_DENY_BUDGET_MS: number;
export const FILTER_STEP_TIMEOUT_MS: number;
export const FILTER_TOTAL_TIMEOUT_MS: number;
export interface DispatchOptions {
  guards?: readonly DispatchGuard[];
  hooksDir?: string;
  /** Teto de um passo (import + `appliesTo` de um guard) da Worker de filtros, em ms (#14302). */
  filterStepMs?: number;
  /** Teto da fase de filtros inteira, em ms (#14302). */
  filterTotalMs?: number;
  /** Script da Worker de filtros (padrão: `pretooluse-bash-dispatch-filter.mjs`); costura de teste para simular partida lenta (#14451). */
  filterScript?: string;
  /** Prazo total dos `timeoutDenyReason` da chamada, em ms (padrão `TIMEOUT_DENY_BUDGET_MS`); costura de teste (#16784). */
  denyBudgetMs?: number;
}
export function worstCaseMs(guards?: readonly DispatchGuard[]): number;
export function combineHookOutputs(
  outputs: readonly string[],
  notices?: readonly string[],
  contextNotices?: readonly string[],
): Record<string, unknown> | null;
export function killProcessTree(
  child: { pid?: number; exitCode: number | null; signalCode: string | null; kill(signal?: string): boolean } | null | undefined,
  deps?: {
    platform?: string;
    spawnFn?: (cmd: string, args: string[], opts: object) => { on?(ev: string, fn: () => void): unknown; unref?(): void };
    killFn?: (pid: number, signal: string) => unknown;
  },
): void;
export function runGuards(
  raw: string,
  opts?: DispatchOptions,
): Promise<GuardRun>;
export function dispatch(raw: string, opts?: DispatchOptions): Promise<string>;
