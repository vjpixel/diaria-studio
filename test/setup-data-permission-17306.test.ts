/** #17306: liberar a pasta real de `data/` sem tocar no resto do settings.local.json. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CREDENTIAL_DENY_RULES, runDataPermission, withDataDirectory } from "../scripts/setup-data-permission.ts";

function withRoot(fn: (root: string, file: string, target: string) => void, settings?: string): void {
  const root = mkdtempSync(join(tmpdir(), "data-perm-"));
  try {
    mkdirSync(join(root, "data"));
    mkdirSync(join(root, ".claude"));
    writeFileSync(join(root, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: CREDENTIAL_DENY_RULES } }), "utf8");
    const file = join(root, ".claude", "settings.local.json");
    if (settings !== undefined) writeFileSync(file, settings, "utf8");
    fn(root, file, join(root, "drive", "diaria-studio-data"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const apply = { check: false, byEditor: true };

describe("setup-data-permission (#17306)", () => {
  it("inclui o caminho, preserva o resto, e a 2ª execução não muda nada", () => {
    const before = { enabledMcpjsonServers: ["x"], permissions: { allow: ["Bash(ls)"], additionalDirectories: ["/outra"] } };
    withRoot((root, file, target) => {
      const realpath = () => target;
      assert.equal(runDataPermission(root, { ...apply, check: true, realpath }).code, 1);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), before, "--check só lê");
      assert.equal(runDataPermission(root, { ...apply, realpath }).code, 0);
      const first = readFileSync(file, "utf8");
      assert.deepEqual(JSON.parse(first), { ...before, permissions: { ...before.permissions, additionalDirectories: ["/outra", target] } });
      assert.equal(runDataPermission(root, { ...apply, realpath }).code, 0);
      assert.equal(readFileSync(file, "utf8"), first);
      assert.equal(runDataPermission(root, { ...apply, check: true, realpath }).code, 0);
    }, JSON.stringify(before));
  });

  it("cria o arquivo quando não existe", () => {
    withRoot((root, file, target) => {
      assert.equal(runDataPermission(root, { ...apply, realpath: () => target }).code, 0);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { permissions: { additionalDirectories: [target] } });
    });
  });

  it("sem o editor no terminal recusa aplicar, mas o --check funciona", () => {
    withRoot((root, file, target) => {
      assert.equal(runDataPermission(root, { check: false, byEditor: false, realpath: () => target }).code, 2);
      assert.equal(existsSync(file), false);
      assert.equal(runDataPermission(root, { check: true, byEditor: false, realpath: () => target }).code, 1);
    });
  });

  it("segue um link de verdade até a pasta real", () => {
    withRoot((root, file, target) => {
      mkdirSync(target, { recursive: true });
      rmSync(join(root, "data"), { recursive: true });
      symlinkSync(target, join(root, "data"), "junction");
      assert.equal(runDataPermission(root, apply).code, 0);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).permissions.additionalDirectories, [realpathSync.native(target)]);
    });
  });

  it("CLI sem terminal interativo não aplica", () => {
    withRoot((root, file, target) => {
      mkdirSync(target, { recursive: true });
      rmSync(join(root, "data"), { recursive: true });
      symlinkSync(target, join(root, "data"), "junction");
      const repo = resolve(import.meta.dirname, "..");
      const { CLAUDECODE: _omit, ...env } = process.env;
      const run = (...args: string[]) =>
        spawnSync(process.execPath, [join(repo, "node_modules/tsx/dist/cli.mjs"), join(repo, "scripts/setup-data-permission.ts"), ...args], {
          cwd: root, env, input: "", encoding: "utf8", timeout: 60_000,
        }).status;
      assert.equal(run(), 2);
      assert.equal(run("--check"), 1);
      assert.equal(run("--chek"), 2);
      assert.equal(existsSync(file), false);
    });
  });

  it("link para outra pasta (o Drive inteiro) não é liberado", () => {
    withRoot((root, file) => {
      assert.equal(runDataPermission(root, { ...apply, realpath: () => join(root, "My Drive") }).code, 2);
      assert.equal(existsSync(file), false);
    });
  });

  it("JSON inválido ou formato inesperado: erro, sem sobrescrever", () => {
    for (const raw of ["{ // comentário\n}", "[]", '{"permissions":[]}', '{"permissions":{"additionalDirectories":"x"}}']) {
      withRoot((root, file, target) => {
        assert.equal(runDataPermission(root, { ...apply, realpath: () => target }).code, 2, raw);
        assert.equal(readFileSync(file, "utf8"), raw);
      }, raw);
    }
  });

  it("sem data/ ou com data/ dentro do repo: nada a liberar", () => {
    withRoot((root) => {
      assert.equal(runDataPermission(root, { ...apply, check: true, realpath: (p) => p }).code, 0);
      rmSync(join(root, "data"), { recursive: true });
      assert.equal(runDataPermission(root, { ...apply, check: true }).code, 0);
    });
  });

  it("--check avisa pasta liberada sem as regras deny de credenciais", () => {
    withRoot((root, _file, target) => {
      const realpath = () => target;
      assert.equal(runDataPermission(root, { ...apply, realpath }).code, 0);
      const project = join(root, ".claude", "settings.json");
      for (const raw of [JSON.stringify({ permissions: { deny: ["Read(**/.credentials.json)"] } }), "{"]) {
        writeFileSync(project, raw, "utf8");
        const r = runDataPermission(root, { ...apply, check: true, realpath });
        assert.equal(r.code, 1, raw);
        assert.match(r.message, /regras deny/);
      }
    });
  });

  it("o settings do projeto nega credenciais no disco todo, sem perder as regras relativas", () => {
    const settings = JSON.parse(readFileSync(resolve(import.meta.dirname, "..", ".claude", "settings.json"), "utf8"));
    for (const rule of [...CREDENTIAL_DENY_RULES, "Read(**/.credentials.json)", "Read(**/.fb-credentials.json)"]) {
      assert.ok(settings.permissions.deny.includes(rule), rule);
    }
  });

  it("Windows compara sem caixa nem tipo de barra", () => {
    const s = { permissions: { additionalDirectories: ["h:/my drive/diaria-studio-data/"] } };
    assert.equal(withDataDirectory(s, "H:\\My Drive\\diaria-studio-data", "win32"), null);
    assert.notEqual(withDataDirectory(s, "H:/My Drive/diaria-studio-data", "linux"), null);
  });
});
