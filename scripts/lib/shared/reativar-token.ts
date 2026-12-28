/**
 * reativar-token.ts (#8194)
 *
 * Token assinado do botão "Confirmar minha inscrição" do e-mail da Brevo
 * diária (`data/snippets/brevo-diaria-pending-intro.md`). Com ele, o clique no
 * link vale como confirmação: o worker `reativar` ativa o assinante direto no
 * Kit, sem disparar o e-mail de confirmação (DOI, #7723).
 *
 * Por que prova posse da caixa: o token só chega pela merge tag
 * `{{ contact.REATIVAR_TOKEN }}` no e-mail entregue ao próprio endereço, e não
 * pode ser gerado sem `REATIVAR_SECRET`. Um link montado à mão com o e-mail de
 * outra pessoa não tem token válido e cai no fluxo DOI de sempre.
 *
 * Verificação STATELESS: e-mail e token vêm juntos na URL, o worker recalcula
 * o HMAC. Sem KV (diferente do `POLL_TOKEN`, que esconde o e-mail da URL).
 *
 * Formato (#16371): `{validade epoch s}.{32 hex}`, válido por 180 dias. O
 * formato anterior (32 hex, sem validade) segue aceito até
 * `LEGACY_LINK_SIG_UNTIL`.
 *
 * Riscos aceitos pelo editor (#8194): encaminhamento (quem recebe a edição
 * encaminhada confirma o dono original) e scanners de link que abrem o GET.
 *
 * **Fronteira `lib/shared/` (#2747):** só Web Crypto — roda igual em Node
 * (injeção) e no worker `reativar`, que importa este arquivo direto.
 */

import { LEGACY_LINK_SIG_UNTIL, LINK_SIG_MIN_REMAINING_SEC, LINK_SIG_TTL_SEC } from "./link-sig-ttl.ts";

/** Atributo de contato Brevo que carrega o token. */
export const REATIVAR_TOKEN_ATTR = "REATIVAR_TOKEN";

/** 32 hex chars = 128 bits do HMAC-SHA256. */
const TOKEN_HEX_LEN = 32;

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const V2_RE = new RegExp(`^(\\d{1,12})\\.[0-9a-f]{${TOKEN_HEX_LEN}}$`);
const LEGACY_RE = new RegExp(`^[0-9a-f]{${TOKEN_HEX_LEN}}$`);

async function tokenV2(secret: string, email: string, exp: number): Promise<string> {
  const full = await hmacHex(secret, `reativar:v2:${exp}:${email.trim().toLowerCase()}`);
  return `${exp}.${full.slice(0, TOKEN_HEX_LEN)}`;
}

/** Token do par (secret, e-mail normalizado), válido por `LINK_SIG_TTL_SEC`. */
export async function computeReativarToken(secret: string, email: string, nowMs: number = Date.now()): Promise<string> {
  return tokenV2(secret, email, Math.floor(nowMs / 1000) + LINK_SIG_TTL_SEC);
}

/** Formato sem validade, o dos e-mails enviados antes do #16371. Só verificação. */
async function legacyReativarToken(secret: string, email: string): Promise<string> {
  const full = await hmacHex(secret, `reativar:${email.trim().toLowerCase()}`);
  return full.slice(0, TOKEN_HEX_LEN);
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** O token já gravado no contato serve para mais um e-mail? (ver `LINK_SIG_MIN_REMAINING_SEC`) */
export async function isReusableReativarToken(
  secret: string,
  email: string,
  stored: unknown,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (typeof stored !== "string") return false;
  const m = V2_RE.exec(stored);
  if (!m) return false;
  const exp = Number(m[1]);
  if (exp - Math.floor(nowMs / 1000) < LINK_SIG_MIN_REMAINING_SEC) return false;
  return sameString(await tokenV2(secret, email, exp), stored);
}

/**
 * `true` só se `token` é um token válido e não vencido de `email` sob `secret`.
 * Secret ausente/vazio, token ausente ou malformado → `false` (o caller cai no
 * DOI). Comparação em tempo constante sobre strings de mesmo tamanho.
 */
export async function verifyReativarToken(
  secret: string | undefined,
  email: string,
  token: string | null | undefined,
  nowMs: number = Date.now(),
): Promise<boolean> {
  if (!secret || !token) return false;
  const candidate = token.trim().toLowerCase();
  const m = V2_RE.exec(candidate);
  if (m) {
    const exp = Number(m[1]);
    return exp * 1000 >= nowMs && sameString(await tokenV2(secret, email, exp), candidate);
  }
  if (nowMs > LEGACY_LINK_SIG_UNTIL || !LEGACY_RE.test(candidate)) return false;
  return sameString(await legacyReativarToken(secret, email), candidate);
}
