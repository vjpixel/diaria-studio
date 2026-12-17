/**
 * Handlers in-process de `render-halt-banner.ts` e `pipeline-sentinel.ts` para
 * os runners de etapa (#14599, resíduo). Mora em `scripts/` porque
 * `scripts/lib/**` não pode importar CLI de topo (regra 5 de
 * `test/lib-boundary.test.ts`); os runners registram aqui o que querem rodar
 * sem um `node --import tsx` novo (`registerInProcessHandler`,
 * `scripts/lib/stage-run-inprocess.ts`).
 *
 * - Halt banner: só o banner em texto (`--warning`, `--no-push` ou
 *   `notifications.email_policy = urgent_only`); o halt que manda e-mail
 *   (política `legacy`) tem rede assíncrona e segue pelo spawn.
 *   Import leve, registrado na carga do runner.
 * - Sentinel: `assert`, `exists`, `assert-marker`, `write-marker` e `write`,
 *   só quando o `cwd` do processo é o root do runner (libs do sentinel leem
 *   `process.cwd()`). O módulo é pesado (o grafo de invariantes custa ~1-2 s de
 *   import), então o runner só o carrega, com `enableSentinelInProcess()`, nas
 *   fases que o chamam; `refresh-hashes` e `--wait-seconds` (dorme de verdade)
 *   ficam no spawn.
 */
import { resolve } from "node:path";
import { runCliInProcess } from "./lib/cli-in-process.ts";
import { registerInProcessHandler } from "./lib/stage-run-inprocess.ts";
import { runFindLastEditionWithFbCli } from "./find-last-edition-with-fb.ts";
import { runHaltBannerSync } from "./render-halt-banner.ts";

export const HALT_BANNER_SCRIPT = "scripts/render-halt-banner.ts";
export const SENTINEL_SCRIPT = "scripts/pipeline-sentinel.ts";

export type SentinelCli = (argv: string[], cwd: string) => void;

const SENTINEL_SUBCMDS = new Set(["assert", "exists", "assert-marker", "write-marker", "write"]);

/** Handler do banner: o runner chama uma vez, na carga do módulo. */
export function registerHaltBannerInProcess(): void {
  registerInProcessHandler(HALT_BANNER_SCRIPT, (argv, rootDir) => runHaltBannerSync(argv, { rootDir }));
}

export function sentinelHandler(cli: SentinelCli) {
  return (argv: string[], rootDir: string) => {
    if (!SENTINEL_SUBCMDS.has(argv[0] ?? "")) return undefined;
    if (argv.some((a) => a === "--wait-seconds" || a.startsWith("--wait-seconds=") || a === "--poll-seconds" || a.startsWith("--poll-seconds="))) {
      return undefined;
    }
    if (resolve(process.cwd()) !== resolve(rootDir)) return undefined;
    return runCliInProcess(() => cli(argv, rootDir));
  };
}

/** Carrega `pipeline-sentinel.ts` (import pesado) e liga o handler. Falha de
 * import deixa tudo no spawn, nunca derruba o runner. */
export async function enableSentinelInProcess(): Promise<void> {
  try {
    const mod = await import("./pipeline-sentinel.ts");
    registerInProcessHandler(SENTINEL_SCRIPT, sentinelHandler(mod.runSentinelCli));
  } catch {
    registerInProcessHandler(SENTINEL_SCRIPT, undefined);
  }
}

/** Desliga o handler do sentinel (testes). */
export function disableSentinelInProcess(): void {
  registerInProcessHandler(SENTINEL_SCRIPT, undefined);
}

/** Consulta local do Stage 0; flags fora do contrato seguem por spawn. */
export function registerFbLookupInProcess(): void {
  registerInProcessHandler("scripts/find-last-edition-with-fb.ts", (argv, rootDir) => {
    if (argv.length !== 2 || argv[0] !== "--current" || !/^\d{6}$/.test(argv[1])) return undefined;
    return runFindLastEditionWithFbCli(argv, rootDir);
  });
}
