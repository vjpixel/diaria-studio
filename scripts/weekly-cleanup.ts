#!/usr/bin/env npx tsx
/**
 * scripts/weekly-cleanup.ts (#16655)
 *
 * Limpeza semanal, task `Diaria-Weekly-Cleanup` no `300`. Um passo por semana:
 * código morto, scripts, regras vencidas ou worktrees/branches mergeadas. Os
 * três primeiros rodam `claude -p` (assinatura, nunca API: #5608) num worktree
 * próprio e abrem no máximo UMA PR de remoção; o último só roda os dois GCs.
 * Nunca mergeia. Custo de cada rodada em `data/weekly-cleanup/runs.jsonl`.
 *
 * Exit: 0 ok ou nada a fazer; 1 falha ou PR fora dos limites (fica com
 * `retido-para-editor`); 6 workspace sem confiança; 7 auth fora da assinatura.
 *
 * Uso:
 *   npx tsx scripts/weekly-cleanup.ts
 *   npx tsx scripts/weekly-cleanup.ts --dry-run          # só mostra passo e candidatos
 *   npx tsx scripts/weekly-cleanup.ts --step scripts     # força o passo
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { collect } from "./dead-code-report.ts";
import { claudeCliEnv } from "./edicao-agendada/run-scheduled-edicao.ts";
import { applyCliAction, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { authBlocksRun, checkClaudeAuthMethod, EXIT_AUTH_NOT_SUBSCRIPTION } from "./lib/claude-auth-method.ts";
import { checkWorkspaceTrust, EXIT_WORKSPACE_UNTRUSTED } from "./lib/claude-workspace-trust.ts";
import { DISABLE_CLAUDEAI_CONNECTORS_ENV, headlessTrimSettingsArgs, listSyncedPluginNames } from "./lib/headless-context-trim.ts";
import { resolveClaudeBin } from "./lib/resolve-claude-bin.ts";
import { runTsx } from "./lib/run-tsx.ts";
import {
  BRANCH_PREFIX,
  branchFor,
  brtDate,
  buildCleanupPrompt,
  checkPrLimits,
  CLEANUP_EFFORT,
  CLEANUP_MODEL,
  CLEANUP_STEPS,
  findMissingPathRefs,
  stepForDate,
  stripSecretEnv,
  weekStart,
  type CleanupPr,
  type CleanupStep,
} from "./lib/weekly-cleanup.ts";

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
  log: (message: string) => void;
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

/** Motivo para não abrir outra PR agora, ou `null`. Falha do `gh` lança. */
export function alreadyHandled(deps: Pick<Deps, "exec" | "root" | "now">): string | null {
  const find = (extra: string[]) =>
    (
      JSON.parse(
        deps.exec("gh", ["pr", "list", "--limit", "1000", "--json", "number,headRefName", ...extra], deps.root),
      ) as { number: number; headRefName: string }[]
    ).find((p) => p.headRefName.startsWith(BRANCH_PREFIX));
  const open = find(["--state", "open"]);
  if (open) return `PR #${open.number} da limpeza ainda aberta`;
  const week = find(["--state", "all", "--search", `created:>=${weekStart(deps.now)}`]);
  return week ? `já houve a PR #${week.number} nesta semana` : null;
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

  if (step === "worktrees") {
    if (opts.dryRun) {
      deps.log(`dry-run: passo ${step}`);
      return 0;
    }
    deps.runGc(deps.root);
    deps.record({ ...base, outcome: "gc" });
    return 0;
  }

  const skip = alreadyHandled(deps);
  if (skip) {
    deps.log(`${skip}; nada a fazer.`);
    return 0;
  }
  const candidates = deps.candidates(step, deps.root);
  if (opts.dryRun) {
    deps.log(`dry-run: passo ${step}, ${candidates.length} candidato(s)\n${candidates.join("\n")}`);
    return 0;
  }
  // "regras" também pega label, ferramenta e janela vencida, que a varredura de caminho não vê.
  if (candidates.length === 0 && step !== "regras") {
    deps.record({ ...base, outcome: "sem-candidatos" });
    return 0;
  }

  const branch = branchFor(deps.now);
  const worktree = join(deps.root, ".claude", "worktrees", branch.slice("overnight/".length));
  deps.exec("git", ["fetch", "origin", "master"], deps.root);
  deps.exec("git", ["worktree", "add", "-b", branch, worktree, "origin/master"], deps.root);
  let keepWorktree = false;
  try {
    const refused = deps.preflight(worktree);
    if (refused) {
      deps.log(refused.message);
      deps.record({ ...base, outcome: "preflight", exit: refused.code });
      return refused.code;
    }
    // Sem node_modules próprio o hook de preflight do `gh pr create` não roda (#15939).
    deps.exec("npm", ["ci", "--prefer-offline"], worktree);

    keepWorktree = true;
    const r = deps.runClaude(buildCleanupPrompt(step, candidates, branch), worktree);
    const result = parseResult(r.stdout);
    const denials = Array.isArray(result.permission_denials) ? result.permission_denials.length : 0;

    // A PR é conferida mesmo com o claude saindo em erro: ele pode tê-la aberto antes.
    const [pr] = JSON.parse(
      deps.exec("gh", ["pr", "list", "--head", branch, "--state", "all", "--json", "number,additions,deletions,files"], deps.root),
    ) as CleanupPr[];
    const violations = pr ? checkPrLimits(pr) : [];
    const failed = r.status !== 0 || result.is_error === true || Object.keys(result).length === 0 || (!pr && denials > 0);
    deps.record({
      ...base,
      outcome: violations.length ? "fora-dos-limites" : failed ? "falha" : pr ? "pr" : "sem-pr",
      model: CLEANUP_MODEL,
      effort: CLEANUP_EFFORT,
      exit: r.status,
      cost_usd: result.total_cost_usd ?? null,
      num_turns: result.num_turns ?? null,
      duration_ms: result.duration_ms ?? null,
      usage: result.usage ?? null,
      permission_denials: denials,
      pr: pr?.number ?? null,
      additions: pr?.additions ?? null,
      deletions: pr?.deletions ?? null,
    });
    if (failed) deps.log(`sessão falhou (exit ${r.status}, ${denials} negação(ões)): ${r.stderr.slice(-800)}`);
    else keepWorktree = false;
    if (violations.length) {
      deps.log(`PR #${pr.number} fora dos limites, a reter: ${violations.join("; ")}`);
      deps.exec(
        process.execPath,
        ["--import", "tsx", "scripts/lib/gh-pr-safe-edit.ts", "--pr", String(pr.number), "--add-label", "retido-para-editor"],
        deps.root,
      );
    }
    return failed || violations.length ? 1 : 0;
  } finally {
    if (keepWorktree) deps.log(`worktree preservado para diagnóstico: ${worktree}`);
    else removeWorktree(deps, worktree, branch);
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

export function buildClaudeArgs(syncedPlugins: readonly string[] = listSyncedPluginNames()): string[] {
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
    "--disallowedTools",
    "Bash(gh pr merge*)",
    ...headlessTrimSettingsArgs({ syncedPlugins }),
  ];
}

export function buildClaudeEnv(env: NodeJS.ProcessEnv, claudeBin: string): NodeJS.ProcessEnv {
  const base = stripSecretEnv(claudeCliEnv(env));
  const path = [dirname(claudeBin), dirname(process.execPath), base.PATH ?? ""].filter(Boolean).join(delimiter);
  return { ...base, ...DISABLE_CLAUDEAI_CONNECTORS_ENV, DISABLE_AUTOUPDATER: "1", PATH: path };
}

function realDeps(): Deps {
  const now = new Date();
  const env = () => buildClaudeEnv(process.env, resolveClaudeBin());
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
      const r = spawnSync(resolveClaudeBin(), buildClaudeArgs(), {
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
      runTsx(resolve(root, "scripts/branch-cleanup.ts"), ["--push"], { cwd: root });
    },
    record: (entry) => {
      const dir = join(ROOT, "data", "weekly-cleanup");
      mkdirSync(dir, { recursive: true });
      appendFileSync(join(dir, "runs.jsonl"), `${JSON.stringify({ at: now.toISOString(), ...entry })}\n`);
      console.log(`${LOG_PREFIX} ${JSON.stringify(entry)}`);
    },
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
