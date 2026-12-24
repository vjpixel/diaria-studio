/**
 * sender-auth.ts (#16420, #16426)
 *
 * Leitura do veredito de autenticação que o Gmail grava no header
 * `Authentication-Results` de mensagem recebida, e o critério de "este
 * remetente é o editor" do inbox. Puro, sem I/O.
 */
import { canonicalizeGmail, parseFromAddress } from "./canonicalize-gmail.ts";

export interface MailHeader {
  name: string;
  value: string;
}

const GMAIL_AUTHSERV_ID = "mx.google.com";

/** O header que o Gmail acrescentou: o 1º com authserv-id dele (os do
 * remetente ficam abaixo). `null` = mensagem sem veredito (ex: cópia em Enviados). */
export function gmailAuthResults(headers: readonly MailHeader[]): string | null {
  for (const h of headers) {
    if (h.name.toLowerCase() !== "authentication-results") continue;
    if (h.value.trim().split(/[\s;]/)[0].toLowerCase() === GMAIL_AUTHSERV_ID) return h.value;
  }
  return null;
}

/** Alinhamento relaxado: mesmo domínio, ou um é subdomínio do outro. */
function alignedDomain(a: string, b: string): boolean {
  if (!a.includes(".") || !b.includes(".")) return false;
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** Cláusulas do header, sem trechos entre aspas (vêm do envelope) nem comentários. */
function clauses(value: string): string[] {
  return value
    .replace(/"(?:\\.|[^"\\])*"/g, " ")
    .replace(/\([^()]*\)/g, " ")
    .split(";")
    .map((c) => c.trim().toLowerCase());
}

/** `dmarc=pass` no veredito do Gmail para o domínio do `From`. */
export function dmarcPassed(results: string, fromDomain: string): boolean {
  const dmarc = clauses(results).filter((c) => c.startsWith("dmarc="));
  // Um resultado diferente de `pass` junto recusa.
  if (dmarc.some((c) => !/^dmarc=pass\b/.test(c))) return false;
  return dmarc.some((c) => {
    const headerFrom = c.match(/\bheader\.from=([a-z0-9.-]+)/)?.[1];
    return !headerFrom || alignedDomain(headerFrom, fromDomain);
  });
}

/**
 * Remetente autenticado: DMARC aprovado, ou (domínio sem política DMARC) DKIM
 * ou SPF aprovado e alinhado ao `From`. `dmarc=fail` sempre recusa.
 */
export function isAuthenticatedSender(headers: readonly MailHeader[], from: string): boolean {
  const parsed = parseFromAddress(from);
  const results = gmailAuthResults(headers);
  if (parsed.untrusted || !results) return false;
  const domain = parsed.address.slice(parsed.address.lastIndexOf("@") + 1).toLowerCase();
  if (clauses(results).some((c) => /^dmarc=fail\b/.test(c))) return false;
  if (dmarcPassed(results, domain)) return true;
  return clauses(results).some((c) => {
    const signer = /^dkim=pass\b/.test(c)
      ? c.match(/\bheader\.[id]=(?:[^\s@]*@)?([a-z0-9.-]+)/)?.[1]
      : /^spf=pass\b/.test(c)
        ? c.match(/\bsmtp\.mailfrom=(?:[^\s@]*@)?([a-z0-9.-]+)/)?.[1]
        : undefined;
    return !!signer && alignedDomain(signer, domain);
  });
}

/** Veredito que o drain grava no bloco do inbox (`- **auth:** ...`). */
export type InboxAuthVerdict = "dmarc-pass" | "sent" | "unverified";

/**
 * Mensagem recebida: vale o DMARC do Gmail. Sem `Authentication-Results` e com
 * o label `SENT`: saiu da própria conta autenticada.
 */
export function inboxAuthVerdict(
  headers: readonly MailHeader[],
  labelIds: readonly string[] | undefined,
  from: string,
): InboxAuthVerdict {
  const results = gmailAuthResults(headers);
  if (results) {
    const address = parseFromAddress(from).address;
    const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
    return dmarcPassed(results, domain) ? "dmarc-pass" : "unverified";
  }
  return labelIds?.includes("SENT") ? "sent" : "unverified";
}

export type EditorSenderCheck =
  /** Não é o endereço do editor. */
  | "other"
  /** Editor, autenticado. */
  | "editor"
  /** Editor, bloco gravado antes do veredito existir (aceito, e contado no log). */
  | "editor-legacy"
  /** Endereço do editor, mas header ambíguo ou sem autenticação. */
  | "rejected";

/** O bloco é do editor? `auth` ausente = bloco em formato antigo. */
export function checkEditorSender(
  block: { from: string; auth?: string },
  editorEmail: string,
): EditorSenderCheck {
  const { address, untrusted } = parseFromAddress(block.from);
  const isEditor = () => canonicalizeGmail(address) === canonicalizeGmail(editorEmail);
  // #16426: header não confiável nunca é do editor; a comparação só decide o rótulo.
  if (untrusted) return isEditor() ? "rejected" : "other";
  if (!isEditor()) return "other";
  if (block.auth === undefined) return "editor-legacy";
  return block.auth === "dmarc-pass" || block.auth === "sent" ? "editor" : "rejected";
}
