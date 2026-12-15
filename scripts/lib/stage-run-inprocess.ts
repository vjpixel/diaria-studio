/**
 * Runners de etapa (`stage-0-run.ts`, `stage-1-run.ts`, `stage-2-run.ts`):
 * passos que rodam no mesmo processo em vez de um `node --import tsx` novo
 * (#14599, continuação do #14525/#14561).
 *
 * No Neo cada spawn relê `node_modules` e o cache do tsx, e o Defender
 * escaneia de novo. Este módulo intercepta, no `realExec` dos runners, só os
 * contratos de CLI exatos que os runners usam e cuja lógica não tem rede nem
 * estado global além do disco da edição:
 *
 *   - `scripts/log-event.ts` (as chamadas de log dos runners, #14525,
 *     `tryStageRunLog`);
 *   - `scripts/lib/find-current-edition.ts --resolve AAMMDD`;
 *   - `scripts/update-stage-status.ts --edition-dir ... (--init |
 *     --reconcile-running | --stage N --status S)`.
 *
 * Qualquer outra forma (flag a mais, script diferente) devolve `undefined` e
 * o runner segue pelo spawn de sempre. O resultado tem o mesmo contrato do
 * spawn: exit code + stdout/stderr como texto; nada escreve no stdout do
 * runner, que é o JSON que o orchestrator lê.
 *
 *   - `scripts/render-halt-banner.ts` e `scripts/pipeline-sentinel.ts`
 *     (#14599, resíduo), por handler registrado pelos runners
 *     (`scripts/stage-run-inprocess-handlers.ts`): `lib/` não importa CLI de
 *     topo, e o sentinel é pesado (~1-2 s de import), então só entra nas fases
 *     que o chamam.
 *
 * Fica de fora de propósito: scripts com rede ou com efeitos maiores.
 */
import { format } from "node:util";
import { runUpdateStageStatus } from "./stage-status-cli.ts";
import { runResolveCli } from "./find-current-edition.ts";
import { tryStageRunLog } from "./stage-run-log.ts";

export interface InProcessStepResult {
  code: number;
  stdout: string;
  stderr: string;
}

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";
const CONSOLE_TO_STDOUT: ConsoleMethod[] = ["log", "info", "debug"];
const CONSOLE_TO_STDERR: ConsoleMethod[] = ["warn", "error"];

/**
 * Roda `fn` (síncrona) capturando o que ela escreve por `console.*` — o
 * mesmo texto que o processo filho mandaria para stdout/stderr — para que
 * nada vaze no stdout do runner. Restaura o `console` mesmo se `fn` lançar.
 */
export function captureConsoleSync<T>(fn: () => T): { value: T; stdout: string; stderr: string } {
  let stdout = "";
  let stderr = "";
  const saved = new Map<ConsoleMethod, (...args: unknown[]) => void>();
  for (const m of [...CONSOLE_TO_STDOUT, ...CONSOLE_TO_STDERR]) saved.set(m, console[m]);
  for (const m of CONSOLE_TO_STDOUT) console[m] = (...args: unknown[]) => { stdout += format(...args) + "\n"; };
  for (const m of CONSOLE_TO_STDERR) console[m] = (...args: unknown[]) => { stderr += format(...args) + "\n"; };
  try {
    return { value: fn(), stdout, stderr };
  } finally {
    for (const [m, f] of saved) console[m] = f;
  }
}

const RESOLVE_SCRIPT = "scripts/lib/find-current-edition.ts";
/**
 * Handlers que os runners (`scripts/`) registram para scripts que `lib/` não
 * pode importar (a regra 5 de `test/lib-boundary.test.ts`: lib não importa CLI
 * de topo): `render-halt-banner.ts` e `pipeline-sentinel.ts`, em
 * `scripts/stage-run-inprocess-handlers.ts`. Devolver `undefined` = esta
 * forma não roda in-process (spawn).
 */
export type InProcessHandler = (argv: string[], rootDir: string) => InProcessStepResult | undefined;
const registered = new Map<string, InProcessHandler>();

export function registerInProcessHandler(script: string, handler: InProcessHandler | undefined): void {
  if (handler) registered.set(script, handler);
  else registered.delete(script);
}

const STAGE_STATUS_SCRIPT = "scripts/update-stage-status.ts";

/** `--edition-dir X` + exatamente uma das 3 formas que os runners usam. */
function isRunnerStageStatusContract(argv: string[]): boolean {
  if (argv.length < 3 || argv[0] !== "--edition-dir" || !argv[1] || argv[1].startsWith("--")) return false;
  const rest = argv.slice(2);
  if (rest.length === 1) return rest[0] === "--init" || rest[0] === "--reconcile-running";
  if (rest.length !== 4 || rest[0] !== "--stage" || rest[2] !== "--status") return false;
  return /^\d+$/.test(rest[1]) && ["pending", "running", "done", "failed"].includes(rest[3]);
}

export function tryStageRunInProcess(script: string, argv: string[], rootDir: string): InProcessStepResult | undefined {
  const logged = tryStageRunLog(script, argv, rootDir);
  if (logged) return logged;

  if (script === RESOLVE_SCRIPT) {
    if (argv.length !== 2 || argv[0] !== "--resolve" || !argv[1] || argv[1].startsWith("--")) return undefined;
    return runCaptured(() => runResolveCli(argv[1], rootDir));
  }

  const handler = registered.get(script);
  if (handler) return handler(argv, rootDir);

  if (script === STAGE_STATUS_SCRIPT) {
    if (!isRunnerStageStatusContract(argv)) return undefined;
    return runCaptured(() => runUpdateStageStatus(argv, rootDir));
  }

  return undefined;
}

/** Junta a saída por `console.*` (ex.: o aviso de backfill de `applyUpdate`)
 * com a devolvida pela função; exceção vira exit 1 com `Fatal:`, como o
 * `main().catch` do CLI. */
function runCaptured(fn: () => InProcessStepResult): InProcessStepResult {
  const c = captureConsoleSync((): InProcessStepResult => {
    try {
      return fn();
    } catch (e) {
      return { code: 1, stdout: "", stderr: format("Fatal:", e) + "\n" };
    }
  });
  return { code: c.value.code, stdout: c.stdout + c.value.stdout, stderr: c.stderr + c.value.stderr };
}
