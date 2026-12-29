/**
 * #17815 — a limpeza removeu o worktree que era o diretório atual de uma sessão
 * parada, com testes em `data/` fora do git. Tudo aqui roda em diretórios
 * temporários; nenhum worktree real é tocado.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  removeWorktreeSafe,
  runMainWithCheckers,
  selectInUseWorktreeNames,
  type WorktreeEntry,
} from "../scripts/cleanup-merged-worktrees.ts";
import { listOwnDataFiles, rescueOwnData } from "../scripts/lib/orphan-rescue.ts";
import {
  findCwdHolder,
  listLiveHarnessSessions,
  listProcessCwds,
  type CwdHolder,
} from "../scripts/lib/worktree-cwd-guard.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "cwd-17815-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const holder = (cwd: string): CwdHolder => ({ pid: 1, cwd, source: "sessão", sessionId: "s1" });

describe("#17815 — fontes do diretório atual", () => {
  it("lê /proc/<pid>/cwd no Linux e degrada para vazio fora dele", () => {
    const proc = tmp();
    mkdirSync(join(proc, "42"));
    mkdirSync(join(proc, "self"));
    symlinkSync("/x/.claude/worktrees/wt", join(proc, "42", "cwd"));
    assert.deepEqual(listProcessCwds({ platform: "linux", procRoot: proc }), [
      { pid: 42, cwd: "/x/.claude/worktrees/wt", source: "processo" },
    ]);
    assert.deepEqual(listProcessCwds({ platform: "darwin", procRoot: proc }), []);
    assert.deepEqual(listProcessCwds({ platform: "linux", procRoot: join(proc, "nada") }), []);
  });

  it("sessão parada: o cwd vem do último registro do transcript", () => {
    const claude = tmp();
    mkdirSync(join(claude, "sessions"));
    mkdirSync(join(claude, "projects", "p"), { recursive: true });
    writeFileSync(join(claude, "sessions", "10.json"), JSON.stringify({ pid: 10, sessionId: "abc", cwd: "/repo" }));
    writeFileSync(join(claude, "sessions", "11.json"), JSON.stringify({ pid: 11, sessionId: "morta", cwd: "/repo" }));
    writeFileSync(
      join(claude, "projects", "p", "abc.jsonl"),
      `${JSON.stringify({ cwd: "/repo" })}\n${JSON.stringify({ cwd: "/repo/.claude/worktrees/wt" })}\n{"type":"x"}\n`,
    );
    const live = listLiveHarnessSessions({ claudeDir: claude, isPidAlive: (pid) => pid === 10, platform: "darwin" });
    assert.deepEqual(live, [{ pid: 10, sessionId: "abc", cwds: ["/repo", "/repo/.claude/worktrees/wt"] }]);
  });

  it("casa o próprio worktree e subpastas, não o irmão de prefixo nem o pai", () => {
    assert.ok(findCwdHolder("/r/w/agent-1", [holder("/r/w/agent-1")]));
    assert.ok(findCwdHolder("/r/w/agent-1", [holder("/r/w/agent-1/scripts")]));
    assert.equal(findCwdHolder("/r/w/agent-1", [holder("/r/w/agent-10"), holder("/r")]), undefined);
  });
});

describe("#17815 — sessão com heartbeat velho", () => {
  const session = (processAlive: boolean) =>
    ({
      sessionId: "outra",
      stale: true,
      processAlive,
      touched_paths: [".claude/worktrees/wt/a.ts"],
    }) as never;

  it("protege o worktree enquanto o processo existe", () => {
    assert.ok(selectInUseWorktreeNames([session(true)]).names.has("wt"));
    assert.equal(selectInUseWorktreeNames([session(false)]).names.size, 0);
  });

  it("main(): worktree mergeado que é o cwd de alguém não é removido", () => {
    const repo = tmp();
    const entry = (name: string): WorktreeEntry => ({
      path: `${repo}/.claude/worktrees/${name}`,
      branch: `overnight/${name}`,
      locked: false,
    });
    const removed: string[] = [];
    runMainWithCheckers({}, repo, {
      isMerged: () => true,
      hasOpenPr: () => false,
      branchExistsLocally: () => true,
      issueClosedAtMs: () => null,
      listWorktrees: () => [{ path: repo, branch: "master", locked: false }, entry("parado"), entry("livre")],
      listActiveSessions: () => ({ sessions: [], readable: true }),
      listProcesses: () => [],
      listCwdHolders: () => [holder(entry("parado").path)],
      isWorktreeDirty: () => false,
      removeWorktree: (path) => {
        removed.push(path);
        return { ok: true };
      },
      removeWorktreeDir: () => ({ dirRemoved: true, errors: [] }),
      findHusks: () => [],
    });
    assert.deepEqual(removed, [entry("livre").path]);
  });
});

describe("#17815 — data/ própria do worktree", () => {
  const setup = () => {
    const repo = tmp();
    const wt = tmp();
    mkdirSync(join(repo, "data"));
    mkdirSync(join(wt, "data", "teste"), { recursive: true });
    writeFileSync(join(wt, "data", "teste", "saida.md"), "resultado do ensaio");
    return { repo, wt };
  };
  const gitOk = () => ({ status: 0, stdout: "", stderr: "" });

  it("copia para data/worktree-rescue antes de remover", () => {
    const { repo, wt } = setup();
    const r = rescueOwnData(wt, repo, { blobsPresent: () => new Set() });
    assert.ok(r.ok && r.rescueDir);
    assert.equal(readFileSync(join(r.rescueDir, "files", "teste", "saida.md"), "utf8"), "resultado do ensaio");
    assert.deepEqual(r.files, ["data/teste/saida.md"]);
  });

  it("data/ que é link não é seguida", () => {
    const wt = tmp();
    const drive = tmp();
    writeFileSync(join(drive, "segredo.csv"), "x");
    symlinkSync(drive, join(wt, "data"));
    assert.deepEqual(listOwnDataFiles(wt), []);
  });

  it("removeWorktreeSafe não chama o git se não der para copiar", () => {
    const { wt } = setup();
    const semData = tmp(); // sem data/: não há onde guardar o resgate
    let calls = 0;
    const r = removeWorktreeSafe(wt, semData, [], {
      getCwdHolders: () => [],
      run: () => {
        calls++;
        return gitOk();
      },
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /data\/teste\/saida\.md/);
    assert.equal(calls, 0);
    assert.ok(existsSync(join(wt, "data", "teste", "saida.md")));
    assert.deepEqual(readdirSync(semData), []);
  });

  it("removeWorktreeSafe recusa o cwd de alguém sem chamar o git", () => {
    const { repo, wt } = setup();
    let calls = 0;
    const r = removeWorktreeSafe(wt, repo, [], {
      getCwdHolders: () => [holder(wt)],
      run: () => {
        calls++;
        return gitOk();
      },
    });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /diretório atual/);
    assert.equal(calls, 0);
  });
});

describe("#17815 — teto do resgate da data/ própria", () => {
  it("arquivo acima do teto mantém o worktree e a mensagem diz qual, o tamanho e o que fazer", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { rescueOwnData } = await import("../scripts/lib/orphan-rescue.ts");
    const base = mkdtempSync(join(tmpdir(), "teto-17815-"));
    try {
      const wt = join(base, "wt");
      mkdirSync(join(wt, "data"), { recursive: true });
      mkdirSync(join(base, "repo", "data"), { recursive: true });
      writeFileSync(join(wt, "data", "grande.bin"), Buffer.alloc(2048));
      const r = rescueOwnData(wt, join(base, "repo"), {
        limits: { maxFiles: 10, maxBytes: 1024 },
        blobsPresent: () => new Set(),
      });
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.match(r.error, /grande\.bin/);
        assert.ok(r.error.includes(wt), r.error);
        assert.match(r.error, /MB.*rode a limpeza de novo/s);
      }
      assert.equal(existsSync(join(wt, "data", "grande.bin")), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
