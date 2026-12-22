/**
 * test/kit-frio-vigia-ack-15403.test.ts
 *
 * #15403 — a vigia da semanal de frio repausava pelo MESMO broadcast depois
 * que o editor retomava (`paused: false`), porque reavalia sempre a semanal
 * madura mais recente. A retomada agora grava `acknowledged_broadcast_id` e a
 * vigia não mede de novo a reclamação dessa semanal; só uma semanal nova
 * volta a pausar.
 *
 * O estado de pausa passa por JSON + `parseSemanalFrioPauseState` em cada
 * leitura, como o arquivo real em `data/kit-frio/semanal-pause.json`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  acknowledgedSemanalBroadcastId,
  buildSemanalFrioVigiaAlarmBody,
  decideSemanalFrioVigia,
  parseSemanalFrioPauseState,
  type SemanalFrioPauseState,
} from "../scripts/lib/kit-frio.ts";
import { runKitFrioSync, type KitFrioDeps } from "../scripts/sync-kit-frio.ts";

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse("2026-12-12T08:30:00Z");

const cfgFrioOn = {
  kit: {
    frio: { enabled: true, semanal_enabled: true, segmento_exclui_frio_confirmado: true },
    diaria_exclusion_segment: { enabled: true, segment_id: 599796 },
  },
};

const X = 27495371; // a semanal de 07/12 que disparou a pausa real
const Y = 27600000;
const recipients = (id: number) => Array.from({ length: 405 }, (_, i) => `p${i}-${id}@x.com`);

/** Arquivo de pausa em memória, relido via parser a cada rodada. */
function pauseFile(initial: SemanalFrioPauseState | null) {
  let raw: string | null = initial === null ? null : JSON.stringify(initial);
  return {
    read: () => parseSemanalFrioPauseState(raw),
    write: (s: SemanalFrioPauseState) => {
      raw = JSON.stringify(s);
    },
    set: (s: SemanalFrioPauseState | null) => {
      raw = s === null ? null : JSON.stringify(s);
    },
    current: () => (raw === null ? null : (JSON.parse(raw) as SemanalFrioPauseState)),
  };
}

function deps(opts: {
  file: ReturnType<typeof pauseFile>;
  semanais: { id: number; daysAgo: number }[];
  complained: string[];
  alarms: { reasons: string[]; broadcastId?: number }[];
}): KitFrioDeps {
  return {
    apoiadores: () => "sem-protecao",
    nowMs: NOW,
    log: () => {},
    readDiariaRegistry: () => [],
    readSemanalRegistry: () =>
      opts.semanais.map((s) => ({ broadcastId: s.id, sentAt: new Date(NOW - s.daysAgo * DAY).toISOString(), edition: `s${s.id}` })),
    listKitActive: async () => [],
    fetchEngagement: async (id) => ({ broadcastId: id, delivered: recipients(id), opens: [], clicks: [] }),
    findTagId: async () => 900,
    tag: async () => {},
    untag: async () => {},
    listComplainedEmails: async () => opts.complained,
    readPause: opts.file.read,
    writePause: opts.file.write,
    raiseAlarm: (reasons, broadcastId) => void opts.alarms.push({ reasons, broadcastId }),
    appendLog: () => {},
  };
}

describe("vigia da semanal de frio: retomada reconhecida não repausa pelo mesmo broadcast (#15403)", () => {
  it("REGRESSÃO: pausa por X, retomada com ack de X, nova rodada com o mesmo X não repausa; Y acima do limiar repausa", async () => {
    const file = pauseFile(null);
    const alarms: { reasons: string[]; broadcastId?: number }[] = [];
    const complainedX = [`p0-${X}@x.com`]; // 1/405 = 0,25% > 0,1%

    // 1) X maduro com reclamação acima do limiar ⇒ pausa, com o id de X gravado.
    const r1 = await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, semanais: [{ id: X, daysAgo: 5 }], complained: complainedX, alarms }));
    assert.equal(r1.vigia?.pause, true);
    assert.equal(file.current()?.paused, true);
    assert.equal(file.current()?.broadcast_id, X);
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0]!.broadcastId, X);

    // 2) Editor retoma reconhecendo X.
    file.set({ paused: false, acknowledged_broadcast_id: X });
    const r2 = await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, semanais: [{ id: X, daysAgo: 5 }], complained: complainedX, alarms }));
    assert.equal(r2.vigia?.pause, false, "mesmo X com ack não pausa");
    assert.equal(file.current()?.paused, false, "retomada sobrevive à rodada seguinte");
    assert.equal(file.current()?.acknowledged_broadcast_id, X);
    assert.equal(alarms.length, 1, "nenhum alarme novo");
    assert.ok(r2.vigia && !r2.vigia.pause && r2.vigia.notes.some((n) => n.includes(String(X))));

    // 3) Semanal nova Y madura, acima do limiar ⇒ repausa por Y.
    const complainedY = [...complainedX, `p0-${Y}@x.com`];
    const r3 = await runKitFrioSync(
      cfgFrioOn,
      { push: true },
      deps({ file, semanais: [{ id: X, daysAgo: 12 }, { id: Y, daysAgo: 5 }], complained: complainedY, alarms }),
    );
    assert.equal(r3.vigia?.pause, true);
    assert.equal(file.current()?.paused, true);
    assert.equal(file.current()?.broadcast_id, Y);
    assert.equal(alarms.at(-1)!.broadcastId, Y);
  });

  it("controle: retomada SEM ack (só paused:false, formato anterior ao fix) repausa pelo mesmo X", async () => {
    const file = pauseFile({ paused: false });
    const alarms: { reasons: string[]; broadcastId?: number }[] = [];
    const r = await runKitFrioSync(
      cfgFrioOn,
      { push: true },
      deps({ file, semanais: [{ id: X, daysAgo: 5 }], complained: [`p0-${X}@x.com`], alarms }),
    );
    assert.equal(r.vigia?.pause, true);
    assert.equal(file.current()?.paused, true);
  });

  it("ack de X com a semanal nova Y ainda imatura: a madura mais recente segue X, reconhecida ⇒ não pausa", async () => {
    // Y enviada há 1 dia (imatura): a madura mais recente ainda é X, reconhecida ⇒ sem pausa.
    const file = pauseFile({ paused: false, acknowledged_broadcast_id: X });
    const alarms: { reasons: string[]; broadcastId?: number }[] = [];
    const r = await runKitFrioSync(
      cfgFrioOn,
      { push: true },
      deps({ file, semanais: [{ id: X, daysAgo: 6 }, { id: Y, daysAgo: 1 }], complained: [`p0-${X}@x.com`, `p0-${Y}@x.com`], alarms }),
    );
    assert.equal(r.vigia?.pause, false);
    assert.equal(alarms.length, 0);
  });

  it("só trocar paused pra false num arquivo gravado pela vigia (broadcast_id presente) conta como ack desse broadcast", async () => {
    const file = pauseFile({ paused: false, since: "2026-12-12T08:34:48.288Z", reasons: ["x"], broadcast_id: X });
    const alarms: { reasons: string[]; broadcastId?: number }[] = [];
    const r = await runKitFrioSync(
      cfgFrioOn,
      { push: true },
      deps({ file, semanais: [{ id: X, daysAgo: 5 }], complained: [`p0-${X}@x.com`], alarms }),
    );
    assert.equal(r.vigia?.pause, false);
    assert.equal(file.current()?.paused, false);
  });
});

describe("estado de pausa e texto do alarme (#15403)", () => {
  it("parser preserva broadcast_id e acknowledged_broadcast_id válidos e descarta inválidos", () => {
    const s = parseSemanalFrioPauseState(JSON.stringify({ paused: false, broadcast_id: 10, acknowledged_broadcast_id: 11 }));
    assert.equal(s.broadcast_id, 10);
    assert.equal(s.acknowledged_broadcast_id, 11);
    for (const bad of ["\"11\"", "0", "-3", "1.5", "null"]) {
      const b = parseSemanalFrioPauseState(`{"paused": false, "acknowledged_broadcast_id": ${bad}}`);
      assert.equal(b.paused, false);
      assert.equal(b.acknowledged_broadcast_id, undefined, `ack inválido ${bad} descartado`);
    }
  });

  it("acknowledgedSemanalBroadcastId: ack explícito vence; pausado sem ack não reconhece nada", () => {
    assert.equal(acknowledgedSemanalBroadcastId({ paused: false, acknowledged_broadcast_id: 7, broadcast_id: 8 }), 7);
    assert.equal(acknowledgedSemanalBroadcastId({ paused: false, broadcast_id: 8 }), 8);
    assert.equal(acknowledgedSemanalBroadcastId({ paused: true, broadcast_id: 8 }), undefined);
    assert.equal(acknowledgedSemanalBroadcastId({ paused: false }), undefined);
    assert.equal(acknowledgedSemanalBroadcastId(undefined), undefined);
  });

  it("decideSemanalFrioVigia com ack: nota explica, Gmail segue podendo pausar", () => {
    const ok = decideSemanalFrioVigia({ semanalDelivered: 0, semanalComplained: 0, gmailOpenRatesBefore: [], gmailOpenRatesAfter: [], semanalAcknowledgedBroadcastId: X });
    assert.ok(!ok.pause && ok.notes.some((n) => n.includes("acknowledged_broadcast_id")));
    const gmail = decideSemanalFrioVigia({
      semanalDelivered: 0,
      semanalComplained: 0,
      gmailOpenRatesBefore: [0.4, 0.4, 0.4],
      gmailOpenRatesAfter: [0.3, 0.3, 0.3],
      semanalAcknowledgedBroadcastId: X,
    });
    assert.equal(gmail.pause, true);
  });

  it("texto do alarme aponta o caminho que funciona (ack com o id), não 'apagar o arquivo'", () => {
    const body = buildSemanalFrioVigiaAlarmBody(["reclamação alta"], X);
    assert.ok(body.includes(`"acknowledged_broadcast_id": ${X}`));
    assert.ok(body.includes("- reclamação alta"));
    assert.ok(!/Pra retomar depois de investigar: apagar o arquivo/.test(body));
    const gmailOnly = buildSemanalFrioVigiaAlarmBody(["queda no Gmail"], undefined);
    assert.ok(gmailOnly.includes("{\"paused\": false}"));
  });
});
