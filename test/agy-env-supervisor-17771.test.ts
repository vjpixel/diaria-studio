/**
 * #17771: o supervisor do backend `agy` não carrega o `.env` (ele repassa o
 * próprio ambiente ao `agy`), e os scripts que o comando abre continuam
 * carregando. Roda cópias dos arquivos reais numa árvore falsa.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { agyPreflight } from "../scripts/lib/agy-stage-exec.ts";
import { translateTitlesViaAgent } from "../scripts/lib/circle-stack-translate.ts";
import { NOT_FOUND, TIMED_OUT } from "../scripts/lib/tree-kill-exec.mjs";

const ROOT = resolve(import.meta.dirname, "..");
// Pela resolução do Node, não por `ROOT/node_modules`: worktree pode usar o de um diretório acima.
const require = createRequire(import.meta.url);
const TSX_CLI = require.resolve("tsx/cli");
const TSX_LOADER = import.meta.resolve("tsx");
const KEY = "BREVO_FAKE_API_KEY";
// A barreira da suíte repõe as marcas de teste no filho, e o preload não
// carrega com elas: um `--import` anterior a ele as remove.
const UNMARK = `data:text/javascript,${encodeURIComponent("delete process.env.DIARIA_TEST_SUITE;delete process.env.NODE_TEST_CONTEXT")}`;

describe("supervisor do agy e .env (#17771)", () => {
  let root: string;
  let preload: string;
  let failures: string;

  before(() => {
    root = mkdtempSync(join(tmpdir(), "agy-env-17771-"));
    mkdirSync(join(root, "scripts", "lib"), { recursive: true });
    for (const f of ["stage-child-dotenv.mjs", "tree-kill-exec.mjs", "tree-kill.js", "orphan-reaper.mjs"]) {
      cpSync(join(ROOT, "scripts", "lib", f), join(root, "scripts", "lib", f));
    }
    cpSync(dirname(require.resolve("dotenv/package.json")), join(root, "node_modules", "dotenv"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    writeFileSync(join(root, "scripts", "filho.mjs"), `console.log("script=" + (process.env.${KEY} ?? ""));\n`);
    writeFileSync(join(root, "scripts", "agent-cost-hook.mjs"), `console.log("hook=" + (process.env.${KEY} ?? ""));\n`);
    // Faz o papel do `agy`: um comando fora de `scripts/` que abre um script de lá.
    writeFileSync(join(root, "agy-falso.mjs"), [
      'import { execFileSync } from "node:child_process";',
      'import { readFileSync } from "node:fs";',
      `console.log("agy=" + (process.env.${KEY} ?? ""));`,
      'console.log("stdin=" + readFileSync(0, "utf8"));',
      'process.stdout.write(execFileSync(process.execPath, ["scripts/filho.mjs"], { encoding: "utf8" }));',
      "process.exitCode = Number(process.argv[2] ?? 0);",
    ].join("\n"));
    preload = pathToFileURL(join(root, "scripts", "lib", "stage-child-dotenv.mjs")).href;
    failures = join(root, "falhas.jsonl");
  });

  after(() => rmSync(root, { recursive: true, force: true }));

  // Cada caso parte do mesmo estado, em qualquer ordem.
  beforeEach(() => {
    writeFileSync(join(root, ".env"), `${KEY}=falsa123\n`);
    rmSync(failures, { force: true });
  });

  const run = (args: string[], input = "") =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
      const child = spawn(process.execPath, args, {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          NODE_OPTIONS: `--import=${UNMARK} --import=${preload}`,
          DIARIA_DOTENV_FAILURE_FILE: failures,
        },
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", fail);
      child.on("close", (code) => done({ code, stdout, stderr }));
      child.stdin.end(input);
    });
  const supervise = (timeoutMs: number, command: string[], input?: string) =>
    run([join("scripts", "lib", "tree-kill-exec.mjs"), String(timeoutMs), ...command], input);

  it("a chave não chega ao comando; o script que ele abre ainda recebe; stdin e saída repassados", async () => {
    const r = await supervise(60_000, [process.execPath, "agy-falso.mjs"], "entrada");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split("\n"), ["agy=", "stdin=entrada", "script=falsa123"]);
  });

  it("o hook de custo não recebe a chave", async () => {
    const r = await run([join("scripts", "agent-cost-hook.mjs")]);
    assert.equal(r.stdout.trim(), "hook=", r.stderr);
  });

  it("`npx tsx` e `node --import tsx` num script de scripts/ carregam o .env (#17774)", async () => {
    writeFileSync(join(root, "scripts", "filho.ts"), `console.log("ts=" + (process.env.${KEY} ?? ""));\n`);
    for (const args of [[TSX_CLI], ["--import", TSX_LOADER]]) {
      const r = await run([...args, join("scripts", "filho.ts")]);
      assert.equal(r.stdout.trim(), "ts=falsa123", `${args.join(" ")}: ${r.stderr}`);
      // `-e` depois do script é argumento dele, não código inline.
      const comArg = await run([...args, join("scripts", "filho.ts"), "-e", "x"]);
      assert.equal(comArg.stdout.trim(), "ts=falsa123", comArg.stderr);
    }
  });

  it("código no argv não carrega o .env, mesmo com um script de scripts/ como argumento (#17774)", async () => {
    const code = `console.log("eval=" + (process.env.${KEY} ?? ""))`;
    const alvo = join("scripts", "filho.mjs");
    const forms = [["-e", code], ["--eval", code], [`--eval=${code}`], ["-pe", code], ["-p", code], ["--print", code], ["--print=1", code]];
    for (const runtime of [[], [TSX_CLI], ["--import", TSX_LOADER]]) {
      for (const form of forms) {
        // O tsx não trata `-pe` nem `--print=<valor>` como o node.
        if (runtime[0] === TSX_CLI && (form[0] === "-pe" || form[0] === "--print=1")) continue;
        const r = await run([...runtime, ...form, alvo]);
        assert.equal(r.stdout.split("\n")[0], "eval=", `${[...runtime, form[0]].join(" ")}: ${r.stderr}`);
      }
    }
  });

  it("código de saída, prazo e comando ausente iguais", async () => {
    assert.equal((await supervise(60_000, [process.execPath, "agy-falso.mjs", "7"])).code, 7);
    const slow = await supervise(500, [process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    assert.equal(slow.code, 124);
    assert.ok(slow.stderr.trim().endsWith(TIMED_OUT), slow.stderr);
    const absent = await supervise(60_000, ["comando-que-nao-existe-17771"]);
    assert.equal(absent.code, 127);
    assert.ok(absent.stderr.trim().endsWith(NOT_FOUND), absent.stderr);
  });

  it("sem .env, a infraestrutura não registra falha; .env vazio avisa no stderr", async () => {
    rmSync(join(root, ".env"));
    const hook = await run([join("scripts", "agent-cost-hook.mjs")]);
    await supervise(60_000, [process.execPath, "-e", ""]);
    assert.equal(hook.stderr, "");
    assert.equal(existsSync(failures), false);
    writeFileSync(join(root, ".env"), "");
    const r = await run([join("scripts", "filho.mjs")]);
    assert.match(r.stderr, /\.env não carregado \(VAZIO\)/);
    assert.match(readFileSync(failures, "utf8"), /"code":"VAZIO","script":"filho\.mjs"/);
  });
});

describe("outros pontos que abrem o CLI do modelo (#17771)", () => {
  const env = { PATH: "p", [KEY]: "v", CLAUDE_CODE_OAUTH_TOKEN: "login" };

  it("o preflight `agy usage` não leva chaves", () => {
    let seen: NodeJS.ProcessEnv = {};
    agyPreflight(((_c: string, _a: string[], o: { env: NodeJS.ProcessEnv }) => {
      seen = o.env;
      return JSON.stringify({ status: "SUCCESS" });
    }) as never, env);
    assert.equal(KEY in seen, false);
    assert.equal(seen.PATH, "p");
  });

  it("o tradutor de título não leva chaves e mantém o login", () => {
    process.env[KEY] = "v";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "login";
    try {
      let seen: NodeJS.ProcessEnv | undefined;
      assert.throws(() =>
        translateTitlesViaAgent([{ url: "https://x.test", title: "A title", body: "" }], {
          rootDir: ROOT,
          call: (_p, o) => {
            seen = o.env;
            throw new Error("fim");
          },
        }),
      /fim/);
      assert.equal(KEY in seen!, false);
      assert.equal(seen!.CLAUDE_CODE_OAUTH_TOKEN, "login");
    } finally {
      delete process.env[KEY];
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });
});
