/**
 * scripts/lib/kit-frio.ts (#11221)
 *
 * Miolo PURO do fluxo "assinante frio no Kit": em vez de mover pra Brevo e
 * descadastrar (#10437, revisado), quem esfria fica no Kit, sai da diária e
 * recebe só a edição de segunda num 2º broadcast. Decisão do editor de
 * 27/10/2026 (issue #11221):
 *
 * 1. **Frio** — ativo no Kit sem abertura nem clique há 30 dias (cadastro com
 *    menos de 90 dias) ou 90 dias (cadastro com 90 dias ou mais). Ganha a tag
 *    `frio` e sai da diária (o segmento da diária exclui `frio`, passo de
 *    painel — a API do Kit não edita segmento).
 * 2. **Semanal** — toda segunda, 2º broadcast com a mesma edição, filtrado
 *    pela tag `frio`, com o intro de reconfirmação e o botão "Quero a diária"
 *    (`scripts/publish-kit-semanal-frio.ts`).
 * 3. **Volta** — abertura ou clique (botão ou qualquer link) → tira `frio`, a
 *    pessoa volta na edição seguinte.
 * 4. **Supressão sem descadastro** — 12 semanais seguidas sem sinal → tag
 *    `suprimido` (e sai de `frio`): sem envio nenhum, mas segue ATIVA no Kit.
 *    Nada aqui chama unsubscribe — só tags.
 * 5. **Vigia** — reclamação de spam da semanal > 0,1% ou queda clara da
 *    abertura da diária no Gmail depois do início da semanal → pausa a semanal
 *    e alerta o editor (`decideSemanalFrioVigia`).
 *
 * ## De onde vem o "sem sinal há N dias"
 *
 * O Kit não expõe "última abertura" por assinante. O sinal é lido por
 * broadcast (`POST /v4/subscribers/filter`, aberturas e cliques) só nos
 * broadcasts da DIÁRIA e das SEMANAIS de frio (registro determinístico por
 * edição, nunca regex de assunto — mesma regra do #10437: abertura sem escopo
 * contaria o e-mail de confirmação e o de boas-vindas). A data do sinal é a
 * do envio do broadcast aberto. Só marca frio quem tem o registro cobrindo a
 * janela inteira (`registryCoversSince`): sem evidência da janela toda, não
 * se afirma "N dias sem sinal". O registro começa no 1º broadcast da
 * kit-diaria (26/08/2026, `_internal/kit-diaria-published.json` de 260826),
 * então a 1ª janela de 90 dias coberta fecha em ~24/11/2026: quem tem
 * cadastro com 90+ dias só esfria a partir daí. E só esfria quem RECEBEU a
 * diária no Kit desde o começo da janela (`frioDeliveryCoversWindow`): um
 * cadastro antigo recém-ativado (vindo da Brevo, por exemplo) não tem como
 * ter "N dias sem abrir" no Kit.
 *
 * ## Volta à diária (regra sem estado)
 *
 * `frio` só é aplicada a quem não teve sinal nos últimos `RETURN_WINDOW_DAYS`
 * (>= 30) dias. Logo, qualquer sinal num broadcast enviado nos últimos 30
 * dias, visto com a pessoa já `frio`, é necessariamente posterior à tag: é a
 * volta. Não precisa guardar `tagged_at`.
 */

import { normalizeEmail } from "./brevo-diaria-store.ts";
import { matchFixtureEmail } from "./kit-fixture-patterns.ts";
import { KIT_TEST_SEND_TAG_NAME } from "./kit-broadcasts.ts";
import { KIT_ENVIO_BREVO_TAG_NAME, parseDiariaExclusionSegment } from "./kit-diaria-audience.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "./apoio-segments-canonical-kit.ts";
import { BREVO_DIARIA_MATURATION_HOURS } from "./shared/brevo-diaria-score.ts";
import type { DiariaBroadcastRecord } from "./kit-sem-abertura.ts";

export const KIT_FRIO_TAG_NAME = "frio";
export const KIT_SUPRIMIDO_TAG_NAME = "suprimido";

/** Janela sem sinal pra cadastro com menos de `KIT_FRIO_AGE_THRESHOLD_DAYS`. */
export const KIT_FRIO_WINDOW_NEW_DAYS = 30;
/** Janela sem sinal pra cadastro com `KIT_FRIO_AGE_THRESHOLD_DAYS` ou mais. */
export const KIT_FRIO_WINDOW_OLD_DAYS = 90;
export const KIT_FRIO_AGE_THRESHOLD_DAYS = 90;
/**
 * Sinal nos últimos N dias tira `frio` (ver docstring do módulo). Precisa ser
 * <= `KIT_FRIO_WINDOW_NEW_DAYS` (a menor janela de esfriar) pra a regra sem
 * estado valer; travado em teste. Literal, não alias: knip acusa export
 * duplicado.
 */
export const KIT_FRIO_RETURN_WINDOW_DAYS = 30;
/**
 * Folga (dias) pra a 1ª entrega da diária na janela: a pessoa precisa ter
 * recebido a diária no Kit até `início da janela + N dias` pra a janela
 * contar como "N dias sem abrir" (cobre dias sem broadcast).
 */
export const KIT_FRIO_DELIVERY_START_SLACK_DAYS = 7;
/** Semanais seguidas sem sinal até `suprimido`. */
export const KIT_FRIO_SUPPRESS_AFTER_SEMANAIS = 12;
/** Vigia: reclamação de spam da semanal acima disto (fração) pausa a semanal. */
export const KIT_FRIO_VIGIA_MAX_COMPLAINT_RATE = 0.001;
/**
 * Vigia: queda da abertura da diária no Gmail (pontos percentuais) que conta
 * como "clara". PREMISSA desta implementação (a issue diz só "queda clara"):
 * 5 pp entre a média das diárias maduras ANTES da 1ª semanal e a das diárias
 * maduras DEPOIS, com pelo menos `KIT_FRIO_VIGIA_MIN_BROADCASTS` de cada lado.
 */
export const KIT_FRIO_VIGIA_MAX_GMAIL_OPEN_DROP_PP = 5;
export const KIT_FRIO_VIGIA_MIN_BROADCASTS = 3;

const DAY_MS = 24 * 3600 * 1000;

/** Fatia de `platform.config.json` → `kit.frio`. */
export interface KitFrioConfig {
  /** Detecção/volta/supressão (`sync-kit-frio.ts --push`). Ausente ⇒ desligada. */
  enabled?: boolean;
  /** Broadcast semanal de segunda pra tag `frio` (`publish-kit-semanal-frio.ts`). Ausente ⇒ desligado. */
  semanal_enabled?: boolean;
  /** O segmento da diária (`kit.diaria_exclusion_segment`) foi editado NO PAINEL pra excluir `frio` e `suprimido`. */
  segmento_exclui_frio_confirmado?: boolean;
}

/**
 * Resultado ÚNICO da leitura das flags do frio (#11221, review): sync,
 * publisher da semanal, evaluate e restore leem este mesmo objeto.
 *
 * - `enabled`: `kit.frio.enabled` (== `semanal_enabled`; as duas separadas é
 *   erro: tag `frio` sem semanal deixa a pessoa sem edição nenhuma, e semanal
 *   sem sync nunca tira ninguém do `frio`).
 * - `fullyOn`: `enabled` + `segmento_exclui_frio_confirmado` +
 *   `kit.diaria_exclusion_segment.enabled`. Só com isto alguém recebe `frio`
 *   de verdade, a semanal sai e as transições aplicam a tag.
 */
export type KitFrioParse = { enabled: boolean; segmentoConfirmado: boolean; fullyOn: boolean } | { error: string };

/** Pura — lê `kit.frio` (+ `kit.diaria_exclusion_segment`) a partir da fatia `kit` do config. */
export function parseKitFrio(kitCfg: unknown): KitFrioParse {
  const kit = (kitCfg ?? {}) as { frio?: unknown; diaria_exclusion_segment?: unknown };
  if (typeof kit !== "object") return { error: "kit precisa ser objeto." };
  const raw = kit.frio;
  if (raw === undefined || raw === null) return { enabled: false, segmentoConfirmado: false, fullyOn: false };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: `kit.frio precisa ser objeto (veio ${JSON.stringify(raw)}).` };
  const f = raw as Record<string, unknown>;
  for (const k of ["enabled", "semanal_enabled", "segmento_exclui_frio_confirmado"] as const) {
    if (f[k] !== undefined && typeof f[k] !== "boolean") {
      return { error: `kit.frio.${k} precisa ser booleano (veio ${JSON.stringify(f[k])}).` };
    }
  }
  const enabled = f.enabled === true;
  if (enabled !== (f.semanal_enabled === true)) {
    return {
      error:
        "kit.frio.enabled e kit.frio.semanal_enabled precisam andar juntas (#11221): frio sem semanal deixa a pessoa " +
        "sem edição; semanal sem o sync nunca devolve ninguém à diária.",
    };
  }
  const segment = parseDiariaExclusionSegment(kit.diaria_exclusion_segment);
  if ("error" in segment) return { error: segment.error };
  const segmentoConfirmado = f.segmento_exclui_frio_confirmado === true;
  return { enabled, segmentoConfirmado, fullyOn: enabled && segmentoConfirmado && segment.enabled };
}

/** Pura — motivo legível de `fullyOn === false` (pra log/recusa). */
export function kitFrioNotFullyOnReason(p: KitFrioParse): string {
  if ("error" in p) return p.error;
  if (!p.enabled) return "kit.frio.enabled/semanal_enabled = false";
  if (!p.segmentoConfirmado) return "kit.frio.segmento_exclui_frio_confirmado = false (segmento da diária não confirmado no painel)";
  return "kit.diaria_exclusion_segment.enabled = false";
}

/** Pura — janela sem sinal que vale pra este cadastro (30 ou 90 dias). `null` se `created_at` ilegível. */
export function frioWindowDays(createdAt: string, nowMs: number): number | null {
  const t = Date.parse(createdAt);
  if (!Number.isFinite(t)) return null;
  return nowMs - t >= KIT_FRIO_AGE_THRESHOLD_DAYS * DAY_MS ? KIT_FRIO_WINDOW_OLD_DAYS : KIT_FRIO_WINDOW_NEW_DAYS;
}

// ── sinal por assinante ──────────────────────────────────────────────────

/** Aberturas/cliques de um broadcast (diária ou semanal de frio). */
export interface BroadcastSignals {
  broadcastId: number;
  sentAt: string;
  opens: readonly string[];
  clicks: readonly string[];
}

/** Pura — e-mail → ms do envio mais recente que a pessoa abriu ou clicou. */
export function buildLastSignalIndex(perBroadcast: readonly BroadcastSignals[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const b of perBroadcast) {
    const t = Date.parse(b.sentAt);
    if (!Number.isFinite(t)) continue;
    for (const raw of [...b.opens, ...b.clicks]) {
      const email = normalizeEmail(raw);
      const prev = out.get(email);
      if (prev === undefined || t > prev) out.set(email, t);
    }
  }
  return out;
}

/** Pura — e-mail → ms de cada entrega de broadcast da DIÁRIA (só `delivered`). */
export function buildDeliveryIndex(perBroadcast: readonly { sentAt: string; delivered: readonly string[] }[]): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const b of perBroadcast) {
    const t = Date.parse(b.sentAt);
    if (!Number.isFinite(t)) continue;
    for (const raw of new Set(b.delivered.map(normalizeEmail))) {
      const arr = out.get(raw);
      if (arr) arr.push(t);
      else out.set(raw, [t]);
    }
  }
  return out;
}

/**
 * Pura — a pessoa recebeu a diária no Kit desde o começo da janela? Exige
 * >= 1 entrega dentro da janela e a mais antiga delas até `sinceMs +
 * KIT_FRIO_DELIVERY_START_SLACK_DAYS`. Sem isso, "N dias sem abrir" não foi
 * observado (recém-ativado, ou entrou pelo #10437 e ficou fora do Kit).
 */
export function frioDeliveryCoversWindow(deliveries: readonly number[] | undefined, sinceMs: number): boolean {
  const inWindow = (deliveries ?? []).filter((t) => t >= sinceMs);
  if (inWindow.length === 0) return false;
  return Math.min(...inWindow) <= sinceMs + KIT_FRIO_DELIVERY_START_SLACK_DAYS * DAY_MS;
}

/** Pura — o registro tem broadcast enviado em ou antes de `sinceMs`? (cobre a janela inteira) */
export function registryCoversSince(records: readonly DiariaBroadcastRecord[], sinceMs: number): boolean {
  return records.some((r) => {
    const t = Date.parse(r.sentAt);
    return Number.isFinite(t) && t <= sinceMs;
  });
}

/** Uma semanal de frio, com quem recebeu e quem deu sinal. */
export interface SemanalFrioEngagement {
  broadcastId: number;
  sentAt: string;
  delivered: readonly string[];
  opens: readonly string[];
  clicks: readonly string[];
}

/**
 * Pura — e-mail → semanais de frio MADURAS seguidas (da mais recente pra
 * trás) que a pessoa recebeu sem abrir nem clicar. Semanal que ela não
 * recebeu não quebra nem soma a sequência.
 */
export function buildSemanalFrioSilentStreaks(
  semanais: readonly SemanalFrioEngagement[],
  nowMs: number,
  maturationHours: number = BREVO_DIARIA_MATURATION_HOURS,
): Map<string, number> {
  const mature = semanais
    .filter((s) => {
      const t = Date.parse(s.sentAt);
      return Number.isFinite(t) && nowMs - t >= maturationHours * 3600 * 1000;
    })
    .slice()
    .sort((a, b) => Date.parse(b.sentAt) - Date.parse(a.sentAt)); // mais recente primeiro
  const streak = new Map<string, number>();
  const broken = new Set<string>();
  for (const s of mature) {
    const signal = new Set([...s.opens, ...s.clicks].map(normalizeEmail));
    for (const raw of new Set(s.delivered.map(normalizeEmail))) {
      if (broken.has(raw)) continue;
      if (signal.has(raw)) {
        broken.add(raw);
        continue;
      }
      streak.set(raw, (streak.get(raw) ?? 0) + 1);
    }
  }
  return streak;
}

// ── decisão por assinante ────────────────────────────────────────────────

export interface KitFrioCandidate {
  id: number;
  email: string;
  created_at: string;
  fields?: Record<string, string | null | undefined>;
  tagNames: readonly string[];
}

export type KitFrioExclusion =
  | "apoiador"
  | "editor_seed"
  | "fixture"
  | "tag_teste"
  | "tag_envio_brevo"
  | "suprimido"
  | "optout_diaria"
  | "created_at_ilegivel"
  | "cadastro_mais_novo_que_a_janela"
  | "registro_nao_cobre_a_janela"
  | "sem_entrega_da_diaria_na_janela"
  | "teve_sinal";

export type KitFrioDecision =
  | { action: "tag_frio"; windowDays: number }
  /** `lastSignalMs` ausente = saiu por ter desmarcado a diária (#17315). */
  | { action: "remove_frio"; lastSignalMs?: number }
  | { action: "suppress"; silentSemanais: number }
  | { action: "keep_frio"; silentSemanais: number }
  /** Supressão que caiu no meio (`suprimido` aplicada, `frio` não saiu): termina tirando `frio`. */
  | { action: "finish_suppress" }
  | { action: "skip"; reason: KitFrioExclusion };

/**
 * Pura — o que fazer com UM assinante ativo. Nunca devolve descadastro: os
 * únicos efeitos possíveis são tags (`frio`, `suprimido`).
 */
export function decideKitFrio(
  c: KitFrioCandidate,
  ctx: {
    nowMs: number;
    lastSignal: ReadonlyMap<string, number>;
    silentStreaks: ReadonlyMap<string, number>;
    diariaRecords: readonly DiariaBroadcastRecord[];
    /** E-mail → entregas da diária (ver `buildDeliveryIndex`). */
    diariaDeliveries: ReadonlyMap<string, readonly number[]>;
    seedEmails: ReadonlySet<string>;
    /** #17315: tag de quem desmarcou a diária (só com o resumo semanal ligado).
     *  A semanal de frio substitui a diária, então quem não a quer nunca é
     *  `frio`: perde a tag, se a tiver, e não a recebe de novo. */
    optoutDiariaTag?: string;
  },
): KitFrioDecision {
  const email = normalizeEmail(c.email);
  const isFrio = c.tagNames.includes(KIT_FRIO_TAG_NAME);
  const lastSignalMs = ctx.lastSignal.get(email);
  if (c.tagNames.includes(KIT_SUPRIMIDO_TAG_NAME)) {
    // O filtro de broadcast do Kit só aceita tag/segmento em `all` (sem
    // exclusão), então a semanal não tem como pular `suprimido`: quem ficou
    // com as duas tags precisa perder `frio` (retentado toda rodada).
    return isFrio ? { action: "finish_suppress" } : { action: "skip", reason: "suprimido" };
  }
  if (ctx.optoutDiariaTag !== undefined && c.tagNames.includes(ctx.optoutDiariaTag)) {
    return isFrio ? { action: "remove_frio" } : { action: "skip", reason: "optout_diaria" };
  }
  if (isFrio) {
    if (lastSignalMs !== undefined && ctx.nowMs - lastSignalMs <= KIT_FRIO_RETURN_WINDOW_DAYS * DAY_MS) {
      return { action: "remove_frio", lastSignalMs };
    }
    const silent = ctx.silentStreaks.get(email) ?? 0;
    if (silent >= KIT_FRIO_SUPPRESS_AFTER_SEMANAIS) return { action: "suppress", silentSemanais: silent };
    return { action: "keep_frio", silentSemanais: silent };
  }
  const nivel = c.fields?.[KIT_APOIO_NIVEL_FIELD_KEY];
  if ((typeof nivel === "string" && nivel.trim() !== "") || c.tagNames.some((t) => t.toLowerCase().startsWith("apoio-"))) {
    return { action: "skip", reason: "apoiador" };
  }
  if (ctx.seedEmails.has(email)) return { action: "skip", reason: "editor_seed" };
  if (matchFixtureEmail(email) !== null) return { action: "skip", reason: "fixture" };
  if (c.tagNames.includes(KIT_TEST_SEND_TAG_NAME)) return { action: "skip", reason: "tag_teste" };
  // Ainda na Brevo pelo #10437 (resíduo): a devolução ao Kit com `frio` é do script de transição.
  if (c.tagNames.includes(KIT_ENVIO_BREVO_TAG_NAME)) return { action: "skip", reason: "tag_envio_brevo" };
  const windowDays = frioWindowDays(c.created_at, ctx.nowMs);
  if (windowDays === null) return { action: "skip", reason: "created_at_ilegivel" };
  const sinceMs = ctx.nowMs - windowDays * DAY_MS;
  if (Date.parse(c.created_at) > sinceMs) return { action: "skip", reason: "cadastro_mais_novo_que_a_janela" };
  if (!registryCoversSince(ctx.diariaRecords, sinceMs)) return { action: "skip", reason: "registro_nao_cobre_a_janela" };
  if (!frioDeliveryCoversWindow(ctx.diariaDeliveries.get(email), sinceMs)) return { action: "skip", reason: "sem_entrega_da_diaria_na_janela" };
  if (lastSignalMs !== undefined && lastSignalMs >= sinceMs) return { action: "skip", reason: "teve_sinal" };
  return { action: "tag_frio", windowDays };
}

// ── vigia ────────────────────────────────────────────────────────────────

export interface SemanalFrioVigiaInput {
  /** Destinatários (entregues) da semanal de frio mais recente madura. */
  semanalDelivered: number;
  /** Desses, quantos estão hoje `complained` no Kit. */
  semanalComplained: number;
  /** Abertura (0-1) da diária no Gmail por broadcast maduro, ANTES da 1ª semanal. */
  gmailOpenRatesBefore: readonly number[];
  /** Idem, DEPOIS da 1ª semanal. */
  gmailOpenRatesAfter: readonly number[];
  /**
   * #15403 — broadcast da semanal madura mais recente cuja reclamação o editor
   * já avaliou ao retomar (`acknowledged_broadcast_id`). Presente ⇒ a
   * reclamação dessa semanal não é medida (o caller passa `semanalDelivered: 0`)
   * e o motivo vira nota; só uma semanal NOVA volta a pausar por reclamação.
   */
  semanalAcknowledgedBroadcastId?: number;
}

export type SemanalFrioVigiaVerdict = { pause: false; notes: string[] } | { pause: true; reasons: string[] };

const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

/** Pura — pausa a semanal se a reclamação passar de 0,1% ou a abertura da diária no Gmail cair 5 pp. */
export function decideSemanalFrioVigia(input: SemanalFrioVigiaInput): SemanalFrioVigiaVerdict {
  const reasons: string[] = [];
  const notes: string[] = [];
  if (input.semanalDelivered > 0) {
    const rate = input.semanalComplained / input.semanalDelivered;
    if (rate > KIT_FRIO_VIGIA_MAX_COMPLAINT_RATE) {
      reasons.push(
        `reclamação de spam da semanal de frio em ${(rate * 100).toFixed(2)}% (${input.semanalComplained}/${input.semanalDelivered}), ` +
          `acima de ${(KIT_FRIO_VIGIA_MAX_COMPLAINT_RATE * 100).toFixed(1)}%`,
      );
    }
  } else if (input.semanalAcknowledgedBroadcastId !== undefined) {
    notes.push(
      `reclamação da semanal ${input.semanalAcknowledgedBroadcastId} já avaliada pelo editor na retomada ` +
        "(acknowledged_broadcast_id) — só uma semanal nova volta a pausar por reclamação",
    );
  } else {
    notes.push("nenhuma semanal de frio madura ainda — reclamação não medida");
  }
  if (input.gmailOpenRatesBefore.length >= KIT_FRIO_VIGIA_MIN_BROADCASTS && input.gmailOpenRatesAfter.length >= KIT_FRIO_VIGIA_MIN_BROADCASTS) {
    const before = mean(input.gmailOpenRatesBefore) * 100;
    const after = mean(input.gmailOpenRatesAfter) * 100;
    if (before - after >= KIT_FRIO_VIGIA_MAX_GMAIL_OPEN_DROP_PP) {
      reasons.push(
        `abertura da diária no Gmail caiu de ${before.toFixed(1)}% pra ${after.toFixed(1)}% depois do início da semanal ` +
          `(queda >= ${KIT_FRIO_VIGIA_MAX_GMAIL_OPEN_DROP_PP} pp)`,
      );
    }
  } else {
    notes.push(`menos de ${KIT_FRIO_VIGIA_MIN_BROADCASTS} diárias maduras de cada lado — queda no Gmail não medida`);
  }
  return reasons.length > 0 ? { pause: true, reasons } : { pause: false, notes };
}

/** Pura — abertura no Gmail (0-1) de um broadcast; `null` sem entregues Gmail. */
export function gmailOpenRate(delivered: readonly string[], opens: readonly string[]): number | null {
  const isGmail = (e: string) => /@(gmail|googlemail)\.com$/i.test(e.trim());
  const del = new Set(delivered.filter(isGmail).map(normalizeEmail));
  if (del.size === 0) return null;
  const op = new Set(opens.filter(isGmail).map(normalizeEmail));
  let n = 0;
  for (const e of op) if (del.has(e)) n++;
  return n / del.size;
}

// ── pausa da semanal (estado em data/) ──────────────────────────────────

export interface SemanalFrioPauseState {
  paused: boolean;
  since?: string;
  reasons?: string[];
  /** #15403 — semanal madura cuja reclamação a vigia mediu quando pausou. */
  broadcast_id?: number;
  /**
   * #15403 — semanal cuja reclamação o editor já avaliou ao retomar. A vigia
   * não repausa pela reclamação DESSE broadcast; só por uma semanal nova (ou
   * pela queda no Gmail, que não é de um broadcast só).
   */
  acknowledged_broadcast_id?: number;
}

/**
 * Pura (#15403) — semanal cuja reclamação já foi avaliada na retomada.
 * `acknowledged_broadcast_id` explícito vale sempre; sem ele, um arquivo com
 * `paused: false` que ainda traz o `broadcast_id` gravado pela vigia (o
 * editor só trocou `paused` pra `false`) conta como reconhecimento desse
 * broadcast. Pausado, ilegível ou sem id ⇒ `undefined`.
 */
export function acknowledgedSemanalBroadcastId(s: SemanalFrioPauseState | undefined): number | undefined {
  if (!s) return undefined;
  if (s.acknowledged_broadcast_id !== undefined) return s.acknowledged_broadcast_id;
  return s.paused ? undefined : s.broadcast_id;
}

const positiveIntOrUndefined = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;

/**
 * Pura — lê o estado de pausa. Arquivo ausente ⇒ não pausada. JSON ilegível
 * ou com shape inválido (não-objeto, `paused` ausente ou não-booleano) ⇒
 * PAUSADA (fail-safe: na dúvida, não envia a semanal). Retomar = gravar
 * `{"paused": false, "acknowledged_broadcast_id": <id da semanal avaliada>}`
 * (#15403): sem o ack, a vigia repausa na rodada seguinte pelo mesmo broadcast.
 */
export function parseSemanalFrioPauseState(raw: string | null): SemanalFrioPauseState {
  if (raw === null || raw.trim() === "") return { paused: false };
  let p: unknown;
  try {
    p = JSON.parse(raw);
  } catch {
    return { paused: true, reasons: ["estado de pausa ilegível (fail-safe)"] };
  }
  if (typeof p !== "object" || p === null || Array.isArray(p) || typeof (p as { paused?: unknown }).paused !== "boolean") {
    return { paused: true, reasons: ["estado de pausa com formato inválido (fail-safe)"] };
  }
  const o = p as { paused: boolean; since?: unknown; reasons?: unknown; broadcast_id?: unknown; acknowledged_broadcast_id?: unknown };
  const out: SemanalFrioPauseState = {
    paused: o.paused,
    since: typeof o.since === "string" ? o.since : undefined,
    reasons: Array.isArray(o.reasons) ? o.reasons.filter((r): r is string => typeof r === "string") : undefined,
  };
  const bid = positiveIntOrUndefined(o.broadcast_id);
  if (bid !== undefined) out.broadcast_id = bid;
  const ack = positiveIntOrUndefined(o.acknowledged_broadcast_id);
  if (ack !== undefined) out.acknowledged_broadcast_id = ack;
  return out;
}

/**
 * Pura (#15403) — corpo da issue de alarme da vigia. O caminho de retomada
 * leva o id da semanal avaliada: apagar o arquivo ou gravar só
 * `paused: false` sem `broadcast_id` faz a vigia repausar na rodada seguinte
 * pelo mesmo broadcast.
 */
export function buildSemanalFrioVigiaAlarmBody(
  reasons: readonly string[],
  broadcastId: number | undefined,
  acknowledgedBroadcastId?: number,
): string {
  const resume =
    broadcastId === undefined && acknowledgedBroadcastId !== undefined
      ? // #15509 — pausa pela queda no Gmail com a semanal madura já reconhecida:
        // retomar sem o ack faria a rodada seguinte medir essa semanal de novo.
        "Pra retomar depois de investigar: gravar " +
        `\`{"paused": false, "acknowledged_broadcast_id": ${acknowledgedBroadcastId}}\` ` +
        `(a semanal ${acknowledgedBroadcastId} já tinha a reclamação avaliada na retomada anterior). Esta pausa não veio ` +
        "da reclamação de uma semanal (veio da queda no Gmail): se a queda seguir, a rodada seguinte repausa. " +
        `Gravar só \`{"paused": false}\` perde o ack e a vigia volta a medir a semanal ${acknowledgedBroadcastId}.`
      : broadcastId !== undefined
      ? "Pra retomar depois de investigar: gravar " +
        `\`{"paused": false, "acknowledged_broadcast_id": ${broadcastId}}\` ` +
        `(a semanal ${broadcastId} é a que a vigia mediu). A vigia deixa de pausar pela reclamação dessa semanal ` +
        "e volta a pausar só com dado de uma semanal nova (ou queda no Gmail). " +
        "Apagar o arquivo ou gravar só `{\"paused\": false}` NÃO basta: a rodada seguinte repausa pelo mesmo broadcast."
      : "Pra retomar depois de investigar: gravar `{\"paused\": false}`. Esta pausa não veio da reclamação de uma " +
        "semanal (veio da queda no Gmail): se a queda seguir, a rodada seguinte repausa.";
  return (
    "A vigia da semanal de frio (#11221) pausou o broadcast de segunda pra tag `frio`:\n\n" +
    reasons.map((r) => `- ${r}`).join("\n") +
    `\n\nEstado em \`data/kit-frio/semanal-pause.json\`. ${resume}`
  );
}

// ── registro das semanais de frio ────────────────────────────────────────

/**
 * Estado gravado por edição em `_internal/kit-semanal-frio-published.json`.
 *
 * - `created_unverified`: o RASCUNHO foi criado (sem `send_at`) e o filtro
 *   ainda não foi conferido/agendado. Gravado ANTES da releitura: uma rodada
 *   seguinte retoma deste id em vez de criar uma 2ª semanal. Também é o
 *   estado de uma semanal DESAGENDADA porque o principal voltou a rascunho
 *   (#11294 item 2): o reagendamento do principal a retoma.
 * - `scheduled`: filtro conferido (exatamente a tag `frio`) e `send_at`
 *   aplicado e relido. Só este conta no registro das semanais.
 * - `deleted`: filtro divergente, broadcast apagado; nova tentativa pode criar.
 */
export interface KitSemanalFrioPublished {
  broadcast_id: number;
  status: "created_unverified" | "scheduled" | "deleted";
  scheduled_at: string;
  source_broadcast_id: number;
  tag_id: number;
  created_at: string;
  reason?: string;
  /**
   * #11429 — sha256 de assunto + preview + conteúdo do broadcast PRINCIPAL
   * copiados na semanal. O follow/resume relê o principal e, se o hash mudou
   * (a Etapa 5 corrigiu o principal), re-sincroniza a semanal. Ausente em
   * estado gravado antes do #11429: sem base de comparação, não re-sincroniza.
   */
  source_content_hash?: string;
}

export const KIT_SEMANAL_FRIO_PUBLISHED_FILENAME = "kit-semanal-frio-published.json";

// ── intro do broadcast semanal ───────────────────────────────────────────

/**
 * Texto do topo decidido pelo editor (#11221, item 2), literal. O link do
 * botão é identificável pela UTM (`utm_campaign=semanal-frio`,
 * `utm_content=quero-a-diaria`); o sync tira `frio` por QUALQUER clique ou
 * abertura, então o botão não depende de rota própria.
 */
export const KIT_SEMANAL_FRIO_INTRO_TEXT =
  "Você está recebendo só a edição de segunda porque não registramos aberturas suas nas últimas semanas " +
  "(às vezes o app de e-mail esconde isso da gente). Quer voltar a receber todo dia?";
export const KIT_SEMANAL_FRIO_BUTTON_LABEL = "Quero a diária";
export const KIT_SEMANAL_FRIO_BUTTON_URL =
  "https://diar.ia.br/?utm_source=kit&utm_medium=email&utm_campaign=semanal-frio&utm_content=quero-a-diaria";

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Pura — bloco HTML do intro (tabela própria, largura do container, sem caixa). */
export function renderSemanalFrioIntroHtml(): string {
  return (
    `<!-- #11221 intro semanal frio -->\n` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" align="center" style="width:100%;max-width:600px;margin:0 auto;background:#ffffff;">` +
    `<tr><td style="padding:24px 24px 8px 24px;font-family:Georgia,serif;font-size:17px;line-height:1.5;color:#1a1a1a;">` +
    `${escapeHtml(KIT_SEMANAL_FRIO_INTRO_TEXT)}</td></tr>` +
    `<tr><td align="center" style="padding:8px 24px 24px 24px;">` +
    `<a href="${escapeHtml(KIT_SEMANAL_FRIO_BUTTON_URL)}" style="display:inline-block;background:#00A0A0;color:#ffffff;` +
    `font-family:Georgia,serif;font-size:16px;font-weight:bold;text-decoration:none;padding:12px 28px;border-radius:999px;">` +
    `${escapeHtml(KIT_SEMANAL_FRIO_BUTTON_LABEL)}</a></td></tr></table>\n`
  );
}

/**
 * Pura — insere o intro no começo do conteúdo do broadcast principal. Com
 * `<body` (documento completo), logo depois da abertura; sem (fragmento, o
 * caso do conteúdo de broadcast do Kit), no começo.
 */
export function injectSemanalFrioIntro(content: string, introHtml: string = renderSemanalFrioIntroHtml()): string {
  const bodyIdx = content.indexOf("<body");
  if (bodyIdx === -1) return introHtml + content;
  const close = content.indexOf(">", bodyIdx);
  if (close === -1) throw new Error("injectSemanalFrioIntro: tag <body> malformada.");
  return content.slice(0, close + 1) + introHtml + content.slice(close + 1);
}

// ── observabilidade da premissa B (#11294 item 4) ────────────────────────

/**
 * Teto de contatos `kit_sem_abertura_aguardando_frio` acima do qual o
 * `evaluate-brevo-diaria.ts` abre alarme. Cada um está SEM edição nenhuma
 * (fora da lista Brevo e fora da diária do Kit pelo `envio-brevo`) até o frio
 * ligar e o `restore-kit-sem-abertura-frio.ts` rodar.
 */
export const KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_COUNT = 30;
/** Idade (dias desde a supressão) do mais antigo a partir da qual abre alarme. */
export const KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_DAYS = 21;

export interface AwaitingFrioBacklog {
  count: number;
  /** Dias desde a supressão do mais antigo (`suppressed_at`); `null` sem nenhum datado. */
  oldestDays: number | null;
  /** Motivos do alarme; vazio = abaixo dos dois tetos. */
  alarmReasons: string[];
}

/**
 * Pura — o estoque INTEIRO (não só a rodada) de `kit-sem-abertura:` suprimidos
 * só na Brevo aguardando o frio (premissa B do #11221). Antes do #11294 o
 * único sinal era a linha de log com os suprimidos DESTA rodada.
 */
export function summarizeAwaitingFrioBacklog(
  contacts: readonly { status: string; resolution_reason?: string | null; suppressed_at?: string }[],
  nowMs: number,
): AwaitingFrioBacklog {
  const waiting = contacts.filter((c) => c.status === "suppressed" && c.resolution_reason === "kit_sem_abertura_aguardando_frio");
  const times = waiting.map((c) => (c.suppressed_at ? Date.parse(c.suppressed_at) : NaN)).filter((t) => Number.isFinite(t));
  const oldestDays = times.length > 0 ? Math.floor((nowMs - Math.min(...times)) / (24 * 3600 * 1000)) : null;
  const alarmReasons: string[] = [];
  if (waiting.length >= KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_COUNT) {
    alarmReasons.push(`${waiting.length} contato(s) kit-sem-abertura aguardando o frio (teto ${KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_COUNT})`);
  }
  if (oldestDays !== null && oldestDays >= KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_DAYS) {
    alarmReasons.push(`o mais antigo espera há ${oldestDays} dia(s) sem edição nenhuma (teto ${KIT_SEM_ABERTURA_AGUARDANDO_FRIO_ALARM_DAYS})`);
  }
  return { count: waiting.length, oldestDays, alarmReasons };
}
