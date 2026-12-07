/**
 * is-main-module-junction-15026.test.ts
 *
 * Regressão do #15026: rodado por um caminho que passa por junction (Windows)
 * ou symlink, `scripts/lib/d1-locks-alarm.ts` saía com exit 0 sem executar.
 * O Node resolve symlinks do script de entrada ao montar `import.meta.url`
 * (sem `--preserve-symlinks-main`), mas `process.argv[1]` fica com o caminho
 * digitado — a comparação estrita de `isMainModule` dava falso.
 *
 * Os testes montam um diretório-link de verdade (junction no Windows, symlink
 * no resto) e rodam processos reais por ele, sem simular o par de caminhos.
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isMainModule } from "../scripts/lib/cli-args.ts";
import { isMainModule as stripeIsMainModule } from "../scripts/stripe-coupon-usage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

let tmp: string;
let realDir: string;
let linkDir: string;
let scriptsLink: string;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "is-main-15026-"));
  realDir = join(tmp, "real");
  mkdirSync(realDir);
  linkDir = join(tmp, "link");
  symlinkSync(realDir, linkDir, LINK_TYPE);
  scriptsLink = join(tmp, "scripts-link");
  symlinkSync(join(ROOT, "scripts"), scriptsLink, LINK_TYPE);
});

after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("isMainModule (cli-args) com caminho via junction/symlink (#15026)", () => {
  let originalArgv1: string | undefined;
  beforeEach(() => {
    originalArgv1 = process.argv[1];
  });
  afterEach(() => {
    process.argv[1] = originalArgv1 as string;
  });

  it("casa quando argv[1] passa pelo link e import.meta.url é o caminho real", () => {
    const realFile = join(realDir, "foo.ts");
    writeFileSync(realFile, "");
    process.argv[1] = join(linkDir, "foo.ts");
    assert.equal(isMainModule(pathToFileURL(realpathSync(realFile)).href), true);
  });

  it("segue falso quando o link aponta para outro arquivo", () => {
    writeFileSync(join(realDir, "a.ts"), "");
    writeFileSync(join(realDir, "b.ts"), "");
    process.argv[1] = join(linkDir, "a.ts");
    assert.equal(isMainModule(pathToFileURL(realpathSync(join(realDir, "b.ts"))).href), false);
  });

  it("segue falso (sem lançar) quando argv[1] não existe no disco", () => {
    process.argv[1] = join(tmp, "nao-existe", "foo.ts");
    assert.equal(isMainModule(pathToFileURL(join(tmp, "outro", "foo.ts")).href), false);
  });

  it("processo real: script rodado pelo link executa o corpo do guard", () => {
    const cliArgsUrl = pathToFileURL(join(ROOT, "scripts", "lib", "cli-args.ts")).href;
    writeFileSync(
      join(realDir, "probe.ts"),
      `import { isMainModule } from ${JSON.stringify(cliArgsUrl)};\n` +
        `if (isMainModule(import.meta.url)) console.log("MAIN-RAN");\n`,
    );
    const res = spawnSync(process.execPath, ["--import", "tsx", join(linkDir, "probe.ts")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `stderr: ${res.stderr}`);
    assert.match(res.stdout, /MAIN-RAN/, "o guard deu falso pelo caminho com link — o bug do #15026");
  });
});

describe("guards inline fora do cli-args (#15026)", () => {
  it("gemini-image.js rodado pelo link chega no main() (exit 2 + Usage)", () => {
    const res = spawnSync(process.execPath, [join(scriptsLink, "gemini-image.js")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 2, `esperava exit 2 (uso incorreto); stderr: ${res.stderr}`);
    assert.match(res.stderr ?? "", /Usage: node scripts\/gemini-image\.js/);
  });

  it("codex-image.js rodado pelo link chega no main() (exit 2 + Usage)", () => {
    const res = spawnSync(process.execPath, [join(scriptsLink, "codex-image.js")], {
      cwd: ROOT,
      encoding: "utf8",
    });
    assert.equal(res.status, 2, `esperava exit 2 (uso incorreto); stderr: ${res.stderr}`);
    assert.match(res.stderr ?? "", /Usage: node scripts\/codex-image\.js/);
  });

  it("stripe-coupon-usage isMainModule casa argv1 via link", () => {
    const realFile = join(realDir, "stripe.ts");
    writeFileSync(realFile, "");
    assert.equal(
      stripeIsMainModule(join(linkDir, "stripe.ts"), pathToFileURL(realpathSync(realFile)).href),
      true,
    );
  });
});
