/**
 * test/reinscricao-apos-saida-15827-16442.test.ts (#15827, #16442)
 *
 * Confirmação no Kit ANTES da saída na Brevo, DEPOIS e sem data, nos três
 * consumidores do mesmo helper. `activate` vem do webhook do Kit
 * (`kit-webhook-events-contract.ts`); `created_at`/`state`/`fields` de
 * https://developers.kit.com/api-reference/subscribers/get-a-subscriber;
 * `statistics` de https://developers.brevo.com/reference/get-contact-info
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitOwnSignupFromStore } from "../scripts/lib/reinscricao-apos-saida.ts";
import { syncTransactionalUnsubs, type UnsubSyncDeps } from "../scripts/sync-brevo-transactional-unsubs-to-kit.ts";
import { runEvaluation, splitBlacklistEvents, type BrevoContactStatistics } from "../scripts/evaluate-brevo-diaria.ts";
import { productionOptOutDeps } from "../scripts/sync-kit-sem-abertura-to-brevo.ts";
import { openDiariaSubscribersDb, recordEvent, upsertAttribute, upsertSubscription } from "../scripts/lib/diaria-subscribers-db.ts";
import { resolveOrCreateBeehiivSubscriber } from "../scripts/lib/beehiiv-subscribers-ingest.ts";
import { findContact, type BrevoDiariaContact } from "../scripts/lib/brevo-diaria-store.ts";

const BEFORE = "2026-08-01T00:00:00.000Z";
const EXIT = "2026-09-01T00:00:00.000Z";
const AFTER = "2026-11-01T00:00:00.000Z";
const kit = (created_at: string, extra: { state?: string; origem?: string } = {}) => ({
  id: 42,
  email_address: "a@example.com",
  state: extra.state ?? "active",
  created_at,
  fields: { origem_cadastro: extra.origem ?? "" } as Record<string, string>,
});
const none = async () => [] as string[];
const noSignup = async () => "nenhuma" as const;
const confirmou = async (at: number | null, k: ReturnType<typeof kit>, a: () => Promise<string[]>) =>
  (await conferirInscricaoAposSaida(at, k, a, noSignup)) === "confirmada";

describe("conferirInscricaoAposSaida", () => {
  const at = Date.parse(EXIT);
  it("cadastro ou activate anterior: não; posterior: sim", async () => {
    assert.equal(await confirmou(at, kit(BEFORE), none), false);
    assert.equal(await confirmou(at, kit(BEFORE), async () => [BEFORE]), false);
    assert.equal(await confirmou(at, kit(AFTER), none), true);
    assert.equal(await confirmou(at, kit(BEFORE), async () => [AFTER]), true);
  });

  it("sem data (saída, cadastro ou webhook) ou registro não ativo: a saída prevalece", async () => {
    assert.equal(await confirmou(null, kit(AFTER), async () => [AFTER]), false);
    assert.equal(await confirmou(NaN, kit(AFTER), none), false);
    assert.equal(await confirmou(at, kit("x"), async () => ["y"]), false);
    assert.equal(await confirmou(at, kit(AFTER, { state: "cancelled" }), async () => [AFTER]), false);
  });

  it("registro criado por automação não conta como confirmação, nem o activate da própria criação", async () => {
    for (const origem of ["beehiiv-sync", "brevo-diaria-score"]) {
      assert.equal(await confirmou(at, kit(AFTER, { origem }), async () => [AFTER]), false);
    }
    const later = "2026-12-01T00:00:00.000Z";
    assert.equal(await confirmou(at, kit(AFTER, { origem: "beehiiv-sync" }), async () => [later]), true);
  });

  it("falha na leitura dos webhooks propaga (não decide)", async () => {
    await assert.rejects(confirmou(at, kit(BEFORE), async () => { throw new Error("db"); }));
  });

  it("lê só os activate do assinante no store; store ausente lança", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reinscricao-"));
    try {
      const path = join(dir, "s.db");
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE kit_webhook_event (kit_subscriber_id TEXT, type TEXT, received_at TEXT)");
      const ins = db.prepare("INSERT INTO kit_webhook_event VALUES (?, ?, ?)");
      ins.run("42", "activate", AFTER);
      ins.run("42", "click", BEFORE);
      ins.run("43", "activate", BEFORE);
      db.close();
      assert.deepEqual(await kitActivationsFromStore(path)(42), [AFTER]);
      await assert.rejects(kitActivationsFromStore(join(dir, "nao-existe.db"))(42), /ausente/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("transacional Brevo → Kit preserva quem reconfirmou (#15827)", () => {
  async function run(activations: string[], blocks = [EXIT], ambigua = false) {
    const cancelled: number[] = [];
    const deps: UnsubSyncDeps = {
      listBlocks: async () => blocks.map((blockedAt) => ({ email: "a@example.com", blockedAt, senderEmail: "oi@diar.ia.br", reason: { code: "unsubscribedViaEmail" } })),
      getSubscriber: async (email) => ({ ...kit(ambigua ? AFTER : BEFORE, { origem: ambigua ? "beehiiv-sync" : "" }), email_address: email }),
      getReaders: async () => new Set(),
      unsubscribe: async (id) => { cancelled.push(id); },
      getState: async () => (cancelled.length ? "cancelled" : "active"),
      getActivations: async () => activations,
      getOwnSignup: ambigua ? async () => "ambigua" : noSignup,
    };
    const r = await syncTransactionalUnsubs({ push: true, senders: ["oi@diar.ia.br"], deps, log: () => {}, nowMs: Date.parse("2026-12-24T00:00:00Z") });
    return { r, cancelled };
  }

  it("activate posterior ao bloqueio preserva mesmo com created_at antigo", async () => {
    const { r, cancelled } = await run([AFTER]);
    assert.equal(r.preserved, 1);
    assert.deepEqual(cancelled, []);
  });

  it("activate anterior ou sem sinal: cancela", async () => {
    for (const activations of [[BEFORE], []]) assert.deepEqual((await run(activations)).cancelled, [42]);
  });

  it("registro de automação sem como saber da reinscrição: não cancela e conta como ambíguo", async () => {
    const { r, cancelled } = await run([], [EXIT], true);
    assert.equal(r.ambiguous, 1);
    assert.deepEqual(cancelled, []);
  });

  it("vale o ÚLTIMO pedido: confirmação entre dois pedidos não preserva", async () => {
    assert.deepEqual((await run(["2026-10-01T00:00:00Z"], [EXIT, AFTER])).cancelled, [42]);
  });
});

describe("kitOwnSignupFromStore: registro criado por automação depois da saída", () => {
  const COPIED = "2026-10-01T00:00:00.000Z";
  async function read(row: null | { ts: string; utm?: string; medium?: string; updated?: string; recreated?: boolean }) {
    const dir = mkdtempSync(join(tmpdir(), "own-signup-"));
    try {
      const path = join(dir, "s.db");
      const db = openDiariaSubscribersDb(path);
      if (row) {
        const id = resolveOrCreateBeehiivSubscriber(db, { externalId: "bh-1", email: "A@example.com" })!;
        upsertSubscription(db, id, "beehiiv", {
          status: "active", enteredAt: row.ts, exitedAt: null, source: null,
          utmSource: row.utm ?? null, utmMedium: row.medium ?? null,
        }, row.updated ?? AFTER);
        recordEvent(db, { subscriberId: id, platform: "beehiiv", type: "subscribe", externalEventId: "s1", ts: row.ts });
        if (row.recreated) upsertAttribute(db, id, "beehiiv", "origem_original", "{}", AFTER);
      }
      db.close();
      return await kitOwnSignupFromStore(path)("a@example.com", Date.parse(EXIT), Date.parse(COPIED));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const later = "2026-09-15T00:00:00.000Z";

  it("inscrição posterior com utm de funil é da pessoa; só anterior não é", async () => {
    assert.equal(await read({ ts: later, utm: "instagram" }), "propria");
    assert.equal(await read({ ts: BEFORE, utm: "instagram" }), "nenhuma");
  });

  it("o store não distingue: ambígua", async () => {
    assert.equal(await read(null), "ambigua");
    assert.equal(await read({ ts: later }), "ambigua");
    assert.equal(await read({ ts: later, utm: "brevo-diaria", medium: "reativacao-pending" }), "ambigua");
    assert.equal(await read({ ts: later, utm: "instagram", recreated: true }), "ambigua");
    assert.equal(await read({ ts: BEFORE, updated: BEFORE }), "ambigua");
  });

  it("store ausente lança", async () => {
    await assert.rejects(kitOwnSignupFromStore("/nao/existe.db")("a@example.com", 0, 0), /ausente/);
  });
});

describe("productionOptOutDeps: ligação de produção do 3c e do 3e", () => {
  it("lê Brevo, Kit e o store; só descadastra com releitura; main() usa a mesma fábrica", async () => {
    const dir = mkdtempSync(join(tmpdir(), "optout-deps-"));
    const orig = globalThis.fetch;
    const posts: string[] = [];
    let statistics: unknown = {};
    let createdAt = BEFORE;
    let cancelled = false;
    try {
      const path = join(dir, "s.db");
      openDiariaSubscribersDb(path).close();
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const res = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        if (!u.includes("api.kit.com")) return res({ emailBlacklisted: true, statistics });
        if (init?.method === "POST") { posts.push(u); cancelled = true; return res({}); }
        return res({ subscriber: { ...kit(createdAt, { state: cancelled ? "cancelled" : "active" }) } });
      }) as typeof fetch;
      const deps = productionOptOutDeps("br", "k", async () => {}, path);
      assert.equal(await deps.optOutStands("a@example.com", 42), false, "bloqueio sem pedido da pessoa");
      statistics = { complaints: [{ eventTime: EXIT }] };
      assert.equal(await deps.optOutStands("a@example.com", 42), true);
      createdAt = AFTER;
      assert.equal(await deps.optOutStands("a@example.com", 42), false);
      await deps.unsubscribeKit(42);
      assert.match(posts[0]!, /subscribers\/42\/unsubscribe/);
    } finally {
      globalThis.fetch = orig;
      rmSync(dir, { recursive: true, force: true });
    }
    for (const script of ["sync-kit-sem-abertura-to-brevo", "sync-kit-envio-brevo-orphans"]) {
      const src = readFileSync(new URL(`../scripts/${script}.ts`, import.meta.url), "utf8");
      assert.match(src.slice(src.indexOf("async function main(")), /\.\.\.productionOptOutDeps\(apiKey, /, script);
    }
  });
});

describe("splitBlacklistEvents", () => {
  it("separa pedido da pessoa de bloqueio técnico; pedido sem data não vira data", () => {
    const s = (o: unknown) => o as BrevoContactStatistics;
    assert.deepEqual(
      splitBlacklistEvents(s({ complaints: [{ eventTime: EXIT }], hardBounces: [{ eventTime: AFTER }] })),
      { opt_out_latest_at: EXIT, technical_block_latest_at: AFTER },
    );
    assert.deepEqual(
      splitBlacklistEvents(s({ unsubscriptions: { userUnsubscription: [{ eventTime: EXIT }, {}] } })),
      {},
    );
  });
});

describe("evaluate: kit-sem-abertura com pedido de saída anterior à movimentação (#16442)", () => {
  const ADDED_AT = "2026-10-10T00:00:00.000Z";
  async function evaluate(opts: {
    statistics: Record<string, unknown>;
    activations?: string[];
    createdAt?: string;
    origem?: string;
    ownSignup?: "propria" | "nenhuma" | "ambigua";
    blacklisted?: boolean;
    push?: boolean;
  }) {
    const writes: string[] = [];
    const orig = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      const res = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (u.includes("api.kit.com")) {
        if (method !== "GET") throw new Error(`escrita inesperada ${u}`);
        return res({ subscriber: { ...kit(opts.createdAt ?? BEFORE, { origem: opts.origem }), email_address: "m@x.com" } });
      }
      if (method !== "GET") { writes.push("brevo"); return res({}); }
      return res({ emailBlacklisted: opts.blacklisted ?? true, listIds: [7], statistics: { messagesSent: [], opened: [], ...opts.statistics } });
    }) as typeof fetch;
    try {
      const contact: BrevoDiariaContact = {
        email: "m@x.com", beehiiv_subscription_id: "kit-sem-abertura:42", status: "in_brevo",
        opens_count: 0, sends_count: 0, last_open_rate: null, added_at: ADDED_AT, last_evaluated_at: null,
      };
      let cancelled = false;
      const r = await runEvaluation({
        apoiadores: "sem-protecao", contacts: [contact], store: { contacts: [contact] }, push: opts.push ?? true,
        publicationId: "pub", beehiivApiKey: "b", brevoApiKey: "br", kitApiKey: "k", listId: 7, log: () => {},
        appendKitSemAberturaLog: () => {},
        readKitActivations: async () => opts.activations ?? [],
        readKitOwnSignup: async () => opts.ownSignup ?? "nenhuma",
        unsubscribeKitSemAberturaDeps: {
          unsubscribe: async (id) => { writes.push(`unsubscribe:${id}`); cancelled = true; },
          getState: async () => (cancelled ? "cancelled" : "active"),
        },
        kitEnvioBrevoTagDeps: {
          findTagId: async () => 555,
          untag: async (_t, id) => { writes.push(`untag:${id}`); },
          listTags: async () => [],
        },
      });
      return { r, writes, saved: findContact(r.store, "m@x.com")! };
    } finally {
      globalThis.fetch = orig;
    }
  }
  const unsub = (eventTime?: string) => ({ unsubscriptions: { userUnsubscription: [{ campaignId: 9, eventTime }] } });

  for (const blacklisted of [true, false]) {
    it(`sem confirmação posterior: sai nas duas bases (emailBlacklisted=${blacklisted})`, async () => {
      for (const statistics of [unsub(EXIT), { complaints: [{ campaignId: 9, eventTime: EXIT }] }]) {
        const { r, writes, saved } = await evaluate({ statistics, blacklisted, activations: [BEFORE] });
        assert.ok(writes.includes("unsubscribe:42"));
        assert.ok(!writes.includes("untag:42"));
        assert.notEqual(saved.status, "in_brevo");
        assert.equal(r.unsubscribedNative + r.complainedNative, 1);
      }
    });
  }

  it("pedido sem data: a saída prevalece mesmo com cadastro recente", async () => {
    const { writes } = await evaluate({ statistics: unsub(), createdAt: AFTER, activations: [AFTER] });
    assert.ok(writes.includes("unsubscribe:42"));
  });

  it("confirmou depois: movimentação desfeita, sem descadastro", async () => {
    const { r, writes, saved } = await evaluate({ statistics: unsub(EXIT), activations: [AFTER] });
    assert.ok(writes.includes("untag:42"));
    assert.ok(!writes.includes("unsubscribe:42"));
    assert.equal(saved.status, "converted_to_kit");
    assert.equal(r.kitSemAberturaBlacklistReverted, 1);
  });

  it("confirmou depois, mas há bloqueio técnico posterior à entrada: sai como antes", async () => {
    const { r, writes } = await evaluate({
      statistics: { ...unsub(EXIT), hardBounces: [{ campaignId: 1, eventTime: AFTER }] },
      activations: ["2026-09-15T00:00:00Z"],
    });
    assert.ok(writes.includes("unsubscribe:42"));
    assert.equal(r.bouncedNative, 1);
  });

  it("registro de automação após a saída: inscrição própria preserva, ambígua não escreve", async () => {
    const base = { statistics: unsub(EXIT), origem: "beehiiv-sync", createdAt: AFTER };
    assert.ok((await evaluate(base)).writes.includes("unsubscribe:42"));
    assert.ok((await evaluate({ ...base, ownSignup: "propria" })).writes.includes("untag:42"));
    const { r, writes, saved } = await evaluate({ ...base, ownSignup: "ambigua" });
    assert.deepEqual(writes, []);
    assert.equal(saved.status, "in_brevo");
    assert.equal(r.kitSemAberturaOptOutAmbiguous, 1);
  });

  it("dry-run: conta a saída e não escreve", async () => {
    const { r, writes } = await evaluate({ statistics: unsub(EXIT), push: false });
    assert.equal(r.unsubscribedNative, 1);
    assert.deepEqual(writes, []);
  });
});
