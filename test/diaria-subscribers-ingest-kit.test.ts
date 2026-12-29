/**
 * diaria-subscribers-ingest-kit.test.ts (#6464 fatia 3 — #6586)
 *
 * Cobre a camada de I/O do builder Kit: `ingestOneBroadcast` (fetch + guard
 * + escrita, fail-soft) contra um SQLite `:memory:` real, e `main()` ponta-a-
 * ponta com deps injetadas — sem rede.
 *
 * `fakeFetchAudience` abaixo passa pela `drainPages` REAL (não um stub que
 * pula a paginação) alimentada com o shape literal de resposta de
 * `POST /v4/subscribers/filter` (`{ subscribers: [...], pagination: {...} }`)
 * — é a fixture que o critério de pronto da #6586 pede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { drainPages, type KitEngagedPage, type BroadcastAudience, type DrainResult } from "../scripts/kit-provider-split.ts";
import type { KitBroadcastStats, KitBroadcastSummary } from "../scripts/lib/kit-client.ts";
import {
  ingestOneBroadcast,
  main,
  listAllCompletedBroadcasts,
  getAllBroadcastLinkClicks,
  detectSiblingConflictFiles,
  type KitIngestDeps,
} from "../scripts/diaria-subscribers-ingest-kit.ts";
import {
  openDiariaSubscribersDb,
  getStoreCounts,
  findSubscriberIdByAlias,
  getSubscriptionsForSubscriber,
  getSubscriberTimeline,
  ensureSubscriber,
} from "../scripts/lib/diaria-subscribers-db.ts";
import type { KitSubscriberSummary } from "../scripts/lib/kit-subscribers.ts";

/** Fixture literal do shape real de `/subscribers/filter` (1 página, sem cursor). */
function filterPage(emails: string[]): KitEngagedPage {
  return {
    subscribers: emails.map((e) => ({ email_address: e })),
    pagination: { has_next_page: false, end_cursor: null },
  };
}

/** Constrói um `fetchAudience` fake que resolve por eixo a partir de um mapa
 *  de fixtures — passa pela `drainPages` REAL, não um atalho. */
function fakeFetchAudience(
  byAxis: Record<BroadcastAudience, string[]>,
): (broadcastId: number, axis: BroadcastAudience) => Promise<DrainResult> {
  return (_broadcastId, axis) => drainPages(async () => filterPage(byAxis[axis]), axis);
}

function makeStats(recipients: number): KitBroadcastStats {
  return {
    recipients,
    open_rate: 0,
    emails_opened: 0,
    click_rate: 0,
    unsubscribe_rate: 0,
    unsubscribes: 0,
    total_clicks: 0,
    show_total_clicks: false,
    status: "completed",
    progress: 100,
    open_tracking_disabled: false,
    click_tracking_disabled: false,
  };
}

describe("ingestOneBroadcast", () => {
  it("guard ok: sent ingerido bate com stats.recipients → status ok, 4 eixos gravados", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({
        sent: ["a@x.com", "b@x.com"],
        delivered: ["a@x.com"],
        opens: ["a@x.com"],
        clicks: [],
      }),
      getBroadcastStats: async () => makeStats(2),
    };
    const broadcast: Pick<KitBroadcastSummary, "id" | "subject" | "published_at" | "send_at"> = {
      id: 555,
      subject: "Edição de teste",
      published_at: "2026-08-28T09:00:00.000Z",
      send_at: null,
    };
    const outcome = await ingestOneBroadcast(db, broadcast, deps, "2026-08-28T12:00:00.000Z");
    assert.equal(outcome.entry.status, "ok");
    assert.equal(outcome.entry.id, "555");
    assert.equal(outcome.entry.counts?.sent, 2);
    assert.equal(outcome.entry.counts?.delivered, 1);
    assert.equal(outcome.eventsNew, 4); // 2 sent + 1 delivered + 1 open + 0 click
    assert.equal(getStoreCounts(db).subscribers, 2); // a@x.com, b@x.com
    db.close();
  });

  it("guard falha: sent ingerido diverge de stats.recipients → status partial, mas eventos são gravados", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(999), // diverge de propósito
    };
    const outcome = await ingestOneBroadcast(
      db,
      { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" },
      deps,
    );
    assert.equal(outcome.entry.status, "partial");
    assert.match(outcome.entry.error!, /999/);
    assert.equal(outcome.eventsNew, 1, "o que foi coletado é gravado mesmo sob guard falho");
    db.close();
  });

  it("fetch falha (rede/API) → status error, NUNCA lança, zero eventos", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: async () => {
        throw new Error("Kit API 503");
      },
      getBroadcastStats: async () => makeStats(0),
    };
    const outcome = await ingestOneBroadcast(
      db,
      { id: 7, subject: "Y", published_at: null, send_at: null },
      deps,
    );
    assert.equal(outcome.entry.status, "error");
    assert.match(outcome.entry.error!, /503/);
    assert.equal(outcome.eventsNew, 0);
    assert.equal(getStoreCounts(db).subscribers, 0);
    db.close();
  });

  it("ts do evento cai no broadcast (published_at, ou send_at se published_at ausente)", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
    };
    await ingestOneBroadcast(db, { id: 1, subject: null as any, published_at: null, send_at: "2026-02-02T00:00:00.000Z" }, deps);
    const row = db.prepare("SELECT ts FROM event LIMIT 1").get() as { ts: string };
    assert.equal(row.ts, "2026-02-02T00:00:00.000Z");
    db.close();
  });

  // -------------------------------------------------------------------------
  // Refinamento por-link (#7206) — getBroadcastLinkClicks + fetchUrlClicks
  // -------------------------------------------------------------------------

  it("#7206: com getBroadcastLinkClicks + fetchUrlClicks, grava 'click' COM url por link, além dos 4 eixos", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({
        sent: ["a@x.com", "b@x.com"],
        delivered: ["a@x.com", "b@x.com"],
        opens: ["a@x.com"],
        clicks: ["a@x.com"],
      }),
      getBroadcastStats: async () => makeStats(2),
      getBroadcastLinkClicks: async () => ({
        clicks: [
          { id: 1, url: "https://diar.ia.br/materia-x", unique_clicks: 1, click_to_delivery_rate: 0.5, click_to_open_rate: 1 },
        ],
      }),
      fetchUrlClicks: async () => ({ emails: ["a@x.com"], descartadas: 0 }),
    };
    const broadcast = { id: 42, subject: "Edição", published_at: "2026-09-01T09:00:00.000Z", send_at: null };
    const outcome = await ingestOneBroadcast(db, broadcast, deps, "2026-09-01T12:00:00.000Z");

    assert.equal(outcome.entry.status, "ok");
    assert.equal(outcome.entry.counts?.clicks_com_url, 1);
    // 2 sent + 2 delivered + 1 open + 1 click (genérico) + 1 click (por-link) = 7
    assert.equal(outcome.eventsNew, 7);

    const subId = findSubscriberIdByAlias(db, "kit", null, "a@x.com");
    const timeline = getSubscriberTimeline(db, subId!);
    const clicksComUrl = timeline.filter((e) => e.type === "click" && e.url != null);
    assert.equal(clicksComUrl.length, 1);
    assert.equal(clicksComUrl[0].url, "https://diar.ia.br/materia-x");
    db.close();
  });

  it("#13268: filtro por URL devolve mais gente que o unique_clicks do link — link descartado, broadcast segue ok", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({
        sent: ["a@x.com", "b@x.com"],
        delivered: ["a@x.com", "b@x.com"],
        opens: ["a@x.com", "b@x.com"],
        clicks: ["a@x.com", "b@x.com"],
      }),
      getBroadcastStats: async () => makeStats(2),
      getBroadcastLinkClicks: async () => ({
        clicks: [
          // b@x.com clicou nesta URL em OUTRO broadcast: o AND do filtro deixa entrar.
          { id: 1, url: "https://apoia.se/diaria", unique_clicks: 1, click_to_delivery_rate: 0.5, click_to_open_rate: 0.5 },
          { id: 2, url: "https://diar.ia.br/materia-y", unique_clicks: 1, click_to_delivery_rate: 0.5, click_to_open_rate: 0.5 },
        ],
      }),
      fetchUrlClicks: async (_id: number, url: string) =>
        url === "https://apoia.se/diaria"
          ? { emails: ["a@x.com", "b@x.com"], descartadas: 0 }
          : { emails: ["b@x.com"], descartadas: 0 },
    };
    const broadcast = { id: 7, subject: "Edição", published_at: "2026-11-01T09:00:00.000Z", send_at: null };
    const outcome = await ingestOneBroadcast(db, broadcast, deps, "2026-11-01T12:00:00.000Z");

    assert.equal(outcome.entry.status, "ok", "descartar link por excesso não é erro: não volta para a fila");
    assert.equal(outcome.entry.counts?.links_descartados_por_excesso, 1);
    assert.equal(outcome.entry.counts?.clicks_com_url, 1);
    const subA = findSubscriberIdByAlias(db, "kit", null, "a@x.com");
    const urlsA = getSubscriberTimeline(db, subA!).filter((e) => e.type === "click" && e.url != null);
    assert.equal(urlsA.length, 0, "a@x.com não ganha clique atribuído a apoia.se");
    db.close();
  });

  it("#7206: link com unique_clicks 0 é ignorado — não paga chamada de rede à toa", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    let calledFetchUrl = false;
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
      getBroadcastLinkClicks: async () => ({
        clicks: [{ id: 1, url: "https://x", unique_clicks: 0, click_to_delivery_rate: 0, click_to_open_rate: 0 }],
      }),
      fetchUrlClicks: async () => {
        calledFetchUrl = true;
        return { emails: [], descartadas: 0 };
      },
    };
    await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    assert.equal(calledFetchUrl, false);
    db.close();
  });

  it("#7206: sem getBroadcastLinkClicks/fetchUrlClicks (deps antigas) — ingestão dos 4 eixos segue normal, sem erro", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: ["a@x.com"], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
    };
    const outcome = await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    assert.equal(outcome.entry.status, "ok");
    assert.equal(outcome.entry.counts?.clicks_com_url, undefined);
    db.close();
  });

  it("#7206: falha no refinamento por-link é fail-soft nos 4 eixos, mas NÃO em status — vira 'partial' pra ser retentado (#7454 review)", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: ["a@x.com"], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
      getBroadcastLinkClicks: async () => {
        throw new Error("Kit API 500 (shape do filtro urls ainda não confirmado)");
      },
      fetchUrlClicks: async () => ({ emails: [], descartadas: 0 }),
    };
    const outcome = await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    // #7454 review (silent-failure-hunter + type-design-analyzer): status "ok"
    // aqui faria `pendingManifestEntries` nunca mais retentar o refinamento —
    // uma falha real e permanente ficaria mascarada de sucesso. "partial" é o
    // MESMO status já usado por "guard não bateu"; os 4 eixos e o guard
    // anti-fabricação seguem intocados (é isso que o teste abaixo confirma).
    assert.equal(outcome.entry.status, "partial", "falha no refinamento precisa ser retentável, não mascarada de sucesso");
    assert.match(outcome.entry.error ?? "", /refinamento por-link.*7206/);
    assert.equal(outcome.eventsNew, 2, "2 sent + delivered continuam gravados apesar da falha no refinamento");
    assert.equal(outcome.entry.counts?.clicks_com_url, 0, "inicializado antes do loop — 0, não undefined, quando falha antes de processar qualquer link");
    db.close();
  });

  it("#7206: guard.ok=true E refinamento falha — combinedError junta os dois motivos, status vira partial (#7454 review, gap de teste)", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      // sent=1 == recipients=1 → guard.ok true isoladamente
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
      getBroadcastLinkClicks: async () => {
        throw new Error("filtro urls rejeitado (400)");
      },
      fetchUrlClicks: async () => ({ emails: [], descartadas: 0 }),
    };
    const outcome = await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    assert.equal(outcome.entry.status, "partial");
    assert.match(outcome.entry.error ?? "", /refinamento por-link \(#7206\): filtro urls rejeitado/);
    db.close();
  });

  it("#7206: progresso parcial de links já processados é preservado se um link no meio do loop lançar", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    let calls = 0;
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
      getBroadcastLinkClicks: async () => ({
        clicks: [
          { id: 1, url: "https://a", unique_clicks: 1, click_to_delivery_rate: 0, click_to_open_rate: 0 },
          { id: 2, url: "https://b", unique_clicks: 1, click_to_delivery_rate: 0, click_to_open_rate: 0 },
        ],
      }),
      fetchUrlClicks: async () => {
        calls += 1;
        if (calls === 2) throw new Error("timeout no 2º link");
        return { emails: ["a@x.com"], descartadas: 0 };
      },
    };
    const outcome = await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    assert.equal(outcome.entry.status, "partial");
    assert.equal(outcome.entry.counts?.clicks_com_url, 1, "o 1º link já processado antes do 2º lançar fica refletido, não perdido");
    db.close();
  });

  it("#7206: múltiplos links acumulam corretamente em clicks_com_url (sem bug de reset no loop)", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const deps = {
      fetchAudience: fakeFetchAudience({ sent: ["a@x.com"], delivered: [], opens: [], clicks: [] }),
      getBroadcastStats: async () => makeStats(1),
      getBroadcastLinkClicks: async () => ({
        clicks: [
          // unique_clicks coerente com o filtro (2 e 1): acima dele o link é descartado (#13268).
          { id: 1, url: "https://a", unique_clicks: 2, click_to_delivery_rate: 0, click_to_open_rate: 0 },
          { id: 2, url: "https://b", unique_clicks: 1, click_to_delivery_rate: 0, click_to_open_rate: 0 },
        ],
      }),
      fetchUrlClicks: async (_id: number, url: string) => ({
        emails: url === "https://a" ? ["a@x.com", "b@x.com"] : ["c@x.com"],
        descartadas: 0,
      }),
    };
    const outcome = await ingestOneBroadcast(db, { id: 1, subject: "X", published_at: null, send_at: "2026-01-01T00:00:00.000Z" }, deps);
    assert.equal(outcome.entry.status, "ok");
    assert.equal(outcome.entry.counts?.clicks_com_url, 3, "2 do link a + 1 do link b");
    db.close();
  });
});

/**
 * #7916: exclusão de onboarding neutra — sem ela, `main()` leria o
 * `platform.config.json` e o store de onboarding REAIS da máquina (teste
 * dependente do ambiente). Os testes que exercitam a leitura de disco via
 * `--config` removem esta injeção (`delete deps.readOnboardingExclusion`).
 */
const neutralOnboardingExclusion = () => ({
  ids: new Set<string>(),
  source: "store" as const,
  kitTransportEnabled: false,
  warning: null,
});

/** Constrói `KitIngestDeps` fake — 2 broadcasts fixture, sem rede real. */
function fakeDeps(): KitIngestDeps {
  const broadcasts: KitBroadcastSummary[] = [
    {
      id: 1,
      subject: "Edição A",
      send_at: null,
      status: "completed",
      public: true,
      published_at: "2026-08-27T09:00:00.000Z",
      created_at: "2026-08-27T08:00:00.000Z",
      preview_text: null,
      description: null,
      thumbnail_alt: null,
      thumbnail_url: null,
      publication_id: 1,
    },
    {
      id: 2,
      subject: "Edição B",
      send_at: "2026-08-28T09:00:00.000Z",
      status: "completed",
      public: true,
      published_at: null,
      created_at: "2026-08-28T08:00:00.000Z",
      preview_text: null,
      description: null,
      thumbnail_alt: null,
      thumbnail_url: null,
      publication_id: 1,
    },
  ];
  const byAxisByBroadcast: Record<number, Record<BroadcastAudience, string[]>> = {
    1: { sent: ["a@x.com", "b@x.com"], delivered: ["a@x.com"], opens: ["a@x.com"], clicks: [] },
    2: { sent: ["c@x.com"], delivered: ["c@x.com"], opens: [], clicks: [] },
  };
  const statsByBroadcast: Record<number, number> = { 1: 2, 2: 1 }; // recipients = len(sent) — guard passa
  return {
    listAllBroadcasts: async () => broadcasts,
    fetchAudience: (id, axis) => drainPages(async () => filterPage(byAxisByBroadcast[id][axis]), axis),
    getBroadcastStats: async (id) => makeStats(statsByBroadcast[id]),
    sleep: async () => {}, // nunca espera de verdade em teste
    // Testes deste describe cobrem só a ingestão de audiência por broadcast
    // (pré-existente) — roster fica em `kit-subscribers-ingest.test.ts`.
    // dry-run por padrão (sem --write), então uma lista vazia é inerte aqui.
    listAllRosterSubscribers: async () => [],
    readOnboardingExclusion: neutralOnboardingExclusion,
  };
}

describe("main() — ponta a ponta com deps injetadas (fixture de /subscribers/filter)", () => {
  it("ingere os 2 broadcasts, grava eventos, persiste manifest com status ok", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true }); // simula data/ presente
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    await main(["--db", dbPath, "--manifest", manifestPath], fakeDeps());

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(manifest.entries.length, 2);
    assert.ok(manifest.entries.every((e: { status: string }) => e.status === "ok"));

    const db = openDiariaSubscribersDb(dbPath);
    // broadcast 1: 2 sent + 1 delivered + 1 open = 4; broadcast 2: 1 sent + 1 delivered = 2
    assert.equal(getStoreCounts(db).events, 6);
    db.close();
  });

  it("2ª rodada é idempotente — nada pendente, nenhum evento novo", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    await main(["--db", dbPath, "--manifest", manifestPath], fakeDeps());
    const db1 = openDiariaSubscribersDb(dbPath);
    const before = getStoreCounts(db1).events;
    db1.close();

    await main(["--db", dbPath, "--manifest", manifestPath], fakeDeps());
    const db2 = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db2).events, before, "manifest já ok — nada re-processado, nada duplicado");
    db2.close();
  });

  it("recusa cedo (exitCode 1) quando data/ está ausente, nunca tenta a rede", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-nodata-"));
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const originalExit = process.exitCode;
    let calledFetch = false;
    await main(["--db", dbPath], {
      listAllBroadcasts: async () => {
        calledFetch = true;
        return [];
      },
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => [],
    });
    assert.equal(process.exitCode, 1);
    assert.equal(calledFetch, false, "guard de data/ ausente roda ANTES de qualquer chamada de rede");
    process.exitCode = originalExit;
  });
});

describe("main() — exclui lotes de onboarding do transporte Kit (#7916, compat #7922)", () => {
  function tmpRun(storeJson: string | null, enabled: boolean) {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-onb-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    writeFileSync(
      resolve(tmp, "platform.config.json"),
      JSON.stringify({ onboarding: { store_path: "data/onboarding/store.json", kit_transport: { enabled } } }),
    );
    if (storeJson != null) {
      mkdirSync(resolve(tmp, "data/onboarding"), { recursive: true });
      writeFileSync(resolve(tmp, "data/onboarding/store.json"), storeJson);
    }
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    return {
      argv: ["--db", dbPath, "--manifest", manifestPath, "--config", resolve(tmp, "platform.config.json")],
      dbPath,
      manifestPath,
    };
  }

  /** `fakeDeps()` SEM a exclusão neutra — força a leitura real do `--config`/store. */
  function diskDeps(): KitIngestDeps {
    const deps = fakeDeps();
    delete deps.readOnboardingExclusion;
    return deps;
  }

  async function captureSummary(run: () => Promise<void>): Promise<Record<string, unknown>> {
    const original = console.log;
    let captured = "";
    console.log = ((msg: string) => {
      captured = msg;
    }) as typeof console.log;
    try {
      await run();
    } finally {
      console.log = original;
    }
    return JSON.parse(captured) as Record<string, unknown>;
  }

  it("broadcast de onboarding (id 2 num lote do store) não vira evento nem entra no manifest; o de edição segue ingerido", async () => {
    const store = JSON.stringify({
      entries: {},
      kit_transport: { lots: { "email1-2026-10-01-1": { lot_id: "email1-2026-10-01-1", broadcast_id: 2 } } },
    });
    const { argv, dbPath, manifestPath } = tmpRun(store, true);
    const original = console.log;
    let captured = "";
    console.log = ((msg: string) => {
      captured = msg;
    }) as typeof console.log;
    try {
      await main(argv, diskDeps());
    } finally {
      console.log = original;
    }

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.deepEqual(
      manifest.entries.map((e: { id: string }) => e.id),
      ["1"],
      "lote de onboarding nunca entra no manifest (não fica pendente pra sempre)",
    );
    const db = openDiariaSubscribersDb(dbPath);
    // só broadcast 1: 2 sent + 1 delivered + 1 open = 4 (sem os 2 eventos do broadcast 2)
    assert.equal(getStoreCounts(db).events, 4);
    db.close();
    assert.deepEqual(JSON.parse(captured).onboarding_broadcasts_excluded, ["2"]);
  });

  it("store de onboarding ausente com o switch OFF não quebra — ingere tudo", async () => {
    const { argv, dbPath } = tmpRun(null, false);
    await main(argv, diskDeps());
    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).events, 6);
    db.close();
  });

  it("store ilegível com o switch ON → aborta antes de listar broadcasts (nunca infla leitor-v1 em silêncio)", async () => {
    const { argv } = tmpRun("{nao-json", true);
    let listed = false;
    const deps = diskDeps();
    const inner = deps.listAllBroadcasts;
    deps.listAllBroadcasts = async () => {
      listed = true;
      return inner();
    };
    await assert.rejects(() => main(argv, deps), /leitor-v1/);
    assert.equal(listed, false);
  });

  it("store ilegível com o switch OFF (pós-rollback) → aborta também, nunca ingere tudo", async () => {
    const { argv } = tmpRun("{nao-json", false);
    let listed = false;
    const deps = diskDeps();
    const inner = deps.listAllBroadcasts;
    deps.listAllBroadcasts = async () => {
      listed = true;
      return inner();
    };
    await assert.rejects(() => main(argv, deps), /ilegível.*leitor-v1/s);
    assert.equal(listed, false);
  });

  it("resumo JSON registra a fonte da exclusão — 'store lido sem lotes' ≠ 'exclusão desligada'", async () => {
    const lido = tmpRun(JSON.stringify({ entries: {}, kit_transport: { lots: {} } }), false);
    const lidoOut = await captureSummary(() => main(lido.argv, diskDeps()));
    assert.deepEqual(lidoOut.onboarding_exclusion, { source: "store", kit_transport_enabled: false, warning: null });

    const ausente = tmpRun(null, false);
    const ausenteOut = await captureSummary(() => main(ausente.argv, diskDeps()));
    const ex = ausenteOut.onboarding_exclusion as { source: string; kit_transport_enabled: boolean; warning: string | null };
    assert.equal(ex.source, "store-absent");
    assert.equal(ex.kit_transport_enabled, false);
    assert.match(ex.warning ?? "", /janela anterior/);
  });

  it("lote órfão (sem broadcast_id, não cancelado) → onboarding_orphan_lots + aviso; ingestão segue", async () => {
    const store = JSON.stringify({
      entries: {},
      kit_transport: {
        lots: {
          "email1-2026-10-01-1": { lot_id: "email1-2026-10-01-1", broadcast_id: null, status: "pending" },
          "email1-2026-10-02-1": { lot_id: "email1-2026-10-02-1", broadcast_id: null, status: "cancelled" },
        },
      },
    });
    const { argv, dbPath } = tmpRun(store, true);
    const originalErr = console.error;
    const errs: string[] = [];
    console.error = ((msg: string) => {
      errs.push(String(msg));
    }) as typeof console.error;
    let out: Record<string, unknown>;
    try {
      out = await captureSummary(() => main(argv, diskDeps()));
    } finally {
      console.error = originalErr;
    }
    assert.deepEqual(out.onboarding_orphan_lots, ["email1-2026-10-01-1"]);
    assert.ok(errs.some((m) => /gap #1/.test(m)), "aviso alto no stderr");
    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).events, 6, "órfão não identificável — nada excluído, ingestão não aborta");
    db.close();
  });

  it("manifest pré-existente com o broadcast de onboarding (partial) → nunca reprocessado; coverage segue contando a entrada velha", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-onb-manifest-"));
    mkdirSync(resolve(tmp, "data/diaria-subscribers"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ generated_at: "2026-10-01T00:00:00.000Z", entries: [{ id: "2", status: "partial" }] }),
    );
    const deps = fakeDeps();
    deps.readOnboardingExclusion = () => ({ ids: new Set(["2"]), source: "store", kitTransportEnabled: true, warning: null });
    const out = await captureSummary(() => main(["--db", dbPath, "--manifest", manifestPath], deps));

    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).events, 4, "só o broadcast 1 — o 2 (onboarding) não é reprocessado");
    db.close();
    // Efeito documentado: a entrada pré-existente do broadcast 2 fica no
    // manifest como `partial` (mergeManifestEntries nunca remove entradas) e
    // `manifestCoverageSummary` continua contando-a — coverage nunca fecha
    // até alguém limpar a entrada à mão. Preferível a reprocessá-la como edição.
    const coverage = out.coverage as { total: number; ok: number; partial: number; closed: boolean };
    assert.equal(coverage.total, 2);
    assert.equal(coverage.ok, 1);
    assert.equal(coverage.partial, 1);
    assert.equal(coverage.closed, false);
  });
});

describe("main() — detector de identidade duplicada na mesma plataforma (#8236 item 3)", () => {
  /** Captura a última chamada de `console.log` (o JSON summary final do
   *  CLI) sem depender de mock library — restaura no `finally`. */
  async function captureStdoutJson(run: () => Promise<void>): Promise<Record<string, unknown>> {
    const original = console.log;
    let captured = "";
    console.log = ((msg: string) => {
      captured = msg;
    }) as typeof console.log;
    try {
      await run();
    } finally {
      console.log = original;
    }
    return JSON.parse(captured) as Record<string, unknown>;
  }

  it("store LIMPO: same_platform_duplicate_identities_kit sai com 0 — nunca omitido, nunca fabricado", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-dup-clean-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    const output = await captureStdoutJson(() => main(["--db", dbPath, "--manifest", manifestPath], fakeDeps()));

    const stat = output.same_platform_duplicate_identities_kit as {
      platform: string;
      duplicate_email_groups: number;
      duplicate_subscribers: number;
    } | null;
    assert.ok(stat, "campo precisa estar presente mesmo quando não há duplicata nenhuma");
    assert.equal(stat!.platform, "kit");
    assert.equal(stat!.duplicate_email_groups, 0);
    assert.equal(stat!.duplicate_subscribers, 0);
  });

  it("store JÁ PARTIDO (pré-existente, fora desta rodada): detector acusa a duplicata real, sem escondê-la nem corrigi-la sozinho", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-dup-dirty-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    // Semeia o defeito ANTES de rodar o CLI — reproduz o estado real do
    // store (#8236: identidade partida por uma ingestão anterior ao fix de
    // `ensureSubscriber`, #8259) sem passar pelo caminho de escrita normal.
    mkdirSync(resolve(tmp, "data/diaria-subscribers"), { recursive: true });
    const seedDb = openDiariaSubscribersDb(dbPath);
    ensureSubscriber(seedDb, "kit", "kit-1", "partido@example.com", "2026-09-10T00:00:00.000Z");
    ensureSubscriber(seedDb, "kit", "kit-2", "partido@example.com", "2026-09-10T00:00:00.000Z");
    seedDb.close();

    const output = await captureStdoutJson(() => main(["--db", dbPath, "--manifest", manifestPath], fakeDeps()));

    const stat = output.same_platform_duplicate_identities_kit as {
      duplicate_email_groups: number;
      duplicate_subscribers: number;
    } | null;
    assert.ok(stat);
    assert.equal(stat!.duplicate_email_groups, 1);
    assert.equal(stat!.duplicate_subscribers, 2);
  });

  it("idempotente na TASK: 2 execuções seguidas de main() sem novo defeito mantêm a MESMA contagem (critério de aceite #8236)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-ingest-dup-idem-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    const first = await captureStdoutJson(() => main(["--db", dbPath, "--manifest", manifestPath], fakeDeps()));
    const second = await captureStdoutJson(() => main(["--db", dbPath, "--manifest", manifestPath], fakeDeps()));

    assert.deepEqual(
      first.same_platform_duplicate_identities_kit,
      second.same_platform_duplicate_identities_kit,
      "2ª rodada da task Diaria-Kit-Roster-Ingest não pode introduzir nem esconder duplicata",
    );
  });
});

describe("listAllCompletedBroadcasts — paginação de /broadcasts?status=completed", () => {
  it("junta as páginas seguindo end_cursor até has_next_page=false", async () => {
    const orig = globalThis.fetch;
    const origKey = process.env.KIT_API_KEY;
    process.env.KIT_API_KEY = "test-key";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      const body =
        calls === 1
          ? { broadcasts: [{ id: 1 }], pagination: { has_next_page: true, end_cursor: "c1" } }
          : { broadcasts: [{ id: 2 }], pagination: { has_next_page: false, end_cursor: null } };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const broadcasts = await listAllCompletedBroadcasts();
      assert.deepEqual(broadcasts.map((b: any) => b.id), [1, 2]);
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = orig;
      if (origKey !== undefined) process.env.KIT_API_KEY = origKey;
      else delete process.env.KIT_API_KEY;
    }
  });

  it("has_next_page=true SEM end_cursor é erro — nunca trata como fim de lista silencioso (achado de self-review, #6491)", async () => {
    const orig = globalThis.fetch;
    const origKey = process.env.KIT_API_KEY;
    process.env.KIT_API_KEY = "test-key";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ broadcasts: [{ id: 1 }], pagination: { has_next_page: true, end_cursor: null } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;
    try {
      await assert.rejects(() => listAllCompletedBroadcasts(), /end_cursor/);
    } finally {
      globalThis.fetch = orig;
      if (origKey !== undefined) process.env.KIT_API_KEY = origKey;
      else delete process.env.KIT_API_KEY;
    }
  });
});

describe("getAllBroadcastLinkClicks — paginação de /broadcasts/{id}/clicks (#7454 review, correctness + silent-failure-hunter)", () => {
  it("junta as páginas seguindo end_cursor até has_next_page=false — antes só a 1ª página era lida", async () => {
    const orig = globalThis.fetch;
    const origKey = process.env.KIT_API_KEY;
    process.env.KIT_API_KEY = "test-key";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      const body =
        calls === 1
          ? {
              broadcast: { id: 1, clicks: [{ id: 1, url: "https://a", unique_clicks: 1, click_to_delivery_rate: 0, click_to_open_rate: 0 }] },
              pagination: { has_next_page: true, end_cursor: "c1" },
            }
          : {
              broadcast: { id: 1, clicks: [{ id: 2, url: "https://b", unique_clicks: 1, click_to_delivery_rate: 0, click_to_open_rate: 0 }] },
              pagination: { has_next_page: false, end_cursor: null },
            };
      return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    }) as typeof fetch;
    try {
      const { clicks } = await getAllBroadcastLinkClicks(1);
      assert.deepEqual(clicks.map((c) => c.url), ["https://a", "https://b"]);
      assert.equal(calls, 2);
    } finally {
      globalThis.fetch = orig;
      if (origKey !== undefined) process.env.KIT_API_KEY = origKey;
      else delete process.env.KIT_API_KEY;
    }
  });

  it("has_next_page=true SEM end_cursor é erro — nunca trata como fim de lista silencioso", async () => {
    const orig = globalThis.fetch;
    const origKey = process.env.KIT_API_KEY;
    process.env.KIT_API_KEY = "test-key";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ broadcast: { id: 1, clicks: [] }, pagination: { has_next_page: true, end_cursor: null } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;
    try {
      await assert.rejects(() => getAllBroadcastLinkClicks(1), /end_cursor/);
    } finally {
      globalThis.fetch = orig;
      if (origKey !== undefined) process.env.KIT_API_KEY = origKey;
      else delete process.env.KIT_API_KEY;
    }
  });
});

// ---------------------------------------------------------------------------
// detectSiblingConflictFiles (#7174)
// ---------------------------------------------------------------------------

describe("detectSiblingConflictFiles", () => {
  it("detecta cópias de conflito no padrão medido em data/run-log.jsonl", () => {
    const files = ["captura-log.jsonl", "captura-log-Neo.jsonl", "captura-log-Zenbook-2.jsonl", "outro-arquivo.json"];
    const conflicts = detectSiblingConflictFiles(files, "captura-log.jsonl");
    assert.deepEqual(conflicts.sort(), ["captura-log-Neo.jsonl", "captura-log-Zenbook-2.jsonl"]);
  });

  it("nenhum conflito quando só o arquivo esperado existe", () => {
    assert.deepEqual(detectSiblingConflictFiles(["captura-log.jsonl", "outro.json"], "captura-log.jsonl"), []);
  });

  it("detecta .conflictN do rclone bisync, inclusive em cadeia e de cópia por máquina (#17687)", () => {
    const copies = [
      "captura-log.jsonl.conflict1",
      "captura-log.jsonl.conflict2.conflict1",
      "captura-log-Neo.jsonl.conflict1",
    ];
    const files = ["captura-log.jsonl", "outro.jsonl.conflict1", "_conflitos-261117", ...copies];
    assert.deepEqual(detectSiblingConflictFiles(files, "captura-log.jsonl"), copies);
  });

  it("funciona pro .db (diaria-subscribers-safeBackup-0001.db)", () => {
    const files = ["diaria-subscribers.db", "diaria-subscribers-safeBackup-0001.db"];
    assert.deepEqual(detectSiblingConflictFiles(files, "diaria-subscribers.db"), ["diaria-subscribers-safeBackup-0001.db"]);
  });
});

// ---------------------------------------------------------------------------
// main() — Passo 1, ingestão de ROSTER (#7174)
// ---------------------------------------------------------------------------

function makeKitSub(overrides: Partial<KitSubscriberSummary> = {}): KitSubscriberSummary {
  return {
    id: 1,
    email_address: "roster@example.com",
    state: "active",
    created_at: "2026-08-25T10:00:00.000Z",
    fields: { utm_source: "sparkloop-upscribe" },
    ...overrides,
  };
}

describe("main() — Passo 1, ingestão de roster (#7174)", () => {
  it("sem --write: dry-run — lista o roster mas NÃO grava subscription nem captura-log", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");

    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath], {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => [makeKitSub()],
    });

    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).subscriptions, 0, "dry-run nunca grava subscription");
    db.close();
    assert.equal(existsSyncSafe(capturaLogPath), false, "dry-run nunca escreve captura-log.jsonl");
  });

  it("com --write: grava subscription + evento subscribe + 1 linha em captura-log.jsonl", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");

    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", resolve(tmp, "data/metrics/kit-active-history.jsonl"), "--write"], {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => [makeKitSub()],
    });

    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).subscriptions, 1);
    const subscriberId = findSubscriberIdByAlias(db, "kit", "1", "roster@example.com");
    assert.notEqual(subscriberId, null);
    const [sub] = getSubscriptionsForSubscriber(db, subscriberId!);
    assert.equal(sub.source, "sparkloop-upscribe");
    db.close();

    const lines = readFileSync(capturaLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.total_retornado_api, 1);
    assert.equal(entry.novos_gravados, 1);
    assert.equal(entry.exit, 0);
  });

  it("com --write: grava 1 linha em kit-active-history.jsonl com a contagem Kit ativa do dia (#7916, fatia 3/N)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");
    const kitActiveHistoryPath = resolve(tmp, "data/metrics/kit-active-history.jsonl");

    await main(
      ["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", kitActiveHistoryPath, "--write"],
      {
        listAllBroadcasts: async () => [],
        readOnboardingExclusion: neutralOnboardingExclusion,
        fetchAudience: async () => ({ emails: [], descartadas: 0 }),
        getBroadcastStats: async () => makeStats(0),
        sleep: async () => {},
        listAllRosterSubscribers: async () => [makeKitSub(), makeKitSub({ id: 2, email_address: "inactive@example.com", state: "inactive" })],
      },
    );

    const lines = readFileSync(kitActiveHistoryPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "1 snapshot por execução --write");
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.count, 1, "só o subscriber 'active' conta — 'inactive' (DOI pendente) fica de fora");
    assert.ok(entry.dia, "dia BRT presente");
    assert.ok(entry.asOf, "asOf presente quando count > 0");
  });

  it("#17098: só com --db, manifest e séries ficam ao lado dele, nunca no data/ real", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");
    const kitActiveHistoryPath = resolve(tmp, "data/metrics/kit-active-history.jsonl");

    await main(
      ["--db", dbPath, "--write"],
      {
        listAllBroadcasts: async () => [],
        readOnboardingExclusion: neutralOnboardingExclusion,
        fetchAudience: async () => ({ emails: [], descartadas: 0 }),
        getBroadcastStats: async () => makeStats(0),
        sleep: async () => {},
        listAllRosterSubscribers: async () => [makeKitSub(), makeKitSub({ id: 2, email_address: "inactive@example.com", state: "inactive" })],
      },
    );

    const lines = readFileSync(kitActiveHistoryPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "1 snapshot por execução --write");
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.count, 1, "só o subscriber 'active' conta — 'inactive' (DOI pendente) fica de fora");
    assert.ok(entry.dia, "dia BRT presente");
    assert.ok(entry.asOf, "asOf presente quando count > 0");
  });

  it("sem --write: dry-run NÃO grava kit-active-history.jsonl", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");
    const kitActiveHistoryPath = resolve(tmp, "data/metrics/kit-active-history.jsonl");

    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", kitActiveHistoryPath], {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => [makeKitSub()],
    });

    assert.equal(existsSyncSafe(kitActiveHistoryPath), false, "dry-run nunca escreve kit-active-history.jsonl");
  });

  it("re-execução com --write no mesmo processo APPEND uma 2ª linha em captura-log.jsonl (idempotente nos dados, não no log)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");
    const deps: KitIngestDeps = {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => [makeKitSub()],
    };

    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", resolve(tmp, "data/metrics/kit-active-history.jsonl"), "--write"], deps);
    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", resolve(tmp, "data/metrics/kit-active-history.jsonl"), "--write"], deps);

    const db = openDiariaSubscribersDb(dbPath);
    assert.equal(getStoreCounts(db).subscriptions, 1, "subscription não duplica na 2ª rodada");
    db.close();

    const lines = readFileSync(capturaLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 2, "captura-log ganha 1 linha POR EXECUÇÃO, mesmo sem nada novo pra gravar");
    const secondEntry = JSON.parse(lines[1]);
    assert.equal(secondEntry.novos_gravados, 0, "2ª rodada: o cadastro já era conhecido, 0 eventos NOVOS");
  });

  it("abortar (exit 1) quando detecta cópia de conflito do OneDrive no diretório do captura-log", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-conflict-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const metricsDir = resolve(tmp, "data/metrics");
    mkdirSync(metricsDir, { recursive: true });
    const capturaLogPath = resolve(metricsDir, "captura-log.jsonl");
    writeFileSync(resolve(metricsDir, "captura-log-Neo.jsonl"), "");

    let calledRoster = false;
    const originalExit = process.exitCode;
    await main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--write"], {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => {
        calledRoster = true;
        return [makeKitSub()];
      },
    });
    assert.equal(process.exitCode, 1);
    assert.equal(calledRoster, false, "guard de conflito roda ANTES de listar o roster");
    process.exitCode = originalExit;
  });

  it("cópia .conflictN do captura-log aborta a escrita do roster (#17687)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-conflictn-"));
    const metricsDir = resolve(tmp, "data/metrics");
    mkdirSync(metricsDir, { recursive: true });
    writeFileSync(resolve(metricsDir, "captura-log.jsonl.conflict1"), "");

    let calledRoster = false;
    const originalExit = process.exitCode;
    await main(
      [
        "--db", resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db"),
        "--manifest", resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json"),
        "--captura-log", resolve(metricsDir, "captura-log.jsonl"),
        "--write",
      ],
      {
        listAllBroadcasts: async () => [],
        readOnboardingExclusion: neutralOnboardingExclusion,
        fetchAudience: async () => ({ emails: [], descartadas: 0 }),
        getBroadcastStats: async () => makeStats(0),
        sleep: async () => {},
        listAllRosterSubscribers: async () => {
          calledRoster = true;
          return [makeKitSub()];
        },
      },
    );
    assert.equal(process.exitCode, 1);
    assert.equal(calledRoster, false);
    process.exitCode = originalExit;
  });

  it("#7478-7481: falha em listAllRosterSubscribers ainda grava 1 linha de FALHA (exit:1) em captura-log.jsonl antes de propagar o erro", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-fail-list-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");

    await assert.rejects(
      main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--write"], {
        listAllBroadcasts: async () => [],
        readOnboardingExclusion: neutralOnboardingExclusion,
        fetchAudience: async () => ({ emails: [], descartadas: 0 }),
        getBroadcastStats: async () => makeStats(0),
        sleep: async () => {},
        listAllRosterSubscribers: async () => {
          throw new Error("Kit API: 500 Internal Server Error");
        },
      }),
      /Kit API: 500/,
    );

    const lines = readFileSync(capturaLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "a execução RODOU e falhou — precisa de 1 linha provando isso (docstring de captura-log.ts)");
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.exit, 1);
    assert.equal(entry.total_retornado_api, 0);
    assert.equal(entry.novos_gravados, 0);
  });

  it("#7478-7481: falha em ingestKitRoster (depois de já ter o roster) também grava 1 linha de FALHA (exit:1) antes de propagar o erro", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-fail-ingest-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");

    await assert.rejects(
      main(["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--write"], {
        listAllBroadcasts: async () => [],
        readOnboardingExclusion: neutralOnboardingExclusion,
        fetchAudience: async () => ({ emails: [], descartadas: 0 }),
        getBroadcastStats: async () => makeStats(0),
        sleep: async () => {},
        // subscriber malformado (sem email_address) faz `ingestKitRoster`
        // lançar DEPOIS que o roster já foi listado com sucesso — 2º ponto
        // de falha coberto pelo catch interno do bloco `shouldWriteRoster`.
        listAllRosterSubscribers: async () => [makeKitSub({ email_address: undefined as unknown as string })],
      }),
    );

    const lines = readFileSync(capturaLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "a execução RODOU (listou o roster) e falhou na ingestão — precisa de 1 linha provando isso");
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.exit, 1);
    assert.equal(entry.total_retornado_api, 1, "o roster JÁ tinha sido listado quando a ingestão falhou");
  });

  it("#8918 review: falha SÓ no piggyback de kit-active-history (depois do roster já gravado com sucesso) NÃO duplica a linha em captura-log.jsonl", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-fail-piggyback-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");
    const capturaLogPath = resolve(tmp, "data/metrics/captura-log.jsonl");
    // Um ARQUIVO (não diretório) no lugar de kit-active-history.jsonl faz o
    // `mkdirSync(kitActiveHistoryDir, { recursive: true })` do piggyback
    // lançar (ENOTDIR) DEPOIS que `ingestKitRoster` e o append de sucesso
    // (exit:0) já rodaram — exatamente o caminho que produzia o double-log
    // apontado no review da PR #8918.
    const kitActiveHistoryDir = resolve(tmp, "data/metrics/kit-active-history-as-a-dir");
    mkdirSync(resolve(tmp, "data/metrics"), { recursive: true });
    writeFileSync(kitActiveHistoryDir, ""); // arquivo no lugar do diretório esperado
    const kitActiveHistoryPath = resolve(kitActiveHistoryDir, "kit-active-history.jsonl");

    await assert.rejects(
      main(
        ["--db", dbPath, "--manifest", manifestPath, "--captura-log", capturaLogPath, "--kit-active-history", kitActiveHistoryPath, "--write"],
        {
          listAllBroadcasts: async () => [],
          readOnboardingExclusion: neutralOnboardingExclusion,
          fetchAudience: async () => ({ emails: [], descartadas: 0 }),
          getBroadcastStats: async () => makeStats(0),
          sleep: async () => {},
          listAllRosterSubscribers: async () => [makeKitSub()],
        },
      ),
    );

    const lines = readFileSync(capturaLogPath, "utf8").trim().split("\n");
    assert.equal(lines.length, 1, "roster foi ingerido com sucesso — só 1 linha (exit:0), nunca uma 2ª linha exit:1 por cima");
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.exit, 0, "a linha registrada é a de SUCESSO do roster, não sobrescrita/duplicada pela falha do piggyback");
    assert.equal(entry.novos_gravados, 1, "contagem real do roster preservada — não zerada pelo catch do piggyback");
  });

  it("--skip-roster pula o Passo 1 inteiro — nem lista o roster (útil pra testar só o Passo 2 sem pagar a chamada de rede)", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-roster-skip-"));
    mkdirSync(resolve(tmp, "data"), { recursive: true });
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const manifestPath = resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json");

    let calledRoster = false;
    await main(["--db", dbPath, "--manifest", manifestPath, "--skip-roster"], {
      listAllBroadcasts: async () => [],
      readOnboardingExclusion: neutralOnboardingExclusion,
      fetchAudience: async () => ({ emails: [], descartadas: 0 }),
      getBroadcastStats: async () => makeStats(0),
      sleep: async () => {},
      listAllRosterSubscribers: async () => {
        calledRoster = true;
        return [makeKitSub()];
      },
    });
    assert.equal(calledRoster, false);
  });
});

describe("main() — evento confirm a partir dos snapshots de estado (#11846)", () => {
  function seedSnapshots(tmp: string): string {
    const root = resolve(tmp, "data/subscriber-state-snapshots/kit");
    const days: Record<string, string> = { "2026-11-01": "inactive", "2026-11-02": "active" };
    for (const [date, state] of Object.entries(days)) {
      mkdirSync(resolve(root, date), { recursive: true });
      writeFileSync(resolve(root, date, "subscribers.jsonl"), JSON.stringify({ id: 1, state, created_at: "2026-10-30T10:00:00.000Z" }) + "\n");
    }
    return root;
  }
  const deps = (): KitIngestDeps => ({
    listAllBroadcasts: async () => [],
    readOnboardingExclusion: neutralOnboardingExclusion,
    fetchAudience: async () => ({ emails: [], descartadas: 0 }),
    getBroadcastStats: async () => makeStats(0),
    sleep: async () => {},
    listAllRosterSubscribers: async () => [makeKitSub()],
  });

  it("com --write: lê os snapshots do data/ padrão e grava confirm no dia da transição", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-confirm-"));
    seedSnapshots(tmp);
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    const argv = [
      "--db", dbPath,
      "--manifest", resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json"),
      "--captura-log", resolve(tmp, "data/metrics/captura-log.jsonl"),
      "--kit-active-history", resolve(tmp, "data/metrics/kit-active-history.jsonl"),
      "--write",
    ];
    await main(argv, deps());
    await main(argv, deps()); // idempotente

    const db = openDiariaSubscribersDb(dbPath);
    const id = findSubscriberIdByAlias(db, "kit", "1", "roster@example.com");
    const confirms = getSubscriberTimeline(db, id!).filter((e) => e.type === "confirm");
    db.close();
    assert.equal(confirms.length, 1);
    assert.equal(confirms[0].ts, "2026-11-02T12:00:00.000Z");
  });

  it("sem --write: não grava confirm", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "diaria-kit-confirm-dry-"));
    seedSnapshots(tmp);
    const dbPath = resolve(tmp, "data/diaria-subscribers/diaria-subscribers.db");
    await main(["--db", dbPath, "--manifest", resolve(tmp, "data/diaria-subscribers/kit-ingest-manifest.json")], deps());
    const db = openDiariaSubscribersDb(dbPath);
    const id = findSubscriberIdByAlias(db, "kit", "1", "roster@example.com");
    const confirms = id === null ? [] : getSubscriberTimeline(db, id).filter((e) => e.type === "confirm");
    db.close();
    assert.equal(confirms.length, 0);
  });
});

function existsSyncSafe(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}
