/** #16732: `--<key>-file` vira `--<key> <conteúdo>` sem o texto passar pelo shell. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandFileArgs, parseArgs } from "../scripts/lib/cli-args.ts";

function withFile(content: string, fn: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "file-args-"));
  try {
    const path = join(dir, "arg.txt");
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
    assert.throws(() => expandFileArgs(["--title-file"], ["title"]));
    assert.throws(() => expandFileArgs(["--title-file", "--x"], ["title"]));
    assert.throws(() => expandFileArgs(["--title-file", join(tmpdir(), "nao-existe-16732")], ["title"]));
    withFile("\n", (path) => assert.throws(() => expandFileArgs(["--title-file", path], ["title"])));
    withFile("x", (path) => assert.throws(() => expandFileArgs(["--title", "y", "--title-file", path], ["title"])));
  });
});
