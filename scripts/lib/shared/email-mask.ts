/**
 * scripts/lib/shared/email-mask.ts (#16358, #16392)
 *
 * Ponto único das máscaras de endereço de e-mail. Duas saídas, por destino:
 *
 *   - LOG local e painel (`maskEmail`, `maskEmailsInText`, `maskForLog`):
 *     1º caractere, `***` e o domínio. O editor reconhece de relance.
 *   - Texto PÚBLICO (issue do GitHub, excerpt de log que vira alarme:
 *     `maskEmailForIssue`, `maskEmailsForPublic`): `j***[e-mail]`. Sem o
 *     domínio (domínio próprio identifica a pessoa) e sem "@".
 *
 * O endereço completo só sai no e-mail ao editor (canal privado) e no log
 * quando a rodada passa `--show-emails`.
 */
import { createHmac } from "node:crypto";
import { replaceIps } from "./ip-mask.ts";

export const SHOW_EMAILS_FLAG = "show-emails";

// `%40` cobre o endereço que aparece codificado numa URL de erro de API. Os
// sufixos excluídos são nomes de unit do systemd e de arquivo de imagem.
const EMAIL_ANYWHERE_RE =
  /[\p{L}\p{N}._%+-]+(?:@|%40)[\p{L}\p{N}.-]+\.(?!(?:service|timer|socket|mount|target|slice|scope|path|png|jpe?g|gif|webp|svg)(?![\p{L}\p{N}]))\p{L}{2,}/giu;

/** Pure: mantém o 1º caractere e o domínio. Sem "@" (dado malformado),
 *  mantém só o 1º caractere. */
export function maskEmail(email: string): string {
  const e = String(email ?? "");
  const at = e.indexOf("@");
  if (at <= 0) return e.length > 0 ? `${e[0]}***` : "***";
  return `${e[0]}***${e.slice(at)}`;
}

/** Pure: máscara para texto público — sem domínio e sem "@". */
export function maskEmailForIssue(email: string): string {
  const e = String(email ?? "");
  if (e.length === 0) return "***";
  return e.indexOf("@") <= 0 ? `${e[0]}***` : `${e[0]}***[e-mail]`;
}

/** Pure: mascara (formato de log) todo endereço dentro de um texto livre. */
export function maskEmailsInText(text: string): string {
  return String(text).replace(EMAIL_ANYWHERE_RE, (m) => maskEmail(m.replace(/%40/g, "@")));
}

/** Pure: mascara (formato público) todo endereço dentro de um texto livre. */
export function maskEmailsForPublic(text: string): string {
  return String(text).replace(EMAIL_ANYWHERE_RE, (m) => maskEmailForIssue(m.replace(/%40/g, "@")));
}

/** Pure: barreira do texto público (issue de alarme): e-mail (#16358) e IP (#16482). */
export function maskPersonalForPublic(text: string): string {
  return replaceIps(maskEmailsForPublic(text), () => "[ip]");
}

/** Pure: troca todo endereço por `<email>`. */
export function redactEmails(text: string): string {
  return String(text).replace(EMAIL_ANYWHERE_RE, "<email>");
}

/** Linha de log: mascarada, salvo quando a invocação traz `--show-emails`. */
export function maskForLog(msg: string, argv: readonly string[] = process.argv.slice(2)): string {
  return argv.includes(`--${SHOW_EMAILS_FLAG}`) ? msg : maskEmailsInText(msg);
}

/**
 * HMAC-SHA256 (hex) para chave que vai a texto público: hash simples de
 * endereço é conferível por dicionário. Reusa `POLL_SECRET` (já presente no
 * ambiente dos scripts), separado por `scope`. `null` sem o segredo — quem
 * chama usa uma chave SEM identidade, nunca um hash sem chave.
 */
export function privateHmac(scope: string, value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const secret = env.POLL_SECRET?.trim();
  if (!secret) return null;
  return createHmac("sha256", secret).update(`${scope}\n${value}`).digest("hex");
}

/** Chave de achado segura para marcador/busca/comentário: cada endereço
 *  (e-mail ou IP) vira um token HMAC estável; sem o segredo, a máscara pública
 *  (dedup mais grosseiro, nunca o endereço). Sem endereço, devolve a chave
 *  intacta. */
export function publicAlarmFingerprint(fingerprint: string, env: NodeJS.ProcessEnv = process.env): string {
  const semEmail = String(fingerprint).replace(EMAIL_ANYWHERE_RE, (m) => {
    const token = privateHmac("alarm-fingerprint", m.toLowerCase(), env);
    return token ? `email-${token.slice(0, 16)}` : maskEmailForIssue(m);
  });
  return replaceIps(semEmail, (ip) => {
    const token = privateHmac("alarm-fingerprint", ip.toLowerCase(), env);
    return token ? `ip-${token.slice(0, 16)}` : "[ip]";
  });
}
