/** Issue fixa por correção constante do editor (#17642). */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { EditionManualEdits, GateName, GateResult } from "../scripts/edition-manual-edits.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";
import {
  commentBody,
  decide,
  groupChanges,
  groupRate,
  issueBody,
  issueMarker,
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
}

/** GitHub em memória: issues e comentários sobrevivem entre rodadas. */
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
        return ok(JSON.stringify(hits.map((i) => ({ ...i, labels: i.labels.map((name) => ({ name })) }))));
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
  it("corpo ignora destaque trocado ou reordenado, e conta o mantido", () => {
    const e = ed("261201", {
      destaques: ['D3 "X" → D1 "Y"', '"Z" D1 → D3'],
      newsletter: ["DESTAQUE 1: +6/-6", "DESTAQUE 2: +1/-1", "DESTAQUE 3: +1/-1", "RADAR: +2/-2", "LANÇAMENTOS: +1/-0", "intro: +1/-0"],
    });
    assert.deepEqual(groupChanges(e, "corpo"), ["DESTAQUE 2: +1/-1"]);
    assert.deepEqual(groupChanges(e, "pool"), ["RADAR: +2/-2", "LANÇAMENTOS: +1/-0"]);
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
  for (const body of [issueBody("destaque", rate, "261201"), commentBody("destaque", rate, "261201")]) {
    assert.ok(!body.includes("@fulano") && !body.includes("#123") && !body.includes(issueMarker("pool")));
  }
});
