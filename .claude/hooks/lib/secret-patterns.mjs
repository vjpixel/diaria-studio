// .claude/hooks/lib/secret-patterns.mjs (#8884)
//
// Fonte ÚNICA dos padrões de segredo com formato de provedor, extraída de
// `.claude/hooks/block-gh-comment-secrets.mjs` (#8827) pra ser consumida
// também pelo wrapper `hermes/scripts/gh-wrapper.mjs`, por
// `redact_public_text` em `hermes/scripts/continuo-pr-review.sh` e pelo
// pre-push (`scripts/hooks/pre-push-scan.mjs`, #16378). Antes desta extração,
// `redact_public_text` duplicava os mesmos padrões via sed (#8880); a
// divergência entre as duas cópias é exatamente o tipo de gap que a #8884 pede
// pra fechar.
//
// `findSecrets`/`redactSecrets` são puros (o `.env` é lido por
// `./env-secrets.mjs` e passado por quem chama; só o CLI lê) — importável de
// qualquer runtime Node e chamável via CLI standalone.

import { pathToFileURL } from "node:url";
import { loadEnvSecrets } from "./env-secrets.mjs";

/** Padrões de segredo com formato de provedor. Cada um exige corpo longo. */
export const SECRET_PATTERNS = [
  { name: "OpenRouter", re: /sk-or-(?:v1-)?[A-Za-z0-9_-]{20,}/ },
  { name: "Anthropic", re: /sk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI", re: /sk-(?:proj-)?[A-Za-z0-9]{32,}/ },
  { name: "Brevo", re: /xkeysib-[A-Za-z0-9-]{20,}/ },
  // #9056: sem `\b` antes do prefixo — um segredo colado a uma letra (flag
  // curta colada ao valor, `-bghp_…`, no texto cru que o hook irmão vê) não
  // tem fronteira de palavra e escapava. O corpo longo (20+) já basta pra não
  // disparar em menção do prefixo em prosa ("o prefixo ghp_ indica...").
  { name: "GitHub", re: /(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/ },
  // #9065: mesmo gap do #9056 nos 4 abaixo — sem `\b` ANTES do prefixo, pra
  // pegar o segredo colado a uma letra (`-bxoxb-…`, `keyAIza…`). O `\b` FINAL
  // de Google/AWS fica: é a âncora de comprimento exato (39/20 chars) desses
  // formatos. Falso positivo em prosa segue barrado pelo corpo longo/exato.
  { name: "Doppler", re: /dp\.(?:st|pt|sa|ct|scim)\.[A-Za-z0-9_.-]{20,}/ },
  { name: "Slack", re: /xox[abprs]-[A-Za-z0-9-]{20,}/ },
  { name: "Google API", re: /AIza[A-Za-z0-9_-]{35}\b/ },
  { name: "AWS", re: /AKIA[A-Z0-9]{16}\b/ },
  // Chave nova do Gemini (AI Studio), sem o prefixo AIza.
  { name: "Gemini", re: /(?<![A-Za-z0-9+/])AQ\.[A-Za-z0-9_-]{30,}/ },
  // #16378: provedores do projeto com prefixo conhecido. Meta, Google, Kit e
  // Resend levam lookbehind porque o prefixo curto aparece dentro de blob
  // base64 e de identificador; token sem formato é coberto pelos valores do
  // `.env` (`./env-secrets.mjs`).
  // `sk_org_`: chave de organização (https://docs.stripe.com/keys).
  { name: "Stripe", re: /(?:sk|rk)_(?:org_)?(?:live|test)_[A-Za-z0-9]{16,}/ },
  { name: "Stripe webhook", re: /whsec_[A-Za-z0-9]{24,}/ },
  { name: "Meta", re: /(?<![A-Za-z0-9+/])EAA[A-Za-z0-9]{40,}/ },
  { name: "Instagram", re: /(?<![A-Za-z0-9+/])(?:IGQ|IGAA)[A-Za-z0-9_-]{40,}/ },
  { name: "Threads", re: /(?<![A-Za-z0-9+/])TH[A-Z]{2}[A-Za-z0-9_-]{100,}/ },
  { name: "OpenAI (projeto)", re: /sk-(?:proj|svcacct)-[A-Za-z0-9_-]{40,}/ },
  { name: "Perplexity", re: /pplx-[A-Za-z0-9]{40,}/ },
  { name: "Telegram bot", re: /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{30,}/ },
  { name: "Google OAuth access", re: /ya29\.[A-Za-z0-9_-]{30,}/ },
  { name: "Google OAuth refresh", re: /(?<![A-Za-z0-9:/])1\/\/0[A-Za-z0-9_-]{30,}/ },
  { name: "Google OAuth client", re: /GOCSPX-[A-Za-z0-9_-]{20,}/ },
  { name: "Cloudflare", re: /(?:cfut|cfat|cfk)_[A-Za-z0-9]{32,}/ },
  { name: "Kit", re: /(?<![A-Za-z0-9_])kit_[a-f0-9]{32}/ },
  { name: "Resend", re: /(?<![A-Za-z0-9_])re_[A-Za-z0-9]{8}_[A-Za-z0-9]{20,}/ },
  // Exige corpo base64 depois do cabeçalho: citar o cabeçalho em prosa passa.
  // `+` e `\n` literal cobrem linha de diff e chave dentro de JSON.
  {
    name: "Chave privada PEM",
    re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----(?:\\[rn]|[\s+])+[A-Za-z0-9+/=]{40,}(?:(?:\\[rn]|[\s+])+[A-Za-z0-9+/=]+)*/,
  },
];

/**
 * Nomes dos provedores cujos segredos aparecem em `text` (vazio = limpo).
 * `envSecrets` (#16378): pares `{ name, value }` de `loadEnvSecrets()`; o
 * achado sai como `.env:NOME`, nunca com o valor.
 */
export function findSecrets(text, envSecrets = []) {
  if (typeof text !== "string" || text === "") return [];
  const found = SECRET_PATTERNS.filter((p) => p.re.test(text)).map((p) => p.name);
  for (const { name, value } of envSecrets) if (text.includes(value)) found.push(`.env:${name}`);
  return found;
}

/** Troca todo segredo reconhecido por `[REDACTED_{PROVEDOR}]`. */
export function redactSecrets(text, envSecrets = []) {
  let out = text;
  for (const { name, value } of envSecrets) out = out.split(value).join(`[REDACTED_${name}]`);
  for (const p of SECRET_PATTERNS) {
    const tag = `[REDACTED_${p.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}]`;
    out = out.replace(new RegExp(p.re.source, "g"), tag);
  }
  return out;
}

// --- CLI standalone: usado por `redact_public_text` (bash, sem acesso a
// import JS) via `node secret-patterns.mjs check|redact` lendo stdin. ---

const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
const isMain =
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`;

if (isMain) {
  const mode = process.argv[2];
  let raw = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => (raw += c));
  process.stdin.on("end", () => {
    const unreadable = [];
    const envSecrets = loadEnvSecrets(undefined, { onUnreadable: (f) => unreadable.push(f) });
    // #16513: `.env` presente e ilegível = valores não comparados. Sai com erro
    // e sem texto no stdout, para quem chama não publicar.
    if (unreadable.length > 0) {
      process.stderr.write(`secret-patterns (#16513): não li ${unreadable.join(", ")}; texto não checado.\n`);
      process.exit(3);
    }
    if (mode === "redact") {
      process.stdout.write(redactSecrets(raw, envSecrets));
      process.exit(0);
    }
    if (mode === "check") {
      const found = findSecrets(raw, envSecrets);
      if (found.length > 0) {
        process.stderr.write(found.join(","));
        process.exit(1);
      }
      process.exit(0);
    }
    process.stderr.write("uso: secret-patterns.mjs check|redact  (lê stdin)\n");
    process.exit(2);
  });
}
