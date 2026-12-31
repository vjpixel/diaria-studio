/**
 * Recusa do Codex CLI pelo MODO de login (`forced_login_method`), comum aos
 * classificadores de falha (#18084). Sem imports: o monitor GEO e o preflight
 * carregam isto no topo.
 *
 * `required`: com `forced_login_method="chatgpt"` e API key no `auth.json`, o
 * CLI diz `ChatGPT login is required, but an API key is currently being used.
 * Logging out.` e APAGA o `auth.json`.
 */
export const CODEX_LOGIN_MODE_REFUSAL_RE = /(?:api key|chatgpt) login is (?:disabled|required)/i;
