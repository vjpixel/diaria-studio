/**
 * scripts/lib/github-settings-drift.ts (#16376)
 *
 * Lógica pura + leitura (só GET) das configurações de segurança do repo no
 * GitHub. Quem abre a issue é `scripts/github-settings-drift-alarm.ts`.
 *
 * Armadilha: sem admin no repo a API omite `security_and_analysis` e devolve
 * 404 em `vulnerability-alerts` mesmo com o recurso ligado. Por isso leitura
 * sem admin vira "não medido" (nunca "desligado").
 */
import { spawnGhSync, type GhSpawnResult } from "./shared/gh-run.ts";
import type { AlarmFinding } from "./alarm-issues.ts";
import { sleepSync } from "./mergeable-reread.ts";

export const SETTINGS_REPO = "vjpixel/diaria-studio";
export const SETTINGS_BRANCH = "master";
export const CHECK_NAME = "github-settings";

/** `null` = não medido nesta execução. `true` = no estado desejado. */
export type SettingId =
  | "secret-scanning"
  | "push-protection"
  | "dependabot-alerts"
  | "private-vulnerability-reporting"
  | "required-check-test"
  | "actions-approve-pr-off";

export type SettingsReading = Record<SettingId, boolean | null>;

export interface SettingExpectation {
  label: string;
  /** `false` = decidido mas ainda não aplicado ao vivo: não alarma divergência.
   * Ao aplicar no GitHub, virar `true` (o alarme cobra isso com uma issue). */
  enforced: boolean;
  fix: string;
}

export const EXPECTED_SETTINGS: Record<SettingId, SettingExpectation> = {
  "secret-scanning": {
    label: "Secret scanning ligado",
    enforced: true,
    fix: "Settings > Code security > Secret scanning.",
  },
  "push-protection": {
    label: "Push protection ligada",
    enforced: true,
    fix: "Settings > Code security > Secret scanning > Push protection.",
  },
  "dependabot-alerts": {
    label: "Alertas do Dependabot ligados",
    enforced: true,
    fix: "Settings > Code security > Dependabot alerts.",
  },
  "private-vulnerability-reporting": {
    label: "Relato privado de vulnerabilidade ligado",
    enforced: true,
    fix: "Settings > Code security > Private vulnerability reporting.",
  },
  "required-check-test": {
    label: `Check \`test\` obrigatório no ${SETTINGS_BRANCH}`,
    enforced: false,
    fix: "Settings > Rules > Rulesets > Protect main branch > Require status checks (`test`).",
  },
  "actions-approve-pr-off": {
    label: "Actions sem permissão de criar e aprovar PR",
    enforced: false,
    fix: "Settings > Actions > General > desmarcar Allow GitHub Actions to create and approve pull requests.",
  },
};

export type GhRead = (args: string[]) => GhSpawnResult;

export const defaultGhRead: GhRead = (args) => spawnGhSync(args, process.cwd());

/** Espera antes de cada nova tentativa de leitura que falhou de passagem. */
const RETRY_DELAYS_MS = [2_000, 8_000];
const TRANSIENT_STDERR = /HTTP (429|5\d\d)|timeout|connection (reset|refused)|error connecting to|\bEOF\b/i;

/** Repete só 429/5xx/rede; 401/403/404 são resposta, não se repetem. */
function withRetry(gh: GhRead, sleep: (ms: number) => void): GhRead {
  return (args) => {
    let r = gh(args);
    for (const delay of RETRY_DELAYS_MS) {
      if (r.status === 0 || !(r.errorCode === "ETIMEDOUT" || TRANSIENT_STDERR.test(r.stderr))) break;
      sleep(delay);
      r = gh(args);
    }
    return r;
  };
}

export interface ReadResult {
  reading: SettingsReading;
  /** Motivo de cada leitura que falhou (para o log). */
  errors: string[];
}

export function readGithubSettings(
  ghRead: GhRead = defaultGhRead,
  repo = SETTINGS_REPO,
  sleep: (ms: number) => void = sleepSync,
): ReadResult {
  const gh = withRetry(ghRead, sleep);
  const errors: string[] = [];
  const get = (path: string): unknown => {
    const r = gh(["api", path]);
    if (r.status !== 0) {
      errors.push(`${path}: ${r.stderr.trim().slice(0, 200) || `status ${r.status}`}`);
      return undefined;
    }
    try {
      return JSON.parse(r.stdout);
    } catch {
      errors.push(`${path}: resposta não é JSON`);
      return undefined;
    }
  };

  const reading: SettingsReading = {
    "secret-scanning": null,
    "push-protection": null,
    "dependabot-alerts": null,
    "private-vulnerability-reporting": null,
    "required-check-test": null,
    "actions-approve-pr-off": null,
  };

  const info = get(`repos/${repo}`) as
    | { permissions?: { admin?: boolean }; security_and_analysis?: Record<string, { status?: string }> }
    | undefined;
  const admin = info?.permissions?.admin === true;
  if (info && !admin) errors.push(`repos/${repo}: token sem admin, configurações de segurança não medidas`);

  const status = (key: string): boolean | null => {
    const s = info?.security_and_analysis?.[key]?.status;
    if (s === "enabled") return true;
    if (s === "disabled") return false;
    if (admin) errors.push(`repos/${repo}: security_and_analysis.${key} ausente`);
    return null;
  };
  reading["secret-scanning"] = status("secret_scanning");
  reading["push-protection"] = status("secret_scanning_push_protection");

  if (admin) {
    // 204 = ligado, 404 = desligado; corpo vazio nos dois.
    const path = `repos/${repo}/vulnerability-alerts`;
    const r = gh(["api", path]);
    if (r.status === 0) reading["dependabot-alerts"] = true;
    else if (/HTTP 404/.test(r.stderr)) reading["dependabot-alerts"] = false;
    else errors.push(`${path}: ${r.stderr.trim().slice(0, 200) || `status ${r.status}`}`);
  }

  const pvr = get(`repos/${repo}/private-vulnerability-reporting`) as { enabled?: unknown } | undefined;
  if (typeof pvr?.enabled === "boolean") reading["private-vulnerability-reporting"] = pvr.enabled;

  // Só regras ATIVAS que se aplicam à branch (ruleset em `evaluate` não entra).
  const rules = get(`repos/${repo}/rules/branches/${SETTINGS_BRANCH}`) as
    | { type?: string; parameters?: { required_status_checks?: { context?: string }[] } }[]
    | undefined;
  if (Array.isArray(rules)) {
    reading["required-check-test"] = rules.some(
      (r) =>
        r.type === "required_status_checks" &&
        (r.parameters?.required_status_checks ?? []).some((c) => c.context === "test"),
    );
  }

  const wf = get(`repos/${repo}/actions/permissions/workflow`) as
    | { can_approve_pull_request_reviews?: unknown }
    | undefined;
  if (typeof wf?.can_approve_pull_request_reviews === "boolean") {
    reading["actions-approve-pr-off"] = !wf.can_approve_pull_request_reviews;
  }

  return { reading, errors };
}

export interface Evaluation {
  findings: AlarmFinding[];
  /** Fingerprints cujo estado não foi medido: ausência de achado não os resolve. */
  unmeasured: string[];
  /** Itens ainda não exigidos e ainda não aplicados (só log). */
  pending: SettingId[];
}

export function evaluateGithubSettings(
  reading: SettingsReading,
  expected: Record<SettingId, SettingExpectation> = EXPECTED_SETTINGS,
): Evaluation {
  const findings: AlarmFinding[] = [];
  const unmeasured: string[] = [];
  const pending: SettingId[] = [];
  for (const id of Object.keys(expected) as SettingId[]) {
    const exp = expected[id];
    const drift = `${CHECK_NAME}:${id}`;
    const promote = `${CHECK_NAME}:exigir-${id}`;
    const value = reading[id];
    if (value === null) {
      unmeasured.push(drift, promote);
    } else if (exp.enforced && !value) {
      findings.push({
        check: CHECK_NAME,
        fingerprint: drift,
        family: "estado",
        priority: "P2",
        labels: ["bug"],
        title: `GitHub: configuração voltou atrás (${exp.label})`,
        body:
          `O alarme de configurações do repo leu pela API que este item deixou de valer: **${exp.label}**.\n\n` +
          `Onde corrigir: ${exp.fix}\n\nOrigem: #16376 (\`scripts/github-settings-drift-alarm.ts\`).`,
      });
    } else if (!exp.enforced && value) {
      findings.push({
        check: CHECK_NAME,
        fingerprint: promote,
        family: "estado",
        priority: "P3",
        labels: ["enhancement"],
        title: `GitHub: passar a exigir no alarme (${exp.label})`,
        body:
          `**${exp.label}** já vale no GitHub, mas o alarme ainda não cobra. Mudar \`enforced\` de \`${id}\` ` +
          `para \`true\` em \`scripts/lib/github-settings-drift.ts\`.\n\nOrigem: #16376.`,
      });
    } else if (!exp.enforced) {
      pending.push(id);
    }
  }
  return { findings, unmeasured, pending };
}
