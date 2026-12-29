/**
 * social-schedule-rotation.ts (#10305) — CLI do teste rotativo de horários.
 *
 * Fino sobre `scripts/lib/social-schedule-rotation.ts` (lógica pura). O plano
 * é determinístico e sai só de `platform.config.json` → `publishing.social`
 * (`rotation`, `fallback_schedule`, `use_melhor_time`,
 * `linkedin_weekly_article_time`), então pode ser reconstruído a qualquer
 * momento — é o registro consultável de "qual horário/tipo cada post recebeu"
 * pra medição (cruzar com `scheduled_at` real de `06-social-published.json` /
 * `06-weekly-published.json`).
 *
 * Uso:
 *   # plano inteiro da janela do teste (default: start_date..end_date)
 *   npx tsx scripts/social-schedule-rotation.ts --plan [--from AAAA-MM-DD] [--to AAAA-MM-DD] [--json]
 *
 *   # o que cada post de um dia recebe (AAAA-MM-DD ou AAMMDD)
 *   npx tsx scripts/social-schedule-rotation.ts --date 261020 [--json]
 *
 *   # #10443: edição publicada com o --day-offset manual dos publicadores —
 *   # --date vira a data da EDIÇÃO e o plano mostrado é o do dia de publicação
 *   npx tsx scripts/social-schedule-rotation.ts --date 261020 --day-offset 1
 *
 *   # só o horário (HH:MM) do artigo semanal do LinkedIn da segunda — Passo 9 de /diaria-linkedin-semanal
 *   npx tsx scripts/social-schedule-rotation.ts --linkedin-article --date 261026
 *
 *   # grava as linhas do dia em data/social-schedule-rotation.jsonl (idempotente)
 *   npx tsx scripts/social-schedule-rotation.ts --record --date 261020 [--kind weekday|weekend|linkedin_article] [--log path]
 *
 *   # #11180: post publicado FORA do horário planejado — grava o real. Exige que
 *   # o filtro deixe 1 linha só; se diferir do plano, `time` vira o real e a
 *   # linha leva `planned_time` + `time_differs_from_plan: true`
 *   npx tsx scripts/social-schedule-rotation.ts --record --date 261026 --kind linkedin_article --time 14:25
 *
 *   # #13286: linha `linkedin_article` só grava com a conferência da menção
 *   # @diar.ia.br do post de feed aprovada (`data/weekly/{cycle}/_internal/
 *   # ln-feed-post-mention.json`, de weekly-feed-post-mention-audit.ts). Ausente
 *   # ou reprovada → exit 1, nada gravado. `unverified` só passa com
 *   # --mention-visual-ok (editor confirmou à vista). --weekly-root troca o
 *   # diretório dos ciclos (default data/weekly; testes).
 *
 *   # #16091: artigo publicado direto (sem agendar). Exige --time (o horário real).
 *   # A linha leva `published_direct: true`; se a conferência do post de feed deu
 *   # `text-differs` (texto publicado difere do revisado) com a menção boa, a gravação
 *   # passa e a linha leva também `text_unreviewed: true` (ressalva: texto não revisado).
 *   npx tsx scripts/social-schedule-rotation.ts --record --date 261221 --kind linkedin_article --time 17:30 --published-direct
 *
 *   # #16094: divergência de texto aceita em artigo AGENDADO (não publicado direto): --accept-text-differs
 *   # grava só `text_unreviewed: true`, sem `published_direct`. Ambos os caminhos recusam leitura incompleta
 *   # (`textComplete: false`) e aceitam menção `unverified` junto com --mention-visual-ok.
 *   npx tsx scripts/social-schedule-rotation.ts --record --date 261221 --kind linkedin_article --accept-text-differs
 *
 *   # #16099: a trava lê a ORIGEM gravada na conferência (`origin`: `dialog` do --snippet, `published` do
 *   # --post-snippet). `mention` com `textComplete: false` nunca grava. `text-differs` com texto incompleto só grava
 *   # se a origem é `published` (post publicado mais curto, divergência aceita com --published-direct ou
 *   # --accept-text-differs): a linha leva `text_unreviewed` e `text_incomplete`. No diálogo, colagem parcial segue recusada.
 *
 * Nunca publica nem agenda nada — só lê o config e (com `--record`) escreve
 * um arquivo local.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import {
  type CivilDate,
  type RotationPlanRow,
  ROTATION_POST_TYPES,
  baseTimesFromSocial,
  buildRotationPlan,
  civilDayNumber,
  civilFromDayNumber,
  formatCivilDate,
  parseIsoCivilDate,
  readSocialRotation,
  resolveLinkedinArticleTime,
  weekdayCoverage,
} from "./lib/social-schedule-rotation.ts";
import {
  DEFAULT_ROTATION_LOG,
  type RecordedRotationRow,
  applyActualTime,
  filterUseMelhorRowsByPublished,
  formatRecordSummary,
  newRowsToRecord,
  recordRotationRows,
  recordedTimeConflict,
  rowKey,
} from "./lib/social-schedule-rotation-record.ts";
import { checkLinkedinArticleMentionGate } from "./lib/linkedin-article-mention-gate.ts";

// Reexport: a lógica de gravação mora na lib (os publicadores também gravam, #10417 finding 3).
export { DEFAULT_ROTATION_LOG, newRowsToRecord, rowKey };

const ROOT = resolve(import.meta.dirname, "..");

/** Pure: aceita "AAAA-MM-DD" ou "AAMMDD". */
export function parseCliDate(s: string): CivilDate {
  if (/^\d{6}$/.test(s)) return parseIsoCivilDate(`20${s.slice(0, 2)}-${s.slice(2, 4)}-${s.slice(4, 6)}`);
  return parseIsoCivilDate(s);
}

/**
 * Pure (#10443): dia cujo plano o `--date` mostra. Sem `--day-offset`, é o
 * próprio `--date` (comportamento de sempre). Com ele, `--date` é a data da
 * EDIÇÃO e o post sai `dayOffset` dias depois, como no `--day-offset` manual de
 * `publish-facebook.ts`/`publish-linkedin.ts` — mesma conta de
 * `publishDateForEdition` com override. Valor não inteiro lança.
 */
export function resolveCliPlanDate(ds: string, dayOffset?: string): CivilDate {
  const date = parseCliDate(ds);
  if (dayOffset === undefined) return date;
  const n = Number(dayOffset);
  if (!/^-?\d+$/.test(dayOffset.trim()) || !Number.isInteger(n)) {
    throw new Error(`--day-offset inválido: '${dayOffset}' (esperado inteiro).`);
  }
  return n === 0 ? date : civilFromDayNumber(civilDayNumber(date) + n);
}

function formatTable(rows: RotationPlanRow[]): string {
  const lines = ["data        dia  tipo              horário  fonte"];
  const wdName = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];
  for (const r of rows) {
    const d = parseIsoCivilDate(r.date);
    const wd = wdName[new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay()];
    const tipo = r.kind === "weekday" ? r.type : r.kind === "weekend" ? `carrossel-${r.day}` : "artigo-linkedin";
    lines.push(`${r.date}  ${wd}  ${tipo.padEnd(16)}  ${r.time}    ${r.source}`);
  }
  return lines.join("\n");
}

function main(): void {
  const argv = process.argv.slice(2);
  const get = (k: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const has = (k: string) => argv.includes(k);

  const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  const social = config?.publishing?.social;
  const rot = readSocialRotation(social);
  const base = baseTimesFromSocial(social);

  if (has("--linkedin-article")) {
    const ds = get("--date");
    if (!ds) throw new Error("--linkedin-article exige --date (a segunda-feira de publicação).");
    const r = resolveLinkedinArticleTime(social, parseCliDate(ds));
    if (has("--json")) console.log(JSON.stringify(r));
    else console.log(r.time);
    if (r.source === "rotation") console.error(`[rotação #10305] artigo semanal do LinkedIn: ${r.time} (semana #${r.weekIndex})`);
    return;
  }

  let from: CivilDate;
  let to: CivilDate;
  if (has("--plan")) {
    if (!rot && !get("--from")) throw new Error("rotação desligada no config — passe --from/--to pra ver o plano dos horários fixos.");
    from = get("--from") ? parseCliDate(get("--from") as string) : (rot as NonNullable<typeof rot>).start;
    to = get("--to")
      ? parseCliDate(get("--to") as string)
      : rot?.end ?? civilFromDayNumber(civilDayNumber(from) + 34);
  } else {
    const ds = get("--date");
    if (!ds) throw new Error("passe --plan, --date ou --linkedin-article --date.");
    from = to = resolveCliPlanDate(ds, has("--day-offset") ? (get("--day-offset") ?? "") : undefined);
    if (has("--day-offset") && !has("--json")) {
      console.error(`[social-schedule-rotation] edição ${ds} + --day-offset ${get("--day-offset")}: plano do dia ${formatCivilDate(from)}.`);
    }
  }

  let rows = buildRotationPlan(rot, base, from, to);
  const kind = get("--kind");
  if (kind) rows = rows.filter((r) => r.kind === kind);

  if (has("--time") && !has("--record")) throw new Error("--time só vale com --record (é o horário REAL de publicação a gravar).");

  if (has("--record")) {
    const logPath = resolve(ROOT, get("--log") ?? DEFAULT_ROTATION_LOG);
    // #10427 (review #10432): a linha `um` só é gravada se o post existiu.
    let toRecord: RotationPlanRow[] = filterUseMelhorRowsByPublished(rows, social, ROOT);
    if (has("--time")) {
      // #11180: horário real informado à mão (post publicado fora do planejado).
      toRecord = applyActualTime(toRecord, get("--time") ?? "");
      const prior = recordedTimeConflict(existsSync(logPath) ? readFileSync(logPath, "utf8") : "", toRecord[0]);
      if (prior !== null) {
        throw new Error(
          `${rowKey(toRecord[0])} já está gravada em ${logPath} com ${prior}; o registro não sobrescreve. Corrija essa linha à mão para ${toRecord[0].time}.`,
        );
      }
      const r = toRecord[0] as RecordedRotationRow;
      if (r.time_differs_from_plan) console.error(`[social-schedule-rotation] horário real ${r.time} difere do planejado ${r.planned_time} — gravado com a marca time_differs_from_plan.`);
    }
    if (has("--published-direct")) {
      // #16091: publicado direto, sem agendar: o horário do plano não vale, só o real.
      if (!has("--time")) throw new Error("--published-direct exige --time HH:MM (o horário real da publicação direta).");
      if (toRecord.length !== 1 || toRecord[0].kind !== "linkedin_article") {
        throw new Error("--published-direct só vale com --kind linkedin_article (o artigo semanal do LinkedIn).");
      }
    }
    if (has("--accept-text-differs")) {
      // #16094: aceitar a divergência de um artigo AGENDADO tem caminho próprio: não é `published_direct`.
      if (has("--published-direct")) throw new Error("--accept-text-differs (artigo agendado) e --published-direct (publicado direto) não combinam: use um só.");
      if (toRecord.length !== 1 || toRecord[0].kind !== "linkedin_article") {
        throw new Error("--accept-text-differs só vale com --kind linkedin_article (o artigo semanal do LinkedIn).");
      }
    }
    // #13286: linha do artigo semanal do LinkedIn só grava com a conferência
    // da menção @diar.ia.br do post de feed aprovada para o ciclo (#13261).
    if (toRecord.some((r) => r.kind === "linkedin_article")) {
      const article = toRecord.find((r) => r.kind === "linkedin_article") as RotationPlanRow;
      const gate = checkLinkedinArticleMentionGate({
        publishDate: article.date,
        weeklyRoot: resolve(ROOT, get("--weekly-root") ?? "data/weekly"),
        allowUnverified: has("--mention-visual-ok"),
        allowTextDiffers: has("--published-direct") || has("--accept-text-differs"),
      });
      if (!gate.ok) throw new Error(`[#13286] registro do artigo semanal recusado: ${gate.reason}`);
      console.error(`[social-schedule-rotation] menção @diar.ia.br do ciclo ${gate.cycle} conferida (${gate.status}).`);
      const unreviewed = gate.status === "text-differs";
      if (has("--published-direct") || unreviewed) {
        // #16094: `--accept-text-differs` (artigo agendado) grava só `text_unreviewed`, nunca `published_direct`.
        const direct = has("--published-direct");
        const shorter = unreviewed && gate.textIncomplete === true; // #16099: post publicado mais curto
        toRecord = toRecord.map((r) => ({
          ...r,
          ...(direct ? { published_direct: true as const } : {}),
          ...(unreviewed ? { text_unreviewed: true as const } : {}),
          ...(shorter ? { text_incomplete: true as const } : {}),
        }));
        if (unreviewed) console.error("[social-schedule-rotation] ressalva: o post de feed saiu com texto diferente do revisado (text_unreviewed gravado).");
      }
    }
    const n = recordRotationRows(logPath, toRecord);
    // #10438: "já gravada(s)" sobre o array FILTRADO, não sobre `rows`.
    console.log(formatRecordSummary(logPath, n, toRecord.length, rows.length - toRecord.length));
    return;
  }

  if (has("--json")) {
    console.log(JSON.stringify({ from: formatCivilDate(from), to: formatCivilDate(to), rotation_enabled: rot !== null, rows }, null, 2));
    return;
  }
  console.log(formatTable(rows));
  if (rot && has("--plan")) {
    const cov = weekdayCoverage(rot, rows);
    console.log(`\nCobertura dia útil (posts por horário × tipo):`);
    console.log(`horário  ${ROTATION_POST_TYPES.join("  ")}`);
    for (const [t, c] of Object.entries(cov)) {
      console.log(`${t}    ${ROTATION_POST_TYPES.map((k) => String(c[k]).padStart(2)).join("  ")}`);
    }
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "social-schedule-rotation.ts", ["record"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(`Erro: ${(e as Error).message}`);
    process.exit(1);
  }
}
