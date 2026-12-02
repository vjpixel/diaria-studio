/**
 * scripts/lib/shared/apoio-preferencias.ts (#14537, fatia 1)
 *
 * Núcleo PURO da central de preferências dos e-mails do apoio: quem apoia
 * escolhe quais e-mails de recompensa recebe (Retrospectiva do Mês, Claude em
 * Dia, Atualiza AI, Manual de Bolso). Decisão do editor no briefing 261201b:
 * página em Worker, token por assinante no padrão do `voto_token`, store
 * próprio lido pelos `sync-apoio-*-tag-kit.ts`, piloto só no Núcleo
 * (`patrono`), com a lista de níveis num lugar só (`platform.config.json` →
 * `apoio_preferencias.piloto_niveis`).
 *
 * Zero I/O e zero `node:*` (fronteira `lib/shared/`, #2747): roda igual no
 * Node (syncs, script que gera os tokens) e no runtime do Worker que vai
 * servir a página (fatia 2). Quem fala com KV/Kit é
 * `scripts/lib/apoio-preferencias-store.ts`.
 *
 * ## O store
 *
 * Duas famílias de chave no KV (namespace `POLL`, o mesmo que a votação de
 * tema já reusa, sob prefixos próprios):
 *
 *   - `preftoken:{token}` → e-mail. Tabela reversa que a página usa para saber
 *     de quem é o link, como `polltoken:` faz no voto. Só existe para quem está
 *     no piloto: o script que grava os tokens filtra pelos níveis do piloto, e
 *     a página sem entrada reversa recusa o link. É esse o gate do piloto.
 *   - `apoiopref:{sha256(email)}` → `{ optouts, updated_at }`. A escolha em si,
 *     indexada por hash (nunca o e-mail cru), que é o que os syncs leem.
 *
 * ## Por que um token PRÓPRIO, e não o `polltoken`
 *
 * O `polltoken` vai em todo envio da diária pelo Brevo, que circula
 * encaminhado. Com o mesmo token, quem recebe um encaminhamento poderia
 * descadastrar o apoiador de um e-mail que ele paga para receber. O token de
 * preferências usa o mesmo HMAC, com outro domínio de separação
 * (`apoiopref:` no lugar de `polltoken:`), e só vai nos e-mails do apoio.
 *
 * ## A escolha é durável porque a tag é projeção
 *
 * Cada `sync-apoio-*-tag-kit.ts` recalcula a membresia da tag a partir de
 * `apoio_nivel`. Se o opt-out vivesse só na tag (tirar a pessoa à mão), o
 * próximo `--push` a recolocaria. Por isso o opt-out entra NA PROJEÇÃO: o
 * conjunto desejado é "nível no alvo E sem opt-out para este e-mail"
 * (`excludeOptedOut`), e quem já estava na tag sai pelo diff normal.
 */

import { isApoioNivel, type ApoioNivel } from "./apoio-nivel-types.ts";
import { normalizeEmail, sha256Hex } from "./voto-tema-core.ts";

// ── os e-mails cobertos ───────────────────────────────────────────────────

/** Ids estáveis dos e-mails do apoio que a pessoa pode deixar de receber. A
 *  edição diária fica fora de propósito: não é recompensa de apoio, e o
 *  descadastro dela é o normal do Kit. */
export const APOIO_EMAIL_KINDS = ["retrospectiva", "claude-semanal", "stack", "guia"] as const;
export type ApoioEmailKind = (typeof APOIO_EMAIL_KINDS)[number];

export interface ApoioEmailKindInfo {
  /** Nome que a página mostra. */
  label: string;
  /** Linha curta do que é o e-mail, para a página. */
  descricao: string;
  /** Script de sync que projeta a audiência deste e-mail e lê o opt-out.
   *  `null` quando o e-mail ainda não tem envio próprio pelo Kit. */
  syncScript: string | null;
}

export const APOIO_EMAIL_KIND_INFO: Readonly<Record<ApoioEmailKind, ApoioEmailKindInfo>> = {
  retrospectiva: {
    label: "Ligando os Tokens",
    descricao: "A Retrospectiva do Mês, com o que marcou o mês na IA.",
    syncScript: "scripts/sync-apoio-mensal-tag-kit.ts",
  },
  "claude-semanal": {
    label: "Claude em Dia",
    descricao: "As novidades da semana para quem usa o Claude.",
    syncScript: "scripts/sync-apoio-claude-semanal-tag-kit.ts",
  },
  stack: {
    label: "Atualiza AI",
    descricao: "O recap semanal para quem constrói com IA.",
    syncScript: "scripts/sync-apoio-stack-tag-kit.ts",
  },
  guia: {
    label: "Manual de Bolso",
    descricao: "O guia do mês.",
    // Ainda sem envio por e-mail: a escolha fica gravada e passa a valer
    // quando o envio existir (resíduo da #14537).
    syncScript: null,
  },
};

export function isApoioEmailKind(v: unknown): v is ApoioEmailKind {
  return typeof v === "string" && (APOIO_EMAIL_KINDS as readonly string[]).includes(v);
}

// ── config do piloto ──────────────────────────────────────────────────────

export interface ApoioPreferenciasConfig {
  /** `false` até a página estar no ar: os syncs não leem o store e o script
   *  dos tokens recusa `--push`. Ligar é a última etapa do rollout. */
  enabled: boolean;
  /** Níveis que recebem o link e podem gravar escolha. Ampliar o piloto =
   *  editar só esta lista. */
  pilotoNiveis: readonly ApoioNivel[];
}

export type ApoioPreferenciasConfigResult =
  | { ok: true; config: ApoioPreferenciasConfig }
  | { ok: false; reason: string };

const CONFIG_PATH = "platform.config.json → apoio_preferencias";

/**
 * Valida o bloco `apoio_preferencias` do `platform.config.json`. Bloco
 * ausente vale como desligado (estado de quem ainda não tem a página). Nível
 * desconhecido ou lista vazia com o piloto ligado é erro, nunca default: um
 * typo em `piloto_niveis` não pode virar "ninguém no piloto" em silêncio, nem
 * o contrário.
 *
 * @pure
 */
export function resolveApoioPreferenciasConfig(raw: unknown): ApoioPreferenciasConfigResult {
  if (raw === undefined || raw === null) return { ok: true, config: { enabled: false, pilotoNiveis: [] } };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${CONFIG_PATH} precisa ser um objeto.` };
  }
  const obj = raw as { enabled?: unknown; piloto_niveis?: unknown };
  if (obj.enabled !== undefined && typeof obj.enabled !== "boolean") {
    return { ok: false, reason: `${CONFIG_PATH}.enabled precisa ser true ou false.` };
  }
  const enabled = obj.enabled === true;
  const rawNiveis = obj.piloto_niveis ?? [];
  if (!Array.isArray(rawNiveis)) {
    return { ok: false, reason: `${CONFIG_PATH}.piloto_niveis precisa ser uma lista de níveis.` };
  }
  const niveis: ApoioNivel[] = [];
  for (const n of rawNiveis) {
    const v = typeof n === "string" ? n.trim().toLowerCase() : "";
    if (!isApoioNivel(v)) {
      return {
        ok: false,
        reason: `${CONFIG_PATH}.piloto_niveis tem nível desconhecido: ${JSON.stringify(n)} (válidos: amigo, apoiador, mantenedor, patrono).`,
      };
    }
    if (!niveis.includes(v)) niveis.push(v);
  }
  if (enabled && niveis.length === 0) {
    return { ok: false, reason: `${CONFIG_PATH}.enabled = true com piloto_niveis vazio: ninguém receberia o link.` };
  }
  return { ok: true, config: { enabled, pilotoNiveis: niveis } };
}

/** Pure: o nível (valor cru do custom field `apoio_nivel`) está no piloto? */
export function isNivelNoPiloto(config: ApoioPreferenciasConfig, rawNivel: string | undefined): boolean {
  const v = (rawNivel ?? "").trim().toLowerCase();
  return isApoioNivel(v) && config.pilotoNiveis.includes(v);
}

// ── token por assinante ───────────────────────────────────────────────────

export type PrefToken = string & { readonly __prefToken: unique symbol };

const PREF_TOKEN_HEX_LEN = 24;
const PREF_TOKEN_RE = new RegExp(`^[0-9a-f]{${PREF_TOKEN_HEX_LEN}}$`);

/** Nome do custom field do Kit que leva o token ao link do rodapé
 *  (`?t={{ subscriber.pref_token }}`), como `voto_token` na votação. */
export const KIT_PREF_TOKEN_FIELD = "pref_token";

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
 * Token determinístico (24 hex) para o link de preferências. Mesmo formato do
 * `polltoken` (`poll-token.ts::computePollToken`), com o domínio `apoiopref:`
 * no lugar de `polltoken:`: o mesmo segredo nunca produz o mesmo token para os
 * dois usos, então um link de voto encaminhado não abre a página de
 * preferências de ninguém.
 */
export async function computePrefToken(secret: string, email: string): Promise<PrefToken> {
  if (!secret) throw new Error("computePrefToken: segredo vazio.");
  const full = await hmacHex(secret, `apoiopref:${normalizeEmail(email)}`);
  return full.slice(0, PREF_TOKEN_HEX_LEN) as PrefToken;
}

export function isValidPrefTokenFormat(token: unknown): token is PrefToken {
  return typeof token === "string" && PREF_TOKEN_RE.test(token);
}

/** Tabela reversa token → e-mail. */
export function prefTokenKvKey(token: PrefToken): string {
  return `preftoken:${token}`;
}

/** Prefixo das escolhas gravadas — o que os syncs listam. */
export const APOIO_PREF_RECORD_PREFIX = "apoiopref:";

export async function prefRecordKvKey(email: string): Promise<string> {
  return `${APOIO_PREF_RECORD_PREFIX}${await prefEmailHash(email)}`;
}

/** Hash do e-mail normalizado — a identidade do registro de escolha. */
export async function prefEmailHash(email: string): Promise<string> {
  return sha256Hex(normalizeEmail(email));
}

/** Extrai o hash de uma chave `apoiopref:{hash}`; `null` se não for uma. */
export function hashFromPrefRecordKey(key: string): string | null {
  if (!key.startsWith(APOIO_PREF_RECORD_PREFIX)) return null;
  const hash = key.slice(APOIO_PREF_RECORD_PREFIX.length);
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

// ── o registro de escolha ─────────────────────────────────────────────────

export interface ApoioPrefRecord {
  /** E-mails que a pessoa NÃO quer receber. Guardar o opt-out (e não o
   *  opt-in) faz um e-mail novo do apoio chegar a todo mundo por padrão. */
  optouts: ApoioEmailKind[];
  updated_at: string;
}

/**
 * Pure: monta o registro a partir das caixas marcadas na página ("quero
 * receber"). O opt-out é tudo que ficou desmarcado. Valor desconhecido no
 * form é ignorado, nunca vira opt-out de algo que a página não mostrou.
 */
export function buildPrefRecord(receberKinds: readonly unknown[], now: Date): ApoioPrefRecord {
  const receber = new Set(receberKinds.filter(isApoioEmailKind));
  return {
    optouts: APOIO_EMAIL_KINDS.filter((k) => !receber.has(k)),
    updated_at: now.toISOString(),
  };
}

/**
 * Pure: lê o JSON gravado no KV. `null` quando o valor não é um registro
 * válido. O caller decide o que fazer (o loader dos syncs conta e avisa).
 * Kind desconhecido dentro de `optouts` (de uma versão futura) é descartado,
 * não invalida o registro inteiro.
 */
export function parsePrefRecord(raw: string | null): ApoioPrefRecord | null {
  if (raw === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const obj = data as { optouts?: unknown; updated_at?: unknown };
  if (!Array.isArray(obj.optouts) || typeof obj.updated_at !== "string") return null;
  const optouts = APOIO_EMAIL_KINDS.filter((k) => (obj.optouts as unknown[]).includes(k));
  return { optouts, updated_at: obj.updated_at };
}

// ── projeção nos syncs ────────────────────────────────────────────────────

/**
 * Pure (async só pelo hash): separa do conjunto desejado de uma tag quem
 * pediu para não receber aquele e-mail. `optOutHashes` são os hashes
 * (`prefEmailHash`) com opt-out para o kind do sync.
 */
export async function excludeOptedOut<T extends { email: string }>(
  members: readonly T[],
  optOutHashes: ReadonlySet<string>,
): Promise<{ kept: T[]; excluded: T[] }> {
  const kept: T[] = [];
  const excluded: T[] = [];
  for (const m of members) {
    (optOutHashes.has(await prefEmailHash(m.email)) ? excluded : kept).push(m);
  }
  return { kept, excluded };
}

/** Pure: contagem de opt-outs por e-mail — a medição pedida na issue (qual
 *  recompensa não serve a quem paga). */
export function countOptOutsByKind(records: readonly ApoioPrefRecord[]): Record<ApoioEmailKind, number> {
  const out = Object.fromEntries(APOIO_EMAIL_KINDS.map((k) => [k, 0])) as Record<ApoioEmailKind, number>;
  for (const r of records) for (const k of r.optouts) out[k]++;
  return out;
}
