/**
 * #17214 — em worktree sem `node_modules` próprio, os imports resolvem pelo
 * checkout principal (acima), mas o loader `../node_modules/tsx` dos processos
 * filhos não existe: os testes de lock ficavam presos em vez de falhar.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

it("sem node_modules, os testes de lock falham em vez de travar (#17214)", () => {
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const parent = mkdtempSync(join(tmpdir(), "sem-deps-17214-"));
  const copy = join(parent, "worktree");
  const require = createRequire(import.meta.url);
  try {
    // "junction" só importa no Windows (dispensa privilégio de symlink).
    symlinkSync(dirname(dirname(require.resolve("tsx/package.json"))), join(parent, "node_modules"), "junction");
    for (const p of ["package.json", "scripts", ".claude/hooks", "test/_helpers", "test/session-registry.test.ts"]) {
      cpSync(join(repo, p), join(copy, p), { recursive: true });
    }
    // O runner carrega o tsx DESTE checkout; os filhos procuram o da cópia, que não existe.
    const tsx = pathToFileURL(require.resolve("tsx")).href;
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT; // senão o `--test` aninhado não roda nada
    const r = spawnSync(
      process.execPath,
      ["--import", tsx, "--test", "--test-reporter=spec", "--test-name-pattern=#6952", "test/session-registry.test.ts"],
      { cwd: copy, env, encoding: "utf8", timeout: 90_000 },
    );
    assert.equal(r.error, undefined, "a suíte travou até o timeout");
    assert.equal(r.status, 1, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /heartbeat espera o lock/, "os testes nem chegaram a rodar");
    assert.doesNotMatch(r.stdout, /Promise resolution is still pending/);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
