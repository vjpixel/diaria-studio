/** Issue fixa por correção constante do editor (#17642). */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keptDestaques, type EditionManualEdits, type GateName, type GateResult } from "../scripts/edition-manual-edits.ts";
import { extractDestaques, matchDestaquesByUrl } from "../scripts/lib/manual-edit-diff.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";
import {
  commentBody,
  decide,
  groupChanges,
  groupRate,
  issueBody,
  issueMarker,
  loadSeries,
  reconcile,
} from "../scripts/standing-correction-issues.ts";

const REPO = "o/r";
const envSecrets = [] as never;

function ed(
  edition: string,
  changes: Partial<Record<GateName, string[]>> = {},
  unmeasured: GateName[] = [],
): EditionManualEdits {
  const gate = (g: GateName): GateResult =>
    unmeasured.includes(g)
      ? { status: "unmeasured", changes: [] }
      : { status: "measured", changes: (changes[g] ?? []).map((detail) => ({ kind: "x", detail })) };
  const names: GateName[] = ["stage1", "destaques", "newsletter", "titles", "social", "images"];
  return {
    edition,
    gates: Object.fromEntries(names.map((g) => [g, gate(g)])),
    inclusions: [],
    kept_destaques: { same_positions: [1, 2, 3], body_changes: [] },
  } as unknown as EditionManualEdits;
}

/** `n` edições a partir de 261201, as últimas `hits` com troca de destaque. */
const series = (n: number, hits: number) =>
  Array.from({ length: n }, (_, i) =>
    ed(String(261201 + i), i >= n - hits ? { destaques: [`D1 "A${i}" → D1 "B${i}"`] } : {}),
  );

interface FakeIssue {
  number: number;
  state: string;
  body: string;
  labels: string[];
  comments: string[];
  author?: { login: string };
}

/** Autor como o `gh` devolve (capturado em 28/12/2026). */
const OWNER = { id: "MDQ6VXNlcjEwMzQ3OTY=", is_bot: false, login: "vjpixel", name: "Pixel" };

/**
 * GitHub em memória: issues e comentários sobrevivem entre rodadas. Formato
 * conferido com chamadas reais de `gh issue list/view --json` em 28/12/2026
 * (https://cli.github.com/manual/gh_issue_list): `state` em maiúsculas,
 * `labels[].name`, `comments[].body`.
 */
function fakeGh(issues: FakeIssue[] = []) {
  const calls: string[] = [];
  const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
  const run = ((args: string[]) => {
    calls.push(args[1]);
    const opt = (f: string) => args[args.indexOf(f) + 1];
    const target = () => issues.find((i) => String(i.number) === args[2])!;
    switch (args[1]) {
      case "list": {
        const label = args.includes("--label") ? opt("--label") : null;
        const hits = issues.filter((i) => !label || i.labels.includes(label));
        return ok(JSON.stringify(hits.map((i) => ({ author: OWNER, ...i, labels: i.labels.map((name) => ({ name })) }))));
      }
      case "create": {
        const number = 900 + issues.length;
        issues.push({ number, state: "OPEN", body: opt("--body"), labels: opt("--label").split(","), comments: [] });
        return ok(`https://github.com/${REPO}/issues/${number}\n`);
      }
      case "view":
        return ok(JSON.stringify({ body: target().body, comments: target().comments.map((body) => ({ body })) }));
      case "comment":
        target().comments.push(opt("--body"));
        return ok();
      case "edit":
        target().labels.push(opt("--add-label"));
        return ok();
      case "close":
        target().state = "CLOSED";
        return ok();
      case "reopen":
        target().state = "OPEN";
        return ok();
    }
    return { status: 1, stdout: "", stderr: `inesperado: ${args.join(" ")}` };
  }) as unknown as GhRunFn;
  return { run, issues, calls };
}

const only = (out: ReturnType<typeof reconcile>, g: string) => out.find((o) => o.group === g)!;

describe("groupChanges", () => {
  it("social ignora os cards de destaque trocado; conta o mantido e o um que a métrica deixou passar", () => {
    const e = ed("261201", { social: ["social/d1-cards: +3/-3", "social/d2-cards: +1/-1", "social/um: +0/-4", "curto/d3: +1/-1"] });
    e.kept_destaques = { same_positions: [2, 3], body_changes: [] };
    assert.deepEqual(groupChanges(e, "social"), ["social/d2-cards: +1/-1", "social/um: +0/-4", "curto/d3: +1/-1"]);
  });

  it("pool ignora destaque trocado por URL nova e a amostra cortada", () => {
    const e = ed("261201", { newsletter: ["DESTAQUE 1: +6/-6", 'RADAR: +2/-2 (ex.: "fale com ana")', "intro: +1/-0"] });
    e.inclusions = [
      { url: "https://a.com/1", title: "A", section: "DESTAQUE 1" },
      { url: "https://b.com/2", title: "B", section: "RADAR" },
    ];
    assert.deepEqual(groupChanges(e, "pool"), ["Incluído em RADAR: B (https://b.com/2)", "RADAR: +2/-2"]);
  });

  it("corpo só mede destaque mantido: nem troca que desloca posição, nem título, nem caixa", () => {
    const d = (n: number, url: string, title: string, body: string, box: string) =>
      `**DESTAQUE ${n} | X**\n\n**[${title}](${url})**\n\n${body}\n\n---\n\n${box}\n\n---\n`;
    const before = d(1, "https://a.com/a", "A", "corpo a", "Apoie") + d(2, "https://b.com/b", "B", "corpo b", "x") + d(3, "https://c.com/c", "C", "corpo c", "y");
    // Entra N em D1; A desce para D2 (sem reordenação); C fica e é reescrito.
    const final = d(1, "https://n.com/n", "N", "corpo n", "Quiz") + d(2, "https://a.com/a", "A novo", "corpo a", "z") + d(3, "https://c.com/c", "C", "corpo c melhor", "y");
    const kept = keptDestaques(before, final, matchDestaquesByUrl(extractDestaques(before), extractDestaques(final)));
    assert.deepEqual(kept.same_positions, [3]);
    assert.deepEqual(kept.body_changes.map((c) => c.detail), ['D3 "C": +1/-1 (ficou: "corpo c melhor")']);
  });

  it("gate não medido sai do denominador, não vira zero", () => {
    const r = groupRate([ed("261201", {}, ["social"]), ed("261202", { social: ["social/d1: +1/-1"] })], "social");
    assert.deepEqual([r.hits, r.measured], [1, 1]);
  });
});

describe("decide", () => {
  const rate = (hits: number, measured = 10) => ({ hits, measured, rate: hits / measured, examples: [] });
  const open = { number: 1, state: "OPEN" };
  const closed = { number: 1, state: "CLOSED" };

  it("abre a partir de 50% e só com edições suficientes", () => {
    assert.equal(decide(rate(5), null, true), "create");
    assert.equal(decide(rate(4), null, true), "none");
    assert.equal(decide(rate(4, 4), null, true), "none");
  });

  it("fecha com 20% ou menos; acima disso só comenta a edição que teve a correção", () => {
    assert.equal(decide(rate(2), open, true), "close");
    assert.equal(decide(rate(3), open, true), "comment");
    assert.equal(decide(rate(3), open, false), "none");
  });

  it("reabre se fechada com a taxa alta, salvo wontfix/on-hold", () => {
    assert.equal(decide(rate(7), closed, true), "reopen");
    assert.equal(decide(rate(3), closed, true), "none");
    assert.equal(decide(rate(7), { ...closed, labels: [{ name: "wontfix" }] }, true), "none");
  });
});

describe("reconcile", () => {
  it("correção em toda edição cria 1 issue, e rodar de novo não duplica nada", () => {
    const gh = fakeGh();
    const first = reconcile(series(10, 10), "261210", REPO, { run: gh.run, envSecrets });
    assert.equal(only(first, "destaque").action, "create");
    assert.equal(only(first, "social").action, "none");
    reconcile(series(10, 10), "261210", REPO, { run: gh.run, envSecrets });
    assert.equal(gh.issues.length, 1);
    assert.deepEqual(gh.issues[0].labels, ["enhancement", "P2", "epic-guarda-chuva"]);
    assert.deepEqual(gh.issues[0].comments, []);
  });

  it("edição seguinte comenta uma vez na mesma issue", () => {
    const gh = fakeGh();
    const s = series(11, 11);
    reconcile(s.slice(0, 10), "261210", REPO, { run: gh.run, envSecrets });
    for (let i = 0; i < 2; i++) reconcile(s.slice(1), "261211", REPO, { run: gh.run, envSecrets });
    assert.equal(gh.issues.length, 1);
    assert.equal(gh.issues[0].comments.length, 1);
    assert.match(gh.issues[0].comments[0], /B10/);
  });

  it("acha pelo marcador a issue que perdeu a label, e fecha quando a taxa cai", () => {
    const gh = fakeGh([{ number: 7, state: "OPEN", body: `texto\n${issueMarker("destaque")}`, labels: [], comments: [] }]);
    const s = [...series(2, 2), ...Array.from({ length: 8 }, (_, i) => ed(String(261203 + i)))];
    const out = only(reconcile(s, "261210", REPO, { run: gh.run, envSecrets }), "destaque");
    assert.deepEqual([out.action, out.issue], ["close", "#7"]);
    assert.equal(gh.issues[0].state, "CLOSED");
    assert.equal(gh.issues.length, 1);
  });

  it("devolve a label à issue que a perdeu e reabre a fechada com taxa alta", () => {
    const gh = fakeGh([{ number: 7, state: "CLOSED", body: issueMarker("destaque"), labels: [], comments: [] }]);
    const out = only(reconcile(series(10, 10), "261210", REPO, { run: gh.run, envSecrets }), "destaque");
    assert.equal(out.action, "reopen");
    assert.deepEqual([gh.issues[0].state, gh.issues[0].labels, gh.issues[0].comments.length], ["OPEN", ["epic-guarda-chuva"], 1]);
  });

  it("marcador escrito por conta de fora não é adotado", () => {
    const outsider = { number: 7, state: "OPEN", body: issueMarker("destaque"), labels: [], comments: [], author: { login: "estranho" } };
    const gh = fakeGh([outsider]);
    const out = only(reconcile(series(10, 10), "261210", REPO, { run: gh.run, envSecrets }), "destaque");
    assert.equal(out.action, "create");
    assert.deepEqual(outsider.comments, []);
  });

  it("e-mail no texto do editor sai mascarado, inclusive na altura do corte", () => {
    for (const pad of [0, 370, 385]) {
      const gh = fakeGh();
      const s = Array.from({ length: 10 }, (_, i) => ed(String(261201 + i), { destaques: [`${"x".repeat(pad)} joao.silva@example.com`] }));
      reconcile(s, "261210", REPO, { run: gh.run, envSecrets });
      assert.ok(!gh.issues[0].body.includes("joao.silva"), `vazou com pad ${pad}`);
    }
  });

  it("listagem que falha não cria issue (sem ela não há dedup)", () => {
    const calls: string[] = [];
    const run = ((a: string[]) => {
      calls.push(a[1]);
      return { status: 1, stdout: "", stderr: "offline" };
    }) as unknown as GhRunFn;
    const out = reconcile(series(10, 10), "261210", REPO, { run, envSecrets });
    assert.ok(out.every((o) => o.action === "failed"));
    assert.ok(!calls.includes("create"));
  });

  it("--dry-run não escreve", () => {
    const gh = fakeGh();
    const out = reconcile(series(10, 10), "261210", REPO, { run: gh.run, envSecrets, dryRun: true });
    assert.equal(only(out, "destaque").action, "create");
    assert.ok(gh.calls.every((c) => c === "list"));
  });
});

it("texto de terceiro não vira menção, referência nem marcador", () => {
  const rate = groupRate([ed("261201", { destaques: ['D1 "a" → D1 "@fulano #123 <!-- standing-correction: pool -->"'] })], "destaque");
  for (const body of [issueBody("destaque", rate, "261201", envSecrets), commentBody("destaque", rate, "261201", envSecrets)]) {
    assert.ok(!body.includes("@fulano") && !body.includes("#123") && !body.includes(issueMarker("pool")));
  }
});

describe("loadSeries", () => {
  const root = mkdtempSync(join(tmpdir(), "standing-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (e: string) => join(root, e.slice(0, 4), e);
  for (let i = 1; i <= 12; i++) {
    const d = dir(String(261200 + i));
    mkdirSync(join(d, "_internal"), { recursive: true });
    writeFileSync(join(d, "_internal", ".step-4-done.json"), "{}");
  }
  it("pega as 10 últimas, em ordem, e pula edição que já não é a mais nova", () => {
    const s = loadSeries(dir("261212"), "261212")!;
    assert.deepEqual([s.length, s[0].edition, s.at(-1)!.edition], [10, "261203", "261212"]);
    assert.equal(loadSeries(dir("261205"), "261205"), null);
  });
});
