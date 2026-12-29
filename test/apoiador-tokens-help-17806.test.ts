// #17806: `--help` e argumento desconhecido não podem cair na simulação, que lê o Kit de verdade.
// `fetch` é dublê: nenhum serviço externo é chamado, mesmo sem a correção.
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../scripts/apoiador-tokens.ts";

describe("#17806 — linha de comando do apoiador-tokens", () => {
  const argv = process.argv;
  const exitCode = process.exitCode;
  const key = process.env.KIT_API_KEY;
  let fetched: number;
  let out: string[];
  let err: string[];
  let dir: string;

  beforeEach(() => {
    fetched = 0;
    out = [];
    err = [];
    dir = mkdtempSync(join(tmpdir(), "apoiador-help-"));
    process.env.KIT_API_KEY = "kit_fake";
    mock.method(globalThis, "fetch", async () => {
      fetched++;
      return new Response(JSON.stringify({ subscribers: [], pagination: { has_next_page: false } }), { status: 200 });
    });
    mock.method(console, "log", (s: string) => void out.push(s));
    mock.method(console, "error", (s: string) => void err.push(s));
  });

  afterEach(() => {
    mock.restoreAll();
    process.argv = argv;
    process.exitCode = exitCode;
    if (key === undefined) delete process.env.KIT_API_KEY;
    else process.env.KIT_API_KEY = key;
  });

  const run = async (...args: string[]) => {
    process.argv = ["node", "apoiador-tokens.ts", ...args];
    process.exitCode = undefined;
    await main(dir);
    const code = process.exitCode;
    process.exitCode = exitCode;
    return code;
  };

  for (const args of [["--help"], ["-h"], ["--push", "--help"]]) {
    it(`${args.join(" ")}: imprime o uso, sai 0 e não chama nada`, async () => {
      assert.equal(await run(...args), 0);
      assert.match(out.join("\n"), /^uso: npx tsx scripts\/apoiador-tokens\.ts/);
      assert.equal(fetched, 0);
    });
  }

  for (const args of [["--pus"], ["--push=1"], ["-push"], ["push"], ["--dry-run", "x"], ["--bogus", "--help"]]) {
    it(`${args.join(" ")}: recusa com 2 e não chama nada`, async () => {
      assert.equal(await run(...args), 2);
      assert.match(err.join("\n"), /\[scripts\/apoiador-tokens\.ts\] /);
      assert.equal(fetched, 0);
    });
  }

  for (const args of [[], ["--dry-run"]]) {
    it(`${args.join(" ") || "sem argumento"}: segue para a simulação`, async () => {
      assert.equal(await run(...args), undefined);
      assert.ok(fetched > 0);
    });
  }
});
