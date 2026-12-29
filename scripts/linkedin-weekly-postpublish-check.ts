#!/usr/bin/env node
/**
 * scripts/linkedin-weekly-postpublish-check.ts (#14421)
 *
 * Conferência pós-publicação do artigo semanal do LinkedIn, sem depender de o
 * editor lembrar. Lógica pura e motivo em `scripts/lib/linkedin-weekly-postpublish.ts`;
 * roteiro da task em `.claude/skills/diaria-linkedin-semanal/postpublish-check-task.md`.
 *
 * Uso:
 *   # definição da task local do app desktop (JSON pro create_scheduled_task)
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --task-spec --date 261130 [--time 09:30]
 *
 *   # (o --task-spec também guarda o JSON em _internal/ln-postpublish-task-spec.json, #14447)
 *   # depois de criar a task: grava _internal/ln-postpublish-expected.json ({cycle, fireAt, ...})
 *   # com o fireAt da definição guardada pelo --task-spec (não recalcula pelo config)
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --mark-expected --date 261130 [--time 09:30]
 *
 *   # 1º passo da task (#14621): marca o início da run (_internal/ln-postpublish-started.json),
 *   # para o alarme separar "começou e parou no meio" de "nem começou"
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --mark-started --date 261130
 *
 *   # JavaScript para o javascript_tool na página do artigo publicado
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --article-snippet
 *
 *   # julga a âncora "diar.ia.br" da abertura (grava _internal/ln-article-mention.json)
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --date 261130 --article-dom-json ARQUIVO
 *
 *   # e-mail ao editor com o problema e a correção
 *   npx tsx scripts/linkedin-weekly-postpublish-check.ts --alert --date 261130 --note "problema 1 ;; problema 2"
 *
 * `--date` é a segunda-feira de PUBLICAÇÃO (AAMMDD), o mesmo `--date` do
 * `social-schedule-rotation.ts --record --kind linkedin_article`; o ciclo sai dela.
 * Sem `--time`, o horário é o do config (`resolveLinkedinArticleTime`, 09:30).
 * `--task-spec`/`--mark-expected` recusam (exit 1) `--date` que não seja
 * segunda-feira e disparo que já passou. Falha do e-mail do `--alert` também
 * vai para `data/run-log.jsonl` com level error.
 *
 * Exit: 0 ok (âncora confirmada ou não aplicável; e-mail enviado) · 1 argumento,
 * arquivo inválido ou e-mail que não saiu · 2 âncora reprovada (mensagem no stderr).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { resolveLinkedinArticleTime, parseIsoCivilDate } from "./lib/social-schedule-rotation.ts";
import { resolveWeeklyLinkedinCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import { logEvent } from "./lib/run-log.ts";
import {
  ARTICLE_MENTION_DOM_SNIPPET,
  ARTICLE_MENTION_REL,
  POSTPUBLISH_EXPECTED_REL,
  POSTPUBLISH_STARTED_REL,
  articleAuditExitCode,
  auditArticleMentionAnchor,
  buildPostPublishTaskSpec,
  formatPostPublishAlert,
  parseArticleDomJson,
  type ArticleMentionAudit,
  type PostPublishTaskSpec,
} from "./lib/linkedin-weekly-postpublish.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[linkedin-weekly-postpublish-check]";

/** Pure: horário do artigo do config para a segunda `AAMMDD`. */
export function configArticleTime(config: unknown, publishMonday: string): string {
  const social = (config as { publishing?: { social?: unknown } })?.publishing?.social;
  const date = parseIsoCivilDate(`20${publishMonday.slice(0, 2)}-${publishMonday.slice(2, 4)}-${publishMonday.slice(4, 6)}`);
  return resolveLinkedinArticleTime(social as Parameters<typeof resolveLinkedinArticleTime>[0], date).time;
}

/**
 * Manda o e-mail ao editor. Sender e logger injetáveis (teste sem rede).
 * Falha de envio vira evento `error` em `data/run-log.jsonl` (#14421): sem
 * isso, task que roda e não consegue avisar some em silêncio.
 * Devolve o exit code: 0 enviado, 1 sem `--note` ou e-mail que não saiu.
 */
export async function runPostPublishAlert(opts: {
  cycle: string;
  publishMonday: string;
  note: string | undefined;
  send: (m: { subject: string; body: string }) => Promise<{ ok: boolean; error?: string }>;
  logError: (message: string, details: Record<string, unknown>) => void;
  stderr?: (line: string) => void;
}): Promise<0 | 1> {
  const err = opts.stderr ?? ((l: string) => process.stderr.write(`${l}\n`));
  if (!opts.note || !opts.note.trim()) {
    err(`${LOG_PREFIX} --alert exige --note (o problema e a correção; separe vários com ' ;; ').`);
    return 1;
  }
  const problems = opts.note.split(" ;; ");
  const msg = formatPostPublishAlert({ cycle: opts.cycle, publishMonday: opts.publishMonday, problems });
  const r = await opts.send(msg);
  if (!r.ok) {
    err(`${LOG_PREFIX} e-mail ao editor NÃO saiu: ${r.error}`);
    opts.logError(`linkedin semanal ${opts.cycle}: e-mail da conferência pós-publicação não saiu (#14421)`, {
      cycle: opts.cycle,
      publishMonday: opts.publishMonday,
      error: r.error ?? null,
      problems,
    });
    return 1;
  }
  err(`${LOG_PREFIX} e-mail enviado ao editor (ciclo ${opts.cycle}).`);
  return 0;
}

/**
 * Definição impressa pelo `--task-spec`, guardada no ciclo (#14447). É a MESMA
 * fonte do JSON que vira a task: o `--mark-expected` lê o `fireAt` daqui em vez
 * de recalcular pelo config, que divergia quando o editor agendava com `--time`
 * e esquecia de repeti-lo no `--mark-expected`.
 */
export const POSTPUBLISH_TASK_SPEC_REL = "_internal/ln-postpublish-task-spec.json";

/** Grava a definição do `--task-spec` no ciclo (#14447). */
export function writeTaskSpec(cycleDir: string, spec: PostPublishTaskSpec): string {
  const path = resolve(cycleDir, POSTPUBLISH_TASK_SPEC_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify(spec, null, 2) + "\n");
  return path;
}

/**
 * Pure (#14447): escolhe a definição que o `--mark-expected` grava no marcador.
 * Com a definição salva pelo `--task-spec` do mesmo ciclo e segunda, ela vence:
 * é dela que saiu o `fireAt` da task criada. `--time` divergente da salva é
 * erro (a task foi criada com outro horário; rode o `--task-spec` de novo).
 * Sem definição salva (ou ilegível/de outro ciclo), recalcula com `rebuild`,
 * o caminho anterior, e devolve `source: "recalculada"` para o aviso.
 */
export function resolveMarkExpectedSpec(opts: {
  saved: unknown;
  cycle: string;
  publishMonday: string;
  time: string | undefined;
  rebuild: () => PostPublishTaskSpec;
}): { spec: PostPublishTaskSpec; source: "task-spec" | "recalculada" } {
  const s = opts.saved as Partial<PostPublishTaskSpec> | null;
  const valid =
    !!s &&
    s.cycle === opts.cycle &&
    s.publishMonday === opts.publishMonday &&
    typeof s.fireAt === "string" &&
    Number.isFinite(Date.parse(s.fireAt)) &&
    typeof s.publishTime === "string" &&
    typeof s.taskId === "string";
  if (!valid) return { spec: opts.rebuild(), source: "recalculada" };
  const spec = s as PostPublishTaskSpec;
  if (opts.time !== undefined && opts.time !== spec.publishTime) {
    throw new Error(
      `--time ${opts.time} difere do horário da task (${spec.publishTime}, ${POSTPUBLISH_TASK_SPEC_REL}): ` +
        `se a task foi criada com outro horário, rode --task-spec com o --time certo, atualize a task e repita o --mark-expected.`,
    );
  }
  return { spec, source: "task-spec" };
}

/** Grava o marcador de task criada (#14421), lido pelo alarme server-side (issue de follow-up). */
export function writeExpectedMarker(cycleDir: string, spec: PostPublishTaskSpec, now: Date): string {
  const path = resolve(cycleDir, POSTPUBLISH_EXPECTED_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(
    path,
    JSON.stringify(
      { cycle: spec.cycle, publishMonday: spec.publishMonday, publishTime: spec.publishTime, taskId: spec.taskId, fireAt: spec.fireAt, criadaEm: now.toISOString() },
      null,
      2,
    ) + "\n",
  );
  return path;
}

/** Grava o marcador de início da task (#14621), lido pelo alarme para dizer se a run começou. */
export function writeStartedMarker(cycleDir: string, cycle: string, publishMonday: string, now: Date): string {
  const path = resolve(cycleDir, POSTPUBLISH_STARTED_REL);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, JSON.stringify({ cycle, publishMonday, em: now.toISOString() }, null, 2) + "\n");
  return path;
}

/** Lê o HTML do render e o DOM do snippet, julga a âncora e grava o resultado no ciclo. */
export function runArticleAudit(opts: { cycleDir: string; cycle: string; domJsonPath: string; now: Date }): ArticleMentionAudit {
  const htmlPath = resolve(opts.cycleDir, `ln-${opts.cycle}.html`);
  if (!existsSync(htmlPath)) throw new Error(`${htmlPath} ausente: sem o render do Passo 7 não há âncora esperada.`);
  if (!existsSync(opts.domJsonPath)) throw new Error(`--article-dom-json ${opts.domJsonPath} não existe.`);
  const dom = parseArticleDomJson(readFileSync(opts.domJsonPath, "utf8"));
  const audit = auditArticleMentionAnchor(dom, readFileSync(htmlPath, "utf8"));
  writeFileAtomic(
    resolve(opts.cycleDir, ARTICLE_MENTION_REL),
    JSON.stringify({ em: opts.now.toISOString(), url: dom.url ?? null, ...audit }, null, 2) + "\n",
  );
  return audit;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (hasFlag(argv, "article-snippet")) {
    process.stdout.write(`${ARTICLE_MENTION_DOM_SNIPPET}\n`);
    return 0;
  }
  let date: string | undefined;
  let time: string | undefined;
  let domJson: string | undefined;
  let note: string | undefined;
  try {
    date = getStringArg(argv, "date", { example: "261130" });
    time = getStringArg(argv, "time", { example: "09:30" });
    domJson = getStringArg(argv, "article-dom-json");
    note = getStringArg(argv, "note");
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    return 1;
  }
  const res = date ? resolveWeeklyLinkedinCycle(date) : null;
  if (!date || !res) {
    process.stderr.write(
      "Uso: npx tsx scripts/linkedin-weekly-postpublish-check.ts (--article-snippet | (--task-spec | --mark-expected | --mark-started) --date AAMMDD [--time HH:MM] | --date AAMMDD --article-dom-json ARQUIVO | --alert --date AAMMDD --note TEXTO)\n",
    );
    return 1;
  }
  const { cycle } = res;
  const cycleDir = resolve(ROOT, weeklyLinkedinRelDir(cycle));

  try {
    if (hasFlag(argv, "mark-started")) {
      const path = writeStartedMarker(cycleDir, cycle, date, new Date());
      process.stderr.write(`${LOG_PREFIX} início da conferência gravado: ${path}\n`);
      return 0;
    }
    if (hasFlag(argv, "task-spec") || hasFlag(argv, "mark-expected")) {
      const now = new Date();
      const build = () => {
        const publishTime = time ?? configArticleTime(JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")), date);
        return buildPostPublishTaskSpec({ cycle, publishMonday: date, publishTime, now, checkoutDir: ROOT });
      };
      if (hasFlag(argv, "mark-expected")) {
        const savedPath = resolve(cycleDir, POSTPUBLISH_TASK_SPEC_REL);
        let saved: unknown = null;
        if (existsSync(savedPath)) {
          try { saved = JSON.parse(readFileSync(savedPath, "utf8")); } catch { saved = null; }
        }
        const { spec, source } = resolveMarkExpectedSpec({ saved, cycle, publishMonday: date, time, rebuild: build });
        if (source === "recalculada") {
          process.stderr.write(`${LOG_PREFIX} aviso: ${savedPath} ausente ou inválido; fireAt recalculado (${time ? "--time" : "horário do config"}).\n`);
        }
        const path = writeExpectedMarker(cycleDir, spec, now);
        process.stderr.write(`${LOG_PREFIX} marcador gravado: ${path} (fireAt ${spec.fireAt}, fonte ${source}).\n`);
        return 0;
      }
      const spec = build();
      writeTaskSpec(cycleDir, spec);
      process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
      return 0;
    }
    if (hasFlag(argv, "alert")) {
      loadProjectEnv(ROOT);
      return await runPostPublishAlert({
        cycle,
        publishMonday: date,
        note,
        send: (m) => sendPushNotification(m, { platformConfigPath: resolve(ROOT, "platform.config.json") }),
        logError: (message, details) => {
          logEvent({ edition: null, stage: null, agent: "linkedin-weekly-postpublish-check", level: "error", message, details }, ROOT);
        },
      });
    }
    if (domJson) {
      const audit = runArticleAudit({ cycleDir, cycle, domJsonPath: resolve(domJson), now: new Date() });
      process.stderr.write(`${LOG_PREFIX} ${audit.status}${audit.message ? `: ${audit.message}` : ""}\n`);
      return articleAuditExitCode(audit.status);
    }
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    return 1;
  }
  process.stderr.write(`${LOG_PREFIX} passe --task-spec, --article-dom-json ou --alert.\n`);
  return 1;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "linkedin-weekly-postpublish-check.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}
