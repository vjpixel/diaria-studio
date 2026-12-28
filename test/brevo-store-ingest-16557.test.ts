/**
 * test/brevo-store-ingest-16557.test.ts (#16557)
 *
 * Ingest diário da Brevo diária depois de meses parado, e frescor no Studio.
 *
 * Formatos de resposta:
 * - `GET /v3/contacts/{id}` (`email`, `listIds`, `emailBlacklisted`,
 *   `statistics`; `startDate`/`endDate`; default de 90 dias; 404):
 *   https://developers.brevo.com/reference/get-contact-info
 * - teto de 90 dias da janela: https://developers.brevo.com/reference/get-contact-stats
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkpointPathForAccount,
  coveredSince,
  failuresDeserveAlarm,
  ingestAccount,
  main,
  olderStatsWindows,
  OUT_OF_LIST_RECHECK_MAX,
  type StatsWindow,
} from "../scripts/diaria-subscribers-ingest-brevo.ts";
import {
  ensureSubscriber,
  findSubscriberIdsByEmail,
  getSubscriptionsForSubscriber,
  openDiariaSubscribersDb,
  upsertSubscription,
} from "../scripts/lib/diaria-subscribers-db.ts";
import { appendForgetRequest } from "../scripts/lib/lgpd-forget-ledger.ts";
import {
  buildAcquisitionCohortData,
  buildApoiadorCohortData,
  buildSubscribersCohortData,
  getIngestFreshness,
  searchSubscribersByEmail,
} from "../scripts/studio-ui/studio-subscribers.ts";
import { registrosFromStore } from "../scripts/lib/metrics/acquisition-store-deps.ts";
import { buildCacCompatibleSubscribersFromStore } from "../scripts/lib/leitor-store.ts";
import { loadFunnelInputFromStore } from "../scripts/lib/metrics/channel-cohort-funnel-store.ts";
import { applyOrigemOverride } from "../scripts/lib/cac.ts";
import { SCHEDULED_TASKS } from "../scripts/lib/scheduled-tasks.ts";

const NOW = new Date("2026-12-23T12:00:00.000Z");
const LIST = 7;

function makeStore() {
  const root = mkdtempSync(join(tmpdir(), "brevo-16557-"));
  const dir = join(root, "data", "diaria-subscribers");
  mkdirSync(dir, { recursive: true });
  return { root, dir, dbPath: join(dir, "diaria-subscribers.db") };
}

type Db = ReturnType<typeof openDiariaSubscribersDb>;

function seed(db: Db, id: number | string, email: string, platform: "brevo_diaria" | "kit" | "beehiiv", updatedAt: string): number {
  const sub = ensureSubscriber(db, platform, String(id), email, updatedAt);
  upsertSubscription(db, sub, platform, { status: "active", enteredAt: null, exitedAt: null, source: null }, updatedAt);
  return sub;
}

const statusOf = (db: Db, email: string): string | null | undefined =>
  getSubscriptionsForSubscriber(db, findSubscriberIdsByEmail(db, email)[0]).find((s) => s.platform === "brevo_diaria")?.status;

async function withListing<T>(ids: number[], fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    assert.match(String(url), /\/contacts\/lists\/7\/contacts\?/);
    return new Response(JSON.stringify({ contacts: ids.map((id) => ({ id })) }), { status: 200 });
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

describe("janelas de estatística", () => {
  it("lacuna menor que 90 dias não pede janela extra", () => {
    assert.deepEqual(olderStatsWindows("2026-12-01T00:00:00Z", NOW), []);
    assert.deepEqual(olderStatsWindows(null, NOW), []);
  });

  it("desde 05/09: pede o trecho anterior à janela default", () => {
    assert.deepEqual(olderStatsWindows("2026-09-05T10:00:00Z", NOW), [{ startDate: "2026-09-04", endDate: "2026-09-25" }]);
  });

  it("lacuna de um ano: janelas de no máximo 90 dias, contíguas", () => {
    const w = olderStatsWindows("2025-12-23T00:00:00Z", NOW);
    assert.ok(w.length >= 3);
    for (const [i, x] of w.entries()) {
      assert.ok(Date.parse(x.endDate) - Date.parse(x.startDate) <= 90 * 86_400_000);
      if (i > 0) assert.equal(x.startDate, w[i - 1].endDate);
    }
  });

  it("manifest parcial carrega covered_until; sem registro vale o último evento", () => {
    const entry = { id: "brevo_diaria", fetched_at: "2026-12-20T00:00:00Z" };
    assert.equal(coveredSince({ ...entry, status: "partial", covered_until: "2026-09-05" }, "2026-12-19"), "2026-09-05");
    assert.equal(coveredSince({ ...entry, status: "ok" }, "2026-09-04"), "2026-12-20T00:00:00Z");
    assert.equal(coveredSince({ ...entry, status: "partial" }, "2026-09-04"), "2026-09-04");
  });
});

describe("ingestAccount depois de meses parado", () => {
  it("quem saiu da lista é consultado por id e deixa de aparecer como active", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const old = "2026-09-05T10:00:00.000Z";
    seed(db, 1, "fica@example.com", "brevo_diaria", old);
    seed(db, 2, "saiu@example.com", "brevo_diaria", old);
    seed(db, 3, "descadastrou@example.com", "brevo_diaria", old);
    seed(db, 4, "apagado@example.com", "brevo_diaria", old);
    const contacts: Record<number, Record<string, unknown> | null> = {
      1: { email: "fica@example.com", listIds: [LIST] },
      2: { email: "saiu@example.com", listIds: [8] },
      3: { email: "descadastrou@example.com", listIds: [], emailBlacklisted: true },
      4: null,
    };
    const result = await withListing([1], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        deps: { fetchContact: async (_k, id) => contacts[id] },
      }),
    );
    assert.equal(result.contactsOutOfList, 3);
    assert.equal(statusOf(db, "fica@example.com"), "active");
    assert.equal(statusOf(db, "saiu@example.com"), "fora_da_lista");
    assert.equal(statusOf(db, "descadastrou@example.com"), "unsubscribed");
    assert.equal(statusOf(db, "apagado@example.com"), "fora_da_lista");
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("checkpoint vencido (ou no formato antigo) é descartado: ninguém é pulado", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    writeFileSync(
      checkpointPathForAccount(dbPath, "brevo_diaria", LIST),
      JSON.stringify({ listingComplete: true, ids: [{ id: 1, email: "a@example.com" }], doneIds: [1] }),
    );
    const fetched: number[] = [];
    await withListing([1, 2], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        deps: { fetchContact: async (_k, id) => (fetched.push(id), { email: `c${id}@example.com`, listIds: [LIST] }) },
      }),
    );
    assert.deepEqual(fetched.sort(), [1, 2]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("lacuna longa: busca a janela antiga e a default, sem duplicar evento", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const seen: Array<StatsWindow | undefined> = [];
    const open = (at: string) => ({ campaignId: 1, eventTime: at });
    const result = await withListing([1], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        since: "2026-09-05T10:00:00Z",
        deps: {
          fetchContact: async (_k, _id, window) => {
            seen.push(window);
            const opened = window ? [open("2026-09-10T10:00:00Z")] : [open("2026-12-14T10:00:00Z")];
            return { email: "a@example.com", listIds: [LIST], statistics: { opened } };
          },
        },
      }),
    );
    assert.deepEqual(seen, [{ startDate: "2026-09-04", endDate: "2026-09-25" }, undefined]);
    assert.equal(result.eventsNew, 2);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("quem pediu exclusão não reaparece no store", async () => {
    const { root, dbPath } = makeStore();
    const ledger = join(root, "lgpd", "forget-ledger.jsonl");
    const saved = { path: process.env.LGPD_FORGET_LEDGER_PATH, key: process.env.LGPD_FORGET_KEY };
    process.env.LGPD_FORGET_LEDGER_PATH = ledger;
    process.env.LGPD_FORGET_KEY = "chave-de-teste";
    try {
      appendForgetRequest(ledger, "excluido@example.com", "chave-de-teste", NOW.toISOString(), "teste");
      const db = openDiariaSubscribersDb(dbPath);
      await withListing([1], () =>
        ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
          now: NOW,
          deps: { fetchContact: async () => ({ email: "excluido@example.com", listIds: [LIST], attributes: { NOME: "x" } }) },
        }),
      );
      assert.equal(findSubscriberIdsByEmail(db, "excluido@example.com").length, 0);
      db.close();
    } finally {
      if (saved.path === undefined) delete process.env.LGPD_FORGET_LEDGER_PATH;
      else process.env.LGPD_FORGET_LEDGER_PATH = saved.path;
      if (saved.key === undefined) delete process.env.LGPD_FORGET_KEY;
      else process.env.LGPD_FORGET_KEY = saved.key;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("main", () => {
  it("falha da Brevo sai 1, guarda covered_until e não deixa cópia de trabalho", async () => {
    const { root, dir, dbPath } = makeStore();
    const manifestPath = join(dir, "brevo-ingest-manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({ generated_at: "x", entries: [{ id: "brevo_diaria", status: "ok", fetched_at: "2026-09-05T10:00:00.000Z" }] }),
    );
    const orig = { fetch: globalThis.fetch, key: process.env.BREVO_DIARIA_API_KEY, exit: process.exitCode };
    process.env.BREVO_DIARIA_API_KEY = "fake";
    globalThis.fetch = (async () => new Response("{}", { status: 400 })) as typeof fetch;
    try {
      await main(["--db", dbPath, "--manifest", manifestPath], { loadEnv: () => {} });
      assert.equal(process.exitCode, 1);
      const entry = JSON.parse(readFileSync(manifestPath, "utf8")).entries[0];
      assert.equal(entry.status, "partial");
      assert.equal(entry.covered_until, "2026-09-05T10:00:00.000Z");
      assert.ok(existsSync(dbPath));
      assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith("~")), []);
    } finally {
      globalThis.fetch = orig.fetch;
      process.exitCode = orig.exit;
      if (orig.key === undefined) delete process.env.BREVO_DIARIA_API_KEY;
      else process.env.BREVO_DIARIA_API_KEY = orig.key;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a task do Kit roda a Brevo depois do Kit, como último ingest, sem bestEffort", () => {
    const task = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Kit-Roster-Ingest")!;
    // #16533: depois dos ingests só vem o passo dos públicos da Meta, que lê o store.
    assert.deepEqual(
      task.steps.map((s) => s.key),
      ["ingest", "webhooks", "ingest-brevo", "meta-publicos"],
    );
    const brevo = task.steps.find((s) => s.key === "ingest-brevo")!;
    assert.equal(brevo.script, "scripts/diaria-subscribers-ingest-brevo.ts");
    assert.equal(brevo.bestEffort, undefined);
  });
});

describe("Studio: frescor por plataforma", () => {
  it("plataforma com ingest antigo aparece defasada; Beehiiv é arquivo, não alarme", () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    seed(db, 1, "a@example.com", "brevo_diaria", "2026-09-05T10:00:00.000Z");
    seed(db, 2, "a@example.com", "kit", "2026-12-23T07:25:00.000Z");
    seed(db, 3, "a@example.com", "beehiiv", "2026-09-01T00:00:00.000Z");
    db.close();

    const search = searchSubscribersByEmail(root, "a@example.com", { now: NOW });
    const byPlatform = new Map(search.ingest.map((i) => [i.platform, i]));
    assert.equal(byPlatform.get("brevo_diaria")!.stale, true);
    assert.equal(byPlatform.get("brevo_diaria")!.lastIngestAt, "2026-09-05T10:00:00.000Z");
    assert.equal(byPlatform.get("kit")!.stale, false);
    assert.equal(byPlatform.get("beehiiv")!.stale, false);
    assert.equal(byPlatform.get("beehiiv")!.archived, true);

    const cohort = buildSubscribersCohortData(root, { now: NOW });
    assert.equal(cohort.reactivation.stale, true);
    assert.equal(cohort.reactivation.lastIngestAt, "2026-09-05T10:00:00.000Z");
    rmSync(root, { recursive: true, force: true });
  });

  it("quem saiu da lista sem descadastrar segue na contagem de reativados", () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const sub = seed(db, 1, "a@example.com", "kit", NOW.toISOString());
    db.prepare("INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, 'brevo_diaria', '9', 'a@example.com', ?)").run(sub, NOW.toISOString());
    upsertSubscription(db, sub, "brevo_diaria", { status: "fora_da_lista", enteredAt: null, exitedAt: null, source: null }, NOW.toISOString());
    db.close();
    const cohort = buildSubscribersCohortData(root, { now: NOW });
    assert.equal(cohort.reactivation.count, 1);
    assert.equal(cohort.reactivation.stale, false);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("Brevo diária não é cadastro (correção da revisão)", () => {
  const janela = { de: "2026-12-01", ate: "2026-12-31", granularidade: "dia" as const, fuso: "BRT" as const };
  const put = (db: Db, sub: number, platform: "brevo_diaria" | "kit", enteredAt: string) =>
    upsertSubscription(db, sub, platform, { status: "active", enteredAt, exitedAt: null, source: null }, NOW.toISOString());

  it("createdAt na Brevo não vira cadastro novo nem adianta a data de quem já era leitor", () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const reader = ensureSubscriber(db, "kit", "1", "leitor@example.com", NOW.toISOString());
    db.prepare("INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, 'brevo_diaria', '2', 'leitor@example.com', ?)").run(reader, NOW.toISOString());
    put(db, reader, "brevo_diaria", "2026-12-10T12:00:00Z");
    put(db, reader, "kit", "2026-12-20T12:00:00Z");
    const only = ensureSubscriber(db, "brevo_diaria", "3", "sobrebrevo@example.com", NOW.toISOString());
    put(db, only, "brevo_diaria", "2026-12-11T12:00:00Z");

    assert.deepEqual(registrosFromStore(db, janela).map((r) => [r.email, r.dia]), [["leitor@example.com", "2026-12-20"]]);
    const cac = new Map(buildCacCompatibleSubscribersFromStore(db).map((r) => [r.email, r.created]));
    assert.equal(cac.get("leitor@example.com"), Date.parse("2026-12-20T12:00:00Z") / 1000);
    assert.equal(cac.get("sobrebrevo@example.com"), 0);
    const funnel = loadFunnelInputFromStore(db).people.map((p) => p.enteredAt).sort();
    assert.deepEqual(funnel, ["2026-12-20T12:00:00Z", null]);
    db.close();
    const cohort = buildAcquisitionCohortData(root);
    assert.deepEqual(cohort.rows.map((r) => [r.day, r.total]), [["2026-12-20", 1]]);
    assert.equal(cohort.subscribersWithoutEnteredAt, 1);
    const apoiadores = buildApoiadorCohortData(root, { apoioContacts: [], apoioEnv: { campaign: "diaria" }, now: NOW });
    assert.deepEqual(apoiadores.rows.map((r) => r.day), ["2026-12-20"]);
    assert.equal(apoiadores.subscribersWithoutEnteredAt, 1);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("corte do relatório de CAC e canal por origem", () => {
  it("só na Brevo desde 11/12 fica fora de um corte em 01/10; leitor visto antes do corte fica", () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const at = (enteredAt: string) => ({ status: "active", enteredAt, exitedAt: null, source: null });
    const only = ensureSubscriber(db, "brevo_diaria", "1", "sobrebrevo@example.com", NOW.toISOString());
    upsertSubscription(db, only, "brevo_diaria", at("2026-12-11T12:00:00Z"), NOW.toISOString());
    const reader = ensureSubscriber(db, "kit", "2", "leitor@example.com", NOW.toISOString());
    upsertSubscription(db, reader, "kit", at("2026-12-20T12:00:00Z"), NOW.toISOString());
    upsertSubscription(db, reader, "brevo_diaria", at("2026-09-10T12:00:00Z"), NOW.toISOString());
    const cut = buildCacCompatibleSubscribersFromStore(db, undefined, { eventsBeforeMs: Date.parse("2026-10-01T00:00:00Z") });
    assert.deepEqual(cut.map((r) => r.email), ["leitor@example.com"]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("applyOrigemOverride não dá canal a quem está sem data de cadastro", () => {
    const sub = { email: "a@example.com", status: "active", utm_source: "brevo_list:7", utm_medium: "", utm_campaign: "", referring_site: "" };
    const index = new Map([["a@example.com", { utm_source: "google-ads", referring_site: "" }]]);
    const run = (created: number) => applyOrigemOverride([{ ...sub, created }], index)[0].utm_source;
    assert.equal(run(0), "brevo_list:7");
    assert.equal(run(1_765_000_000), "google-ads");
  });
});

describe("teto, commit e aviso do Kit", () => {
  it(`reconsulta no máximo ${OUT_OF_LIST_RECHECK_MAX} por rodada, os mais antigos primeiro`, async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    for (let id = 1; id <= OUT_OF_LIST_RECHECK_MAX + 1; id++) {
      const at = new Date(Date.parse("2026-11-01T00:00:00Z") + id * 60_000).toISOString();
      const s = seed(db, id, `c${id}@example.com`, "brevo_diaria", at);
      upsertSubscription(db, s, "brevo_diaria", { status: "fora_da_lista", enteredAt: null, exitedAt: null, source: null }, at);
    }
    const fetched: number[] = [];
    await withListing([], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        deps: { fetchContact: async (_k, id) => (fetched.push(id), null) },
      }),
    );
    assert.equal(OUT_OF_LIST_RECHECK_MAX, 200);
    assert.equal(fetched.length, 200);
    assert.ok(!fetched.includes(201));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("commit recusado não deixa ninguém marcado como feito", async () => {
    const { root, dir, dbPath } = makeStore();
    openDiariaSubscribersDb(dbPath).close();
    const orig = { fetch: globalThis.fetch, key: process.env.BREVO_DIARIA_API_KEY, exit: process.exitCode };
    process.env.BREVO_DIARIA_API_KEY = "fake";
    globalThis.fetch = (async (url: string) => {
      if (String(url).includes("/lists/")) return new Response(JSON.stringify({ contacts: [{ id: 1 }] }));
      // Outro escritor mexe no store definitivo durante a rodada.
      const other = openDiariaSubscribersDb(dbPath);
      seed(other, 99, "outro@example.com", "kit", NOW.toISOString());
      other.close();
      return new Response(JSON.stringify({ email: "a@example.com", listIds: [LIST] }));
    }) as typeof fetch;
    try {
      await assert.rejects(
        main(["--db", dbPath, "--manifest", join(dir, "brevo-ingest-manifest.json")], { loadEnv: () => {} }),
        /mudou durante a atualização/,
      );
      const checkpoint = checkpointPathForAccount(dbPath, "brevo_diaria", LIST);
      assert.deepEqual(JSON.parse(readFileSync(checkpoint, "utf8")).doneIds, []);
    } finally {
      globalThis.fetch = orig.fetch;
      process.exitCode = orig.exit;
      if (orig.key === undefined) delete process.env.BREVO_DIARIA_API_KEY;
      else process.env.BREVO_DIARIA_API_KEY = orig.key;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falha antiga do Kit que saiu da listagem não deixa o aviso para sempre", () => {
    const { root, dir, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const kit = (fetchedAt: string) => {
      writeFileSync(
        join(dir, "kit-ingest-manifest.json"),
        JSON.stringify({
          generated_at: "2026-12-23T07:25:00.000Z",
          entries: [{ id: "1", status: "partial", fetched_at: fetchedAt }],
        }),
      );
      return getIngestFreshness(db, NOW, dir).find((i) => i.platform === "kit")!.partial;
    };
    assert.equal(kit("2026-10-01T00:00:00.000Z"), false);
    assert.equal(kit("2026-12-23T07:26:00.000Z"), true);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("fora_da_lista continua consultado, com teto e sem reativar", () => {
  it("descadastro posterior entra; quem não voltou não vira active; recente espera", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const gone = (id: number, email: string, at: string) => {
      const sub = seed(db, id, email, "brevo_diaria", at);
      upsertSubscription(db, sub, "brevo_diaria", { status: "fora_da_lista", enteredAt: null, exitedAt: null, source: null }, at);
    };
    gone(2, "descadastrou@example.com", "2026-12-01T00:00:00.000Z");
    gone(3, "segue-fora@example.com", "2026-12-01T00:00:00.000Z");
    gone(4, "recente@example.com", "2026-12-22T00:00:00.000Z");
    const fetched: number[] = [];
    await withListing([], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        deps: {
          fetchContact: async (_k, id) => {
            fetched.push(id);
            return id === 2
              ? { email: "descadastrou@example.com", emailBlacklisted: true }
              : { email: "segue-fora@example.com" };
          },
        },
      }),
    );
    assert.deepEqual(fetched.sort(), [2, 3]);
    assert.equal(statusOf(db, "descadastrou@example.com"), "unsubscribed");
    assert.equal(statusOf(db, "segue-fora@example.com"), "fora_da_lista");
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("resposta sem e-mail também muda o status", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    seed(db, 1, "a@example.com", "brevo_diaria", NOW.toISOString());
    seed(db, 2, "b@example.com", "brevo_diaria", NOW.toISOString());
    await withListing([], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        deps: { fetchContact: async (_k, id) => (id === 1 ? { listIds: [] } : { emailBlacklisted: true }) },
      }),
    );
    assert.equal(statusOf(db, "a@example.com"), "fora_da_lista");
    assert.equal(statusOf(db, "b@example.com"), "unsubscribed");
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
});

describe("checkpoint, falha persistente e parcial", () => {
  it("\"feito\" só vai ao checkpoint depois do commit", async () => {
    const { root, dbPath } = makeStore();
    const db = openDiariaSubscribersDb(dbPath);
    const path = checkpointPathForAccount(dbPath, "brevo_diaria", LIST);
    let save: (() => void) | undefined;
    await withListing([1, 2], () =>
      ingestAccount(db, "fake", "brevo_diaria", LIST, dbPath, {
        now: NOW,
        afterCommit: (fn) => (save = fn),
        deps: {
          fetchContact: async (_k, id) => {
            if (id === 2) throw new Error("boom");
            return { email: "a@example.com", listIds: [LIST] };
          },
        },
      }),
    );
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).doneIds, []);
    save!();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).doneIds, [1]);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("falha isolada: avança a janela dos outros, guarda a do contato e para de alarmar na 3ª rodada", async () => {
    const { root, dir, dbPath } = makeStore();
    const manifestPath = join(dir, "brevo-ingest-manifest.json");
    const since = "2026-09-05T10:00:00.000Z";
    writeFileSync(manifestPath, JSON.stringify({ generated_at: "x", entries: [{ id: "brevo_diaria", status: "ok", fetched_at: since }] }));
    const orig = { fetch: globalThis.fetch, key: process.env.BREVO_DIARIA_API_KEY, exit: process.exitCode };
    process.env.BREVO_DIARIA_API_KEY = "fake";
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      const u = new URL(String(url));
      if (u.pathname.includes("/lists/")) return new Response(JSON.stringify({ contacts: [{ id: 1 }, { id: 2 }] }));
      calls.push(u.pathname + u.search);
      if (u.pathname.endsWith("/contacts/2")) return new Response("{}", { status: 400 });
      return new Response(JSON.stringify({ email: "a@example.com", listIds: [LIST] }));
    }) as typeof fetch;
    const codes: unknown[] = [];
    let entry;
    try {
      for (let run = 0; run < 3; run++) {
        calls.length = 0;
        process.exitCode = 0;
        rmSync(checkpointPathForAccount(dbPath, "brevo_diaria", LIST), { force: true });
        await main(["--db", dbPath, "--manifest", manifestPath], { loadEnv: () => {} });
        codes.push(process.exitCode);
        entry = JSON.parse(readFileSync(manifestPath, "utf8")).entries[0];
      }
    } finally {
      globalThis.fetch = orig.fetch;
      process.exitCode = orig.exit;
      if (orig.key === undefined) delete process.env.BREVO_DIARIA_API_KEY;
      else process.env.BREVO_DIARIA_API_KEY = orig.key;
    }
    assert.deepEqual(codes, [1, 1, 0]);
    assert.equal(entry.status, "partial");
    assert.deepEqual(entry.failures["2"], { since, runs: 3 });
    assert.ok(entry.covered_until > since);
    assert.equal(calls.filter((c) => c.startsWith("/v3/contacts/1?")).length, 0, "quem deu certo não repede janela antiga");
    assert.ok(calls.some((c) => c.startsWith("/v3/contacts/2?startDate=2026-09-04")), "quem falhou busca desde o próprio since");
    const db = openDiariaSubscribersDb(dbPath);
    seed(db, 9, "z@example.com", "brevo_diaria", NOW.toISOString());
    db.close();
    const ingest = searchSubscribersByEmail(root, "z@example.com", { now: NOW }).ingest;
    assert.equal(ingest.find((i) => i.platform === "brevo_diaria")!.partial, true);
    assert.equal(ingest.find((i) => i.platform === "kit")!.partial, false);
    assert.equal(buildSubscribersCohortData(root, { now: NOW }).reactivation.partial, true);
    rmSync(root, { recursive: true, force: true });
  });

  it("pane (muitas falhas ou nada processado) alarma sempre", () => {
    const old = { since: null, runs: 9 };
    assert.equal(failuresDeserveAlarm({ "1": old }, 10), false);
    assert.equal(failuresDeserveAlarm({ "1": old }, 0), true);
    assert.equal(failuresDeserveAlarm(Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [String(i), old])), 10), true);
  });
});
