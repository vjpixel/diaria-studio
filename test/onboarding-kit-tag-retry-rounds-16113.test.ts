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
import { runProductionKitLotWithRetry, persistLotUpdate } from "../scripts/onboarding-kit-transport-run.ts";
import { markSupersededPendingLots, type OnboardingKitLot } from "../scripts/lib/onboarding-kit-transport.ts";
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

describe("#16113 — lote barrado pela tag vazia é retentado na mesma rodada", () => {
  it("vazia na 1ª tentativa e cheia na 2ª → o lote chega a agendado, sem duplicar broadcast", async () => {
    const k = fakeKit([[], [EMAIL]]);
    const l = lot();
    const r = await runProductionKitLotWithRetry(k.deps, l, opts, { intervalMs: 1234 });
    assert.equal(r.retries, 1);
    assert.equal(l.status, "scheduled");
    assert.equal(l.broadcast_id, 4242);
    assert.deepEqual(k.sleeps, [1234]);
    assert.equal(k.calls.filter((c) => c === "create").length, 1);
  });

  it("vazia sempre → teto: rounds+1 tentativas, erro retentável, nenhum broadcast", async () => {
    const k = fakeKit([[]]);
    const l = lot();
    await assert.rejects(
      runProductionKitLotWithRetry(k.deps, l, opts, { rounds: 2, intervalMs: 1 }),
      (e: unknown) => e instanceof PilotTagAudienceRetryableError,
    );
    assert.equal(k.calls.filter((c) => c === "list").length, 3);
    assert.equal(k.sleeps.length, 2);
    assert.equal(k.calls.includes("create"), false);
    assert.equal(l.broadcast_id, null);
    assert.equal(l.status, "pending");
  });

  it("membro estranho (não retentável) não é refeito", async () => {
    const k = fakeKit([["outro@example.com"]]);
    const l = lot();
    await assert.rejects(runProductionKitLotWithRetry(k.deps, l, opts, { rounds: 3, intervalMs: 1 }));
    assert.equal(k.sleeps.length, 0);
    assert.equal(k.calls.filter((c) => c === "list").length, 1);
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
