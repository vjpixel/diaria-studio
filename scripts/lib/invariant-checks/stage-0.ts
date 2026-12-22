/**
 * Invariants de Stage 0 (#1007 Fase 1).
 *
 * Checks rodados antes de iniciar a edição. Falham se config crítica está
 * ausente — evita rodar 30min de pesquisa pra falhar no Stage 4.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { InvariantRule, InvariantViolation } from "./types.ts";
import { resolveImageFallback, resolveImageGeneratorsInUse, usesGeminiModel, type ImageGeneratorConfig } from "../image-backends.ts"; // #9094, #16125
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
 * #1370: image_generator config decide qual key checar (#16125: global e por uso, `image_generator_by_use`).
 * - gemini → GEMINI_API_KEY
 * - cloudflare → CLOUDFLARE_WORKERS_TOKEN
 * - comfyui → nenhuma (local)
 * - openai → OPENAI_API_KEY
 * - codex → key do `codex.fallback` (o Codex em si usa login ChatGPT; OPENAI_API_KEY é removida do subprocesso, #9088)
 * - #15090: com `gemini.fallback` cloudflare/openai, a key do fallback também
 *   é conferida; `gemini.fallback=codex` não tem key (o login aparece no
 *   preflight, `checkApiKeyLocks`).
 */
function checkImageGeneratorKeySet(): InvariantViolation[] {
  const configPath = resolve(ROOT, "platform.config.json");
  if (!existsSync(configPath)) return [];
  // #16125: um item por gerador em uso (global e `image_generator_by_use`) e
  // por fallback; `generator` é o rótulo de quem pediu a key.
  const wanted: Array<{ generator: string; key: string; source: string; issue: string }> = [];
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8")) as ImageGeneratorConfig;
    // Config inválida (uso ou gerador desconhecido) é violação, não skip.
    let gens: string[];
    try {
      gens = resolveImageGeneratorsInUse(cfg);
    } catch (e) {
      return [{
        rule: "image-generator-key-set",
        message: (e as Error).message,
        source_issue: "#16125",
        severity: "error",
      }];
    }
    for (const gen of gens) {
      let primary = gen;
      // #9088: codex não usa key, mas o fallback configurado usa — checar a key dele (falha só apareceria com o Codex já caído).
      if (gen === "codex") primary = ((cfg as { codex?: { fallback?: string } }).codex?.fallback ?? "").toLowerCase();
      wanted.push({ generator: gen, key: primary, source: `image_generator="${gen}"`, issue: "#1370" });
      // #15090: fallback de outro gerador com key própria também é conferido
      // (gemini.fallback; #16125: antigravity cai no Gemini por padrão).
      if (gen === "gemini" || gen === "antigravity") {
        const fb = resolveImageFallback({ ...cfg, image_generator: gen });
        if (fb && fb !== "codex" && fb !== "comfyui" && (fb !== "gemini" || gen === "antigravity")) {
          wanted.push({ generator: gen, key: fb as string, source: `${gen}.fallback="${fb}"`, issue: gen === "antigravity" ? "#16125" : "#15090" });
        }
      }
    }
  } catch {
    return [];
  }
  const keyMap: Record<string, { env: string; context: string }> = {
    gemini: {
      env: "GEMINI_API_KEY",
      context: "Stage 1 (eia-compose) e Stage 3 (image-generate) usam Gemini API.",
    },
    cloudflare: {
      env: "CLOUDFLARE_WORKERS_TOKEN",
      context: "Stage 1/3 usam Cloudflare Workers AI (Flux Schnell) — token precisa ter Workers AI permission.",
    },
    openai: {
      env: "OPENAI_API_KEY",
      context: "Stage 1/3 usam OpenAI DALL-E / gpt-image-2.",
    },
  };
  const violations: InvariantViolation[] = [];
  const seen = new Set<string>();
  for (const w of wanted) {
    const def = keyMap[w.key]; // comfyui, codex sem fallback e "" (login/local) não têm key
    if (!def || seen.has(def.env)) continue;
    seen.add(def.env);
    violations.push(...checkRequiredEnvVar(
      def.env,
      "image-generator-key-set",
      w.issue,
      `${w.source} em platform.config.json. ${def.context}`,
    ));
  }
  return violations;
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
 * #1396: valida que `gemini.model` em platform.config.json resolve em
 * /v1beta/models da Gemini API. Pega config drift silently (caso real:
 * Bundle 6 PR #1391 mudou pra `gemini-2.5-flash-image-preview` que não
 * existe — só `gemini-2.5-flash-image` sem `-preview` suffix existe).
 *
 * Skip silencioso quando o Gemini não pode gerar imagem — nem como
 * `image_generator` nem como `codex.fallback` (#9094; cloudflare/openai
 * têm catálogos próprios) ou GEMINI_API_KEY ausente (outro rule cobre).
 * Network failure também skip — não bloqueia pipeline em outage Gemini.
 *
 * Implementação: invariant chama spawnSync no script TS (similar a
 * stage-2 lints). Network fetch fica isolado no subprocess.
 */
function checkGeminiModelValid(): InvariantViolation[] {
  const configPath = resolve(ROOT, "platform.config.json");
  if (!existsSync(configPath)) return [];
  let cfg: ImageGeneratorConfig;
  try {
    cfg = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    return [];
  }
  try {
    if (!usesGeminiModel(cfg)) return []; // #9094: inclui codex.fallback=gemini; #16125: e geradores por uso
  } catch {
    return []; // config de gerador inválida: quem reporta é `image-generator-key-set` (#16125)
  }
  if (!process.env.GEMINI_API_KEY) return []; // outro rule cobre key ausente
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve(ROOT, "scripts", "validate-gemini-config.ts")],
    { encoding: "utf8", env: process.env },
  );
  if (result.status === 0) return [];
  if (result.status === 3) {
    // network failure — skip silencioso (não queremos quebrar pipeline em
    // outage transient da Gemini API)
    return [];
  }
  // status 1 = model not found
  let parsed: { configured_model?: string; available_models?: string[]; suggestion?: string } = {};
  try {
    parsed = JSON.parse(result.stdout || "{}");
  } catch {
    /* ignore */
  }
  const suggestionMsg = parsed.suggestion
    ? ` Sugestão: \`gemini.model = "${parsed.suggestion}"\`.`
    : "";
  const availableMsg =
    parsed.available_models && parsed.available_models.length > 0
      ? ` Models image-capable disponíveis: ${parsed.available_models.slice(0, 5).join(", ")}.`
      : "";
  return [
    {
      rule: "gemini-model-valid",
      message:
        `gemini.model="${parsed.configured_model ?? "?"}" não está no catálogo /v1beta/models da Gemini API.` +
        suggestionMsg +
        availableMsg,
      source_issue: "#1396",
      severity: "error",
    },
  ];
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
 * `data/.credentials.json` deve existir e ser parseável (Drive OAuth tokens).
 * Sem ela, drive-sync falha cedo no Stage 1 (push após gate humano) ou tarde
 * (Stage 2/3/4 push) — melhor pegar no preflight.
 */
function checkDriveCredsValid(): InvariantViolation[] {
  const path = resolve(ROOT, "data/.credentials.json");
  if (!existsSync(path)) {
    return [
      {
        rule: "drive-creds-valid",
        message:
          "data/.credentials.json ausente — Drive sync vai falhar. " +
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
            "data/.credentials.json sem refresh_token — token expira sem renew. " +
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
        message: `data/.credentials.json não parseável: ${(e as Error).message}`,
        source_issue: "#121",
        severity: "error",
        file: "data/.credentials.json",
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
    description: "data/.credentials.json existe e tem refresh_token (#121)",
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
    description: "API key do image_generator configurado em platform.config.json presente (#1370)",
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
  {
    id: "gemini-model-valid",
    description: "platform.config.json > gemini.model resolve em /v1beta/models (#1396)",
    source_issue: "#1396",
    stage: 0,
    run: () => checkGeminiModelValid(),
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
  checkGeminiModelValid,
};
