/** Mascara qualquer coisa com cara de token antes de ir pra `detail`/log. */
export function redactSecrets(s: string): string {
  return s
    // #16294: chave Google (39 chars, abaixo do corte genérico), token OAuth
    // `ya29.`, cabeçalho Bearer e segredo em query string de URL.
    .replace(/AIza[\w-]{10,}/g, "<chave-google>")
    .replace(/ya29\.[\w-]+/g, "ya29.***")
    .replace(/(Bearer )[^&\s"']+/g, "$1***")
    .replace(/([?&](?:key|code|access_token|refresh_token|client_secret)=)[^&\s"']+/g, "$1***")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "<jwt-redigido>")
    .replace(/\b(sk|rt|sess)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/[A-Za-z0-9_-]{40,}/g, "<token-redigido>");
}

/**
 * #13909: padrões de segredo redigidos antes do detalhe ir pra `data/`
 * (run-log sincronizado entre máquinas). Formatos de provedor espelham
 * `.claude/hooks/lib/secret-patterns.mjs`; os genéricos cobrem
 * `Authorization: Bearer`, `KEY=valor`/`token: valor` e token opaco longo.
 */
const DENIAL_SECRET_PATTERNS: Array<[RegExp, string]> = [
  // #13965: contexto explícito permite cobrir frases hifenizadas sem KEY=,
  // sem tratar todo slug/caminho minúsculo como senha. Aceita também aspas
  // escapadas pelo JSON.stringify usado no detalhe da negação.
  [
    /((?:^|\s)--(?:password|passwd|passphrase|senha)(?:\s+)(?:\\?["'])?)[^\s"'\\]{6,}/gi,
    "$1[REDACTED]",
  ],
  [/(Authorization:\s*Bearer\s+)\S+/gi, "$1[REDACTED]"],
  [/sk-(?:or-|ant-|proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED]"],
  [/xkeysib-[A-Za-z0-9-]{20,}/g, "[REDACTED]"],
  [/(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}/g, "[REDACTED]"],
  [/dp\.(?:st|pt|sa|ct|scim)\.[A-Za-z0-9_.-]{20,}/g, "[REDACTED]"],
  [/xox[abprs]-[A-Za-z0-9-]{20,}/g, "[REDACTED]"],
  [/AIza[A-Za-z0-9_-]{35}/g, "[REDACTED]"],
  [/AKIA[A-Z0-9]{16}/g, "[REDACTED]"],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "[REDACTED]"],
  [
    /(\b[A-Za-z0-9_]*(?:api[_-]?key|apikey|token|secret|password|passwd|senha)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)[^\s"'&]{6,}/gi,
    "$1[REDACTED]",
  ],
];

/** #13909: token opaco longo sem prefixo de provedor (genérico, roda por último). */
const DENIAL_OPAQUE_TOKEN = /\b[A-Za-z0-9_-]{40,}\b/g;

/**
 * #13916: nome em kebab/snake minúsculo (`edition-stage-runner-denial-truncate-13909`,
 * `fix-13916-redacao-preserva-caminhos`), 3+ segmentos curtos de `[a-z0-9]`.
 * Token aleatório em base64/base64url quase nunca sai assim (teria de vir todo
 * em minúsculas e com 2+ separadores), e hex sem separador (SHA, token clássico
 * do GitHub) segue redigido.
 */
const DENIAL_WORDLIKE_NAME = /^[a-z0-9]{1,24}(?:[-_][a-z0-9]{1,24}){2,}$/;

/**
 * #13909 (pure): redige padrões de segredo de um texto de diagnóstico.
 * #13916: o genérico de token opaco poupa nomes em kebab/snake minúsculo, e
 * `opaqueTokens: false` (campos de caminho) desliga só esse genérico. Os
 * formatos de provedor e `KEY=valor` rodam sempre.
 */
export function redactDenialSecrets(text: string, opts: { opaqueTokens?: boolean } = {}): string {
  let out = text;
  for (const [re, replacement] of DENIAL_SECRET_PATTERNS) out = out.replace(re, replacement);
  if (opts.opaqueTokens === false) return out;
  return out.replace(DENIAL_OPAQUE_TOKEN, (match) => (DENIAL_WORDLIKE_NAME.test(match) ? match : "[REDACTED]"));
}
