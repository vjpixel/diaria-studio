/**
 * scripts/lib/worker-dlq-alarm.ts (#14862)
 *
 * Lógica pura do alarme da DLQ do Worker social `diaria-linkedin-cron`. O
 * script `scripts/worker-dlq-alarm.ts` faz o I/O (`GET /dlq` e
 * `alarm-issues.ts`).
 *
 * **Por que existe.** O Worker tem alarme de DLQ próprio
 * (`workers/linkedin-cron/src/maintenance.ts`), mas ele só avisa por
 * `ALERT_WEBHOOK_URL`, um secret que nunca foi criado (conferido em
 * 06/12/2026 com `wrangler secret list`). Sem ele o aviso vira só
 * `console.error` no Cloudflare. Os carrosséis de 27/11, 03/12 (Threads do
 * Use Melhor da 261203) e 05/12 caíram na DLQ e sumiram em silêncio.
 *
 * O check 0l do Stage 0 (`check-prev-social-status.ts`) acusa a falha, mas
 * só da edição ANTERIOR à que está sendo produzida, só como nota no
 * relatório do Stage 0 e só nos dias em que há Stage 0. A DLQ também recebe
 * peças que não estão no store da diária (`weekly-*`, `especial-*`, a
 * divulgação mensal). Este alarme olha a DLQ inteira, de qualquer
 * `destaque`, e abre uma issue por entry, que fica no GitHub até alguém
 * fechar.
 *
 * Decisão do coordenador registrada na #14862 (comentário de 06/12/2026):
 * o aviso chega por issue do próprio repo, sem conta nova nem custo. Se o
 * editor preferir webhook, basta criar o secret; o código do Worker já existe.
 *
 * **Família `evento`.** Cada entry é um fato (este post falhou), ancorado a
 * uma key imutável (`dlq:{scheduled_at}:{uuid}`). A entry sai do horizonte
 * do alarme (`DLQ_ALARM_LOOKBACK_DAYS`) ou expira da DLQ (30 dias) sem que
 * nada tenha sido resolvido, então a issue nunca fecha sozinha: quem fecha é
 * quem republicou ou decidiu deixar o post de fora.
 */
import type { AlarmFinding } from "./alarm-issues.ts";

export const DLQ_ALARM_CHECK = "worker-dlq";

/** Só entries cujo horário agendado caiu nos últimos N dias viram achado. A
 * DLQ guarda 30 dias (`DLQ_TTL_SECONDS`); sem janela, a estreia abriria uma
 * issue para cada falha antiga já conhecida. 7 dias cobrem com folga a task
 * parada por alguns dias (ela roda a cada 6 h). */
export const DLQ_ALARM_LOOKBACK_DAYS = 7;

/** Prefixo do envio ambíguo (`SEND_UNKNOWN_PREFIX` do Worker, #11106). */
const SEND_UNKNOWN_PREFIX = "send_unknown:";

/** Teto do motivo citado na issue (o repo é público e a issue é lida no celular). */
export const DLQ_ALARM_REASON_MAX = 400;

/** O que o alarme lê de cada item do `GET /dlq` (`QueueEntry` + `key`). */
export interface DlqAlarmItem {
  key: string;
  scheduled_at?: unknown;
  destaque?: unknown;
  channel?: unknown;
  webhook_target?: unknown;
  action?: unknown;
  last_error?: unknown;
}

/** Instante embutido na key (`dlq:{iso}:{uuid}`), em ms; `null` se ilegível. */
export function dlqKeyTime(key: string): number | null {
  const first = key.indexOf(":");
  const last = key.lastIndexOf(":");
  if (first < 0 || last <= first) return null;
  const t = Date.parse(key.slice(first + 1, last));
  return Number.isFinite(t) ? t : null;
}

/** Horário do post: o da key, senão o `scheduled_at` do item. */
export function dlqItemTime(item: DlqAlarmItem): number | null {
  const fromKey = dlqKeyTime(item.key);
  if (fromKey !== null) return fromKey;
  if (typeof item.scheduled_at === "string") {
    const t = Date.parse(item.scheduled_at);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/**
 * Tira credencial do motivo antes de ir para uma issue pública. A Graph API
 * não devolve o token no erro, mas um `last_error` montado com a URL da
 * chamada levaria o parâmetro `access_token` junto (o literal com `=` é barrado em
 * `scripts/` pelo guard do #7893). Também corta string longa de
 * aparência de token (≥ 40 caracteres sem espaço). IDs de mídia e
 * `fbtrace_id` são curtos e ficam.
 */
export function redactDlqReason(reason: string): string {
  const cleaned = reason
    .replace(/((?:access_token|token|secret|password)=)[^&\s)\]"']+/gi, "$1<redacted>")
    .replace(/\b(Bearer\s+)\S+/gi, "$1<redacted>")
    .replace(/[A-Za-z0-9_\-]{40,}/g, "<redacted>");
  return cleaned.length > DLQ_ALARM_REASON_MAX ? `${cleaned.slice(0, DLQ_ALARM_REASON_MAX)}…` : cleaned;
}

/** `AAAA-MM-DD HH:mm BRT` (Brasil sem horário de verão desde 2019: UTC−3 fixo). */
export function formatBrt(ms: number): string {
  const d = new Date(ms - 3 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())} BRT`;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

/** Canal da entry: o Worker trata `channel` ausente como LinkedIn (página ou perfil, por `webhook_target`). */
export function dlqItemChannel(item: DlqAlarmItem): string {
  const channel = str(item.channel) ?? "linkedin";
  if (channel === "linkedin" && str(item.webhook_target) === "pixel") return "linkedin (perfil pessoal)";
  return channel;
}

export interface BuildDlqAlarmFindingsOptions {
  now: Date;
  lookbackDays?: number;
}

/**
 * Pura: um achado `evento` por entry da DLQ cujo horário caiu na janela.
 * Entry sem horário legível (key legacy sem `scheduled_at`) entra sempre:
 * sem data não há como provar que é antiga, e o dedup por key impede issue
 * repetida.
 */
export function buildDlqAlarmFindings(
  items: readonly DlqAlarmItem[],
  opts: BuildDlqAlarmFindingsOptions,
): AlarmFinding[] {
  const lookbackDays = opts.lookbackDays ?? DLQ_ALARM_LOOKBACK_DAYS;
  const cutoff = opts.now.getTime() - lookbackDays * 86_400_000;
  const findings: AlarmFinding[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item.key !== "string" || !item.key.startsWith("dlq:")) continue;
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    const t = dlqItemTime(item);
    if (t !== null && t < cutoff) continue;
    findings.push(buildDlqAlarmFinding(item, t));
  }
  return findings;
}

/** Item do `GET /video-fallbacks` do Worker (#16273). */
export interface VideoFallbackItem {
  key: string;
  channel?: unknown;
  destaque?: unknown;
  scheduled_at?: unknown;
  reason?: unknown;
}

/** #16273 — carrossel com vídeo do Instagram que saiu com os slides parados: o post está no ar, a causa não. */
export function buildVideoFallbackFindings(items: readonly VideoFallbackItem[], opts: BuildDlqAlarmFindingsOptions): AlarmFinding[] {
  const cutoff = opts.now.getTime() - (opts.lookbackDays ?? DLQ_ALARM_LOOKBACK_DAYS) * 86_400_000;
  return items.flatMap((item): AlarmFinding[] => {
    if (typeof item.key !== "string") return [];
    const t = Date.parse(str(item.scheduled_at) ?? "");
    if (Number.isFinite(t) && t < cutoff) return [];
    const when = Number.isFinite(t) ? formatBrt(t) : "horário desconhecido";
    const destaque = str(item.destaque) ?? "?";
    return [{
      check: DLQ_ALARM_CHECK,
      fingerprint: item.key,
      title: item.channel === "threads" // #16582
        ? `Worker social: vídeo threads/${destaque} de ${when} saiu com a reserva`
        : `Worker social: carrossel com vídeo instagram/${destaque} de ${when} saiu com os slides parados`,
      body: [
        item.channel === "threads"
          ? "O vídeo do Threads falhou e o Worker publicou a reserva da mesma entry (#16582). **O post está no ar: não republicar.**"
          : "Os vídeos do carrossel falharam e o Worker publicou os mesmos slides parados (#16273). **O post está no ar: não republicar.**",
        "",
        `Key: \`${item.key}\``,
        "",
        "**Motivo:**",
        "",
        "```",
        redactDlqReason(str(item.reason) ?? "(sem motivo gravado)"),
        "```",
        "",
        "Corrigir a causa antes do próximo carrossel animado e contar este post como estático no comparativo de formatos. Prioridade P2: o post saiu, só o formato mudou.",
      ].join("\n"),
      family: "evento",
      labels: ["bug"],
      priority: "P2",
    }];
  });
}

export function buildDlqAlarmFinding(item: DlqAlarmItem, time: number | null = dlqItemTime(item)): AlarmFinding {
  const channel = dlqItemChannel(item);
  const destaque = str(item.destaque) ?? "?";
  const action = str(item.action);
  const when = time === null ? "horário desconhecido" : formatBrt(time);
  const rawReason = str(item.last_error);
  const sendUnknown = rawReason?.startsWith(SEND_UNKNOWN_PREFIX) ?? false;
  const reason = rawReason ? redactDlqReason(rawReason) : "(sem `last_error`: entry gravada antes do #7626; ver `wrangler tail`)";
  const peca = action ? `${destaque} (${action})` : destaque;

  const title = sendUnknown
    ? `Worker social: envio ambíguo de ${channel}/${peca} (${when}), conferir o perfil`
    : `Worker social: post ${channel}/${peca} de ${when} caiu na DLQ e não saiu`;

  const whatToDo = sendUnknown
    ? [
        "O publish teve resposta ambígua (timeout, 5xx ou 2xx sem id) e o Worker NÃO refez. O post **pode ter saído**.",
        "",
        "1. Conferir o perfil na rede antes de qualquer reenvio (reenviar sem conferir pode duplicar).",
        "2. Se não saiu, republicar pela skill da peça.",
      ]
    : [
        "O Worker esgotou as tentativas (ou caiu num guard de configuração) e o post não foi publicado.",
        "",
        "1. Corrigir a causa se ela persistir (token, mídia, permissão).",
        "2. Republicar pela skill da peça (Etapa 5 da edição, retro semanal, divulgação mensal) ou decidir deixar de fora.",
      ];

  const body = [
    "A DLQ do Worker `diaria-linkedin-cron` tem uma entry nova (lida via `GET /dlq` por `scripts/worker-dlq-alarm.ts`, #14862).",
    "",
    "| Campo | Valor |",
    "|---|---|",
    `| Canal | ${channel} |`,
    `| Peça (\`destaque\`) | \`${peca}\` |`,
    `| Agendado | ${when} |`,
    `| Key | \`${item.key}\` |`,
    "",
    "**Motivo (`last_error`):**",
    "",
    "```",
    reason,
    "```",
    "",
    "## O que fazer",
    "",
    ...whatToDo,
    "",
    "Fechar esta issue depois de republicar ou decidir deixar o post de fora: ela não fecha sozinha (achado de família `evento`). A entry expira da DLQ em 30 dias; remover antes disso é opcional (`DELETE /dlq/:key`).",
  ].join("\n");

  return {
    check: DLQ_ALARM_CHECK,
    fingerprint: item.key,
    title,
    body,
    family: "evento",
    labels: ["bug"],
    priority: "P2",
  };
}
