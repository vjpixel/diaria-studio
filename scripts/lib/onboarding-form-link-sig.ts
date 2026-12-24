/**
 * onboarding-form-link-sig.ts (#10657)
 *
 * Assinatura por pessoa do link do formulário de onboarding. Sem ela, o
 * Worker `workers/onboarding-form` aceitava POST com QUALQUER e-mail: qualquer
 * um marcava outra pessoa como "preencheu" (o que para os lembretes dela) ou
 * sobrescrevia as respostas dela no KV.
 *
 * O link do e-mail D+6/lembrete leva `?email=...&sig=...`, com
 * `sig = v2.{validade epoch s}.base64url(HMAC-SHA256(segredo,
 * "onboarding-form:v2:" + validade + ":" + e-mail normalizado))`, válida por
 * 180 dias (#16371). O formato anterior (sem validade, contexto `v1`) segue
 * aceito até `LEGACY_LINK_SIG_UNTIL`.
 * O Worker só mostra o formulário e só grava com `sig` válida para aquele
 * e-mail; o e-mail vai num campo oculto (não editável).
 *
 * Puro e só com Web Crypto (`globalThis.crypto.subtle`): roda igual no Node
 * (executor `scripts/onboarding-followup-run.ts`) e no Worker — sem `node:*`.
 * Os DOIS lados usam este módulo, então a normalização do segredo (trim) e do
 * e-mail vive só aqui: um `\n` sobrando no `.env` ou no `wrangler secret put`
 * não faz um lado assinar com um valor e o outro verificar com outro.
 *
 * ## Como a assinatura chega ao e-mail
 *
 * O e-mail sai como UM broadcast Kit por lote (corpo único pra todo mundo),
 * então a assinatura não pode ir literal no corpo. Ela vive no custom field
 * `form_sig` (`FORM_SIG_KIT_FIELD`) de cada assinante, gravado pelo executor
 * antes do lote, e o link usa a merge tag `{{ subscriber.form_sig }}` — mesmo
 * padrão do `voto_token` (`scripts/publish-voto-tema-kit.ts`).
 *
 * Segredo: `ONBOARDING_FORM_LINK_SECRET` — secret do Worker (wrangler) E var
 * do executor (.env/Doppler), com o MESMO valor, de pelo menos
 * `MIN_LINK_SECRET_LENGTH` caracteres. Ausente ou curto no executor = envio
 * do formulário travado (fail-closed); ausente ou curto no Worker = 503
 * not_configured. Trocar o valor invalida os links já enviados E um
 * formulário aberto antes da troca (o POST dele volta 403 e a pessoa perde as
 * respostas digitadas) — trocar só fora de horário de envio.
 */

import { normalizeFormEmail } from "./onboarding-form-contract.ts";
import { LEGACY_LINK_SIG_UNTIL, LINK_SIG_MIN_REMAINING_SEC, LINK_SIG_TTL_SEC } from "./shared/link-sig-ttl.ts";

/** Nome do secret no Worker e da var de ambiente do executor. */
export const ONBOARDING_FORM_LINK_SECRET_ENV = "ONBOARDING_FORM_LINK_SECRET";

/** Tamanho mínimo do segredo (depois do trim). `openssl rand -base64 32` dá 44. */
export const MIN_LINK_SECRET_LENGTH = 32;

/** Trecho que SÓ a página real do formulário tem (o campo oculto da
 *  assinatura, `workers/onboarding-form/src/render.ts`): ausente na página
 *  "Link inválido" e numa página de desafio da Cloudflare. A sonda do
 *  executor exige 200 E este trecho no corpo. */
export const FORM_PAGE_MARKER = '<input type="hidden" name="sig"';

/** Custom field do Kit que guarda a assinatura de cada pessoa. Precisa
 *  EXISTIR no Kit: o Kit descarta campo desconhecido em silêncio (2xx), por
 *  isso o executor relê o valor gravado (#9663). */
export const FORM_SIG_KIT_FIELD = "form_sig";

/** Versão no material assinado: trocar o formato invalida links antigos de
 *  propósito, sem colidir com outro uso do mesmo segredo. */
const SIG_CONTEXT = "onboarding-form:v1:";
const SIG_V2_CONTEXT = "onboarding-form:v2:";
const SIG_V2_RE = /^v2\.(\d{1,12})\.([A-Za-z0-9_-]+)$/;

export type LinkSecretCheck = { ok: true; secret: string } | { ok: false; detalhe: string };

/** Único lugar que normaliza o segredo: trim + tamanho mínimo. */
export function checkLinkSecret(raw: string | null | undefined): LinkSecretCheck {
  const secret = String(raw ?? "").trim();
  if (secret === "") return { ok: false, detalhe: `${ONBOARDING_FORM_LINK_SECRET_ENV} ausente` };
  if (secret.length < MIN_LINK_SECRET_LENGTH) {
    return { ok: false, detalhe: `${ONBOARDING_FORM_LINK_SECRET_ENV} com ${secret.length} caracteres (mínimo ${MIN_LINK_SECRET_LENGTH})` };
  }
  return { ok: true, secret };
}

function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function hmac(secret: string, message: string, context: string = SIG_CONTEXT): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(context + message)));
}

function requireSecret(rawSecret: string): string {
  const s = checkLinkSecret(rawSecret);
  if (!s.ok) throw new Error(`[onboarding-form-link-sig] recusando assinar: ${s.detalhe}`);
  return s.secret;
}

async function signV2(secret: string, normalized: string, exp: number): Promise<string> {
  return `v2.${exp}.${base64url(await hmac(secret, `${exp}:${normalized}`, SIG_V2_CONTEXT))}`;
}

/** Assinatura do e-mail normalizado, válida por `LINK_SIG_TTL_SEC`. Lança com
 *  segredo ausente ou curto (`checkLinkSecret`): assinar com segredo fraco
 *  daria link forjável. */
export async function signFormEmail(email: string, rawSecret: string, nowMs: number = Date.now()): Promise<string> {
  const secret = requireSecret(rawSecret);
  return signV2(secret, normalizeFormEmail(email), Math.floor(nowMs / 1000) + LINK_SIG_TTL_SEC);
}

/**
 * A assinatura já gravada serve para um e-mail novo? Só o formato com validade,
 * certa para este e-mail e com pelo menos `LINK_SIG_MIN_REMAINING_SEC` de
 * sobra. Quem não passa é regravado.
 */
export async function isReusableFormSig(
  stored: string | null | undefined,
  email: string,
  rawSecret: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const m = SIG_V2_RE.exec(String(stored ?? ""));
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp - Math.floor(nowMs / 1000) < LINK_SIG_MIN_REMAINING_SEC) return false;
  return constantTimeEqual(await signV2(requireSecret(rawSecret), normalizeFormEmail(email), exp), String(stored));
}

/** Compara em tempo constante (para o mesmo tamanho). */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Motivo da recusa, para o log do Worker (nunca o e-mail nem a assinatura). */
export type FormSigRejection = "segredo_invalido" | "email_vazio" | "sig_vazia" | "sig_divergente" | "sig_vencida";

/** Verificação com motivo. Nunca lança. */
export async function checkFormEmailSig(
  email: string | null | undefined,
  sig: string | null | undefined,
  rawSecret: string | null | undefined,
  nowMs: number = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: FormSigRejection }> {
  const s = checkLinkSecret(rawSecret);
  if (!s.ok) return { ok: false, reason: "segredo_invalido" };
  const normalized = normalizeFormEmail(email ?? "");
  if (normalized === "") return { ok: false, reason: "email_vazio" };
  if (!sig) return { ok: false, reason: "sig_vazia" };
  try {
    const m = SIG_V2_RE.exec(sig);
    if (m) {
      const exp = Number(m[1]);
      if (!constantTimeEqual(await signV2(s.secret, normalized, exp), sig)) return { ok: false, reason: "sig_divergente" };
      return exp * 1000 < nowMs ? { ok: false, reason: "sig_vencida" } : { ok: true };
    }
    if (!constantTimeEqual(base64url(await hmac(s.secret, normalized)), sig)) return { ok: false, reason: "sig_divergente" };
    return nowMs > LEGACY_LINK_SIG_UNTIL ? { ok: false, reason: "sig_vencida" } : { ok: true };
  } catch {
    return { ok: false, reason: "sig_divergente" };
  }
}

/** `true` só com segredo válido, e-mail e assinatura presentes e a assinatura
 *  certa para aquele e-mail. Nunca lança. */
export async function verifyFormEmailSig(email: string | null | undefined, sig: string | null | undefined, secret: string | null | undefined): Promise<boolean> {
  return (await checkFormEmailSig(email, sig, secret)).ok;
}

// ---------------------------------------------------------------------------
// Hora em que a página foi gerada (#10605 v3: tempo de preenchimento)
// ---------------------------------------------------------------------------

/** Campo oculto da página com a hora assinada (`{epoch s}.{assinatura}`). */
export const FORM_RENDERED_FIELD = "t";

/** Contexto próprio: a assinatura da hora nunca vale como assinatura de link. */
const RENDERED_CONTEXT = "onboarding-form:rendered:v1:";

/** Acima disso o tempo não é de preenchimento (aba esquecida): não grava. */
export const MAX_FORM_DURATION_S = 30 * 86_400;

/** `{epoch s}.{HMAC(segredo, epoch + ":" + e-mail normalizado)}` — gerado no GET da página. */
export async function signFormRenderedAt(email: string, renderedAtSec: number, rawSecret: string): Promise<string> {
  const s = checkLinkSecret(rawSecret);
  if (!s.ok) throw new Error(`[onboarding-form-link-sig] recusando assinar: ${s.detalhe}`);
  const ts = Math.floor(renderedAtSec);
  return `${ts}.${base64url(await hmac(s.secret, `${ts}:${normalizeFormEmail(email)}`, RENDERED_CONTEXT))}`;
}

/**
 * Segundos entre a página ser gerada e `nowSec`, só com a hora assinada para
 * ESTE e-mail e dentro de `[0, MAX_FORM_DURATION_S]`; `null` em qualquer outro
 * caso (campo ausente, adulterado, futuro, velho demais). Nunca lança: a
 * resposta é gravada do mesmo jeito, só sem `duration_s`.
 */
export async function formDurationFromToken(
  email: string,
  token: string | null | undefined,
  rawSecret: string | null | undefined,
  nowSec: number,
): Promise<number | null> {
  const m = /^(\d{1,12})\.([A-Za-z0-9_-]+)$/.exec(String(token ?? ""));
  if (!m) return null;
  const s = checkLinkSecret(rawSecret);
  if (!s.ok) return null;
  try {
    const expected = await signFormRenderedAt(email, Number(m[1]), s.secret);
    if (!constantTimeEqual(expected, String(token))) return null;
  } catch {
    return null;
  }
  const d = Math.floor(nowSec) - Number(m[1]);
  return d >= 0 && d <= MAX_FORM_DURATION_S ? d : null;
}
