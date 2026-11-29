/**
 * #13994: o transporte Brevo e o backfill/arquivo de campanhas (#8115) saíram
 * de `workers/brevo-dashboard/src/brevo-api.ts` para
 * `scripts/lib/shared/brevo-campaigns-archive.ts`. Trava:
 *  - o Worker reexporta as MESMAS referências (não uma cópia): o observador de
 *    cota (#6029) é estado de módulo, e duas cópias fariam o Studio registrar
 *    o observer numa instância enquanto o `brevoFetch` do Worker lê a outra;
 *  - os dois scripts do pipeline que usavam o backfill importam de shared/,
 *    nunca de `workers/*\/src` (regra 7 de `test/lib-boundary.test.ts`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as shared from "../scripts/lib/shared/brevo-campaigns-archive.ts";
import * as worker from "../workers/brevo-dashboard/src/brevo-api.ts";

const ROOT = join(import.meta.dirname, "..");

describe("#13994 brevo-campaigns-archive em shared/", () => {
  it("o Worker reexporta cada símbolo de shared/ pela mesma referência", () => {
    const names = Object.keys(shared);
    assert.ok(names.length > 30, `esperava o módulo inteiro, veio ${names.length}`);
    for (const name of names) {
      assert.equal(
        (worker as Record<string, unknown>)[name],
        (shared as Record<string, unknown>)[name],
        `${name} do Worker não é a mesma referência de shared/`,
      );
    }
  });

  it("o observador de cota registrado via shared/ é o que o brevoFetch do Worker chama", async () => {
    const seen: Array<[number | null, number | null]> = [];
    const unobserve = shared.setCampaignQuotaStateObserver((remaining, limit) => {
      seen.push([remaining, limit]);
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ campaigns: [], count: 0 }), {
        status: 200,
        headers: { "x-sib-ratelimit-remaining": "42", "x-sib-ratelimit-limit": "100" },
      })) as typeof fetch;
    try {
      await worker.brevoFetch("/v3/emailCampaigns?limit=1", { BREVO_API_KEY: "k" } as never);
    } finally {
      globalThis.fetch = realFetch;
      unobserve();
    }
    assert.deepEqual(seen, [[42, 100]]);
  });

  it("shared/ não importa node:* nem workers/*/src (roda no bundle do Worker)", () => {
    const src = readFileSync(join(ROOT, "scripts/lib/shared/brevo-campaigns-archive.ts"), "utf8");
    const imports = [...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
    assert.deepEqual(imports, ["./brevo-dashboard-types.ts"]);
  });

  for (const script of ["scripts/clarice-backfill-campaigns.ts", "scripts/verify-clarice-monthly-coverage.ts"]) {
    it(`${script} importa o backfill de shared/, não do Worker`, () => {
      const src = readFileSync(join(ROOT, script), "utf8");
      assert.doesNotMatch(src, /from\s+["'][./]*workers\//);
      assert.match(src, /from\s+["']\.\/lib\/shared\/brevo-campaigns-archive\.ts["']/);
    });
  }
});
