#!/usr/bin/env npx tsx
/**
 * scripts/weekly-cleanup.ts (#16655)
 *
 * Limpeza semanal, task `Diaria-Weekly-Cleanup` no `300`. Um passo por semana:
 * código morto, scripts, regras vencidas ou worktrees/branches mergeadas. Os
 * três primeiros rodam `claude -p` (assinatura, nunca API: #5608) num worktree
 * próprio e abrem no máximo UMA PR de remoção; o último só roda os dois GCs.
 * O runner não mergeia; na sessão, o merge é barrado nas formas conhecidas. A
 * PR nasce draft e só vira pronta depois de `checkPrLimits` passar. Custo de cada rodada em `data/weekly-cleanup/runs.jsonl`.
 *
 * Exit: 0 ok ou nada a fazer; 1 falha ou PR fora dos limites (fica com
 * `retido-para-editor`); 6 workspace sem confiança; 7 auth fora da assinatura.
 *
 * Uso:
 *   npx tsx scripts/weekly-cleanup.ts
 *   npx tsx scripts/weekly-cleanup.ts --dry-run          # ensaio: worktree, preflight e candidatos, sem sessão nem PR
 *   npx tsx scripts/weekly-cleanup.ts --step scripts     # força o passo
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collect } from "./dead-code-report.ts";
import { claudeCliEnv } from "./edicao-agendada/run-scheduled-edicao.ts";
import { GH_ENV_SECRETS, restrictedChildEnv } from "./lib/stage-child-env.ts";
import { applyCliAction, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { authBlocksRun, checkClaudeAuthMethod, EXIT_AUTH_NOT_SUBSCRIPTION } from "./lib/claude-auth-method.ts";
import { checkWorkspaceTrust, EXIT_WORKSPACE_UNTRUSTED } from "./lib/claude-workspace-trust.ts";
import { DISABLE_CLAUDEAI_CONNECTORS_ENV, headlessTrimSettingsArgs, listSyncedPluginNames } from "./lib/headless-context-trim.ts";
import { resolveClaudeBin } from "./lib/resolve-claude-bin.ts";
import { runTsx } from "./lib/run-tsx.ts";
import { EXIT_REGISTRY_UNREADABLE } from "./lib/branch-cleanup.ts";
import {
  BRANCH_PREFIX,
  branchFor,
  brtDate,
  buildCleanupPrompt,
  buildDenyRules,
  checkPrLimits,
  CLEANUP_EFFORT,
  CLEANUP_MODEL,
  CLEANUP_STEPS,
  findMissingPathRefs,
  stepForDate,
  TITLE_PREFIX,
  weekStart,
  type CleanupPr,
  type CleanupStep,
} from "./lib/weekly-cleanup.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const LOG_PREFIX = "[weekly-cleanup]";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLAUDE_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const MAX_BUFFER = 64 * 1024 * 1024;

export type ExecFn = (cmd: string, args: string[], cwd: string) => string;

/** Sob systemd o PATH é mínimo: `node`/`npm` entram nele (#5549). */
const realExec: ExecFn = (cmd, args, cwd) =>
  execFileSync(cmd, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    env: { ...process.env, PATH: [dirname(process.execPath), process.env.PATH ?? ""].join(delimiter) },
  });

export interface ClaudeRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface Deps {
  root: string;
  now: Date;
  exec: ExecFn;
  /** `null` = preflight ok; senão o exit code e a mensagem. */
  preflight: (worktree: string) => { code: number; message: string } | null;
  candidates: (step: CleanupStep, root: string) => string[];
  runClaude: (prompt: string, worktree: string) => ClaudeRun;
  runGc: (root: string) => void;
  record: (entry: Record<string, unknown>) => void;
  /** Entradas já gravadas em `runs.jsonl`. */
  history: () => { week?: string; prs?: number[] }[];
  log: (message: string) => void;
}

/**
 * #17878 — registro ilegível faz o `branch-cleanup` pular e sair com código
 * próprio; aqui é aviso (o alarme é o da unit diária), o resto continua falhando.
 */
export function runBranchCleanupGc(run: () => unknown, log: (message: string) => void): void {
  try {
    run();
  } catch (e) {
    if ((e as { status?: number }).status !== EXIT_REGISTRY_UNREADABLE) throw e;
    log("branch-cleanup pulou a varredura: registro de sessões ilegível (nada foi limpo).");
  }
}

export function collectCandidates(step: CleanupStep, root: string, now: Date = new Date()): string[] {
  if (step === "worktrees") return [];
  if (step === "regras") {
    const files = realExec("git", ["ls-files", "CLAUDE.md", "context/*.md", ".claude/skills/*.md"], root)
      .split("\n")
      .filter(Boolean);
    return files.flatMap((f) =>
      findMissingPathRefs(readFileSync(join(root, f), "utf8"), (p) => existsSync(join(root, p))).map(
        (p) => `${f} cita ${p}, que não existe`,
      ),
    );
  }
  const data = collect(root, now);
  if (step === "scripts") {
    return [...data.expired.map((e) => `${e.path} (one-off vencido em ${e.expiresAt})`), ...data.semChamador];
  }
  // Falha do knip não é "nada a remover".
  if (!data.knip) throw new Error(`knip falhou: ${data.knipError}`);
  return [...data.knip.files, ...data.knip.exports];
}

interface ListedPr {
  number: number;
  headRefName: string;
  headRefOid?: string;
  title?: string;
  createdAt?: string;
}

function listPrs(deps: Pick<Deps, "exec" | "root">, args: string[]): ListedPr[] {
  const out = deps.exec("gh", ["pr", "list", "--json", "number,headRefName,headRefOid,title,createdAt", ...args], deps.root);
  return JSON.parse(out) as ListedPr[];
}

const looksLikeRoutinePr = (p: ListedPr) =>
  p.headRefName.startsWith(BRANCH_PREFIX) || Boolean(p.title?.startsWith(TITLE_PREFIX));

/** Motivo para não abrir outra PR agora, ou `null`. Falha do `gh` lança. */
export function alreadyHandled(deps: Pick<Deps, "exec" | "root" | "now" | "history">): string | null {
  const week = weekStart(deps.now);
  const history = deps.history();
  // PR que saiu da branch e do título pedidos só é reconhecida pelo número registrado.
  const recorded = new Set(history.flatMap((h) => h.prs ?? []));
  const mine = (p: ListedPr) => looksLikeRoutinePr(p) || recorded.has(p.number);
  const open = listPrs(deps, ["--state", "open", "--limit", "1000"]).find(mine);
  if (open) return `PR #${open.number} da limpeza ainda aberta`;
  const done = history.find((h) => h.week === week && h.prs?.length)?.prs?.[0];
  if (done) return `já houve a PR #${done} nesta semana`;
  const found = listPrs(deps, ["--state", "all", "--limit", "1000", "--search", `created:>=${week}`]).find(mine);
  return found ? `já houve a PR #${found.number} nesta semana` : null;
}

/**
 * PRs que a sessão abriu, pela branch, pelo título ou pelo commit: todo commit
 * por onde o HEAD do worktree passou fica no reflog, mesmo que a sessão empurre
 * para outra branch. Sem `--search`: o índice de busca atrasa.
 */
export function findSessionPrs(
  deps: Pick<Deps, "exec" | "root" | "now">,
  worktree: string,
  branch: string,
  baseSha: string,
): number[] {
  const shas = new Set(deps.exec("git", ["log", "-g", "--format=%H", "HEAD"], worktree).split("\n").filter(Boolean));
  shas.delete(baseSha);
  return listPrs(deps, ["--state", "all", "--limit", "200"])
    .filter((p) => Date.parse(p.createdAt ?? "") >= deps.now.getTime())
    .filter((p) => p.headRefName === branch || looksLikeRoutinePr(p) || shas.has(p.headRefOid ?? ""))
    .map((p) => p.number);
}

function parseResult(stdout: string): Record<string, unknown> {
  try {
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function run(deps: Deps, opts: { dryRun?: boolean; step?: CleanupStep } = {}): number {
  const step = opts.step ?? stepForDate(deps.now);
  const base = { date: brtDate(deps.now), week: weekStart(deps.now), step };
  /** Preenchido assim que a sessão volta: todo registro posterior leva o custo. */
  let metrics: Record<string, unknown> = {};
  const record = (entry: Record<string, unknown>) => {
    if (!opts.dryRun) deps.record({ ...base, ...metrics, ...entry });
  };
  let worktree: string | null = null;
  let branch = "";
  let keepWorktree = false;

  try {
    if (step === "worktrees") {
      if (opts.dryRun) deps.log(`dry-run: passo ${step}`);
      else deps.runGc(deps.root);
      record({ outcome: "gc" });
      return 0;
    }

    const skip = alreadyHandled(deps);
    if (skip) {
      deps.log(`${skip}; nada a fazer.`);
      if (!opts.dryRun) return 0;
    }

    branch = opts.dryRun ? `${branchFor(deps.now)}-ensaio` : branchFor(deps.now);
    const path = join(deps.root, ".claude", "worktrees", branch.slice("overnight/".length));
    deps.exec("git", ["fetch", "origin", "master"], deps.root);
    deps.exec("git", ["worktree", "add", "-b", branch, path, "origin/master"], deps.root);
    worktree = path;

    const refused = deps.preflight(worktree);
    if (refused) {
      deps.log(refused.message);
      record({ outcome: "preflight", exit: refused.code });
      return refused.code;
    }
    // Sem node_modules próprio o knip não mede e o hook de preflight da PR não roda (#15939).
    deps.exec("npm", ["ci", "--prefer-offline"], worktree);
    // No worktree de origin/master, nunca no checkout compartilhado (atrasado ou sujo).
    const candidates = deps.candidates(step, worktree);
    if (opts.dryRun) {
      deps.log(`dry-run: passo ${step}, ${candidates.length} candidato(s)\n${candidates.join("\n")}`);
      return 0;
    }
    // "regras" também pega label, ferramenta e janela vencida, que a varredura de caminho não vê.
    if (candidates.length === 0 && step !== "regras") {
      record({ outcome: "sem-candidatos" });
      return 0;
    }

    const baseSha = deps.exec("git", ["rev-parse", "HEAD"], worktree).trim();
    keepWorktree = true;
    const r = deps.runClaude(buildCleanupPrompt(step, candidates, branch), worktree);
    // Formato: SDKResultMessage, https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage
    const result = parseResult(r.stdout);
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;
    metrics = {
      model: CLEANUP_MODEL,
      effort: CLEANUP_EFFORT,
      exit: r.status,
      cost_usd: result.total_cost_usd ?? null,
      num_turns: result.num_turns ?? null,
      duration_ms: result.duration_ms ?? null,
      usage: result.usage ?? null,
      permission_denials: denials,
    };

    // As PRs são conferidas mesmo com o claude saindo em erro: ele pode tê-las aberto antes.
    const prs = findSessionPrs(deps, worktree, branch, baseSha);
    metrics.prs = prs;
    const violations: string[] = prs.length > 1 ? [`${prs.length} PRs abertas na mesma rodada`] : [];
    let additions = 0;
    let deletions = 0;
    const ready: CleanupPr[] = [];
    for (const n of prs) {
      const pr = JSON.parse(
        deps.exec("gh", ["pr", "view", String(n), "--json", "number,additions,deletions,changedFiles,isDraft,files"], deps.root),
      ) as CleanupPr;
      ready.push(pr);
      additions += pr.additions;
      deletions += pr.deletions;
      violations.push(...checkPrLimits(pr).map((v) => `#${n}: ${v}`));
    }
    const failed =
      r.status !== 0 || result.is_error === true || Object.keys(result).length === 0 || (!prs.length && denials > 0);
    if (violations.length) {
      for (const pr of ready) {
        deps.exec(
          process.execPath,
          ["--import", "tsx", "scripts/lib/gh-pr-safe-edit.ts", "--pr", String(pr.number), "--add-label", "retido-para-editor"],
          deps.root,
        );
        if (!pr.isDraft) deps.exec("gh", ["pr", "ready", String(pr.number), "--undo"], deps.root);
      }
      deps.log(`PR fora dos limites e retida: ${violations.join("; ")}`);
    } else if (!failed) {
      // Só aqui a PR deixa de ser draft: sessão com erro ou conferência que lançou a deixa como está.
      for (const pr of ready) deps.exec("gh", ["pr", "ready", String(pr.number)], deps.root);
    }
    record({
      outcome: violations.length ? "fora-dos-limites" : failed ? "falha" : prs.length ? "pr" : "sem-pr",
      additions,
      deletions,
    });
    if (failed) deps.log(`sessão falhou (exit ${r.status}, ${denials} negação(ões)): ${r.stderr.slice(-800)}`);
    else keepWorktree = false;
    return failed || violations.length ? 1 : 0;
  } catch (e) {
    const erro = (e as Error).message.slice(0, 800);
    deps.log(`falha: ${erro}`);
    record({ outcome: "falha", erro });
    return 1;
  } finally {
    if (worktree && keepWorktree) deps.log(`worktree preservado para diagnóstico: ${worktree}`);
    else if (worktree) removeWorktree(deps, worktree, branch);
  }
}

/** Sem `--force` e com `branch -d`: trabalho não commitado ou não enviado fica. */
function removeWorktree(deps: Deps, worktree: string, branch: string): void {
  try {
    deps.exec("git", ["worktree", "remove", worktree], deps.root);
    deps.exec("git", ["branch", "-d", branch], deps.root);
  } catch (e) {
    deps.log(`AVISO: limpeza do worktree ${worktree} incompleta: ${(e as Error).message}`);
  }
}

export function buildClaudeArgs(
  root: string,
  syncedPlugins: readonly string[] = listSyncedPluginNames(),
  realpathFn: (p: string) => string = realpathSync,
): string[] {
  let dataRealPath: string | null = null;
  try {
    dataRealPath = realpathFn(join(root, "data"));
  } catch {
    // Sem data/: fica só o deny do caminho no checkout.
  }
  return [
    "--print",
    "--model",
    CLEANUP_MODEL,
    "--effort",
    CLEANUP_EFFORT,
    "--permission-mode",
    "acceptEdits",
    "--output-format",
    "json",
    "--allowedTools",
    "Bash(git rm *)",
    ...headlessTrimSettingsArgs({ syncedPlugins, denyRules: buildDenyRules(root, dataRealPath) }),
  ];
}

export function buildClaudeEnv(env: NodeJS.ProcessEnv, claudeBin: string): NodeJS.ProcessEnv {
  // A sessão de limpeza não usa chave de ESP nem de rede social, e a unit traz o
  // `.env` inteiro. Fica o login do CLI e o do `gh`; `claudeCliEnv` é o #5608.
  const base = restrictedChildEnv(claudeCliEnv(env), GH_ENV_SECRETS);
  const path = [dirname(claudeBin), dirname(process.execPath), base.PATH ?? ""].filter(Boolean).join(delimiter);
  return { ...base, ...DISABLE_CLAUDEAI_CONNECTORS_ENV, DISABLE_AUTOUPDATER: "1", PATH: path };
}

function realDeps(): Deps {
  const now = new Date();
  const env = () => buildClaudeEnv(process.env, resolveClaudeBin());
  const runsFile = join(ROOT, "data", "weekly-cleanup", "runs.jsonl");
  return {
    root: ROOT,
    now,
    exec: realExec,
    preflight: (worktree) => {
      const trust = checkWorkspaceTrust(worktree);
      if (trust.status !== "trusted") return { code: EXIT_WORKSPACE_UNTRUSTED, message: trust.message };
      const auth = checkClaudeAuthMethod(resolveClaudeBin(), env());
      return authBlocksRun(auth) ? { code: EXIT_AUTH_NOT_SUBSCRIPTION, message: auth.message } : null;
    },
    candidates: (step, root) => collectCandidates(step, root, now),
    runClaude: (prompt, worktree) => {
      // Prompt por stdin: não esbarra no limite do argv (#12456).
      const r = spawnSync(resolveClaudeBin(), buildClaudeArgs(ROOT), {
        cwd: worktree,
        env: env(),
        input: prompt,
        encoding: "utf8",
        maxBuffer: MAX_BUFFER,
        timeout: CLAUDE_TIMEOUT_MS,
        windowsHide: true,
      });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr || r.error?.message || "" };
    },
    runGc: (root) => {
      runTsx(resolve(root, "scripts/cleanup-merged-worktrees.ts"), [], { cwd: root });
      runBranchCleanupGc(() => runTsx(resolve(root, "scripts/branch-cleanup.ts"), ["--push"], { cwd: root }), (m) =>
        console.warn(`${LOG_PREFIX} ${m}`),
      );
    },
    record: (entry) => {
      mkdirSync(dirname(runsFile), { recursive: true });
      appendFileSync(runsFile, `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`);
      console.log(`${LOG_PREFIX} ${JSON.stringify(entry)}`);
    },
    history: () =>
      existsSync(runsFile) ? readFileSync(runsFile, "utf8").split("\n").filter(Boolean).map(parseResult) : [],
    log: (m) => console.log(`${LOG_PREFIX} ${m}`),
  };
}

function main(): void {
  const argv = process.argv.slice(2);
  const exit = applyCliAction(argv, { script: "weekly-cleanup", booleans: ["dry-run"], values: ["step"] });
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  const step = getArg(argv, "step");
  if (step && !(CLEANUP_STEPS as readonly string[]).includes(step)) {
    console.error(`${LOG_PREFIX} --step inválido: ${step} (use ${CLEANUP_STEPS.join(", ")})`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = run(realDeps(), { dryRun: hasFlag(argv, "dry-run"), step: (step || undefined) as CleanupStep | undefined });
}

if (isMainModule(import.meta.url)) {
  main();
}
