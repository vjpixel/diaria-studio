/**
 * test/worker-drift-check-dry-run-16745.test.ts (#16745)
 *
 * Com a consulta à Cloudflare falhando, o `--dry-run` sai diferente de 0 e diz
 * quantos Workers não foram verificados. O CLI roda em subprocesso com `fetch`
 * trocado por um falso (preload): nada vai à rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE_FETCH = `data:text/javascript,globalThis.fetch=async()=>new Response("indisponivel",{status:500})`;

describe("worker-drift-check --dry-run com a API falhando (#16745)", () => {
  it("sai 1 e o resumo conta os Workers não verificados", () => {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", FAKE_FETCH, "scripts/worker-drift-check.ts", "--dry-run"],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: "conta-falsa", CLOUDFLARE_WORKERS_TOKEN: "token-falso" },
      },
    );

    assert.equal(r.status, 1, r.stderr);
    const total = /(\d+) worker\(s\) descoberto\(s\)/.exec(r.stdout)?.[1];
    assert.ok(total, r.stdout);
    assert.match(r.stdout, new RegExp(`${total} de ${total} worker\\(s\\) NÃO verificado\\(s\\)`));
    assert.doesNotMatch(r.stdout, /nenhum drift pendente/);
  });
});
