/**
 * #18076: importar os handlers dos runners não carrega o `.env`; rodar o CLI
 * pela linha de comando continua carregando.
 *
 * O processo filho troca toda leitura de um arquivo `.env` por um `.env` falso
 * em pasta temporária (o do checkout nunca é lido) e anota a tentativa.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "DIARIA_DOTENV_SENTINEL_18076";

function setup(t: TestContext): { preload: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(join(tmpdir(), "dotenv-18076-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, ".env"); // basename `.env`: a sonda abaixo também o conta
  writeFileSync(fake, `${KEY}=carregado\n`, "utf8");
  const preload = join(dir, "preload.mjs");
  writeFileSync(
    preload,
    `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";
// A trava de suíte do env-loader (#16506) impediria o controle; o .env real segue fora (redirecionado abaixo).
delete process.env.DIARIA_TEST_SUITE;
delete process.env.NODE_TEST_CONTEXT;
let attempts = 0;
for (const name of ["existsSync", "readFileSync"]) {
  const real = fs[name];
  fs[name] = (path, ...rest) => {
    if (typeof path === "string" && basename(path) === ".env") { attempts++; return real(${JSON.stringify(fake)}, ...rest); }
    return real(path, ...rest);
  };
}
syncBuiltinESMExports();
process.on("exit", () => fs.writeSync(2, "\\nSONDA " + (process.env.${KEY} ?? "ausente") + " " + (attempts > 0 ? "leu" : "nao-leu") + "\\n"));
`,
    "utf8",
  );
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env[KEY];
  env.DOTENV_CONFIG_PATH = fake; // o `dotenv/config` (a regressão original) lê daqui
  env.DOTENV_CONFIG_QUIET = "true";
  return { preload: pathToFileURL(preload).href, env };
}

function probe(ctx: { preload: string; env: NodeJS.ProcessEnv }, args: string[]): string {
  const r = spawnSync(process.execPath, ["--import", "tsx", "--import", ctx.preload, ...args], { cwd: REPO, encoding: "utf8", env: ctx.env });
  const line = /^SONDA (.+)$/m.exec(r.stderr);
  assert.ok(line, r.stderr);
  return line[1];
}

const importing = (specifier: string) => ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)});`];

test("importar os handlers dos runners não lê o .env", (t) => {
  const ctx = setup(t);
  assert.equal(probe(ctx, importing("dotenv/config")), "carregado leu", "controle: a sonda enxerga o carregamento");
  assert.equal(probe(ctx, importing("./scripts/stage-run-inprocess-handlers.ts")), "ausente nao-leu");
});

for (const script of ["eia-compose", "lint-social-numbers", "sync-coverage-line", "sync-eia-block"]) {
  test(`${script}.ts na linha de comando segue carregando o .env; importado, não`, (t) => {
    const ctx = setup(t);
    // Sem argumentos: para no uso, sem rede nem escrita.
    assert.equal(probe(ctx, [`scripts/${script}.ts`]), "carregado leu");
    assert.equal(probe(ctx, importing(`./scripts/${script}.ts`)), "ausente nao-leu");
  });
}
