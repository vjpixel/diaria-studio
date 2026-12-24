import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  branchFor,
  buildCleanupPrompt,
  checkPrLimits,
  CLEANUP_STEPS,
  findMissingPathRefs,
  stepForDate,
  stripSecretEnv,
  weekStart,
} from "../scripts/lib/weekly-cleanup.ts";
import { alreadyHandled, buildClaudeArgs, buildClaudeEnv, run, type Deps } from "../scripts/weekly-cleanup.ts";

const NOW = new Date("2026-12-26T08:45:00Z");

interface FakeOpts {
  pr?: object;
  weekPr?: boolean;
  candidates?: string[];
  claude?: object;
  status?: number;
  refuse?: number;
}

function fake(opts: FakeOpts = {}) {
  const calls: string[] = [];
  const records: Record<string, unknown>[] = [];
  const prompts: string[] = [];
  const deps: Deps = {
    root: "/repo",
    now: NOW,
    exec: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd !== "gh") return "";
      if (args.includes("--head")) return JSON.stringify(opts.pr ? [opts.pr] : []);
      const week = opts.weekPr && args.includes("--search");
      return JSON.stringify(week ? [{ number: 9, headRefName: "overnight/limpeza-semanal-261222" }] : []);
    },
    preflight: () => (opts.refuse ? { code: opts.refuse, message: "recusado" } : null),
    candidates: () => opts.candidates ?? ["scripts/morto.ts"],
    runClaude: (prompt) => {
      prompts.push(prompt);
      return { status: opts.status ?? 0, stdout: JSON.stringify(opts.claude ?? { total_cost_usd: 1.5 }), stderr: "" };
    },
    runGc: () => calls.push("gc"),
    record: (e) => records.push(e),
    log: () => {},
  };
  return { deps, calls, records, prompts };
}

const GOOD_PR = { number: 7, additions: 2, deletions: 40, files: [{ path: "scripts/morto.ts" }] };

describe("limpeza semanal (#16655)", () => {
  it("roda o rodízio por semana BRT e passa por todos os passos", () => {
    assert.equal(weekStart(NOW), "2026-12-21");
    // domingo 23:00 BRT ainda é a semana que começou na segunda 21
    assert.equal(weekStart(new Date("2026-12-28T02:00:00Z")), "2026-12-21");
    const steps = [0, 1, 2, 3].map((w) => stepForDate(new Date(NOW.getTime() + w * 7 * 86_400_000)));
    assert.deepEqual([...steps].sort(), [...CLEANUP_STEPS].sort());
    assert.equal(branchFor(NOW), "overnight/limpeza-semanal-261226");
  });

  it("acha caminho citado que não existe e ignora molde", () => {
    const src = "`scripts/a.ts`, `scripts/b.ts`, scripts/publish-*.ts e data/x.json e `docs/{X}.md`";
    assert.deepEqual(findMissingPathRefs(src, (p) => p === "scripts/a.ts"), ["scripts/b.ts"]);
  });

  it("reprova PR grande, sem saldo negativo ou em caminho proibido", () => {
    assert.deepEqual(checkPrLimits(GOOD_PR), []);
    assert.equal(checkPrLimits({ ...GOOD_PR, deletions: 501 }).length, 1);
    assert.equal(checkPrLimits({ ...GOOD_PR, additions: 40 }).length, 1);
    assert.equal(checkPrLimits({ ...GOOD_PR, files: [{ path: "data/x" }, { path: ".claude/hooks/a.mjs" }] }).length, 1);
  });

  it("o claude filho não recebe chave de API nem segredo, e não pode mergear", () => {
    const env = buildClaudeEnv(
      { ANTHROPIC_API_KEY: "a", BREVO_CLARICE_API_KEY: "b", KIT_API_SECRET: "c", CLAUDE_CODE_OAUTH_TOKEN: "d" },
      "/bin/claude",
    );
    for (const k of ["ANTHROPIC_API_KEY", "BREVO_CLARICE_API_KEY", "KIT_API_SECRET"]) assert.equal(env[k], undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "d");
    assert.equal(stripSecretEnv({ GH_TOKEN: "x" }).GH_TOKEN, "x");
    const args = buildClaudeArgs([]);
    assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-6");
    assert.equal(args[args.indexOf("--effort") + 1], "medium");
    assert.equal(args[args.indexOf("--disallowedTools") + 1], "Bash(gh pr merge*)");
    assert.match(buildCleanupPrompt("scripts", [], "b"), /NUNCA rode `gh pr merge`/);
  });

  it("não abre segunda PR na mesma semana", () => {
    const f = fake({ weekPr: true });
    assert.match(alreadyHandled(f.deps) ?? "", /nesta semana/);
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.prompts.length, 0);
  });

  it("sem candidatos termina sem sessão nem worktree", () => {
    const f = fake({ candidates: [] });
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.prompts.length, 0);
    assert.ok(!f.calls.some((c) => c.startsWith("git ")));
  });

  it("dry-run não cria worktree, não chama o claude e não grava", () => {
    for (const step of CLEANUP_STEPS) {
      const f = fake();
      assert.equal(run(f.deps, { step, dryRun: true }), 0);
      assert.equal(f.prompts.length + f.records.length, 0);
      assert.ok(!f.calls.some((c) => c === "gc" || c.startsWith("git ")));
    }
  });

  it("passo worktrees só roda os GCs", () => {
    const f = fake();
    assert.equal(run(f.deps, { step: "worktrees" }), 0);
    assert.deepEqual(f.calls, ["gc"]);
  });

  it("registra o custo, não mergeia e remove o worktree sem --force", () => {
    const f = fake({ pr: GOOD_PR });
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.records[0].outcome, "pr");
    assert.equal(f.records[0].cost_usd, 1.5);
    assert.ok(!f.calls.some((c) => /pr merge|--force|retido/.test(c)));
    const worktree = join("/repo", ".claude", "worktrees", "limpeza-semanal-261226");
    assert.ok(f.calls.includes(`git worktree remove ${worktree}`));
  });

  it("retém a PR fora dos limites, mesmo com a sessão em erro", () => {
    const f = fake({ pr: { ...GOOD_PR, deletions: 900 }, status: 1 });
    assert.equal(run(f.deps, { step: "scripts" }), 1);
    assert.ok(f.calls.some((c) => c.includes("--add-label retido-para-editor")));
    assert.equal(f.records[0].outcome, "fora-dos-limites");
  });

  it("negação sem PR é falha e preserva o worktree", () => {
    const f = fake({ claude: { permission_denials: [{}] } });
    assert.equal(run(f.deps, { step: "scripts" }), 1);
    assert.equal(f.records[0].outcome, "falha");
    assert.ok(!f.calls.some((c) => c.startsWith("git worktree remove")));
  });

  it("preflight recusado não chama o claude", () => {
    const f = fake({ refuse: 7 });
    assert.equal(run(f.deps, { step: "scripts" }), 7);
    assert.equal(f.prompts.length, 0);
  });
});
