/**
 * #16848 — cópias `.conflictN` de registro de sessão deste host, já superadas
 * pelo original, vão para `_conflitos-{AAMMDD}/` sem perder claim nem estado.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  archiveSupersededConflictCopies,
  planArchiveSupersededConflictCopies,
  listActiveSessions,
} from "../scripts/lib/session-registry.ts";
import { archiveLogLines } from "../scripts/session-registry-gc.ts";

const NOW = Date.parse("2026-12-25T15:00:00Z"); // 12:00 BRT
const at = (minAgo: number) => new Date(NOW - minAgo * 60_000).toISOString();
const STEM = "overnight-300-aaaa.json";
const roots: string[] = [];

after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

function record(over: Record<string, unknown> = {}) {
  return {
    kind: "overnight",
    machineTag: "300",
    sessionId: "aaaa",
    startedAt: at(600),
    lastHeartbeat: at(5),
    claimed_issues: [1, 2],
    claimed_issues_at: { "1": at(500), "2": at(400) },
    ...over,
  };
}

function setup(files: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "arch-conf-"));
  roots.push(root);
  const dir = join(root, "data", "sessions");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof body === "string" ? body : JSON.stringify(body));
  }
  return { root, dir, archive: join(dir, "_conflitos-261225") };
}

const opts = { now: NOW, localMachineTag: "300" };

describe("#16848 — arquivar cópias de conflito superadas", () => {
  it("move a cópia superada (inclusive em cadeia) e a união do read-path não muda", () => {
    const older = record({ lastHeartbeat: at(30), claimed_issues: [1], claimed_issues_at: { "1": at(500) } });
    const { root, dir, archive } = setup({
      [STEM]: record(),
      [`${STEM}.conflict1`]: older,
      [`${STEM}.conflict1.conflict2`]: older,
    });
    const before = listActiveSessions(root, NOW);
    const out = archiveSupersededConflictCopies(root, opts);
    assert.deepEqual(out.map((e) => e.action), ["archived", "archived"]);
    assert.equal(existsSync(join(dir, `${STEM}.conflict1`)), false);
    assert.equal(readFileSync(join(archive, `${STEM}.conflict1`), "utf8"), JSON.stringify(older));
    assert.ok(existsSync(join(dir, STEM)));
    assert.deepEqual(listActiveSessions(root, NOW), before);
  });

  it("dry-run não move nada", () => {
    const { root, dir, archive } = setup({ [STEM]: record(), [`${STEM}.conflict1`]: record({ lastHeartbeat: at(30) }) });
    assert.equal(planArchiveSupersededConflictCopies(root, opts)[0]!.action, "archived");
    assert.ok(existsSync(join(dir, `${STEM}.conflict1`)));
    assert.equal(existsSync(archive), false);
  });

  it("destino ocupado (rclone reusa o N) não é sobrescrito", () => {
    const { root, dir, archive } = setup({ [STEM]: record(), [`${STEM}.conflict1`]: record({ lastHeartbeat: at(30) }) });
    mkdirSync(archive);
    writeFileSync(join(archive, `${STEM}.conflict1`), "anterior");
    archiveSupersededConflictCopies(root, opts);
    assert.equal(readFileSync(join(archive, `${STEM}.conflict1`), "utf8"), "anterior");
    assert.ok(existsSync(join(archive, `${STEM}.conflict1-2`)));
    assert.equal(existsSync(join(dir, `${STEM}.conflict1`)), false);
  });

  const grant = { grantedBy: "aaaa", grantedTo: "bbbb", grantedAt: at(2) };
  const kept: Array<[string, unknown, unknown?]> = [
    ["claim que só a cópia tem", record({ claimed_issues: [1, 2, 3] })],
    ["claim de outro repo só na cópia", record({ claimed_foreign_issues: ["o/r#9"] })],
    ["início de claim mais antigo na cópia", record({ claimed_issues_at: { "1": at(550), "2": at(400) } })],
    ["claim só no histórico _ever da cópia", record({ claimed_issues_ever: [1, 2, 7] })],
    ["claim de outro repo só no histórico _ever da cópia", record({ claimed_foreign_issues_ever: ["o/r#9"] })],
    ["heartbeat mais novo", record({ lastHeartbeat: at(1) })],
    ["merge_grant vivo só na cópia", record({ merge_grant: grant })],
    ["consumo do grant só na cópia", record({ merge_grant: { ...grant, consumedAt: at(1) } }), record({ merge_grant: grant })],
    ["carimbo de end só na cópia", record({ endedAt: at(3) })],
    ["cópia de outro host", record({ machineTag: "Neo" })],
    ["cópia ilegível", "{quebrado"],
    ["original ilegível", record(), "{quebrado"],
  ];
  for (const [name, copy, original] of kept) {
    it(`mantém: ${name}`, () => {
      const { root, dir } = setup({ [STEM]: original ?? record(), [`${STEM}.conflict1`]: copy });
      assert.equal(archiveSupersededConflictCopies(root, opts)[0]!.action, "kept");
      assert.ok(existsSync(join(dir, `${STEM}.conflict1`)));
    });
  }

  it("falha ao mover não conta como mantida e aparece no resumo", () => {
    const { root, dir, archive } = setup({ [STEM]: record(), [`${STEM}.conflict1`]: record({ lastHeartbeat: at(30) }) });
    writeFileSync(archive, "arquivo no lugar da pasta");
    const out = archiveSupersededConflictCopies(root, opts);
    assert.deepEqual(out.map((e) => e.action), ["failed"]);
    assert.ok(existsSync(join(dir, `${STEM}.conflict1`)));
    const lines = archiveLogLines(out, false);
    assert.match(lines[0]!, /conflito-falhou/);
    assert.match(lines.at(-1)!, /0\/1 .*, 1 falha\(s\) ao mover/);
  });

  it("mantém cópia sem original e registro de outro host", () => {
    const neo = "develop-Neo-cccc.json";
    const other = record({ kind: "develop", machineTag: "Neo", sessionId: "cccc" });
    const { root, dir } = setup({
      [`${STEM}.conflict1`]: record(),
      [neo]: other,
      [`${neo}.conflict1`]: other,
    });
    const out = archiveSupersededConflictCopies(root, opts);
    assert.deepEqual(out.map((e) => e.action), ["kept", "kept"]);
    assert.ok(existsSync(join(dir, `${STEM}.conflict1`)));
    assert.ok(existsSync(join(dir, `${neo}.conflict1`)));
  });
});
