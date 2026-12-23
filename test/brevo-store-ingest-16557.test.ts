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
  ingestAccount,
  main,
  olderStatsWindows,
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
import { buildSubscribersCohortData, searchSubscribersByEmail } from "../scripts/studio-ui/studio-subscribers.ts";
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
    const ledger = join(root, "forget-ledger.jsonl");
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

  it("a task do Kit roda a Brevo como último passo, sem bestEffort", () => {
    const task = SCHEDULED_TASKS.find((t) => t.name === "Diaria-Kit-Roster-Ingest")!;
    const last = task.steps.at(-1)!;
    assert.equal(last.script, "scripts/diaria-subscribers-ingest-brevo.ts");
    assert.equal(last.bestEffort, undefined);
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
