/**
 * #16370: assinatura do apelido (`sig` de `/set-name` e do self-highlight do
 * leaderboard).
 *
 * Formato atual: `v2.{nível}.{validade}.{hmac}`, amarrado a marca, e-mail e
 * validade. Nível `p` (proven): o voto veio com identidade provada (assinatura
 * do link, token de voto resolvido, sessão confirmada ou token anônimo do
 * próprio navegador). Nível `f` (first): voto pelo link sem assinatura; só
 * permite definir o PRIMEIRO apelido daquela marca, nunca trocar um existente.
 *
 * Formato antigo (`hmac("setname:{email}")`, sem marca nem validade): aceito
 * até `SETNAME_LEGACY_SIG_UNTIL`, sempre no nível `first`.
 */
import { hmacSign, hmacVerify } from "./index";
import type { Brand } from "./lib";

/** Fim da janela do formato antigo. Depois disto, só `v2`. */
export const SETNAME_LEGACY_SIG_UNTIL = Date.parse("2027-01-31T23:59:59-03:00");

/** Validade da assinatura `v2`. */
export const SETNAME_SIG_TTL_SEC = 7 * 24 * 60 * 60;

export type SetNameSigLevel = "proven" | "first";

const V2_RE = /^v2\.(p|f)\.(\d{1,12})\.([0-9a-f]{64})$/;

function message(level: string, brand: Brand, email: string, exp: number): string {
  return `setname:v2:${level}:${brand}:${email}:${exp}`;
}

export async function signSetName(
  secret: string,
  brand: Brand,
  email: string,
  level: SetNameSigLevel,
  now: number = Date.now(),
): Promise<string> {
  const code = level === "proven" ? "p" : "f";
  const exp = Math.floor(now / 1000) + SETNAME_SIG_TTL_SEC;
  return `v2.${code}.${exp}.${await hmacSign(secret, message(code, brand, email, exp))}`;
}

/** `null` = inválida ou vencida. */
export async function verifySetNameSig(
  secret: string,
  brand: Brand,
  email: string,
  sig: string,
  now: number = Date.now(),
): Promise<SetNameSigLevel | null> {
  const m = V2_RE.exec(sig);
  if (m) {
    const [, code, expRaw, mac] = m;
    const exp = Number(expRaw);
    if (exp * 1000 < now) return null;
    if (!(await hmacVerify(secret, message(code, brand, email, exp), mac))) return null;
    return code === "p" ? "proven" : "first";
  }
  if (now > SETNAME_LEGACY_SIG_UNTIL) return null;
  return (await hmacVerify(secret, `setname:${email}`, sig)) ? "first" : null;
}
