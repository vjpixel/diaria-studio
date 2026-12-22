/** #16255: --edition-dir sem --edition audita a edição da pasta, ou sai com erro de uso. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { main } from "../scripts/audit-newsletter-intake.ts";

function run(folder: string, extra: (dir: string) => string[], check: (dir: string, call: () => void) => void) {
  const tmp = mkdtempSync(resolve(tmpdir(), "intake-16255-"));
  const dir = resolve(tmp, folder);
  mkdirSync(resolve(dir, "_internal"), { recursive: true });
  const registry = resolve(tmp, "senders.json");
  writeFileSync(registry, JSON.stringify({ version: 1, senders: {} }));
  const log = console.log;
  console.log = () => {};
  try {
    check(dir, () => main(["--data-dir", tmp, "--registry", registry, ...extra(dir)]));
  } finally {
    console.log = log;
    rmSync(tmp, { recursive: true, force: true });
  }
}

describe("audit-newsletter-intake --edition-dir (#16255)", () => {
  it("deduz a edição pelo nome da pasta e grava o relatório", () => {
    run("261223", (d) => ["--edition-dir", d], (dir, call) => {
      call();
      assert.equal(existsSync(resolve(dir, "_internal/newsletter-link-scores.json")), true);
    });
  });

  it("pasta que não é AAMMDD: erro de uso, nada auditado", () => {
    run("rascunho", (d) => ["--edition-dir", d], (dir, call) => {
      assert.throws(call, /--edition-dir sem --edition/);
      assert.equal(existsSync(resolve(dir, "_internal/newsletter-link-scores.json")), false);
    });
  });

  it("--edition-dir sem valor: erro de uso", () => {
    run("261223", () => ["--edition-dir"], (_dir, call) => assert.throws(call, /sem valor/));
  });
});
