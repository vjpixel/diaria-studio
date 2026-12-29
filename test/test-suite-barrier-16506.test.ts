/**
 * test-suite-barrier-16506.test.ts (#16506)
 *
 * Regressão da barreira da suíte: rodar os testes numa máquina com `.env` e
 * `data/` não alcança credencial, rede externa, `wrangler` nem `data/` real.
 *
 * Os filhos rodam sobre um checkout FALSO (o preload é copiado para um tmpdir,
 * que vira a raiz protegida), então nada aqui depende da máquina.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isCredentialEnvName, suiteChildEnv } from "../scripts/run-tests.ts";
import { isLocalHost, isRealDataPath, PRELOAD_IMPORT_FLAG, TEST_SUITE_ENV, TEST_SUITE_PRELOAD_ENV } from "../scripts/lib/test-suite-preload.mjs";
import { wranglerKvPut } from "../scripts/lib/poll-kv.ts";
import { openClariceDb, openClariceDbReadOnly } from "../scripts/lib/clarice-db.ts";
import { openDiariaSubscribersDb } from "../scripts/lib/diaria-subscribers-db.ts";
import { runAgyUsageStatus, runCodexLoginStatus, runCodexRefreshProbe } from "../scripts/lib/preflight-external-locks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let fake: string;
before(() => {
  fake = mkdtempSync(join(tmpdir(), "suite-barrier-16506-"));
  mkdirSync(join(fake, "scripts", "lib"), { recursive: true });
  mkdirSync(join(fake, "data"), { recursive: true });
  copyFileSync(join(ROOT, "scripts", "lib", "test-suite-preload.mjs"), join(fake, "scripts", "lib", "preload.mjs"));
  writeFileSync(join(fake, ".env"), "FAKE_SERVICE_API_KEY=valor-ficticio\n");
  writeFileSync(join(fake, "data", "registro.jsonl"), "linha-original\n");
});
after(() => rmSync(fake, { recursive: true, force: true }));

const fakePreload = () => pathToFileURL(join(fake, "scripts", "lib", "preload.mjs")).href;

/**
 * #17722: o SQLite grava por código nativo; sem a marca da suíte, abrir um
 * caminho de `data/` cria o banco de verdade. A conferência vem antes de abrir.
 */
function assertRealDbRefused(path: string, openers: ReadonlyArray<(p: string) => unknown>, env: NodeJS.ProcessEnv = process.env): void {
  if (env[TEST_SUITE_ENV] !== "1" || !isRealDataPath(path)) {
    throw new Error("este teste só roda sob a barreira da suíte: use `npm run test:file -- test/test-suite-barrier-16506.test.ts`");
  }
  for (const open of openers) assert.throws(() => open(path), /RECUSADO \(#16506\).*banco real/, open.name);
}

/** Roda `code` (ESM) num filho com a barreira do checkout falso. */
function child(code: string, extra: NodeJS.ProcessEnv = {}) {
  const script = join(fake, "probe.mjs");
  writeFileSync(script, code);
  const r = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      [TEST_SUITE_ENV]: "1",
      // O checkout falso faz o papel de quem abriu a suíte.
      [TEST_SUITE_PRELOAD_ENV]: fakePreload(),
      NODE_OPTIONS: `--import=${fakePreload()}`,
      ...extra,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

const PRELUDE = `
import fs from "node:fs";
import { writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const HERE = dirname(fileURLToPath(import.meta.url));
const msg = async (fn) => { try { await fn(); return "PASSOU"; } catch (e) { return e.message; } };
`;

describe("#16506 — credencial fora do ambiente dos filhos", () => {
  it("filho da suíte não enxerga credencial fictícia do pai", () => {
    const env = suiteChildEnv({
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      KIT_API_KEY: "valor-ficticio",
      CLOUDFLARE_WORKERS_TOKEN: "valor-ficticio",
      POLL_SECRET: "valor-ficticio",
      GOOGLE_ADS_SERVICE_ACCOUNT_JSON: "valor-ficticio",
      NODE_OPTIONS: "--no-warnings",
    });
    const r = spawnSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /valor-ficticio/);
    const seen = JSON.parse(r.stdout) as NodeJS.ProcessEnv;
    assert.equal(seen[TEST_SUITE_ENV], "1");
    assert.ok(seen.NODE_OPTIONS?.startsWith("--no-warnings "), "NODE_OPTIONS existente é preservado");
    assert.ok(seen.NODE_OPTIONS?.includes(PRELOAD_IMPORT_FLAG));
    assert.equal(readFileSync(seen.DOTENV_CONFIG_PATH!, "utf8").replace(/^#.*$/gm, "").trim(), "");
  });

  it("nome de credencial casa por segmento, não por substring", () => {
    for (const name of ["KIT_API_KEY", "GH_TOKEN", "POLL_ADMIN_SECRET", "R2_ACCESS_KEY_ID", "MAKE_LINKEDIN_WEBHOOK_URL"]) {
      assert.equal(isCredentialEnvName(name), true, name);
    }
    for (const name of ["PATH", "HOME", "GIT_AUTHOR_NAME", "SSH_AUTH_SOCK", "RUN_TESTS_MAX_PROCS", "KEYBOARD_LAYOUT"]) {
      assert.equal(isCredentialEnvName(name), false, name);
    }
  });

  it("o .env do checkout é invisível, também para quem lê o arquivo direto", () => {
    const out = child(`${PRELUDE}
      console.log(fs.existsSync(join(HERE, ".env")), await msg(() => fs.readFileSync(join(HERE, ".env"), "utf8")));`);
    assert.match(out, /^false ENOENT/);
    assert.doesNotMatch(out, /valor-ficticio/);
  });

  it("filho criado com env próprio herda a barreira (síncrono e assíncrono)", () => {
    const out = child(`${PRELUDE}
      import { spawnSync, execFile } from "node:child_process";
      import { promisify } from "node:util";
      const args = ["-p", "process.env.${TEST_SUITE_ENV}"];
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
      const a = spawnSync(process.execPath, args, { env, encoding: "utf8" }).stdout.trim();
      const b = (await promisify(execFile)(process.execPath, args, { env })).stdout.trim();
      console.log(a, b);`);
    assert.equal(out, "1 1");
  });
});

describe("#16506 — rede externa fechada", () => {
  it("fetch para host externo falha citando o teste", () => {
    const out = child(`${PRELUDE}console.log(await msg(() => fetch("https://example.com/x")));`, {
      DIARIA_TEST_SUITE_FILE: "test/exemplo-ficticio.test.ts",
    });
    assert.match(out, /conexão de rede para "example\.com" bloqueado/);
    assert.match(out, /teste: test\/exemplo-ficticio\.test\.ts/);
  });

  it("http e https para IP externo falham antes de abrir conexão", () => {
    const out = child(`${PRELUDE}
      import http from "node:http";
      import https from "node:https";
      const get = (mod, url) => new Promise((ok, no) => { mod.get(url, ok).on("error", no); });
      console.log(await msg(() => get(http, "http://192.0.2.1/")));
      console.log(await msg(() => get(https, "https://198.51.100.1/")));`);
    assert.match(out, /conexão de rede para "192\.0\.2\.1" bloqueado/);
    assert.match(out, /conexão de rede para "198\.51\.100\.1" bloqueado/);
  });

  it("servidor local continua funcionando", () => {
    const out = child(`${PRELUDE}
      import http from "node:http";
      const server = http.createServer((q, r) => r.end("ok"));
      await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
      const { port } = server.address();
      const a = await (await fetch("http://127.0.0.1:" + port)).text();
      const b = await (await fetch("http://localhost:" + port)).text().catch((e) => e.cause?.code ?? e.message);
      console.log(a, b);
      server.close();`);
    assert.match(out, /^ok (ok|ECONNREFUSED)$/);
  });

  it("isLocalHost", () => {
    for (const h of [undefined, "", "localhost", "127.0.0.1", "127.8.9.1", "::1", "[::1]", "::ffff:127.0.0.1"]) {
      assert.equal(isLocalHost(h), true, String(h));
    }
    for (const h of ["example.com", "192.0.2.1", "127.0.0.1.example.com", "localhost.example.com"]) {
      assert.equal(isLocalHost(h), false, h);
    }
  });
});

describe("#16506 — data/ real fechado", () => {
  it("escrita, exclusão e rename em data/ são recusados e nada muda", () => {
    const out = child(`${PRELUDE}
      const file = join(HERE, "data", "registro.jsonl");
      for (const fn of [
        () => writeFileSync(file, "x"),
        () => fs.appendFileSync(file, "x"),
        () => writeFile(file, "x"),
        () => fs.rmSync(file),
        () => fs.renameSync(file, join(HERE, "fora.jsonl")),
        () => fs.mkdirSync(join(HERE, "data", "novo"), { recursive: true }),
        () => fs.openSync(file, "a"),
        () => fs.createWriteStream(file),
      ]) console.log(await msg(fn));
      console.log(fs.readFileSync(file, "utf8").trim());`);
    const lines = out.split("\n");
    assert.equal(lines.pop(), "linha-original");
    assert.equal(lines.length, 8);
    for (const line of lines) assert.match(line, /em data\/ real .* bloqueado/);
  });

  it("sem a marca o preload não muda nada", () => {
    const out = child(
      `${PRELUDE}
      writeFileSync(join(HERE, "data", "sem-marca.txt"), "x");
      console.log(fs.existsSync(join(HERE, ".env")));`,
      { [TEST_SUITE_ENV]: "" },
    );
    assert.equal(out, "true");
    assert.ok(existsSync(join(fake, "data", "sem-marca.txt")));
  });
});

describe("#16506 — revisão da barreira", () => {
  it("GIT_CONFIG_KEY_n fica: git segue funcionando com config por ambiente", () => {
    const env = suiteChildEnv({
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "user.name",
      GIT_CONFIG_VALUE_0: "Fulano Ficticio",
    });
    const r = spawnSync("git", ["config", "--get", "user.name"], { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "Fulano Ficticio");
  });

  it("*_PASS e *_PAT saem, PATH fica", () => {
    for (const name of ["SMTP_PASS", "GITHUB_PAT"]) assert.equal(isCredentialEnvName(name), true, name);
    for (const name of ["PATH", "NODE_PATH", "PATHEXT"]) assert.equal(isCredentialEnvName(name), false, name);
  });

  it("filho com a marca e NODE_OPTIONS próprio ainda carrega o preload", () => {
    const out = child(`${PRELUDE}
      import { spawnSync, execFile } from "node:child_process";
      import { promisify } from "node:util";
      const env = { ...process.env, NODE_OPTIONS: "--no-warnings" };
      const args = ["-p", "process.env.NODE_OPTIONS"];
      const a = spawnSync(process.execPath, args, { env, encoding: "utf8" }).stdout;
      const b = (await promisify(execFile)(process.execPath, args, { env })).stdout;
      console.log(a.includes("preload.mjs"), b.includes("preload.mjs"));`);
    assert.equal(out, "true true");
  });

  it("mkdtemp, utimes, chmod e WriteStream em data/ são recusados", () => {
    const out = child(`${PRELUDE}
      const data = join(HERE, "data");
      const file = join(data, "registro.jsonl");
      for (const fn of [
        () => fs.mkdtempSync(join(data, "tmp-")),
        () => fs.promises.mkdtemp(join(data, "tmp-")),
        () => fs.utimesSync(file, 0, 0),
        () => fs.chmodSync(file, 0o600),
        () => new fs.WriteStream(file),
      ]) console.log(await msg(fn));
      console.log(fs.readdirSync(data).join(","));`);
    const lines = out.split("\n");
    assert.equal(lines.length, 6);
    for (const line of lines.slice(0, 5)) assert.match(line, /em data\/ real .* bloqueado/);
    assert.doesNotMatch(lines[5], /tmp-/);
  });

  it(".env não vaza por stat, stream, open, readFile com callback, cópia ou loadEnvFile", () => {
    const out = child(`${PRELUDE}
      const env = join(HERE, ".env");
      const cb = () => new Promise((ok, no) => fs.readFile(env, "utf8", (e, d) => (e ? no(e) : ok(d))));
      const stream = () => new Promise((ok, no) => fs.createReadStream(env).on("error", no).on("data", ok));
      for (const fn of [
        () => fs.statSync(env),
        () => fs.promises.stat(env),
        () => fs.openSync(env, "r"),
        () => fs.promises.open(env),
        cb,
        stream,
        () => fs.copyFileSync(env, join(HERE, "copia")),
        () => process.loadEnvFile(env),
      ]) console.log((await msg(fn)).split(":")[0]);
      console.log(fs.statSync(env, { throwIfNoEntry: false }) === undefined, process.env.FAKE_SERVICE_API_KEY ?? "ausente");`);
    const lines = out.split("\n");
    assert.equal(lines.pop(), "true ausente");
    assert.deepEqual(lines, Array(8).fill("ENOENT"));
  });

  it("banco SQLite em data/ real não abre", () => {
    const real = join(ROOT, "data", "clarice-subscribers", "ficticio-16506.db");
    assertRealDbRefused(real, [openClariceDb, openClariceDbReadOnly, openDiariaSubscribersDb]);
    assert.equal(existsSync(real), false);
  });

  it("sem a barreira, para antes de abrir o banco e cita `npm run test:file` (#17722)", () => {
    const opened: string[] = [];
    const spy = (p: string) => opened.push(p);
    const real = join(ROOT, "data", "clarice-subscribers", "ficticio-16506.db");
    for (const env of [{}, { [TEST_SUITE_ENV]: "" }]) {
      assert.throws(() => assertRealDbRefused(real, [spy], env), /npm run test:file/);
    }
    // Marca ligada, mas caminho que a barreira não protege: também não abre.
    assert.throws(() => assertRealDbRefused(join(fake, "x.db"), [spy], { [TEST_SUITE_ENV]: "1" }), /npm run test:file/);
    assert.deepEqual(opened, []);
  });

  it("marca sem o preload avisa que a cota da Brevo mudou de lugar", () => {
    const mod = pathToFileURL(join(ROOT, "scripts", "lib", "brevo-rate-state.ts")).href;
    const run = () =>
      spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `await import("${mod}")`], {
        encoding: "utf8",
        env: suiteChildEnv(),
      });
    // O pai já está sob a barreira e a reinjeta em filho com a marca "1": o
    // caso vazado parte de um processo que sai dela e religa só a marca.
    const leaked = spawnSync(
      process.execPath,
      [
        "-e",
        `process.env.${TEST_SUITE_ENV}="1";require("node:child_process").spawnSync(process.execPath,["--import",${JSON.stringify(import.meta.resolve("tsx"))},"--input-type=module","-e",${JSON.stringify(`await import("${mod}")`)}],{stdio:"inherit"})`,
      ],
      { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, [TEST_SUITE_ENV]: "" } },
    );
    assert.match(leaked.stderr, /cota da Brevo vem de .*diaria-suite-/);
    const inSuite = run();
    assert.equal(inSuite.status, 0, inSuite.stderr);
    assert.doesNotMatch(inSuite.stderr, /cota da Brevo/);
  });
});

describe("#16618 — ajustes da barreira", () => {
  it(".env não se escreve, nem parecendo ausente", () => {
    const out = child(`${PRELUDE}
      const env = join(HERE, ".env");
      for (const fn of [
        () => writeFileSync(env, "x"),
        () => writeFile(env, "x"),
        () => fs.appendFileSync(env, "x"),
        () => fs.openSync(env, "w"),
        () => fs.createWriteStream(env),
        () => new fs.WriteStream(env),
        () => fs.copyFileSync(join(HERE, "data", "registro.jsonl"), env),
        () => fs.renameSync(env, join(HERE, "env-movido")),
        () => fs.rmSync(env, { force: true }),
      ]) console.log(await msg(fn));`);
    // `rm` de um `.env` que existe é recusado como os demais.
    const lines = out.split("\n");
    assert.equal(lines.length, 9);
    for (const line of lines) assert.match(line, /em \.env real .* bloqueado/);
    assert.equal(readFileSync(join(fake, ".env"), "utf8"), "FAKE_SERVICE_API_KEY=valor-ficticio\n");
  });

  it("link e symlink para o .env (ou sobre ele) são recusados", () => {
    const out = child(`${PRELUDE}
      const env = join(HERE, ".env");
      const other = join(HERE, "atalho");
      for (const fn of [
        () => fs.linkSync(env, other),
        () => fs.symlinkSync(env, other),
        () => fs.symlinkSync(".env", other),
        () => fs.promises.symlink(env, other),
        () => fs.linkSync(join(HERE, "probe.mjs"), env),
        () => fs.symlinkSync(join(HERE, "probe.mjs"), env),
      ]) console.log(await msg(fn));
      console.log(fs.existsSync(other));`);
    const lines = out.split("\n");
    assert.equal(lines.pop(), "false");
    assert.equal(lines.length, 6);
    for (const line of lines) assert.match(line, /\.env real .* bloqueado/);
  });

  it("fs.WriteStream sem new continua funcionando e recusando data/", () => {
    const out = child(`${PRELUDE}
      const end = (s) => new Promise((ok, no) => s.on("error", no).on("close", ok).end("ok"));
      await end(fs.WriteStream(join(HERE, "fora-1.txt")));
      const inherited = Object.create(fs.WriteStream.prototype);
      fs.WriteStream.call(inherited, join(HERE, "fora-2.txt"));
      await end(inherited);
      console.log(fs.readFileSync(join(HERE, "fora-1.txt"), "utf8") + fs.readFileSync(join(HERE, "fora-2.txt"), "utf8"));
      console.log(await msg(() => fs.WriteStream(join(HERE, "data", "registro.jsonl"))));`);
    const lines = out.split("\n");
    assert.equal(lines[0], "okok");
    assert.match(lines[1], /WriteStream em data\/ real .* bloqueado/);
  });

  it("DIARIA_TEST_SUITE_PRELOAD herdada sem a marca é ignorada e descartada", () => {
    const stale = { [TEST_SUITE_PRELOAD_ENV]: fakePreload() };
    const env = suiteChildEnv({ PATH: process.env.PATH, ...stale });
    assert.notEqual(env[TEST_SUITE_PRELOAD_ENV], fakePreload());
    assert.ok(!env.NODE_OPTIONS?.includes(fakePreload()));
    const mod = pathToFileURL(join(ROOT, "scripts", "lib", "test-suite-preload.mjs")).href;
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `const m = await import(${JSON.stringify(mod)}); console.log(m.PRELOAD_IMPORT_FLAG);`],
      { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, [TEST_SUITE_ENV]: "", ...stale } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), `--import=${mod}`);
  });
});

describe("#16506 — cópia do preload", () => {
  it("script de um checkout copiado escreve no data/ dele; o do original segue recusado", () => {
    const copy = mkdtempSync(join(tmpdir(), "suite-barrier-copia-16506-"));
    try {
      mkdirSync(join(copy, "scripts", "lib"), { recursive: true });
      mkdirSync(join(copy, "data"));
      // O nome original, como num `cpSync` de `scripts/`.
      copyFileSync(join(ROOT, "scripts", "lib", "test-suite-preload.mjs"), join(copy, "scripts", "lib", "test-suite-preload.mjs"));
      writeFileSync(
        join(copy, "scripts", "probe.mjs"),
        `import { isRealDataPath } from "./lib/test-suite-preload.mjs";
        import fs from "node:fs";
        import { spawnSync } from "node:child_process";
        const [copyData, originalData, depth] = [process.argv[2], process.argv[3], process.argv[4]];
        const msg = (fn) => { try { fn(); return "PASSOU"; } catch (e) { return e.code; } };
        console.log(msg(() => fs.writeFileSync(copyData, "x")), msg(() => fs.writeFileSync(originalData, "x")),
          isRealDataPath(copyData), isRealDataPath(originalData));
        if (!depth) spawnSync(process.execPath, [process.argv[1], copyData, originalData, "1"],
          { stdio: "inherit", env: { ...process.env, NODE_OPTIONS: "--no-warnings" } });`,
      );
      const out = child(`${PRELUDE}
        import { spawnSync } from "node:child_process";
        process.stdout.write(spawnSync(process.execPath, [${JSON.stringify(join(copy, "scripts", "probe.mjs"))},
          ${JSON.stringify(join(copy, "data", "novo.txt"))}, join(HERE, "data", "registro.jsonl")], { encoding: "utf8" }).stdout);`);
      assert.equal(out, "PASSOU ETESTSUITE false true\nPASSOU ETESTSUITE false true");
      assert.equal(readFileSync(join(fake, "data", "registro.jsonl"), "utf8"), "linha-original\n");
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

describe("#16506 — CLIs com login guardado", () => {
  it("wranglerKvPut recusa antes de criar o processo", () => {
    assert.throws(() => wranglerKvPut("test:fake", "x"), /RECUSADO \(#16506\).*wrangler kv key put/);
  });

  it("codex e agy reais não rodam, e a recusa nunca vira sucesso", () => {
    for (const r of [runCodexLoginStatus(), runCodexRefreshProbe(), runAgyUsageStatus()]) {
      assert.equal(r.status, null);
      assert.match(r.error?.message ?? "", /RECUSADO \(#16506\)/);
    }
  });
});
