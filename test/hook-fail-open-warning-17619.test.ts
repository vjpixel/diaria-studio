/**
 * #17619 — erro inesperado nos guards de commit continua sem bloquear, mas sai
 * aviso (`systemMessage` + stderr) com o motivo, sem repetir o comando.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hookFailureReason } from "../.claude/hooks/lib/hook-failure-warning.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SECRET = "sk-segredo-17619";
/** Não é JSON, e a mensagem do `JSON.parse` repetiria o trecho com o segredo. */
const BROKEN_INPUT = `${SECRET} git commit -m x`;

const hookPath = (name: string) => join(REPO, ".claude", "hooks", `${name}.mjs`);

type RunHook = (data: string, write: (s: string) => void, deps?: Record<string, unknown>) => void;
const load = async (name: string): Promise<RunHook> => (await import(pathToFileURL(hookPath(name)).href)).runHook;

function cli(name: string, input: string) {
  return spawnSync(process.execPath, [hookPath(name)], {
    input,
    encoding: "utf8",
    env: { ...process.env, DIARIA_SESSION_KIND: "continuo" },
  });
}

/** Roda `fn` com o `process.stderr.write` trocado. */
function withStderr(write: (s: string) => boolean, fn: () => void): void {
  const original = process.stderr.write;
  process.stderr.write = write as typeof process.stderr.write;
  try {
    fn();
  } finally {
    process.stderr.write = original;
  }
}

for (const name of ["block-continuo-master-commit", "block-worktree-alien-commit"]) {
  describe(`#17619: ${name} quebrado avisa e não bloqueia`, () => {
    it("entrada que não é JSON: systemMessage e stderr com o motivo, sem o comando", () => {
      const res = cli(name, BROKEN_INPUT);
      assert.equal(res.status, 0, res.stderr);
      const out = JSON.parse(res.stdout);
      assert.equal(out.hookSpecificOutput, undefined);
      assert.match(out.systemMessage, /liberado sem conferir.*SyntaxError.*#17619/);
      assert.ok(res.stderr.includes(out.systemMessage));
      assert.ok(!(res.stdout + res.stderr).includes("segredo"), res.stdout + res.stderr);
    });

    it("uso normal: nenhuma saída", () => {
      const input = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls -la" }, cwd: tmpdir() });
      const res = cli(name, input);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout, "");
      assert.equal(res.stderr, "");
    });

    it("escrita do aviso falhando não lança", async () => {
      const runHook = await load(name);
      const fail = () => {
        throw new Error("EPIPE");
      };
      withStderr(fail, () => assert.doesNotThrow(() => runHook(BROKEN_INPUT, fail)));
    });
  });
}

describe("#17619: erro na checagem de um diretório (block-worktree-alien-commit)", () => {
  it("vira systemMessage, sem a mensagem do erro", async () => {
    const runHook = await load("block-worktree-alien-commit");
    const written: string[] = [];
    const warned: string[] = [];
    runHook(
      JSON.stringify({ tool_name: "Bash", tool_input: { command: "git commit -m x" }, cwd: tmpdir() }),
      (s) => written.push(s),
      {
        check: () => {
          throw new TypeError(`Command failed: ${SECRET}`);
        },
        warn: (line: string) => warned.push(line),
      },
    );
    assert.equal(written.length, 1);
    const { systemMessage } = JSON.parse(written[0]);
    assert.match(systemMessage, /TypeError.*#17619/);
    assert.deepEqual(warned, [systemMessage]);
    assert.ok(!systemMessage.includes("segredo"));
  });
});

describe("#17619: hookFailureReason", () => {
  it("traz classe, código e posição; nunca a mensagem, mesmo imitando um quadro", () => {
    const err = Object.assign(new Error(`${SECRET}\n    at ${SECRET}.mjs:1:1`), { code: "ENOENT" });
    const reason = hookFailureReason(err);
    assert.match(reason, /^Error ENOENT/);
    assert.ok(!reason.includes("segredo"), reason);
    assert.equal(hookFailureReason(SECRET), "valor lançado que não é Error");
  });
});
