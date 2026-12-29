/**
 * #16655: cada bloqueio de hook vai ao run-log só com texto do código-fonte
 * (nome, motivo fixo, nome da constante). Nada do comando ou do input.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GUARDS } from "../.claude/hooks/pretooluse-bash-dispatch.mjs";
import {
  HOOK_BLOCK_MOTIVOS,
  hookBlockLogRoot,
  logHookBlock,
  mainCheckoutRoot,
} from "../.claude/hooks/lib/hook-block-log.mjs";

const ROOT = join(import.meta.dirname, "..");
const HOOKS = join(ROOT, ".claude", "hooks");
// montado em partes para não parecer segredo no diff
const FAKE_SECRET = ["ghp", "_", "FAKE16655".repeat(4)].join("");

const dirs: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "hook-block-16655-"));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const logOf = (root: string) => join(root, "data", "run-log.jsonl");
// o pedaço depois do último "\n" é vazio ou uma linha ainda sendo gravada (#17882)
const events = (root: string) =>
  readFileSync(logOf(root), "utf8")
    .split("\n")
    .slice(0, -1)
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l))
    .filter((e) => e.message === "hook_block");

// quem grava é um filho detached: o hook sai antes do append
async function waitFor(cond: () => boolean, what: string) {
  const end = Date.now() + 30_000;
  while (!cond()) {
    assert.ok(Date.now() < end, `não apareceu: ${what}`);
    await sleep(50);
  }
}
async function loggedEvents(root: string, n: number) {
  await waitFor(() => existsSync(logOf(root)) && events(root).length >= n, `${n} hook_block`);
  return events(root).sort((a, b) => a.details.hook.localeCompare(b.details.hook));
}

function runHookFile(file: string, payload: unknown, logRoot: string, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [join(HOOKS, file)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, DIARIA_HOOK_BLOCK_LOG_ROOT: logRoot, ...env },
    timeout: 60_000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

describe("hook-block-log (#16655)", () => {
  it("todo guard do despachante tem motivo fixo", () => {
    for (const g of GUARDS) assert.ok(HOOK_BLOCK_MOTIVOS[g.file.replace(/\.mjs$/, "")], g.file);
  });

  it("não grava o texto do motivo, só o nome da constante quando bate", async () => {
    const root = tmp();
    const env = { DIARIA_HOOK_BLOCK_LOG_ROOT: root };
    logHookBlock("block-x.mjs", "texto fixo", { X_BLOCK_REASON: "texto fixo" }, { env });
    logHookBlock("block-worktree-bare-push", `recusado: ${FAKE_SECRET} em /caminho`, {}, { env });
    const [dynamic, fixed] = await loggedEvents(root, 2);
    assert.deepEqual(fixed.details, { hook: "block-x", motivo: "sem motivo cadastrado", codigo: "X_BLOCK_REASON" });
    assert.equal(dynamic.details.codigo, "dinamico");
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|caminho|texto fixo/);
  });

  it("leitura do log ignora arquivo vazio e linha ainda sem \\n (#17882)", () => {
    const root = tmp();
    mkdirSync(join(root, "data"));
    const line = JSON.stringify({ message: "hook_block", details: { hook: "h" } });
    for (const content of ["", line.slice(0, 10), line]) {
      writeFileSync(logOf(root), content);
      assert.deepEqual(events(root), [], content);
    }
    writeFileSync(logOf(root), `${line}\n\n${line.slice(0, 10)}`);
    assert.equal(events(root).length, 1);
  });

  it("sob o test runner, sem raiz explícita, não grava", () => {
    assert.equal(hookBlockLogRoot({ NODE_TEST_CONTEXT: "child-v8" }), null);
    assert.equal(hookBlockLogRoot({ DIARIA_TEST_SUITE: "1" }), null);
  });

  it("fora do teste, sem data/ não cria o diretório", () => {
    const root = tmp();
    // a raiz sai três níveis acima do diretório da lib; os nomes não importam
    assert.equal(hookBlockLogRoot({}, join(root, "a", "b", "c")), null);
    assert.equal(existsSync(join(root, "data")), false);
  });

  it("worktree vinculado grava no checkout principal", () => {
    const main = tmp();
    const wt = tmp();
    writeFileSync(join(wt, ".git"), `gitdir: ${join(main, ".git", "worktrees", "w")}\n`);
    assert.equal(mainCheckoutRoot(wt), main);
  });

  it("despachante de Bash: deny registrado sem o comando, saída igual à sem registro", async () => {
    const root = tmp();
    const command = `gh api repos/o/r/pulls/1/comments -f body=${FAKE_SECRET}`;
    const payload = { tool_name: "Bash", tool_input: { command }, cwd: ROOT, session_id: "s16655" };
    const out = runHookFile("pretooluse-bash-dispatch.mjs", payload, root);
    assert.match(out, /"permissionDecision":"deny"/);
    const unlogged = runHookFile("pretooluse-bash-dispatch.mjs", payload, "");
    assert.equal(out, unlogged);
    const hooks = (await loggedEvents(root, 1)).map((e) => e.details.hook);
    assert.ok(hooks.includes("block-raw-pr-review-comment") || hooks.includes("block-gh-comment-secrets"), `${hooks}`);
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|repos\/o\/r/);
  });

  it("despachante de PowerShell: deny também é registrado", async () => {
    const root = tmp();
    const command = `gh api repos/o/r/pulls/1/comments -f body=${FAKE_SECRET}`;
    const out = runHookFile(
      "pretooluse-other-shell-dispatch.mjs",
      { tool_name: "PowerShell", tool_input: { command }, cwd: ROOT, session_id: "s16655" },
      root,
    );
    assert.match(out, /"permissionDecision":"deny"/);
    const logged = await loggedEvents(root, 1);
    assert.deepEqual(logged.map((e) => e.details.hook), ["block-raw-pr-review-comment"]);
    assert.equal(logged[0].details.codigo, "RAW_PR_REVIEW_COMMENT_BLOCK_REASON");
  });

  it("hook avulso (Write do writer): deny registrado sem o caminho; allow não registra", async () => {
    const root = tmp();
    const write = (file_path: string) =>
      runHookFile(
        "block-writer-destaque-write-path.mjs",
        { agent_type: "writer-destaque", tool_name: "Write", tool_input: { file_path } },
        root,
      );
    write("data/editions/261231/_internal/02-d1-draft.md");
    assert.equal(existsSync(logOf(root)), false);
    assert.match(write(`segredo/${FAKE_SECRET}.md`), /"permissionDecision":"deny"/);
    assert.deepEqual((await loggedEvents(root, 1))[0].details, {
      hook: "block-writer-destaque-write-path",
      motivo: HOOK_BLOCK_MOTIVOS["block-writer-destaque-write-path"],
      codigo: "WRITER_DESTAQUE_WRITE_BLOCK_REASON",
    });
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|segredo\//);
  });

  const RAW_COMMENT = {
    tool_name: "Bash",
    tool_input: { command: "gh api repos/o/r/pulls/1/comments -f body=x" },
    cwd: ROOT,
    session_id: "s16655",
  };
  const ALIEN_WRITE = { agent_type: "writer-destaque", tool_name: "Write", tool_input: { file_path: "fora.md" } };
  const CASES = [
    ["despachante de Bash", "pretooluse-bash-dispatch.mjs", RAW_COMMENT],
    ["hook avulso", "block-writer-destaque-write-path.mjs", ALIEN_WRITE],
  ] as const;

  for (const [label, file, payload] of CASES) {
    it(`${label}: log que falha não muda o deny nem o exit`, () => {
      const notADir = join(tmp(), "arquivo");
      writeFileSync(notADir, "x");
      const out = runHookFile(file, payload, notADir);
      assert.match(out, /"permissionDecision":"deny"/);
      assert.equal(out, runHookFile(file, payload, ""));
      assert.equal(readFileSync(notADir, "utf8"), "x");
    });

    it(`${label}: append travado não segura o processo que decide`, async () => {
      const root = tmp();
      const marker = join(root, "writer.pid");
      const preload = join(root, "travar.cjs");
      // trava o append só no filho que grava
      writeFileSync(
        preload,
        `const fs = require("node:fs");
if ((process.argv[1] || "").endsWith("hook-block-log-writer.mjs")) {
  fs.appendFileSync = () => {
    fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120_000);
  };
  require("node:module").syncBuiltinESMExports();
}
`,
      );
      const NODE_OPTIONS = `--require "${preload.replaceAll("\\", "/")}"`;
      let pid = 0;
      try {
        // spawnSync só volta com o processo encerrado e os pipes fechados
        const out = runHookFile(file, payload, root, { NODE_OPTIONS });
        assert.match(out, /"permissionDecision":"deny"/);
        await waitFor(() => existsSync(marker) && readFileSync(marker, "utf8") !== "", "filho no append");
        pid = Number(readFileSync(marker, "utf8"));
        assert.doesNotThrow(() => process.kill(pid, 0), "o filho ainda devia estar travado");
        assert.equal(existsSync(logOf(root)), false);
      } finally {
        if (pid) {
          process.kill(pid);
          // no Windows o tmpdir só sai depois de o filho morrer
          await sleep(500);
        }
      }
    });
  }
});
