/**
 * Regressão #16513: `.env` presente e ilegível, ponta a ponta. Arquivo à parte
 * porque copia os módulos de `.claude/hooks/lib/` para uma árvore temporária
 * (os originais só são lidos).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIP_WIN32 = process.platform === "win32" && "#11243: gh-wrapper só é instalado no 300 (Linux)";

/** `.env` como diretório: a leitura falha com EISDIR, inclusive como root. */
function brokenTree() {
  const dir = mkdtempSync(join(tmpdir(), "gh-16513-env-"));
  for (const rel of [
    "hermes/scripts/gh-wrapper.mjs",
    "hermes/scripts/lib/gh-wrapper-core.mjs",
    ".claude/hooks/lib/secret-patterns.mjs",
    ".claude/hooks/lib/env-secrets.mjs",
    ".claude/hooks/lib/gh-publishing-subcommands.mjs",
  ]) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    copyFileSync(join(ROOT, rel), join(dir, rel));
  }
  mkdirSync(join(dir, ".env"));
  mkdirSync(join(dir, "bin"));
  writeFakeGh(
    join(dir, "bin"),
    `#!/usr/bin/env node\nrequire("node:fs").writeFileSync(${JSON.stringify(join(dir, "called"))}, "1");\n`,
  );
  return dir;
}

describe("#16513: .env presente e ilegível, ponta a ponta", () => {
  it("wrapper: publicar sai 1 sem chamar o gh; leitura passa", { skip: SKIP_WIN32 }, () => {
    const dir = brokenTree();
    try {
      const run = (argv: string[]) =>
        spawnSync(process.execPath, [join(dir, "hermes/scripts/gh-wrapper.mjs"), ...argv], {
          // base sem /usr/bin: o único `gh` alcançável é o falso
          env: fakeGhEnv(join(dir, "bin"), {}, { ...process.env, PATH: dirname(process.execPath) }),
          input: "",
          encoding: "utf8",
          timeout: 20_000,
        });
      const published = run(["pr", "comment", "1", "--body", "texto limpo"]);
      assert.equal(published.status, 1, published.stderr);
      assert.match(published.stderr, /não consegui ler .*\.env/);
      assert.equal(existsSync(join(dir, "called")), false);
      const read = run(["pr", "view", "1"]);
      assert.equal(read.status, 0, read.stderr);
      assert.equal(existsSync(join(dir, "called")), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#16623: o wrapper repassa os valores do .env para a checagem", { skip: SKIP_WIN32 }, () => {
    const dir = brokenTree();
    // Inventado, sem formato de credencial: só o `.env` faz dele segredo.
    const value = ["valor", "inventado", "do", "ambiente"].join("-");
    try {
      rmSync(join(dir, ".env"), { recursive: true });
      writeFileSync(join(dir, ".env"), `SERVICO_FICTICIO_TOKEN=${value}\n`);
      const r = spawnSync(process.execPath, [join(dir, "hermes/scripts/gh-wrapper.mjs"), "pr", "comment", "1", "--body", `x ${value}`], {
        env: fakeGhEnv(join(dir, "bin"), {}, { ...process.env, PATH: dirname(process.execPath) }),
        input: "",
        encoding: "utf8",
        timeout: 20_000,
      });
      assert.equal(r.status, 1, r.stderr);
      assert.match(r.stderr, /SERVICO_FICTICIO_TOKEN/);
      assert.ok(!r.stderr.includes(value));
      assert.equal(existsSync(join(dir, "called")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI de redação sai com erro e sem texto", () => {
    const dir = brokenTree();
    try {
      for (const mode of ["redact", "check"]) {
        const r = spawnSync(process.execPath, [join(dir, ".claude/hooks/lib/secret-patterns.mjs"), mode], {
          input: "texto",
          encoding: "utf8",
        });
        assert.deepEqual([r.status, r.stdout], [3, ""], mode);
        assert.match(r.stderr, /#16513/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
