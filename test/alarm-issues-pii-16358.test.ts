/** #16358 — nenhum endereço chega ao `gh`; chaves antigas seguem reconhecidas. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  alarmFindingMarker,
  alarmIssueStateKey,
  applyAlarmReconciliation,
  closeSupersededAlarmIssues,
  ensureAlarmIssue,
  type AlarmFinding,
  type GhRunFn,
} from "../scripts/lib/alarm-issues.ts";
import {
  computeDiffFingerprint,
  computeLegacyDiffFingerprint,
  type DiffAlarmInput,
} from "../scripts/lib/apoios-diff-alarm.ts";
import { toAlarmFinding as toDoiFinding } from "../scripts/kit-doi-orphan-guard.ts";
import { toAlarmFinding as toDiffFinding } from "../scripts/apoios-diff-alarm.ts";

const SECRET_ENV = { POLL_SECRET: "segredo-de-teste" };
const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });

function fakeGh(listed: { number: number; url: string; body: string; state: string; author?: { login: string; is_bot: boolean } }[] = []) {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    if (args[1] === "list") return ok(JSON.stringify(listed));
    if (args[1] === "view") return ok(JSON.stringify({ state: "OPEN" }));
    if (args[1] === "create") return ok("https://github.com/o/r/issues/9\n");
    return ok("");
  };
  return { run, calls };
}

const finding: AlarmFinding = {
  check: "teste",
  fingerprint: "teste:pessoa@example.com",
  family: "estado",
  title: "preso: pessoa@example.com",
  body: "Assinante pessoa@example.com (e pessoa%40example.com na URL)",
};

const diff: DiffAlarmInput = {
  toApply: [{ email: "pessoa@example.com", contactName: "P", fromLevel: null, toLevel: "amigo" }],
  toRemove: [],
};

function withSecret<T>(value: string | undefined, fn: () => T): T {
  const before = process.env.POLL_SECRET;
  if (value === undefined) delete process.env.POLL_SECRET;
  else process.env.POLL_SECRET = value;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.POLL_SECRET;
    else process.env.POLL_SECRET = before;
  }
}

const noAddress = (calls: string[][]) => {
  assert.ok(calls.length > 0);
  for (const a of calls.flat()) assert.ok(!/@|%40|example\.com/.test(a), `endereço em: ${a}`);
};

describe("barreira central (#16358)", () => {
  it("criação: título, corpo, marcador e busca saem sem endereço", () => {
    for (const secret of ["s", undefined]) {
      withSecret(secret, () => {
        const gh = fakeGh();
        assert.equal(ensureAlarmIssue(finding, undefined, ".", gh.run).action, "created");
        noAddress(gh.calls);
      });
    }
  });

  it("reabertura, comentário de atualização e fechamento por superada", () => {
    const gh = fakeGh();
    ensureAlarmIssue(finding, { issueNumber: 1, url: "u", closedAt: "2027-01-01" }, ".", gh.run);
    ensureAlarmIssue({ ...finding, contentSignature: "n" }, { issueNumber: 1, url: "u", contentSignature: "v" }, ".", gh.run);
    noAddress(gh.calls);
  });

  it("closeSuperseded não fecha a própria issue do achado com endereço na chave", () => {
    const gh = fakeGh();
    const run: GhRunFn = (args, cwd) =>
      args[1] === "list"
        ? ok(JSON.stringify([{ number: 4, author: { login: "vjpixel", is_bot: false }, body: alarmFindingMarker("teste", finding.fingerprint) }]))
        : gh.run(args, cwd);
    assert.deepEqual(closeSupersededAlarmIssues("teste", finding.fingerprint, ".", run).closed, []);
  });

  it("issue aberta com marcador antigo é reusada, sem endereço na busca", () => {
    const legacy = `<!-- alarm-finding: teste:${finding.fingerprint} -->`;
    const gh = fakeGh([{ number: 7, url: "u7", author: { login: "vjpixel", is_bot: false }, body: legacy, state: "OPEN" }]);
    const res = ensureAlarmIssue(finding, undefined, ".", gh.run);
    assert.equal(res.action, "reused");
    assert.equal(res.issueNumber, 7);
    noAddress(gh.calls);
  });
});

describe("chaves dos alarmes (#16358)", () => {
  it("kit-doi identifica o assinante só pelo id", () => {
    const f = toDoiFinding({ id: 42, email_address: "pessoa@example.com", created_at: "2027-01-01T00:00:00Z", ageHours: 72 });
    for (const text of [f.title, f.body, f.check, f.fingerprint]) assert.ok(!text.includes("@"), text);
  });

  it("apoios: HMAC estável por conjunto, diferente por segredo; sem segredo, sem identidade", () => {
    const a = computeDiffFingerprint(diff, SECRET_ENV);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, computeDiffFingerprint(diff, SECRET_ENV));
    assert.notEqual(a, computeDiffFingerprint(diff, { POLL_SECRET: "outro" }));
    const anon = computeDiffFingerprint(diff, {});
    assert.ok(anon.startsWith("sem-chave:") && !anon.includes("@") && !anon.includes("-->"), anon);
  });

  it("transição: estado e issue da chave antiga continuam os mesmos, sem duplicar", () => {
    withSecret("s", () => {
      const f = toDiffFinding(diff);
      const oldKey = alarmIssueStateKey("apoios-diff", computeLegacyDiffFingerprint(diff));
      const state = { [oldKey]: { issueNumber: 3, url: "u3", missingStreak: 0, closedAt: null } };
      const gh = fakeGh();
      const res = applyAlarmReconciliation([f], state, { cwd: ".", closeAfterRuns: 2, run: gh.run });
      assert.equal(res.findingOutcomes[0].action, "reused");
      assert.deepEqual(Object.keys(res.nextState), [alarmIssueStateKey("apoios-diff", f.fingerprint)]);
      assert.ok(!gh.calls.some((c) => c[1] === "create" || c[1] === "comment" || c[1] === "close"));

      // Cache perdido: a issue antiga é achada pelo marcador antigo.
      const legacy = `<!-- alarm-finding: apoios-diff:${computeLegacyDiffFingerprint(diff)} -->`;
      const gh2 = fakeGh([{ number: 3, url: "u3", author: { login: "vjpixel", is_bot: false }, body: legacy, state: "OPEN" }]);
      assert.equal(ensureAlarmIssue(f, undefined, ".", gh2.run).issueNumber, 3);
      noAddress(gh2.calls);
    });
  });
});
