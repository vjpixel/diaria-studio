/**
 * hermes-gh-wrapper-check.ts (#16513)
 *
 * O wrapper `hermes/scripts/gh-wrapper.mjs` é a checagem de segredo do `gh`
 * para agente que roda fora do Claude Code, e só vale se o `gh` achado no PATH
 * do serviço do Hermes for ele. Instalação é manual (`hermes/README.md`), por
 * isso a conferência é recorrente: roda junto do
 * `Diaria-Systemd-Units-Drift-Alarm` (`scripts/systemd-units-drift-alarm.ts`).
 *
 * Só leitura: `systemctl --user show` e `stat`.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { join } from "node:path";

export const HERMES_GH_WRAPPER_CHECK = "hermes-gh-wrapper";
export const HERMES_SERVICE = "hermes-gateway.service";
export const WRAPPER_RELATIVE_PATH = "hermes/scripts/gh-wrapper.mjs";

export type HermesGhStatus =
  | { status: "ok"; resolved: string }
  | { status: "not-wrapper"; resolved: string | null; path: string }
  | { status: "no-service" }
  | { status: "cannot-verify"; reason: string };

export interface HermesGhDeps {
  /** Saída de `systemctl --user show -p LoadState -p Environment <serviço>`. */
  showService?: (service: string) => string;
  /** Primeiro `gh` executável do PATH, ou `null`. */
  resolveGh?: (pathEnv: string) => string | null;
  realpath?: (p: string) => string;
}

function showService(service: string): string {
  return execFileSync("systemctl", ["--user", "show", "-p", "LoadState", "-p", "Environment", service], {
    encoding: "utf8",
    timeout: 15_000,
  });
}

/** Mesma regra do shell: 1º arquivo `gh` executável, na ordem do PATH. */
export function resolveGhInPath(pathEnv: string): string | null {
  for (const dir of pathEnv.split(":").filter(Boolean)) {
    const candidate = join(dir, "gh");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    return candidate;
  }
  return null;
}

/** Pure: valor de `PATH` na saída do `systemctl show` (última atribuição vence). */
export function parseServicePath(shown: string): string | null {
  const env = /^Environment=(.*)$/m.exec(shown)?.[1] ?? "";
  let path: string | null = null;
  for (const m of env.matchAll(/"PATH=([^"]*)"|(?:^|\s)PATH=(\S*)/g)) path = m[1] ?? m[2];
  return path;
}

export function checkHermesGhWrapper(repoRootAbs: string, deps: HermesGhDeps = {}): HermesGhStatus {
  const realpath = deps.realpath ?? realpathSync;
  let shown: string;
  try {
    shown = (deps.showService ?? showService)(HERMES_SERVICE);
  } catch (e) {
    return { status: "cannot-verify", reason: `systemctl falhou: ${(e as Error).message}` };
  }
  if (/^LoadState=not-found$/m.test(shown)) return { status: "no-service" };
  const path = parseServicePath(shown);
  if (!path) return { status: "cannot-verify", reason: `${HERMES_SERVICE} sem PATH em Environment` };
  const resolved = (deps.resolveGh ?? resolveGhInPath)(path);
  if (resolved) {
    try {
      if (realpath(resolved) === realpath(join(repoRootAbs, WRAPPER_RELATIVE_PATH))) return { status: "ok", resolved };
    } catch (e) {
      return { status: "cannot-verify", reason: `realpath falhou: ${(e as Error).message}` };
    }
  }
  return { status: "not-wrapper", resolved, path };
}

export function buildHermesGhWrapperAlarm(
  result: Extract<HermesGhStatus, { status: "not-wrapper" }>,
  repoRootAbs: string,
): { subject: string; body: string; fingerprint: string } {
  const wrapper = join(repoRootAbs, WRAPPER_RELATIVE_PATH);
  return {
    subject: "O gh do serviço do Hermes não passa pelo wrapper",
    fingerprint: `resolve:${result.resolved ?? "nenhum"}`,
    body: [
      `No PATH de ${HERMES_SERVICE}, \`gh\` resolve para \`${result.resolved ?? "nada"}\`, não para \`${wrapper}\` (#16513).`,
      "",
      "Instalar (no `300`):",
      "",
      "```bash",
      "mkdir -p ~/.local/bin",
      `ln -sfn ${wrapper} ~/.local/bin/gh`,
      "```",
      "",
      "Conferir: `npx tsx scripts/systemd-units-drift-alarm.ts --dry-run` (no checkout principal).",
    ].join("\n"),
  };
}
