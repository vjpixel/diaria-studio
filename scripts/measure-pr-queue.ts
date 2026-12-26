#!/usr/bin/env npx tsx
/**
 * scripts/measure-pr-queue.ts (#16838)
 *
 * Medição diária do critério da fila de PRs (`scripts/lib/pr-queue-metrics.ts`).
 * Task `Diaria-Pr-Queue-Metrics`. Só lê o GitHub; acrescenta 1 linha em
 * `data/pr-queue-metrics/history.jsonl`.
 *
 * Uso: npx tsx scripts/measure-pr-queue.ts [--json] [--no-write]
 *
 * Exit 0 = mediu (atendendo ou não o critério). Exit 1 = leitura do GitHub ou
 * escrita falhou: nunca há relatório parcial. Flag desconhecida recusa antes de ler.
 *
 * @one-off-validity: permanente motivo="medição diária do critério da fila de PRs (task Diaria-Pr-Queue-Metrics)"
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, hasFlag, isMainModule, type CliSpec } from "./lib/cli-args.ts";
import { formatPrQueueReport, measurePrQueue, WINDOW_DAYS, type IssueStateLookup, type QueuePr } from "./lib/pr-queue-metrics.ts";
import { spawnGhSync } from "./lib/shared/gh-run.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = "vjpixel/diaria-studio";
const HISTORY = "data/pr-queue-metrics/history.jsonl";
const CLI_SPEC: CliSpec = {
  script: "scripts/measure-pr-queue.ts",
  booleans: ["json", "no-write"],
};
const PER_PAGE = 100;
const MAX_PAGES = 100;
const JQ =
  "[.[] | {number, title, body, headRefName: .head.ref, createdAt: .created_at, closedAt: .closed_at, mergedAt: .merged_at, " +
  "updatedAt: .updated_at, labels: [.labels[].name], author: {login: .user.login, is_bot: (.user.type == \"Bot\")}, " +
  "fork: (.head.repo.full_name != .base.repo.full_name)}]";

type ListedPr = QueuePr & { updatedAt: string };
export type GhJson = (args: string[]) => unknown;

const ghJson: GhJson = (args) => {
  const r = spawnGhSync(args, ROOT, 60_000);
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} saiu ${r.status}: ${r.stderr.trim().slice(0, 300)}`);
  return JSON.parse(r.stdout);
};

/**
 * Todas as PRs abertas mais as atualizadas desde o início da janela. As abertas
 * vêm à parte: uma parada sem atividade há 14 dias não apareceria na 2ª lista.
 */
export function listWindowPrs(gh: GhJson, windowStart: number): QueuePr[] {
  const byNumber = new Map<number, QueuePr>();
  for (const [state, stopAtWindow] of [["open", false], ["all", true]] as const) {
    let complete = false;
    for (let page = 1; page <= MAX_PAGES && !complete; page++) {
      const items = gh([
        "api",
        `repos/${REPO}/pulls?state=${state}&sort=updated&direction=desc&per_page=${PER_PAGE}&page=${page}`,
        "--jq",
        JQ,
      ]) as ListedPr[];
      if (!Array.isArray(items)) throw new Error(`página ${page} não é array`);
      for (const pr of items) byNumber.set(pr.number, pr);
      const last = items.at(-1);
      complete = items.length < PER_PAGE || (stopAtWindow && !!last && Date.parse(last.updatedAt) < windowStart);
    }
    if (!complete) throw new Error(`limite de ${MAX_PAGES} páginas atingido (state=${state})`);
  }
  return [...byNumber.values()];
}

/** `null` só para issue que não existe; outra falha de leitura derruba a medição (exit 1). */
export function readIssueState(gh: GhJson): IssueStateLookup {
  return (issue) => {
    try {
      return gh(["api", `repos/${REPO}/issues/${issue}`, "--jq", "{state, stateReason: .state_reason}"]) as {
        state: string;
        stateReason: string | null;
      };
    } catch (e) {
      if (!/HTTP (404|410)/.test((e as Error).message)) throw e;
      console.error(`[measure-pr-queue] #${issue} não existe: ${(e as Error).message}`);
      return null;
    }
  };
}

if (isMainModule(import.meta.url)) {
  const argv = process.argv.slice(2);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) process.exit(cliExit);
  try {
    const now = Date.now();
    const prs = listWindowPrs(ghJson, now - WINDOW_DAYS * 24 * 3_600_000);
    const report = measurePrQueue(prs, now, readIssueState(ghJson));
    console.log(hasFlag(argv, "json") ? JSON.stringify(report) : formatPrQueueReport(report));
    if (!hasFlag(argv, "no-write")) {
      mkdirSync(dirname(resolve(ROOT, HISTORY)), { recursive: true });
      appendFileSync(resolve(ROOT, HISTORY), JSON.stringify(report) + "\n");
    }
  } catch (e) {
    console.error(`[measure-pr-queue] ${(e as Error).message}`);
    process.exitCode = 1;
  }
}
