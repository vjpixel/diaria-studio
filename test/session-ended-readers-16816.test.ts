/**
 * Review da PR #16816 (#16786): o filtro de sessão encerrada vale também para a
 * concessão de merge, o registro interativo e o consumo; o beacon recomeça o
 * registro interativo encerrado; e o log de ciclo de vida é lido uma vez.
 * Tudo em tmpdir, nunca no `data/` real.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  endSession,
  grantMergeWindow,
  machineTag,
  registerSession,
  sessionFilePath,
  sessionsDir,
  type SessionKind,
} from "../scripts/lib/session-registry.ts";
import { readEndedEvents } from "../.claude/hooks/lib/session-ended.mjs";
// @ts-expect-error -- hook .mjs sem tipos
import { readLiveInteractiveRegistrationFor, readLiveMergeGrantFor } from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";
// @ts-expect-error -- hook .mjs sem tipos
import { findLiveMergeGrantFile } from "../.claude/hooks/consume-merge-grant-on-merge.mjs";

const BEACON = fileURLToPath(new URL("../.claude/hooks/session-beacon.mjs", import.meta.url));
const TAG = machineTag();
const SID = "aaaaaaaa-1111-2222-3333-444444444444";
const BENEF = "beneficiaria-16816";

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "session-ended-16816-"));
  roots.push(root);
  mkdirSync(sessionsDir(root), { recursive: true });
  return root;
}

function register(root: string, kind: SessionKind): string {
  registerSession(root, kind, SID, { tag: TAG, startedAt: new Date(Date.now() - 60_000).toISOString() });
  return sessionFilePath(root, kind, TAG, SID);
}

/** Encerra e devolve ao disco o arquivo de antes do `end`, como o sync faz. */
function endAndResurrect(root: string, kind: SessionKind, path: string): void {
  const before = readFileSync(path, "utf8");
  assert.equal(endSession(root, kind, SID, TAG), true);
  writeFileSync(path, before, "utf8");
}

describe("#16816: concessão de coordenadora encerrada", () => {
  it("vale antes do end e deixa de valer no guard e no consumo depois dele", () => {
    const root = freshRoot();
    const path = register(root, "overnight");
    assert.equal(grantMergeWindow(root, "overnight", SID, BENEF, { pr: 7, tag: TAG }).ok, true);
    assert.equal(readLiveMergeGrantFor(root, BENEF)?.pr, 7);
    assert.ok(findLiveMergeGrantFile(root, BENEF));

    endAndResurrect(root, "overnight", path);
    assert.equal(readLiveMergeGrantFor(root, BENEF), null);
    assert.equal(findLiveMergeGrantFile(root, BENEF, Date.now(), true), null);
  });
});

/**
 * O `end` de uma `interactive` não grava evento de ciclo de vida (só as
 * coordenadoras gravam): o fim fica na cópia carimbada com `endedAt`.
 */
function stampEndedCopy(path: string): void {
  const record = JSON.parse(readFileSync(path, "utf8"));
  const endedAt = new Date(Date.now() - 30_000).toISOString();
  writeFileSync(`${path}.conflict2`, JSON.stringify({ ...record, endedAt }), "utf8");
}

describe("#16816: registro interativo encerrado", () => {
  for (const copyOnly of [false, true]) {
    it(`não conta como sessão viva (só cópias de conflito: ${copyOnly})`, () => {
      const root = freshRoot();
      const path = register(root, "interactive");
      assert.equal(readLiveInteractiveRegistrationFor(root, SID), true);
      stampEndedCopy(path);
      if (copyOnly) {
        // heartbeat posterior ao `endedAt`: passa pelo pré-filtro das cópias
        writeFileSync(`${path}.conflict1`, readFileSync(path, "utf8"), "utf8");
        rmSync(path);
      }
      assert.equal(readLiveInteractiveRegistrationFor(root, SID), false);
    });
  }

  it("o beacon recomeça o registro e a sessão volta a ser vista", () => {
    const root = freshRoot();
    spawnSync("git", ["init", "-q"], { cwd: root });
    const path = register(root, "interactive");
    const oldStartedAt = JSON.parse(readFileSync(path, "utf8")).startedAt;
    stampEndedCopy(path);

    const payload = { session_id: SID, tool_name: "Bash", tool_input: { command: "ls" }, cwd: root };
    const result = spawnSync(process.execPath, [BEACON], { cwd: root, input: JSON.stringify(payload), encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.notEqual(JSON.parse(readFileSync(path, "utf8")).startedAt, oldStartedAt);
    assert.equal(readLiveInteractiveRegistrationFor(root, SID), true);
  });
});

describe("#16816: log de ciclo de vida", () => {
  it("é relido só quando muda", () => {
    const root = freshRoot();
    const log = join(root, "data", "session-lifecycle.x.jsonl");
    const line = (sessionId: string) =>
      `${JSON.stringify({ event: "ended", kind: "overnight", machineTag: TAG, sessionId, ts: new Date().toISOString() })}\n`;
    writeFileSync(log, line("a"), "utf8");
    let reads = 0;
    const fs = {
      readdirSync,
      statSync,
      readFileSync: (p: string, enc: BufferEncoding) => {
        reads += 1;
        return readFileSync(p, enc);
      },
    };
    // @ts-expect-error -- o `.d.mts` não declara o `fs` injetável
    const read = (): Map<string, number> => readEndedEvents(root, fs);
    assert.equal(read().size, 1);
    assert.equal(read().size, 1);
    assert.equal(reads, 1);
    appendFileSync(log, line("b"), "utf8");
    assert.equal(read().size, 2);
    assert.equal(reads, 2);
  });
});
