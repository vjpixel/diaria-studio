/**
 * scripts/lib/claude-semanal-passes.ts (#15428)
 *
 * Carimbos dos passes de texto no rascunho do Claude em Dia
 * (`data/claude-semanal/{AAMMDD}/_internal/02-draft.json`) e a checagem de
 * folga do envio, que o `/diaria-pacote-semanal` fazia em prosa
 * (`claudeSlotCurto`, #15394).
 *
 * Carimbos, gravados no próprio rascunho (o parse do publicador ignora campos
 * a mais):
 *   - `humanizado_at`: ISO do fim do humanizador;
 *   - `clarice_at`: ISO do fim da Clarice (sugestões filtradas aplicadas);
 *   - `clarice_indisponivel`: `{ at, motivo }` quando a Clarice não revisou
 *     (exit 6 `clarice_unavailable`), para o gate dizer isso;
 *   - `passes_texto_sha`: hash dos campos de texto no momento do último
 *     carimbo.
 *
 * Na retomada, um carimbo só vale se o texto não mudou depois dele (hash
 * igual). O writer regrava o arquivo inteiro: se ele copiar os carimbos e
 * mudar o texto, o hash denuncia e os dois passes voltam a faltar. Ajuste do
 * editor depois da Clarice também invalida (texto escrito à mão passa de novo
 * pelos dois, como o pacote já pede).
 */
import { createHash } from "node:crypto";
import { claudeSemanalConfiguredSendMs, CLAUDE_SEMANAL_MIN_LEAD_MIN } from "./claude-semanal.ts";

/** Folga mínima até o envio do Claude em Dia para o pacote não correr (#15394, #13822). */
export const CLAUDE_SEMANAL_SLOT_MIN_FOLGA_MIN = 120;

/** Campos que o humanizador e a Clarice reescrevem (Passo 4 de `/diaria-claude-semanal`). */
interface DraftTextShape {
  subject?: unknown;
  subject_options?: unknown;
  intro?: unknown;
  sections?: unknown;
}

/**
 * Pure: hash dos campos de texto do rascunho (assunto, opções, intro e, por
 * item, título, resumo e "como usar"). Carimbos, `url` e `plano_gratuito` não
 * entram: mudam sem que o texto ao leitor mude.
 *
 * @pure
 */
export function claudeSemanalTextSha(draft: DraftTextShape): string {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const sections = Array.isArray(draft.sections) ? draft.sections : [];
  const payload = {
    subject: str(draft.subject),
    subject_options: Array.isArray(draft.subject_options) ? draft.subject_options.map(str) : [],
    intro: str(draft.intro),
    sections: sections.map((s) => {
      const items = Array.isArray((s as { items?: unknown })?.items) ? (s as { items: unknown[] }).items : [];
      return items.map((it) => {
        const x = (it ?? {}) as Record<string, unknown>;
        return [str(x.title), str(x.resumo), str(x.como_usar)];
      });
    }),
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

export interface ClaudeSemanalPassesStatus {
  /** O humanizador já passou sobre o texto atual. */
  humanizado: boolean;
  /** A Clarice já passou sobre o texto atual. */
  clarice: boolean;
  /** Houve carimbo, mas o texto mudou depois dele: os dois passes voltam a faltar. */
  texto_mudou: boolean;
  /** Motivo gravado quando a Clarice não revisou o texto atual (aviso do gate). */
  clarice_indisponivel: string | null;
  /** O que falta, na ordem em que roda. */
  falta: ("humanizador" | "clarice")[];
}

/**
 * Pure: o que já passou sobre o rascunho atual, lido dos carimbos.
 *
 * @pure
 */
export function claudeSemanalPassesStatus(draft: Record<string, unknown>): ClaudeSemanalPassesStatus {
  const sha = claudeSemanalTextSha(draft);
  const temCarimbo =
    typeof draft.humanizado_at === "string" || typeof draft.clarice_at === "string" || draft.clarice_indisponivel != null;
  const mesmoTexto = draft.passes_texto_sha === sha;
  const humanizado = mesmoTexto && typeof draft.humanizado_at === "string";
  const clarice = humanizado && typeof draft.clarice_at === "string";
  const ind = draft.clarice_indisponivel as { motivo?: unknown } | null | undefined;
  const clarice_indisponivel =
    humanizado && !clarice && ind && typeof ind.motivo === "string" ? ind.motivo : null;
  const falta: ("humanizador" | "clarice")[] = [];
  if (!humanizado) falta.push("humanizador");
  if (!clarice) falta.push("clarice");
  return { humanizado, clarice, texto_mudou: temCarimbo && !mesmoTexto, clarice_indisponivel, falta };
}

/**
 * Pure: carimba o fim do humanizador. Zera a Clarice: ela roda depois, sobre
 * o texto humanizado.
 *
 * No-op quando o humanizador já está carimbado sobre o texto atual (#15532):
 * `humanizado_at` presente e `passes_texto_sha` igual ao hash do texto. É a
 * retomada que repete o carimbo sem o humanizador ter mudado nada; zerar a
 * Clarice ali faria ela rodar de novo à toa e, com ela fora do ar, o gate
 * diria "Clarice não revisou" sobre um texto que ela já revisou. Se o
 * humanizador mudou o texto, o hash difere e o carimbo zera a Clarice.
 *
 * @pure
 */
export function markClaudeSemanalHumanized(draft: Record<string, unknown>, now: Date): Record<string, unknown> {
  const sha = claudeSemanalTextSha(draft);
  if (typeof draft.humanizado_at === "string" && draft.passes_texto_sha === sha) return { ...draft };
  const { clarice_at: _c, clarice_indisponivel: _i, ...rest } = draft;
  return { ...rest, humanizado_at: now.toISOString(), passes_texto_sha: sha };
}

/** Erro de ordem dos passes (Clarice antes do humanizador). */
export class ClaudeSemanalPassesError extends Error {}

/**
 * Pure: carimba o fim da Clarice (ou a indisponibilidade dela, com o motivo).
 * Exige o humanizador carimbado ANTES; o texto pode ter mudado desde ele (a
 * Clarice mexe no texto), então só a presença do carimbo é conferida.
 *
 * @pure
 */
export function markClaudeSemanalClarice(
  draft: Record<string, unknown>,
  now: Date,
  indisponivel?: string,
): Record<string, unknown> {
  if (typeof draft.humanizado_at !== "string") {
    throw new ClaudeSemanalPassesError("o humanizador não foi carimbado neste rascunho: rode `humanized` antes da Clarice");
  }
  const { clarice_at: _c, clarice_indisponivel: _i, ...rest } = draft;
  const base = { ...rest, passes_texto_sha: claudeSemanalTextSha(draft) };
  if (indisponivel !== undefined) {
    if (!indisponivel.trim()) throw new ClaudeSemanalPassesError("--indisponivel pede o motivo");
    return { ...base, clarice_indisponivel: { at: now.toISOString(), motivo: indisponivel.trim() } };
  }
  return { ...base, clarice_at: now.toISOString() };
}

export interface ClaudeSemanalSlot {
  /** `ok`: folga de 120 min ou mais; `curto`: menos que isso; `late`: o horário já passou (o publicador agenda para daqui a pouco). */
  status: "ok" | "curto" | "late";
  /** Instante configurado do envio (ISO). */
  sendAt: string;
  /** Minutos de agora até o envio configurado (negativo se já passou). */
  minutesFromNow: number;
  /** Folga abaixo de 120 min (vai ao topo do gate como `claudeSlotCurto`). */
  claudeSlotCurto: boolean;
  /** O publicador vai marcar `late: true` (#15394). */
  late: boolean;
}

/**
 * Pure (#15428): folga até o envio do Claude em Dia. Abaixo de 120 min é
 * `claudeSlotCurto`; com o horário já passado (ou a menos da antecedência
 * mínima do Kit) é `late`, e o publicador agenda para daqui a pouco. Nunca
 * muda o horário (premissa da #15394): só informa o gate.
 *
 * @pure
 */
export function claudeSemanalSlot(week: string, sendTimeBrt: string, now: Date): ClaudeSemanalSlot {
  const configured = claudeSemanalConfiguredSendMs(week, sendTimeBrt);
  const minutesFromNow = Math.floor((configured - now.getTime()) / 60_000);
  const late = minutesFromNow < CLAUDE_SEMANAL_MIN_LEAD_MIN;
  const curto = !late && minutesFromNow < CLAUDE_SEMANAL_SLOT_MIN_FOLGA_MIN;
  return {
    status: late ? "late" : curto ? "curto" : "ok",
    sendAt: new Date(configured).toISOString(),
    minutesFromNow,
    claudeSlotCurto: curto,
    late,
  };
}
