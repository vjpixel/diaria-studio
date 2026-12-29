/**
 * test/session-unreadable-warnings-17878.test.ts (#17878)
 *
 * Leituras do registro de sessões que antes falhavam em silêncio. Tudo em
 * diretório temporário.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { listSkippedSessionFiles, readMergedSessionGroups } from "../scripts/lib/session-registry.ts";
import { resolveMainCheckoutRoot } from "../scripts/lib/main-checkout-root.ts";
import { runBranchCleanupGc } from "../scripts/weekly-cleanup.ts";
import { EXIT_REGISTRY_UNREADABLE } from "../scripts/lib/branch-cleanup.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "unreadable-17878-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "data", "sessions");
  mkdirSync(dir, { recursive: true });
  return { root, dir };
}

/** Captura stderr/stdout escritos durante `fn`. */
function capture(t: TestContext, fn: () => void): { err: string; out: string } {
  let err = "";
  let out = "";
  const e = t.mock.method(process.stderr, "write", (s: string) => ((err += s), true));
  const o = t.mock.method(process.stdout, "write", (s: string) => ((out += s), true));
  try {
    fn();
  } finally {
    e.mock.restore();
    o.mock.restore();
  }
  return { err, out };
}

test("#17878: sessão ilegível sem cópia legível é avisada em stderr, pelo nome, sem lançar", (t) => {
  const { root, dir } = fixture(t);
  writeFileSync(join(dir, "develop-pc-quebrada.json"), "{ truncado");
  writeFileSync(join(dir, "overnight-pc-sem-id.json"), "{}");
  let records: unknown[] = [];
  const { err } = capture(t, () => {
    records = readMergedSessionGroups(root);
  });
  assert.deepEqual(records, []);
  assert.match(err, /develop-pc-quebrada\.json/);
  assert.match(err, /overnight-pc-sem-id\.json/);
  assert.equal(listSkippedSessionFiles(root).length, 2);
});

test("#17878: registro sem arquivo ilegível não avisa nada", (t) => {
  const { root, dir } = fixture(t);
  writeFileSync(join(dir, "develop-pc-ok.json"), JSON.stringify({ sessionId: "ok", kind: "develop", machineTag: "pc" }));
  assert.deepEqual(listSkippedSessionFiles(root), []);
});

test("#17878: falha do git avisa em stderr a queda para o cwd", (t) => {
  let root = "";
  const { err, out } = capture(t, () => {
    root = resolveMainCheckoutRoot("/tmp/x", () => null);
  });
  assert.equal(root, resolve("/tmp/x"));
  assert.match(err, /git rev-parse falhou/);
  assert.equal(out, "");
});

test("#17878: com o git respondendo, não há aviso", (t) => {
  const { err } = capture(t, () => resolveMainCheckoutRoot("/tmp/x", () => "/srv/main/.git"));
  assert.equal(err, "");
});

test("#17878: GC semanal só engole o exit code de registro ilegível", () => {
  const fail = (status: number) => () => {
    throw Object.assign(new Error("exit"), { status });
  };
  const logs: string[] = [];
  runBranchCleanupGc(fail(EXIT_REGISTRY_UNREADABLE), (m) => logs.push(m));
  assert.equal(logs.length, 1);
  assert.throws(() => runBranchCleanupGc(fail(1), () => {}));
});
