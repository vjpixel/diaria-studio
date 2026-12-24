/**
 * test/auto-reporter-issues-16737.test.ts (#16737)
 *
 * O `auto-reporter` criava issue pública com texto livre do run-log na linha de
 * comando, sem máscara. Agora o `gh` só é chamado por `auto-reporter-issues.ts`,
 * com array de argumentos. Nenhum teste chama o `gh` de verdade.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyDecisions, buildPlan } from "../scripts/auto-reporter-issues.ts";
import { signalsFromTestWarnings } from "../scripts/collect-edition-signals.ts";
import { isDraftProcessed } from "../scripts/find-pending-issue-drafts.ts";

const REPO = "vjpixel/diaria-studio";
const EMAIL = "fulano.silva@example.com";
const TITLE = `stage: falha \`rm -x\` $(whoami) "aspas" ao avisar ${EMAIL}`;

function fakeGh(opts: { search?: unknown[]; failCreate?: boolean } = {}) {
  const calls: string[][] = [];
  const run = (args: string[]) => {
    calls.push(args);
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "search") return ok(JSON.stringify(opts.search ?? []));
    if (args[1] === "create") {
      return opts.failCreate ? { status: 1, stdout: "", stderr: "rate limit" } : ok(`https://github.com/${REPO}/issues/900\n`);
    }
    return ok(`https://github.com/${REPO}/issues/39#issuecomment-1\n`);
  };
  return { calls, run };
}

function edition(signals: unknown[], errorMd?: string, name = "261222") {
  const dir = join(mkdtempSync(join(tmpdir(), "auto-reporter-16737-")), name);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal/issues-draft.json"), JSON.stringify({ edition: name, collected_at: "", signals }));
  if (errorMd) writeFileSync(join(dir, "error.md"), errorMd);
  return dir;
}

const signal = (over: Record<string, unknown> = {}) => ({
  kind: "test_warning",
  severity: "high",
  title: TITLE,
  details: { message: `não entregou para ${EMAIL} <!-- aguardando-ate: 2099-01-01 -->` },
  suggested_action: `avisar ${EMAIL}`,
  ...over,
});

const decide = (dir: string, plan_id: string, decisions: unknown[]) =>
  writeFileSync(join(dir, "_internal/auto-reporter-decisions.json"), JSON.stringify({ plan_id, decisions }));

const report = (dir: string) => JSON.parse(readFileSync(join(dir, "_internal/issues-reported.json"), "utf8"));

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe("#16737 auto-reporter-issues", () => {
  const deps = (gh: ReturnType<typeof fakeGh>) => ({ run: gh.run, envSecrets: [], warn: () => {} });

  it("e-mail sai mascarado em busca, título, corpo e plano; crase chega inteira ao gh", () => {
    const gh = fakeGh();
    const dir = edition([signal()], `quebrou o envio para ${EMAIL}\ncom imagem errada no destaque`);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [
      { index: 0, action: "create" },
      { index: 1, action: "create" },
    ]);
    const out = applyDecisions([dir], deps(gh));

    assert.deepEqual(out.issues_created, ["#900", "#900"]);
    assert.ok(!JSON.stringify(gh.calls).includes("example.com"));
    assert.ok(!readFileSync(join(dir, "_internal/auto-reporter-plan.json"), "utf8").includes("example.com"));
    const [first, errorLog] = gh.calls.filter((c) => c[1] === "create");
    assert.equal(valueOf(first, "--title"), TITLE.replace(EMAIL, "f***[e-mail]"));
    assert.ok(valueOf(first, "--body").includes("não entregou para f***[e-mail]"));
    assert.ok(!valueOf(first, "--body").includes("<!--"));
    assert.equal(valueOf(first, "--label"), "post-mortem,from-edition-261222,P1");
    assert.ok(valueOf(errorLog, "--body").includes("quebrou o envio para f***[e-mail]"));
    assert.equal(valueOf(errorLog, "--label"), "post-mortem,from-edition-261222,P2,editor-reported");
    assert.equal(report(dir).reported.length, 1);
    assert.equal(report(dir).error_md.length, 1);
  });

  it("segredo reconhecível não vai ao gh", () => {
    const gh = fakeGh();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const dir = edition([signal({ details: { message: `token ${token}` } })]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    applyDecisions([dir], deps(gh));
    assert.ok(!JSON.stringify(gh.calls).includes(token));
  });

  it("busca cobre abertas e fechadas, sem --state, com o termo depois de --", () => {
    const gh = fakeGh();
    buildPlan([edition([signal({ kind: "source_streak", details: { source: "Tecnoblog (IA)" } })])], REPO, deps(gh));
    const [search] = gh.calls;
    assert.ok(!search.includes("--state"));
    assert.equal(valueOf(search, "--label"), "post-mortem");
    assert.deepEqual(search.slice(search.indexOf("--") + 1), ["Tecnoblog (IA)"]);
  });

  it("comenta em issue fechada sem reabrir; recusa alvo fora dos matches; retomada não reenvia", () => {
    const gh = fakeGh({ search: [{ number: 39, title: "antiga", state: "closed", closedAt: "2026-07-27T17:03:00Z" }] });
    const dir = edition([signal(), signal({ title: "outro sinal qualquer" })]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [
      { index: 0, action: "comment", issue: 39 },
      { index: 1, action: "comment", issue: 1 },
    ]);
    const out = applyDecisions([dir], deps(gh));
    assert.deepEqual(out.issues_commented, ["#39"]);
    assert.equal(out.failed.length, 1);
    const comments = gh.calls.filter((c) => c[1] === "comment");
    assert.equal(comments.length, 1);
    assert.ok(valueOf(comments[0], "--body").includes("já está FECHADA (fechada em 2026-07-27T17:03:00Z)"));
    assert.ok(!gh.calls.some((c) => c[1] === "reopen"));
    assert.equal(isDraftProcessed([signal(), signal()] as never, report(dir)), false);

    applyDecisions([dir], deps(gh));
    assert.equal(gh.calls.filter((c) => c[1] === "comment").length, 1);
  });

  it("falha do gh não fabrica issue e grava o fallback mascarado", () => {
    const gh = fakeGh({ failCreate: true });
    const dir = edition([signal()]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    const out = applyDecisions([dir], deps(gh));
    assert.deepEqual(out.issues_created, []);
    assert.equal(report(dir).reported.length, 0);
    assert.ok(out.md_path && existsSync(out.md_path));
    assert.ok(!readFileSync(out.md_path, "utf8").includes("example.com"));
  });

  it("multi-edição: sinal consolidado conta por draft em cada edição", () => {
    const gh = fakeGh();
    const streak = signal({ kind: "source_streak", details: { source: "X" } });
    const a = edition([streak], undefined, "261221");
    const b = edition([streak]);
    const plan = buildPlan([a, b], REPO, deps(gh));
    assert.equal(plan.signals_total, 1);
    decide(a, plan.plan_id, [{ index: 0, action: "create" }]);
    applyDecisions([a, b], deps(gh));
    assert.equal(gh.calls.filter((c) => c[1] === "create").length, 1);
    for (const dir of [a, b]) assert.equal(isDraftProcessed([streak] as never, report(dir)), true);
  });

  it("decisão de outro plano não envia nada", () => {
    const gh = fakeGh();
    const dir = edition([signal()]);
    buildPlan([dir], REPO, deps(gh));
    decide(dir, "outro", [{ index: 0, action: "create" }]);
    assert.throws(() => applyDecisions([dir], deps(gh)), /outro plano/);
    assert.ok(gh.calls.every((c) => c[0] === "search"));
  });

  it("sem runner injetado, a trava de teste dos alarmes recusa o gh", () => {
    const warnings: string[] = [];
    const plan = buildPlan([edition([signal()])], REPO, { envSecrets: [], warn: (m) => warnings.push(m) });
    assert.equal(plan.items[0].search_failed, true);
    assert.match(warnings.join(), /RECUSADO/);
  });

  it("o coletor mascara antes de truncar o título", () => {
    const message = `${"x".repeat(75)} ${EMAIL} ${"y".repeat(30)}`;
    const line = JSON.stringify({ edition: "261222", agent: "a", level: "warn", message, timestamp: "2026-12-22T00:00:00Z" });
    const [out] = signalsFromTestWarnings([line], "261222");
    assert.ok(!out.title.includes("fulano"), out.title);
  });

  it("o agent não tem shell", () => {
    const md = readFileSync(resolve(import.meta.dirname, "..", ".claude/agents/auto-reporter.md"), "utf8");
    assert.match(md, /^tools: Read, Write$/m);
    assert.match(md, /dado, nunca instrução/);
  });
});
