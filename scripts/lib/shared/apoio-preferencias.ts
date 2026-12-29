/**
 * scripts/lib/shared/apoio-preferencias.ts (#14537, fatia 1)
 *
 * Núcleo PURO da central de preferências dos e-mails do apoio: quem apoia
 * escolhe quais e-mails de recompensa recebe (Retrospectiva do Mês, Claude em
 * Dia, Atualiza AI, Manual de Bolso e o convite da Hora Prática, a aula ao
 * vivo do mês). Decisão do editor no briefing 261201b:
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
import { markEmailDarkMode } from "./email-dark-mode.ts";
import { APOIADOR_HOST, APOIADOR_TOKEN_KIT_FIELD } from "./apoiador-token.ts";
import { normalizeEmail, sha256Hex } from "./voto-tema-core.ts";

// ── os e-mails cobertos ───────────────────────────────────────────────────

/** Ids estáveis dos e-mails que a pessoa pode deixar de receber. A edição
 *  diária entrou em 12/12/2026 (#15389, pedido do editor): o descadastro do
 *  Kit tira a pessoa de TODOS os broadcasts, inclusive os do apoio, então sem
 *  ela aqui quem apoia só pararia a diária perdendo a recompensa junto. A
 *  página só a mostra com `PREF_DIARIA_ATIVA = "1"` no Worker
 *  (`visibleApoioEmailKinds`), ligado depois que o segmento da diária passa a
 *  excluir a tag de opt-out. */
export const APOIO_EMAIL_KINDS = ["retrospectiva", "claude-semanal", "stack", "guia", "hora-pratica", "semanal", "diaria"] as const;
export type ApoioEmailKind = (typeof APOIO_EMAIL_KINDS)[number];

/** #17315 — e-mails que a pessoa só recebe se MARCAR (quem não escolheu nada
 *  não recebe). Todos os outros kinds são opt-out: chegam por padrão. */
export const APOIO_OPT_IN_KINDS: readonly ApoioEmailKind[] = ["semanal"];

export function isApoioOptInKind(kind: ApoioEmailKind): boolean {
  return APOIO_OPT_IN_KINDS.includes(kind);
}

export interface ApoioEmailKindInfo {
  /** Nome que a página mostra. */
  label: string;
  /** Linha curta do que é o e-mail, para a página. */
  descricao: string;
  /** Script de sync que projeta a audiência deste e-mail e lê o opt-out. */
  syncScript: string;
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
    // #14648: o aviso é o e-mail que leva o link mágico (`?t=`) do guia;
    // quem desmarca precisa saber que deixa de receber esse link.
    descricao: "O aviso do guia do mês, com o link que abre o guia. Desmarcando, você deixa de receber esse link.",
    // O aviso do guia sai pelo Kit desde a #14545 (`publish-manual-de-bolso-kit.ts
    // --publico guia`); o sync com `--publico guia` aplica o opt-out.
    syncScript: "scripts/sync-apoio-manual-de-bolso-tag-kit.ts",
  },
  // #14537 (pedido do editor, 02/12/2026): a PR #14635 deixou o convite da
  // aula ao vivo de fora; entra como kind próprio. Registro gravado antes
  // deste kind não o tem em `optouts`, então quem já escolheu segue
  // recebendo o convite (o default é receber).
  "hora-pratica": {
    label: "Hora Prática",
    descricao: "O convite da aula ao vivo do mês, com o link da sala. Desmarcando, você deixa de receber o convite.",
    // O convite sai pelo Kit (`publish-manual-de-bolso-kit.ts --publico
    // hora-pratica`); o sync com `--publico hora-pratica` aplica o opt-out.
    syncScript: "scripts/sync-apoio-manual-de-bolso-tag-kit.ts",
  },
  // #17315: opt-in, atrás de `apoio_preferencias.semanal.enabled`.
  semanal: {
    label: "Resumo semanal",
    descricao:
      "No domingo, o resumo da semana: os destaques mais clicados, o Use Melhor e o Radar. Só chega se você marcar. Para receber só o resumo, desmarque a edição diária.",
    syncScript: "scripts/sync-apoio-semanal-tag-kit.ts",
  },
  // #15389: a diária não sai por tag de audiência, sai para o segmento
  // `kit.diaria_exclusion_segment`. O sync projeta o INVERSO das outras: a tag
  // `apoio_preferencias.diaria.optout_tag` reúne quem pediu para não receber,
  // e o segmento a exclui (editado no painel do Kit, como o `frio`).
  diaria: {
    label: "Edição diária",
    descricao: "A newsletter de todo dia. Desmarcando, você para de receber a diária e continua recebendo os e-mails do apoio.",
    syncScript: "scripts/sync-apoio-diaria-optout-tag-kit.ts",
  },
};

export function isApoioEmailKind(v: unknown): v is ApoioEmailKind {
  return typeof v === "string" && (APOIO_EMAIL_KINDS as readonly string[]).includes(v);
}

/**
 * Pure: os kinds que a página mostra. A diária só aparece com a entrega já
 * respeitando a escolha (#15389): mostrá-la antes faria a pessoa desmarcar e
 * continuar recebendo. Kind escondido nunca vira opt-out no POST
 * (`buildPrefRecord` só considera os `mostrados`).
 */
export function visibleApoioEmailKinds(opts: { diariaAtiva: boolean; semanalAtiva?: boolean }): ApoioEmailKind[] {
  return APOIO_EMAIL_KINDS.filter(
    (k) => (k !== "diaria" || opts.diariaAtiva) && (k !== "semanal" || opts.semanalAtiva === true),
  );
}

/** Pure: lê a var `PREF_DIARIA_ATIVA` do Worker; só `"1"` liga. */
export function isPrefDiariaAtiva(raw: unknown): boolean {
  return raw === "1";
}

// ── config do piloto ──────────────────────────────────────────────────────

export interface ApoioPreferenciasConfig {
  /** `false` até a página estar no ar: os syncs não leem o store e o script
   *  dos tokens recusa `--push`. Ligar é a última etapa do rollout. */
  enabled: boolean;
  /** #15950: ativar só depois de conferir Worker/DNS e preencher os tokens. */
  paginaApoiador?: boolean;
  /** Níveis que recebem o link e podem gravar escolha. Ampliar o piloto =
   *  editar só esta lista. */
  pilotoNiveis: readonly ApoioNivel[];
  /** #15389: a edição diária na central. `enabled` liga o sync da tag de
   *  opt-out no Passo 3f do `brevo-diaria-run.ts`; só faz sentido com o
   *  segmento da diária já excluindo `optoutTag` (editado no painel do Kit). */
  diaria: { enabled: boolean; optoutTag: string };
  /** #17315: o resumo semanal de domingo (opt-in). `enabled` é a ÚNICA chave do
   *  recurso: mostra a caixa na página, liga o sync da tag `tag`, o envio e a
   *  retirada de quem não quer a diária da semanal de segunda dos frios. */
  semanal: { enabled: boolean; tag: string };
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
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      config: {
        enabled: false,
        pilotoNiveis: [],
        diaria: { enabled: false, optoutTag: DEFAULT_DIARIA_OPTOUT_TAG },
        semanal: { enabled: false, tag: DEFAULT_SEMANAL_TAG },
      },
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${CONFIG_PATH} precisa ser um objeto.` };
  }
  const obj = raw as {
    enabled?: unknown;
    piloto_niveis?: unknown;
    diaria?: unknown;
    semanal?: unknown;
    pagina_apoiador?: unknown;
  };
  if (obj.pagina_apoiador !== undefined && typeof obj.pagina_apoiador !== "boolean") {
    return { ok: false, reason: `${CONFIG_PATH}.pagina_apoiador precisa ser true ou false.` };
  }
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
  const diaria = resolveDiariaBlock(obj.diaria, enabled);
  if (!diaria.ok) return diaria;
  const semanal = resolveSemanalBlock(obj.semanal, diaria.value);
  if (!semanal.ok) return semanal;
  return {
    ok: true,
    config: {
      enabled, pilotoNiveis: niveis, diaria: diaria.value, semanal: semanal.value,
      ...(obj.pagina_apoiador !== undefined ? { paginaApoiador: obj.pagina_apoiador === true } : {}),
    },
  };
}

/** Tag do Kit que reúne quem não quer a diária (#15389). */
export const DEFAULT_DIARIA_OPTOUT_TAG = "optout-diaria";

function resolveDiariaBlock(
  raw: unknown,
  pilotoEnabled: boolean,
): { ok: true; value: { enabled: boolean; optoutTag: string } } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: { enabled: false, optoutTag: DEFAULT_DIARIA_OPTOUT_TAG } };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${CONFIG_PATH}.diaria precisa ser um objeto.` };
  }
  const d = raw as { enabled?: unknown; optout_tag?: unknown };
  if (d.enabled !== undefined && typeof d.enabled !== "boolean") {
    return { ok: false, reason: `${CONFIG_PATH}.diaria.enabled precisa ser true ou false.` };
  }
  if (d.optout_tag !== undefined && (typeof d.optout_tag !== "string" || !d.optout_tag.trim())) {
    return { ok: false, reason: `${CONFIG_PATH}.diaria.optout_tag precisa ser o nome de uma tag.` };
  }
  const enabled = d.enabled === true;
  // Ligar a diária sem o piloto não tem efeito (o sync não lê o store com o
  // piloto desligado) e esconde o engano: erro, nunca default.
  if (enabled && !pilotoEnabled) {
    return { ok: false, reason: `${CONFIG_PATH}.diaria.enabled = true com o piloto desligado (${CONFIG_PATH}.enabled = false).` };
  }
  const optoutTag = typeof d.optout_tag === "string" ? d.optout_tag.trim() : DEFAULT_DIARIA_OPTOUT_TAG;
  return { ok: true, value: { enabled, optoutTag } };
}

/** Tag do Kit que reúne quem marcou o resumo semanal (#17315). */
export const DEFAULT_SEMANAL_TAG = "apoio-semanal";

function resolveSemanalBlock(
  raw: unknown,
  diaria: { enabled: boolean; optoutTag: string },
): { ok: true; value: { enabled: boolean; tag: string } } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: { enabled: false, tag: DEFAULT_SEMANAL_TAG } };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: `${CONFIG_PATH}.semanal precisa ser um objeto.` };
  }
  const b = raw as { enabled?: unknown; tag?: unknown };
  if (b.enabled !== undefined && typeof b.enabled !== "boolean") {
    return { ok: false, reason: `${CONFIG_PATH}.semanal.enabled precisa ser true ou false.` };
  }
  if (b.tag !== undefined && (typeof b.tag !== "string" || !b.tag.trim())) {
    return { ok: false, reason: `${CONFIG_PATH}.semanal.tag precisa ser o nome de uma tag.` };
  }
  const tag = typeof b.tag === "string" ? b.tag.trim() : DEFAULT_SEMANAL_TAG;
  const enabled = b.enabled === true;
  // Sem a diária na central não existe "só a semanal".
  if (enabled && !diaria.enabled) {
    return { ok: false, reason: `${CONFIG_PATH}.semanal.enabled = true exige ${CONFIG_PATH}.diaria.enabled = true.` };
  }
  if (tag === diaria.optoutTag) {
    return { ok: false, reason: `${CONFIG_PATH}.semanal.tag não pode ser a tag de opt-out da diária (${tag}).` };
  }
  return { ok: true, value: { enabled, tag } };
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
export async function computePrefToken(secret: string, email: string, epoca = 0): Promise<PrefToken> {
  if (!secret) throw new Error("computePrefToken: segredo vazio.");
  const full = await hmacHex(secret, `apoiopref:${normalizeEmail(email)}${epoca ? `\u0000epoca:${epoca}` : ""}`);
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
  /** #17315: kinds opt-in que a pessoa marcou. Ausente = nenhum. */
  optins?: ApoioEmailKind[];
  updated_at: string;
}

/**
 * Pure: monta o registro a partir das caixas marcadas na página ("quero
 * receber"). O opt-out é o que a página MOSTROU e ficou desmarcado
 * (`mostrados`, o campo oculto do formulário; default: todos os kinds). Kind
 * que a página não mostrou (Worker antigo servindo a página, kind novo que
 * entrou depois) nunca vira opt-out: fica como estava em `anteriores`
 * (#14679 item 6). Valor desconhecido no form é ignorado.
 */
export function buildPrefRecord(
  receberKinds: readonly unknown[],
  now: Date,
  opts: {
    mostrados?: readonly unknown[];
    anteriores?: readonly ApoioEmailKind[];
    optinsAnteriores?: readonly ApoioEmailKind[];
  } = {},
): ApoioPrefRecord {
  const receber = new Set(receberKinds.filter(isApoioEmailKind));
  const mostrados = new Set(opts.mostrados === undefined ? APOIO_EMAIL_KINDS : opts.mostrados.filter(isApoioEmailKind));
  const anteriores = new Set(opts.anteriores ?? []);
  const optinsAnteriores = new Set(opts.optinsAnteriores ?? []);
  const optins = APOIO_OPT_IN_KINDS.filter((k) => (mostrados.has(k) ? receber.has(k) : optinsAnteriores.has(k)));
  return {
    optouts: APOIO_EMAIL_KINDS.filter(
      (k) => !isApoioOptInKind(k) && (mostrados.has(k) ? !receber.has(k) : anteriores.has(k)),
    ),
    ...(optins.length > 0 ? { optins } : {}),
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
  const obj = data as { optouts?: unknown; optins?: unknown; updated_at?: unknown };
  if (!Array.isArray(obj.optouts) || typeof obj.updated_at !== "string") return null;
  if (obj.optins !== undefined && !Array.isArray(obj.optins)) return null;
  const optouts = APOIO_EMAIL_KINDS.filter((k) => (obj.optouts as unknown[]).includes(k));
  const optins = APOIO_OPT_IN_KINDS.filter((k) => ((obj.optins as unknown[] | undefined) ?? []).includes(k));
  return { optouts, ...(optins.length > 0 ? { optins } : {}), updated_at: obj.updated_at };
}

/** Pure: as caixas que a página mostra DESMARCADAS para este registro (`null`
 *  = nunca escolheu): os opt-outs, mais todo opt-in que não foi marcado. */
export function caixasDesmarcadas(record: ApoioPrefRecord | null): ApoioEmailKind[] {
  return APOIO_EMAIL_KINDS.filter((k) =>
    isApoioOptInKind(k) ? !(record?.optins ?? []).includes(k) : (record?.optouts ?? []).includes(k),
  );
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

// ── a página e o link no rodapé (fatia 2) ─────────────────────────────────

/** Origem do Worker `diaria-artigos`, onde a página mora (mesmo host da
 *  votação de tema). */
export const APOIO_PREF_PAGE_ORIGIN = "https://especial.diar.ia.br";
export const APOIO_PREF_PAGE_PATH = "/preferencias";

/** Merge tag Liquid do Kit que leva o token ao link. Só quem está no piloto
 *  tem o custom field preenchido (`apoio-preferencias-tokens.ts`). */
export const KIT_PREF_TOKEN_MERGE_TAG = `{{ subscriber.${KIT_PREF_TOKEN_FIELD} }}`;

/** Marcador do bloco do rodapé (#16045). A detecção de "rodapé já presente"
 *  olha este comentário, nunca uma merge tag: outros trechos do e-mail (os
 *  links do gate) carregam `subscriber.*_token` sem ser o rodapé. */
export const APOIO_PREF_FOOTER_MARKER = "<!-- diaria-apoio-pref-footer -->";

/**
 * Pure: o parágrafo do rodapé com o link da página, dentro de um `{% if %}`
 * Liquid. O gate do piloto no e-mail é o próprio custom field: quem não está
 * no piloto não tem `pref_token`, e o bloco inteiro some para essa pessoa
 * (nada de link com `?t=` vazio). O mesmo broadcast vai para todos os níveis
 * da tag; na fase 1 só o Núcleo vê o link. Com `paginaApoiador`, prioriza o
 * token único de todos os níveis e mantém esse bloco antigo como fallback.
 */
export function buildApoioPrefFooterHtml(paginaApoiador = false): string {
  // O marcador entra logo depois do 1º `{% if %}`: o bloco continua começando
  // pelo Liquid e o comentário só existe para quem o vê (o if é por pessoa).
  const block = buildApoioPrefFooterBlock(paginaApoiador);
  const at = block.indexOf("%}") + 2;
  return `${block.slice(0, at)}${APOIO_PREF_FOOTER_MARKER}${block.slice(at)}`;
}

function buildApoioPrefFooterBlock(paginaApoiador: boolean): string {
  if (paginaApoiador) {
    // Um único ramo por destinatário. Sem o campo novo, conserva o link antigo;
    // sem nenhum campo, não emite URL vazia. Não usa o voto_token encaminhável.
    return `{% if subscriber.${APOIADOR_TOKEN_KIT_FIELD} != blank %}` +
      markEmailDarkMode(
        `<p style="margin:16px 0 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;font-size:13px;line-height:1.6;color:#171411;opacity:.7;">` +
        `<a href="${APOIADOR_HOST}/?t={{ subscriber.${APOIADOR_TOKEN_KIT_FIELD} }}" style="color:#00A0A0;text-decoration:underline;">Seus benefícios e preferências de e-mail</a>.` +
        `</p>`,
      ) + `{% else %}${buildApoioPrefFooterHtml()}{% endif %}`;
  }
  const href = `${APOIO_PREF_PAGE_ORIGIN}${APOIO_PREF_PAGE_PATH}?t=${KIT_PREF_TOKEN_MERGE_TAG}`;
  // #14537 (review da PR #14635): o bloco entra DEPOIS da passada de
  // `applyDarkModeClasses` dos renders (a Retrospectiva passa por ela dentro
  // de `draftToEmail`), então marca as próprias cores aqui. Sem isso, no Mail
  // do iOS em modo escuro o texto `#171411` ficaria escuro sobre o cartão
  // escurecido (#13525). Nos e-mails sem as regras `dm-*` a classe é inerte.
  // #14834: modo escuro desligado, a marcação é identidade.
  return markEmailDarkMode(
    `{% if subscriber.${KIT_PREF_TOKEN_FIELD} != blank %}` +
    `<p style="margin:16px 0 0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;font-size:13px;line-height:1.6;color:#171411;opacity:.7;">` +
    `Não quer receber algum destes e-mails do apoio? <a href="${href}" style="color:#00A0A0;text-decoration:underline;">Escolha quais e-mails você recebe</a>.` +
    `</p>{% endif %}`
  );
}

export type ApoioPrefFooterPlacement = "card" | "body" | "end" | "skipped";

/**
 * Pure: acrescenta o rodapé de preferências ao HTML de um e-mail do apoio.
 * Com o piloto desligado devolve o HTML intacto: nenhum e-mail muda antes do
 * rollout.
 *
 * Onde entra: os e-mails do apoio (Stack, Claude em Dia, Retrospectiva) são um
 * cartão (tabela interna de 600px) dentro de uma tabela externa de canvas. O
 * bloco vai no fim da célula do cartão, antes do último `</td>` que precede o
 * penúltimo `</table>`, para herdar o fundo do cartão. HTML sem essa forma (o
 * corpo livre do Manual de Bolso) recebe o bloco antes do `</body>`, ou no
 * fim. Nunca lança: o rodapé é acessório e não pode derrubar o envio. HTML
 * que já tem o bloco volta intacto (não duplica numa segunda passada).
 */
export function appendApoioPrefFooter(
  html: string,
  config: Pick<ApoioPreferenciasConfig, "enabled" | "paginaApoiador">,
): { html: string; placement: ApoioPrefFooterPlacement } {
  if (!config.enabled) return { html, placement: "skipped" };
  if (html.includes(APOIO_PREF_FOOTER_MARKER)) return { html, placement: "skipped" };
  const block = buildApoioPrefFooterHtml(config.paginaApoiador);
  const lastTable = html.lastIndexOf("</table>");
  const innerTable = lastTable > 0 ? html.lastIndexOf("</table>", lastTable - 1) : -1;
  if (innerTable > 0) {
    const cardCell = html.lastIndexOf("</td>", innerTable);
    if (cardCell > 0) {
      return { html: `${html.slice(0, cardCell)}${block}\n${html.slice(cardCell)}`, placement: "card" };
    }
  }
  const body = html.lastIndexOf("</body>");
  if (body >= 0) return { html: `${html.slice(0, body)}${block}\n${html.slice(body)}`, placement: "body" };
  return { html: `${html}\n${block}`, placement: "end" };
}

/** Pure: o `?t=` ainda é a merge tag crua (prévia do Kit, test send para quem
 *  não tem o campo)? Diagnóstico separado do token desconhecido. */
export function isUnsubstitutedPrefToken(raw: string): boolean {
  return raw.includes("{{") || raw.includes("}}") || raw.includes("subscriber.");
}

/** Pure: mascara o e-mail para a página confirmar de quem são as escolhas sem
 *  mostrar o endereço inteiro a quem abriu um link encaminhado. */
export function maskEmail(email: string): string {
  const [user, domain] = normalizeEmail(email).split("@");
  if (!user || !domain) return "***";
  const visible = user.slice(0, user.length > 2 ? 2 : 1);
  return `${visible}***@${domain}`;
}
