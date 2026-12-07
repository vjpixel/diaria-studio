#!/usr/bin/env node
/**
 * scripts/check-prev-social-status.ts (#5756)
 *
 * CLI do check 0l do Stage 0 — posts sociais da edição ANTERIOR que exigem
 * atenção do editor antes de começar a edição de hoje.
 *
 * Substitui o julgamento em prosa que vivia no playbook
 * (`orchestrator-stage-0-fallback.md` §0l). A regra antiga — "`scheduled` com
 * `scheduled_at < now` → alertar" — produzia um falso alarme de ~12 posts em
 * TODA edição, porque quatro dos cinco canais nunca saem de `scheduled` por
 * construção (ver `lib/prev-social-status.ts` para a medição). Isso é
 * exatamente o caso da regra do CLAUDE.md sobre validar estado externo com
 * TS determinístico (#573) em vez de deixar o modelo inferir.
 *
 * #14982: com `--weekly-root data/weekly`, também lê os
 * `{AAMMDD}/06-weekly-published.json` recentes e acusa o carrossel semanal do
 * TikTok adiado (`deferred_lead`) e nunca reexecutado — campo
 * `weekly_findings` no JSON (`analyzeWeeklyDeferred`).
 *
 * Sempre sai 0: é informativo, nunca bloqueia a edição.
 *
 * Uso:
 *   npx tsx scripts/check-prev-social-status.ts --file <06-social-published.json> [--weekly-root <dir>] [--json]
 *   npx tsx scripts/check-prev-social-status.ts --prev-dir <dir-da-edicao-anterior> [--weekly-root <dir>] [--json]
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs as parseArgsLib, isMainModule } from "./lib/cli-args.ts";
import {
  analyzePrevSocial,
  analyzeWeeklyDeferred,
  formatPrevSocialSummary,
  formatWeeklyDeferredSummary,
  type PrevSocialReport,
  type SocialPostLike,
  type WeeklyDeferredFinding,
} from "./lib/prev-social-status.ts";
import { NODE_STORE_FS, type StoreFs } from "./lib/social-reconcile-targets.ts";

export function loadPosts(filePath: string): SocialPostLike[] {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as { posts?: SocialPostLike[] };
  return Array.isArray(parsed.posts) ? parsed.posts : [];
}

/**
 * #14982 — `{weeklyRoot}/{AAMMDD}/06-weekly-published.json` de cada semana
 * (só diretórios de nome AAMMDD; os `{AAMMDD}-{modo}/` são do carrossel, não do
 * store). Arquivo ilegível é pulado com aviso no stderr: um store corrompido
 * não derruba o check das outras semanas.
 */
export function loadWeeklyStores(
  weeklyRoot: string,
  fs: StoreFs = NODE_STORE_FS,
): Array<{ saturday: string; posts: SocialPostLike[] }> {
  const out: Array<{ saturday: string; posts: SocialPostLike[] }> = [];
  for (const name of fs.list(weeklyRoot).filter((n) => /^\d{6}$/.test(n)).sort()) {
    const f = join(weeklyRoot, name, "06-weekly-published.json");
    if (!fs.exists(f)) continue;
    try {
      const posts = (fs.readJson(f) as { posts?: unknown } | null)?.posts;
      out.push({ saturday: name, posts: Array.isArray(posts) ? (posts as SocialPostLike[]) : [] });
    } catch (e) {
      console.error(`[check-prev-social-status] ${f} ilegível, semana pulada: ${(e as Error).message}`);
    }
  }
  return out;
}

function main(): number {
  const { values, flags } = parseArgsLib(process.argv.slice(2));

  let filePath = values["file"];
  if (!filePath && values["prev-dir"]) {
    filePath = join(values["prev-dir"], "_internal", "06-social-published.json");
  }
  const weeklyRoot = values["weekly-root"];
  if (!filePath && !weeklyRoot) {
    console.error(
      "Uso: npx tsx scripts/check-prev-social-status.ts --file <06-social-published.json> | --prev-dir <dir> [--weekly-root <dir>] [--json]",
    );
    return 2;
  }

  const now = new Date();
  // Edição anterior sem posts sociais registrados é normal (primeira
  // edição, edição histórica). Silencioso — nunca um alarme.
  const abs = filePath ? resolve(filePath) : null;
  const hasFile = abs !== null && existsSync(abs);
  const report: PrevSocialReport = hasFile ? analyzePrevSocial(loadPosts(abs), now) : { findings: [], terminalByDesign: 0, total: 0 };
  const weeklyFindings: WeeklyDeferredFinding[] = weeklyRoot ? analyzeWeeklyDeferred(loadWeeklyStores(resolve(weeklyRoot)), now) : [];
  const prevEdition = values["prev-edition"] ?? abs ?? "?";

  if (flags.has("json")) {
    console.log(JSON.stringify({ ...report, file: hasFile ? abs : null, weekly_findings: weeklyFindings }, null, 2));
    return 0;
  }

  const summary = formatPrevSocialSummary(report, prevEdition);
  if (summary) {
    console.log(summary);
  } else if (hasFile) {
    console.log(
      `edição anterior: nenhum post social exige atenção ` +
        `(${report.terminalByDesign} em estado terminal por desenho, ${report.total} no total)`,
    );
  }
  const weeklySummary = formatWeeklyDeferredSummary(weeklyFindings);
  if (weeklySummary) console.log(weeklySummary);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exit(main());
}
