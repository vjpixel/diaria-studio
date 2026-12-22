/**
 * test/onboarding-kit-tag-retry-rounds-16113.test.ts
 *
 * Regressão #16113: o guard de audiência barrava o lote com a tag VAZIA na
 * releitura e o lote ficava `pending` até a rodada seguinte (dias de atraso do
 * e-mail 1). Agora a mesma rodada refaz o lote depois de um intervalo, até um
 * teto; e o lote abandonado, já reenviado num lote novo, aponta `superseded_by`.
 *
 * Deps do Kit falsas, em memória — nenhuma rede.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync as readSrc } from "node:fs";
import {
  runProductionKitLot,
  drainTagRetryQueue,
  tagRetryExhaustedFingerprint,
  persistLotUpdate,
  TAG_RETRY_BUDGET_MS,
  TAG_RETRY_INTERVAL_MS,
  TAG_ATTEMPT_WORST_MS,
  type TagRetryItem,
} from "../scripts/onboarding-kit-transport-run.ts";
import {
  markSupersededPendingLots,
  decideLotReconciliation,
  LOT_STALE_AFTER_MS,
  type OnboardingKitLot,
} from "../scripts/lib/onboarding-kit-transport.ts";
import { PilotTagAudienceRetryableError, type PilotKitDeps } from "../scripts/lib/onboarding-kit-pilot.ts";

const TAG = 25079126;
const EMAIL = "d701@example.com";

function fakeKit(memberReads: string[][]) {
  const calls: string[] = [];
  const sleeps: number[] = [];
  let reads = 0;
  const bc: { status: string; send_at: string | null } = { status: "draft", send_at: null };
  const deps: PilotKitDeps = {
    async findTagIdByName() {
      return TAG;
    },
    async createTag() {
      return { id: TAG };
    },
    async tagSubscriber() {
      calls.push("tag");
    },
    async listTagMemberEmails() {
      const r = memberReads[Math.min(reads, memberReads.length - 1)]!;
      reads++;
      calls.push("list");
      return r;
    },
    async createBroadcast() {
      calls.push("create");
      return { id: 4242, status: "draft", send_at: null };
    },
    async getBroadcast() {
      return { ...bc, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] };
    },
    async updateBroadcast(_id, patch) {
      bc.status = "scheduled";
      bc.send_at = patch.send_at;
      return { ...bc };
    },
    async deleteBroadcast() {},
    async sleep(ms: number) {
      sleeps.push(ms);
    },
    warn() {},
  };
  return { deps, calls, sleeps };
}

function lot(over: Partial<OnboardingKitLot> = {}): OnboardingKitLot {
  return {
    lot_id: "email1-2026-12-21-01",
    kind: "email1",
    tag_name: "onboarding-email1-2026-12-21-01",
    tag_id: null,
    broadcast_id: null,
    recipient_subscription_ids: ["701"],
    recipient_emails: [EMAIL],
    status: "pending",
    created_at: "2026-12-21T12:00:00.000Z",
    send_at: null,
    last_reconciled_at: null,
    last_error: null,
    ...over,
  };
}

const opts = {
  kitIdBySubscription: { "701": 701 },
  subject: "s",
  content: "c",
  sendAtFn: () => new Date(Date.now() + 5 * 60_000).toISOString(),
  tagCheckAttempts: 1,
  tagCheckDelayMs: 0,
  alert: async () => {},
};

function item(k: ReturnType<typeof fakeKit>, l: OnboardingKitLot): TagRetryItem {
  return { lot: l, run: async () => { l.last_error = null; await runProductionKitLot(k.deps, l, opts); } };
}

describe("#16113 — lote barrado pela tag vazia é retentado na mesma rodada", () => {
  function drainDeps(over: Record<string, unknown> = {}) {
    const stamps: string[] = [];
    const sleeps: number[] = [];
    let t = 0;
    return {
      stamps,
      sleeps,
      deps: {
        sleep: async (ms: number) => { sleeps.push(ms); t += ms; },
        now: () => t,
        stamp: (l: { lot_id: string }) => { stamps.push(l.lot_id); },
        budgetEndMs: TAG_RETRY_BUDGET_MS,
        intervalMs: 1000,
        attemptWorstMs: 10,
        ...over,
      },
    };
  }

  it("vazia na 1ª tentativa e cheia na 2ª → o lote chega a agendado, sem duplicar broadcast", async () => {
    const k = fakeKit([[], [EMAIL]]);
    const l = lot();
    await assert.rejects(runProductionKitLot(k.deps, l, opts), (e: unknown) => e instanceof PilotTagAudienceRetryableError);
    const d = drainDeps();
    const out = await drainTagRetryQueue([item(k, l)], d.deps);
    assert.equal(out.succeeded.length, 1);
    assert.equal(out.exhausted.length, 0);
    assert.equal(l.status, "scheduled");
    assert.equal(l.broadcast_id, 4242);
    assert.equal(l.last_error, null);
    assert.equal(k.calls.filter((c) => c === "create").length, 1);
  });

  it("vazia sempre → teto de rodadas esgota, sem broadcast, lote pending; grava last_attempt_at a cada passo", async () => {
    const k = fakeKit([[]]);
    const l = lot();
    const d = drainDeps();
    const out = await drainTagRetryQueue([item(k, l)], { ...d.deps, rounds: 2 });
    assert.equal(out.exhausted.length, 1);
    assert.equal(d.sleeps.length, 2);
    assert.equal(k.calls.includes("create"), false);
    assert.equal(l.status, "pending");
    // por rodada: antes da espera, depois da espera, depois da tentativa
    assert.equal(d.stamps.length, 6);
  });

  it("o orçamento da rodada encerra as retentativas (nenhuma espera que estoure o fim)", async () => {
    const k = fakeKit([[]]);
    const l = lot();
    const d = drainDeps({ budgetEndMs: 2500, intervalMs: 1000, attemptWorstMs: 600 });
    const out = await drainTagRetryQueue([item(k, l)], d.deps);
    // 0+1000+600 <= 2500 ok (rodada 1); agora t=1000: 1000+1000+600 > 2500 → para
    assert.equal(d.sleeps.length, 1);
    assert.equal(out.exhausted.length, 1);
  });

  it("orçamento default: 3 rodadas de 4 min com 1 lote cabem em 30 min, e o pior caso total não passa de 30 min", () => {
    assert.ok(3 * (TAG_RETRY_INTERVAL_MS + TAG_ATTEMPT_WORST_MS) <= TAG_RETRY_BUDGET_MS);
    assert.ok(TAG_RETRY_INTERVAL_MS + TAG_ATTEMPT_WORST_MS < LOT_STALE_AFTER_MS);
  });

  it("falha não retentável (membro estranho) sai da fila sem nova tentativa", async () => {
    const k = fakeKit([["outro@example.com"]]);
    const l = lot();
    const d = drainDeps();
    const out = await drainTagRetryQueue([item(k, l)], d.deps);
    assert.equal(out.failed.length, 1);
    assert.equal(out.exhausted.length, 0);
    assert.equal(k.calls.filter((c) => c === "list").length, 1);
  });

  it("email2/email3 são processados antes da retentativa do email1 (a fila só é drenada depois do laço dos kinds)", () => {
    const src = readSrc(new URL("../scripts/onboarding-kit-transport-run.ts", import.meta.url), "utf8");
    const loopStart = src.indexOf('for (const kind of ["email1", "email2", "email3"] as OnboardingKitLotKind[]) {\n    const actionsOfKind');
    const drainCall = src.indexOf("await drainTagRetryQueue(retryQueue");
    const queuePush = src.indexOf("retryQueue.push(");
    assert.ok(loopStart > 0 && queuePush > loopStart && drainCall > queuePush, "o laço enfileira; a drenagem vem depois dele");
    assert.equal(src.includes("runProductionKitLotWithRetry"), false, "retentativa sequencial por kind removida");
  });

  it("fingerprints de conjuntos de lotes diferentes diferem; a ordem não importa", () => {
    assert.notEqual(tagRetryExhaustedFingerprint(["email1-2026-12-21-01"]), tagRetryExhaustedFingerprint(["email1-2026-12-22-01"]));
    assert.equal(tagRetryExhaustedFingerprint(["a", "b"]), tagRetryExhaustedFingerprint(["b", "a"]));
  });
});

describe("#16113 — janela de stale mede a última atividade, não só created_at", () => {
  const NOW = Date.parse("2026-12-22T12:30:00.000Z");
  it("rodada concorrente aos 20 min de retentativa recebe blocked_concurrent", () => {
    const l = lot({ created_at: new Date(NOW - 20 * 60_000).toISOString(), last_attempt_at: new Date(NOW - 3 * 60_000).toISOString() });
    assert.equal(decideLotReconciliation(l, NOW).action, "blocked_concurrent");
  });
  it("lote parado de verdade além da janela continua sendo recriado", () => {
    const l = lot({ created_at: new Date(NOW - 40 * 60_000).toISOString(), last_attempt_at: new Date(NOW - 20 * 60_000).toISOString() });
    assert.equal(decideLotReconciliation(l, NOW).action, "recreate_after_timeout");
    assert.equal(decideLotReconciliation(lot({ created_at: new Date(NOW - 20 * 60_000).toISOString() }), NOW).action, "recreate_after_timeout");
  });
});

describe("#16113 — lote pending abandonado aponta o lote que o substituiu", () => {
  const confirmed = (over: Partial<OnboardingKitLot>) =>
    lot({ lot_id: "email1-2026-12-22-01", status: "scheduled", broadcast_id: 9, created_at: "2026-12-22T12:00:00.000Z", ...over });

  it("marca superseded_by só quando o lote confirmado novo cobre todos os destinatários", () => {
    const old = lot({ lot_id: "email1-2026-12-20-01", created_at: "2026-12-20T12:00:00.000Z", recipient_subscription_ids: ["701", "702"] });
    const partial = confirmed({});
    const lots = { [old.lot_id]: old, [partial.lot_id]: partial };
    assert.deepEqual(markSupersededPendingLots(lots), []);
    assert.equal(old.superseded_by, undefined);

    partial.recipient_subscription_ids = ["701", "702", "703"];
    assert.deepEqual(markSupersededPendingLots(lots), ["email1-2026-12-20-01"]);
    assert.equal(old.superseded_by, "email1-2026-12-22-01");
    assert.deepEqual(markSupersededPendingLots(lots), []); // idempotente
  });

  it("outro kind ou lote mais antigo não substitui", () => {
    const old = lot({ lot_id: "email1-2026-12-20-01", created_at: "2026-12-20T12:00:00.000Z" });
    const otherKind = confirmed({ lot_id: "email3-2026-12-22-01", kind: "email3" });
    const older = confirmed({ lot_id: "email1-2026-12-19-01", created_at: "2026-12-19T12:00:00.000Z" });
    assert.deepEqual(markSupersededPendingLots({ a: old, b: otherKind, c: older }), []);
  });

  it("persistLotUpdate grava a marca no store", () => {
    const dir = mkdtempSync(join(tmpdir(), "onb-16113-"));
    const storePath = join(dir, "store.json");
    const old = lot({ lot_id: "email1-2026-12-20-01", created_at: "2026-12-20T12:00:00.000Z", last_error: "tag VAZIA" });
    writeFileSync(
      storePath,
      JSON.stringify({ version: 1, entries: {}, kit_transport: { lots: { [old.lot_id]: old } } }),
    );
    persistLotUpdate(storePath, confirmed({}));
    const after = JSON.parse(readFileSync(storePath, "utf8"));
    assert.equal(after.kit_transport.lots["email1-2026-12-20-01"].superseded_by, "email1-2026-12-22-01");
    assert.equal(after.kit_transport.lots["email1-2026-12-20-01"].status, "pending");
  });
});
