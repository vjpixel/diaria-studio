/**
 * scripts/lib/shared/apoiador-token.ts (#15950)
 *
 * **Token único do apoiador.** Um código por pessoa no lugar de três
 * (`apoio_token` do gate de `retrospectiva.diar.ia.br`, `pref_token` da central
 * de preferências e `voto_token` da votação do tema), que respondiam à mesma
 * pergunta: quem é este apoiador. Decisão do editor no briefing overnight
 * 261220b (#15950): token único, com período de compatibilidade (os links já
 * enviados continuam valendo), em `apoiador.diar.ia.br`.
 *
 * ## Como funciona
 *
 *   1. `scripts/apoiador-tokens.ts --push` calcula
 *      `HMAC-SHA256(POLL_SECRET, "apoiador:v1:" + e-mail)` (32 hex) para cada
 *      assinante ativo do Kit com `apoio_nivel` (todos os níveis, inclusive
 *      `amigo`) e grava a entrada reversa `apoiadortoken:{token}` → e-mail nos
 *      KVs `POLL` (Worker `apoiador`, Worker `artigos`) e `ALLOWLIST` (Worker
 *      `retrospectiva`), mais o custom field `apoiador_token` no Kit.
 *   2. O link do e-mail leva `?t={{ subscriber.apoiador_token }}`.
 *   3. Cada Worker resolve o token pela entrada reversa do SEU binding e passa o
 *      e-mail pelo gate que já tinha (allowlist, nível). O token prova que o
 *      link saiu do nosso e-mail; o nível continua vindo do apoia.se.
 *
 * ## Quem apoia com um e-mail e lê com outro
 *
 * O token sai do e-mail do KIT (é para onde a newsletter vai), e o nível sai de
 * `apoio:{sha256(email)}` no KV `ARTIGOS_APOIO_NIVEL`, que o
 * `sync-artigos-apoio-kv.ts` grava para TODOS os e-mails do contato
 * (`contacts.jsonl`, vínculo #3500). O vínculo vive nessa tabela, nunca no token:
 * o Worker não precisa saber qual dos e-mails é o do apoia.se.
 *
 * ## Compatibilidade (os três tokens antigos)
 *
 * O token antigo é uma entrada reversa a mais, resolvida em ordem por
 * `resolveApoiadorIdentity`: o unificado primeiro, depois `preftoken:` e
 * `apoiotoken:`. O `voto_token` (`polltoken:`) NÃO entra na página nova de
 * propósito: ele sai em todo envio da diária pelo Brevo e circula encaminhado,
 * e a página grava preferência (mesmo motivo de o `pref_token` ter domínio
 * próprio, #14537). Os links de voto já enviados seguem abrindo em
 * `especial.diar.ia.br`, que não muda.
 *
 * Módulo PURO e worker-safe: sem I/O, sem `node:*` (fronteira `lib/shared/`,
 * #2747). Roda igual no Node (script de tokens) e nos Workers.
 */
import { isApoioNivel, type ApoioNivel } from "./apoio-nivel-types.ts";

/** Parâmetro de query que leva o token no link (o mesmo dos tokens antigos). */
export const APOIADOR_TOKEN_QUERY_PARAM = "t";

/** Custom field do Kit com o token único. Precisa EXISTIR no Kit: o Kit
 *  descarta campo desconhecido em silêncio (#9663). */
export const APOIADOR_TOKEN_KIT_FIELD = "apoiador_token";

/** Merge tag Liquid do Kit que o link do e-mail usa. */
export const APOIADOR_TOKEN_MERGE_TAG = `{{ subscriber.${APOIADOR_TOKEN_KIT_FIELD} }}`;

/** Prefixo da entrada reversa token → e-mail (nos KVs `POLL` e `ALLOWLIST`). */
export const APOIADOR_TOKEN_KV_PREFIX = "apoiadortoken:";

/** Origem da página (decisão do editor, #15950). */
export const APOIADOR_HOST = "https://apoiador.diar.ia.br";

/** Todos os níveis recebem token: a central de preferências saiu do piloto do
 *  Núcleo e vale para todos (#15950, decisão 3). */
export const APOIADOR_TOKEN_NIVEIS: readonly ApoioNivel[] = ["amigo", "apoiador", "mantenedor", "patrono"];

const TOKEN_HEX_LEN = 32; // 128 bits
const TOKEN_RE = new RegExp(`^[0-9a-f]{${TOKEN_HEX_LEN}}$`);

/** Versão no material assinado: trocar o formato invalida os links de
 *  propósito, e o domínio separa este token dos outros usos do mesmo segredo
 *  (`apoiogate:`, `apoiopref:`, `polltoken:`). */
const TOKEN_CONTEXT = "apoiador:v1:";

export type ApoiadorToken = string & { readonly __apoiadorToken: unique symbol };

/** Trim + minúsculas, igual ao `normalizeEmail` dos gates. */
export function normalizeApoiadorEmail(email: string | null | undefined): string {
  return (email ?? "").trim().toLowerCase();
}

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

/**
 * Token determinístico (32 hex). Lança com segredo ou e-mail vazios: segredo
 * vazio daria token forjável e e-mail vazio, um link que abre para "ninguém".
 */
export async function computeApoiadorToken(secret: string, email: string): Promise<ApoiadorToken> {
  if (!secret || !secret.trim()) throw new Error("computeApoiadorToken: segredo vazio.");
  const normalized = normalizeApoiadorEmail(email);
  if (!normalized) throw new Error("computeApoiadorToken: e-mail vazio.");
  const full = await hmacHex(secret.trim(), `${TOKEN_CONTEXT}${normalized}`);
  return full.slice(0, TOKEN_HEX_LEN) as ApoiadorToken;
}

/** Formato do token (32 hex minúsculos). Fora disso nunca consulta o KV. */
export function isValidApoiadorTokenFormat(token: unknown): token is ApoiadorToken {
  return typeof token === "string" && TOKEN_RE.test(token);
}

/** Chave da entrada reversa token → e-mail. */
export function apoiadorTokenKvKey(token: ApoiadorToken): string {
  return `${APOIADOR_TOKEN_KV_PREFIX}${token}`;
}

/** `?t=` ainda é a merge tag crua (prévia do Kit, teste enviado a quem não tem
 *  o campo)? Diagnóstico separado do token desconhecido. */
export function isUnsubstitutedApoiadorToken(raw: string): boolean {
  return raw.includes("{{") || raw.includes("}}") || raw.includes("subscriber.");
}

/** URL da página com o token já posto (uso em script/teste; no e-mail o token é
 *  a merge tag). */
export function apoiadorPageUrl(token: string, host: string = APOIADOR_HOST): string {
  return `${host}/?${APOIADOR_TOKEN_QUERY_PARAM}=${encodeURIComponent(token)}`;
}

/** Pure: o valor cru do custom field `apoio_nivel` recebe token? */
export function isNivelComToken(rawNivel: string | undefined | null): boolean {
  const v = (rawNivel ?? "").trim().toLowerCase();
  return isApoioNivel(v) && APOIADOR_TOKEN_NIVEIS.includes(v);
}

// ── resolução de identidade (token novo + compatibilidade) ────────────────

export type ApoiadorTokenOrigem = "unico" | "pref" | "gate";

export type ApoiadorIdentity =
  | { ok: true; email: string; origem: ApoiadorTokenOrigem }
  | { ok: false; reason: "ausente" | "nao-substituido" | "malformado" | "desconhecido" | "kv-indisponivel" };

/** Leitores injetados: cada um lê o binding do SEU Worker e devolve o e-mail ou
 *  `null`. Lançar significa KV fora do ar. */
export interface ApoiadorTokenReaders {
  /** `apoiadortoken:{token}` (32 hex). */
  unico: (token: string) => Promise<string | null>;
  /** `preftoken:{token}` do `pref_token` (24 hex), compatibilidade. */
  pref?: (token: string) => Promise<string | null>;
  /** `apoiotoken:{token}` do `apoio_token` (32 hex), compatibilidade. */
  gate?: (token: string) => Promise<string | null>;
}

const PREF_TOKEN_RE = /^[0-9a-f]{24}$/;

/**
 * Resolve quem é o dono do link. Ordem: o token único primeiro (32 hex), depois
 * os antigos. O formato decide quais leitores valem: 24 hex só pode ser
 * `pref_token`; 32 hex tenta o único e, sem entrada, o `apoio_token`. Qualquer
 * dúvida (ausente, malformado, desconhecido, KV fora do ar) devolve `ok: false`
 * e nunca identifica ninguém (fail-closed).
 *
 * @pure (async só pelas leituras injetadas)
 */
export async function resolveApoiadorIdentity(
  rawToken: string | null | undefined,
  readers: ApoiadorTokenReaders,
): Promise<ApoiadorIdentity> {
  if (rawToken === null || rawToken === undefined || rawToken.trim() === "") return { ok: false, reason: "ausente" };
  if (isUnsubstitutedApoiadorToken(rawToken)) return { ok: false, reason: "nao-substituido" };
  const token = rawToken.trim().toLowerCase();
  const tentativas: Array<[ApoiadorTokenOrigem, ((t: string) => Promise<string | null>) | undefined]> = [];
  if (isValidApoiadorTokenFormat(token)) {
    tentativas.push(["unico", readers.unico], ["gate", readers.gate]);
  } else if (PREF_TOKEN_RE.test(token)) {
    tentativas.push(["pref", readers.pref]);
  } else {
    return { ok: false, reason: "malformado" };
  }
  let indisponivel = false;
  for (const [origem, read] of tentativas) {
    if (!read) continue;
    try {
      const email = normalizeApoiadorEmail(await read(token));
      if (email) return { ok: true, email, origem };
    } catch {
      indisponivel = true;
    }
  }
  return { ok: false, reason: indisponivel ? "kv-indisponivel" : "desconhecido" };
}
