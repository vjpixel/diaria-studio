/**
 * #16701 — comprovante da conferência à mão do preflight de PR
 * (`--receipt`): vale só para o mesmo checkout, commit, base e corpo, e o CLI
 * só grava quando não há nada a negar.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runPreflight as runCli } from "../scripts/check-pr-create-preflight.ts";
import { RECEIPT_TTL_MS, readReceipt, writeReceipt } from "../scripts/lib/pr-preflight-receipt.mjs";

const dir = mkdtempSync(join(tmpdir(), "receipt-16701-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const input = { root: dir, head: "abc", base: "origin/master", body: "corpo\nCloses #1" };

describe("#16701: comprovante do preflight", () => {
  it("vale só para a mesma chave e dentro do prazo", () => {
    writeReceipt(input, { dir, now: 1_000, warn: ["w"] });
    assert.deepEqual(readReceipt(input, { dir, now: 2_000 }), { at: 1_000, warn: ["w"] });
    assert.ok(readReceipt({ ...input, body: "corpo\r\nCloses #1\n" }, { dir, now: 2_000 }), "CRLF e quebra final não mudam a chave");
    for (const other of [{ head: "def" }, { base: "origin/x" }, { body: "outro" }, { root: tmpdir() }]) {
      assert.equal(readReceipt({ ...input, ...other }, { dir, now: 2_000 }), null);
    }
    assert.equal(readReceipt(input, { dir, now: 1_001 + RECEIPT_TTL_MS }), null);
  });

  it("CLI --receipt grava só sem recusa, e pede as claims sem o prazo do processo", async () => {
    const run = async (deny: string[], argv: string[]) => {
      const written: unknown[] = [];
      let manual: boolean | undefined;
      await runCli(["--base", "HEAD", "--body-stdin", ...argv], process.cwd(), {
        readStdin: () => "corpo",
        bodyUnknownFromEnv: () => undefined,
        claims: (_b, _r, m) => {
          manual = m;
          return { deny, warn: [] };
        },
        receipt: (i) => written.push(i),
      });
      return { written, manual };
    };
    const ok = await run([], ["--receipt"]);
    assert.equal(ok.manual, true);
    assert.equal(ok.written.length, 1);
    assert.equal((await run(["recusa"], ["--receipt"])).written.length, 0);
    assert.equal((await run([], [])).written.length, 0);
  });

  it("CLI --receipt sem comprovante gravado nunca sai 0, e diz por quê", async () => {
    const run = async (argv: string[], receipt?: () => void, stdin = () => "corpo") =>
      runCli(["--body-stdin", "--receipt", ...argv], process.cwd(), {
        readStdin: stdin,
        bodyUnknownFromEnv: () => undefined,
        claims: () => ({ deny: [], warn: [] }),
        receipt,
      });
    const falhas = [
      await run(["--base", "HEAD"]),
      await run(["--base", "HEAD"], () => {
        throw new Error("disco cheio");
      }),
      await run(["--base", "origin/nao-existe-16701"], () => {}),
      await run(["--base", "HEAD"], () => {}, () => {
        throw new Error("sem stdin");
      }),
    ];
    for (const r of falhas) {
      assert.equal(r.code, 3);
      assert.match(r.result.warn.join(), /comprovante não gravado: /);
    }
    assert.match(falhas[1].result.warn.join(), /disco cheio/);
    assert.match(falhas[2].result.warn.join(), /não medido/);
    assert.equal((await run(["--base", "HEAD"], () => {})).code, 0);
  });
});
