/**
 * #16789: `--help` e flag desconhecida nas ingestões do store de assinantes
 * saem antes de rede ou escrita. O `--db` temporário garante que nem uma
 * regressão toca o store real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as brevo } from "../scripts/diaria-subscribers-ingest-brevo.ts";
import { main as beehiiv } from "../scripts/diaria-subscribers-ingest-beehiiv.ts";
import { main as kit } from "../scripts/diaria-subscribers-ingest-kit.ts";
import { main as webhooks } from "../scripts/diaria-subscribers-ingest-kit-webhooks.ts";

type Main = (argv: string[]) => Promise<unknown>;

async function run(main: Main, extra: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "cli-16789-"));
  const before = process.exitCode;
  const { log, error } = console;
  const out: string[] = [];
  console.log = console.error = (...a: unknown[]) => void out.push(a.join(" "));
  try {
    await main(["--db", join(dir, "store", "x.db"), ...extra]);
    return { exit: process.exitCode, out: out.join("\n"), files: readdirSync(dir) };
  } finally {
    console.log = log;
    console.error = error;
    process.exitCode = before;
    rmSync(dir, { recursive: true, force: true });
  }
}

const MAINS: Record<string, Main> = {
  brevo: (argv) => brevo(argv),
  beehiiv,
  kit: (argv) => kit(argv),
  // O CLI dele usa o retorno como exit code.
  "kit-webhooks": async (argv) => {
    process.exitCode = await webhooks(argv);
  },
};

describe("ingestões: --help e flag desconhecida não executam (#16789)", () => {
  for (const [name, main] of Object.entries(MAINS)) {
    for (const flag of ["--help", "-h"]) {
      it(`${name} ${flag} imprime o uso e sai 0`, async () => {
        const r = await run(main, [flag]);
        assert.equal(r.exit, 0);
        assert.match(r.out, /^uso: /);
        assert.deepEqual(r.files, []);
      });
    }

    it(`${name} flag desconhecida sai 2`, async () => {
      const r = await run(main, ["--dryrun"]);
      assert.equal(r.exit, 2);
      assert.match(r.out, /flag\(s\) desconhecida\(s\): --dryrun/);
      assert.deepEqual(r.files, []);
    });
  }
});
