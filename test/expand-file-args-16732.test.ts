/** #16732: `--<key>-file` vira `--<key> <conteúdo>` sem o texto passar pelo shell. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  expandFileArgs,
  FileArgError,
  parseArgs,
  parseArgsSimple,
  parseArgsWithTrueDefault,
  readFileArgs,
} from "../scripts/lib/cli-args.ts";
import { parseArgs as parseRouteArgs } from "../scripts/route-issue.ts";
import { decisionMarkerFromArgs } from "../scripts/lib/issue-decisions.ts";
import { parseSwapDestaquesArgs } from "../scripts/swap-destaques.ts";

function withFile(content: string, fn: (path: string) => void, name = "arg.txt"): void {
  const dir = mkdtempSync(join(tmpdir(), "file-args-"));
  try {
    const path = join(dir, name);
    writeFileSync(path, content, "utf8");
    fn(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("expandFileArgs", () => {
  const texto = "R$986 & `crase` \"aspas\" 'simples' $(x)";

  it("entrega o conteúdo literal, sem BOM nem quebra final", () => {
    withFile(`\uFEFF${texto}\r\n`, (path) => {
      assert.deepEqual(expandFileArgs(["--a", "1", "--title-file", path], ["title"]), ["--a", "1", "--title", texto]);
      assert.deepEqual(expandFileArgs([`--title-file=${path}`], ["title"]), ["--title", texto]);
    });
  });

  it("conteúdo começando em -- chega como valor", () => {
    withFile("--force", (path) => {
      const argv = expandFileArgs(["--reason-file", path], ["reason"]);
      assert.equal(parseArgs(argv).values.reason, "--force");
      assert.equal(parseArgs(argv).flags.has("force"), false);
    });
  });

  it("mantém a opção antiga e ignora chave não listada", () => {
    const argv = ["--title", "x", "--other-file", "y"];
    assert.deepEqual(expandFileArgs(argv, ["title"]), argv);
  });

  it("lança em caminho ausente, arquivo vazio e opção repetida", () => {
    const lanca = (argv: string[]) => assert.throws(() => readFileArgs(argv, ["title"]), FileArgError);
    lanca(["--title-file"]);
    lanca(["--title-file", "--x"]);
    lanca(["--title-file", join(tmpdir(), "nao-existe-16732")]);
    withFile("\n", (path) => lanca(["--title-file", path]));
    withFile("x", (path) => lanca(["--title", "y", "--title-file", path]));
  });

  it("recusa arquivo arg-* com mais de 30 minutos, sem apagar", () => {
    const velho = new Date(Date.now() - 31 * 60 * 1000);
    withFile("x", (path) => {
      utimesSync(path, velho, velho);
      assert.throws(() => readFileArgs(["--title-file", path], ["title"]), /grave de novo/);
      assert.ok(existsSync(path));
    }, "arg-title.txt");
    withFile("x", (path) => {
      utimesSync(path, velho, velho);
      assert.deepEqual(readFileArgs(["--title-file", path], ["title"]), ["--title", "x"]);
    }, "title.txt");
  });
});

const ROOT = resolve(import.meta.dirname, "..");
const run = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], { cwd: ROOT, encoding: "utf8" });

describe("arquivo de argumento ruim na CLI", () => {
  const ausente = join(tmpdir(), "arg-nao-existe-16732.txt");

  it("o halt banner sai mesmo assim, com exit 0", () => {
    const r = run("render-halt-banner.ts", ["--stage", "5", "--reason-file", ausente, "--action", "a", "--no-push"]);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(r.stdout.includes("motivo vencido ou ilegível"), r.stdout);
  });

  it("nos demais scripts é erro de uso (exit 2)", () => {
    for (const [script, flag] of [["lint-test-email.ts", "--prev-title-file"], ["add-lancamentos-allowlist-entry.ts", "--entry-file"]]) {
      const r = run(script, [flag, ausente]);
      assert.equal(r.status, 2, `${script}: ${r.stderr}`);
      assert.ok(r.stderr.includes("não consegui ler"), r.stderr);
    }
  });
});

describe("valor começando em -- na forma --key=valor", () => {
  it("parsers compartilhados e próprios entregam o valor", () => {
    assert.equal(parseArgsSimple(["--title=--x"]).title, "--x");
    assert.equal(parseArgsWithTrueDefault(["--title=--x"]).title, "--x");
    const route = parseRouteArgs(["--issue", "1", "--track", "overnight", "--reason=--x"]);
    assert.ok(!("error" in route), JSON.stringify(route));
    assert.equal(route.reason, "--x");
    const marker = decisionMarkerFromArgs(["--pergunta=--p", "--resposta=--r"]);
    assert.ok("marker" in marker, JSON.stringify(marker));
    assert.equal(parseSwapDestaquesArgs(["--edition", "261224", "--d1-url=--u", "--d1-title", "t"]).slots[0].url, "--u");
  });
});
