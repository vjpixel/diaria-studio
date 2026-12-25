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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { conferirInscricaoAposSaida, kitActivationsFromStore, kitCancellationsFromStore, registrarAmbiguo, parseMaxUnsubs, parseOnlyIds, capExceededMessage, MAX_UNSUBS_CEILING } from "../scripts/lib/reinscricao-apos-saida.ts";
import { syncTransactionalUnsubs, type UnsubSyncDeps } from "../scripts/sync-brevo-transactional-unsubs-to-kit.ts";
import { runEvaluation, splitBlacklistEvents, type BrevoContactStatistics } from "../scripts/evaluate-brevo-diaria.ts";
import { productionOptOutDeps } from "../scripts/sync-kit-sem-abertura-to-brevo.ts";
import { ensureSubscriber, KIT_WEBHOOK_INGEST_SOURCE, openDiariaSubscribersDb, recordEvent, recordIngestRun } from "../scripts/lib/diaria-subscribers-db.ts";
import { serializeSubscriberStateRecord } from "../scripts/lib/subscriber-state-snapshot.ts";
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
const noCancel = async () => [] as string[];
const confirmou = async (at: number | null, k: ReturnType<typeof kit>, a: () => Promise<string[]>) =>
  (await conferirInscricaoAposSaida(at, k, a, noCancel)) === "confirmada";

function bulkDir(root: string, file: string, ...records: object[]): string {
  const dir = join(root, "kit-frio");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), records.map((r) => JSON.stringify(r) + "\n").join(""));
  return dir;
}

describe("reativação em lote feita por nós e store (#16442, #11801)", () => {
  function fixture(fn: (dir: string, path: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "lotes-"));
    const path = join(dir, "s.db");
    const db = openDiariaSubscribersDb(path);
    const id = ensureSubscriber(db, "kit", "42", "a@example.com");
    recordEvent(db, {
      subscriberId: id, platform: "kit", type: "unsub",
      externalEventId: "a@example.com:unsub:cancelled:2026-09-02", ts: "2026-09-02T07:25:00.000Z",
    });
    // Segundo id do Kit fundido na mesma pessoa, sem cancelamento próprio.
    db.prepare("INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, 'kit', '43', 'b@example.com', ?)").run(id, BEFORE);
    db.close();
    return fn(dir, path).finally(() => rmSync(dir, { recursive: true, force: true }));
  }
  const conferir = (path: string, lotes: string, id = 42, email = "a@example.com", activations: string[] = []) =>
    conferirInscricaoAposSaida(
      Date.parse(EXIT), { ...kit(BEFORE), id, email_address: email }, async () => activations,
      kitCancellationsFromStore(path, join(path, "..", "snap"), lotes),
    );

  it("quem está num arquivo reativacao-*.jsonl (por e-mail ou id) é ambígua, nunca confirmada", () =>
    fixture(async (dir, path) => {
      const lotes = bulkDir(dir, "reativacao-pelo-form-261102.jsonl", { event: "verified", email: "A@Example.com" });
      assert.equal(await conferir(path, lotes), "ambigua");
      assert.equal(await conferir(path, lotes, 42, "a@example.com", [AFTER]), "ambigua");
      bulkDir(dir, "reativacao-pelo-form-261102.jsonl", { event: "verified", email: "z@example.com" });
      assert.equal(await conferir(path, lotes), "confirmada");
      bulkDir(dir, "reativacao-futura.jsonl", { event: "linked", kit_subscriber_id: 42 });
      assert.equal(await conferir(path, lotes), "ambigua");
    }));

  it("registro dos lotes ausente ou ilegível: a reativação é ambígua e nada lança", () =>
    fixture(async (dir, path) => {
      assert.equal(await conferir(path, join(dir, "nao-existe")), "ambigua");
      const lotes = bulkDir(dir, "reativacao-1.jsonl");
      writeFileSync(join(lotes, "reativacao-1.jsonl"), "{quebrado");
      assert.equal(await conferir(path, lotes), "ambigua");
    }));

  it("cancelamento de outro id do Kit fundido na mesma pessoa não conta", () =>
    fixture(async (dir, path) => {
      const lotes = bulkDir(dir, "reativacao-1.jsonl", { email: "z@example.com" });
      assert.equal(await conferir(path, lotes, 43, "b@example.com"), "nao_confirmada");
    }));

  it("ingestão de 25h (a de ontem, vista às 05:30) já não vale", async () => {
    const dir = mkdtempSync(join(tmpdir(), "idade-"));
    try {
      const path = join(dir, "s.db");
      const db = openDiariaSubscribersDb(path);
      const now = Date.parse(AFTER);
      recordIngestRun(db, KIT_WEBHOOK_INGEST_SOURCE, new Date(now - 25 * 3600_000).toISOString());
      db.close();
      await assert.rejects(kitActivationsFromStore(path, now)(42), /sem prova recente/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--max-unsubs: padrão 10, valor explícito, e ligado nos três CLIs", () => {
    assert.equal(parseMaxUnsubs([]), 10);
    assert.equal(parseMaxUnsubs(["--push", "--max-unsubs", "25"]), 25);
    assert.throws(() => parseMaxUnsubs(["--max-unsubs"]), /sem valor/);
    for (const [script, call] of [
      ["evaluate-brevo-diaria.ts", /syncTransactionalUnsubs\(\{[\s\S]*?\bmaxUnsubs,/],
      ["evaluate-brevo-diaria.ts", /registrarEAvisarAmbiguo\("evaluate", id, motivo\),[^\n]*\n\s*maxUnsubs,/],
      ["sync-kit-sem-abertura-to-brevo.ts", /\{ push, maxAdd, sendDay, maxUnsubs, onlyIds \}/],
      ["sync-kit-envio-brevo-orphans.ts", /runEnvioBrevoOrphanSweep\(cfg, \{ push, maxUnsubs, onlyIds \}/],
    ] as const) {
      const src = readFileSync(join(import.meta.dirname, "..", "scripts", script), "utf8");
      assert.match(src, /parseMaxUnsubs\(argv[,)]/, script);
      assert.match(src, /parseOnlyIds\(argv, /, script);
      assert.match(src, call, script);
    }
  });
});

describe("liberação por lista de ids (#16836)", () => {
  it("--max-unsubs tem teto superior", () => {
    assert.equal(parseMaxUnsubs(["--max-unsubs", String(MAX_UNSUBS_CEILING)]), MAX_UNSUBS_CEILING);
    for (const v of [String(MAX_UNSUBS_CEILING + 1), "1e3"]) {
      assert.throws(() => parseMaxUnsubs(["--max-unsubs", v]), /deve ser ≤ 100/);
    }
    assert.throws(() => parseMaxUnsubs(["--max-unsubs", "101"], ["only-ids-a", "only-ids-b"]), /use --only-ids-a ou --only-ids-b\)/);
  });

  it("parseOnlyIds: uma flag por teto; valor inválido ou flag de outro script lança", () => {
    const flags = ["only-ids-transacionais", "only-ids-kit-sem-abertura"] as const;
    assert.deepEqual(parseOnlyIds([], flags), {});
    assert.deepEqual(parseOnlyIds(["--only-ids-transacionais", "1,2"], flags), { "only-ids-transacionais": new Set([1, 2]) });
    for (const argv of [["--only-ids", "1"], ["--only-id=1"], ["--only-ids-transacionais"], ["--only-ids-transacionais", "1,"], ["--only-ids-transacionais", "1e3"], ["--only-ids-transacionais="]]) {
      assert.throws(() => parseOnlyIds(argv, flags), argv.join(" "));
    }
  });

  it("a mensagem do teto sugere os ids, não a quantidade", () => {
    const msg = capExceededMessage([7, 8], 1, "x.ts", "only-ids-transacionais");
    assert.match(msg, /--push --only-ids-transacionais 7,8`/);
    assert.ok(!msg.includes("--max-unsubs"));
  });
});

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

  it("activate exige ingestão recente, mesmo sem evento novo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "freshness-"));
    try {
      const path = join(dir, "s.db");
      const db = openDiariaSubscribersDb(path);
      const now = Date.parse(AFTER);
      await assert.rejects(kitActivationsFromStore(path, now)(42), /sem prova recente/);
      recordIngestRun(db, KIT_WEBHOOK_INGEST_SOURCE, new Date(now - 48 * 3600_000).toISOString());
      await assert.rejects(kitActivationsFromStore(path, now)(42), /sem prova recente/);
      recordIngestRun(db, KIT_WEBHOOK_INGEST_SOURCE, new Date(now - 3600_000).toISOString());
      db.close();
      assert.deepEqual(await kitActivationsFromStore(path, now)(42), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reativação no formato real: created_at antigo, sem activate, unsub no store ou nos snapshots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reativado-"));
    try {
      const path = join(dir, "s.db");
      const snapshots = join(dir, "snap");
      const db = openDiariaSubscribersDb(path);
      const id = ensureSubscriber(db, "kit", "42", "a@example.com");
      const lotes = bulkDir(dir, "reativacao-1.jsonl", { email: "outro@example.com" });
      const conferir = (kitId = 42, email = "a@example.com") =>
        conferirInscricaoAposSaida(Date.parse(EXIT), { ...kit(BEFORE), id: kitId, email_address: email }, none, kitCancellationsFromStore(path, snapshots, lotes));
      assert.equal(await conferir(), "nao_confirmada");
      recordEvent(db, {
        subscriberId: id, platform: "kit", type: "unsub",
        externalEventId: "a@example.com:unsub:cancelled:2026-09-01", ts: "2026-09-01T07:25:00.000Z",
      });
      db.close();
      assert.equal(await conferir(), "confirmada");
      mkdirSync(join(snapshots, "2026-09-02"), { recursive: true });
      writeFileSync(join(snapshots, "2026-09-02", "subscribers.jsonl"), serializeSubscriberStateRecord({ id: 7, state: "cancelled", created_at: BEFORE }));
      assert.equal(await conferir(7, "b@example.com"), "confirmada");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lista de ambíguos não leva e-mail", () => {
    const dir = mkdtempSync(join(tmpdir(), "ambiguos-"));
    try {
      const path = join(dir, "a.jsonl");
      registrarAmbiguo("evaluate", 42, "pedido_sem_data", path);
      const { ts, ...line } = JSON.parse(readFileSync(path, "utf8"));
      assert.ok(ts);
      assert.deepEqual(line, { caminho: "evaluate", kit_subscriber_id: 42, motivo: "pedido_sem_data" });
      registrarAmbiguo("sync-kit-sem-abertura", 42, "pedido_sem_data", path);
      registrarAmbiguo("evaluate", 42, "blacklist_sem_evento", path);
      registrarAmbiguo("evaluate", 4, "pedido_sem_data", path);
      assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lê só os activate do assinante no store; store ausente lança", async () => {
    const dir = mkdtempSync(join(tmpdir(), "reinscricao-"));
    try {
      const path = join(dir, "s.db");
      const db = new DatabaseSync(path);
      db.exec("CREATE TABLE kit_webhook_event (kit_subscriber_id TEXT, type TEXT, received_at TEXT)");
      db.exec("CREATE TABLE ingest_run (source TEXT PRIMARY KEY, succeeded_at TEXT)");
      db.prepare("INSERT INTO ingest_run VALUES (?, ?)").run(KIT_WEBHOOK_INGEST_SOURCE, new Date().toISOString());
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
  async function run(activations: string[], blocks = [EXIT], ambigua = false, cancellations: string[] = [], n = 1, maxUnsubs?: number, onlyIds?: Set<number>) {
    let nextId = 100;
    const cancelled: number[] = [];
    const logged: number[] = [];
    const listed: string[] = [];
    const deps: UnsubSyncDeps = {
      listBlocks: async () => Array.from({ length: n }, (_, i) => i).flatMap((i) => blocks.map((blockedAt) => ({ email: `a${i || ""}@example.com`, blockedAt, senderEmail: "oi@diar.ia.br", reason: { code: "unsubscribedViaEmail" } }))),
      getSubscriber: async (email) => ({ ...kit(ambigua ? AFTER : BEFORE, { origem: ambigua ? "beehiiv-sync" : "" }), email_address: email, ...(onlyIds ? { id: nextId++ } : {}) }),
      getReaders: async () => new Set(),
      unsubscribe: async (id) => { cancelled.push(id); },
      getState: async (id) => (cancelled.includes(id) ? "cancelled" : "active"),
      getActivations: async () => activations,
      getCancellations: async () => cancellations,
      logUnsubscribe: (id) => { logged.push(id); },
      registrarAmbiguo: (id, motivo) => { listed.push(`${id}:${motivo}`); },
    };
    const r = await syncTransactionalUnsubs({ push: true, senders: ["oi@diar.ia.br"], deps, maxUnsubs, onlyIds, log: () => {}, nowMs: Date.parse("2026-12-24T00:00:00Z") });
    return { r, cancelled, logged, listed };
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

  it("reativado no Kit (cancelado depois do pedido) não é cancelado de novo", async () => {
    const { r, cancelled } = await run([], [EXIT], false, [AFTER]);
    assert.equal(r.preserved, 1);
    assert.deepEqual(cancelled, []);
  });

  it("um pedido sem data entre vários: ambíguo, nada escrito", async () => {
    const { r, cancelled, listed } = await run([], [EXIT, "sem data"]);
    assert.deepEqual([cancelled, r.ambiguous, listed], [[], 1, ["42:pedido_sem_data"]]);
  });

  it("teto: 11 descadastros ⇒ nenhum; o feito é registrado", async () => {
    const over = await run([], [EXIT], false, [], 11);
    assert.deepEqual([over.cancelled, over.r.failed], [[], 11]);
    const free = await run([], [EXIT], false, [], 11, 11);
    assert.deepEqual([free.r.eligible, free.r.failed], [11, 0]);
    assert.deepEqual((await run([])).logged, [42]);
  });

  it("--only-ids-transacionais: só os listados saem, mesmo acima do teto (#16836)", async () => {
    const { r, cancelled } = await run([], [EXIT], false, [], 11, undefined, new Set([101, 105, 999]));
    assert.deepEqual(cancelled, [101, 105]);
    assert.deepEqual([r.cancelled, r.failed], [2, 0]);
  });

  it("vale o ÚLTIMO pedido: confirmação entre dois pedidos não preserva", async () => {
    assert.deepEqual((await run(["2026-10-01T00:00:00Z"], [EXIT, AFTER])).cancelled, [42]);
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
      const seed = openDiariaSubscribersDb(path);
      recordIngestRun(seed, KIT_WEBHOOK_INGEST_SOURCE);
      seed.close();
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        const u = String(url);
        const res = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
        if (!u.includes("api.kit.com")) return res({ emailBlacklisted: true, statistics });
        if (init?.method === "POST") { posts.push(u); cancelled = true; return res({}); }
        return res({ subscriber: { ...kit(createdAt, { state: cancelled ? "cancelled" : "active" }) } });
      }) as typeof fetch;
      const deps = productionOptOutDeps("br", "k", async () => {}, path);
      assert.equal(await deps.optOutStands("a@example.com", 42), "blacklist_sem_evento");
      statistics = { hardBounces: [{ eventTime: EXIT }] };
      assert.equal(await deps.optOutStands("a@example.com", 42), false, "bloqueio técnico explicado");
      statistics = { complaints: [{}] };
      assert.equal(await deps.optOutStands("a@example.com", 42), "pedido_sem_data");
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
    cancellations?: string[];
    contacts?: number;
    maxUnsubs?: number;
    onlyIds?: Set<number>;
    blacklisted?: boolean;
    push?: boolean;
    log?: (m: string) => void;
  }) {
    const writes: string[] = [];
    const listed: string[] = [];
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
      const contacts = Array.from({ length: opts.contacts ?? 1 }, (_, i) => ({ ...contact, email: i ? `m${i}@x.com` : "m@x.com" }));
      const r = await runEvaluation({
        apoiadores: "sem-protecao", contacts, store: { contacts }, push: opts.push ?? true,
        publicationId: "pub", beehiivApiKey: "b", brevoApiKey: "br", kitApiKey: "k", listId: 7, log: opts.log ?? (() => {}),
        appendKitSemAberturaLog: () => {},
        maxUnsubs: opts.maxUnsubs,
        onlyIdsKitSemAbertura: opts.onlyIds,
        readKitActivations: async () => opts.activations ?? [],
        readKitCancellations: async () => opts.cancellations ?? [],
        registrarKitAmbiguo: (id, motivo) => { listed.push(`${id}:${motivo}`); },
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
      return { r, writes, listed, saved: findContact(r.store, "m@x.com")! };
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

  it("pedido sem data: ambíguo, nada escrito", async () => {
    const { writes, listed, saved } = await evaluate({ statistics: unsub(), createdAt: AFTER, activations: [AFTER] });
    assert.deepEqual([writes, listed, saved.status], [[], ["42:pedido_sem_data"], "in_brevo"]);
  });

  it("blacklist sem evento que o explique: nem volta ao Kit nem descadastra", async () => {
    const { writes, listed, saved } = await evaluate({ statistics: {} });
    assert.deepEqual([writes, listed, saved.status], [[], ["42:blacklist_sem_evento"], "in_brevo"]);
  });

  it("teto: 11 saídas numa execução ⇒ nenhum descadastro", async () => {
    const { r, writes } = await evaluate({ statistics: unsub(EXIT), contacts: 11 });
    assert.deepEqual(writes, []);
    assert.equal(r.failed, 11);
    const liberado = await evaluate({ statistics: unsub(EXIT), contacts: 11, maxUnsubs: 11 });
    assert.deepEqual([liberado.r.unsubscribedNative, liberado.r.failed], [11, 0]);
  });

  it("--only-ids-kit-sem-abertura: fora da lista não sai; listado sai (#16836)", async () => {
    const fora = await evaluate({ statistics: unsub(EXIT), onlyIds: new Set([43]) });
    assert.deepEqual([fora.writes, fora.saved.status], [[], "in_brevo"]);
    const dentro = await evaluate({ statistics: unsub(EXIT), contacts: 11, onlyIds: new Set([42]) });
    assert.ok(dentro.writes.includes("unsubscribe:42"));
    assert.equal(dentro.r.failed, 0);
  });

  it("--only-ids-kit-sem-abertura no dry-run: o listado aparece na fila e nada é escrito (#16836)", async () => {
    for (const [id, liberados] of [[42, 1], [43, 0]] as const) {
      const logs: string[] = [];
      const { r, writes } = await evaluate({ statistics: unsub(EXIT), push: false, onlyIds: new Set([id]), log: (m) => logs.push(m) });
      const msg = logs.find((l) => l.startsWith("kit-sem-abertura: --only-ids"))!;
      assert.match(msg, new RegExp(`${liberados} liberado\\(s\\) de 1 na fila`));
      assert.equal(msg.includes("não estão na fila"), id === 43);
      assert.deepEqual([writes, r.unsubscribedNative], [[], liberados]);
    }
  });

  it("teto: bounce não conta, 11 bounces saem", async () => {
    const { r, writes } = await evaluate({ statistics: { hardBounces: [{ campaignId: 1, eventTime: AFTER }] }, contacts: 11 });
    assert.ok(writes.includes("unsubscribe:42"));
    assert.deepEqual([r.bouncedNative, r.failed], [11, 0]);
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

  it("registro de automação após a saída: cancelado depois preserva; sem sinal, nada escrito", async () => {
    const base = { statistics: unsub(EXIT), origem: "beehiiv-sync", createdAt: AFTER };
    assert.ok((await evaluate({ ...base, cancellations: [AFTER] })).writes.includes("untag:42"));
    const { r, writes, saved, listed } = await evaluate(base);
    assert.deepEqual([writes, listed], [[], ["42:automacao_pos_saida"]]);
    assert.equal(saved.status, "in_brevo");
    assert.equal(r.kitSemAberturaOptOutAmbiguous, 1);
  });

  it("dry-run: conta a saída e não escreve", async () => {
    const { r, writes } = await evaluate({ statistics: unsub(EXIT), push: false });
    assert.equal(r.unsubscribedNative, 1);
    assert.deepEqual(writes, []);
  });
});
