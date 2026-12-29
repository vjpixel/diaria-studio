/**
 * #17646: o filho da suíte não acha credencial plantada onde ele leria por
 * padrão. Tudo é falso e mora num HOME temporário.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { suiteChildEnv } from "../scripts/run-tests.ts";
import {
  TEST_SUITE_ENV,
  TEST_SUITE_PRELOAD_ENV,
} from "../scripts/lib/test-suite-preload.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const mod = (name: string) => JSON.stringify(pathToFileURL(join(ROOT, "scripts", "lib", name)).href);

let home: string;
before(() => {
  home = mkdtempSync(join(tmpdir(), "suite-sem-credencial-17646-"));
  mkdirSync(join(home, ".config", "diaria"), { recursive: true });
  mkdirSync(join(home, ".cache", "diaria"), { recursive: true });
  writeFileSync(join(home, ".config", "diaria", ".credentials.json"), '{"refresh_token":"falso"}');
  writeFileSync(join(home, ".config", "diaria", ".fb-credentials.json"), '{"page_id":"falso"}');
  writeFileSync(join(home, ".cache", "diaria", "google-access-token.json"), "{}");
});
after(() => rmSync(home, { recursive: true, force: true }));

/** Só existência: o que os módulos de verdade resolveriam no filho. */
const PROBE = `
const { existsSync } = await import("node:fs");
const auth = await import(${mod("google-auth.ts")});
const files = await import(${mod("secret-files.ts")});
console.log(JSON.stringify([
  auth.googleCredentialsPresent(),
  existsSync(files.resolveSecretFile(files.FB_CREDENTIALS_FILE)),
  existsSync(auth.tokenCachePath()),
]));
`;

const probeArgs = () => ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", PROBE];

function probe(env: NodeJS.ProcessEnv): boolean[] {
  const r = spawnSync(process.execPath, probeArgs(), { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as boolean[];
}

const base = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home });

describe("#17646: suíte sem credencial por padrão", () => {
  it("filho da suíte não acha credencial nem cache no HOME", () => {
    assert.deepEqual(probe(suiteChildEnv(base())), [false, false, false]);
  });

  it("neto com env montado do zero também não", () => {
    const env = base();
    const r = spawnSync(
      process.execPath,
      [
        "-e",
        `const r = require("node:child_process").spawnSync(process.execPath, ${JSON.stringify(probeArgs())},
          { env: ${JSON.stringify(env)}, encoding: "utf8" });
        process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status;`,
      ],
      { env: suiteChildEnv(env), encoding: "utf8", timeout: 60_000 },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [false, false, false]);
  });

  it("valor do shell de quem abre a suíte é descartado", () => {
    // Processo sem a marca, como o `npm test` chamado do shell.
    const shell = {
      ...base(),
      [TEST_SUITE_ENV]: "",
      DIARIA_SECRETS_DIR: join(home, ".config", "diaria"),
      XDG_CACHE_HOME: join(home, ".cache"),
    };
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const m = await import(${mod("test-suite-preload.mjs")});
        const env = m.withTestSuiteBarrier(process.env);
        console.log(JSON.stringify([env.DIARIA_SECRETS_DIR, env.XDG_CACHE_HOME]));`,
      ],
      { env: shell, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(r.status, 0, r.stderr);
    for (const dir of JSON.parse(r.stdout) as string[]) assert.ok(!dir.startsWith(home), dir);
  });

  it("teste continua podendo apontar para a própria credencial falsa", () => {
    const env = suiteChildEnv(base());
    env.DIARIA_SECRETS_DIR = join(home, ".config", "diaria");
    env.XDG_CACHE_HOME = join(home, ".cache");
    assert.deepEqual(probe(env), [true, true, true]);
  });

  it("as pastas padrão ficam na raiz temporária, sem credencial", () => {
    const env = suiteChildEnv(base());
    const root = env.DIARIA_TEST_SUITE_EMPTY_DIR!;
    for (const dir of [env.DIARIA_SECRETS_DIR!, env.XDG_CACHE_HOME!]) assert.ok(dir.startsWith(root), dir);
    assert.deepEqual(readdirSync(env.DIARIA_SECRETS_DIR!), []);
    // O cache é do XDG inteiro: fontconfig e afins podem escrever nele.
    assert.ok(!existsSync(join(env.XDG_CACHE_HOME!, "diaria", "google-access-token.json")));
  });

  it("pasta que não se apaga na saída não deixa a suíte vermelha", { skip: process.platform === "win32" }, () => {
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const fs = await import("node:fs");
        const m = await import(${mod("test-suite-preload.mjs")});
        const dir = m.withTestSuiteBarrier(process.env).DIARIA_SECRETS_DIR;
        fs.writeFileSync(dir + "/preso", "x");
        fs.chmodSync(dir, 0o500);
        console.log(dir);`,
      ],
      { env: { ...base(), TMPDIR: home, [TEST_SUITE_ENV]: "" }, encoding: "utf8", timeout: 30_000 },
    );
    const dir = r.stdout.trim();
    if (dir) chmodSync(dir, 0o700); // para o `after` conseguir apagar
    assert.equal(r.status, 0, r.stderr);
    // Root apaga mesmo sem permissão: aí não há aviso.
    if (process.getuid?.() !== 0) assert.match(r.stderr, /^\[suíte\] sobrou .+: E[A-Z]+$/m);
  });

  it("credencial no caminho antigo (data/) é invisível", () => {
    const fake = join(home, "checkout");
    mkdirSync(join(fake, "scripts", "lib"), { recursive: true });
    mkdirSync(join(fake, "data"));
    copyFileSync(join(ROOT, "scripts", "lib", "test-suite-preload.mjs"), join(fake, "scripts", "lib", "preload.mjs"));
    const names = [".credentials.json", ".fb-credentials.json", ".credentials.json.conflict1", "outro.json"];
    for (const name of names) writeFileSync(join(fake, "data", name), "{}");
    const preload = pathToFileURL(join(fake, "scripts", "lib", "preload.mjs")).href;
    writeFileSync(
      join(fake, "probe.mjs"),
      `import fs from "node:fs";
      import { join } from "node:path";
      const data = join(import.meta.dirname, "data");
      console.log(JSON.stringify(${JSON.stringify(names)}.map((n) => fs.existsSync(join(data, n)))));
      try { fs.linkSync(join(data, ".credentials.json"), join(data, "..", "atalho")); console.log("PASSOU"); }
      catch (e) { console.log(e.code); }`,
    );
    const r = spawnSync(process.execPath, [join(fake, "probe.mjs")], {
      encoding: "utf8",
      timeout: 30_000,
      env: { ...base(), [TEST_SUITE_ENV]: "1", [TEST_SUITE_PRELOAD_ENV]: preload, NODE_OPTIONS: `--import=${preload}` },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), ["[false,false,false,true]", "ETESTSUITE"]);
  });
});
