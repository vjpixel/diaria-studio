/**
 * artigo-especial-schedule.ts (#5979)
 *
 * Resolve o `--at` (agendamento LinkedIn) do Artigo Especial (skill apagada no #16524;
 * a Retrospectiva ainda usa este módulo).
 * Default = **página D+1 09:30 BRT + perfil D+2 09:30 BRT, a partir de HOJE**
 * (a página era D+1 09:00 até 25/11/2026; #10305, ver abaixo)
 * (#6014 item 1 — ver `resolveArtigoEspecialScheduledAts`). O default
 * original (decisão do editor, 23/08/2026) era D+1 no `d3_time` de
 * `publishing.social.fallback_schedule`, e foi trocado por colidir com o `d3`
 * da edição diária. O slot `d3` segue como veículo da ponte abaixo, mas com
 * `d3_time` sobrescrito (09:30) num config derivado — o `d3_time` real
 * (21:00 desde 25/11/2026, #10305; era 17:15) não entra mais no cálculo.
 *
 * **Reusa `computeScheduledAt` (`scripts/compute-social-schedule.ts`), não
 * reimplementa** — mas essa função é parametrizada por `editionDate` (AAMMDD)
 * + `destaque` (d1/d2/d3), que não é bem o vocabulário do artigo especial
 * (não há "edição" nem "destaque" aqui). Este módulo faz só a ponte: converte
 * "hoje + N dias, no horário X" pro vocabulário que `computeScheduledAt` entende
 * (`editionDate = AAMMDD de hoje`, `dayOffset = 1` página / `2` perfil,
 * `destaque = "d3"` com `d3_time` sobrescrito pelo horário X) e devolve o ISO
 * pronto. Escolher `destaque: "d3"` aqui é só uma forma de apontar pra um slot
 * de horário de `fallback_schedule` — não implica nenhuma relação com
 * um "3º destaque" de edição.
 *
 * **`toAammdd` deriva "hoje" no fuso configurado via `Intl` (`datePartsInTz`,
 * reusado de `scripts/lib/next-edition-date.ts`), nunca via `Date.getFullYear/
 * getMonth/getDate` locais.** Achado do review do #5979 (PR #6000, code-
 * reviewer + comment-analyzer, independentemente): a versão anterior lia os
 * componentes de data no fuso LOCAL do processo — correto só quando o
 * processo já roda em BRT (verdade hoje, já que a skill é `windows`-only,
 * máquina do editor), mas silenciosamente incorreto num processo rodando em
 * outro fuso (ex: CI `ubuntu-latest`, default UTC) durante a janela
 * 21:00-23:59 BRT, quando "hoje" em UTC já é "amanhã" em BRT — mesma classe
 * de bug que `scripts/compute-social-schedule.ts` já documenta e evita
 * (`timezoneOffsetIso`, incidente 260428 citado lá). Corrigido reusando o
 * mesmo padrão `Intl.DateTimeFormat` já provado em `next-edition-date.ts`,
 * em vez de reintroduzir a mesma classe de bug numa 2ª implementação.
 */

import { computeScheduledAt } from "../compute-social-schedule.ts";
import { datePartsInTz, toAammdd as datePartsToAammdd } from "./next-edition-date.ts";

interface ScheduleConfig {
  publishing?: {
    social?: {
      fallback_schedule?: { d3_time?: string; day_offset?: number };
      timezone?: string;
    };
  };
}

/** Horário default da página (D+1) — 09:30 desde 25/11/2026 (#10305); era 09:00. */
export const ARTIGO_ESPECIAL_PAGINA_TIME = "09:30";
/** Horário default do perfil pessoal (D+2, #6014). */
export const ARTIGO_ESPECIAL_PERFIL_TIME = "09:30";

/** Fallback quando `config.publishing.social.timezone` está ausente —
 *  mesmo default de `next-edition-date.ts::BRT_TIMEZONE`. */
const DEFAULT_TIMEZONE = "America/Sao_Paulo";

/** Pura: formata um `Date` como `AAMMDD` (2 dígitos de ano), no fuso
 *  informado (default BRT) — via `Intl`, nunca componentes locais do
 *  processo (ver docstring do módulo). */
export function toAammdd(date: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  return datePartsToAammdd(datePartsInTz(date, timeZone));
}

/**
 * Valida que uma string `--at` é um ISO 8601 parseável e no futuro (relativo
 * a `now`). Lança com mensagem acionável se não for — nunca aceita silenciosamente
 * uma data no passado (agendar um post no passado falha na plataforma de
 * forma confusa).
 */
export function validateExplicitAt(at: string, now: number = Date.now()): string {
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) {
    throw new Error(`--at inválido: "${at}" não é um ISO 8601 parseável (ex: 2026-09-02T17:30:00-03:00).`);
  }
  if (ms <= now) {
    throw new Error(`--at "${at}" está no passado (agora: ${new Date(now).toISOString()}).`);
  }
  return at;
}

/**
 * Resolve o `scheduled_at` final:
 *   - `at` explícito (já validado por `validateExplicitAt`) → usa como está.
 *   - omitido → página D+1 09:30 / perfil D+2 09:30 BRT a partir de `now` (default `Date.now()`),
 *     via `computeScheduledAt` (reuso, ver docstring do módulo). "Hoje" é
 *     derivado no fuso de `config.publishing.social.timezone` (fallback BRT
 *     se ausente) — mesmo fuso que `computeScheduledAt` usa pro resto do
 *     cálculo, nunca o fuso local do processo.
 *
 * **#6014 item 1:** o default único D+1 17:30 foi SUBSTITUÍDO — nasceu
 * colidindo com o `d3` da edição diária (mesmo minuto, mesma página; visto
 * na fila do Worker em 23/08). Decisão do editor ao vivo:
 *   - **Página: D+1 09:00 BRT** (abria o dia, 45min antes do `d1` das 09:45);
 *   - **Perfil: D+2 09:30 BRT** (dia seguinte ao da página).
 * Agenda resultante na época: `09:00 weekly-pagina | 09:45 d1 | 12:15 d2 | 17:15 d3`.
 * Desde 25/11/2026 (#10305) a grade da diária é `09:00 um | 12:00 d2 |
 * 18:00 d1 | 21:00 d3`: o 09:00 da página caía no minuto do Use Melhor do dia
 * útil, e o planner de divulgação (#10819) só enxerga o que já está agendado
 * (fila do Worker, Facebook, Buffer, stores), não a grade do config para um
 * dia ainda sem store. Por isso a página foi para **09:30**
 * (`ARTIGO_ESPECIAL_PAGINA_TIME`), fora do minuto do Use Melhor.
 * `resolveArtigoEspecialScheduledAt` (singular) continua existindo por
 * compat e agora devolve o horário da PÁGINA; o par completo vem de
 * `resolveArtigoEspecialScheduledAts`.
 */
export function resolveArtigoEspecialScheduledAts(
  config: ScheduleConfig,
  input: { at?: string; now?: number; baseDate?: string; disablePastSlotShift?: boolean } = {},
): { pagina: string; perfil: string } {
  if (input.at) {
    const at = validateExplicitAt(input.at, input.now ?? Date.now());
    return { pagina: at, perfil: at };
  }

  const now = input.now ?? Date.now();
  const timeZone = config.publishing?.social?.timezone ?? DEFAULT_TIMEZONE;
  // #9474: `baseDate` explícito (AAAA-MM-DD ou AAMMDD) troca o "hoje" pela
  // data de referência do caller — a Retrospectiva do Mês ancora a agenda na
  // data do ENVIO do e-mail (#9473, 1º sábado do mês), não no dia em que a
  // skill rodou. Omitido = hoje no fuso configurado (comportamento de sempre).
  const today = input.baseDate ? normalizeBaseDate(input.baseDate) : toAammdd(new Date(now), timeZone);

  // Deriva configs sintéticos com o horário do slot — computeScheduledAt lê
  // o horário de `fallback_schedule.{destaque}_time`; sobrescrever o valor
  // num config derivado evita tocar no platform.config.json compartilhado.
  const withTime = (time: string): ScheduleConfig => ({
    ...config,
    publishing: {
      ...config.publishing,
      social: {
        ...config.publishing?.social,
        fallback_schedule: {
          ...config.publishing?.social?.fallback_schedule,
          d3_time: time,
        },
      },
    },
  });

  return {
    pagina: computeScheduledAt({
      config: withTime(ARTIGO_ESPECIAL_PAGINA_TIME),
      editionDate: today,
      destaque: "d3",
      platform: "linkedin",
      dayOffsetOverride: 1,
      now,
      disablePastSlotShift: input.disablePastSlotShift ?? false,
      // #10305: horário do artigo especial é decisão própria — nunca gira com a diária.
      applyRotation: false,
    }),
    perfil: computeScheduledAt({
      config: withTime(ARTIGO_ESPECIAL_PERFIL_TIME),
      editionDate: today,
      destaque: "d3",
      platform: "linkedin",
      dayOffsetOverride: 2,
      now,
      disablePastSlotShift: input.disablePastSlotShift ?? false,
      // #10305: horário do artigo especial é decisão própria — nunca gira com a diária.
      applyRotation: false,
    }),
  };
}

/**
 * Pura: normaliza uma data-base explícita (`AAAA-MM-DD` ou `AAMMDD`) para
 * `AAMMDD`. Lança em formato/data inválidos — uma data-base mal lida agendaria
 * os posts no dia errado sem erro nenhum.
 */
export function normalizeBaseDate(baseDate: string): string {
  const s = baseDate.trim();
  let yy: string, mm: string, dd: string;
  const iso = /^20(\d{2})-(\d{2})-(\d{2})$/.exec(s);
  const short = /^(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (iso) [, yy, mm, dd] = iso;
  else if (short) [, yy, mm, dd] = short;
  else throw new Error(`data-base inválida: "${baseDate}" (esperado AAAA-MM-DD ou AAMMDD).`);
  const y = 2000 + Number(yy);
  const m = Number(mm);
  const d = Number(dd);
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) {
    throw new Error(`data-base inválida: "${baseDate}" não é uma data do calendário.`);
  }
  return `${yy}${mm}${dd}`;
}

/** Compat (#5979/#6014): devolve só o horário da PÁGINA (D+1 09:30 BRT desde #10305). */
export function resolveArtigoEspecialScheduledAt(
  config: ScheduleConfig,
  input: { at?: string; now?: number } = {},
): string {
  return resolveArtigoEspecialScheduledAts(config, input).pagina;
}
