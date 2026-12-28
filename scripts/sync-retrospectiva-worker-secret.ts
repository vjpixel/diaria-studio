#!/usr/bin/env tsx
/**
 * sync-retrospectiva-worker-secret.ts (#8046)
 *
 * Sincroniza os secrets do Worker `workers/retrospectiva` (`--secret`, padrão
 * `KIT_API_KEY`) com a origem local. O caso original é o do `KIT_API_KEY`: fecha o gap da retro do #8046: o gate de
 * cadastro (`retrospectiva.diar.ia.br/{slug}?email=...`) passou a recusar
 * assinantes `active` de verdade porque o secret DEPLOYADO no Worker (setado
 * manualmente via `wrangler secret put`, ver `workers/retrospectiva/README.md`
 * §Cutover) tinha ficado defasado em relação à key ativa localmente — não
 * existia nenhum script que reconciliasse os dois lados.
 *
 * Miolo puro (requisições HTTP injetáveis) em
 * `scripts/lib/retrospectiva-worker-secret-sync.ts` — este arquivo só faz
 * CLI + I/O (env, stdout, `fetch` real).
 *
 * Uso:
 *   npx tsx scripts/sync-retrospectiva-worker-secret.ts               # dry-run (default) — mostra o plano, NÃO grava
 *   npx tsx scripts/sync-retrospectiva-worker-secret.ts --push         # grava de verdade via API Cloudflare
 *   npx tsx scripts/sync-retrospectiva-worker-secret.ts --verify       # só confere se o NOME do secret está registrado (não confirma o valor — ver docstring da lib)
 *   ... --secret {KIT_API_KEY|BREVO_API_KEY|BREVO_SENDER_EMAIL}        # vale para os três modos (#16508)
 *
 * Origem de cada secret:
 *   KIT_API_KEY        ← `.env` KIT_API_KEY
 *   BREVO_API_KEY      ← `.env` BREVO_DIARIA_API_KEY (conta da diária; a da Clarice nunca, #16863)
 *   BREVO_SENDER_EMAIL ← `platform.config.json` → `onboarding.sender_email`
 *
 * Credenciais da API (de `.env`, via `loadProjectEnv`):
 *   CLOUDFLARE_ACCOUNT_ID    — conta Cloudflare
 *   CLOUDFLARE_WORKERS_TOKEN — token com permissão Workers Scripts:Edit (mesmo
 *                              nome que `.github/workflows/deploy-worker.yml`
 *                              mapeia pra `CLOUDFLARE_API_TOKEN` no deploy via CI)
 *
 * Nunca imprime o valor de um secret. Só o `KIT_API_KEY` tem preview mascarado
 * (8 primeiros chars + "..."); dos secrets da Brevo sai apenas presente/ausente.
 *
 * Rodar sempre que `KIT_API_KEY` rotacionar, ou `BREVO_DIARIA_API_KEY` (aí com
 * `--secret BREVO_API_KEY --push`): o Worker guarda uma cópia (mesmo cuidado que motivou o
 * #8046: a key local mudou e ninguém lembrou de repetir o `wrangler secret
 * put` manual no Worker). Não é gatilho automático de deploy — é um passo
 * manual reduzido a 1 comando, chamado explicitamente pelo editor (ou por
 * quem estiver mexendo em `KIT_API_KEY`).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { getStringArg, isMainModule, parseArgs, resolveCliAction, type CliSpec } from "./lib/cli-args.ts";
import {
  RETROSPECTIVA_WORKER_SCRIPT_NAME,
  RETROSPECTIVA_WORKER_SECRET_NAME,
  syncRetrospectivaWorkerSecret,
  verifyRetrospectivaWorkerSecret,
  type SyncResult,
  type VerifyResult,
} from "./lib/retrospectiva-worker-secret-sync.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TAG = "[sync-retrospectiva-worker-secret]";

export const RETROSPECTIVA_SECRET_NAMES = [
  RETROSPECTIVA_WORKER_SECRET_NAME,
  "BREVO_API_KEY",
  "BREVO_SENDER_EMAIL",
] as const;
export type RetrospectivaSecretName = (typeof RETROSPECTIVA_SECRET_NAMES)[number];

/** Espaço, quebra de linha ou aspas (retas ou curvas) dentro do valor: colagem estragada. */
const BAD_VALUE_CHARS = /[\s"'\u2018\u2019\u201C\u201D]/;
const BAD_VALUE_REASON = "tem espaço, quebra de linha ou aspas dentro do valor";

const SECRET_ORIGINS: Record<RetrospectivaSecretName, string> = {
  KIT_API_KEY: "KIT_API_KEY",
  BREVO_API_KEY: "BREVO_DIARIA_API_KEY",
  BREVO_SENDER_EMAIL: "platform.config.json → onboarding.sender_email",
};

const CLI_SPEC: CliSpec = {
  script: "scripts/sync-retrospectiva-worker-secret.ts",
  booleans: ["push", "verify"],
  values: ["secret"],
  errorExit: 2,
  usage:
    "uso: npx tsx scripts/sync-retrospectiva-worker-secret.ts " +
    `[--secret ${RETROSPECTIVA_SECRET_NAMES.join("|")}] [--push | --verify]\n` +
    "Sem --push nem --verify é ensaio: nada é gravado.",
};

export interface SyncSecretDeps {
  /** Sem `env`, carrega o `.env` do projeto e usa `process.env`. */
  env?: Record<string, string | undefined>;
  fetchFn?: typeof fetch;
  readPlatformConfig?: () => { onboarding?: { sender_email?: unknown } };
}

/** Preview mascarado do secret pra log — nunca o valor completo. */
export function maskSecretPreview(value: string): string {
  if (!value) return "(vazio)";
  return value.length <= 8 ? "***" : `${value.slice(0, 8)}...`;
}

function readSenderEmail(deps: SyncSecretDeps): string {
  const read =
    deps.readPlatformConfig ?? (() => JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")));
  const email: unknown = read().onboarding?.sender_email;
  return typeof email === "string" ? email.trim() : "";
}

/** Tira de um texto de erro (API, exceção do fetch) os valores sensíveis. */
function redact(text: string, sensitive: string[]): string {
  return sensitive.reduce((out, v) => (v ? out.split(v).join("[oculto]") : out), text);
}

export async function main(argv: string[], deps: SyncSecretDeps = {}): Promise<number> {
  // Parser estrito antes de qualquer I/O: `--push=1` ou um typo não pode cair no ensaio em silêncio.
  const usageError = (message: string): number => {
    console.error(`${TAG} ${message}`);
    console.error(CLI_SPEC.usage);
    return 2;
  };

  const cli = resolveCliAction(argv, CLI_SPEC);
  if (cli.kind === "help") {
    console.log(CLI_SPEC.usage);
    return 0;
  }
  // Mensagem fixa: o token recusado pode ser o próprio secret colado fora de lugar.
  if (cli.kind === "error") {
    return usageError("argumentos inválidos (flag desconhecida, argumento solto ou valor faltando). Nada foi gravado.");
  }

  let requested: string | undefined;
  try {
    requested = getStringArg(argv, "secret", { example: "BREVO_API_KEY" });
  } catch (err) {
    return usageError(err instanceof Error ? err.message : String(err));
  }
  const secretName = RETROSPECTIVA_SECRET_NAMES.find((n) => n === (requested ?? RETROSPECTIVA_WORKER_SECRET_NAME));
  // O nome recusado não é ecoado: pode ser um valor colado no lugar do nome.
  if (!secretName) return usageError("--secret com nome fora da lista.");

  const { flags } = parseArgs(argv);
  const push = flags.has("push");
  const verifyOnly = flags.has("verify");
  if (push && verifyOnly) return usageError("--push e --verify juntos: passe só um. Nada foi gravado.");

  if (!deps.env) loadProjectEnv();
  const env = deps.env ?? process.env;
  const fetchFn = deps.fetchFn ?? fetch;

  const origin = SECRET_ORIGINS[secretName];
  const rawValue = secretName === "BREVO_SENDER_EMAIL" ? readSenderEmail(deps) : (env[origin] ?? "");
  const secretValue = rawValue.trim();
  const accountId = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  const token = env.CLOUDFLARE_WORKERS_TOKEN ?? "";
  const scrub = (text: string) => redact(text, [secretValue, token]);

  const local =
    secretName === "KIT_API_KEY"
      ? `KIT_API_KEY local=${maskSecretPreview(secretValue)}`
      : `origem=${origin} (${secretValue ? "presente" : "ausente"})`;
  console.log(`${TAG} Worker=${RETROSPECTIVA_WORKER_SCRIPT_NAME} secret=${secretName} ${local}`);

  if (verifyOnly) {
    const result: VerifyResult = await verifyRetrospectivaWorkerSecret({ accountId, token, secretName }, fetchFn);
    console.log(`${TAG} verify: ${result.status} — ${scrub(result.message)}`);
    if (result.apiError) console.error(scrub(result.apiError));
    return result.status === "present" ? 0 : 1;
  }

  if (!push) {
    const flagHint = secretName === "KIT_API_KEY" ? "" : ` --secret ${secretName}`;
    console.log(
      `${TAG} dry-run (default) — nada foi gravado. ` +
        `Rode com${flagHint} --push para gravar de verdade no Worker via API Cloudflare, ou${flagHint} --verify ` +
        "para só checar se o secret está registrado (sem gravar).",
    );
    if (!secretValue) {
      console.warn(`${TAG} AVISO: ${origin} ausente/vazio — --push falharia agora.`);
    } else if (BAD_VALUE_CHARS.test(secretValue)) {
      console.warn(`${TAG} AVISO: ${origin} ${BAD_VALUE_REASON} — --push falharia agora.`);
    }
    if (!accountId || !token) {
      console.warn(`${TAG} AVISO: CLOUDFLARE_ACCOUNT_ID e/ou CLOUDFLARE_WORKERS_TOKEN ausentes — --push falharia agora.`);
    }
    return 0;
  }

  if (!secretValue) {
    console.error(`${TAG} missing_secret_value — ${origin} ausente/vazio: nada foi gravado.`);
    return 1;
  }
  if (BAD_VALUE_CHARS.test(secretValue)) {
    console.error(`${TAG} invalid_secret_value — ${origin} ${BAD_VALUE_REASON}: nada foi gravado.`);
    return 1;
  }

  const result: SyncResult = await syncRetrospectivaWorkerSecret(
    { secretValue, accountId, token, secretName },
    fetchFn,
  );
  console.log(`${TAG} ${result.status} — ${scrub(result.message)}`);
  if (result.apiError) console.error(scrub(result.apiError));
  return result.status === "synced" ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
