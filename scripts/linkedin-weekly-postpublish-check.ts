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
 *
 * Exit: 0 ok (âncora confirmada ou não aplicável; e-mail enviado) · 1 argumento,
 * arquivo inválido ou e-mail que não saiu · 2 âncora reprovada (mensagem no stderr).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { sendPushNotification } from "./lib/push-notify.ts";
import { resolveLinkedinArticleTime, parseIsoCivilDate } from "./lib/social-schedule-rotation.ts";
import { resolveWeeklyLinkedinCycle, weeklyLinkedinRelDir } from "./lib/weekly-linkedin-cycle.ts";
import {
  ARTICLE_MENTION_DOM_SNIPPET,
  ARTICLE_MENTION_REL,
  auditArticleMentionAnchor,
  buildPostPublishTaskSpec,
  formatPostPublishAlert,
  parseArticleDomJson,
  type ArticleMentionAudit,
} from "./lib/linkedin-weekly-postpublish.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LOG_PREFIX = "[linkedin-weekly-postpublish-check]";

/** Pure: horário do artigo do config para a segunda `AAMMDD`. */
export function configArticleTime(config: unknown, publishMonday: string): string {
  const social = (config as { publishing?: { social?: unknown } })?.publishing?.social;
  const date = parseIsoCivilDate(`20${publishMonday.slice(0, 2)}-${publishMonday.slice(2, 4)}-${publishMonday.slice(4, 6)}`);
  return resolveLinkedinArticleTime(social as Parameters<typeof resolveLinkedinArticleTime>[0], date).time;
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
      "Uso: npx tsx scripts/linkedin-weekly-postpublish-check.ts (--article-snippet | --task-spec --date AAMMDD [--time HH:MM] | --date AAMMDD --article-dom-json ARQUIVO | --alert --date AAMMDD --note TEXTO)\n",
    );
    return 1;
  }
  const { cycle } = res;
  const cycleDir = resolve(ROOT, weeklyLinkedinRelDir(cycle));

  try {
    if (hasFlag(argv, "task-spec")) {
      const publishTime = time ?? configArticleTime(JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8")), date);
      const spec = buildPostPublishTaskSpec({ cycle, publishMonday: date, publishTime });
      process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
      return 0;
    }
    if (hasFlag(argv, "alert")) {
      if (!note) throw new Error("--alert exige --note (o problema e a correção; separe vários com ' ;; ').");
      loadProjectEnv(ROOT);
      const msg = formatPostPublishAlert({ cycle, publishMonday: date, problems: note.split(" ;; ") });
      const r = await sendPushNotification(msg, { platformConfigPath: resolve(ROOT, "platform.config.json") });
      if (!r.ok) {
        process.stderr.write(`${LOG_PREFIX} e-mail ao editor NÃO saiu: ${r.error}\n`);
        return 1;
      }
      process.stderr.write(`${LOG_PREFIX} e-mail enviado ao editor (ciclo ${cycle}).\n`);
      return 0;
    }
    if (domJson) {
      const audit = runArticleAudit({ cycleDir, cycle, domJsonPath: resolve(domJson), now: new Date() });
      process.stderr.write(`${LOG_PREFIX} ${audit.status}${audit.message ? `: ${audit.message}` : ""}\n`);
      return audit.status === "ok" || audit.status === "not-applicable" ? 0 : 2;
    }
  } catch (e) {
    process.stderr.write(`${LOG_PREFIX} ${(e as Error).message}\n`);
    return 1;
  }
  process.stderr.write(`${LOG_PREFIX} passe --task-spec, --article-dom-json ou --alert.\n`);
  return 1;
}

if (isMainModule(import.meta.url)) {
  main().then((code) => process.exit(code));
}
