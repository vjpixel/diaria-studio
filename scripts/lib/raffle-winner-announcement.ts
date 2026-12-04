/**
 * raffle-winner-announcement.ts (#14686, item 1)
 *
 * Aviso para anunciar o ganhador do sorteio ao vivo do erro intencional na
 * edição seguinte ao sorteio.
 *
 * Incidente: o sorteio de 2/12/2026 (19h) saiu sem anúncio na 261203 — a
 * edição chegou ao gate da Etapa 6 sem callout de resultado e só o editor
 * percebeu, depois do dispatch. O convite sai sozinho (`inject-champions-callout.ts`
 * lê `raffle.sorteio_do_mes`); o anúncio do resultado não tinha equivalente.
 *
 * Este é o sorteio do erro intencional (`platform.config.json` →
 * `raffle.sorteio_do_mes`), que continua. O que acabou em 1/12/2026 foi o
 * sorteio de caneca entre apoiadores do Núcleo (#14546) — outro sorteio.
 *
 * Regra (pura): a edição é "a 1ª depois do sorteio" quando
 *   - a data da edição é posterior ao dia do sorteio configurado;
 *   - a distância é de no máximo `maxGapDays` dias (teto contra
 *     `past-editions-raw.json` ausente ou defasado, que faria toda edição
 *     do mês parecer a 1ª);
 *   - nenhuma edição publicada cai estritamente entre o sorteio e a edição.
 * Nessa edição, `02-reviewed.md` precisa ter uma linha de anúncio do
 * resultado (`hasWinnerAnnouncement`). Quem consome é o invariante de
 * Stage 4 `raffle-winner-announced` (warning, antes do gate).
 */

export interface RaffleConfigLike {
  sorteio_do_mes?: { mes?: unknown; dia?: unknown };
}

export type RaffleWinnerVerdict =
  | { kind: "not-applicable"; reason: string }
  | {
      kind: "announce";
      /** YYYY-MM-DD do sorteio. */
      raffleDate: string;
      /** YYYY-MM-DD da edição. */
      editionDate: string;
      /** Ciclo AAMM dos números sorteados: o mês ANTERIOR ao do sorteio. */
      cycle: string;
    };

export const DEFAULT_RAFFLE_WINNER_MAX_GAP_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function editionToIso(edition: string): string | null {
  const m = /^(\d{2})(\d{2})(\d{2})$/.exec(edition);
  if (!m) return null;
  const y = 2000 + Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

function raffleToIso(raffle: RaffleConfigLike | null | undefined): string | null {
  const mes = raffle?.sorteio_do_mes?.mes;
  const dia = raffle?.sorteio_do_mes?.dia;
  if (typeof mes !== "string" || !/^\d{4}-\d{2}$/.test(mes)) return null;
  if (typeof dia !== "number" || !Number.isInteger(dia)) return null;
  const [y, mo] = mes.split("-").map(Number) as [number, number];
  const date = new Date(Date.UTC(y, mo - 1, dia));
  if (date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== dia) return null;
  return date.toISOString().slice(0, 10);
}

/** Ciclo AAMM do mês anterior ao do sorteio ("2026-12-02" → "2611"). */
export function cycleBeforeRaffle(raffleDate: string): string {
  const y = Number(raffleDate.slice(0, 4));
  const m = Number(raffleDate.slice(5, 7));
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  return `${String(py).slice(2)}${String(pm).padStart(2, "0")}`;
}

export function assessRaffleWinnerAnnouncement(input: {
  edition: string;
  raffle: RaffleConfigLike | null | undefined;
  /** `published_at` de `data/past-editions-raw.json` (ISO; só a data conta). */
  publishedAt: string[];
  maxGapDays?: number;
}): RaffleWinnerVerdict {
  const editionDate = editionToIso(input.edition);
  if (!editionDate) return { kind: "not-applicable", reason: "edição inválida" };
  const raffleDate = raffleToIso(input.raffle);
  if (!raffleDate) return { kind: "not-applicable", reason: "raffle.sorteio_do_mes ausente ou inválido" };
  if (editionDate <= raffleDate) return { kind: "not-applicable", reason: "edição não é posterior ao sorteio" };
  const gap = Math.round((Date.parse(editionDate) - Date.parse(raffleDate)) / MS_PER_DAY);
  const maxGap = input.maxGapDays ?? DEFAULT_RAFFLE_WINNER_MAX_GAP_DAYS;
  if (gap > maxGap) return { kind: "not-applicable", reason: `edição ${gap} dias depois do sorteio (teto ${maxGap})` };
  const between = input.publishedAt.some((ts) => {
    if (typeof ts !== "string" || ts.length < 10) return false;
    const d = ts.slice(0, 10);
    return d > raffleDate && d < editionDate;
  });
  if (between) return { kind: "not-applicable", reason: "já houve edição publicada depois do sorteio" };
  return { kind: "announce", raffleDate, editionDate, cycle: cycleBeforeRaffle(raffleDate) };
}

/** Frase de resultado: "número sorteado", "quem ganhou", "ganhou a caneca", "ganhador(a)", "vencedor(a)". */
const RESULT_PHRASE_RE = /n[úu]mero\s+sorteado|quem\s+ganhou|ganhou\s+a\s+caneca|ganhador|vencedor/i;

/**
 * `true` quando alguma linha do markdown fala de sorteio (`sorte…`) E traz uma
 * frase de resultado. Exigir as duas na mesma linha separa o anúncio (261203:
 * "Na live de ontem sorteamos a caneca… O número sorteado foi o 10, e quem
 * ganhou foi o Cezar.") do rodapé fixo ("receba um número para concorrer…, a
 * ser sorteada") e do box de apoio ("para ganhar recompensas como… sorteios").
 */
export function hasWinnerAnnouncement(md: string): boolean {
  return md.split(/\r?\n/).some((line) => /sorte/i.test(line) && RESULT_PHRASE_RE.test(line));
}

/** "2026-12-02" → "02/12". */
export function formatDayMonth(isoDate: string): string {
  return `${isoDate.slice(8, 10)}/${isoDate.slice(5, 7)}`;
}
