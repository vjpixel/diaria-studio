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
 * ## Dois escopos, dois tokens (#16024)
 *
 * O token único dá ESCRITA nas preferências de e-mail (e no voto) da pessoa, e
 * link de conteúdo (Retrospectiva, Manual de Bolso, Hora Prática, e-mail de
 * entrega) é encaminhável: quem recebe o link encaminhado abriria a página do
 * dono e poderia desligar os e-mails dele. Decisão do editor (briefing 261220c):
 * separar. Cada pessoa tem DOIS tokens:
 *
 *   - **escrita** (`apoiador_token`, `?t=` do rodapé): abre a página inteira e
 *     grava preferência e voto. Só viaja no link do rodapé dos e-mails e nos
 *     botões de voto do e-mail da votação (#15950), que também gravam;
 *   - **conteúdo** (`apoiador_conteudo_token`): HMAC com outro domínio
 *     (`apoiador-conteudo:v1:`), abre o gate do arquivo e, na página, só LEITURA
 *     (bônus, sem formulário, sem voto, sem e-mail mascarado). Todo link de
 *     conteúdo leva este, nunca o de escrita.
 *
 * Quem só tem o `apoio_token` legado (link de entrega já enviado) também só lê:
 * `podeEscreverPreferencias` é uma lista de origens permitidas, então origem nova
 * nasce sem escrita. O `pref_token` (24 hex) segue sendo de escrita: ele só sai no
 * rodapé, nunca em link de conteúdo.
 *
 * Janela de compatibilidade do token de escrita no gate do arquivo
 * (`retrospectiva.diar.ia.br`): links de conteúdo já enviados com o
 * `apoiador_token` continuam abrindo o arquivo (o gate só lê), mas nenhum envio
 * novo o emite. A aceitação sai do gate quando os links antigos deixarem de
 * circular (follow-up, `workers/apoiador/README.md`).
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

/** Prefixo da entrada reversa token → e-mail (nos KVs `POLL` e `ALLOWLIST`). */
export const APOIADOR_TOKEN_KV_PREFIX = "apoiadortoken:";

/** Custom field do Kit com o token de CONTEÚDO (só leitura, #16024). Também
 *  precisa EXISTIR no Kit (#9663). */
export const APOIADOR_CONTEUDO_KIT_FIELD = "apoiador_conteudo_token";

/** Prefixo da entrada reversa token de conteúdo → e-mail (KVs `POLL` e `ALLOWLIST`). */
export const APOIADOR_CONTEUDO_KV_PREFIX = "apoiadorconteudo:";

/** Prefixo da entrada DIRETA e-mail (sha256) → token de conteúdo, no KV `POLL`.
 *  A página aberta com o token de escrita lê daqui o token de conteúdo para
 *  montar os links do arquivo: o Worker não tem o segredo, então não o calcula. */
export const APOIADOR_CONTEUDO_POR_EMAIL_KV_PREFIX = "apoiadorconteudo-de:";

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

/** Domínio próprio do token de conteúdo (#16024): o mesmo segredo, outro
 *  material assinado, então um token nunca vale pelo outro. */
const CONTEUDO_TOKEN_CONTEXT = "apoiador-conteudo:v1:";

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
export async function computeApoiadorToken(secret: string, email: string, epoca = 0): Promise<ApoiadorToken> {
  if (!secret || !secret.trim()) throw new Error("computeApoiadorToken: segredo vazio.");
  const normalized = normalizeApoiadorEmail(email);
  if (!normalized) throw new Error("computeApoiadorToken: e-mail vazio.");
  const full = await hmacHex(secret.trim(), `${TOKEN_CONTEXT}${normalized}${epoca ? `\u0000epoca:${epoca}` : ""}`);
  return full.slice(0, TOKEN_HEX_LEN) as ApoiadorToken;
}

/**
 * Token de CONTEÚDO (32 hex, só leitura, #16024). Mesmas garantias do token de
 * escrita: lança com segredo ou e-mail vazios.
 */
export async function computeApoiadorConteudoToken(secret: string, email: string, epoca = 0): Promise<ApoiadorToken> {
  if (!secret || !secret.trim()) throw new Error("computeApoiadorConteudoToken: segredo vazio.");
  const normalized = normalizeApoiadorEmail(email);
  if (!normalized) throw new Error("computeApoiadorConteudoToken: e-mail vazio.");
  const full = await hmacHex(secret.trim(), `${CONTEUDO_TOKEN_CONTEXT}${normalized}${epoca ? `\u0000epoca:${epoca}` : ""}`);
  return full.slice(0, TOKEN_HEX_LEN) as ApoiadorToken;
}

/** Chave da entrada reversa do token de conteúdo → e-mail. */
export function apoiadorConteudoKvKey(token: ApoiadorToken): string {
  return `${APOIADOR_CONTEUDO_KV_PREFIX}${token}`;
}

/** Chave da entrada direta e-mail → token de conteúdo (hash, nunca o e-mail cru). */
export async function apoiadorConteudoPorEmailKvKey(email: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalizeApoiadorEmail(email)));
  const hex = Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `${APOIADOR_CONTEUDO_POR_EMAIL_KV_PREFIX}${hex}`;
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

export type ApoiadorTokenOrigem = "unico" | "conteudo" | "pref" | "gate";

/**
 * A origem do token pode GRAVAR preferência e voto? Lista de origens permitidas
 * (fail-closed, #16024): só o token único e o `pref_token` escrevem; o de
 * conteúdo e o `apoio_token` legado só leem, e uma origem futura nasce sem
 * escrita até alguém a incluir aqui.
 */
export function podeEscreverPreferencias(origem: ApoiadorTokenOrigem): boolean {
  return origem === "unico" || origem === "pref";
}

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
  /** `apoiadorconteudo:{token}` (32 hex), o token de conteúdo, só leitura (#16024). */
  conteudo?: (token: string) => Promise<string | null>;
  /** `apoiotoken:{token}` do `apoio_token` (32 hex), compatibilidade (só leitura). */
  gate?: (token: string) => Promise<string | null>;
}

const PREF_TOKEN_RE = /^[0-9a-f]{24}$/;

/**
 * Resolve quem é o dono do link. Ordem: o token único primeiro (32 hex), depois
 * os antigos. O formato decide quais leitores valem: 24 hex só pode ser
 * `pref_token`; 32 hex tenta o único, o de conteúdo e, sem entrada, o `apoio_token`. Qualquer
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
    tentativas.push(["unico", readers.unico], ["conteudo", readers.conteudo], ["gate", readers.gate]);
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
