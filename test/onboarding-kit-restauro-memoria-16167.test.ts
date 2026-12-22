/**
 * test/onboarding-kit-restauro-memoria-16167.test.ts
 *
 * Regressão #16167: a proteção da #16159 (registro de último recurso,
 * `<store>.pending-broadcasts.json`) só valia para uma segunda rodada no MESMO
 * dia. `main()` lê o store e passa essa cópia a `runNormalPlan`; o guard
 * devolvia o lote só ao DISCO. `reconcileOpenLots`, o plano e o `claimLot` do
 * dia seguinte seguiam com a cópia velha (lote `pending` sem `broadcast_id`,
 * entradas sem o envio registrado): o `claimLot` procura por kind + data de
 * hoje, não acha o lote de ontem e cria outro. Boas-vindas em dobro.
 *
 * O teste principal percorre a ordem REAL da produção (`runNormalPlan`, que
 * `main()` chama): guard, releitura, reconciliação, plano, lote, cruzando a
 * data (dia D, depois D+1 via `mock.timers` de `Date`). Só o transporte é
 * dublê: Kit, alerta ao editor e a gravação que falha no dia D. Nenhuma rede,
 * nenhum store real.
 *
 * Fonte do formato do Kit nos dublês: a mesma de
 * test/onboarding-kit-broadcast-window-16159.test.ts, que segue o mock HTTP
 * de test/_helpers/mock-kit-onboarding.ts (broadcast `{id, status, send_at,
 * subscriber_filter}`, filtro `[{ all: [{ type: "tag", ids: [tag] }] }]`).
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  runNormalPlan,
  rereadStoreAfterGuard,
  readPendingBroadcastSidecar,
  pendingBroadcastSidecarPath,
  type NormalPlanCtx,
  type NormalPlanDeps,
} from "../scripts/onboarding-kit-transport-run.ts";
import { readStore } from "../scripts/lib/onboarding-store.ts";
import type { PilotKitDeps } from "../scripts/lib/onboarding-kit-pilot.ts";
import type { KitConfig } from "../scripts/lib/kit-config.ts";
import { startMockKitOnboarding } from "./_helpers/mock-kit-onboarding.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = resolve(ROOT, "scripts", "onboarding-kit-transport-run.ts");
const TAG = 25079126;
const EMAIL = "n501@example.com";
/** 09:05 em Brasília (UTC-3) de 21/12/2026 e do dia seguinte. */
const DAY_D = Date.UTC(2026, 11, 21, 12, 5);
const DAY_D1 = Date.UTC(2026, 11, 22, 12, 5);

function entry(id: string, createdSec: number) {
  return {
    subscription_id: id,
    kit_subscriber_id: Number(id),
    email: EMAIL,
    status_detectado: "active",
    created_at: createdSec,
    detected_at: new Date(createdSec * 1000).toISOString(),
    email1_sent_at: null,
    email1_brevo_id: null,
    email2_sent_at: null,
    email2_brevo_id: null,
    email3_state: "pending",
    email3_campaign_id: null,
    email3_decided_at: null,
  };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "onb-16167-"));
  const storePath = join(dir, "store.json");
  writeFileSync(
    storePath,
    JSON.stringify({
      version: 1,
      last_detection_cursor: Math.floor(DAY_D / 1000),
      last_detection_backend: "kit",
      d10_brevo_list_id: null,
      entries: { "501": entry("501", Math.floor(DAY_D / 1000) - 9000) },
      kit_transport: { lots: {} },
    }),
  );
  const snippetsDir = join(dir, "snippets");
  mkdirSync(snippetsDir, { recursive: true });
  for (const n of [1, 2, 3]) {
    writeFileSync(join(snippetsDir, `onboarding-${n}.md`), `<!-- assunto: "assunto ${n}" preview_text: "preview ${n}" -->\nCorpo ${n}.\n`);
  }
  return { dir, storePath, snippetsDir };
}

/** Kit falso com estado: o broadcast criado no dia D sai e, no D+1, está `completed`. */
function fakeKit() {
  const calls: string[] = [];
  const bc: { status: string; send_at: string | null } = { status: "draft", send_at: null };
  let created = 0;
  const kit: PilotKitDeps = {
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
      return { id: 4000 + created, status: "draft", send_at: null };
    },
    async getBroadcast() {
      return { ...bc, subscriber_filter: [{ all: [{ type: "tag", ids: [TAG] }] }] };
    },
    async updateBroadcast(_id, patch) {
      calls.push("update");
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
  return { kit, calls, created: () => created, markSent: () => (bc.status = "completed") };
}

function ctxOf(t: { storePath: string; snippetsDir: string }, send: boolean, deps: Partial<NormalPlanDeps>): NormalPlanCtx {
  // Como `main()`: lê o store ANTES e passa essa cópia ao plano.
  const { store } = readStore(t.storePath);
  return {
    args: {
      send,
      reconcileOnly: false,
      storePath: t.storePath,
      snippetsDir: t.snippetsDir,
      pilot: false,
      pilotAllowUnechoedFilter: false,
      skipIfDisabled: false,
    },
    onboardingCfg: { email2_days: 3, email3_days: 10, email3_grace_days: 10 } as NormalPlanCtx["onboardingCfg"],
    store,
    kitCfg: { apiKey: "fixture_fake_kit_key_do_not_use" } as unknown as KitConfig,
    kitTransportEnabled: true,
    storePath: t.storePath,
    refreshOpts: { spacingMs: 0, retryDelayMs: 0, sleep: async () => {} },
    deps,
  };
}

const counters = () => ({ lots_created: 0, lots_failed: 0, lots_unverified: 0, blocked_concurrent: 0, refresh_candidates: 0, refresh_failed: 0, content_skipped: 0 });

function baseDeps(k: ReturnType<typeof fakeKit>, notified: string[]): Partial<NormalPlanDeps> {
  return {
    kit: k.kit,
    getBroadcast: (id) => k.kit.getBroadcast(id) as ReturnType<NormalPlanDeps["getBroadcast"]>,
    deleteBroadcast: (id) => k.kit.deleteBroadcast(id),
    getAccountId: async () => "111",
    fetchSubscription: async () => ({ status: "active", stats: null, resolvedKitId: 501 }),
    notify: (async (n: { check: string }) => {
      notified.push(n.check);
    }) as unknown as NormalPlanDeps["notify"],
  };
}

const writeFails = () => {
  throw new Error("lock excedeu 30 s");
};

describe("#16167 — o lote restaurado do registro chega ao plano do dia seguinte", () => {
  it("D: o store recusa a gravação e o e-mail sai; D+1: a rodada NÃO cria outro lote (ordem real da produção)", async () => {
    const t = setup();
    const k = fakeKit();
    const notified: string[] = [];
    mock.timers.enable({ apis: ["Date"], now: DAY_D });
    try {
      // --- Dia D, 09:05 BRT: store recusa toda gravação depois do createBroadcast ---
      const c1 = counters();
      const s1 = await runNormalPlan(ctxOf(t, true, { ...baseDeps(k, notified), persistLot: writeFails }), c1);
      assert.equal(k.created(), 1, "o e-mail 1 saiu no dia D");
      assert.ok(k.calls.includes("update"), "e foi agendado");
      const lotsD = (s1.lots as Array<Record<string, unknown>>).filter((l) => l.created === true);
      assert.equal(lotsD.length, 1);
      assert.equal(lotsD[0]!.recorded_in_sidecar, true, "o lote foi pro registro de último recurso");
      const onDiskD = readStore(t.storePath).store;
      const lotIdD = Object.keys(onDiskD.kit_transport!.lots)[0]!;
      assert.equal(onDiskD.kit_transport!.lots[lotIdD]!.broadcast_id, null, "o store não tem o broadcast_id");
      assert.equal(onDiskD.entries["501"]!.email1_sent_at, null, "nem o envio na entrada");
      assert.equal(readPendingBroadcastSidecar(t.storePath).length, 1);

      // --- Dia D+1, 09:05 BRT: o broadcast do dia D já saiu ---
      mock.timers.setTime(DAY_D1);
      k.markSent();
      const c2 = counters();
      const s2 = await runNormalPlan(ctxOf(t, true, baseDeps(k, notified)), c2);

      assert.deepEqual(s2.pending_broadcasts_restored, [lotIdD], "o guard devolveu o lote ao store");
      assert.equal(k.created(), 1, "NENHUM 2º broadcast: sem boas-vindas em dobro");
      const after = readStore(t.storePath).store;
      assert.deepEqual(Object.keys(after.kit_transport!.lots), [lotIdD], "nenhum lote novo");
      assert.equal(after.kit_transport!.lots[lotIdD]!.broadcast_id, 4001);
      assert.equal(after.kit_transport!.lots[lotIdD]!.status, "completed", "a reconciliação viu o lote restaurado e o releu no Kit");
      assert.ok(after.entries["501"]!.email1_sent_at, "a entrada tem o envio registrado");
      assert.equal(c2.lots_created, 0);
      assert.equal(c2.lots_failed, 0);
      assert.equal(existsSync(pendingBroadcastSidecarPath(t.storePath)) ? readPendingBroadcastSidecar(t.storePath).length : 0, 0, "registro limpo");
    } finally {
      mock.timers.reset();
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("D+1 em dry-run: o preview barra o kind em vez de prometer recriar o lote", async () => {
    const t = setup();
    const k = fakeKit();
    mock.timers.enable({ apis: ["Date"], now: DAY_D });
    try {
      await runNormalPlan(ctxOf(t, true, { ...baseDeps(k, []), persistLot: writeFails }), counters());
      mock.timers.setTime(DAY_D1);
      const dry = await runNormalPlan(ctxOf(t, false, baseDeps(k, [])), counters());
      const lots = dry.lots as Array<Record<string, unknown>>;
      assert.equal(lots[0]!.kind, "email1");
      assert.match(String(lots[0]!.skipped), /pending-broadcasts/);
      assert.equal(lots[0]!.reconciliation, undefined, "não prevê recreate_after_timeout");
      assert.equal(k.created(), 1);
      assert.equal(readPendingBroadcastSidecar(t.storePath).length, 1, "dry-run não restaura nem apaga o registro");
    } finally {
      mock.timers.reset();
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("registro que não se resolve (store com outro lote) barra o kind no D+1", async () => {
    const t = setup();
    const k = fakeKit();
    mock.timers.enable({ apis: ["Date"], now: DAY_D });
    try {
      await runNormalPlan(ctxOf(t, true, { ...baseDeps(k, []), persistLot: writeFails }), counters());
      // alguém regravou o lote no store à mão com outro estado: o guard não restaura.
      const raw = JSON.parse(readFileSync(t.storePath, "utf8"));
      const lotId = Object.keys(raw.kit_transport.lots)[0]!;
      raw.kit_transport.lots[lotId].status = "cancelled";
      writeFileSync(t.storePath, JSON.stringify(raw));
      mock.timers.setTime(DAY_D1);
      const notified: string[] = [];
      const c = counters();
      const s = await runNormalPlan(ctxOf(t, true, baseDeps(k, notified)), c);
      assert.equal(k.created(), 1, "barrado: nada de lote novo");
      assert.equal(c.lots_failed, 1);
      assert.ok(notified.includes("onboarding-kit-pending-broadcast"));
      assert.match(JSON.stringify(s.lots), /pending-broadcasts/);
    } finally {
      mock.timers.reset();
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

describe("#16167 — releitura do store depois do guard", () => {
  it("store ilegível na releitura LANÇA (a rodada aborta, nunca segue sobre um store vazio)", () => {
    const dir = mkdtempSync(join(tmpdir(), "onb-16167-bad-"));
    try {
      const storePath = join(dir, "store.json");
      writeFileSync(storePath, "{ isto não é json");
      assert.throws(() => rereadStoreAfterGuard(storePath), /CORROMPIDO.*releitura/s);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a rodada com store que corrompe entre a leitura do main e a releitura aborta sem tocar no Kit", async () => {
    const t = setup();
    const k = fakeKit();
    try {
      const ctx = ctxOf(t, true, baseDeps(k, []));
      writeFileSync(t.storePath, "{ corrompido depois da leitura do main");
      await assert.rejects(() => runNormalPlan(ctx, counters()), /CORROMPIDO/);
      assert.equal(k.created(), 0);
      assert.equal(k.calls.length, 0);
    } finally {
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});

/** Os modos que leem o store direto (`--cancel-lot`, `--approve-email3-lot`, `--reconcile`) via subprocesso + mock HTTP local. */
function runExecutor(args: string[], kitUrl: string): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, ...args], {
      cwd: ROOT,
      env: { ...process.env, KIT_API_KEY: "fixture_fake_kit_key_do_not_use", KIT_API_URL: kitUrl },
      timeout: 60_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d) => (stdout += d.toString()));
    child.stderr?.on("data", (d) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (status) => resolvePromise({ status, stdout, stderr }));
  });
}

describe("#16167 — --cancel-lot, --approve-email3-lot e --reconcile enxergam o registro de último recurso", () => {
  function withSidecar() {
    const t = setup();
    const lotId = "email1-2026-12-21-01";
    const raw = JSON.parse(readFileSync(t.storePath, "utf8"));
    raw.kit_transport.lots[lotId] = {
      lot_id: lotId,
      kind: "email1",
      tag_name: `onboarding-${lotId}`,
      tag_id: TAG,
      broadcast_id: null,
      recipient_subscription_ids: ["501"],
      recipient_emails: [EMAIL],
      status: "pending",
      created_at: new Date(DAY_D).toISOString(),
      send_at: null,
      last_reconciled_at: null,
      last_error: null,
    };
    writeFileSync(t.storePath, JSON.stringify(raw));
    writeFileSync(
      pendingBroadcastSidecarPath(t.storePath),
      JSON.stringify([{ lot_id: lotId, kind: "email1", broadcast_id: 4242, status: "scheduled", recorded_at: new Date(DAY_D).toISOString(), patch: {} }]),
    );
    const config = join(t.dir, "platform.config.json");
    writeFileSync(config, JSON.stringify({ publishing: { newsletter: { subscriber_backend: "kit" } }, onboarding: { kit_transport: { enabled: true } } }));
    return { ...t, lotId, config };
  }

  it("--cancel-lot não diz 'nada a apagar': aponta o broadcast do registro e não toca no Kit", async () => {
    const t = withSidecar();
    const { server, url, hits } = await startMockKitOnboarding({});
    try {
      const r = await runExecutor(["--cancel-lot", t.lotId, "--config", t.config, "--store", t.storePath], url);
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /broadcast 4242 existe no Kit/);
      assert.doesNotMatch(r.stderr, /nada a apagar/);
      assert.equal(hits.filter((h) => h.startsWith("DELETE")).length, 0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("--approve-email3-lot recusa o lote que só existe no registro", async () => {
    const t = withSidecar();
    const raw = JSON.parse(readFileSync(t.storePath, "utf8"));
    const email3 = "email3-2026-12-21-01";
    raw.kit_transport.lots[email3] = { ...raw.kit_transport.lots[t.lotId], lot_id: email3, kind: "email3" };
    writeFileSync(t.storePath, JSON.stringify(raw));
    writeFileSync(
      pendingBroadcastSidecarPath(t.storePath),
      JSON.stringify([{ lot_id: email3, kind: "email3", broadcast_id: 4343, status: "scheduled", recorded_at: new Date(DAY_D).toISOString(), patch: {} }]),
    );
    const { server, url, hits } = await startMockKitOnboarding({});
    try {
      const r = await runExecutor(["--approve-email3-lot", email3, "--send-at", "2026-12-22T15:00:00Z", "--config", t.config, "--store", t.storePath], url);
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /broadcast 4343 existe no Kit/);
      assert.equal(hits.filter((h) => h.startsWith("PATCH")).length, 0);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(t.dir, { recursive: true, force: true });
    }
  });

  it("--reconcile lista o lote que só existe no registro (sem ele, parecia 'nada pendente')", async () => {
    const t = withSidecar();
    const { server, url } = await startMockKitOnboarding({});
    try {
      const r = await runExecutor(["--reconcile", "--config", t.config, "--store", t.storePath], url);
      assert.equal(r.status, 0, r.stderr);
      const out = JSON.parse(r.stdout) as { pending_broadcasts_not_in_store?: Array<{ lot_id: string; broadcast_id: number }> };
      assert.deepEqual(out.pending_broadcasts_not_in_store, [{ lot_id: t.lotId, kind: "email1", broadcast_id: 4242 }]);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
      rmSync(t.dir, { recursive: true, force: true });
    }
  });
});
