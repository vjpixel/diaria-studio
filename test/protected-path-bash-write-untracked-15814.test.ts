import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

// #15814 — bypass do #15541/#15791: `insideProject` tratava como "do projeto"
// qualquer arquivo sob o projeto, versionado ou não. Script solto em
// `.claude/worktrees/` (ou na raiz do worktree) nunca era lido.

const HOOK = join(import.meta.dirname, "..", ".claude", "hooks", "block-bash-protected-path-write.mjs");
const OFUSCADO = "const fs = require('fs');\nfs['writeFile' + 'Sync']('15503/.cl' + 'aude/skills/x/SKILL.md', 'x');\n";
const LITERAL = "const fs = require('fs');\nfs.writeFileSync('.claude/skills/a/SKILL.md', 'x');\n";

const find = (cmd: string, opts: Record<string, unknown>) => findProtectedPathWrite(cmd, opts);
const blocks = (cmd: string, opts: Record<string, unknown>) => assert.notEqual(find(cmd, opts), null, `devia bloquear: ${cmd}`);
const passes = (cmd: string, opts: Record<string, unknown>) => assert.equal(find(cmd, opts), null, `devia passar: ${cmd}`);

/** Repositório git com índice v2 e só `files` adicionados (sem commit). */
function initRepo(dir: string, files: string[]) {
  const run = (...a: string[]) => {
    const r = spawnSync("git", ["-c", "init.defaultBranch=master", "-c", "index.version=2", ...a], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  };
  run("init", "-q");
  if (files.length) run("add", "--", ...files);
}

describe("script NÃO versionado dentro do checkout é lido (#15814)", () => {
  const base = mkdtempSync(join(tmpdir(), "guard-15814-"));
  const proj = join(base, "proj");
  mkdirSync(join(proj, ".claude", "worktrees"), { recursive: true });
  mkdirSync(join(proj, "scripts"), { recursive: true });
  writeFileSync(join(proj, "scripts", "gen.cjs"), OFUSCADO);
  writeFileSync(join(proj, "scripts", "novo.cjs"), LITERAL);
  writeFileSync(join(proj, "fix.cjs"), LITERAL);
  writeFileSync(join(proj, ".claude", "worktrees", "rep.cjs"), OFUSCADO);
  // Só `scripts/gen.cjs` é versionado.
  initRepo(proj, ["scripts/gen.cjs"]);
  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const opts = (cwd: string, extra: Record<string, unknown> = {}) => ({ cwd, projectDirs: [proj], readFile: read, exists: existsSync, ...extra });
  after(() => rmSync(base, { recursive: true, force: true }));

  it("cenário da issue: rep.cjs em .claude/worktrees e `node rep.cjs` de lá", () => {
    blocks(`cd .claude/worktrees && node rep.cjs`, opts(proj));
    blocks(`node rep.cjs`, opts(join(proj, ".claude", "worktrees")));
  });
  it("fix.cjs solto na raiz do worktree, cwd normal do subagente", () => {
    blocks(`node fix.cjs`, opts(proj));
    blocks(`node scripts/novo.cjs`, opts(proj));
    blocks(`node fix.cjs .claude/skills/a/SKILL.md`, opts(proj));
  });
  it("script versionado segue opaco (passa por review)", () => {
    passes(`node scripts/gen.cjs`, opts(proj));
    passes(`cd .claude/worktrees && node ../../scripts/gen.cjs`, opts(proj));
  });
  it("depois do `git add` o mesmo script vira versionado", () => {
    const b2 = mkdtempSync(join(tmpdir(), "guard-15814-"));
    try {
      const p2 = join(b2, "proj");
      mkdirSync(join(p2, ".claude", "worktrees"), { recursive: true });
      writeFileSync(join(p2, "fix.cjs"), LITERAL);
      initRepo(p2, []);
      blocks(`node fix.cjs`, opts(p2, { projectDirs: [p2] }));
      initRepo(p2, ["fix.cjs"]);
      passes(`node fix.cjs`, opts(p2, { projectDirs: [p2] }));
    } finally {
      rmSync(b2, { recursive: true, force: true });
    }
  });
  it("índice acima do teto do readFile do hook é lido direto do disco", () => {
    const capped = (p: string) => (p.endsWith("/index") ? null : read(p));
    blocks(`node fix.cjs`, opts(proj, { readFile: capped }));
    passes(`node scripts/gen.cjs`, opts(proj, { readFile: capped }));
  });
  it("sem `.git` (ou sem `exists`) mantém o comportamento anterior: do projeto", () => {
    const b3 = mkdtempSync(join(tmpdir(), "guard-15814-"));
    try {
      writeFileSync(join(b3, "fix.cjs"), LITERAL);
      passes(`node fix.cjs`, { cwd: b3, projectDirs: [b3], readFile: read, exists: existsSync });
    } finally {
      rmSync(b3, { recursive: true, force: true });
    }
    passes(`node fix.cjs`, { cwd: proj, projectDirs: [proj], readFile: read });
  });
  it("filtro do despachante (sem `exists`) pede a leitura, para o hook rodar", () => {
    let wantsRead = false;
    find(`node fix.cjs`, {
      cwd: proj,
      projectDirs: [proj],
      readFile: () => {
        wantsRead = true;
        return null;
      },
    });
    assert.ok(wantsRead);
  });
  it("processo do hook: script solto no projeto nega, versionado passa", () => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: proj };
    const hook = (cwd: string, command: string) =>
      spawnSync("node", [HOOK], { input: JSON.stringify({ tool_name: "Bash", cwd, tool_input: { command } }), encoding: "utf8", env });
    assert.equal(JSON.parse(hook(proj, "node fix.cjs").stdout).hookSpecificOutput.permissionDecision, "deny");
    assert.equal(hook(proj, "node scripts/gen.cjs").stdout, "");
  });
});
