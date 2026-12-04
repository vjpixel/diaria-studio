/**
 * #7668 — cobertura DIRETA das três peças novas do fix (review da PR #7735,
 * P2): `fetchBodyForCache` e `prefetchUseMelhorBodies` (o invariant
 * `checkUseMelhorTempoTitleHeuristicShare` saiu no #14718, com o tempo). Os 2 testes originais da PR
 * exercitavam só `estimateUseMelhorTempoDetailed` contra cache pré-populado
 * — o GET de rede, o fail-soft, o "não refetch o que já está cacheado" e o
 * check de Stage 4 ficavam sem rede alguma.
 *
 * `fetch` é substituído por um stub em `globalThis` (restaurado no `after`)
 * — nunca rede real: o que se testa é o CONTRATO fail-soft, não um site.
 */

import { describe, it, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fetchBodyForCache, prefetchUseMelhorBodies } from "../scripts/stitch-newsletter.ts";
import { loadCachedBody, saveCachedBody, bodyCachePath } from "../scripts/lib/url-body-cache.ts";

const realFetch = globalThis.fetch;
const roots: string[] = [];
after(() => {
  globalThis.fetch = realFetch;
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  roots.push(d);
  return d;
}

/** Stub de fetch: devolve o que `handler` mandar e conta as chamadas. */
function stubFetch(handler: (url: string) => { ok: boolean; body: string } | Error) {
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = typeof input === "string" ? input : String((input as { url?: string }).url ?? input);
    calls.push(url);
    const r = handler(url);
    if (r instanceof Error) throw r;
    return { ok: r.ok, text: async () => r.body } as unknown as Response;
  }) as typeof fetch;
  return calls;
}

const LONG = "x".repeat(600); // > 500 chars, o piso de "body de verdade"

describe("#7668 fetchBodyForCache — GET sob demanda, fail-soft, grava no cache", () => {
  it("resposta ok com body >= 500 chars → devolve o body E persiste no cache (execuções seguintes reutilizam)", async () => {
    const dir = tmp("prefetch-ok-");
    stubFetch(() => ({ ok: true, body: LONG }));
    const url = "https://exemplo.test/artigo-longo";
    const body = await fetchBodyForCache(dir, url);
    assert.equal(body, LONG);
    assert.ok(existsSync(bodyCachePath(dir, url)), "o body precisa estar em disco pro estimateFor síncrono ler depois");
    assert.equal(loadCachedBody(dir, url), LONG);
  });

  it("resposta !ok → null, nada gravado (não cacheia página de erro)", async () => {
    const dir = tmp("prefetch-404-");
    stubFetch(() => ({ ok: false, body: LONG }));
    const url = "https://exemplo.test/404";
    assert.equal(await fetchBodyForCache(dir, url), null);
    assert.equal(existsSync(bodyCachePath(dir, url)), false);
  });

  it("body < 500 chars → null, nada gravado (stub/redirect/consent wall não vira estimativa)", async () => {
    const dir = tmp("prefetch-curto-");
    stubFetch(() => ({ ok: true, body: "curto demais" }));
    const url = "https://exemplo.test/curto";
    assert.equal(await fetchBodyForCache(dir, url), null);
    assert.equal(existsSync(bodyCachePath(dir, url)), false);
  });

  it("fetch lança (rede fora, timeout/abort) → null, nunca propaga — o stitch segue com a heurística de título", async () => {
    const dir = tmp("prefetch-erro-");
    stubFetch(() => new Error("ECONNRESET"));
    await assert.doesNotReject(async () => {
      assert.equal(await fetchBodyForCache(dir, "https://exemplo.test/fora"), null);
    });
  });
});

describe("#7668 prefetchUseMelhorBodies — só busca o que falta", () => {
  let dir: string;
  beforeEach(() => {
    dir = tmp("prefetch-lote-");
  });

  it("item já cacheado NÃO gera fetch; item sem cache gera exatamente 1; item sem url é ignorado", async () => {
    const cached = "https://exemplo.test/ja-cacheado";
    const missing = "https://exemplo.test/falta";
    saveCachedBody(dir, cached, LONG);
    const calls = stubFetch(() => ({ ok: true, body: LONG }));

    await prefetchUseMelhorBodies(
      [{ url: cached }, { url: missing }, { url: "" }] as Parameters<typeof prefetchUseMelhorBodies>[0],
      dir,
    );

    assert.deepEqual(calls, [missing], "refetch de body já cacheado seria o custo que o cache existe pra evitar");
    assert.equal(loadCachedBody(dir, missing), LONG);
  });

  it("falha num item não derruba os outros (Promise.all sobre funções fail-soft)", async () => {
    const bad = "https://exemplo.test/quebra";
    const good = "https://exemplo.test/ok";
    stubFetch((url) => (url === bad ? new Error("boom") : { ok: true, body: LONG }));

    await assert.doesNotReject(() =>
      prefetchUseMelhorBodies([{ url: bad }, { url: good }] as Parameters<typeof prefetchUseMelhorBodies>[0], dir),
    );
    assert.equal(loadCachedBody(dir, good), LONG);
    assert.equal(loadCachedBody(dir, bad), null);
  });
});
