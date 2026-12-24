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

  it("#16791: `git log` que falha não sai no_data com exit 0", () => {
    const ok = `data:text/javascript,globalThis.fetch=async()=>Response.json({success:true,result:[]})`;
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", "--import", ok, "scripts/worker-drift-check.ts", "--dry-run"],
      {
        cwd: ROOT,
        encoding: "utf8",
        // GIT_DIR inexistente faz todo `git` do CLI falhar.
        env: {
          ...process.env,
          CLOUDFLARE_ACCOUNT_ID: "conta-falsa",
          CLOUDFLARE_WORKERS_TOKEN: "token-falso",
          GIT_DIR: resolve(ROOT, "nao-existe-16791"),
        },
      },
    );

    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /: error — git log master falhou: /);
    assert.doesNotMatch(r.stdout, /: no_data/);
  });
});
