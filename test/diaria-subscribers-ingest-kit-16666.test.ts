/**
 * #16666: falta pequena e estável deixa de ser relida; 429 espera antes de
 * desistir; releitura que falha não rebaixa nem apaga a leitura anterior.
 *
 * Fontes das fixtures:
 * - 429: https://developers.kit.com/api-reference/rate-limits (limite e corpo
 *   em texto). O caso com `retry-after` é defensivo: a doc diz que o 429 não
 *   traz o cabeçalho.
 * - `subscribers`/`pagination` de `/subscribers/filter`: registro ao vivo de
 *   28/08/2026 citado na docstring de `fetchAudience`
 *   (`scripts/kit-provider-split.ts`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ingestOneBroadcast, main, makeRealKitIngestDeps, type KitIngestDeps } from "../scripts/diaria-subscribers-ingest-kit.ts";
import { openDiariaSubscribersDb } from "../scripts/lib/diaria-subscribers-db.ts";
import { KitApiError, kitFetch, type KitBroadcastStats } from "../scripts/lib/kit-client.ts";
import { createKitRetry429, type Retry429 } from "../scripts/lib/kit-rate-limit.ts";
import type { IngestManifestEntry } from "../scripts/lib/diaria-subscribers-ingest-manifest.ts";

const ENVIO = "2026-12-01T09:00:00.000Z";
const DEPOIS = "2026-12-10T07:00:00.000Z";
const broadcast = { id: 7, subject: "Edição", published_at: ENVIO, send_at: null };
const emails = (n: number) => Array.from({ length: n }, (_, i) => `p${i}@example.com`);

function deps(sent: number, recipients: number) {
  return {
    fetchAudience: async (_id: number, axis: string) => ({ emails: axis === "sent" ? emails(sent) : [], descartadas: 0 }),
    getBroadcastStats: async () => ({ recipients }) as KitBroadcastStats,
  };
}

const falhando = {
  fetchAudience: async () => {
    throw new Error("429: Retry later");
  },
  getBroadcastStats: async () => ({ recipients: 200 }) as KitBroadcastStats,
};

const parcial = (sent: number, recipients = 200): IngestManifestEntry => ({
  id: "7",
  status: "partial",
  sent_at: ENVIO,
  fetched_at: ENVIO,
  counts: { sent, recipients_reportados: recipients },
});

async function reler(d: Parameters<typeof ingestOneBroadcast>[2], anterior?: IngestManifestEntry, now = DEPOIS) {
  const db = openDiariaSubscribersDb(":memory:");
  try {
    return (await ingestOneBroadcast(db, broadcast, d, now, anterior)).entry;
  } finally {
    db.close();
  }
}

describe("falta pequena e estável (#16666)", () => {
  it("releitura de envio antigo com a mesma falta vira ok e grava a diferença", async () => {
    const entry = await reler(deps(199, 200), parcial(199));
    assert.equal(entry.status, "ok");
    assert.equal(entry.counts?.falta_aceita, 1);
    assert.equal(entry.error, undefined);
  });

  it("segue partial: 1ª leitura, envio recente, falta que diminuiu e falta acima de 1%", async () => {
    assert.equal((await reler(deps(199, 200))).status, "partial");
    assert.equal((await reler(deps(199, 200), parcial(199), "2026-12-02T07:00:00.000Z")).status, "partial");
    assert.equal((await reler(deps(199, 200), parcial(198))).status, "partial");
    assert.equal((await reler(deps(197, 200), parcial(197))).status, "partial");
  });

  it("falha no refinamento por link segue partial, mesmo com falta estável e envio antigo", async () => {
    const entry = await reler(
      {
        ...deps(199, 200),
        getBroadcastLinkClicks: async () => {
          throw new Error("falha no link");
        },
        fetchUrlClicks: async () => ({ emails: [], descartadas: 0 }),
      },
      parcial(199),
    );
    assert.equal(entry.status, "partial");
    assert.match(entry.error!, /refinamento por-link/);
  });

  it("main: a 2ª rodada aceita o envio e a 3ª não o relê", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kit-16666-"));
    mkdirSync(join(dir, "data"));
    const config = resolve(dir, "platform.config.json");
    writeFileSync(config, JSON.stringify({ onboarding: { store_path: resolve(dir, "nao-existe.json") } }));
    const manifest = resolve(dir, "data", "m.json");
    const argv = ["--db", resolve(dir, "data", "s.db"), "--manifest", manifest, "--skip-roster", "--config", config];
    let leituras = 0;
    const d: KitIngestDeps = {
      ...deps(199, 200),
      getBroadcastStats: async () => {
        leituras++;
        return { recipients: 200 } as KitBroadcastStats;
      },
      listAllBroadcasts: async () => [{ ...broadcast, created_at: ENVIO }] as never,
      listAllRosterSubscribers: async () => [],
      sleep: async () => {},
    };
    for (let i = 0; i < 3; i++) await main(argv, d);
    assert.equal(leituras, 2);
    const [entry] = JSON.parse(readFileSync(manifest, "utf8")).entries;
    assert.equal(entry.status, "ok");
    assert.equal(entry.counts.falta_aceita, 1);
  });
});

describe("releitura que não serve (#16666)", () => {
  it("falha preserva status e counts de um envio já lido", async () => {
    const anterior = parcial(199);
    const entry = await reler(falhando, anterior);
    assert.equal(entry.status, "partial");
    assert.deepEqual(entry.counts, anterior.counts);
    assert.equal(entry.fetched_at, DEPOIS);
    assert.match(entry.error!, /releitura falhou.*429/);
  });

  it("falha preserva counts também de envio com falta grande", async () => {
    const entry = await reler(falhando, parcial(50));
    assert.equal(entry.status, "partial");
    assert.equal(entry.counts?.sent, 50);
  });

  it("releitura truncada não rebaixa envio já lido", async () => {
    const entry = await reler(deps(0, 200), parcial(199));
    assert.equal(entry.counts?.sent, 199);
    assert.match(entry.error!, /releitura incompleta/);
  });

  it("sem leitura anterior, falha continua error", async () => {
    assert.equal((await reler(falhando, { id: "7", status: "pending" })).status, "error");
  });
});

describe("429 (#16666)", () => {
  const limite = (retryAfterMs: number | null = null) => new KitApiError("/x", 429, "Retry later", retryAfterMs);

  function falhaVezes(n: number, erro: Error = limite()) {
    let chamadas = 0;
    return async () => {
      if (chamadas++ < n) throw erro;
      return chamadas;
    };
  }

  function relogio() {
    const esperas: number[] = [];
    return { esperas, retry: createKitRetry429(async (ms) => void esperas.push(ms)) };
  }

  it("espera 60s e depois 120s, e desiste no 3º 429", async () => {
    const a = relogio();
    assert.equal(await a.retry(falhaVezes(2)), 3);
    assert.deepEqual(a.esperas, [60_000, 120_000]);
    await assert.rejects(relogio().retry(falhaVezes(3)), /429/);
  });

  it("respeita Retry-After maior, com teto", async () => {
    const a = relogio();
    await a.retry(falhaVezes(1, limite(90_000)));
    await a.retry(falhaVezes(1, limite(3_600_000)));
    assert.deepEqual(a.esperas, [90_000, 120_000]);
  });

  it("orçamento da execução limita a soma das esperas", async () => {
    const a = relogio();
    for (let i = 0; i < 30; i++) await a.retry(falhaVezes(1)).catch(() => {});
    assert.equal(a.esperas.reduce((s, ms) => s + ms, 0), 600_000);
  });

  it("chamadas concorrentes dividem a mesma espera; outro erro não espera", async () => {
    const a = relogio();
    await Promise.all([a.retry(falhaVezes(1)), a.retry(falhaVezes(1))]);
    assert.deepEqual(a.esperas, [60_000]);
    await assert.rejects(a.retry(falhaVezes(1, new KitApiError("/x", 500, ""))), /500/);
    assert.equal(a.esperas.length, 1);
  });

  it("os deps de produção passam toda chamada de envio pela espera", async () => {
    let chamadas = 0;
    const spy = (async () => {
      chamadas++;
      return { subscribers: [], pagination: { has_next_page: false } };
    }) as unknown as Retry429;
    const d = makeRealKitIngestDeps(spy);
    await d.listAllBroadcasts();
    await d.fetchAudience(1, "sent");
    await d.getBroadcastStats(1);
    await d.getBroadcastLinkClicks!(1);
    await d.fetchUrlClicks!(1, "https://example.com");
    assert.equal(chamadas, 5);
  });

  it("kitFetch leva o Retry-After até o KitApiError", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response("Retry later", { status: 429, headers: { "retry-after": "7" } }));
    await assert.rejects(
      kitFetch("/x", { config: { apiKey: "k" } as never, retry: { attempts: 1 } }),
      (e: KitApiError) => e.retryAfterMs === 7000,
    );
  });
});
