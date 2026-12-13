/**
 * scripts/lib/claude-semanal.ts (#14329)
 *
 * Miolo PURO do e-mail semanal "Claude na semana" (`/diaria-claude-semanal`):
 * atualizações oficiais do Claude da semana, escritas para quem ASSINA o
 * Claude (Pro/Max, apps web/desktop/mobile, Claude Code), com resumo + "como
 * usar" por item. Zero I/O: quem lê disco, feed e Kit são os CLIs
 * `claude-semanal-collect.ts`, `publish-claude-semanal-kit.ts` e
 * `sync-apoio-claude-semanal-tag-kit.ts`.
 *
 * Decisões do editor (27/11/2026, issue #14329):
 *   - Público: Conselho e Núcleo (#14544, decisão do editor de 30/11/2026; o
 *     nome público da recompensa é "Claude em Dia"). A audiência é CONFIG (`kit_claude_semanal.audience_niveis` +
 *     `audience_tag`), nunca constante de código. Trocar o público é editar o
 *     config e rodar o sync da tag.
 *   - Só fontes oficiais da Anthropic/Claude, nada de comunidade/terceiros
 *     (`isOfficialClaudeUrl`).
 *   - Nunca pula semana: volume baixo vira "ampliar a coleta", nunca "não
 *     enviar" (`evaluateClaudeSemanalVolume` não tem saída de pular).
 *   - Dedup próprio entre semanas, a partir dos registros de envio deste
 *     canal; `data/past-editions.md` não conta (aparecer na diária não impede
 *     o item de entrar aqui).
 *
 * Audiência por TAG do Kit e não por segmento, com recusa de tag vazia ou não
 * resolvida: racional em `shared/kit-apoio-tag.ts` (#6126, #6582).
 */
import { isApoioNivel, type ApoioNivel } from "./shared/apoio-nivel-types.ts";
import { resolveAudienceTagName, type TagNameResolution } from "./shared/kit-apoio-tag.ts";
import { COLORS } from "./shared/design-tokens.ts";
import {
  formatPlanoGratuitoSelo,
  hasPlanoGratuitoSeloLiteral,
  parsePlanoGratuitoSelo,
  planoGratuitoSeloProblems,
  planoGratuitoSeloPartes,
  type PlanoGratuitoSelo,
} from "./plano-gratuito-selo.ts";

// ── seções ────────────────────────────────────────────────────────────────

export const CLAUDE_SEMANAL_SECTIONS = [
  { id: "lancamentos", title: "Lançamentos" },
  { id: "dia-a-dia", title: "No dia a dia" },
  { id: "claude-code", title: "Claude Code" },
  { id: "aprenda", title: "Aprenda" },
] as const;

export type ClaudeSemanalSectionId = (typeof CLAUDE_SEMANAL_SECTIONS)[number]["id"];

export function isClaudeSemanalSectionId(v: unknown): v is ClaudeSemanalSectionId {
  return CLAUDE_SEMANAL_SECTIONS.some((s) => s.id === v);
}

/** Prefixo fixo do assunto: diz por que o e-mail chegou, fora da cadência diária. */
/** Nome da recompensa (Claude em Dia), o mesmo da central de preferências e dos níveis (#15390). */
export const CLAUDE_SEMANAL_SUBJECT_PREFIX = "Claude em Dia: ";
/** Mesmo teto do assunto do D1 (CLAUDE.md, #11254). */
export const CLAUDE_SEMANAL_SUBJECT_MAX_CHARS = 70;
export const CLAUDE_SEMANAL_TITLE_MAX_CHARS = 120;
export const CLAUDE_SEMANAL_RESUMO_MAX_CHARS = 480;
export const CLAUDE_SEMANAL_COMO_USAR_MAX_CHARS = 220;
export const CLAUDE_SEMANAL_INTRO_MAX_CHARS = 320;

/** Comando que cria/popula a tag — entra nas mensagens de erro dos guards. */
export const CLAUDE_SEMANAL_TAG_SYNC_COMMAND = "npx tsx scripts/sync-apoio-claude-semanal-tag-kit.ts --push";

/** Chave de `platform.config.json`. */
export const CLAUDE_SEMANAL_CONFIG_KEY = "kit_claude_semanal";

export class ClaudeSemanalGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeSemanalGuardError";
  }
}

/**
 * Um broadcast PODE existir no Kit (criação sem confirmação, cancelamento sem
 * confirmação, registro não gravado). `cancelled` = o cancelamento automático
 * foi CONFERIDO (nada saiu).
 */
export class ClaudeSemanalIncidentError extends Error {
  constructor(
    message: string,
    readonly broadcastId?: number,
    readonly cancelled = false,
  ) {
    super(message);
    this.name = "ClaudeSemanalIncidentError";
  }
}

// ── config ────────────────────────────────────────────────────────────────

export interface ClaudeSemanalSource {
  name: string;
  url: string;
  /** `rss`: o collect lê o feed. `page`: página HTML que a skill lê (WebFetch) e mescla com `--merge`. */
  kind: "rss" | "page";
  /** Seção mais provável dos itens desta fonte — só uma dica ao writer. */
  section_hint?: ClaudeSemanalSectionId;
  /**
   * Só `rss`: página oficial que cobre o que o feed não cobrir (feed que não
   * alcança o início da janela, ou cortado pelo teto de itens). Ausente = a
   * própria `url` do feed vai para `pages_to_fetch`.
   */
  coverage_page?: string;
}

/** Forma crua de `platform.config.json` → `kit_claude_semanal`. */
export interface KitClaudeSemanalRawConfig {
  audience_tag?: unknown;
  audience_niveis?: unknown;
  send_weekday?: unknown;
  send_time_brt?: unknown;
  min_items?: unknown;
  max_items?: unknown;
  preview_text?: unknown;
  footer_note?: unknown;
  sources?: unknown;
}

export interface ClaudeSemanalConfig {
  audienceTag: string;
  audienceNiveis: readonly ApoioNivel[];
  /** 0 = domingo … 6 = sábado (convenção de `Date.getUTCDay`). */
  sendWeekday: number;
  /** "HH:MM" em BRT (UTC−3 fixo, sem horário de verão). */
  sendTimeBrt: string;
  minItems: number;
  maxItems: number;
  previewText: string | null;
  footerNote: string | null;
  sources: readonly ClaudeSemanalSource[];
}

export type ClaudeSemanalConfigResolution = { ok: true; config: ClaudeSemanalConfig } | { ok: false; reason: string };

export function resolveClaudeSemanalTagName(raw: KitClaudeSemanalRawConfig | null | undefined): TagNameResolution {
  return resolveAudienceTagName(raw?.audience_tag, `${CLAUDE_SEMANAL_CONFIG_KEY}.audience_tag`);
}

/**
 * Pure: valida o bloco de config inteiro. Nenhum campo de AUDIÊNCIA tem
 * default: sem tag ou sem níveis, recusa (o modo de falha destes canais é
 * mandar para a base inteira, #6126). Os campos de cadência e volume têm os
 * defaults da issue (domingo 08:00 BRT, 8 a 15 itens).
 *
 * @pure
 */
export function resolveClaudeSemanalConfig(
  raw: KitClaudeSemanalRawConfig | null | undefined,
): ClaudeSemanalConfigResolution {
  const k = CLAUDE_SEMANAL_CONFIG_KEY;
  if (!raw || typeof raw !== "object") {
    return { ok: false, reason: `platform.config.json: chave ${k} ausente.` };
  }
  const tag = resolveClaudeSemanalTagName(raw);
  if (!tag.ok) return tag;

  if (!Array.isArray(raw.audience_niveis) || raw.audience_niveis.length === 0) {
    return {
      ok: false,
      reason: `platform.config.json: ${k}.audience_niveis ausente ou vazio. Sem níveis não há como projetar a tag; recusando em vez de supor um público.`,
    };
  }
  const niveis: ApoioNivel[] = [];
  for (const n of raw.audience_niveis) {
    const v = typeof n === "string" ? n.trim().toLowerCase() : "";
    if (!isApoioNivel(v)) {
      return { ok: false, reason: `${k}.audience_niveis tem valor inválido: ${JSON.stringify(n)} (use amigo/apoiador/mantenedor/patrono).` };
    }
    if (!niveis.includes(v)) niveis.push(v);
  }

  const sendWeekday = raw.send_weekday === undefined ? 0 : raw.send_weekday;
  if (typeof sendWeekday !== "number" || !Number.isInteger(sendWeekday) || sendWeekday < 0 || sendWeekday > 6) {
    return { ok: false, reason: `${k}.send_weekday inválido: ${JSON.stringify(raw.send_weekday)} (0 = domingo … 6 = sábado).` };
  }
  const sendTimeBrt = raw.send_time_brt === undefined ? "08:00" : raw.send_time_brt;
  if (typeof sendTimeBrt !== "string" || !parseHhMm(sendTimeBrt)) {
    return { ok: false, reason: `${k}.send_time_brt inválido: ${JSON.stringify(raw.send_time_brt)} (esperado "HH:MM").` };
  }
  const minItems = raw.min_items === undefined ? 8 : raw.min_items;
  const maxItems = raw.max_items === undefined ? 15 : raw.max_items;
  if (
    typeof minItems !== "number" ||
    typeof maxItems !== "number" ||
    !Number.isInteger(minItems) ||
    !Number.isInteger(maxItems) ||
    minItems < 1 ||
    maxItems < minItems
  ) {
    return { ok: false, reason: `${k}.min_items/max_items inválidos: ${JSON.stringify(raw.min_items)}/${JSON.stringify(raw.max_items)}.` };
  }

  const sources: ClaudeSemanalSource[] = [];
  if (raw.sources !== undefined) {
    if (!Array.isArray(raw.sources)) return { ok: false, reason: `${k}.sources precisa ser uma lista.` };
    for (const s of raw.sources) {
      const src = s as Partial<ClaudeSemanalSource> | null;
      if (
        !src ||
        typeof src.name !== "string" ||
        typeof src.url !== "string" ||
        (src.kind !== "rss" && src.kind !== "page")
      ) {
        return { ok: false, reason: `${k}.sources tem entrada inválida: ${JSON.stringify(s)}.` };
      }
      if (!isOfficialClaudeUrl(src.url)) {
        return { ok: false, reason: `${k}.sources: "${src.name}" (${src.url}) não é fonte oficial da Anthropic/Claude.` };
      }
      if (src.section_hint !== undefined && !isClaudeSemanalSectionId(src.section_hint)) {
        return { ok: false, reason: `${k}.sources: section_hint inválido em "${src.name}".` };
      }
      if (src.coverage_page !== undefined && (typeof src.coverage_page !== "string" || !isOfficialClaudeUrl(src.coverage_page))) {
        return { ok: false, reason: `${k}.sources: coverage_page de "${src.name}" não é página oficial.` };
      }
      sources.push({
        name: src.name,
        url: src.url,
        kind: src.kind,
        ...(src.section_hint ? { section_hint: src.section_hint } : {}),
        ...(src.coverage_page ? { coverage_page: src.coverage_page } : {}),
      });
    }
  }

  const optText = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    ok: true,
    config: {
      audienceTag: tag.tagName,
      audienceNiveis: niveis,
      sendWeekday,
      sendTimeBrt,
      minItems,
      maxItems,
      previewText: optText(raw.preview_text),
      footerNote: optText(raw.footer_note),
      sources,
    },
  };
}

function parseHhMm(s: string): { h: number; m: number } | null {
  const m = /^(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return { h, m: min };
}

// ── semana ────────────────────────────────────────────────────────────────

const DAY_MS = 86_400_000;
/** BRT = UTC−3 fixo (o Brasil não tem horário de verão desde 2019). */
const BRT_OFFSET_H = 3;

export interface ClaudeSemanalWeek {
  /** AAMMDD do dia do envio — é a chave da semana (`data/claude-semanal/{week}/`). */
  week: string;
  /** Início da janela de coleta, em ISO UTC (ver `resolveClaudeSemanalWeek`). */
  windowStart: string;
  /** De onde veio o início da janela. */
  windowAnchor: "coleta-do-ultimo-envio" | "ultimo-envio-menos-7d" | "sem-envio-anterior";
  /** Fim (exclusivo) da janela: meia-noite BRT da sexta para o sábado véspera do envio (fim da sexta, envio − 2 dias), em ISO UTC (#14844). */
  windowEnd: string;
  /** 1º e último dia da janela de COLETA, AAAA-MM-DD. `lastDay` é a sexta (envio − 2 dias), último dia também da semana exibida. */
  firstDay: string;
  lastDay: string;
  /** 1º dia da semana EXIBIDA no e-mail: o sábado (envio − 8 dias), #14844; a coleta pode começar antes. */
  displayFirstDay: string;
  /**
   * Coleta do último envio feita ANTES do fim da janela dele (na sexta, antes
   * das 23:59 BRT), em ISO UTC; null quando ela foi feita depois (ou não há
   * âncora). Item publicado depois desse instante não foi lido naquela coleta,
   * e por isso é exibível nesta semana mesmo com o dia BRT antes de
   * `displayFirstDay` (#14902): sem isso, o item da sexta publicado depois da
   * coleta de sexta não saía em nenhum e-mail.
   */
  displayFrom: string | null;
  /** Semana do último envio `sent` anterior a esta (a que ancora a janela), ou null. */
  lastSentWeek: string | null;
  /** A semana imediatamente anterior (envio − 7 dias) tem registro `sent`? */
  previousWeekSent: boolean;
}

/** Recuo da janela de coleta quando não há nenhum envio `sent` anterior. */
export const CLAUDE_SEMANAL_MIN_LOOKBACK_DAYS = 14;

/** Folga da janela antes da âncora da coleta anterior (o dedup multi-chave cobre a sobreposição). */
export const CLAUDE_SEMANAL_WINDOW_OVERLAP_HOURS = 48;

/**
 * A semana do e-mail vai de sábado até a sexta anterior ao envio de domingo
 * (#14844): último dia = envio − 2 dias, primeiro = envio − 8 dias. Item do
 * sábado/domingo do envio entra na semana seguinte.
 */
export const CLAUDE_SEMANAL_WEEK_LAST_DAY_BEFORE_SEND = 2;
export const CLAUDE_SEMANAL_WEEK_FIRST_DAY_BEFORE_SEND = 8;

/** Fim (exclusivo) da janela de coleta de um envio: meia-noite BRT do dia seguinte à sexta (#14844). */
function claudeSemanalWindowEndMs(sendDayUtcMidnight: number): number {
  return sendDayUtcMidnight - (CLAUDE_SEMANAL_WEEK_LAST_DAY_BEFORE_SEND - 1) * DAY_MS + BRT_OFFSET_H * 3_600_000;
}

function parseAammdd(s: string): { y: number; mo: number; d: number } | null {
  if (!/^\d{6}$/.test(s)) return null;
  const y = 2000 + Number(s.slice(0, 2));
  const mo = Number(s.slice(2, 4));
  const d = Number(s.slice(4, 6));
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return { y, mo, d };
}

function isoDay(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function toAammdd(t: number): string {
  const d = new Date(t);
  return `${String(d.getUTCFullYear()).slice(2)}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Pure: a semana de um envio. `week` tem de cair no dia da semana configurado
 * (default domingo): uma data fora dele é quase sempre erro de digitação, e
 * uma semana com chave errada quebraria o dedup entre semanas.
 *
 * Janela de coleta: começa em
 *   min(`feedsFetchedAt` da coleta da última semana `sent`, fim da janela
 *   daquela semana) − `CLAUDE_SEMANAL_WINDOW_OVERLAP_HOURS` (48h)
 * e vai até o fim da sexta anterior ao envio (envio − 2 dias, 23:59 BRT,
 * #14844). Sem `feedsFetchedAt` legível: dia do
 * último envio − 7 dias − 48h. Sem nenhum envio anterior: envio − 14 dias.
 *
 * Por quê (reviews do #14353):
 *   - recuar sempre 14 dias relia a semana enviada, e o dedup dependia de a
 *     URL vir idêntica; ancorar na coleta anterior tira essa sobreposição
 *     grande, e depois de semanas perdidas a janela recua até a última coleta
 *     enviada;
 *   - `feedsFetchedAt` (e não `collectedAt`): um `--merge` tardio atualiza o
 *     `collectedAt` sem reler os feeds, e moveria a âncora para depois de
 *     itens que ninguém viu;
 *   - o `min` com o fim da janela da semana anterior cobre a coleta feita
 *     depois da sexta (no sábado, no domingo ou atrasada na segunda, `late`):
 *     item publicado depois da sexta ficou FORA da janela daquela semana
 *     mesmo tendo sido lido (#14844);
 *   - as 48h de folga cobrem item datado antes da coleta mas publicado
 *     depois, e item datado só pelo dia. A sobreposição é segura porque o
 *     dedup casa por várias chaves (`claudeSemanalDedupKeys`), não só a URL.
 *
 * `sentWeeks`: semanas com registro `sent` (de `sentUrlsFromRecords`).
 * `feedsFetchedAtOf`: `feedsFetchedAt` da coleta de uma semana, ou null.
 *
 * @pure
 */
export function resolveClaudeSemanalWeek(
  week: string,
  sendWeekday: number,
  sentWeeks: readonly string[] = [],
  feedsFetchedAtOf: (week: string) => string | null = () => null,
): ClaudeSemanalWeek {
  const p = parseAammdd(week);
  if (!p) throw new ClaudeSemanalGuardError(`semana inválida: ${JSON.stringify(week)} (esperado AAMMDD do dia do envio).`);
  const day = Date.UTC(p.y, p.mo - 1, p.d);
  if (new Date(day).getUTCDay() !== sendWeekday) {
    throw new ClaudeSemanalGuardError(
      `${week} não cai no dia de envio configurado (send_weekday ${sendWeekday}, 0 = domingo). Passe a data do envio.`,
    );
  }
  // AAMMDD ordena como data no mesmo século.
  const earlier = sentWeeks.filter((w) => w < week && parseAammdd(w)).sort();
  const lastSentWeek = earlier.length > 0 ? earlier[earlier.length - 1] : null;
  const previousWeek = toAammdd(day - 7 * DAY_MS);
  const endMs = claudeSemanalWindowEndMs(day);
  let startMs: number;
  let windowAnchor: ClaudeSemanalWeek["windowAnchor"];
  let displayFromMs: number | null = null;
  const overlapMs = CLAUDE_SEMANAL_WINDOW_OVERLAP_HOURS * 3_600_000;
  if (lastSentWeek) {
    const ls = parseAammdd(lastSentWeek)!;
    const lastSentDay = Date.UTC(ls.y, ls.mo - 1, ls.d);
    const lastSentWindowEnd = claudeSemanalWindowEndMs(lastSentDay);
    const fetched = feedsFetchedAtOf(lastSentWeek);
    const t = fetched ? Date.parse(fetched) : NaN;
    if (!Number.isNaN(t) && t < endMs) {
      startMs = Math.min(t, lastSentWindowEnd) - overlapMs;
      windowAnchor = "coleta-do-ultimo-envio";
      // #14902: coleta anterior feita antes do fim da sexta dela.
      if (t < lastSentWindowEnd) displayFromMs = t;
    } else {
      startMs = lastSentDay - 7 * DAY_MS + BRT_OFFSET_H * 3_600_000 - overlapMs;
      windowAnchor = "ultimo-envio-menos-7d";
    }
  } else {
    startMs = day - CLAUDE_SEMANAL_MIN_LOOKBACK_DAYS * DAY_MS + BRT_OFFSET_H * 3_600_000;
    windowAnchor = "sem-envio-anterior";
  }
  return {
    week,
    windowStart: new Date(startMs).toISOString(),
    windowAnchor,
    windowEnd: new Date(endMs).toISOString(),
    firstDay: isoDay(startMs - BRT_OFFSET_H * 3_600_000),
    lastDay: isoDay(day - CLAUDE_SEMANAL_WEEK_LAST_DAY_BEFORE_SEND * DAY_MS),
    displayFirstDay: isoDay(day - CLAUDE_SEMANAL_WEEK_FIRST_DAY_BEFORE_SEND * DAY_MS),
    displayFrom: displayFromMs === null ? null : new Date(displayFromMs).toISOString(),
    lastSentWeek,
    previousWeekSent: sentWeeks.includes(previousWeek),
  };
}

/**
 * Pure: aviso para o banner — semana anterior sem envio `sent` (a janela
 * recua até a coleta do último envio, ou 14 dias), ou coleta do último envio
 * ilegível (a janela recuou para o dia do envio − 7, e o dedup pode ter de
 * barrar repetições da semana anterior).
 *
 * @pure
 */
export function claudeSemanalWindowBanner(w: ClaudeSemanalWeek): string | null {
  const parts: string[] = [];
  if (!w.previousWeekSent) {
    const desde = w.lastSentWeek ? `desde a coleta do último envio (${w.lastSentWeek})` : "sem nenhum envio anterior registrado";
    parts.push(`a semana anterior não tem envio registrado (sent) — coleta ${desde}, de ${w.firstDay} a ${w.lastDay}.`);
  }
  if (w.windowAnchor === "ultimo-envio-menos-7d") {
    parts.push(
      `a coleta do último envio (${w.lastSentWeek}) não tem feedsFetchedAt legível — janela recuada para ${w.firstDay}; ` +
        "confira na prévia se algum item já saiu.",
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

/**
 * Pure: semana default quando o editor não passa data — o próximo dia de envio
 * a partir de hoje (BRT), hoje incluído.
 *
 * @pure
 */
export function defaultClaudeSemanalWeek(now: Date, sendWeekday: number): string {
  const brt = new Date(now.getTime() - BRT_OFFSET_H * 3_600_000);
  const today = Date.UTC(brt.getUTCFullYear(), brt.getUTCMonth(), brt.getUTCDate());
  const delta = (sendWeekday - new Date(today).getUTCDay() + 7) % 7;
  return toAammdd(today + delta * DAY_MS);
}

/**
 * Pure: o instante configurado do envio (epoch ms), o horário BRT no dia da
 * semana, sem o ajuste de atraso de `resolveClaudeSemanalSendAt`. Usado também
 * pela checagem de folga do pacote (#15428).
 *
 * @pure
 */
export function claudeSemanalConfiguredSendMs(week: string, sendTimeBrt: string): number {
  const p = parseAammdd(week);
  const hm = parseHhMm(sendTimeBrt);
  if (!p || !hm) throw new ClaudeSemanalGuardError(`semana/horário inválidos: ${week} ${sendTimeBrt}`);
  return Date.UTC(p.y, p.mo - 1, p.d, hm.h + BRT_OFFSET_H, hm.m);
}

/** Antecedência mínima do `send_at` sobre o momento da criação (o Kit exige futuro). */
export const CLAUDE_SEMANAL_MIN_LEAD_MIN = 10;

/**
 * Pure: instante do envio. Horário configurado no dia da semana; se ele já
 * passou (a skill rodou atrasada), agenda para daqui a
 * `CLAUDE_SEMANAL_MIN_LEAD_MIN` minutos e marca `late`. Nunca devolve "não
 * envia": a semana não é pulada (decisão do editor, #14329).
 *
 * @pure
 */
export function resolveClaudeSemanalSendAt(
  week: string,
  sendTimeBrt: string,
  now: Date,
): { sendAt: string; late: boolean } {
  const configured = claudeSemanalConfiguredSendMs(week, sendTimeBrt);
  const earliest = now.getTime() + CLAUDE_SEMANAL_MIN_LEAD_MIN * 60_000;
  if (configured >= earliest) return { sendAt: new Date(configured).toISOString(), late: false };
  return { sendAt: new Date(Math.ceil(earliest / 60_000) * 60_000).toISOString(), late: true };
}

// ── URL: normalização e fonte oficial ─────────────────────────────────────

const OFFICIAL_REGISTRABLE = ["anthropic.com", "claude.com", "claude.ai"] as const;

/**
 * Pure: só fonte oficial da Anthropic/Claude (decisão do editor, 27/11/2026:
 * sem comunidade nem terceiros). Domínios `anthropic.com`, `claude.com`,
 * `claude.ai` e subdomínios (docs, support, code, platform, academy), mais o
 * GitHub da organização `anthropics` (releases do Claude Code). Só https.
 * `claude.ai/share/…` e `claude.ai/public/…` (conversas e artefatos de
 * usuários) ficam de fora.
 *
 * @pure
 */
export function isOfficialClaudeUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  // Conversa e artefato compartilhados em claude.ai são conteúdo de USUÁRIO
  // (terceiro), não página da Anthropic.
  if ((host === "claude.ai" || host.endsWith(".claude.ai")) && /^\/(share|public)(\/|$)/i.test(u.pathname)) return false;
  if (OFFICIAL_REGISTRABLE.some((d) => host === d || host.endsWith(`.${d}`))) return true;
  if (host === "github.com") return /^\/anthropics\/[^/]+/i.test(u.pathname);
  return false;
}

/**
 * Pure: chave de dedup — host minúsculo sem `www.`, sem parâmetros
 * `utm_*`/`ref`, sem barra final. URL inválida volta aparada (o dedup ainda
 * casa a string igual).
 *
 * O FRAGMENTO FICA na chave, de propósito: as páginas de release notes (apps,
 * plataforma) têm uma URL só para todas as entradas, e cada entrada entra no
 * e-mail como `{página}#{âncora ou AAAA-MM-DD}`. Sem o fragmento, a 1ª semana
 * que mandasse uma entrada da página marcaria a página inteira como "já
 * enviada", e nenhuma entrada nova dela passaria mais.
 *
 * @pure
 */
export function normalizeClaudeSemanalUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return url.trim();
  }
  for (const k of [...u.searchParams.keys()]) {
    if (/^utm_/i.test(k) || k === "ref") u.searchParams.delete(k);
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const path = u.pathname.replace(/\/+$/, "");
  const q = u.searchParams.toString();
  const hash = u.hash.length > 1 ? u.hash : "";
  return `${u.protocol}//${host}${path}${q ? `?${q}` : ""}${hash}`;
}

// ── dedup entre semanas ───────────────────────────────────────────────────

/** Item como fica no registro de envio da semana. */
export interface ClaudeSemanalSentItem {
  url: string;
  title: string;
  section: ClaudeSemanalSectionId;
  /** Do candidato de mesma URL, quando houver: alimenta as chaves de dedup que não dependem da URL. */
  published_at?: string;
  source_title?: string;
}

/** Item que o dedup sabe chavear: candidato, item do rascunho ou item enviado. */
export interface ClaudeSemanalDedupSubject {
  url: string;
  title?: string;
  source_title?: string;
  published_at?: string | null;
}

/** Pure: título normalizado (minúsculas, sem acento nem pontuação, espaços colapsados). */
export function normalizeClaudeSemanalTitle(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Título curto demais (ou só versão) não vira chave: colidiria entre itens
 * diferentes, e um título genérico ("Release notes", "Novidades do app")
 * bloquearia todo item futuro com o mesmo título.
 */
export const TITLE_KEY_MIN_CHARS = 24;

const DATE_WORDS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
  "fev", "abr", "mai", "ago", "set", "out", "dez",
  "de", "of", "the", "th", "st", "nd", "rd",
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
  "segunda", "terca", "quarta", "quinta", "sexta", "sabado", "domingo", "feira",
]);

/**
 * Pure: o título (já normalizado) é só uma data — "november 20 2026",
 * "20 de novembro de 2026", "2026 11 20"? Entradas de release notes costumam
 * ter a data como título, e ela se repete entre itens diferentes.
 *
 * @pure
 */
export function isDateOnlyTitle(normalized: string): boolean {
  const words = normalized.split(" ").filter(Boolean);
  if (words.length === 0) return true;
  return words.every((w) => /^\d+(st|nd|rd|th)?$/.test(w) || DATE_WORDS.has(w));
}

/** Pure: chave `title:` de um título, ou null quando ele não serve de chave. */
export function claudeSemanalTitleKey(title: string | undefined): string | null {
  const n = title ? normalizeClaudeSemanalTitle(title) : "";
  if (n.length < TITLE_KEY_MIN_CHARS || isDateOnlyTitle(n)) return null;
  return `title:${n}`;
}

const RELEASE_PATH_RE = /(release-notes|changelog|\/releases(\/|$))/i;

function isClaudeCodeUrl(u: URL): boolean {
  const host = u.hostname.toLowerCase();
  return host === "code.claude.com" || (host === "github.com" && /^\/anthropics\/claude-code(\/|$)/i.test(u.pathname));
}

/**
 * Pure (#14845): a URL é uma página de changelog/release notes do Claude
 * (`claude.com/changelog`, que desde 12/12/2026 também recebe o redirect das
 * antigas release notes dos apps em `support.claude.com` (#15402), as da
 * plataforma em `docs.claude.com`/`platform.claude.com`…)? Essas páginas
 * só servem para DESCOBRIR o que saiu: cada novidade entra no e-mail com o
 * link da página própria dela (post do blog, artigo da central de ajuda,
 * página de docs), nunca com o link do changelog.
 *
 * O Claude Code fica de fora, como antes: o release do GitHub
 * (`anthropics/claude-code`) e o changelog de `code.claude.com` são a página
 * da versão, e um item por mudança aponta para ela (writer, seção
 * `claude-code`). Também ficam de fora as release notes de Claude Code
 * hospedadas em outro host (`/claude-code` no caminho). GitHub de outros
 * repositórios não entra nesta regra: não é página do Claude.
 *
 * @pure
 */
export function isClaudeChangelogUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (!OFFICIAL_REGISTRABLE.some((d) => host === d || host.endsWith(`.${d}`))) return false;
  if (isClaudeCodeUrl(u) || /\/claude-code(\/|$|-)/i.test(u.pathname)) return false;
  return RELEASE_PATH_RE.test(u.pathname);
}

export interface ClaudeSemanalChangelogToResolve {
  url: string;
  title: string;
  published_at: string;
  source: string;
}

/**
 * Pure (#14845): candidatos cuja URL é página de changelog/release notes do
 * Claude. A skill lê cada entrada, acha a página oficial de CADA novidade
 * dela e mescla a novidade com essa URL; o rascunho que usar o link do
 * changelog é recusado (`claudeSemanalDraftProblems`).
 *
 * @pure
 */
export function changelogCandidatesToResolve(
  candidates: readonly ClaudeSemanalCandidate[],
): ClaudeSemanalChangelogToResolve[] {
  return candidates
    .filter((c) => isClaudeChangelogUrl(c.url))
    .map((c) => ({ url: c.url, title: c.title, published_at: c.published_at, source: c.source }));
}

/** Pure: versão do Claude Code (`2.1.43`) no título ou na URL (`v2.1.43`, `#2-1-43`), ou null. */
export function claudeCodeVersion(text: string): string | null {
  const m = /(?<![\d.\-])v?(\d{1,2})[.\-](\d{1,3})[.\-](\d{1,4})(?![\d.\-])/.exec(text);
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : null;
}

/**
 * Pure: todas as chaves de dedup de um item. A 1ª é a URL normalizada; as
 * demais existem porque a URL de um mesmo item pode vir diferente de uma
 * semana para outra (review do #14353):
 *   - `title:` título normalizado (o do texto e o da fonte), se tiver
 *     `TITLE_KEY_MIN_CHARS`+ caracteres e não for só uma data;
 *   - `ver:` versão do Claude Code (`2.1.43`) no título ou na URL, para URL do
 *     Claude Code (release do GitHub × página do changelog);
 *   - `page:` página de release notes/changelog SEM fragmento + dia de
 *     `published_at` (âncora × `#AAAA-MM-DD` da mesma entrada).
 *
 * @pure
 */
export function claudeSemanalDedupKeys(item: ClaudeSemanalDedupSubject): string[] {
  const keys = [normalizeClaudeSemanalUrl(item.url)];
  for (const t of [item.title, item.source_title]) {
    const k = claudeSemanalTitleKey(t);
    if (k) keys.push(k);
  }
  let u: URL | null = null;
  try {
    u = new URL(item.url);
  } catch {
    u = null;
  }
  if (u) {
    if (isClaudeCodeUrl(u)) {
      const v = claudeCodeVersion(`${u.pathname}${u.hash}`) ?? (item.source_title ? claudeCodeVersion(item.source_title) : null) ?? (item.title ? claudeCodeVersion(item.title) : null);
      if (v) keys.push(`ver:claude-code:${v}`);
    }
    const day = item.published_at && !Number.isNaN(Date.parse(item.published_at)) ? new Date(item.published_at).toISOString().slice(0, 10) : null;
    if (day && RELEASE_PATH_RE.test(u.pathname)) {
      keys.push(`page:${normalizeClaudeSemanalUrl(`${u.origin}${u.pathname}${u.search}`)}|${day}`);
    }
  }
  return [...new Set(keys)];
}

/** Pure: semana em que o item já saiu (por QUALQUER chave), ou undefined. */
export function findAlreadySent(sent: ReadonlyMap<string, string>, item: ClaudeSemanalDedupSubject): string | undefined {
  for (const k of claudeSemanalDedupKeys(item)) {
    const w = sent.get(k);
    if (w !== undefined) return w;
  }
  return undefined;
}

/**
 * Pure: chaves de dedup (`claudeSemanalDedupKeys`: URL normalizada, título,
 * versão do Claude Code, página de release + dia) dos itens já ENVIADOS em
 * outras semanas, lidas dos registros `claude-semanal-published.json`, → semana.
 * Consultar com `findAlreadySent`. Conta o registro `sent` e também os itens de
 * um `pending`/`cancel-failed` (gravados antes do POST): sem confirmação, o
 * broadcast pode ter saído, então esses itens contam como possivelmente
 * enviados. A própria semana fica de fora, para que um `--force` da mesma
 * semana não recuse os próprios itens.
 *
 * Registro ilegível ou de forma desconhecida é IGNORADO aqui, mas listado em
 * `unreadable` para o caller avisar: o pior caso é um item repetido, e o
 * editor vê a prévia antes do envio. Semana `pending`/`cancel-failed` sai em
 * `skipped`, para o mesmo aviso.
 *
 * Itens de um envio anterior que um `--force` sobrescreveu continuam valendo:
 * o registro novo os guarda em `previousItems`, e um `pending`/`cancel-failed`
 * guarda o registro anterior inteiro em `previous` (texto) — os dois são lidos
 * aqui. Sem isso, um `--force` apagaria do dedup o que já saiu.
 *
 * `sentWeeks` lista as semanas `sent` (todas, inclusive a atual) e ancora a
 * janela de coleta (`resolveClaudeSemanalWeek`).
 *
 * @pure
 */
export function sentUrlsFromRecords(
  records: readonly { week: string; raw: unknown }[],
  currentWeek: string,
): { sent: Map<string, string>; unreadable: string[]; skipped: string[]; sentWeeks: string[] } {
  const sent = new Map<string, string>();
  const unreadable: string[] = [];
  const skipped: string[] = [];
  const sentWeeks: string[] = [];
  const addItems = (items: unknown, week: string) => {
    if (!Array.isArray(items)) return;
    for (const it of items) {
      const x = it as { url?: unknown; title?: unknown; source_title?: unknown; published_at?: unknown } | null;
      if (typeof x?.url !== "string" || !x.url.trim()) continue;
      const str = (v: unknown) => (typeof v === "string" ? v : undefined);
      for (const k of claudeSemanalDedupKeys({ url: x.url, title: str(x.title), source_title: str(x.source_title), published_at: str(x.published_at) })) {
        if (!sent.has(k)) sent.set(k, week);
      }
    }
  };
  const addPreviousRaw = (previous: unknown, week: string) => {
    if (typeof previous !== "string") return;
    try {
      const p = JSON.parse(previous) as { status?: unknown; items?: unknown; previousItems?: unknown; previous?: unknown };
      if (p?.status === "sent") {
        addItems(p.items, week);
        addItems(p.previousItems, week);
      } else {
        addPreviousRaw(p?.previous, week);
      }
    } catch {
      /* registro anterior ilegível: nada a somar */
    }
  };
  for (const { week, raw } of records) {
    const r = raw as { status?: unknown; items?: unknown; previousItems?: unknown; previous?: unknown } | null;
    if (!r || typeof r !== "object") {
      if (week !== currentWeek) unreadable.push(week);
      continue;
    }
    if (r.status === "sent") {
      if (!Array.isArray(r.items)) {
        if (week !== currentWeek) unreadable.push(week);
        continue;
      }
      sentWeeks.push(week);
      if (week === currentWeek) continue;
      addItems(r.items, week);
      addItems(r.previousItems, week);
      continue;
    }
    if (week === currentWeek) continue;
    if (r.status === "pending" || r.status === "cancel-failed") {
      // Sem confirmação, mas o broadcast PODE ter saído: os itens contam como
      // possivelmente enviados (melhor perder um item que reenviá-lo).
      skipped.push(`${week} (${r.status})`);
      addItems(r.items, week);
      addPreviousRaw(r.previous, week);
      continue;
    }
    unreadable.push(week);
  }
  return { sent, unreadable, skipped, sentWeeks: sentWeeks.sort() };
}

/** Pure: itens já enviados por um registro `sent` (os dele + os que ele herdou de um `--force`). */
export function accumulatedSentItems(record: { items?: unknown; previousItems?: unknown }): ClaudeSemanalSentItem[] {
  const out: ClaudeSemanalSentItem[] = [];
  for (const list of [record.items, record.previousItems]) {
    if (!Array.isArray(list)) continue;
    for (const it of list) {
      const x = it as Partial<ClaudeSemanalSentItem>;
      if (typeof x?.url === "string" && typeof x.title === "string" && isClaudeSemanalSectionId(x.section)) {
        out.push({
          url: x.url,
          title: x.title,
          section: x.section,
          ...(typeof x.published_at === "string" ? { published_at: x.published_at } : {}),
          ...(typeof x.source_title === "string" ? { source_title: x.source_title } : {}),
        });
      }
    }
  }
  return out;
}

// ── candidatos da coleta ──────────────────────────────────────────────────

export interface ClaudeSemanalCandidate {
  url: string;
  title: string;
  published_at: string;
  summary: string;
  source: string;
  section_hint?: ClaudeSemanalSectionId;
}

export interface RawCandidate {
  url?: unknown;
  title?: unknown;
  published_at?: unknown;
  summary?: unknown;
  source?: unknown;
  section_hint?: unknown;
}

export interface CandidateSelection {
  candidates: ClaudeSemanalCandidate[];
  alreadySent: { url: string; title: string; week: string }[];
  outOfWindow: { url: string; title: string; published_at: string | null }[];
  rejected: { url: string; reason: string }[];
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Pure (#14855): instante de `published_at` em ms, ou NaN. Data só com o dia
 * (`AAAA-MM-DD`, sem hora) é o DIA CIVIL em BRT: vira meia-noite BRT (03:00
 * UTC). `Date.parse` a leria como meia-noite UTC, que é 21h do dia ANTERIOR em
 * BRT: um item datado só "sábado" caía na sexta e entrava na janela que acaba
 * no fim da sexta.
 *
 * @pure
 */
export function parseClaudeSemanalPublishedAt(pub: string | null | undefined): number {
  if (typeof pub !== "string") return NaN;
  const s = pub.trim();
  const m = DATE_ONLY_RE.exec(s);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return NaN;
    return t + BRT_OFFSET_H * 3_600_000;
  }
  return Date.parse(s);
}

/** Pure: dia civil em BRT (AAAA-MM-DD) de um `published_at` já normalizado, ou null. */
export function claudeSemanalBrtDay(publishedAt: string): string | null {
  const t = parseClaudeSemanalPublishedAt(publishedAt);
  return Number.isNaN(t) ? null : isoDay(t - BRT_OFFSET_H * 3_600_000);
}

/**
 * Pure (#14855): candidatos que o writer pode usar no e-mail — os com
 * `published_at` (dia civil BRT) na semana EXIBIDA, `displayFirstDay` a
 * `lastDay` (#14844). A janela de coleta começa antes (sobreposição de 48h da
 * âncora), e os candidatos dessa sobreposição não contam para o volume: sem
 * este corte, o volume saía "ok" com menos itens exibíveis do que dizia.
 * Depois de semana perdida (`previousWeekSent: false`) os candidatos da semana
 * perdida também entram no e-mail (SKILL.md), então todos contam.
 *
 * #14902: também conta o candidato publicado DEPOIS de `displayFrom` (a coleta
 * do último envio, quando feita antes do fim da sexta dela), mesmo com o dia
 * BRT antes do sábado: aquela coleta não o leu, e sem isso ele não saía em
 * nenhum e-mail. Item datado só pelo dia vale a meia-noite BRT desse dia, então
 * o do próprio dia da coleta anterior segue fora (ela pode tê-lo lido).
 *
 * @pure
 */
export function candidatesInDisplayWeek<T extends { published_at: string }>(
  candidates: readonly T[],
  week: Pick<ClaudeSemanalWeek, "displayFirstDay" | "lastDay" | "previousWeekSent"> &
    Partial<Pick<ClaudeSemanalWeek, "displayFrom">>,
): T[] {
  if (!week.previousWeekSent) return [...candidates];
  const fromMs = week.displayFrom ? Date.parse(week.displayFrom) : NaN;
  return candidates.filter((c) => {
    const day = claudeSemanalBrtDay(c.published_at);
    if (day === null || day > week.lastDay) return false;
    if (day >= week.displayFirstDay) return true;
    return !Number.isNaN(fromMs) && parseClaudeSemanalPublishedAt(c.published_at) > fromMs;
  });
}

/**
 * Pure: filtra candidatos da semana — fonte oficial, data dentro da janela,
 * não enviado antes, sem URL repetida. Item sem data é rejeitado (sem data não
 * há como saber se é da semana; a página que não data o item tem de ser lida e
 * datada pela skill antes do `--merge`).
 *
 * @pure
 */
export function selectWeekCandidates(
  raw: readonly RawCandidate[],
  week: ClaudeSemanalWeek,
  sent: ReadonlyMap<string, string>,
): CandidateSelection {
  const out: CandidateSelection = { candidates: [], alreadySent: [], outOfWindow: [], rejected: [] };
  const seen = new Set<string>();
  const start = Date.parse(week.windowStart);
  const end = Date.parse(week.windowEnd);
  for (const c of raw) {
    const url = typeof c.url === "string" ? c.url.trim() : "";
    const title = typeof c.title === "string" ? c.title.replace(/\s+/g, " ").trim() : "";
    if (!url || !title) {
      out.rejected.push({ url: url || "(sem url)", reason: "sem url ou sem título" });
      continue;
    }
    if (!isOfficialClaudeUrl(url)) {
      out.rejected.push({ url, reason: "fonte não oficial (só Anthropic/Claude entram, #14329)" });
      continue;
    }
    const pub = typeof c.published_at === "string" ? c.published_at : null;
    // Data só com o dia é o dia civil BRT (#14855), nunca meia-noite UTC.
    const t = parseClaudeSemanalPublishedAt(pub);
    if (Number.isNaN(t)) {
      out.rejected.push({ url, reason: "sem data de publicação legível" });
      continue;
    }
    if (t < start || t >= end) {
      out.outOfWindow.push({ url, title, published_at: pub });
      continue;
    }
    const key = normalizeClaudeSemanalUrl(url);
    const prevWeek = findAlreadySent(sent, { url, title, published_at: new Date(t).toISOString() });
    if (prevWeek !== undefined) {
      out.alreadySent.push({ url, title, week: prevWeek });
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.candidates.push({
      url,
      title,
      published_at: new Date(t).toISOString(),
      summary: typeof c.summary === "string" ? c.summary.trim() : "",
      source: typeof c.source === "string" ? c.source : "",
      ...(isClaudeSemanalSectionId(c.section_hint) ? { section_hint: c.section_hint } : {}),
    });
  }
  out.candidates.sort((a, b) => a.published_at.localeCompare(b.published_at));
  return out;
}

/**
 * Resumo abaixo deste tamanho não serve de fonte ao writer (#14854): o feed do
 * blog do Claude chega com `summary` vazio, e sem o texto não há o que resumir
 * nem o trecho literal de planos que o selo "Plano gratuito" exige (#14538).
 */
export const CLAUDE_SEMANAL_SUMMARY_MIN_CHARS = 80;

export interface ClaudeSemanalSummaryToFetch {
  url: string;
  title: string;
  source: string;
  published_at: string;
  summary_chars: number;
  section_hint?: ClaudeSemanalSectionId;
}

/**
 * Pure (#14854): candidatos cujo `summary` é curto demais para o writer. A
 * skill lê a página de cada um e remescla com `--merge` na MESMA URL (o merge
 * vence na mesma URL), com o resumo e, quando a página disser, a frase literal
 * dos planos em que o recurso vale.
 *
 * @pure
 */
export function candidatesNeedingSummary(
  candidates: readonly ClaudeSemanalCandidate[],
  minChars: number = CLAUDE_SEMANAL_SUMMARY_MIN_CHARS,
): ClaudeSemanalSummaryToFetch[] {
  return candidates
    .filter((c) => c.summary.trim().length < minChars)
    .map((c) => ({
      url: c.url,
      title: c.title,
      source: c.source,
      published_at: c.published_at,
      summary_chars: c.summary.trim().length,
      ...(c.section_hint ? { section_hint: c.section_hint } : {}),
    }));
}

/** Dias de folga, antes do início da janela, pedidos ao feed para medir se ele alcança a janela. */
export const CLAUDE_SEMANAL_FEED_LOOKBACK_EXTRA_DAYS = 30;

/**
 * Pure: o feed cobre a janela inteira? O collect pede ao feed a janela MAIS
 * `CLAUDE_SEMANAL_FEED_LOOKBACK_EXTRA_DAYS` dias; se mesmo assim a entrada
 * mais antiga que voltou é posterior ao início da janela, o feed não alcança
 * a janela (feed curto, ou cortado pelo teto de itens — `truncated`) e itens
 * do começo dela podem ter ficado de fora. Devolve o motivo, ou null.
 *
 * Feed cortado pelo teto mas cuja entrada mais antiga mantida já é anterior à
 * janela cobre a janela inteira (o teto corta as MAIS ANTIGAS) e não é buraco.
 * Feed sem nenhuma entrada no período não é buraco (é semana sem post).
 *
 * @pure
 */
export function feedCoverageGap(
  articles: readonly { published_at: string | null }[],
  truncated: number,
  windowStart: string,
): string | null {
  const times = articles.map((a) => (a.published_at ? Date.parse(a.published_at) : NaN)).filter((t) => !Number.isNaN(t));
  if (times.length === 0) return null;
  const oldest = Math.min(...times);
  if (oldest <= Date.parse(windowStart)) return null;
  const oldestIso = new Date(oldest).toISOString();
  return truncated > 0
    ? `feed cortado pelo teto (${truncated} entrada(s) a mais) e a mais antiga mantida (${oldestIso}) é posterior ao início da janela (${windowStart})`
    : `a entrada mais antiga do feed (${oldestIso}) é posterior ao início da janela (${windowStart}): o feed não alcança a janela`;
}

// ── volume: nunca pula semana ─────────────────────────────────────────────

export type ClaudeSemanalVolume =
  | { kind: "ok"; count: number }
  | { kind: "abaixo"; count: number; faltam: number; instrucao: string }
  | { kind: "acima"; count: number; sobram: number; instrucao: string };

/**
 * Pure: avalia o volume de itens. Abaixo do mínimo a resposta é SEMPRE ampliar
 * a coleta dentro das fontes oficiais, nunca deixar de enviar (decisão do
 * editor, 27/11/2026: o e-mail sai toda semana, sem exceção). Não existe saída
 * "pular" neste tipo, e o teste de regressão trava isso.
 *
 * @pure
 */
export function evaluateClaudeSemanalVolume(count: number, minItems: number, maxItems: number): ClaudeSemanalVolume {
  if (count < minItems) {
    return {
      kind: "abaixo",
      count,
      faltam: minItems - count,
      instrucao:
        `faltam ${minItems - count} item(ns) para o mínimo de ${minItems}. Completar com No dia a dia, Claude Code e ` +
        "Aprenda; se ainda faltar, ampliar a coleta nas fontes oficiais (guias, cursos e páginas de ajuda novas ou " +
        "atualizadas). A semana nunca é pulada.",
    };
  }
  if (count > maxItems) {
    return {
      kind: "acima",
      count,
      sobram: count - maxItems,
      instrucao: `${count - maxItems} item(ns) acima do teto de ${maxItems}: cortar os de menor impacto para o assinante.`,
    };
  }
  return { kind: "ok", count };
}

// ── rascunho do writer ────────────────────────────────────────────────────

export interface ClaudeSemanalItem {
  title: string;
  resumo: string;
  como_usar: string;
  url: string;
  /**
   * #14538: selo "Plano gratuito: sim/não", só com o trecho literal da fonte
   * oficial (título ou resumo do candidato). Ausente = item sem selo.
   */
  plano_gratuito?: PlanoGratuitoSelo;
}

export interface ClaudeSemanalDraft {
  week: string;
  /** Parte do assunto que vem depois de `CLAUDE_SEMANAL_SUBJECT_PREFIX`. */
  subject: string;
  subject_options?: string[];
  intro: string;
  sections: { id: ClaudeSemanalSectionId; items: ClaudeSemanalItem[] }[];
}

/**
 * Pure: parse estrito do `02-draft.json` gravado pelo `claude-semanal-writer`.
 * Lança `ClaudeSemanalGuardError` em forma inválida: rascunho quebrado nunca
 * vira e-mail com seção sumida.
 *
 * @pure
 */
export function parseClaudeSemanalDraft(raw: unknown, expectedWeek: string): ClaudeSemanalDraft {
  const fail = (msg: string): never => {
    throw new ClaudeSemanalGuardError(`rascunho inválido: ${msg}`);
  };
  const d = raw as Record<string, unknown> | null;
  if (!d || typeof d !== "object") fail("não é um objeto JSON");
  const o = d as Record<string, unknown>;
  if (o.week !== expectedWeek) fail(`week ${JSON.stringify(o.week)} não é a semana ${expectedWeek}`);
  if (typeof o.subject !== "string" || !o.subject.trim()) fail("subject ausente");
  if (typeof o.intro !== "string" || !o.intro.trim()) fail("intro ausente");
  if (!Array.isArray(o.sections)) fail("sections ausente");
  const seenSections = new Set<string>();
  const sections = (o.sections as unknown[]).map((s, i) => {
    const sec = s as { id?: unknown; items?: unknown } | null;
    if (!sec || !isClaudeSemanalSectionId(sec.id)) fail(`sections[${i}].id inválido`);
    const id = (sec as { id: ClaudeSemanalSectionId }).id;
    if (seenSections.has(id)) fail(`seção ${id} repetida`);
    seenSections.add(id);
    if (!Array.isArray(sec!.items)) fail(`sections[${i}].items ausente`);
    const items = (sec!.items as unknown[]).map((it, j) => {
      const x = it as Record<string, unknown> | null;
      for (const f of ["title", "resumo", "como_usar", "url"] as const) {
        if (!x || typeof x[f] !== "string" || !(x[f] as string).trim()) fail(`${id}.items[${j}].${f} ausente`);
      }
      const selo = parsePlanoGratuitoSelo(x!.plano_gratuito);
      if (selo.kind === "erro") fail(`${id}.items[${j}].plano_gratuito: ${selo.error}`);
      return {
        title: (x!.title as string).trim(),
        resumo: (x!.resumo as string).trim(),
        como_usar: (x!.como_usar as string).trim(),
        url: (x!.url as string).trim(),
        ...(selo.kind === "ok" ? { plano_gratuito: selo.selo } : {}),
      };
    });
    return { id, items };
  });
  const subjectOptions = Array.isArray(o.subject_options)
    ? (o.subject_options as unknown[]).filter((v): v is string => typeof v === "string")
    : undefined;
  return {
    week: expectedWeek,
    subject: (o.subject as string).trim(),
    ...(subjectOptions ? { subject_options: subjectOptions } : {}),
    intro: (o.intro as string).trim(),
    sections,
  };
}

export function draftItems(draft: ClaudeSemanalDraft): (ClaudeSemanalItem & { section: ClaudeSemanalSectionId })[] {
  return draft.sections.flatMap((s) => s.items.map((it) => ({ ...it, section: s.id })));
}

/** Pure: assunto completo do e-mail. */
export function buildClaudeSemanalSubject(subject: string): string {
  return `${CLAUDE_SEMANAL_SUBJECT_PREFIX}${subject.replace(/\s+/g, " ").trim()}`;
}

/**
 * Pure: problemas de cópia num texto que vai ao leitor. Regras do CLAUDE.md:
 * nunca seta (#9721), nada de markdown no output final, e (regra deste canal)
 * nada de URL no texto (o link vai no título do item).
 *
 * @pure
 */
export function claudeSemanalCopyProblems(text: string, where: string): string[] {
  const out: string[] = [];
  if (/[\u2192\u2190]/.test(text)) out.push(`${where}: seta (U+2192/U+2190) no texto (#9721)`);
  if (/\*\*|__|`|^\s*#|^\s*[-*•] |\[[^\]]*\]\([^)]*\)/m.test(text)) out.push(`${where}: markdown no texto (o e-mail sai sem markdown)`);
  if (/https?:\/\/|www\./i.test(text)) out.push(`${where}: URL no texto (o link vai só no título do item)`);
  return out;
}

export interface ClaudeSemanalDraftCheckOptions {
  /** Chaves de dedup já enviadas em outras semanas → semana do envio (`sentUrlsFromRecords`). */
  sent: ReadonlyMap<string, string>;
  /** URL normalizada → dados do candidato (data, título da fonte), para as chaves que não dependem da URL. */
  candidateInfo?: ReadonlyMap<string, { published_at?: string; source_title?: string }>;
  /**
   * #14538: URL normalizada → textos da fonte (título e resumo do candidato),
   * contra os quais o trecho do selo de plano gratuito é conferido. Sem a
   * entrada, item com selo é recusado (selo sem fonte verificável).
   */
  candidateSources?: ReadonlyMap<string, readonly string[]>;
}

/**
 * Pure (#14538): índice URL normalizada → textos da fonte (título e resumo) de
 * cada candidato. Separado de `candidateInfoIndex` de propósito: aquele vai
 * para o registro de envio, e o resumo da fonte não tem por que ir.
 *
 * @pure
 */
export function candidateSourceTextIndex(
  candidates: readonly { url: string; title?: string; summary?: string }[],
): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const c of candidates) {
    const k = normalizeClaudeSemanalUrl(c.url);
    const texts = [c.title, c.summary].filter((t): t is string => typeof t === "string" && t.trim() !== "");
    m.set(k, [...(m.get(k) ?? []), ...texts]);
  }
  return m;
}

/**
 * Pure: índice URL normalizada → `{ published_at, source_title }` dos
 * candidatos da semana. O rascunho do writer não traz a data nem o título da
 * fonte; é por aqui que eles chegam ao dedup e ao registro de envio.
 *
 * @pure
 */
export function candidateInfoIndex(
  candidates: readonly { url: string; title?: string; published_at?: string | null }[],
): Map<string, { published_at?: string; source_title?: string }> {
  const m = new Map<string, { published_at?: string; source_title?: string }>();
  for (const c of candidates) {
    const k = normalizeClaudeSemanalUrl(c.url);
    if (m.has(k)) continue;
    m.set(k, { ...(c.published_at ? { published_at: c.published_at } : {}), ...(c.title ? { source_title: c.title } : {}) });
  }
  return m;
}

/**
 * Pure: tudo que impede o rascunho de sair. Lista vazia = pode ir ao gate.
 * O volume fica de fora de propósito (aviso, ver `evaluateClaudeSemanalVolume`).
 *
 * @pure
 */
export function claudeSemanalDraftProblems(draft: ClaudeSemanalDraft, opts: ClaudeSemanalDraftCheckOptions): string[] {
  const out: string[] = [];
  const subject = buildClaudeSemanalSubject(draft.subject);
  if (subject.length > CLAUDE_SEMANAL_SUBJECT_MAX_CHARS) {
    out.push(`assunto com ${subject.length} caracteres (teto ${CLAUDE_SEMANAL_SUBJECT_MAX_CHARS}, prefixo incluído): "${subject}"`);
  }
  out.push(...claudeSemanalCopyProblems(draft.subject, "assunto"));
  if (draft.intro.length > CLAUDE_SEMANAL_INTRO_MAX_CHARS) {
    out.push(`intro com ${draft.intro.length} caracteres (teto ${CLAUDE_SEMANAL_INTRO_MAX_CHARS})`);
  }
  out.push(...claudeSemanalCopyProblems(draft.intro, "intro"));

  const seen = new Map<string, { where: string; section: ClaudeSemanalSectionId }>();
  for (const it of draftItems(draft)) {
    const where = `${it.section} "${it.title.slice(0, 60)}"`;
    if (!isOfficialClaudeUrl(it.url)) out.push(`${where}: link não é fonte oficial (${it.url})`);
    if (isClaudeChangelogUrl(it.url)) {
      out.push(
        `${where}: link é o changelog/release notes do Claude (${it.url}) — use a página própria da novidade ` +
          "(blog, central de ajuda, docs), um item por novidade (#14845)",
      );
    }
    const key = normalizeClaudeSemanalUrl(it.url);
    const info = opts.candidateInfo?.get(key);
    const prevWeek = findAlreadySent(opts.sent, { url: it.url, title: it.title, ...info });
    if (prevWeek !== undefined) out.push(`${where}: já enviado na semana ${prevWeek} (${it.url})`);
    // Exceção: no Claude Code, um release com várias mudanças relevantes vira
    // um item por mudança (decisão da issue), todos com o link do release.
    const dup = seen.get(key);
    if (dup !== undefined && !(dup.section === "claude-code" && it.section === "claude-code")) {
      out.push(`${where}: link repetido no e-mail (também em ${dup.where})`);
    }
    if (dup === undefined) seen.set(key, { where, section: it.section });
    if (it.title.length > CLAUDE_SEMANAL_TITLE_MAX_CHARS) out.push(`${where}: título com ${it.title.length} caracteres (teto ${CLAUDE_SEMANAL_TITLE_MAX_CHARS})`);
    if (it.resumo.length > CLAUDE_SEMANAL_RESUMO_MAX_CHARS) out.push(`${where}: resumo com ${it.resumo.length} caracteres (teto ${CLAUDE_SEMANAL_RESUMO_MAX_CHARS})`);
    if (/\n/.test(it.como_usar)) out.push(`${where}: "como usar" tem de ser uma linha só`);
    if (it.como_usar.length > CLAUDE_SEMANAL_COMO_USAR_MAX_CHARS) out.push(`${where}: "como usar" com ${it.como_usar.length} caracteres (teto ${CLAUDE_SEMANAL_COMO_USAR_MAX_CHARS})`);
    out.push(
      ...claudeSemanalCopyProblems(it.title, `${where} título`),
      ...claudeSemanalCopyProblems(it.resumo, `${where} resumo`),
      ...claudeSemanalCopyProblems(it.como_usar, `${where} como usar`),
    );
    // #14538: o selo só entra pelo campo `plano_gratuito`, conferido contra a fonte.
    for (const [campo, texto] of [["título", it.title], ["resumo", it.resumo], ["como usar", it.como_usar]] as const) {
      if (hasPlanoGratuitoSeloLiteral(texto)) {
        out.push(`${where} ${campo}: "Plano gratuito:" escrito no texto — o selo vai só no campo plano_gratuito, com o trecho da fonte (#14538)`);
      }
    }
    if (it.plano_gratuito) {
      out.push(
        ...planoGratuitoSeloProblems(it.plano_gratuito, {
          url: it.url,
          isOfficialUrl: isOfficialClaudeUrl,
          sourceTexts: opts.candidateSources?.get(key) ?? [],
          where,
          exigePlanos: true, // #15399: "não" sai como a lista de planos
        }),
      );
    }
  }
  // Volume fora de min..max NÃO entra aqui: é aviso (`evaluateClaudeSemanalVolume`),
  // nunca bloqueio. A semana não é pulada, e a aprovação do editor no gate já é
  // o consentimento para sair com menos (ou mais) itens (#14329).
  return out;
}

// ── contagem da audiência ─────────────────────────────────────────────────

/**
 * Contagem da tag de audiência lida no Kit (#14856). `listed` vem da listagem
 * agregada (`GET /tags/{id}/subscribers`), que fica defasada por horas depois
 * de um sync (consistência eventual: 16 listados quando eram 9, edição
 * 261206). `confirmed` é quantos desses têm a tag no GET singular
 * `/subscribers/{id}/tags` (a direção sem atraso observado); null = conferência
 * não feita (lista grande demais ou GET singular falhou).
 */
export interface ClaudeSemanalAudienceCount {
  listed: number;
  confirmed: number | null;
  /** E-mails listados pela tag que o GET singular mostrou SEM a tag. */
  notConfirmed?: string[];
  /** Por que `confirmed` é null. */
  unverifiedReason?: string;
}

export interface ClaudeSemanalAudienceCountResolution {
  /** A contagem que o gate mostra e o registro grava. */
  count: number;
  listed: number;
  source: "confirmada-por-assinante" | "listagem-agregada";
  /** A listagem agregada diverge da conferida (defasagem do Kit depois do sync). */
  divergent: boolean;
  /** Frase para o log/gate, quando há algo a dizer. */
  note: string | null;
}

/**
 * Pure (#14856): qual contagem o gate mostra e o registro grava. A conferida
 * por assinante vence; sem ela, a agregada, rotulada como tal. Um `number`
 * cru (dep antiga) é tratado como listagem agregada.
 *
 * @pure
 */
export function resolveClaudeSemanalAudienceCount(
  raw: number | ClaudeSemanalAudienceCount,
): ClaudeSemanalAudienceCountResolution {
  const c: ClaudeSemanalAudienceCount = typeof raw === "number" ? { listed: raw, confirmed: null } : raw;
  if (c.confirmed === null) {
    return {
      count: c.listed,
      listed: c.listed,
      source: "listagem-agregada",
      divergent: false,
      note: c.unverifiedReason
        ? `contagem da listagem agregada do Kit, sem conferência por assinante (${c.unverifiedReason}); pode estar defasada logo depois do sync.`
        : null,
    };
  }
  const divergent = c.confirmed !== c.listed;
  return {
    count: c.confirmed,
    listed: c.listed,
    source: "confirmada-por-assinante",
    divergent,
    note: divergent
      ? `a listagem agregada do Kit diz ${c.listed} membro(s), mas só ${c.confirmed} têm a tag no GET por assinante ` +
        `(defasagem da listagem depois do sync, #14856)${c.notConfirmed && c.notConfirmed.length > 0 ? `; sem a tag: ${c.notConfirmed.join(", ")}` : ""}.`
      : null,
  };
}

// ── render ────────────────────────────────────────────────────────────────

const { brand: TEAL, ink: INK, paperEmail: PAPER, paperAlt: BEGE } = COLORS;
const SANS = "-apple-system,Helvetica,Arial,sans-serif";
const SERIF = "Georgia,'Times New Roman',serif";

/** Escape de HTML + chaves (o Kit interpreta o conteúdo como Liquid). */
function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");
}

const MESES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

/** Pure: "28/nov a 4/dez" a partir dos dias AAAA-MM-DD da semana exibida (sábado a sexta, #14844). */
export function formatClaudeSemanalRange(firstDay: string, lastDay: string): string {
  const f = (iso: string) => `${Number(iso.slice(8, 10))}/${MESES[Number(iso.slice(5, 7)) - 1]}`;
  return `${f(firstDay)} a ${f(lastDay)}`;
}

export interface RenderedClaudeSemanalEmail {
  subject: string;
  previewText: string;
  html: string;
  /** Versão texto, para a prévia no terminal e para conferência. */
  text: string;
}

/**
 * Pure: e-mail completo. Regras de e-mail iguais às do canal da Stack: tudo
 * inline, tabela externa 100% + interna 600, sem `<style>`. Seção sem item não
 * aparece.
 *
 * @pure
 */
export function renderClaudeSemanalEmail(
  draft: ClaudeSemanalDraft,
  week: ClaudeSemanalWeek,
  copy: { previewText: string | null; footerNote: string | null },
): RenderedClaudeSemanalEmail {
  const subject = buildClaudeSemanalSubject(draft.subject);
  const previewText = copy.previewText ?? draft.intro.split(/(?<=[.!?])\s/)[0].slice(0, 140);
  const footer = copy.footerNote ?? "Você recebe este e-mail da diar.ia.br.";
  // A semana exibida vai de sábado à sexta anterior ao envio (#14844); a janela de coleta pode começar antes.
  const range = formatClaudeSemanalRange(week.displayFirstDay, week.lastDay);

  const htmlSections: string[] = [];
  const textSections: string[] = [];
  for (const meta of CLAUDE_SEMANAL_SECTIONS) {
    const sec = draft.sections.find((s) => s.id === meta.id);
    if (!sec || sec.items.length === 0) continue;
    htmlSections.push(
      `<h2 style="margin:32px 0 12px;padding-top:16px;border-top:1px solid ${BEGE};font-family:${SANS};font-size:13px;font-weight:bold;letter-spacing:.08em;text-transform:uppercase;color:${INK};">${escHtml(meta.title)}</h2>`,
    );
    textSections.push(meta.title.toUpperCase());
    for (const it of sec.items) {
      // #14538: selo logo depois do "Como usar", quando o item tem. #15399: no lugar
      // de "Plano gratuito: não", os planos em que o recurso vale ("Planos: Pro e Max").
      const seloPartes = it.plano_gratuito ? planoGratuitoSeloPartes(it.plano_gratuito.valor, it.plano_gratuito.planos) : null;
      const selo = it.plano_gratuito ? formatPlanoGratuitoSelo(it.plano_gratuito.valor, it.plano_gratuito.planos) : null;
      htmlSections.push(
        `<h3 style="margin:20px 0 8px;font-family:${SERIF};font-size:19px;line-height:1.3;color:${INK};"><a href="${escHtml(it.url)}" style="color:${TEAL};text-decoration:underline;">${escHtml(it.title)}</a></h3>`,
        `<p style="margin:0 0 10px;font-family:${SANS};font-size:16px;line-height:1.6;color:${INK};">${escHtml(it.resumo)}</p>`,
        `<p style="margin:0 0 ${selo ? 6 : 16}px;font-family:${SANS};font-size:16px;line-height:1.6;color:${INK};"><strong>Como usar:</strong> ${escHtml(it.como_usar)}</p>`,
        ...(selo
          ? [`<p style="margin:0 0 16px;font-family:${SANS};font-size:14px;line-height:1.6;color:${INK};"><strong>${escHtml(seloPartes!.label)}:</strong> ${escHtml(seloPartes!.texto)}</p>`]
          : []),
      );
      textSections.push(`${it.title}\n${it.url}\n${it.resumo}\nComo usar: ${it.como_usar}${selo ? `\n${selo}` : ""}`);
    }
  }

  const html = `<!doctype html>
<html lang="pt-BR">
<body style="margin:0;padding:0;background:${BEGE};">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escHtml(previewText)}</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${BEGE};">
    <tr><td align="center" style="padding:32px 12px;">
      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:600px;max-width:100%;background:${PAPER};border-radius:12px;overflow:hidden;">
        <tr><td style="padding:36px 32px 32px;">
          <p style="margin:0 0 6px;font-family:${SANS};font-size:13px;letter-spacing:.08em;text-transform:uppercase;color:${INK};opacity:.7;">${escHtml(range)}</p>
          <h1 style="margin:0 0 20px;font-family:${SERIF};font-size:26px;line-height:1.25;color:${INK};">Claude em Dia</h1>
          <p style="margin:0 0 16px;font-family:${SANS};font-size:16px;line-height:1.6;color:${INK};">${escHtml(draft.intro)}</p>
${htmlSections.join("\n")}
          <p style="margin:28px 0 0;font-family:${SANS};font-size:13px;line-height:1.6;color:${INK};opacity:.7;">${escHtml(footer)}</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
  const text = [`${subject}`, range, "", draft.intro, "", textSections.join("\n\n"), "", footer].join("\n");
  return { subject, previewText, html, text };
}
