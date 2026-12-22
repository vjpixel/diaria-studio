/**
 * test/kit-frio-vigia-ack-gmail-15509.test.ts
 *
 * #15509 — com a semanal madura mais recente já reconhecida
 * (`acknowledged_broadcast_id === X`), uma pausa da vigia por OUTRO motivo
 * (queda da abertura da diária no Gmail) gravava o `semanal-pause.json` novo
 * sem o ack. Retomado depois com `{"paused": false}` (o que o alarme
 * mandava), a rodada seguinte media a reclamação de X de novo e repausava
 * pelo dado que o editor já tinha avaliado.
 *
 * Fix: a pausa nova carrega o ack vigente, e o texto de retomada do alarme
 * manda manter `acknowledged_broadcast_id: X`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildSemanalFrioVigiaAlarmBody,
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

const X = 27495371;
const semanalRecipients = Array.from({ length: 405 }, (_, i) => `p${i}-${X}@x.com`);
// 1/405 = 0,25% > 0,1%: reclamação de X acima do limiar se for medida.
const complainedX = [`p0-${X}@x.com`];

const gmail = Array.from({ length: 10 }, (_, i) => `g${i}@gmail.com`);
// X saiu há 10 dias; diárias maduras antes (11-13 dias) e depois (5-7 dias).
const DIARIA_BEFORE = [1001, 1002, 1003];
const DIARIA_AFTER = [2001, 2002, 2003];

function pauseFile(initial: SemanalFrioPauseState | null) {
  let raw: string | null = initial === null ? null : JSON.stringify(initial);
  return {
    read: () => parseSemanalFrioPauseState(raw),
    write: (s: SemanalFrioPauseState) => {
      raw = JSON.stringify(s);
    },
    set: (s: SemanalFrioPauseState) => {
      raw = JSON.stringify(s);
    },
    current: () => (raw === null ? null : (JSON.parse(raw) as SemanalFrioPauseState)),
  };
}

type Alarm = { reasons: string[]; broadcastId?: number; ack?: number };

function deps(opts: { file: ReturnType<typeof pauseFile>; gmailDrop: boolean; alarms: Alarm[] }): KitFrioDeps {
  const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();
  return {
    apoiadores: () => "sem-protecao",
    nowMs: NOW,
    log: () => {},
    readDiariaRegistry: () => [
      ...DIARIA_BEFORE.map((id, i) => ({ broadcastId: id, sentAt: iso(11 + i), edition: `d${id}` })),
      ...DIARIA_AFTER.map((id, i) => ({ broadcastId: id, sentAt: iso(5 + i), edition: `d${id}` })),
    ],
    readSemanalRegistry: () => [{ broadcastId: X, sentAt: iso(10), edition: `s${X}` }],
    listKitActive: async () => [],
    fetchEngagement: async (id) => {
      if (id === X) return { broadcastId: id, delivered: semanalRecipients, opens: [], clicks: [] };
      // 40% de abertura no Gmail antes; depois 10% (queda) ou 40% (estável).
      const opensN = DIARIA_AFTER.includes(id) && opts.gmailDrop ? 1 : 4;
      return { broadcastId: id, delivered: gmail, opens: gmail.slice(0, opensN), clicks: [] };
    },
    findTagId: async () => 900,
    tag: async () => {},
    untag: async () => {},
    listComplainedEmails: async () => complainedX,
    readPause: opts.file.read,
    writePause: opts.file.write,
    raiseAlarm: (reasons, broadcastId, ack) => void opts.alarms.push({ reasons, broadcastId, ack }),
    appendLog: () => {},
  };
}

describe("vigia: pausa pela queda no Gmail preserva o ack vigente (#15509)", () => {
  it("REGRESSÃO: ack de X → pausa por Gmail grava o ack → retomada só trocando paused não mede X de novo", async () => {
    const file = pauseFile({ paused: false, acknowledged_broadcast_id: X });
    const alarms: Alarm[] = [];

    // 1) Queda no Gmail ⇒ pausa; X segue reconhecida (não medida).
    const r1 = await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, gmailDrop: true, alarms }));
    assert.equal(r1.vigia?.pause, true);
    assert.ok(r1.vigia?.pause && r1.vigia.reasons.some((r) => r.includes("Gmail")));
    const paused = file.current();
    assert.equal(paused?.paused, true);
    assert.equal(paused?.broadcast_id, undefined, "pausa não veio da reclamação de X");
    assert.equal(paused?.acknowledged_broadcast_id, X, "ack vigente carregado na pausa nova");
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0]!.broadcastId, undefined);
    assert.equal(alarms[0]!.ack, X, "alarme recebe o ack pra o texto de retomada");

    // 2) Editor retoma trocando só `paused` no arquivo gravado; Gmail volta ao normal.
    file.set({ ...paused!, paused: false });
    const r2 = await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, gmailDrop: false, alarms }));
    assert.equal(r2.vigia?.pause, false, "X reconhecida não é medida de novo");
    assert.equal(file.current()?.paused, false);
    assert.equal(alarms.length, 1, "nenhum alarme novo");
  });

  it("controle: retomada com só {paused:false} (sem ack) repausa pela reclamação de X", async () => {
    const file = pauseFile({ paused: false });
    const alarms: Alarm[] = [];
    const r = await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, gmailDrop: false, alarms }));
    assert.equal(r.vigia?.pause, true);
    assert.equal(file.current()?.broadcast_id, X);
  });

  it("pausa por Gmail sem ack vigente não inventa acknowledged_broadcast_id", async () => {
    const file = pauseFile({ paused: false });
    const alarms: Alarm[] = [];
    // Sem ack, X é medida (reclamação acima do limiar) — o ack só vem da retomada.
    await runKitFrioSync(cfgFrioOn, { push: true }, deps({ file, gmailDrop: true, alarms }));
    assert.equal(file.current()?.acknowledged_broadcast_id, undefined);
    assert.equal(alarms[0]!.ack, undefined);
  });
});

describe("texto do alarme com ack vigente (#15509)", () => {
  it("pausa por Gmail com ack: retomada manda manter o acknowledged_broadcast_id", () => {
    const body = buildSemanalFrioVigiaAlarmBody(["queda no Gmail"], undefined, X);
    assert.ok(body.includes(`"acknowledged_broadcast_id": ${X}`));
    assert.ok(body.includes("Gmail"));
  });

  it("sem ack e sem broadcast: texto antigo (só paused:false)", () => {
    const body = buildSemanalFrioVigiaAlarmBody(["queda no Gmail"], undefined);
    assert.ok(body.includes("{\"paused\": false}"));
    assert.ok(!body.includes("acknowledged_broadcast_id"));
  });

  it("pausa pela reclamação de um broadcast: o id medido vence o ack antigo", () => {
    const body = buildSemanalFrioVigiaAlarmBody(["reclamação"], 99, X);
    assert.ok(body.includes(`"acknowledged_broadcast_id": 99`));
    assert.ok(!body.includes(`"acknowledged_broadcast_id": ${X}`));
  });
});
