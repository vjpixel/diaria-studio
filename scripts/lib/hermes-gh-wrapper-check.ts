/**
 * hermes-gh-wrapper-check.ts (#16513)
 *
 * O wrapper `hermes/scripts/gh-wrapper.mjs` é a checagem de segredo do `gh`
 * para agente que roda fora do Claude Code, e só vale se o `gh` achado no PATH
 * das units do Hermes for ele. A instalação é um drop-in manual
 * (`hermes/systemd/gh-wrapper.conf`, `hermes/README.md`), por isso a
 * conferência é recorrente: roda junto do `Diaria-Systemd-Units-Drift-Alarm`
 * (`scripts/systemd-units-drift-alarm.ts`).
 *
 * Confere o PATH DECLARADO na unit, não o do processo em execução: por isso um
 * drop-in mais novo que o início do serviço fica como "falta reiniciar".
 *
 * Só leitura: `systemctl --user show` e `stat`.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const HERMES_GH_WRAPPER_CHECK = "hermes-gh-wrapper";
export const HERMES_SERVICES = ["hermes-gateway.service", "hermes-dashboard.service"];
export const WRAPPER_RELATIVE_PATH = "hermes/scripts/gh-wrapper.mjs";

export type HermesGhStatus =
  | { status: "ok"; services: string[] }
  | { status: "not-wrapper"; service: string; resolved: string | null }
  | { status: "no-service" }
  | { status: "cannot-verify"; reason: string };

export interface HermesGhDeps {
  /** Saída de `systemctl --user show --timestamp=unix` das propriedades lidas aqui. */
  showService?: (service: string) => string;
  /** Primeiro `gh` executável do PATH, ou `null`. */
  resolveGh?: (pathEnv: string) => string | null;
  realpath?: (p: string) => string;
  exists?: (p: string) => boolean;
  mtimeMs?: (p: string) => number;
  /** Máquina onde as duas units do Hermes têm de existir (o `300`). */
  hermesExpected?: boolean;
}

function showService(service: string): string {
  const props = ["LoadState", "Environment", "ActiveEnterTimestamp", "FragmentPath", "DropInPaths", "NeedDaemonReload"];
  return execFileSync("systemctl", ["--user", "show", "--timestamp=unix", ...props.flatMap((p) => ["-p", p]), service], {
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

/** O processo em execução é anterior à configuração que a unit declara hoje? */
function needsRestart(shown: string, mtimeMs: (p: string) => number): boolean {
  if (/^NeedDaemonReload=yes$/m.test(shown)) return true;
  const raw = /^ActiveEnterTimestamp=(.*)$/m.exec(shown)?.[1].trim();
  if (raw === "") return false; // parado: o próximo start já pega o drop-in
  const started = /^@(\d+)/.exec(raw ?? "")?.[1];
  if (!started) throw new Error(`ActiveEnterTimestamp fora do formato @N: ${raw ?? "ausente"}`);
  const fragment = /^FragmentPath=(.*)$/m.exec(shown)?.[1].trim();
  const dropIns = (/^DropInPaths=(.*)$/m.exec(shown)?.[1] ?? "").split(/\s+/).filter(Boolean);
  return [...(fragment ? [fragment] : []), ...dropIns].some((p) => mtimeMs(p) > (Number(started) + 1) * 1000);
}

/**
 * Toda unit do Hermes que existe na máquina precisa resolver para o wrapper.
 * A primeira que não resolve decide; uma que não dá pra conferir só decide se
 * nenhuma outra falhar.
 */
export function checkHermesGhWrapper(repoRootAbs: string, deps: HermesGhDeps = {}): HermesGhStatus {
  const realpath = deps.realpath ?? realpathSync;
  const exists = deps.exists ?? existsSync;
  const mtimeMs = deps.mtimeMs ?? ((p) => statSync(p).mtimeMs);
  const wrapper = join(repoRootAbs, WRAPPER_RELATIVE_PATH);
  const ok: string[] = [];
  const missing: string[] = [];
  let unknown: string | null = null;
  for (const service of HERMES_SERVICES) {
    let shown: string;
    try {
      shown = (deps.showService ?? showService)(service);
    } catch (e) {
      unknown ??= `systemctl falhou em ${service}: ${(e as Error).message}`;
      continue;
    }
    if (/^LoadState=not-found$/m.test(shown)) {
      missing.push(service);
      continue;
    }
    const path = parseServicePath(shown);
    if (!path) {
      unknown ??= `${service} sem PATH em Environment`;
      continue;
    }
    const resolved = (deps.resolveGh ?? resolveGhInPath)(path);
    if (!resolved || !exists(wrapper)) return { status: "not-wrapper", service, resolved };
    try {
      if (realpath(resolved) !== realpath(wrapper)) {
        return { status: "not-wrapper", service, resolved };
      }
    } catch (e) {
      unknown ??= `realpath falhou em ${service}: ${(e as Error).message}`;
      continue;
    }
    try {
      if (needsRestart(shown, mtimeMs)) {
        unknown ??= `${service}: configuração mais nova que o processo, falta reiniciar`;
        continue;
      }
    } catch (e) {
      unknown ??= `não dá pra datar a configuração de ${service}: ${(e as Error).message}`;
      continue;
    }
    ok.push(service);
  }
  const expected = deps.hermesExpected ?? existsSync(join(homedir(), ".hermes"));
  if (missing.length > 0 && (expected || ok.length > 0)) {
    unknown ??= `unit esperada e ausente: ${missing.join(", ")}`;
  }
  if (unknown) return { status: "cannot-verify", reason: unknown };
  return ok.length > 0 ? { status: "ok", services: ok } : { status: "no-service" };
}

/** Comandos de instalação (os mesmos de `hermes/README.md`). */
export function installCommands(repoRootAbs: string): string[] {
  return [
    "for s in hermes-gateway hermes-dashboard; do",
    "  mkdir -p ~/.config/systemd/user/$s.service.d",
    `  cp ${join(repoRootAbs, "hermes/systemd/gh-wrapper.conf")} ~/.config/systemd/user/$s.service.d/`,
    "done",
    "systemctl --user daemon-reload",
    "systemctl --user restart hermes-gateway hermes-dashboard",
  ];
}

export function buildHermesGhWrapperAlarm(
  result: Extract<HermesGhStatus, { status: "not-wrapper" }>,
  repoRootAbs: string,
): { subject: string; body: string; fingerprint: string } {
  return {
    subject: "O gh do Hermes não passa pelo wrapper",
    fingerprint: `${result.service}:${result.resolved ?? "nenhum"}`,
    body: [
      `No PATH de ${result.service}, \`gh\` resolve para \`${result.resolved ?? "nada"}\`, não para \`${WRAPPER_RELATIVE_PATH}\` (#16513).`,
      "",
      "Instalar (no `300`):",
      "",
      "```bash",
      ...installCommands(repoRootAbs),
      "```",
      "",
      "Conferir: `npx tsx scripts/systemd-units-drift-alarm.ts --dry-run` (no checkout principal).",
    ].join("\n"),
  };
}
