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
  weekStart,
} from "../scripts/lib/weekly-cleanup.ts";
import { getScheduledTaskByName } from "../scripts/lib/scheduled-tasks.ts";
import { alreadyHandled, buildClaudeArgs, buildClaudeEnv, run, type Deps } from "../scripts/weekly-cleanup.ts";

const NOW = new Date("2026-12-26T08:45:00Z");

const GOOD_PR = { number: 7, additions: 2, deletions: 40, changedFiles: 1, isDraft: true, files: [{ path: "scripts/morto.ts" }] };

/**
 * Envelope de `claude --print --output-format json`, pelo tipo SDKResultMessage:
 * https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage
 * (`total_cost_usd`, `permission_denials`, `SDKPermissionDenial`) e
 * https://code.claude.com/docs/en/headless#get-structured-output (`is_error`
 * pode ser true com `subtype: "success"`). Lido em 24/12/2026.
 */
const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 3,
  duration_ms: 1000,
  total_cost_usd: 1.5,
  usage: { input_tokens: 1, output_tokens: 1 },
  permission_denials: [] as { tool_name: string; tool_use_id: string; tool_input: Record<string, unknown> }[],
};
const DENIAL = { tool_name: "Bash", tool_use_id: "toolu_1", tool_input: {} };

interface FakeOpts {
  /** PRs que aparecem depois da sessão. */
  opened?: { view: typeof GOOD_PR; head?: string; oid?: string; title?: string }[];
  weekPr?: boolean;
  history?: { week?: string; prs?: number[] }[];
  candidates?: string[];
  claude?: object;
  status?: number;
  refuse?: number;
  failList?: boolean;
}

function fake(opts: FakeOpts = {}) {
  const calls: string[] = [];
  const records: Record<string, unknown>[] = [];
  const prompts: string[] = [];
  const candidateRoots: string[] = [];
  const opened = opts.opened ?? [];
  const deps: Deps = {
    root: "/repo",
    now: NOW,
    exec: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git") return args[0] === "rev-parse" ? "base\n" : args[0] === "log" ? "sha-sessao\nbase\n" : "";
      if (cmd !== "gh") return "";
      if (args[1] === "view") return JSON.stringify(opened.find((p) => String(p.view.number) === args[2])?.view);
      if (prompts.length) {
        if (opts.failList) throw new Error("gh fora do ar");
        return JSON.stringify(
          opened.map((p) => ({
            number: p.view.number,
            headRefName: p.head ?? "overnight/limpeza-semanal-261226",
            headRefOid: p.oid ?? "outro",
            title: p.title ?? "x",
            createdAt: "2026-12-26T09:00:00Z",
          })),
        );
      }
      const week = opts.weekPr && args.includes("--search");
      return JSON.stringify(week ? [{ number: 9, headRefName: "overnight/limpeza-semanal-261222" }] : []);
    },
    preflight: () => (opts.refuse ? { code: opts.refuse, message: "recusado" } : null),
    candidates: (_step, root) => {
      candidateRoots.push(root);
      return opts.candidates ?? ["scripts/morto.ts"];
    },
    runClaude: (prompt) => {
      prompts.push(prompt);
      return { status: opts.status ?? 0, stdout: JSON.stringify(opts.claude ?? RESULT), stderr: "" };
    },
    runGc: () => calls.push("gc"),
    record: (e) => records.push(e),
    history: () => opts.history ?? [],
    log: () => {},
  };
  return { deps, calls, records, prompts, candidateRoots };
}

const WORKTREE = join("/repo", ".claude", "worktrees", "limpeza-semanal-261226");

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

  it("reprova PR grande, sem saldo negativo, em caminho proibido ou com arquivos cortados", () => {
    assert.deepEqual(checkPrLimits(GOOD_PR), []);
    assert.equal(checkPrLimits({ ...GOOD_PR, deletions: 501 }).length, 1);
    assert.equal(checkPrLimits({ ...GOOD_PR, additions: 40 }).length, 1);
    const proibidos = [{ path: "data/x" }, { path: ".claude/hooks/a.mjs" }];
    assert.equal(checkPrLimits({ ...GOOD_PR, changedFiles: 2, files: proibidos }).length, 1);
    assert.equal(checkPrLimits({ ...GOOD_PR, changedFiles: 200 }).length, 1);
  });

  it("o claude filho não recebe chave de API nem segredo, e não pode mergear", () => {
    const env = buildClaudeEnv(
      { ANTHROPIC_API_KEY: "a", BREVO_CLARICE_API_KEY: "b", KIT_API_SECRET: "c", CLAUDE_CODE_OAUTH_TOKEN: "d" },
      "/bin/claude",
    );
    for (const k of ["ANTHROPIC_API_KEY", "BREVO_CLARICE_API_KEY", "KIT_API_SECRET"]) assert.equal(env[k], undefined);
    const extra = buildClaudeEnv({ GOOGLE_SERVICE_ACCOUNT_JSON: "x", DISCORD_WEBHOOK_URL: "y", APP_AUTH: "z" }, "/bin/claude");
    for (const k of ["GOOGLE_SERVICE_ACCOUNT_JSON", "DISCORD_WEBHOOK_URL", "APP_AUTH"]) assert.equal(extra[k], undefined);
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "d");
    assert.equal(buildClaudeEnv({ GH_TOKEN: "x" }, "/bin/claude").GH_TOKEN, "x");
    const args = buildClaudeArgs("/repo", [], () => "/drive/data");
    assert.equal(args[args.indexOf("--model") + 1], "claude-sonnet-5-6");
    assert.equal(args[args.indexOf("--effort") + 1], "medium");
    const deny: string[] = JSON.parse(args[args.indexOf("--settings") + 1]).permissions.deny;
    for (const rule of [
      "Read(//repo/.env*)",
      "Edit(//repo/data/**)",
      "Edit(//drive/data/**)",
      "Bash(gh pr merge*)",
      "Bash(gh pr ready*)",
      "Bash(gh -R*)",
      "Bash(gh --repo*)",
      "Bash(npx tsx *run-merge-train*)",
      "Bash(npx tsx *hubs-weekly-regen*)",
      "Bash(npx tsx *publish-edition-site-page*)",
      "Bash(npx tsx -e*)",
      "Bash(npx tsx --eval*)",
      "Bash(node -e*)",
      "Bash(curl*)",
    ]) {
      assert.ok(deny.includes(rule), rule);
    }
    assert.match(buildCleanupPrompt("scripts", [], "b"), /gh pr create --draft/);
    assert.match(buildCleanupPrompt("scripts", [], "b"), /NUNCA rode `gh pr merge` nem `gh pr ready`/);
  });

  it("não abre segunda PR na mesma semana", () => {
    const f = fake({ weekPr: true });
    assert.match(alreadyHandled(f.deps) ?? "", /nesta semana/);
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.prompts.length, 0);
  });

  it("a trava semanal vale para PR registrada, qualquer que seja a branch", () => {
    const f = fake({ history: [{ week: "2026-12-21", prs: [7] }] });
    assert.match(alreadyHandled(f.deps) ?? "", /#7 nesta semana/);
  });

  it("calcula os candidatos no worktree de origin/master, não no checkout compartilhado", () => {
    const f = fake();
    run(f.deps, { step: "scripts" });
    assert.deepEqual(f.candidateRoots, [WORKTREE]);
    assert.ok(f.calls.includes(`git worktree add -b overnight/limpeza-semanal-261226 ${WORKTREE} origin/master`));
  });

  it("sem candidatos termina sem sessão e remove o worktree", () => {
    const f = fake({ candidates: [] });
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.prompts.length, 0);
    assert.ok(f.calls.includes(`git worktree remove ${WORKTREE}`));
  });

  it("dry-run não chama o claude, não grava e desfaz o worktree", () => {
    for (const step of CLEANUP_STEPS) {
      const f = fake();
      assert.equal(run(f.deps, { step, dryRun: true }), 0);
      assert.equal(f.prompts.length + f.records.length, 0);
      assert.ok(!f.calls.includes("gc"));
      if (step !== "worktrees") assert.ok(f.calls.includes(`git worktree remove ${WORKTREE}-ensaio`));
    }
  });

  it("passo worktrees só roda os GCs", () => {
    const f = fake();
    assert.equal(run(f.deps, { step: "worktrees" }), 0);
    assert.deepEqual(f.calls, ["gc"]);
  });

  it("registra o custo, não mergeia e remove o worktree sem --force", () => {
    const f = fake({ opened: [{ view: GOOD_PR }] });
    assert.equal(run(f.deps, { step: "scripts" }), 0);
    assert.equal(f.records[0].outcome, "pr");
    assert.equal(f.records[0].cost_usd, 1.5);
    assert.deepEqual(f.records[0].prs, [7]);
    assert.ok(!f.calls.some((c) => /pr merge|--force|retido/.test(c)));
    assert.ok(f.calls.includes(`git worktree remove ${WORKTREE}`));
    assert.ok(f.calls.includes("gh pr ready 7"));
  });

  it("a PR só deixa de ser draft quando os limites passam e a sessão não falhou", () => {
    const fora = fake({ opened: [{ view: { ...GOOD_PR, deletions: 900 } }] });
    const erro = fake({ opened: [{ view: GOOD_PR }], status: 1 });
    const semConferencia = fake({ failList: true });
    for (const f of [fora, erro, semConferencia]) {
      run(f.deps, { step: "scripts" });
      assert.ok(!f.calls.some((c) => c.startsWith("gh pr ready")));
    }
    const jaPronta = fake({ opened: [{ view: { ...GOOD_PR, isDraft: false } }] });
    assert.equal(run(jaPronta.deps, { step: "scripts" }), 1);
    assert.ok(jaPronta.calls.includes("gh pr ready 7 --undo"));
    assert.ok(!jaPronta.calls.includes("gh pr ready 7"));
  });

  it("retém a PR fora dos limites, mesmo com a sessão em erro", () => {
    const f = fake({ opened: [{ view: { ...GOOD_PR, deletions: 900 } }], status: 1 });
    assert.equal(run(f.deps, { step: "scripts" }), 1);
    assert.ok(f.calls.some((c) => c.includes("--add-label retido-para-editor")));
    assert.equal(f.records[0].outcome, "fora-dos-limites");
  });

  it("enxerga PR aberta fora da branch pedida, pelo commit ou pelo título", () => {
    for (const extra of [{ oid: "sha-sessao" }, { title: "[limpeza-semanal] x" }]) {
      const f = fake({ opened: [{ view: { ...GOOD_PR, deletions: 900 }, head: "outra-branch", ...extra }] });
      assert.equal(run(f.deps, { step: "scripts" }), 1);
      assert.deepEqual(f.records[0].prs, [7]);
      assert.ok(f.calls.some((c) => c.includes("--pr 7 --add-label retido-para-editor")));
    }
    // PR alheia, aberta na mesma janela, fica de fora.
    const alheia = fake({ opened: [{ view: GOOD_PR, head: "develop/fix-1", oid: "base" }] });
    run(alheia.deps, { step: "scripts" });
    assert.deepEqual(alheia.records[0].prs, []);
  });

  it("registra o custo mesmo com falha depois da sessão", () => {
    const f = fake({ failList: true });
    assert.equal(run(f.deps, { step: "scripts" }), 1);
    assert.equal(f.records.length, 1);
    assert.equal(f.records[0].cost_usd, 1.5);
    assert.equal(f.records[0].outcome, "falha");
    assert.ok(!f.calls.some((c) => c.startsWith("git worktree remove")));
  });

  it("negação sem PR é falha e preserva o worktree", () => {
    const f = fake({ claude: { ...RESULT, permission_denials: [DENIAL] } });
    assert.equal(run(f.deps, { step: "scripts" }), 1);
    assert.equal(f.records[0].outcome, "falha");
    assert.ok(!f.calls.some((c) => c.startsWith("git worktree remove")));
  });

  it("preflight recusado não chama o claude", () => {
    const f = fake({ refuse: 7 });
    assert.equal(run(f.deps, { step: "scripts" }), 7);
    assert.equal(f.prompts.length, 0);
  });

  it("a task está ligada (decisão do editor, 28/12/2026)", () => {
    const task = getScheduledTaskByName("Diaria-Weekly-Cleanup");
    assert.ok(task);
    assert.notEqual(task.enabled, false);
  });
});
