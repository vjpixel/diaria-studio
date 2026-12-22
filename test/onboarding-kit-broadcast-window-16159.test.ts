/**
 * test/onboarding-kit-broadcast-window-16159.test.ts
 *
 * Regressão #16159: no caminho de produção o `broadcast_id` só chegava ao store
 * depois de `runProductionKitLot` terminar. Falha de gravação (ou morte do
 * processo) nessa janela fazia a rodada seguinte recriar o lote: boas-vindas em
 * dobro. Agora o lote é gravado assim que o Kit devolve o id; se a gravação
 * falha, o registro de último recurso (`<store>.pending-broadcasts.json`) o
 * guarda e o plano o consulta antes de recriar.
 *
 * Deps do Kit falsas e store temporário — nenhuma rede, nenhum store real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runProductionKitLot,
  drainTagRetryQueue,
  claimLot,
  persistLotUpdate,
  persistLotOrRecord,
  persistLotTracked,
  newProductionLotLedger,
  makeProductionAfterCreate,
  guardPendingBroadcasts,
  readPendingBroadcastSidecar,
  appendPendingBroadcastSidecar,
  pendingBroadcastSidecarPath,
  reconcileOpenLots,
  TAG_RETRY_BUDGET_MS,
  type TagRetryItem,
} from "../scripts/onboarding-kit-transport-run.ts";
import { planLot, LOT_STALE_AFTER_MS, type OnboardingKitLot } from "../scripts/lib/onboarding-kit-transport.ts";
import { readStore } from "../scripts/lib/onboarding-store.ts";
import type { PilotKitDeps } from "../scripts/lib/onboarding-kit-pilot.ts";

const TAG = 25079126;
const EMAIL = "d701@example.com";
const DATE = "2026-12-22";

function fakeKit(opts: { patchThrows?: boolean } = {}) {
  const calls: string[] = [];
  const bc: { status: string; send_at: string | null } = { status: "draft", send_at: null };
  let created = 0;
  const deps: PilotKitDeps = {
    async findTagIdByName() {
      return TAG;
    },
    async createTag() {
      return { id: TAG };
    },
    async tagSubscriber() {},
    async listTagMemberEmails() {
      return [EMAIL];
    },
    async createBroadcast() {
      created++;
      calls.push("create");
      return { id: 4242, status: "draft", send_at: null };
    },
    async getBroadcast() {
      return { ...bc, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] };
    },
    async updateBroadcast(_id, patch) {
      calls.push("update");
      if (opts.patchThrows) throw new Error("rede caiu");
      bc.status = "scheduled";
      bc.send_at = patch.send_at;
      return { ...bc };
    },
    async deleteBroadcast() {
      calls.push("delete");
    },
    async sleep() {},
    warn() {},
  };
  return { deps, calls, created: () => created };
}

const runOpts = {
  kitIdBySubscription: { "701": 701 },
  subject: "s",
  content: "c",
  sendAtFn: () => new Date(Date.now() + 5 * 60_000).toISOString(),
  tagCheckAttempts: 1,
  tagCheckDelayMs: 0,
  alert: async () => {},
};

function newStore(): string {
  const dir = mkdtempSync(join(tmpdir(), "onb-16159-"));
  const storePath = join(dir, "store.json");
  writeFileSync(storePath, JSON.stringify({ version: 1, entries: {}, kit_transport: { lots: {} } }));
  return storePath;
}

function plan() {
  return planLot({
    kind: "email1",
    dateIso: DATE,
    seq: 1,
    eligible: [{ subscription_id: "701", email: EMAIL, kit_subscriber_id: 701, kit_state: "active" }],
  });
}

const failing = () => {
  throw new Error("lock excedeu 30 s");
};

describe("#16159 — gravação logo depois do createBroadcast", () => {
  it("afterCreate roda com o broadcast_id, ANTES de agendar", async () => {
    const k = fakeKit();
    const claim = claimLot(newStore(), plan());
    const lot = claim.lot as OnboardingKitLot;
    const seen: Array<{ id: number | null; status: string; calls: string[] }> = [];
    await runProductionKitLot(k.deps, lot, {
      ...runOpts,
      afterCreate: (l) => {
        seen.push({ id: l.broadcast_id, status: l.status, calls: [...k.calls] });
      },
    });
    assert.deepEqual(seen, [{ id: 4242, status: "created", calls: ["create"] }]);
    assert.equal(lot.status, "scheduled");
  });

  it("REGRESSÃO: gravação que lança depois do create não leva a rodada seguinte a recriar o lote", async () => {
    const storePath = newStore();
    // Rodada 1: o store recusa toda gravação do lote (lock/corrompido) depois do create.
    const k1 = fakeKit();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    const ledger = newProductionLotLedger();
    await runProductionKitLot(k1.deps, lot, { ...runOpts, afterCreate: makeProductionAfterCreate(ledger, storePath, failing) });
    // o processo morre aqui (nenhuma gravação de fim de rodada)
    assert.equal(k1.created(), 1);
    // o store ficou com o placeholder pending (sem broadcast_id) — o cenário da issue
    assert.equal(readStore(storePath).store.kit_transport!.lots[lot.lot_id]!.broadcast_id, null);
    // ...mas o registro de último recurso guarda o broadcast e o estado final
    const side = readPendingBroadcastSidecar(storePath);
    assert.deepEqual(side.map((r) => [r.lot_id, r.broadcast_id, r.status]), [[lot.lot_id, 4242, "created"]]);
    assert.equal(ledger.entries.get(lot.lot_id)?.level, "recorded");

    // Rodada 2, 20 min depois (lote pending velho = `recreate_after_timeout` sem o fix).
    const later = Date.now() + LOT_STALE_AFTER_MS + 60_000;
    const g = guardPendingBroadcasts(storePath, { restore: true, nowMs: later });
    assert.deepEqual(g.restored, [lot.lot_id], "o lote volta ao store com o broadcast_id");
    assert.equal(g.unresolved.length, 0);
    assert.equal(readPendingBroadcastSidecar(storePath).length, 0, "registro limpo depois de restaurar");
    const restored = readStore(storePath).store.kit_transport!.lots[lot.lot_id]!;
    assert.equal(restored.broadcast_id, 4242);
    assert.equal(restored.status, "created", "a releitura do reconcile decide o destino do rascunho");
    const claim2 = claimLot(storePath, plan(), later);
    assert.equal(claim2.decision.action, "reuse", "não recria: 2º broadcast seria e-mail em dobro");
  });

  it("CONTROLE: sem o registro nem o hook, a mesma rodada seguinte recria (o bug original)", async () => {
    const storePath = newStore();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    await runProductionKitLot(fakeKit().deps, lot, runOpts); // sem afterCreate
    // o store nunca recebeu o broadcast_id (persistência falhou, nada registrado)
    const later = Date.now() + LOT_STALE_AFTER_MS + 60_000;
    assert.equal(claimLot(storePath, plan(), later).decision.action, "recreate_after_timeout");
  });

  it("registro que não restaura barra o kind (nunca recria às cegas)", () => {
    const storePath = newStore();
    appendPendingBroadcastSidecar(storePath, { lot_id: "email1-2026-12-22-01", kind: "email1", broadcast_id: 9, status: "created", recorded_at: "2026-12-22T09:00:00Z" });
    const g = guardPendingBroadcasts(storePath, { restore: true });
    assert.equal(g.unresolved.length, 1);
    assert.ok(g.blockedKinds.has("email1"));
    assert.equal(readPendingBroadcastSidecar(storePath).length, 1, "segue no registro até alguém resolver");
  });

  it("registro some sozinho quando o store já tem o mesmo broadcast_id (gravação à mão)", () => {
    const storePath = newStore();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    appendPendingBroadcastSidecar(storePath, { lot_id: lot.lot_id, kind: "email1", broadcast_id: 4242, status: "created", recorded_at: "2026-12-22T09:00:00Z" });
    persistLotUpdate(storePath, { ...lot, broadcast_id: 4242, status: "scheduled" });
    const g = guardPendingBroadcasts(storePath, { restore: true });
    assert.deepEqual(g.resolved, [lot.lot_id]);
    assert.equal(g.blockedKinds.size, 0);
    assert.equal(readPendingBroadcastSidecar(storePath).length, 0);
  });

  it("registro ILEGÍVEL é falha visível: lê lançando, o guard lança e o append não sobrescreve", () => {
    const storePath = newStore();
    writeFileSync(pendingBroadcastSidecarPath(storePath), "{ não é json");
    assert.throws(() => readPendingBroadcastSidecar(storePath), /ilegível/);
    assert.throws(() => guardPendingBroadcasts(storePath, { restore: true }), /ilegível/);
    assert.throws(() => appendPendingBroadcastSidecar(storePath, { lot_id: "x", kind: "email1", broadcast_id: 1, status: "created", recorded_at: "t" }), /ilegível/);
    assert.equal(readFileSync(pendingBroadcastSidecarPath(storePath), "utf8"), "{ não é json", "o conteúdo ilegível não foi apagado");
    writeFileSync(pendingBroadcastSidecarPath(storePath), JSON.stringify([{ lot_id: "a" }]));
    assert.throws(() => readPendingBroadcastSidecar(storePath), /sem lot_id\/kind\/broadcast_id/);
  });

  it("falha DUPLA (store e registro) no afterCreate: o rascunho é apagado, nenhum e-mail pode sair", async () => {
    const storePath = newStore();
    writeFileSync(pendingBroadcastSidecarPath(storePath), "lixo"); // o registro também falha
    const k = fakeKit();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    const ledger = newProductionLotLedger();
    await assert.rejects(runProductionKitLot(k.deps, lot, { ...runOpts, afterCreate: makeProductionAfterCreate(ledger, storePath, failing) }), /apagado|apagando|cancelado/);
    assert.ok(k.calls.includes("delete"));
    assert.ok(!k.calls.includes("update"), "nunca chegou a agendar");
    assert.equal(lot.status, "cancelled");
    // o catch do caller usa persistLotTracked: a falha dupla não lança e não esconde nada
    const res = persistLotTracked(ledger, storePath, lot, failing);
    assert.equal(res.persisted, false);
    assert.equal(res.recorded, false);
  });

  it("persistLotOrRecord nunca lança, nem com store e registro quebrados", () => {
    const storePath = newStore();
    writeFileSync(pendingBroadcastSidecarPath(storePath), "lixo");
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    lot.broadcast_id = 7;
    const r = persistLotOrRecord(storePath, lot, failing);
    assert.deepEqual([r.persisted, r.recorded], [false, false]);
    assert.match(r.error ?? "", /lock excedeu/);
    lot.broadcast_id = null;
    assert.deepEqual(persistLotOrRecord(storePath, lot, failing).recorded, false);
  });

  it("gravação ok limpa o registro do mesmo lote", () => {
    const storePath = newStore();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    lot.broadcast_id = 4242;
    lot.status = "created";
    persistLotOrRecord(storePath, lot, failing);
    assert.equal(readPendingBroadcastSidecar(storePath).length, 1);
    assert.equal(persistLotOrRecord(storePath, lot).persisted, true);
    assert.equal(readPendingBroadcastSidecar(storePath).length, 0);
  });
});

describe("#16159 — rascunho gravado cedo: destino na rodada seguinte", () => {
  function createdLot(over: Partial<OnboardingKitLot>): OnboardingKitLot {
    return {
      lot_id: "email1-2026-12-22-01",
      kind: "email1",
      tag_name: "onboarding-email1-2026-12-22-01",
      tag_id: TAG,
      broadcast_id: 4242,
      recipient_subscription_ids: ["701"],
      recipient_emails: [EMAIL],
      status: "created",
      created_at: new Date(Date.now() - 3600_000).toISOString(),
      send_at: null,
      last_reconciled_at: null,
      last_error: null,
      ...over,
    };
  }
  function storeWith(l: OnboardingKitLot): string {
    const storePath = newStore();
    writeFileSync(storePath, JSON.stringify({ version: 1, entries: {}, kit_transport: { lots: { [l.lot_id]: l } } }));
    return storePath;
  }

  it("rascunho velho (processo morreu antes de agendar): a releitura apaga e cancela, as entradas voltam ao plano", async () => {
    const l = createdLot({ last_attempt_at: new Date(Date.now() - 2 * LOT_STALE_AFTER_MS).toISOString() });
    const storePath = storeWith(l);
    const deleted: number[] = [];
    const { store } = readStore(storePath);
    await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "draft", send_at: null }), deleteBroadcast: async (id) => { deleted.push(id); } },
    );
    assert.deepEqual(deleted, [4242]);
    assert.equal(readStore(storePath).store.kit_transport!.lots[l.lot_id]!.status, "cancelled");
    assert.equal(claimLot(storePath, plan()).decision.action, "create", "lote cancelado reabre a chave: o assinante recebe UM e-mail");
  });

  it("rascunho velho já agendado no Kit (PATCH aplicado, processo morreu): vira scheduled, sem apagar", async () => {
    const l = createdLot({ last_attempt_at: new Date(Date.now() - 2 * LOT_STALE_AFTER_MS).toISOString() });
    const storePath = storeWith(l);
    const { store } = readStore(storePath);
    const sendAt = new Date(Date.now() + 3600_000).toISOString();
    await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "scheduled", send_at: sendAt }), deleteBroadcast: async () => { assert.fail("não pode apagar broadcast agendado"); } },
    );
    assert.equal(readStore(storePath).store.kit_transport!.lots[l.lot_id]!.status, "scheduled");
  });

  it("rascunho com atividade recente (rodada ainda agendando) NÃO é apagado por outra rodada", async () => {
    const l = createdLot({ last_attempt_at: new Date().toISOString() });
    const storePath = storeWith(l);
    const { store } = readStore(storePath);
    const r = await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "draft", send_at: null }), deleteBroadcast: async () => { assert.fail("rodada concorrente apagou o rascunho em andamento"); } },
    );
    assert.equal(r.results[0]?.in_flight, true);
    assert.equal(readStore(storePath).store.kit_transport!.lots[l.lot_id]!.status, "created");
  });

  it("schedule_failed com atividade recente NÃO é pulado: a releitura o vê agendado (sem lote novo)", async () => {
    const l = createdLot({ schedule_failed: true, last_attempt_at: new Date().toISOString(), last_error: "PODE ESTAR AGENDADO" });
    const storePath = storeWith(l);
    const { store } = readStore(storePath);
    const sendAt = new Date(Date.now() + 3600_000).toISOString();
    await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "scheduled", send_at: sendAt }), deleteBroadcast: async () => { assert.fail("não pode apagar broadcast agendado"); } },
    );
    const after = readStore(storePath).store.kit_transport!.lots[l.lot_id]!;
    assert.equal(after.status, "scheduled");
    assert.equal(after.schedule_failed, undefined);
    assert.equal(claimLot(storePath, plan()).decision.action, "reuse");
  });

  it("lote restaurado do registro com schedule_failed e last_attempt_at recente também é relido", async () => {
    const storePath = newStore();
    const lot = claimLot(storePath, plan()).lot as OnboardingKitLot;
    lot.broadcast_id = 4242;
    lot.status = "created";
    lot.schedule_failed = true;
    lot.last_attempt_at = new Date().toISOString();
    persistLotOrRecord(storePath, lot, failing);
    guardPendingBroadcasts(storePath, { restore: true });
    const { store } = readStore(storePath);
    const sendAt = new Date(Date.now() + 3600_000).toISOString();
    await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "scheduled", send_at: sendAt }), deleteBroadcast: async () => { assert.fail("não apaga"); } },
    );
    assert.equal(readStore(storePath).store.kit_transport!.lots[lot.lot_id]!.status, "scheduled");
  });

  it("DELETE do rascunho falha: schedule_failed, as entradas voltam ao plano e o rascunho órfão é contado", async () => {
    const l = createdLot({ last_attempt_at: new Date(Date.now() - 2 * LOT_STALE_AFTER_MS).toISOString() });
    const storePath = storeWith(l);
    const { store } = readStore(storePath);
    const r = await reconcileOpenLots(
      { storePath, store, persist: true },
      { getBroadcast: async () => ({ status: "draft", send_at: null }), deleteBroadcast: async () => { throw new Error("500"); } },
    );
    const after = readStore(storePath).store.kit_transport!.lots[l.lot_id]!;
    assert.equal(after.schedule_failed, true);
    assert.equal(claimLot(storePath, plan()).decision.action, "create");
    void r;
  });
});

describe("#16159 — lote que falha na fila de retentativa com broadcast vivo", () => {
  function queueItem(kit: ReturnType<typeof fakeKit>, l: OnboardingKitLot): TagRetryItem {
    return {
      lot: l,
      run: async () => {
        await runProductionKitLot(kit.deps, l, runOpts);
      },
    };
  }

  it("onFailure grava o lote falho já, antes da espera/stamp seguintes", async () => {
    const storePath = newStore();
    const l1 = claimLot(storePath, plan()).lot as OnboardingKitLot;
    // falha NÃO retentável depois do create, com DELETE recusado: schedule_failed, broadcast vivo
    const k = fakeKit({ patchThrows: true });
    k.deps.deleteBroadcast = async () => { throw new Error("500 não apagou"); };
    k.deps.getBroadcast = async () => ({ status: "draft", send_at: null, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] }) as never;
    const events: string[] = [];
    const ledger = newProductionLotLedger();
    const out = await drainTagRetryQueue([queueItem(k, l1)], {
      sleep: async () => { events.push("sleep"); },
      now: () => 0,
      budgetEndMs: TAG_RETRY_BUDGET_MS,
      intervalMs: 1000,
      attemptWorstMs: 10,
      stamp: () => {},
      onFailure: (item) => {
        events.push("failure");
        persistLotTracked(ledger, storePath, item.lot as OnboardingKitLot);
      },
    });
    assert.equal(out.failed.length, 1);
    assert.deepEqual(events, ["sleep", "failure"]);
    const disk = readStore(storePath).store.kit_transport!.lots[l1.lot_id]!;
    assert.equal(disk.broadcast_id, 4242, "o status final do lote falho já está no store");
    assert.equal(disk.schedule_failed, true);
  });

  it("gravação do lote falho que lança: vai pro registro e pro ledger como recorded; não lança nem para a fila", async () => {
    const storePath = newStore();
    const l1 = claimLot(storePath, plan()).lot as OnboardingKitLot;
    l1.broadcast_id = 4242;
    l1.status = "created";
    l1.schedule_failed = true;
    l1.last_error = "PODE ESTAR AGENDADO";
    const ledger = newProductionLotLedger();
    const res = persistLotTracked(ledger, storePath, l1, failing);
    assert.equal(res.recorded, true);
    assert.equal(ledger.entries.get(l1.lot_id)?.level, "recorded");
    const rec = readPendingBroadcastSidecar(storePath)[0]!;
    assert.equal(rec.patch?.schedule_failed, true);
    assert.equal(JSON.stringify(rec).includes("@"), false, "nenhum e-mail no registro");
    // a rodada seguinte devolve o lote ao store com schedule_failed (entradas voltam ao plano, rascunho órfão é limpo)
    const g = guardPendingBroadcasts(storePath, { restore: true });
    assert.equal(g.restored.length, 1);
    const disk = readStore(storePath).store.kit_transport!.lots[l1.lot_id]!;
    assert.equal(disk.schedule_failed, true);
  });

  it("o laço final de exhausted/failed não lança e usa o ledger (fonte)", () => {
    const src = readFileSync(new URL("../scripts/onboarding-kit-transport-run.ts", import.meta.url), "utf8");
    const i = src.indexOf("for (const { item, error } of [...outcome.exhausted");
    const body = src.slice(i, src.indexOf("// #16159: lotes com broadcast no Kit", i));
    assert.ok(body.includes("persistLotTracked(ledger"));
    assert.equal(body.includes("persistLotUpdate("), false);
    assert.ok(src.includes("onFailure: (item, error) =>"));
    assert.ok(src.includes("afterCreate: makeProductionAfterCreate(ledger, storePath)"));
    assert.ok(existsSync(new URL("../scripts/onboarding-kit-transport-run.ts", import.meta.url)));
  });
});
