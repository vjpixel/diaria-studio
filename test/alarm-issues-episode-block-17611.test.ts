/**
 * #17611 — `bloqueio-execucao` de um episódio encerrado do alarme sai ao
 * fechar/reabrir a issue; os bloqueios que atravessam episódios ficam.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  closeAlarmIssue,
  closeSupersededAlarmIssues,
  ensureAlarmIssue,
  type AlarmFinding,
  type GhRunFn,
} from "../scripts/lib/alarm-issues.ts";

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const DELETE_PATH = "repos/{owner}/{repo}/issues/6032/labels/bloqueio-execucao";
const finding: AlarmFinding = {
  check: "systemd-failed-units",
  fingerprint: "x.service",
  title: "t",
  body: "b",
  family: "estado",
};
const closed = { issueNumber: 6032, url: "u", closedAt: "2026-12-24T13:00:07Z" };

function fakeGh(events: string[][], override: (args: string[]) => ReturnType<GhRunFn> | undefined = () => undefined) {
  const calls: string[][] = [];
  const run: GhRunFn = (args) => {
    calls.push(args);
    const forced = override(args);
    if (forced) return forced;
    if (args[1]?.endsWith("/events")) return ok(events.map((e) => e.join("\t")).join("\n") + "\n");
    return ok();
  };
  const deletes = () => calls.filter((c) => c.includes("DELETE")).map((c) => c[c.length - 1]);
  return { calls, run, deletes };
}

const blocked = (at: string) => ["labeled", at, "bloqueio-execucao"];
const closedEv = (at: string) => ["closed", at, ""];
const reopenedEv = (at: string) => ["reopened", at, ""];

describe("bloqueio de episódio encerrado (#17611)", () => {
  it("fechar tira só bloqueio-execucao", () => {
    const gh = fakeGh([]);
    assert.equal(closeAlarmIssue(6032, 2, "/tmp", gh.run), true);
    assert.deepEqual(gh.deletes(), [DELETE_PATH]);
  });

  it("fechamento que falha não mexe na label", () => {
    const gh = fakeGh([], (a) => (a[1] === "close" ? { status: 1, stdout: "", stderr: "boom" } : undefined));
    assert.equal(closeAlarmIssue(6032, 2, "/tmp", gh.run), false);
    assert.deepEqual(gh.deletes(), []);
  });

  it("fechar issue superada também tira a label", () => {
    const gh = fakeGh([], (a) =>
      a[1] === "list" ? ok(JSON.stringify([{ number: 6032, body: "<!-- alarm-finding: c:old -->" }])) : undefined,
    );
    assert.deepEqual(closeSupersededAlarmIssues("c", null, "/tmp", gh.run).closed, [6032]);
    assert.deepEqual(gh.deletes(), [DELETE_PATH]);
  });

  it("falha ao remover a label não impede o fechamento", () => {
    for (const fail of [
      () => ({ status: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" }),
      () => {
        throw new Error("spawn");
      },
    ]) {
      const gh = fakeGh([], (a) => (a.includes("DELETE") ? fail() : undefined));
      assert.equal(closeAlarmIssue(6032, 2, "/tmp", gh.run), true);
    }
  });

  it("reabrir tira a label posta antes do último fechamento (caso #6032)", () => {
    const gh = fakeGh([
      blocked("2026-08-30T05:37:41Z"),
      closedEv("2026-08-30T13:00:15Z"),
      reopenedEv("2026-12-28T21:00:40Z"),
    ]);
    assert.equal(ensureAlarmIssue(finding, closed, "/tmp", gh.run).action, "reopened");
    assert.deepEqual(gh.deletes(), [DELETE_PATH]);
  });

  it("reabrir mantém a label posta depois do último fechamento", () => {
    const gh = fakeGh([
      closedEv("2026-12-24T13:00:07Z"),
      reopenedEv("2026-12-28T21:00:40Z"),
      blocked("2026-12-28T22:00:00Z"),
    ]);
    ensureAlarmIssue(finding, closed, "/tmp", gh.run);
    assert.deepEqual(gh.deletes(), []);
  });

  it("reabrir não chama DELETE quando a label já saiu", () => {
    const gh = fakeGh([
      blocked("2026-08-30T05:37:41Z"),
      ["unlabeled", "2026-08-30T06:00:00Z", "bloqueio-execucao"],
      closedEv("2026-08-30T13:00:15Z"),
    ]);
    ensureAlarmIssue(finding, closed, "/tmp", gh.run);
    assert.deepEqual(gh.deletes(), []);
  });

  it("falha ao ler eventos não impede a reabertura nem remove às cegas", () => {
    const gh = fakeGh([], (a) => (a[1]?.endsWith("/events") ? { status: 1, stdout: "", stderr: "x" } : undefined));
    assert.equal(ensureAlarmIssue(finding, closed, "/tmp", gh.run).action, "reopened");
    assert.deepEqual(gh.deletes(), []);
  });

  it("achado que declara bloqueio-execucao recebe a label de volta na reabertura", () => {
    const gh = fakeGh([]);
    const res = ensureAlarmIssue({ ...finding, labels: ["bloqueio-execucao"] }, closed, "/tmp", gh.run);
    assert.equal(res.action, "reopened");
    assert.ok(gh.calls.some((c) => c.includes("POST") && c.includes("labels[]=bloqueio-execucao")));
    assert.deepEqual(gh.deletes(), []);
  });
});
