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
import { isLocalHost, PRELOAD_IMPORT_FLAG, TEST_SUITE_ENV } from "../scripts/lib/test-suite-preload.mjs";
import { wranglerKvPut } from "../scripts/lib/poll-kv.ts";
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
      NODE_OPTIONS: `--import=${pathToFileURL(join(fake, "scripts", "lib", "preload.mjs")).href}`,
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
