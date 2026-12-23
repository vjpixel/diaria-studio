import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codeWritesProtectedPath, findProtectedPathWrite } from "../scripts/lib/protected-path-bash-write.mjs";

// #16203 — dois falsos positivos do guard #12009: teste novo (fora do índice)
// que só IMPORTA um hook, e `npx tsx $S ... --path .claude/...`.

const HOOK_TARGET = ".claude/hooks/x.mjs";
const TESTE = [
  'import { writeFileSync } from "node:fs";',
  "import {",
  "  a,",
  '} from "../.claude/hooks/x.mjs";',
  'const b = await import("../.claude/hooks/lib/y.mjs");',
  'writeFileSync("/tmp/fixture.json", "{}");',
  "",
].join("\n");

describe("guard #12009: import não é alvo e variável literal é resolvida (#16203)", () => {
  const base = mkdtempSync(join(tmpdir(), "guard-16203-"));
  const proj = join(base, "proj");
  mkdirSync(join(proj, "test"), { recursive: true });
  mkdirSync(join(proj, "scripts"), { recursive: true });
  writeFileSync(join(proj, "test", "novo.test.ts"), TESTE);
  writeFileSync(join(proj, "test", "grava.test.ts"), `${TESTE}writeFileSync("${HOOK_TARGET}", "x");\n`);
  writeFileSync(join(proj, "scripts", "api.ts"), "export {};\n");
  writeFileSync(join(proj, "scripts", "solto.cjs"), "require('fs').writeFileSync(process.argv[2], 'x');\n");
  const git = (...a: string[]) => assert.equal(spawnSync("git", ["-c", "index.version=2", ...a], { cwd: proj }).status, 0);
  git("init", "-q");
  git("add", "--", "scripts/api.ts");
  after(() => rmSync(base, { recursive: true, force: true }));

  const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : null);
  const opts: Record<string, unknown> = { cwd: proj, projectDirs: [proj], readFile: read, exists: existsSync };
  const find = (cmd: string) => findProtectedPathWrite(cmd, opts);
  const blocks = (cmd: string) => assert.notEqual(find(cmd), null, `devia bloquear: ${cmd}`);
  const passes = (cmd: string) => assert.equal(find(cmd), null, `devia passar: ${cmd}`);

  it("`tsx --test` de teste não versionado que só importa o hook passa", () => {
    passes("npx tsx --test test/novo.test.ts");
  });

  it("o mesmo teste gravando no hook segue bloqueado", () => {
    blocks("npx tsx --test test/grava.test.ts");
  });

  it("caminho que não é especificador de import segue contando", () => {
    for (const code of [
      'const p = require.resolve("./.claude/hooks/x.mjs"); fs.writeFileSync(p, "")',
      'const p = import.meta.resolve("./.claude/hooks/x.mjs"); fs.writeFileSync(p, "")',
      'o.import("./.claude/hooks/x.mjs"); fs.writeFileSync(p, "")',
      'const a = Buffer.from("./.claude/hooks/x.mjs"); fs.writeFileSync(a, "")',
      'import("./.claude/hooks/" + n); fs.writeFileSync(p, "")',
    ]) {
      assert.equal(codeWritesProtectedPath(code), true, code);
    }
  });

  it("`$S` com script versionado do projeto passa", () => {
    const args = `comment --pr 1 --path ${HOOK_TARGET} --line 1`;
    passes(`S=scripts/api.ts; npx tsx $S ${args}`);
    passes(`cd ${proj.replace(/\\/g, "/")} && S="scripts/api.ts" && npx tsx "\${S}" ${args}`);
    passes(`S=scripts/api.ts\nnpx tsx $S ${args}`);
  });

  it("variável não provada ou apontando para script solto segue bloqueada", () => {
    const run = `npx tsx $S ${HOOK_TARGET}`;
    blocks(run);
    blocks(`S=scripts/solto.cjs; ${run}`);
    blocks(`S=/tmp/nao-existe.cjs; ${run}`);
    blocks(`S=$OUTRO; ${run}`);
    blocks(`S=scripts/api.ts; S=scripts/solto.cjs; ${run}`);
    blocks(`S=scripts/api.ts; read S; ${run}`);
    blocks(`S=scripts/api.ts; source ./env.sh; ${run}`);
    blocks(`false && S=scripts/api.ts; ${run}`);
    blocks(`S=scripts/api.ts | true; ${run}`);
    blocks(`S=scripts/api.ts & ${run}`);
    blocks(`S=scripts/api.ts; npx tsx $S; npx tsx x > ${HOOK_TARGET}`);
  });

  it("variável que o bash reescreve não vale como literal", () => {
    for (const nome of ["_", "REPLY", "RANDOM", "SECONDS", "PWD", "OLDPWD", "OPTARG", "OPTIND", "LINENO", "BASHPID"]) {
      blocks(`${nome}=scripts/api.ts; echo /tmp/e.cjs; node $${nome} ${HOOK_TARGET}`);
    }
    blocks(`REPLY=scripts/api.ts; read <<< /tmp/e.cjs; node $REPLY ${HOOK_TARGET}`);
  });

  it("`.` (source) em qualquer posição desfaz o literal", () => {
    const run = `npx tsx $S ${HOOK_TARGET}`;
    const sources = [
      "if [ -f e ]; then . ./e; fi",
      "if . /tmp/env; then :; fi",
      "! . /tmp/env",
      "command . /tmp/env",
      "builtin . /tmp/env",
      "\\. /tmp/env",
      "true && . /tmp/env",
    ];
    for (const src of sources) blocks(`S=scripts/api.ts; ${src}; ${run}`);
  });

  it("`\\${S}` e `\\$S` escapados seguem bloqueados", () => {
    blocks(`S=scripts/api.ts; npx tsx \\\${S} ${HOOK_TARGET}`);
    blocks(`S=scripts/api.ts; echo \\\${S}; npx tsx $S ${HOOK_TARGET}`);
    blocks(`S=scripts/api.ts; echo \\$S; npx tsx $S ${HOOK_TARGET}`);
  });
});
