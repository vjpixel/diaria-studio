/**
 * test/onboarding-apoio-tempo-12569.test.ts (#12569)
 *
 * Decisão do editor de 27/12/2026: os 4 pedidos de apoio saem na ordem para a
 * base inteira, contados da assinatura original, com 60 dias entre eles, e o
 * texto diz o tempo real de cada pessoa. Quem já passava de 30 dias no
 * lançamento só entra em 05/01/2027.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  apoioContentGate,
  apoioStepDue,
  applyOriginalSignups,
  groupByTempo,
  parseFollowupSnippet,
  renderTempo,
  resolveFollowupConfig,
  tempoLabel,
  type FollowupPerson,
  type FollowupSnippets,
} from "../scripts/lib/onboarding-followup.ts";
import { claimFollowupLot, readOriginalSignups, runFollowupRound, stampFollowupRun, type FollowupRoundDeps } from "../scripts/onboarding-followup-run.ts";
import { openDiariaSubscribersDb } from "../scripts/lib/diaria-subscribers-db.ts";
import { emptyStore, readStore, writeStore } from "../scripts/lib/onboarding-store.ts";

const DAY = 86_400;
const sec = (iso: string) => Date.parse(iso) / 1000;
const T0 = sec("2026-01-01T12:05:00Z");
const iso = (s: number) => new Date(s * 1000).toISOString();
const person = (over: Partial<FollowupPerson> = {}): FollowupPerson => ({ kit_subscriber_id: 1, email: "1@x.com", cadastro_at: null, sends: [], ...over });

/** Dias (desde o cadastro) em que cada etapa sai, com uma rodada por dia. */
function simulate(from: number, to: number): [string, number][] {
  const p = person();
  const out: [string, number][] = [];
  for (let d = from; d <= to; d++) {
    const step = apoioStepDue(T0, T0 + d * DAY, p);
    if (!step) continue;
    // O envio sai 5 minutos depois da rodada.
    p.sends.push({ step, at: iso(T0 + d * DAY + 300), lot_id: `${step}-${d}` });
    out.push([step, d]);
  }
  return out;
}

describe("#12569 ordem e intervalo dos pedidos de apoio", () => {
  it("assinante novo recebe em D+30, 90, 180 e 360", () => {
    assert.deepEqual(simulate(0, 800), [["apoio30", 30], ["apoio90", 90], ["apoio180", 180], ["apoio360", 360]]);
  });

  it("quem já tem 110 dias começa pelo 1º; quem passou de um ano recebe de 60 em 60 dias", () => {
    assert.deepEqual(simulate(110, 800), [["apoio30", 110], ["apoio90", 170], ["apoio180", 230], ["apoio360", 360]]);
    assert.deepEqual(simulate(400, 900), [["apoio30", 400], ["apoio90", 460], ["apoio180", 520], ["apoio360", 580]]);
  });

  it("pulo por apoiar também conta no intervalo; data ilegível não libera envio", () => {
    const pulou = person({ skips: [{ step: "apoio30", at: iso(T0 + 400 * DAY), motivo: "apoia" }] });
    assert.equal(apoioStepDue(T0, T0 + 401 * DAY, pulou), null);
    assert.equal(apoioStepDue(T0, T0 + 460 * DAY, pulou), "apoio90");
    assert.equal(apoioStepDue(T0, T0 + 900 * DAY, person({ sends: [{ step: "apoio30", at: "?", lot_id: "l" }] })), null);
  });
});

describe("#12569 tempo no texto", () => {
  it("meses de 30 dias até onze, um ano em D+360, mais de um ano depois do 13º mês", () => {
    const casos: [number, string][] = [
      [30, "um mês"], [59.9, "um mês"], [90, "três meses"], [125, "quatro meses"], [180, "seis meses"],
      [359, "onze meses"], [360, "um ano"], [389, "um ano"], [390, "mais de um ano"], [2000, "mais de um ano"],
    ];
    for (const [dias, label] of casos) assert.equal(tempoLabel(dias), label, String(dias));
    assert.equal(renderTempo("{{TEMPO_INICIO}} depois, há {{TEMPO}}", 125), "Quatro meses depois, há quatro meses");
  });

  it("groupByTempo separa por tempo e lança sem data", () => {
    const due = [1, 2, 3].map((id) => ({ kit_subscriber_id: id, email: `${id}@x.com`, kind: "apoio30" as const }));
    const age = new Map([[1, 31], [2, 500], [3, 45]]);
    const g = groupByTempo(due, (id) => T0 - age.get(id)! * DAY, T0);
    assert.deepEqual(g.map((x) => [x.variant, x.recipients.map((r) => r.kit_subscriber_id)]), [["t1", [1, 3]], ["t13", [2]]]);
    assert.throws(() => groupByTempo(due, () => null, T0), /sem data de cadastro/);
  });

  it("gate: placeholder de tempo passa; qualquer outro {{...}} trava", () => {
    const s = (corpo: string) => parseFollowupSnippet(`<!--\nassunto: "{{TEMPO_INICIO}} juntos"\npreview_text: "P"\n-->\n${corpo}`);
    const all = (corpo: string): FollowupSnippets => ({ apoio30: s(corpo), apoio90: s("x"), apoio180: s("x"), apoio360: s("x") });
    assert.equal(apoioContentGate(all("há {{TEMPO}}")).blocked, false);
    assert.equal(apoioContentGate(all("há {{TEMPOS}}")).blocked, true);
  });
});

describe("#12569 data original", () => {
  it("a mais antiga vence; sem registro fica a do Kit", () => {
    const c = (id: number, at: string | null) => ({ kit_subscriber_id: id, email: `${id}@x.com`, cadastro_at: at });
    const out = applyOriginalSignups(
      [c(1, "2026-08-24T00:00:00Z"), c(2, "2026-08-24T00:00:00Z"), c(3, "2026-01-01T00:00:00Z"), c(4, null)],
      new Map([[1, "2025-09-01T09:00:00Z"], [3, "2026-02-01T00:00:00Z"], [4, "2026-03-01T00:00:00Z"]]),
    );
    assert.deepEqual(out.map((x) => x.cadastro_at), ["2025-09-01T09:00:00Z", "2026-08-24T00:00:00Z", "2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z"]);
  });

  it("readOriginalSignups: 1º evento da Beehiiv por id Kit; ignora outras plataformas; vazio ou ausente lança", () => {
    const dir = mkdtempSync(join(tmpdir(), "apoio-12569-"));
    const path = join(dir, "subs.db");
    const db = openDiariaSubscribersDb(path);
    assert.throws(() => readOriginalSignups(path), /registro com 0 assinante/);
    db.exec("PRAGMA foreign_keys = OFF");
    const alias = db.prepare("INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z')");
    alias.run(1, "kit", "101", "a@x.com");
    alias.run(2, "kit", "102", "b@x.com");
    const ev = db.prepare("INSERT INTO event (subscriber_id, platform, type, external_event_id, ts) VALUES (?, ?, 'sent', ?, ?)");
    ev.run(1, "beehiiv", "e2", "2025-10-01T09:00:00Z");
    ev.run(1, "beehiiv", "e1", "2025-09-01T09:00:00Z");
    ev.run(1, "beehiiv", "e0", "");
    ev.run(2, "kit", "e3", "2026-09-01T09:00:00Z");
    db.close();
    assert.deepEqual([...readOriginalSignups(path, 1)], [[101, "2025-09-01T09:00:00Z"]]);
    assert.throws(() => readOriginalSignups(path), /esperados ao menos 500/);
    const falta = join(dir, "falta.db");
    assert.throws(() => readOriginalSignups(falta), /não existe/);
    assert.equal(existsSync(falta), false, "ler nunca cria o banco");
  });
});

describe("#12569 espera da base antiga", () => {
  it("config de produção: 60 dias, corte em 28/11/2026 e início em 05/01/2027 (BRT)", () => {
    const raw = JSON.parse(readFileSync("platform.config.json", "utf8")).onboarding.followup;
    const c = resolveFollowupConfig(raw, (m) => assert.fail(m));
    assert.equal(c.apoioMinGapDays, 60);
    assert.deepEqual(c.apoioBacklog, { newSinceSec: sec("2026-11-28T03:00:00Z"), startSec: sec("2027-01-05T03:00:00Z") });
  });

  it("config pela metade ou inválida segura todo mundo e avisa", () => {
    for (const raw of [{ apoio_new_since: "2026-11-28" }, { apoio_new_since: "2026-11-28", apoio_backlog_start: "2027-02-30" }, { apoio_new_since: "2026-11-28", apoio_backlog_start: "2026-01-05" }]) {
      const avisos: string[] = [];
      const c = resolveFollowupConfig(raw, (m) => avisos.push(m));
      assert.deepEqual(c.apoioBacklog, { newSinceSec: Infinity, startSec: Infinity });
      assert.equal(avisos.length, 1);
    }
  });
});

describe("#12569 executor", () => {
  const snip = parseFollowupSnippet(`<!--\nassunto: "{{TEMPO_INICIO}} de diar.ia.br"\npreview_text: "Há {{TEMPO}}"\n-->\nFaz {{TEMPO}}.`);
  const snippets: FollowupSnippets = { apoio30: snip, apoio90: snip, apoio180: snip, apoio360: snip };
  const cfg = resolveFollowupConfig({ enabled: true, apoio_new_since: "2026-11-28", apoio_backlog_start: "2027-01-05" });

  function setup() {
    const storePath = join(mkdtempSync(join(tmpdir(), "apoio-12569-")), "store.json");
    writeStore(emptyStore(), storePath);
    const sent: { ids: string[]; subject: string; body: string; preview?: string; lot: string }[] = [];
    const deps: FollowupRoundDeps = {
      // 1 novo (28/11); 2 novo no Kit em 01/12, mas assinante desde 2025; 3 de setembro.
      listActiveSubscribers: async () => [
        { kit_subscriber_id: 1, email: "1@x.com", cadastro_at: "2026-11-28T10:00:00Z" },
        { kit_subscriber_id: 2, email: "2@x.com", cadastro_at: "2026-11-28T10:00:00Z" },
        { kit_subscriber_id: 3, email: "3@x.com", cadastro_at: "2026-09-01T10:00:00Z" },
      ],
      loadOriginalSignups: async () => new Map([[2, "2025-09-01T09:00:00Z"]]),
      getSubscriber: async () => ({ state: "active", apoioNivel: "" }),
      listEnvioBrevoEmails: async () => [],
      fetchFormResponses: async () => [],
      async runLot(lot, c) {
        sent.push({ ids: [...lot.recipient_subscription_ids], subject: c.subject, body: c.body, preview: c.previewText, lot: lot.lot_id });
        lot.broadcast_id = 100 + sent.length;
        lot.tag_id = 5;
        lot.status = "scheduled";
        lot.send_at = lot.created_at;
      },
    };
    const round = (at: string, send = true) => runFollowupRound({ storePath, send, cfg, snippets, nowMs: Date.parse(at) }, deps);
    return { storePath, sent, deps, round };
  }

  it("antes de 05/01 só sai quem é novo pela data ORIGINAL; em 05/01 saem os antigos, um lote por tempo", async () => {
    const k = setup();
    const r1 = await k.round("2026-12-28T12:05:00Z");
    assert.deepEqual(k.sent.map((s) => [s.ids, s.subject, s.body.trim(), s.preview]), [[["1"], "Um mês de diar.ia.br", "Faz um mês.", "Há um mês"]]);
    assert.equal(r1.run.counts.apoio30?.base_antiga_aguarda, 2);

    await k.round("2027-01-05T12:05:00Z");
    assert.deepEqual(k.sent.slice(1).map((s) => [s.ids, s.subject]), [[["3"], "Quatro meses de diar.ia.br"], [["2"], "Mais de um ano de diar.ia.br"]]);
    assert.equal(new Set(k.sent.map((s) => s.lot)).size, 3);

    const r3 = await k.round("2027-01-06T12:05:00Z");
    assert.equal(k.sent.length, 3, "ninguém recebe de novo");
    assert.equal(r3.run.lots_created, 0);
    assert.equal(readStore(k.storePath).store.followup!.people["2"].cadastro_at, "2025-09-01T09:00:00Z");
  });

  it("lote pendente de ontem com alguém que mudou de tempo: cancela e recria, um e-mail por pessoa", async () => {
    const k = setup();
    const run = k.deps.runLot;
    k.deps.runLot = async () => { throw new Error("429"); };
    await k.round("2027-01-05T12:05:00Z");
    k.deps.runLot = run;
    // Em 27/01 a pessoa 3 (01/09) já está em t4 e a 1 (28/11) em t2.
    await k.round("2027-01-29T12:05:00Z");
    await k.round("2027-01-30T12:05:00Z");
    assert.deepEqual(k.sent.flatMap((s) => s.ids).sort(), ["1", "2", "3"]);
  });

  it("lote pendente com duas pessoas no mesmo tempo em que uma muda: o antigo é cancelado (#17319)", async () => {
    const k = setup();
    k.deps.listActiveSubscribers = async () => [
      { kit_subscriber_id: 1, email: "1@x.com", cadastro_at: "2026-11-28T10:00:00Z" },
      { kit_subscriber_id: 2, email: "2@x.com", cadastro_at: "2026-12-10T10:00:00Z" },
    ];
    k.deps.loadOriginalSignups = async () => new Map();
    const run = k.deps.runLot;
    k.deps.runLot = async () => { throw new Error("429"); };
    await k.round("2027-01-25T12:05:00Z"); // as duas com um mês (t1)
    const antigos = Object.values(readStore(k.storePath).store.followup!.lots);
    assert.deepEqual(antigos.map((l) => [l.status, l.recipient_subscription_ids]), [["pending", ["1", "2"]]]);
    k.deps.runLot = run;
    await k.round("2027-01-29T12:05:00Z"); // a 1 passa de 60 dias; a 2 segue com um mês
    const lots = readStore(k.storePath).store.followup!.lots;
    assert.equal(lots[antigos[0]!.lot_id]!.status, "cancelled");
    assert.deepEqual(Object.values(lots).filter((l) => l.status === "pending"), []);
    assert.ok(!k.sent.some((s) => s.lot === antigos[0]!.lot_id), "o lote antigo (tag com as duas) não sai");
    assert.deepEqual(k.sent.map((s) => [s.ids, s.subject]).sort(), [[["1"], "Dois meses de diar.ia.br"], [["2"], "Um mês de diar.ia.br"]]);
  });

  it("falhas de leitura espaçadas não acumulam; só as de rodadas seguidas contam (#17319)", async () => {
    const k = setup();
    const ok = k.deps.getSubscriber;
    const nok = async () => { throw new Error("HTTP 503"); };
    const list = k.deps.listActiveSubscribers;
    const run = async (d: string, read: FollowupRoundDeps["getSubscriber"] | null) => {
      // `null`: rodada em que a pessoa não é consultada.
      k.deps.listActiveSubscribers = read ? list : async () => [];
      k.deps.getSubscriber = read ?? ok;
      const r = await k.round(`${d}T12:05:00Z`);
      stampFollowupRun(k.storePath, r.run);
      return r.run.lookups_failed;
    };
    const fails: number[] = [];
    for (const [d, read] of [["2026-12-28", nok], ["2026-12-29", null], ["2026-12-30", nok], ["2026-12-31", null], ["2027-01-01", nok], ["2027-01-02", nok], ["2027-01-03", nok]] as const) {
      fails.push(await run(d, read));
    }
    assert.deepEqual(fails, [0, 0, 0, 0, 0, 0, 1]);
  });

  it("claim: a mesma pessoa não entra em dois lotes simultâneos de tempos diferentes", () => {
    const k = setup();
    const due = [{ kit_subscriber_id: 7, email: "7@x.com", kind: "apoio30" as const }];
    const now = Date.parse("2027-01-05T12:05:00Z");
    assert.equal(claimFollowupLot(k.storePath, "apoio30", "2027-01-05", due, now, "t3").action, "create");
    assert.equal(claimFollowupLot(k.storePath, "apoio30", "2027-01-05", due, now + 1000, "t4").action, "blocked_concurrent");
    const outra = [{ ...due[0]!, kit_subscriber_id: 8 }];
    assert.equal(claimFollowupLot(k.storePath, "apoio30", "2027-01-05", outra, now + 1000, "t4").action, "create");
  });

  it("leitura que falha 3 rodadas seguidas passa a contar como falha", async () => {
    const k = setup();
    k.deps.getSubscriber = async () => { throw new Error("HTTP 503"); };
    const fails: number[] = [];
    for (const d of ["28", "29", "30"]) fails.push((await k.round(`2026-12-${d}T12:05:00Z`)).run.lookups_failed);
    assert.deepEqual(fails, [0, 0, 1]);
  });

  it("registro unificado ilegível trava o apoio e conta como falha, sem enviar", async () => {
    const k = setup();
    k.deps.loadOriginalSignups = async () => { throw new Error("banco sumiu"); };
    const r = await k.round("2027-01-05T12:05:00Z");
    assert.equal(k.sent.length, 0);
    assert.equal(r.run.apoio_blocked?.motivo, "registro_indisponivel");
    assert.equal(r.run.lookups_failed, 1);
  });
});
