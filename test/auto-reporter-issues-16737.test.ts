/**
 * test/auto-reporter-issues-16737.test.ts (#16737)
 *
 * O `auto-reporter` criava issue pública com texto livre do run-log na linha de
 * comando, sem máscara. Agora o `gh` só é chamado por `auto-reporter-issues.ts`,
 * com array de argumentos. Nenhum teste chama o `gh` de verdade.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { applyDecisions, buildPlan, citedRefs, marker, MAX_CITED_REFS, planHash } from "../scripts/auto-reporter-issues.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";
import { errorLogKey, signalKey } from "../scripts/lib/auto-reporter-keys.ts";
import {
  loadSecretsOrThrow,
  OMITTED_TEXT,
  sanitizePublic,
  sanitizePublicOrOmit,
} from "../scripts/lib/public-sanitize.ts";
import { signalsFromRuntimeFixLite, signalsFromTestWarnings } from "../scripts/collect-edition-signals.ts";
import { findPendingDrafts, isDraftProcessed } from "../scripts/find-pending-issue-drafts.ts";

const REPO = "vjpixel/diaria-studio";
const EMAIL = "fulano.silva@example.com";
const TITLE = `stage: falha \`rm -x\` $(whoami) "aspas" ao avisar ${EMAIL}`;

/**
 * Formatos das respostas do `gh` 2.46.0, capturados em 24/12/2026 só com
 * leitura neste repo (dados trocados por fictícios):
 * - `search issues --json number,title,state,closedAt`: array; `state`
 *   minúsculo, `closedAt` "0001-01-01T00:00:00Z" em issue aberta.
 * - `issue list --json number,url,body`: array de objetos com esses campos.
 * - `issue view N --json url,body,comments`: objeto; cada comentário tem
 *   `url` e `body` (entre outros campos).
 * - `issue create` / `issue comment`: imprimem a URL em stdout
 *   (https://cli.github.com/manual/gh_issue_create e .../gh_issue_comment).
 * - label ausente: `could not add label: '<nome>' not found` em stderr, texto
 *   do código do gh (cli/cli, `api/queries_repo.go` + `pkg/cmd/issue/create`);
 *   não capturado ao vivo, porque exigiria tentar criar uma issue.
 */
function fakeGh(opts: { search?: unknown[]; failCreate?: boolean } = {}) {
  const calls: string[][] = [];
  const issues: { number: number; url: string; body: string }[] = [];
  const comments: { issue: string; url: string; body: string }[] = [];
  const run = (args: string[]) => {
    calls.push(args);
    const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
    if (args[0] === "search") return ok(JSON.stringify(opts.search ?? []));
    if (args[1] === "list") return ok(JSON.stringify(issues));
    if (args[1] === "view") {
      const url = `https://github.com/${REPO}/issues/${args[2]}`;
      return ok(JSON.stringify({ url, body: "", comments: comments.filter((c) => c.issue === args[2]) }));
    }
    if (args[1] === "create" && args[0] === "issue") {
      if (opts.failCreate) return { status: 1, stdout: "", stderr: "rate limit" };
      const number = 900 + issues.length;
      const url = `https://github.com/${REPO}/issues/${number}`;
      issues.push({ number, url, body: valueOf(args, "--body") });
      return ok(`${url}\n`);
    }
    if (args[1] === "comment") {
      const url = `https://github.com/${REPO}/issues/${args[2]}#issuecomment-${comments.length + 1}`;
      comments.push({ issue: args[2], url, body: valueOf(args, "--body") });
      return ok(`${url}\n`);
    }
    return ok("");
  };
  return { calls, run, issues, comments };
}

const creates = (gh: { calls: string[][] }) => gh.calls.filter((c) => c[0] === "issue" && c[1] === "create");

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

    assert.deepEqual(out.issues_created, ["#900", "#901"]);
    assert.ok(!JSON.stringify(gh.calls).includes("example.com"));
    assert.ok(!readFileSync(join(dir, "_internal/auto-reporter-plan.json"), "utf8").includes("example.com"));
    const [first, errorLog] = gh.calls.filter((c) => c[1] === "create");
    assert.equal(valueOf(first, "--title"), TITLE.replace(EMAIL, "f***[e-mail]"));
    assert.ok(valueOf(first, "--body").includes("não entregou para f***[e-mail]"));
    assert.deepEqual(valueOf(first, "--body").match(/<!--.*-->/g), [marker(signalKey("261222", signal()))]);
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
    for (const dir of [a, b]) assert.equal(isDraftProcessed([streak] as never, report(dir), basename(dir)), true);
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
      assert.notEqual(again.plan_id, first.plan_id);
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
      if (args[1] !== "create" || args[0] !== "issue") return gh.run(args);
      const labels = valueOf(args, "--label").split(",");
      const created = (l: string) => gh.calls.some((c) => c[0] === "label" && c[2] === l);
      const absent = ["from-edition-261222", "editor-reported"].find((l) => labels.includes(l) && !created(l));
      return absent ? { status: 1, stdout: "", stderr: `could not add label: '${absent}' not found` } : gh.run(args);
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
    let listFails = false;
    const run = (args: string[]) => {
      const res = gh.run(args);
      if (args[1] === "create") {
        listFails = true; // a conferência logo depois do timeout também falha
        return { status: null, stdout: "", stderr: "ETIMEDOUT" };
      }
      if (args[1] === "list" && listFails) return { status: 1, stdout: "", stderr: "offline" };
      return res;
    };
    assert.equal(applyDecisions([dir], { ...deps(gh), run }).failed.length, 1);
    assert.ok(gh.issues[0].body.includes(marker(signalKey("261222", signal()))));
    listFails = false;
    assert.deepEqual(applyDecisions([dir], { ...deps(gh), run }).issues_created, ["#900"]);
    assert.equal(creates(gh).length, 1);
    const lists = gh.calls.filter((c) => c[1] === "list");
    assert.ok(lists.length > 0 && lists.every((c) => !c.includes("--search") && valueOf(c, "--label") === "post-mortem"));
    assert.equal(report(dir).failed.length, 0);
  });

  const alpha = signal({ title: "sinal alpha do teste" });
  const beta = signal({ title: "sinal beta do teste" });
  const gamma = signal({ title: "sinal gamma do teste" });

  /** Roda plan + apply; `actions` por título do sinal (default: create). */
  function round(dirs: string[], gh: ReturnType<typeof fakeGh>, run: GhRunFn = gh.run, warnings: string[] = []) {
    const d = { ...deps(gh), run, warn: (m: string) => warnings.push(m) };
    const plan = buildPlan(dirs, REPO, d);
    decide(dirs[0], plan.plan_id, plan.items.map((i) => ({ index: i.index, action: "create" })));
    return applyDecisions(dirs, d);
  }

  const betaFails = (gh: ReturnType<typeof fakeGh>) => (args: string[]) =>
    args[1] === "create" && valueOf(args, "--title").includes("beta")
      ? { status: 1, stdout: "", stderr: "rate limit" }
      : gh.run(args);

  it("retomada com outro conjunto de edições não reenvia nem apaga o registro", () => {
    const gh = fakeGh();
    const a = edition([alpha, beta], undefined, "261221");
    const b = edition([gamma]);
    assert.equal(round([a], gh, betaFails(gh)).failed.length, 1);

    writeFileSync(join(a, "error.md"), "o envio quebrou de novo hoje");
    const out = round([a, b], gh);

    assert.equal(out.failed.length, 0);
    assert.equal(creates(gh).filter((c) => valueOf(c, "--title").includes("alpha")).length, 1);
    assert.deepEqual(
      report(a).reported.map((e: { issue_url: string }) => basename(e.issue_url)),
      ["900", "901"],
    );
    assert.equal(report(a).error_md.length, 1);
    assert.equal(report(b).reported.length, 1);
    assert.equal(isDraftProcessed([alpha, beta] as never, report(a), "261221"), true);
    assert.equal(isDraftProcessed([gamma] as never, report(b), "261222"), true);
  });

  it("sinal consolidado com origem nova comenta na issue anterior, só com a chave nova", () => {
    const gh = fakeGh();
    const streak = signal({ kind: "source_streak", details: { source: "X" } });
    const a = edition([streak], undefined, "261221");
    const b = edition([streak]);
    round([a], gh);
    round([a, b], gh);
    assert.equal(creates(gh).length, 1);
    assert.equal(report(a).reported.length, 1);
    assert.equal(report(b).reported[0].issue_url, report(a).reported[0].issue_url);
    assert.equal(report(b).reported[0].action, "commented");
    assert.equal(isDraftProcessed([streak] as never, report(b), "261222"), true);
    assert.equal(gh.comments.length, 1);
    assert.ok(gh.comments[0].body.includes(marker(signalKey("261222", streak))));
    assert.ok(!gh.comments[0].body.includes(marker(signalKey("261221", streak))));
    round([a, b], gh);
    assert.equal(gh.comments.length, 1);
  });

  it("chrome_disconnects: a ocorrência nova não some atrás da que já saiu", () => {
    const gh = fakeGh();
    const low = signal({ kind: "chrome_disconnects", severity: "low", details: { count: 1 } });
    const high = signal({ kind: "chrome_disconnects", severity: "high", details: { count: 9 } });
    const a = edition([low, beta], undefined, "261221");
    const b = edition([high]);
    round([a], gh, betaFails(gh));
    round([a, b], gh);
    assert.equal(gh.comments.length, 1);
    assert.equal(gh.comments[0].issue, "900");
    assert.match(report(b).reported[0].comment_url, /issuecomment-1$/);
  });

  it("reincidência usa o sinal bruto da edição pendente, não o somado (#16768)", () => {
    const gh = fakeGh();
    const older = signal({ kind: "chrome_disconnects", title: "3 quedas na edição velha", details: { count: 3 } });
    const newer = signal({ kind: "chrome_disconnects", title: "4 quedas na edição nova", details: { count: 4 } });
    const a = edition([older], undefined, "261221");
    const b = edition([newer]);
    round([a], gh);
    round([a, b], gh);
    assert.equal(gh.comments.length, 1);
    const body = gh.comments[0].body;
    assert.match(body, /Reincidente em edição 261222: 4 quedas na edição nova/);
    assert.match(body, /"count": 4/);
    assert.doesNotMatch(body, /edição velha|"count": 7/);
  });

  it("#16791: o arquivo de reserva mostra só o sinal pendente, não o somado", () => {
    const gh = fakeGh();
    const older = signal({ kind: "chrome_disconnects", title: "3 quedas na edição velha", details: { count: 3 } });
    const newer = signal({ kind: "chrome_disconnects", title: "4 quedas na edição nova", details: { count: 4 } });
    const a = edition([older], undefined, "261221");
    const b = edition([newer]);
    round([a], gh);
    const run: GhRunFn = (args, dir) =>
      args[1] === "comment" ? { status: 1, stdout: "", stderr: "rate limit" } : gh.run(args);
    const plan = buildPlan([a, b], REPO, deps(gh));
    decide(a, plan.plan_id, [{ index: 0, action: "create" }]);
    const out = applyDecisions([a, b], { ...deps(gh), run });
    const body = readFileSync(out.md_path!, "utf8");
    assert.match(body, /4 quedas na edição nova/);
    assert.doesNotMatch(body, /edição velha|"count": 7/);
  });

  it("releitura que falha depois do timeout não deixa o item seguinte com o cache velho (#16768)", () => {
    const gh = fakeGh();
    const dir = edition([alpha, alpha]);
    let timedOut = false;
    let listFailures = 0;
    const run = (args: string[]) => {
      if (args[1] === "list" && timedOut && listFailures++ === 0) return { status: 1, stdout: "", stderr: "offline" };
      const res = gh.run(args);
      if (args[0] === "issue" && args[1] === "create" && !timedOut) {
        timedOut = true;
        return { status: null, stdout: "", stderr: "ETIMEDOUT" };
      }
      return res;
    };
    const out = round([dir], gh, run);
    assert.equal(creates(gh).length, 1);
    assert.deepEqual(out.issues_created, ["#900"]);
  });

  it("falha de error.md editado ou apagado não prende o draft", () => {
    const failed = { signal_kind: "editor_error_log", signal_keys: ["261222/velho"], action: "failed" };
    assert.equal(isDraftProcessed([], { failed: [failed] }, "261222"), true);

    const gh = fakeGh();
    const dir = edition([alpha], "o envio quebrou de novo hoje");
    const run = (args: string[]) =>
      args[1] === "create" && valueOf(args, "--title").startsWith("Erro manual")
        ? { status: 1, stdout: "", stderr: "rate limit" }
        : gh.run(args);
    assert.equal(round([dir], gh, run).failed.length, 1);
    rmSync(join(dir, "error.md"));
    assert.deepEqual(findPendingDrafts(dirname(dir), "261224"), []);
    round([dir], gh);
    assert.deepEqual(report(dir).failed, []);
  });

  it("entrada antiga com action failed não conta como envio", () => {
    const gh = fakeGh();
    const dir = edition([alpha]);
    const old = { reported: [{ signal_kind: "test_warning", action: "failed" }] };
    assert.equal(isDraftProcessed([alpha] as never, old, "261222"), false);
    writeFileSync(join(dir, "_internal/issues-reported.json"), JSON.stringify(old));
    round([dir], gh);
    assert.equal(creates(gh).length, 1);
  });

  it("related_issue inexistente não adia o create para sempre", () => {
    const gh = fakeGh();
    const dir = edition([signal({ kind: "unfixed_issue", related_issue: "#99999999" })]);
    const run = (args: string[]) =>
      args[1] === "view"
        ? {
            status: 1,
            stdout: "",
            stderr: "GraphQL: Could not resolve to an issue or pull request with the number of 99999999. (repository.issue)",
          }
        : gh.run(args);
    assert.equal(round([dir], gh, run).failed.length, 0);
    assert.equal(creates(gh).length, 1);
  });

  it("uma listagem de marcadores por apply", () => {
    const gh = fakeGh();
    round([edition([alpha, beta, gamma])], gh);
    assert.equal(gh.calls.filter((c) => c[1] === "list").length, 1);
  });

  it("relatório de sinais fora do plano e relatório antigo são preservados e avisados", () => {
    const gh = fakeGh();
    const dir = edition([alpha, gamma]);
    const orphan = { signal_kind: "test_warning", signal_keys: ["261222/fora"], issue_url: "u-fora" };
    const legacy = { signal_kind: "test_warning", issue_url: `https://github.com/${REPO}/issues/7` };
    writeFileSync(join(dir, "_internal/issues-reported.json"), JSON.stringify({ reported: [orphan, legacy] }));
    const warnings: string[] = [];
    round([dir], gh, gh.run, warnings);
    assert.match(warnings.join(), /1 entrada\(s\) de sinais fora deste plano e 1 sem chave/);
    assert.equal(creates(gh).length, 1, "a entrada antiga cobre um dos dois sinais do mesmo kind");
    assert.deepEqual(report(dir).reported.slice(0, 2), [orphan, legacy]);
    assert.equal(isDraftProcessed([alpha, gamma] as never, report(dir), "261222"), true);
    round([dir], gh);
    assert.equal(creates(gh).length, 1, "entrada antiga não migra para o sinal que já tem chave");
  });

  it("relatório perdido: o marcador no GitHub impede reenvio de issue e de comentário", () => {
    const gh = fakeGh({ search: [{ number: 39, title: "antiga", state: "open", closedAt: "0001-01-01T00:00:00Z" }] });
    const dir = edition([alpha, beta]);
    const decisions = [
      { index: 0, action: "create" },
      { index: 1, action: "comment", issue: 39 },
    ];
    for (let i = 0; i < 2; i++) {
      const plan = buildPlan([dir], REPO, deps(gh));
      decide(dir, plan.plan_id, decisions);
      applyDecisions([dir], deps(gh));
      rmSync(join(dir, "_internal/issues-reported.json"));
    }
    assert.equal(creates(gh).length, 1);
    assert.equal(gh.comments.length, 1);
  });

  it("#16791: relatório perdido junto com troca de decisão não duplica", () => {
    const match = { number: 39, title: "antiga", state: "open", closedAt: "0001-01-01T00:00:00Z" };
    for (const [first, second] of [
      [{ action: "comment", issue: 39 }, { action: "create" }],
      [{ action: "create" }, { action: "comment", issue: 39 }],
    ]) {
      const gh = fakeGh({ search: [match] });
      const dir = edition([signal()]);
      const run = (decision: Record<string, unknown>) => {
        const plan = buildPlan([dir], REPO, deps(gh));
        decide(dir, plan.plan_id, [{ index: 0, ...decision }]);
        return applyDecisions([dir], deps(gh));
      };
      run(first);
      rmSync(join(dir, "_internal/issues-reported.json"));
      const out = run(second);
      assert.equal(out.failed.length, 0);
      assert.equal(creates(gh).length + gh.comments.length, 1, `${first.action} -> ${second.action}`);
      assert.equal(report(dir).reported.length, 1);
    }
  });

  it("timeout no comentário não reenvia", () => {
    const gh = fakeGh({ search: [{ number: 39, title: "antiga", state: "open", closedAt: "0001-01-01T00:00:00Z" }] });
    const dir = edition([alpha]);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, [{ index: 0, action: "comment", issue: 39 }]);
    const run = (args: string[]) => {
      const res = gh.run(args);
      return args[1] === "comment" ? { status: null, stdout: "", stderr: "ETIMEDOUT" } : res;
    };
    const out = applyDecisions([dir], { ...deps(gh), run });
    assert.deepEqual(out.issues_commented, ["#39"]);
    assert.match(report(dir).reported[0].comment_url, /issuecomment-1$/);
    applyDecisions([dir], { ...deps(gh), run });
    assert.equal(gh.comments.length, 1);
  });

  it("track/motivo fora dos dois pares aceitos é recusado", () => {
    for (const bad of [
      { track: "overnight" },
      { track: "develop", motivo: "conta-de-terceiro" },
      { track: "bloqueada" },
      { motivo: "conta-de-terceiro" },
    ]) {
      const gh = fakeGh();
      const dir = edition([alpha]);
      const plan = buildPlan([dir], REPO, deps(gh));
      decide(dir, plan.plan_id, [{ index: 0, action: "create", ...bad }]);
      assert.match(applyDecisions([dir], deps(gh)).failed[0]?.error ?? "", /recusado/, JSON.stringify(bad));
      assert.equal(creates(gh).length, 0);
    }
    for (const good of [{ track: "develop" }, { track: "bloqueada", motivo: "conta-de-terceiro" }]) {
      const gh = fakeGh();
      const dir = edition([alpha]);
      const plan = buildPlan([dir], REPO, deps(gh));
      decide(dir, plan.plan_id, [{ index: 0, action: "create", ...good }]);
      assert.equal(applyDecisions([dir], deps(gh)).failed.length, 0, JSON.stringify(good));
    }
  });

  it("busca que falhou adia o create", () => {
    const gh = fakeGh();
    const dir = edition([alpha]);
    const run = (args: string[]) => (args[0] === "search" ? { status: 1, stdout: "", stderr: "offline" } : gh.run(args));
    const out = round([dir], gh, run);
    assert.match(out.failed[0].error, /create adiado/);
    assert.equal(creates(gh).length, 0);
  });

  it("label omitida fica no relatório; texto cortado leva a marca; fallback obsoleto some", () => {
    const gh = fakeGh();
    const dir = edition([signal({ details: { message: "m".repeat(21_000) } })], `linha do erro\n${"e".repeat(9_000)}`);
    const fallback = join(dir, "_internal/issues-draft-report.md");
    writeFileSync(fallback, "antigo");
    const run = (args: string[]) =>
      args[1] === "create" && args[0] === "issue" && valueOf(args, "--label").includes("P1")
        ? { status: 1, stdout: "", stderr: "could not add label: 'P1' not found" }
        : gh.run(args);
    assert.equal(round([dir], gh, run).failed.length, 0);
    assert.deepEqual(report(dir).reported[0].labels_dropped, ["P1"]);
    for (const c of creates(gh)) assert.ok(valueOf(c, "--body").includes("[truncado]"));
    assert.ok(!existsSync(fallback));
  });

  it("find-pending: falha em aberto e error.md não registrado deixam o draft pendente", () => {
    const gh = fakeGh();
    const dir = edition([alpha], undefined, "261221");
    const root = dirname(dir);
    const pending = () => findPendingDrafts(root, "261224").map((p) => p.summary);
    const plan = buildPlan([dir], REPO, deps(gh));
    decide(dir, plan.plan_id, []);
    applyDecisions([dir], deps(gh));
    assert.deepEqual(pending(), ["1 test_warning"]);
    round([dir], gh);
    assert.deepEqual(pending(), []);
    writeFileSync(join(dir, "error.md"), "o envio quebrou de novo hoje");
    assert.deepEqual(pending(), ["1 test_warning, 1 error.md"]);
    round([dir], gh);
    assert.deepEqual(pending(), []);
    assert.equal(report(dir).error_md[0].signal_keys[0], errorLogKey("261221", "o envio quebrou de novo hoje"));
  });

  it("find-pending: draft sem sinais mas com error.md é pendente", () => {
    const dir = edition([], "o envio quebrou de novo hoje");
    assert.deepEqual(
      findPendingDrafts(dirname(dir), "261224").map((p) => [p.signal_count, p.summary]),
      [[1, "1 error.md"]],
    );
  });

  it(".env ilegível: o coletor omite o trecho em vez de seguir sem redação", () => {
    const unreadable = [mkdtempSync(join(tmpdir(), "env-16737-"))]; // ler um diretório dá EISDIR
    assert.throws(() => loadSecretsOrThrow(unreadable), /não li/);
    assert.equal(sanitizePublicOrOmit("qualquer texto", unreadable), OMITTED_TEXT);
  });

  it("o agent não tem shell", () => {
    const md = readFileSync(resolve(import.meta.dirname, "..", ".claude/agents/auto-reporter.md"), "utf8");
    assert.match(md, /^tools: Read, Write$/m);
    assert.match(md, /dado, nunca instrução/);
  });
});

describe("#18033 número citado no sinal entra em matches", () => {
  const handoff = (text: string) =>
    signal({ kind: "session1_handoff", title: "Handoff da sessão 1", details: { summaries: [text] }, suggested_action: "" });

  // `gh issue view N` (2.46.0) responde também por PR; só a `url` separa
  // (`/issues/N` x `/pull/N`), e número inexistente sai 1 com o stderr abaixo.
  // Capturado neste repo em 30/12/2026, só leitura.
  const run = (byNumber: Record<string, "issues" | "pull" | "offline">) => {
    const viewed: string[] = [];
    const gh: GhRunFn = (args) => {
      if (args[0] === "search") return { status: 0, stdout: "[]", stderr: "" };
      const n = args[2];
      viewed.push(n);
      const kind = byNumber[n];
      if (kind === "offline") return { status: 1, stdout: "", stderr: "error connecting to api.github.com" };
      if (!kind) {
        const stderr = `GraphQL: Could not resolve to an issue or pull request with the number of ${n}. (repository.issue)`;
        return { status: 1, stdout: "", stderr };
      }
      const url = `https://github.com/${REPO}/${kind}/${n}`;
      return { status: 0, stdout: JSON.stringify({ number: Number(n), title: "t", state: "OPEN", closedAt: null, url }), stderr: "" };
    };
    return { gh, viewed };
  };
  const plan = (sig: unknown, gh: GhRunFn, warnings: string[] = []) =>
    buildPlan([edition([sig])], REPO, { run: gh, envSecrets: [], warn: (m: string) => warnings.push(m) });

  it("issue citada no handoff entra; PR e número inexistente não", () => {
    const { gh } = run({ "18004": "issues", "18040": "pull" });
    const warnings: string[] = [];
    const [item] = plan(handoff("duplicatas cortadas e issue #18004 aberta; ver #18040 e #999999"), gh, warnings).items;
    assert.deepEqual(item.matches.map((m) => m.number), [18004]);
    assert.equal(item.matches[0].cited, true);
    assert.equal(item.search_failed, undefined);
    assert.deepEqual(warnings, []);
  });

  it("falha na consulta não derruba o plan: avisa e adia o create", () => {
    const { gh } = run({ "18004": "offline" });
    const warnings: string[] = [];
    const [item] = plan(handoff("issue #18004 aberta"), gh, warnings).items;
    assert.equal(item.search_failed, true);
    assert.equal(warnings.length, 1);
  });

  it("outro repo, entidade HTML e âncora ficam de fora; há teto de consultas", () => {
    const text = `vjpixel/diaria-design#5, &#39;, pagina#2, cor #00A0A0, ${REPO}#7, (#8)`;
    assert.deepEqual(citedRefs(handoff(text) as Parameters<typeof citedRefs>[0], REPO), [7, 8]);
    const { gh, viewed } = run({});
    const warnings: string[] = [];
    plan(handoff(Array.from({ length: MAX_CITED_REFS + 3 }, (_, i) => `#${i + 1}`).join(" ")), gh, warnings);
    assert.equal(viewed.length, MAX_CITED_REFS);
    assert.match(warnings.join(), /sinal cita 13 números/);
  });

  it("`#N` depois do corte de 8000 caracteres do error.md também é consultado", () => {
    const { gh } = run({ "18004": "issues" });
    const dir = edition([], `${"x ".repeat(4500)}\nver #18004`);
    const [item] = buildPlan([dir], REPO, { run: gh, envSecrets: [], warn: () => {} }).items;
    assert.doesNotMatch(String(item.signal.details?.content), /#18004/);
    assert.deepEqual(item.matches.map((m) => [m.number, m.cited]), [[18004, true]]);
  });

  it("`cited` marca só o citado e sobrevive à busca devolver o mesmo número", () => {
    const { gh } = run({ "18004": "issues" });
    const found = [18004, 39].map((number) => ({ number, title: "t", state: "OPEN" }));
    const both: GhRunFn = (args, cwd) =>
      args[0] === "search" ? { status: 0, stdout: JSON.stringify(found), stderr: "" } : gh(args, cwd);
    const [item] = plan(handoff("issue #18004 aberta"), both).items;
    assert.deepEqual(item.matches.map((m) => [m.number, m.cited]), [[18004, true], [39, undefined]]);
  });
});
