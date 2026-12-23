/**
 * test/onboarding-followup-broadcast-window-16168.test.ts
 *
 * Regressão #16168: o executor das sequências de apoio e de formulário
 * (`onboarding-followup-run.ts`) só gravava o `broadcast_id` DEPOIS que
 * `runProductionKitLot` voltava, e a gravação do `catch` não tinha proteção.
 * Se o store recusava a gravação (ou o processo morria) entre o
 * `createBroadcast` e essa gravação, o lote ficava `pending` SEM
 * `broadcast_id` e as pessoas sem o envio registrado. A rodada seguinte o
 * retomava (`findResumablePendingLot` → `recreate_after_timeout`, ou, no mesmo
 * dia, um lote novo depois dos 15 min de stale) e criava OUTRO broadcast sobre
 * a mesma tag: e-mail em dobro. Confirmado no código antes de consertar; o
 * primeiro teste abaixo reproduz o cenário e falha sem o conserto.
 *
 * Agora o lote é gravado assim que o Kit devolve o id (`afterCreate`); se o
 * store recusa, o registro de último recurso da #16159 (aqui no escopo
 * `followup`: `<store>.followup-pending-broadcasts.json`) o guarda e a rodada
 * seguinte o devolve ao store ANTES de planejar.
 *
 * Kit fingido em memória (mesmo dublê de onboarding-followup-tag-retryable-14338),
 * store temporário, nenhuma rede. A "falha de gravação" é o store virando JSON
 * ilegível no instante do `createBroadcast` (o mesmo erro que o `withStore`
 * lança no lock acima de 30 s: gravação recusada).
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseFollowupSnippet, resolveFollowupConfig, resolveFollowupExitCode, type FollowupSnippets } from "../scripts/lib/onboarding-followup.ts";
import { runFollowupRound, reconcileFollowupLots, type FollowupRoundDeps } from "../scripts/onboarding-followup-run.ts";
import { runProductionKitLot, readPendingBroadcastSidecar, pendingBroadcastSidecarPath } from "../scripts/onboarding-kit-transport-run.ts";
import type { PilotKitDeps } from "../scripts/lib/onboarding-kit-pilot.ts";
import { isLotInFlight, LOT_STALE_AFTER_MS, type OnboardingKitLot } from "../scripts/lib/onboarding-kit-transport.ts";
import { emptyStore, readStore, writeStore } from "../scripts/lib/onboarding-store.ts";

const DAY = 86_400;
const T0 = Date.parse("2026-01-01T12:00:00Z") / 1000;
const TAG = 26105806;
const day = (n: number) => (T0 + 90 * DAY + n * DAY) * 1000;

function fakeKit(onCreate?: () => void) {
  const calls: string[] = [];
  const bc: { status: string; send_at: string | null } = { status: "draft", send_at: null };
  let nextId = 4200;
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
      return ["1@x.com", "2@x.com"];
    },
    async createBroadcast() {
      calls.push("create");
      created++;
      onCreate?.();
      bc.status = "draft";
      bc.send_at = null;
      return { id: ++nextId, status: "draft", send_at: null };
    },
    async getBroadcast() {
      return { ...bc, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] };
    },
    async updateBroadcast(_id, patch) {
      calls.push("patch");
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
  return { deps, calls, created: () => created, markSent: () => (bc.status = "completed") };
}

const ok = parseFollowupSnippet(`<!--\nassunto: "Assunto"\npreview_text: "Prev"\n-->\nCorpo`);
const snippets: FollowupSnippets = { apoio30: ok, apoio90: ok, apoio180: ok, apoio360: ok, form: null, form_lembrete: null };
const COHORT = [1, 2].map((i) => ({ kit_subscriber_id: i, email: `${i}@x.com`, cadastro_at: new Date(T0 * 1000).toISOString() }));

/** `runLot` igual ao real: repassa o `afterCreate` que o executor entrega (`buildRealDeps` faz o mesmo). */
function roundDeps(k: ReturnType<typeof fakeKit>): FollowupRoundDeps {
  return {
    async listActiveSubscribers() {
      return COHORT;
    },
    async getSubscriber() {
      return { state: "active", apoioNivel: "" };
    },
    async listEnvioBrevoEmails() {
      return [];
    },
    async fetchFormResponses() {
      return [];
    },
    async getBroadcast(id) {
      return k.deps.getBroadcast(id);
    },
    async deleteBroadcast(id) {
      return k.deps.deleteBroadcast(id);
    },
    async runLot(lot, content, hooks) {
      await runProductionKitLot(k.deps, lot as unknown as OnboardingKitLot, {
        kitIdBySubscription: Object.fromEntries(lot.recipient_subscription_ids.map((id) => [id, Number(id)])),
        subject: content.subject,
        content: content.body,
        previewText: content.previewText,
        sendAtFn: () => new Date(Date.now() + 5 * 60_000).toISOString(),
        tagCheckAttempts: 1,
        tagCheckDelayMs: 0,
        alert: async () => {},
        afterCreate: hooks?.afterCreate as ((l: unknown) => void) | undefined,
      } as Parameters<typeof runProductionKitLot>[2]);
    },
  };
}

function tempStore(): string {
  const p = join(mkdtempSync(join(tmpdir(), "followup-16168-")), "store.json");
  writeStore(emptyStore(), p);
  return p;
}

const cfg = resolveFollowupConfig({ enabled: true });
const lotsOf = (storePath: string) => Object.values(readStore(storePath).store.followup!.lots);

describe("#16168 — o broadcast criado nas sequências de apoio/formulário não se perde se o store recusa a gravação", () => {
  it("D: o store recusa a gravação e o e-mail sai; D+1: a rodada NÃO cria outro broadcast", async () => {
    const storePath = tempStore();
    let snapshot = "";
    // O store fica ilegível no instante do createBroadcast (gravação recusada).
    const k = fakeKit(() => {
      snapshot = readFileSync(storePath, "utf8");
      writeFileSync(storePath, "{ store recusando gravação");
    });
    const d = roundDeps(k);
    mock.timers.enable({ apis: ["Date"], now: day(0) });
    try {
      // Com o store fora o dia todo, a escrita de fim de rodada também falha e a rodada
      // aborta (o `main` a registra como `aborted`): o que importa é o broadcast já estar protegido.
      await assert.rejects(() => runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, d), /CORROMPIDO/);
      assert.equal(k.created(), 1, "o e-mail saiu no dia D");
      assert.ok(k.calls.includes("patch"), "e foi agendado");
      const rec = readPendingBroadcastSidecar(storePath, "followup");
      assert.equal(rec.length, 1, "o broadcast foi pro registro de último recurso");
      assert.equal(rec[0]!.broadcast_id, 4201);
      assert.equal(rec[0]!.status, "scheduled");
      assert.equal(JSON.stringify(rec).includes("@"), false, "nenhum e-mail no registro");
      assert.equal(readPendingBroadcastSidecar(storePath).length, 0, "o registro da escada (escopo kit) não é tocado");

      // O store volta (o lock liberou / o arquivo foi reparado). Dia D+1: o broadcast já saiu.
      writeFileSync(storePath, snapshot);
      assert.equal(lotsOf(storePath)[0]!.broadcast_id, null, "o store que voltou não tem o broadcast_id");
      mock.timers.setTime(day(1));
      k.markSent();
      const r2 = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(1) }, d);

      assert.equal(k.created(), 1, "NENHUM 2º broadcast: sem e-mail em dobro");
      assert.equal(r2.run.lots_created, 0);
      assert.equal(r2.run.lots_failed, 0);
      const lots = lotsOf(storePath);
      assert.equal(lots.length, 1, "nenhum lote novo");
      assert.equal(lots[0]!.broadcast_id, 4201);
      assert.equal(lots[0]!.status, "scheduled");
      const people = readStore(storePath).store.followup!.people;
      assert.equal(people["1"]!.sends.length, 1, "o envio foi registrado por pessoa");
      assert.equal(people["2"]!.sends.length, 1);
      assert.equal(existsSync(pendingBroadcastSidecarPath(storePath, "followup")) ? readPendingBroadcastSidecar(storePath, "followup").length : 0, 0, "registro limpo");
    } finally {
      mock.timers.reset();
    }
  });

  it("o lote é gravado com o broadcast_id ANTES de agendar (store são: o afterCreate roda)", async () => {
    const storePath = tempStore();
    let seenDuringCreateToPatch: { id: number | null; status: string } | null = null;
    const k = fakeKit();
    const base = k.deps.updateBroadcast;
    k.deps.updateBroadcast = async (id, patch) => {
      const l = lotsOf(storePath)[0]!;
      seenDuringCreateToPatch = { id: l.broadcast_id, status: l.status };
      return base(id, patch);
    };
    const r = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, roundDeps(k));
    assert.equal(r.run.lots_created, 1);
    assert.deepEqual(seenDuringCreateToPatch, { id: 4201, status: "created" }, "no PATCH de agendamento o store já tinha o broadcast_id");
  });

  it("registro e store recusam: o rascunho é apagado, a rodada não aborta e o alarme conta", async () => {
    const storePath = tempStore();
    // O store fica ilegível e o registro vira diretório: nenhum dos dois grava.
    const k = fakeKit(() => {
      writeFileSync(storePath, "{ store recusando gravação");
      mkdirSync(pendingBroadcastSidecarPath(storePath, "followup"));
    });
    const r = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, roundDeps(k));
    assert.equal(k.created(), 1);
    assert.ok(k.calls.includes("delete"), "o broadcast sem dono foi apagado (nunca fica sem registro em lugar nenhum)");
    assert.ok(!k.calls.includes("patch"), "nada foi agendado");
    assert.ok(r.run.lots_failed >= 1, "a rodada conta a falha");
    assert.equal((r.lots as Array<{ created?: boolean }>).some((l) => l.created === true), false);
  });

  it("registro que o store não aceita de volta barra a etapa: nada de lote novo", async () => {
    const storePath = tempStore();
    let snapshot = "";
    const k = fakeKit(() => {
      snapshot = readFileSync(storePath, "utf8");
      writeFileSync(storePath, "{ store recusando gravação");
    });
    const d = roundDeps(k);
    mock.timers.enable({ apis: ["Date"], now: day(0) });
    try {
      await assert.rejects(() => runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, d), /CORROMPIDO/);
      // Quando o store volta, o lote dele já está `cancelled`: o registro não bate.
      const raw = JSON.parse(snapshot);
      for (const l of Object.values(raw.followup.lots as Record<string, { status: string }>)) l.status = "cancelled";
      writeFileSync(storePath, JSON.stringify(raw));
      mock.timers.setTime(day(1));
      const r2 = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(1) }, d);
      assert.equal(k.created(), 1, "barrado: nenhum 2º broadcast");
      assert.ok(r2.run.lots_failed >= 1);
      assert.match(JSON.stringify(r2.lots), /pending-broadcasts/);
      assert.equal(readPendingBroadcastSidecar(storePath, "followup").length, 1, "o registro segue de pé até alguém resolver");
    } finally {
      mock.timers.reset();
    }
  });

  it("registro ilegível aborta a rodada, nunca vale como 'sem pendência'", async () => {
    const storePath = tempStore();
    writeFileSync(pendingBroadcastSidecarPath(storePath, "followup"), "{ não é json");
    const k = fakeKit();
    await assert.rejects(() => runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, roundDeps(k)), /ilegível/);
    assert.equal(k.created(), 0);
  });

  it("dry-run com registro ilegível aborta como o --send, sem tocar no registro (#16175)", async () => {
    const storePath = tempStore();
    const sidecar = pendingBroadcastSidecarPath(storePath, "followup");
    writeFileSync(sidecar, "{ não é json");
    const k = fakeKit();
    await assert.rejects(() => runFollowupRound({ storePath, send: false, cfg, snippets, nowMs: day(0) }, roundDeps(k)), /ilegível/);
    assert.equal(k.created(), 0);
    assert.equal(readFileSync(sidecar, "utf8"), "{ não é json");
  });

  it("#16175: dry-run mostra a etapa como barrada quando há broadcast sem registro, sem restaurar nem alertar", async () => {
    const storePath = tempStore();
    let snapshot = "";
    const k = fakeKit(() => {
      snapshot = readFileSync(storePath, "utf8");
      writeFileSync(storePath, "{ store recusando gravação");
    });
    const d = roundDeps(k);
    const sent: unknown[] = [];
    mock.timers.enable({ apis: ["Date"], now: day(0) });
    try {
      await assert.rejects(() => runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: day(0) }, d), /CORROMPIDO/);
      writeFileSync(storePath, snapshot);
      mock.timers.setTime(day(1));
      d.notify = (async (f: unknown) => void sent.push(f)) as unknown as FollowupRoundDeps["notify"];
      const sidecar = pendingBroadcastSidecarPath(storePath, "followup");
      const before = { store: readFileSync(storePath, "utf8"), sidecar: readFileSync(sidecar, "utf8") };
      const r = await runFollowupRound({ storePath, send: false, cfg, snippets, nowMs: day(1) }, d);

      const lots = r.lots as Array<{ kind?: string; dry_run?: boolean; skipped?: string }>;
      const step = lots.find((l) => l.kind === "apoio90" && l.dry_run);
      assert.ok(step, JSON.stringify(lots));
      assert.match(step.skipped ?? "", /pending-broadcasts/);
      assert.equal(r.run.lots_unresolved, 1);
      assert.equal(r.run.lots_failed, 0, "nada foi tentado");
      assert.equal(k.created(), 1, "só o do dia D");
      assert.equal(sent.length, 0, "prévia não alerta o editor");
      assert.equal(readFileSync(storePath, "utf8"), before.store, "store intocado");
      assert.equal(readFileSync(sidecar, "utf8"), before.sidecar, "registro intocado");
    } finally {
      mock.timers.reset();
    }
  });

  it("os dois registros não se misturam: o da escada ignora o das sequências e vice-versa", () => {
    const storePath = tempStore();
    writeFileSync(pendingBroadcastSidecarPath(storePath, "followup"), JSON.stringify([{ lot_id: "apoio90-x", kind: "apoio90", broadcast_id: 9, status: "created", recorded_at: "2026-12-22T00:00:00Z" }]));
    assert.deepEqual(readPendingBroadcastSidecar(storePath), [], "escopo kit não lê o arquivo das sequências");
    assert.equal(readPendingBroadcastSidecar(storePath, "followup").length, 1);
    writeFileSync(pendingBroadcastSidecarPath(storePath), JSON.stringify([{ lot_id: "apoio90-x", kind: "apoio90", broadcast_id: 9, status: "created", recorded_at: "2026-12-22T00:00:00Z" }]));
    assert.throws(() => readPendingBroadcastSidecar(storePath), /ilegível/, "etapa de apoio no registro da escada continua inválida");
  });
});

// ---------------------------------------------------------------------------
// Lote em voo: a releitura do início da rodada não apaga o rascunho em uso
// ---------------------------------------------------------------------------

const NOW = day(0);
function createdLot(over: Record<string, unknown> = {}) {
  return {
    lot_id: "apoio90-2026-04-01-01",
    kind: "apoio90",
    tag_name: "onboarding-apoio90-2026-04-01-01",
    tag_id: TAG,
    broadcast_id: 4201,
    recipient_subscription_ids: ["1", "2"],
    recipient_emails: ["1@x.com", "2@x.com"],
    status: "created",
    created_at: new Date(NOW - 3600_000).toISOString(),
    send_at: null,
    last_reconciled_at: null,
    last_error: null,
    ...over,
  };
}

function storeWith(lot: Record<string, unknown>): string {
  const p = tempStore();
  const { store } = readStore(p);
  (store.followup!.lots as Record<string, unknown>)[lot.lot_id as string] = lot;
  writeStore(store, p);
  return p;
}

function reconcileDeps() {
  const calls: string[] = [];
  return {
    calls,
    deps: {
      async getBroadcast() {
        calls.push("get");
        return { status: "draft", send_at: null, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] };
      },
      async deleteBroadcast() {
        calls.push("delete");
      },
    },
  };
}

describe("#16168 — lote em voo (gravado logo após o createBroadcast) não é relido nem apagado", () => {
  it("isLotInFlight: created recente sim; velho, schedule_failed e outro status não", () => {
    const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
    assert.equal(isLotInFlight({ status: "created", last_attempt_at: at(60_000) }, NOW), true);
    assert.equal(isLotInFlight({ status: "created", last_attempt_at: at(LOT_STALE_AFTER_MS + 1) }, NOW), false);
    assert.equal(isLotInFlight({ status: "created", schedule_failed: true, last_attempt_at: at(60_000) }, NOW), false);
    assert.equal(isLotInFlight({ status: "scheduled", last_attempt_at: at(60_000) }, NOW), false);
    assert.equal(isLotInFlight({ status: "created" }, NOW), false);
    assert.equal(isLotInFlight({ status: "created", last_attempt_at: "lixo" }, NOW), false);
  });

  it("lote recente em voo: nada é lido nem apagado, não conta como não resolvido", async () => {
    const storePath = storeWith(createdLot({ last_attempt_at: new Date(NOW - 60_000).toISOString() }));
    const block = readStore(storePath).store.followup!;
    const k = reconcileDeps();
    const r = await reconcileFollowupLots({ storePath, block, persist: true, nowMs: NOW }, k.deps);
    assert.deepEqual(k.calls, []);
    assert.equal(r.unresolved, 0);
    assert.equal(r.results[0]!.reconciled, "in_flight");
    assert.equal(lotsOf(storePath)[0]!.status, "created", "o store não mudou");
  });

  it("o mesmo lote com atividade velha é relido (rascunho que ninguém agendou é apagado)", async () => {
    const storePath = storeWith(createdLot({ last_attempt_at: new Date(NOW - LOT_STALE_AFTER_MS - 60_000).toISOString() }));
    const block = readStore(storePath).store.followup!;
    const k = reconcileDeps();
    await reconcileFollowupLots({ storePath, block, persist: true, nowMs: NOW }, k.deps);
    assert.ok(k.calls.includes("get"));
    assert.ok(k.calls.includes("delete"));
  });

  it("schedule_failed recente é sempre relido", async () => {
    const storePath = storeWith(createdLot({ schedule_failed: true, last_attempt_at: new Date(NOW - 60_000).toISOString() }));
    const block = readStore(storePath).store.followup!;
    const k = reconcileDeps();
    await reconcileFollowupLots({ storePath, block, persist: true, nowMs: NOW }, k.deps);
    assert.ok(k.calls.includes("get"));
  });

  it("rodada inteira: lote em voo não vira falha, não é apagado e os destinatários não voltam como devidos (duas rodadas dentro da janela de 15 min)", async () => {
    const storePath = storeWith(createdLot({ last_attempt_at: new Date(NOW - 60_000).toISOString() }));
    const k = fakeKit();
    const calls: string[] = [];
    const d = roundDeps(k);
    d.deleteBroadcast = async () => {
      calls.push("delete");
    };
    for (const n of [0, 1]) {
      const r = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: NOW + n * 10 * 60_000 }, d);
      assert.equal(k.created(), 0, `nenhum broadcast novo`);
      assert.equal(r.run.lots_unresolved, 0);
      assert.equal(r.run.lots_failed, 0);
      assert.deepEqual(calls, []);
    }
  });
});

// ---------------------------------------------------------------------------
// Alerta que chega a alguém
// ---------------------------------------------------------------------------

describe("#16168 — registro não resolvido e lote sem proteção alertam o editor e falham a rodada", () => {
  function sidecarOnlyStore(): string {
    // lote no store já `cancelled` + registro dele: o guard não restaura.
    const storePath = storeWith({ ...createdLot(), broadcast_id: null, status: "cancelled" });
    writeFileSync(
      pendingBroadcastSidecarPath(storePath, "followup"),
      JSON.stringify([{ lot_id: "apoio90-2026-04-01-01", kind: "apoio90", broadcast_id: 4201, status: "scheduled", recorded_at: new Date(NOW).toISOString(), patch: {} }]),
    );
    return storePath;
  }

  it("registro não resolvido: notifyEditor urgente + exit 1 mesmo SEM ninguém devido hoje", async () => {
    const storePath = sidecarOnlyStore();
    const k = fakeKit();
    const d = roundDeps(k);
    d.listActiveSubscribers = async () => [];
    const sent: Array<{ check: string; severity?: string; body: string }> = [];
    d.notify = (async (f: { check: string; severity?: string; body: string }) => {
      sent.push(f);
    }) as unknown as FollowupRoundDeps["notify"];
    const r = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: NOW }, d);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.check, "onboarding-followup-pending-broadcast");
    assert.equal(sent[0]!.severity, "urgente");
    assert.equal(r.run.lots_unresolved, 1);
    assert.equal(resolveFollowupExitCode(r.run), 1);
    assert.equal(/@/.test(sent[0]!.body), false, "sem e-mail de assinante no alerta");
  });

  it("lote só no registro (recorded) alerta P2; sem registro (unprotected) alerta P1 e conta falha", async () => {
    const mkRound = async (breakSidecar: boolean) => {
      const storePath = tempStore();
      const k = fakeKit(() => {
        writeFileSync(storePath, "{ store recusando gravação");
        if (breakSidecar) mkdirSync(pendingBroadcastSidecarPath(storePath, "followup"));
      });
      const d = roundDeps(k);
      const sent: Array<{ check: string; severity?: string; priority?: string; body: string }> = [];
      d.notify = (async (f: { check: string; severity?: string; priority?: string; body: string }) => {
        sent.push(f);
      }) as unknown as FollowupRoundDeps["notify"];
      // Com o store fora, a rodada que gravou o registro aborta no fim; a que não gravou segue.
      const r = await runFollowupRound({ storePath, send: true, cfg, snippets, nowMs: NOW }, d).catch(() => null);
      return { sent, r };
    };
    const rec = await mkRound(false);
    assert.equal(rec.sent.length, 1, "lote só no registro também avisa o editor");
    assert.equal(rec.sent[0]!.check, "onboarding-followup-lot-unpersisted");
    assert.equal(rec.sent[0]!.priority, "P2");
    const unp = await mkRound(true);
    assert.equal(unp.sent.length, 1);
    assert.equal(unp.sent[0]!.check, "onboarding-followup-lot-unpersisted");
    assert.equal(unp.sent[0]!.priority, "P1");
    assert.ok(unp.r!.run.lots_failed >= 1);
    assert.equal(/@/.test(unp.sent[0]!.body), false);
  });
});
