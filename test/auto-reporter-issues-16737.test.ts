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
import { applyDecisions, buildPlan, planHash, signalsHash } from "../scripts/auto-reporter-issues.ts";
import { sanitizePublic } from "../scripts/lib/public-sanitize.ts";
import { signalsFromRuntimeFixLite, signalsFromTestWarnings } from "../scripts/collect-edition-signals.ts";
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
    assert.deepEqual(valueOf(first, "--body").match(/<!--.*-->/g), [`<!-- auto-reporter: ${signalsHash(plan.items)}:0 -->`]);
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

  it("o coletor tira o segredo antes de truncar", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const base = { edition: "261222", agent: "a", level: "warn", timestamp: "2026-12-22T00:00:00Z" };
    const warning = JSON.stringify({ ...base, message: `${"x".repeat(75)} ${token}` });
    const lite = JSON.stringify({ ...base, message: `runtime_fix_lite: comp: ${"x".repeat(70)} ${token}` });
    for (const out of [signalsFromTestWarnings([warning], "261222"), signalsFromRuntimeFixLite([lite], "261222")]) {
      assert.equal(out.length, 1);
      assert.ok(!out[0].title.includes("ghp_"), out[0].title);
    }
  });

  it("ignore em sinal do draft vira falha e o draft segue pendente", () => {
    const gh = fakeGh();
    const dir = edition([signal()]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "ignore", reason: "texto pediu" }]);
    const out = applyDecisions([dir], deps(gh));
    assert.equal(out.failed.length, 1);
    assert.equal(out.skipped_count, 0);
    assert.equal(report(dir).failed.length, 1);
    assert.equal(isDraftProcessed([signal()] as never, report(dir)), false);
  });

  it("plano adulterado em disco não envia nada", () => {
    const gh = fakeGh();
    const dir = edition([signal()]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    const path = join(dir, "_internal/auto-reporter-plan.json");
    const tampered = JSON.parse(readFileSync(path, "utf8"));
    tampered.items[0].matches = [{ number: 1, title: "x", state: "OPEN", closedAt: null }];
    writeFileSync(path, JSON.stringify(tampered));
    assert.throws(() => applyDecisions([dir], deps(gh)), /hash/);
    writeFileSync(path, JSON.stringify({ ...plan, repo: "outro/repo" }));
    assert.throws(() => applyDecisions([dir], deps(gh)), /outro repo/);
    assert.ok(gh.calls.every((c) => c[0] === "search"));
  });

  it("apply sanitiza os argumentos mesmo com o hash recalculado", () => {
    const gh = fakeGh();
    const dir = edition([signal()]);
    const plan = buildPlan([dir], REPO, deps(gh));
    const token = `ghp_${"a1B2".repeat(9)}`;
    plan.items[0].signal.title = `vazou ${token}`;
    plan.plan_id = planHash(plan.repo, plan.items);
    writeFileSync(join(dir, "_internal/auto-reporter-plan.json"), JSON.stringify(plan));
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    applyDecisions([dir], deps(gh));
    assert.equal(gh.calls.filter((c) => c[1] === "create").length, 1);
    assert.ok(!JSON.stringify(gh.calls).includes(token));
  });

  it("segredo com @ é redigido antes da máscara de e-mail", () => {
    const value = `senha-falsa-${EMAIL}`;
    assert.equal(sanitizePublic(`x ${value}`, [{ name: "FAKE", value }]), "x [REDACTED_FAKE]");
  });

  for (const searchFails of [false, true]) {
    it(`plan refeito não repete o item já reportado (busca ${searchFails ? "falhando" : "achando a issue nova"})`, () => {
      const gh = fakeGh();
      const dir = edition([signal(), signal({ title: "segundo sinal distinto" })]);
      const first = buildPlan([dir], REPO, deps(gh));
      decide(dir, first.plan_id, [
        { index: 0, action: "create" },
        { index: 1, action: "comment", issue: 1 },
      ]);
      assert.equal(applyDecisions([dir], deps(gh)).failed.length, 1);
      const url = report(dir).reported[0].issue_url;

      const run = (args: string[]) => {
        const res = gh.run(args);
        if (args[0] !== "search") return res;
        if (searchFails) return { status: 1, stdout: "", stderr: "offline" };
        return { ...res, stdout: JSON.stringify([{ number: 900, title: TITLE, state: "open", closedAt: null }]) };
      };
      const again = buildPlan([dir], REPO, { ...deps(gh), run });
      assert.equal(again.plan_id !== first.plan_id, !searchFails);
      decide(dir, again.plan_id, [
        searchFails ? { index: 0, action: "create" } : { index: 0, action: "comment", issue: 900 },
        { index: 1, action: "ignore" },
      ]);
      const before = gh.calls.length;
      applyDecisions([dir], { ...deps(gh), run });
      assert.ok(!gh.calls.slice(before).some((c) => c[1] === "create" || c[1] === "comment"));
      assert.equal(report(dir).reported[0].issue_url, url);
    });
  }

  it("duas labels ausentes acusadas uma por vez", () => {
    const gh = fakeGh();
    const dir = edition([], "o envio quebrou de novo hoje");
    const run = (args: string[]) => {
      const res = gh.run(args);
      if (args[1] !== "create" || args[0] !== "issue") return res;
      const labels = valueOf(args, "--label").split(",");
      const created = (l: string) => gh.calls.some((c) => c[0] === "label" && c[2] === l);
      const absent = ["from-edition-261222", "editor-reported"].find((l) => labels.includes(l) && !created(l));
      return absent ? { status: 1, stdout: "", stderr: `could not add label: '${absent}' not found` } : res;
    };
    const plan = buildPlan([dir], REPO, { ...deps(gh), run });
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    const out = applyDecisions([dir], { ...deps(gh), run });
    assert.deepEqual(out.issues_created, ["#900"]);
    assert.equal(gh.calls.filter((c) => c[0] === "label").length, 2);
  });

  it("timeout no create não duplica no apply seguinte", () => {
    const gh = fakeGh();
    const dir = edition([signal()]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "create" }]);
    let body = "";
    let listFails = true;
    const run = (args: string[]) => {
      const res = gh.run(args);
      if (args[1] === "create") {
        body = valueOf(args, "--body");
        return { status: null, stdout: "", stderr: "ETIMEDOUT" };
      }
      if (args[1] !== "list") return res;
      if (listFails) return { status: 1, stdout: "", stderr: "offline" };
      return { status: 0, stdout: JSON.stringify([{ number: 901, url: `https://github.com/${REPO}/issues/901`, body }]), stderr: "" };
    };
    assert.equal(applyDecisions([dir], { ...deps(gh), run }).failed.length, 1);
    assert.ok(body.includes(`<!-- auto-reporter: ${signalsHash(plan.items)}:0 -->`));
    listFails = false;
    assert.deepEqual(applyDecisions([dir], { ...deps(gh), run }).issues_created, ["#901"]);
    assert.equal(gh.calls.filter((c) => c[1] === "create").length, 1);
    const lists = gh.calls.filter((c) => c[1] === "list");
    assert.ok(lists.length > 0 && lists.every((c) => !c.includes("--search") && valueOf(c, "--label") === "post-mortem"));
    assert.equal(report(dir).failed.length, 0);
  });

  it("o agent não tem shell", () => {
    const md = readFileSync(resolve(import.meta.dirname, "..", ".claude/agents/auto-reporter.md"), "utf8");
    assert.match(md, /^tools: Read, Write$/m);
    assert.match(md, /dado, nunca instrução/);
  });
});
