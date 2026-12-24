/**
 * stage-child-env.ts (#16362): ambiente do `claude --print` desassistido que lê
 * texto de terceiro. Variável com nome de credencial só passa se estiver na
 * lista abaixo (chave futura fica de fora por padrão). Os scripts do repo leem
 * as suas chaves do `.env` no próprio processo, pelo preload
 * `stage-child-dotenv.mjs`.
 */

/** Nome de credencial: um segmento inteiro entre `_` (não pega `..._TOKENS`). */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PAT|CREDENTIAL|CREDENTIALS|WEBHOOK|AUTH|COOKIE|JSON)(_|$)/i;

/** Login da assinatura claude.ai (#5608) e o socket do agente SSH (git). */
const BASE_ALLOWED = [/^CLAUDE_CODE_OAUTH_/i, /^SSH_AUTH_SOCK$/i];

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

/** `restrictedChildEnv` + preload que devolve o `.env` aos processos de `scripts/`. */
export function stageChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = restrictedChildEnv(env, STAGE_ALLOWED_SECRETS);
  const preload = `--import=${new URL("./stage-child-dotenv.mjs", import.meta.url).href}`;
  child.NODE_OPTIONS = [child.NODE_OPTIONS, preload].filter(Boolean).join(" ");
  return child;
}
