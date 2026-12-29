/**
 * stage-child-env.ts (#16362): ambiente do `claude --print` desassistido que lê
 * texto de terceiro. Variável com nome de credencial só passa se estiver na
 * lista abaixo (chave futura fica de fora por padrão). Os scripts do repo leem
 * as suas chaves do `.env` no próprio processo, pelo preload
 * `stage-child-dotenv.mjs`.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Nome de credencial: um segmento inteiro entre `_` (não pega `..._TOKENS`). */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS|WEBHOOK|AUTH|COOKIE|JSON)(_|$)/i;

/** Login da assinatura claude.ai (#5608) e o socket do agente SSH (git). */
const BASE_ALLOWED = [
  /^CLAUDE_CODE_OAUTH_/i,
  /^SSH_AUTH_SOCK$/i,
  // Nome de opção do git, não credencial: tirar só ele e deixar `GIT_CONFIG_COUNT`
  // faz todo `git` sair 128 (mesma exceção de `isCredentialEnvName`, #17776).
  /^GIT_CONFIG_KEY_\d+$/,
];

/** O que os stages da edição usam fora de script: o header do MCP clarice (`.mcp.json`). */
export const STAGE_ALLOWED_SECRETS = ["CLARICE_API_KEY"] as const;

export function restrictedChildEnv(env: NodeJS.ProcessEnv, allowed: readonly string[] = []): NodeJS.ProcessEnv {
  const names = new Set(allowed.map((n) => n.toUpperCase()));
  return Object.fromEntries(
    Object.entries(env).filter(
      ([k]) => !SECRET_NAME.test(k) || names.has(k.toUpperCase()) || BASE_ALLOWED.some((re) => re.test(k)),
    ),
  );
}

/** `gh` não é script do repo e não lê `.env`: login por variável só chega se ela passar. */
export const GH_ENV_SECRETS = ["GH_TOKEN", "GITHUB_TOKEN"] as const;

/** #17776: com `1`, o preload também atende `scripts/` dos worktrees em `.claude/worktrees/`. */
export const DOTENV_WORKTREES_ENV = "DIARIA_DOTENV_WORKTREES";

/** `restrictedChildEnv` + preload que devolve o `.env` aos processos de `scripts/`. */
export function stageChildEnv(
  env: NodeJS.ProcessEnv,
  allowed: readonly string[] = STAGE_ALLOWED_SECRETS,
): NodeJS.ProcessEnv {
  const child = restrictedChildEnv(env, allowed);
  const preload = `--import=${new URL("./stage-child-dotenv.mjs", import.meta.url).href}`;
  child.NODE_OPTIONS = [child.NODE_OPTIONS, preload].filter(Boolean).join(" ");
  return child;
}

/** #17769: onde o preload anota a falha de `.env`. O nome não pode casar com `SECRET_NAME`. */
export const DOTENV_FAILURE_FILE_ENV = "DIARIA_DOTENV_FAILURE_FILE";

export interface DotenvFailure {
  code: string;
  /** Relativo a `scripts/`. */
  script: string;
}

const DOTENV_DIR_PREFIX = "diaria-dotenv-";

/** Arquivo em pasta nova no temporário do sistema, fora de `data/`. `null` se não deu para criar. */
export function startDotenvCapture(): string | null {
  try {
    return join(mkdtempSync(join(tmpdir(), DOTENV_DIR_PREFIX)), "falhas.jsonl");
  } catch {
    return null;
  }
}

/** Lê o registro e apaga a pasta, se foi `startDotenvCapture` quem a criou. Nunca lança. */
export function finishDotenvCapture(file: string | null): DotenvFailure[] {
  if (!file) return [];
  const failures: DotenvFailure[] = [];
  try {
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const { code, script } = JSON.parse(line) as DotenvFailure;
          failures.push({ code: String(code), script: String(script) });
        } catch {
          failures.push({ code: "LINHA_ILEGIVEL", script: "?" });
        }
      }
    }
  } catch {
    failures.push({ code: "REGISTRO_ILEGIVEL", script: "?" });
  }
  try {
    const dir = dirname(file);
    if (basename(dir).startsWith(DOTENV_DIR_PREFIX)) rmSync(dir, { recursive: true, force: true });
  } catch {
    // sobra no temporário do sistema; a próxima rodada usa outra pasta
  }
  return failures;
}

export function formatDotenvWarning(stage: number, failures: readonly DotenvFailure[]): string {
  const uniq = (values: string[]) => [...new Set(values)].sort();
  const scripts = uniq(failures.map((f) => f.script));
  const shown = scripts.slice(0, 8).join(", ") + (scripts.length > 8 ? ` e mais ${scripts.length - 8}` : "");
  return (
    `stage ${stage}: .env não carregado em ${failures.length} execução(ões) de script ` +
    `(${uniq(failures.map((f) => f.code)).join(", ")}): ${shown}. O stage pode ter caído em fallback por falta de chave.`
  );
}
