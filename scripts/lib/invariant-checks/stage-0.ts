/**
 * Invariants de Stage 0 (#1007 Fase 1).
 *
 * Checks rodados antes de iniciar a edição. Falham se config crítica está
 * ausente — evita rodar 30min de pesquisa pra falhar no Stage 4.
 */

import { GOOGLE_CREDENTIALS_FILE, resolveSecretFile } from "../secret-files.ts";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { InvariantRule, InvariantViolation } from "./types.ts";
import { resolveImageGeneratorsInUse, type ImageGeneratorConfig } from "../image-backends.ts"; // #16125, #16277
import { resolveNewsletterBackend, type NewsletterBackend } from "../shared/newsletter-read-source.ts"; // #11225

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * `data/past-editions-raw.json` deve existir e ser parseável JSON. Sem isso,
 * `refresh-dedup` faz bootstrap (busca todas as ~14 edições do Beehiiv) em
 * vez de incremental — caro e pode causar race com pipeline.
 */
function checkPastEditionsRawValid(): InvariantViolation[] {
  const path = resolve(ROOT, "data/past-editions-raw.json");
  if (!existsSync(path)) {
    // Bootstrap legítimo OK — não bloqueia.
    return [];
  }
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(data)) {
      return [
        {
          rule: "past-editions-raw-shape",
          message: "data/past-editions-raw.json não é array — refresh-dedup vai falhar incremental",
          source_issue: "#162",
          severity: "error",
          file: "data/past-editions-raw.json",
        },
      ];
    }
  } catch (e) {
    return [
      {
        rule: "past-editions-raw-parseable",
        message: `data/past-editions-raw.json não parseável: ${(e as Error).message}`,
        source_issue: "#162",
        severity: "error",
        file: "data/past-editions-raw.json",
      },
    ];
  }
  return [];
}

/**
 * `BEEHIIV_API_KEY` deve estar setado — SÓ quando a leitura de edições
 * (`publishing.newsletter.read_backend`) ainda é a Beehiiv. Era incondicional
 * (#895: refresh-dedup, fetch-poll-stats e collect-monthly falhavam
 * silenciosamente sem ela); desde o #11225 a Beehiiv é só arquivo histórico
 * (não envia desde #7388, `read_backend: "kit"` desde #8142) e a key ausente
 * nunca pode bloquear a edição — os leitores de histórico que ainda a usam
 * (`beehiiv-sync.ts`, backups) são fail-soft.
 *
 * `readBackend` existe como seam de teste; produção lê o config real.
 */
function checkBeehiivKeySet(readBackend: NewsletterBackend = resolveNewsletterBackend()): InvariantViolation[] {
  if (readBackend !== "beehiiv") return [];
  if (!process.env.BEEHIIV_API_KEY || process.env.BEEHIIV_API_KEY.trim().length === 0) {
    return [
      {
        rule: "beehiiv-key-set",
        message:
          "BEEHIIV_API_KEY não definida no env. Configure em .env ou exporte no shell. " +
          "Sem ela, refresh-dedup, fetch-poll-stats e collect-monthly falham " +
          "(exigida só com publishing.newsletter.read_backend = \"beehiiv\", #11225).",
        source_issue: "#895",
        severity: "error",
      },
    ];
  }
  return [];
}

/**
 * #1370: env vars críticas que outras stages dependem. Editor decisão (2026-05-19):
 * todas hard halt — pipeline não deve correr metade do caminho pra falhar.
 */
function checkRequiredEnvVar(
  name: string,
  ruleId: string,
  sourceIssue: string,
  context: string,
): InvariantViolation[] {
  const value = process.env[name];
  if (!value || value.trim().length === 0) {
    return [
      {
        rule: ruleId,
        message:
          `${name} ausente no env. ${context} ` +
          "Configure em .env ou exporte no shell antes de rodar a pipeline.",
        source_issue: sourceIssue,
        severity: "error",
      },
    ];
  }
  return [];
}

function checkClariceKeySet(): InvariantViolation[] {
  return checkRequiredEnvVar(
    "CLARICE_API_KEY",
    "clarice-key-set",
    "#1370",
    "Stage 2 (revisão Clarice) falha sem essa key — tanto MCP quanto REST fallback dependem dela.",
  );
}

/**
 * #1370/#16277: a config de gerador de imagem é válida. Geradores aceitos são
 * de assinatura ou locais, então não há key a conferir: API paga (gemini,
 * openai, cloudflare) como gerador ou fallback é violação, assim como uso ou
 * gerador desconhecido. O login de Codex/`agy` aparece no preflight
 * (`checkApiKeyLocks`).
 */
function checkImageGeneratorKeySet(): InvariantViolation[] {
  const configPath = resolve(ROOT, "platform.config.json");
  if (!existsSync(configPath)) return [];
  let cfg: ImageGeneratorConfig;
  try {
    cfg = JSON.parse(readFileSync(configPath, "utf8")) as ImageGeneratorConfig;
  } catch {
    return [];
  }
  try {
    resolveImageGeneratorsInUse(cfg);
  } catch (e) {
    return [{
      rule: "image-generator-key-set",
      message: (e as Error).message,
      source_issue: "#16277",
      severity: "error",
    }];
  }
  return [];
}

function checkLinkedinCronCredsSet(): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  violations.push(
    ...checkRequiredEnvVar(
      "DIARIA_LINKEDIN_CRON_URL",
      "linkedin-cron-url-set",
      "#1370",
      "Stage 4 (publish-linkedin --schedule) usa o Worker Cloudflare pra enfileirar posts no horário.",
    ),
  );
  violations.push(
    ...checkRequiredEnvVar(
      "DIARIA_LINKEDIN_CRON_TOKEN",
      "linkedin-cron-token-set",
      "#1370",
      "Auth Bearer pra Worker LinkedIn — sem isso publish-linkedin --schedule aborta.",
    ),
  );
  return violations;
}

function checkPollSecretsSet(): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  // #1186: POLL_SECRET não é usado pelas ETAPAS do diário (modo merge-tag, sem
  // sig HMAC na URL de voto). #4487: POLL_SECRET voltou a ter uso ATIVO, mas
  // só em `scripts/inject-poll-token.ts` — um script operacional SEPARADO
  // (não invocado por `/diaria-edicao`/Stage 0, wiring de sync incremental
  // ainda pendente, ver CLAUDE.md) — pra gerar o token opaco `{{poll_token}}`.
  // Enquanto esse wiring não existir, Stage 0 não precisa exigir POLL_SECRET.
  // Mantemos o check aqui apenas pra ADMIN_SECRET (close-poll.ts ainda o usa).
  violations.push(
    ...checkRequiredEnvVar(
      "ADMIN_SECRET",
      "admin-secret-set",
      "#1370",
      "close-poll.ts assina /admin/correct com este secret. Sem ele, gabarito nunca é registrado.",
    ),
  );
  return violations;
}

/**
 * #1382: stdio MCPs declarados em .mcp.json têm `args[0]` (path do binário)
 * que precisa existir no filesystem. Path stale silently no MCP — Claude Code
 * tenta iniciar, falha, MCP vira indisponível, scripts caem no fallback (ou
 * em nada).
 *
 * Em 260519, .mcp.json apontava Clarice MCP pra path com username errado
 * (vjpix em vez do user real desta máquina). Resultou em fallback REST manual
 * pra todo o Stage 2 review.
 */
function checkMcpBinariesExist(): InvariantViolation[] {
  const mcpJsonPath = resolve(ROOT, ".mcp.json");
  if (!existsSync(mcpJsonPath)) return [];
  let parsed: { mcpServers?: Record<string, { type?: string; command?: string; args?: string[] }> };
  try {
    parsed = JSON.parse(readFileSync(mcpJsonPath, "utf8"));
  } catch (e) {
    return [
      {
        rule: "mcp-binaries-exist",
        message: `.mcp.json não parseável: ${(e as Error).message}`,
        source_issue: "#1382",
        severity: "error",
        file: ".mcp.json",
      },
    ];
  }
  const violations: InvariantViolation[] = [];
  const servers = parsed.mcpServers ?? {};
  for (const [name, cfg] of Object.entries(servers)) {
    if (cfg.type !== "stdio" && cfg.command !== "node") continue;
    const args = cfg.args ?? [];
    if (args.length === 0) continue;
    const binPath = args[0];
    if (binPath.startsWith("/") || /^[A-Z]:[\\/]/i.test(binPath)) {
      if (!existsSync(binPath)) {
        violations.push({
          rule: "mcp-binaries-exist",
          message:
            `MCP "${name}" em .mcp.json aponta pra ${binPath} mas o arquivo não existe. ` +
            "Path provavelmente stale (machine-specific). Considere mover MCP pra user-scope " +
            "(claude mcp add --scope user) e remover do .mcp.json.",
          source_issue: "#1382",
          severity: "error",
          file: ".mcp.json",
        });
      }
    }
  }
  return violations;
}

/**
 * `.credentials.json` (`~/.config/diaria/` ou `data/`, #16377) deve existir e ser parseável (Drive OAuth tokens).
 * Sem ela, drive-sync falha cedo no Stage 1 (push após gate humano) ou tarde
 * (Stage 2/3/4 push) — melhor pegar no preflight.
 */
function checkDriveCredsValid(): InvariantViolation[] {
  const path = resolveSecretFile(GOOGLE_CREDENTIALS_FILE);
  if (!existsSync(path)) {
    return [
      {
        rule: "drive-creds-valid",
        message:
          `${path} ausente — Drive sync vai falhar. ` +
          "Rode `npx tsx scripts/oauth-setup.ts` se nunca configurou.",
        source_issue: "#121",
        severity: "warning", // warning porque editor pode ter desligado Drive sync intencional
      },
    ];
  }
  try {
    const creds = JSON.parse(readFileSync(path, "utf8")) as {
      access_token?: string;
      refresh_token?: string;
      expiry_ms?: number;
    };
    if (!creds.refresh_token) {
      return [
        {
          rule: "drive-creds-valid",
          message:
            `${path} sem refresh_token — token expira sem renew. ` +
            "Re-rodar `npx tsx scripts/oauth-setup.ts` pra gerar novo.",
          source_issue: "#121",
          severity: "warning",
        },
      ];
    }
  } catch (e) {
    return [
      {
        rule: "drive-creds-valid",
        message: `${path} não parseável: ${(e as Error).message}`,
        source_issue: "#121",
        severity: "error",
        file: path,
      },
    ];
  }
  return [];
}

export const STAGE_0_RULES: InvariantRule[] = [
  {
    id: "past-editions-raw-parseable",
    description: "data/past-editions-raw.json existe e parseável (#162)",
    source_issue: "#162",
    stage: 0,
    run: () => checkPastEditionsRawValid(),
  },
  {
    id: "beehiiv-key-set",
    description: "BEEHIIV_API_KEY env var presente quando read_backend=beehiiv (#895, #11225)",
    source_issue: "#895",
    stage: 0,
    run: () => checkBeehiivKeySet(),
  },
  {
    id: "drive-creds-valid",
    description: ".credentials.json (~/.config/diaria ou data/) existe e tem refresh_token (#121)",
    source_issue: "#121",
    stage: 0,
    run: () => checkDriveCredsValid(),
  },
  {
    id: "clarice-key-set",
    description: "CLARICE_API_KEY env var presente (#1370)",
    source_issue: "#1370",
    stage: 0,
    run: () => checkClariceKeySet(),
  },
  {
    id: "image-generator-key-set",
    description: "gerador de imagem sem API paga em platform.config.json (#1370, #16277)",
    source_issue: "#1370",
    stage: 0,
    run: () => checkImageGeneratorKeySet(),
  },
  {
    id: "linkedin-cron-creds-set",
    description: "DIARIA_LINKEDIN_CRON_URL + TOKEN presentes (#1370)",
    source_issue: "#1370",
    stage: 0,
    run: () => checkLinkedinCronCredsSet(),
  },
  {
    id: "poll-secrets-set",
    description: "ADMIN_SECRET presente (#1370, #1186: POLL_SECRET removido — modo merge-tag)",
    source_issue: "#1370",
    stage: 0,
    run: () => checkPollSecretsSet(),
  },
  {
    id: "mcp-binaries-exist",
    description: "stdio MCPs em .mcp.json apontam pra binários que existem (#1382)",
    source_issue: "#1382",
    stage: 0,
    run: () => checkMcpBinariesExist(),
  },
];

export {
  checkPastEditionsRawValid,
  checkBeehiivKeySet,
  checkDriveCredsValid,
  checkClariceKeySet,
  checkImageGeneratorKeySet,
  checkLinkedinCronCredsSet,
  checkPollSecretsSet,
  checkMcpBinariesExist,
};
