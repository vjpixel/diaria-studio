/**
 * #16655: cada bloqueio de hook vai ao run-log só com texto do código-fonte
 * (nome, motivo fixo, nome da constante). Nada do comando ou do input.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync,readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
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
const events = (root: string) =>
  readFileSync(logOf(root), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l))
    .filter((e) => e.message === "hook_block");

function runHookFile(file: string, payload: unknown, logRoot: string) {
  const r = spawnSync(process.execPath, [join(HOOKS, file)], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: { ...process.env, DIARIA_HOOK_BLOCK_LOG_ROOT: logRoot },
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

  it("não grava o texto do motivo, só o nome da constante quando bate", () => {
    const root = tmp();
    const env = { DIARIA_HOOK_BLOCK_LOG_ROOT: root };
    logHookBlock("block-x.mjs", "texto fixo", { X_BLOCK_REASON: "texto fixo" }, { env });
    logHookBlock("block-worktree-bare-push", `recusado: ${FAKE_SECRET} em /caminho`, {}, { env });
    const [fixed, dynamic] = events(root);
    assert.deepEqual(fixed.details, { hook: "block-x", motivo: "sem motivo cadastrado", codigo: "X_BLOCK_REASON" });
    assert.equal(dynamic.details.codigo, "dinamico");
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|caminho|texto fixo/);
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

  it("despachante de Bash: deny registrado sem o comando, saída igual à sem registro", () => {
    const root = tmp();
    const command = `gh api repos/o/r/pulls/1/comments -f body=${FAKE_SECRET}`;
    const payload = { tool_name: "Bash", tool_input: { command }, cwd: ROOT, session_id: "s16655" };
    const out = runHookFile("pretooluse-bash-dispatch.mjs", payload, root);
    assert.match(out, /"permissionDecision":"deny"/);
    const unlogged = runHookFile("pretooluse-bash-dispatch.mjs", payload, "");
    assert.equal(out, unlogged);
    const hooks = events(root).map((e) => e.details.hook);
    assert.ok(hooks.includes("block-raw-pr-review-comment") || hooks.includes("block-gh-comment-secrets"), `${hooks}`);
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|repos\/o\/r/);
  });

  it("despachante de PowerShell: deny também é registrado", () => {
    const root = tmp();
    const command = `gh api repos/o/r/pulls/1/comments -f body=${FAKE_SECRET}`;
    const out = runHookFile(
      "pretooluse-other-shell-dispatch.mjs",
      { tool_name: "PowerShell", tool_input: { command }, cwd: ROOT, session_id: "s16655" },
      root,
    );
    assert.match(out, /"permissionDecision":"deny"/);
    assert.deepEqual(events(root).map((e) => e.details.hook), ["block-raw-pr-review-comment"]);
    assert.equal(events(root)[0].details.codigo, "RAW_PR_REVIEW_COMMENT_BLOCK_REASON");
  });

  it("hook avulso (Write do writer): deny registrado sem o caminho; allow não registra", () => {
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
    assert.deepEqual(events(root)[0].details, {
      hook: "block-writer-destaque-write-path",
      motivo: HOOK_BLOCK_MOTIVOS["block-writer-destaque-write-path"],
      codigo: "WRITER_DESTAQUE_WRITE_BLOCK_REASON",
    });
    assert.doesNotMatch(readFileSync(logOf(root), "utf8"), /FAKE16655|segredo\//);
  });
});
