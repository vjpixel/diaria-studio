/**
 * #17434 — `unbash` de outra major importa sem erro e o guard perderia heredoc
 * e here-string calado: a sonda de formato derruba o parser e avisa.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));
const HOOK = join(REPO, ".claude", "hooks", "block-worktree-alien-commit.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Forma da saída do `unbash` 4.0.3 para `cat <<E\nx\nE` (lida do pacote real). */
const OLD_AST = {
  type: "Script",
  commands: [
    {
      type: "Statement",
      command: {
        type: "Command",
        name: { text: "cat", value: "cat" },
        prefix: [],
        suffix: [],
        redirects: [{ operator: "<<", target: { text: "E", value: "E" }, content: "x\n" }],
      },
      redirects: [],
    },
  ],
};

/** Roda o hook real com o `import("unbash")` resolvido para um módulo com `source`. */
function runHookWithParser(source: string, command: string) {
  const root = mkdtempSync(join(tmpdir(), "parser-17434-"));
  dirs.push(root);
  const fake = join(root, "unbash.mjs");
  writeFileSync(fake, source);
  const url = JSON.stringify(pathToFileURL(fake).href);
  const loader = join(root, "loader.mjs");
  writeFileSync(
    loader,
    `import { registerHooks } from "node:module";
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "unbash" ? { url: ${url}, shortCircuit: true } : next(specifier, context),
});
`,
  );
  const env = { ...process.env };
  delete env.DIARIA_ALIEN_COMMIT_NO_PARSER;
  return spawnSync(process.execPath, ["--import", pathToFileURL(loader).href, HOOK], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, session_id: "s", cwd: root }),
    encoding: "utf8",
    env,
  });
}

describe("#17434: hook com parser de formato antigo", () => {
  const old = `export function parse() { return ${JSON.stringify(OLD_AST)}; }\n`;

  it("avisa uma vez no stderr, com o que fazer, sem barrar comando legítimo", () => {
    for (const command of ["echo oi", "cat <<E\nx\nE", "git commit -m a"]) {
      const res = runHookWithParser(old, command);
      assert.equal(res.status, 0, res.stderr);
      assert.equal(res.stdout.trim(), "", command);
      assert.equal(res.stderr.match(/formato da AST inesperado/g)?.length, 1, res.stderr);
      assert.match(res.stderr, /só o tokenizador\. Instale as dependências no checkout principal \(npm install --no-save\)/);
    }
  });

  it("parser no formato atual: sem aviso", () => {
    const real = JSON.stringify(import.meta.resolve("unbash"));
    const res = runHookWithParser(`export { parse } from ${real};\n`, "echo oi");
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stderr.trim(), "");
  });
});
