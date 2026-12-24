/**
 * #16571 — confirmação substituída por primeira abertura em 7/30 dias.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSubscriber, openDiariaSubscribersDb, recordEvent } from "../scripts/lib/diaria-subscribers-db.ts";
import {
  loadAberturaData,
  loadAberturaDataSafe,
  statusAbertura,
  type AberturaData,
} from "../scripts/lib/primeira-abertura.ts";
import {
  buildAberturaCohort,
  findLatestAberturaCohort,
  serializeSubscriberStateRecords,
  type SubscriberStateRecord,
} from "../scripts/lib/subscriber-state-snapshot.ts";
import { getMetric, type Janela } from "../scripts/lib/metrics/registry.ts";
import { diasSafraAbertura, evaluateQuedaAbertura } from "../scripts/check-metrics-health.ts";
import { loadDoiBaselineInput } from "../scripts/studio-ui/studio-metrics.ts";
import { mergeManifestEntries, type IngestManifestEntry } from "../scripts/lib/diaria-subscribers-ingest-manifest.ts";
import { ingestOneBroadcast } from "../scripts/diaria-subscribers-ingest-kit.ts";
import { METRICS_HEALTH_THRESHOLDS, type MedicaoDia } from "../scripts/lib/metrics/health.ts";
import { buildPhase2Report, renderPhase2ReportText } from "../scripts/lib/ads-confirmation-phase2-report.ts";

const at = (dia: string) => `${dia}T09:00:00.000Z`;

/** Ids 1..n; `abriram` abrem o envio b1 (24/12); o resto só recebe. b2 (10/01) dá alcance. */
function aberturas(ids: number[], abriram: number[]): AberturaData {
  return {
    porAssinante: new Map(
      ids.map((id) => [id, { enviados: new Set(["b1"]), abertos: new Set(abriram.includes(id) ? ["b1"] : []) }]),
    ),
    envios: new Map([
      ["b1", Date.parse(at("2026-12-24"))],
      ["b2", Date.parse(at("2027-01-10"))],
    ]),
    alcanceMs: Date.parse(at("2027-01-10")),
    manifestErro: null,
    lacunas: [],
  };
}

const rec = (id: number, dia = "2026-12-23"): SubscriberStateRecord => ({
  id,
  state: "active",
  created_at: `${dia}T15:00:00.000Z`,
  utm_source: "meta-ads",
});

describe("statusAbertura (#16571)", () => {
  const d = aberturas([1, 2], [1]);
  const criado = rec(1).created_at;
  it("abriu / não abriu dentro da janela", () => {
    assert.equal(statusAbertura(d, 1, criado, 7), "abriu");
    assert.equal(statusAbertura(d, 2, criado, 7), "nao-abriu");
  });
  it("sem envio registrado é sem dado, nunca não abriu", () => {
    assert.equal(statusAbertura(d, 99, criado, 7), "sem-dado");
    assert.equal(statusAbertura({ ...d, envios: new Map(), alcanceMs: null }, 1, criado, 7), "sem-dado");
  });
  it("janela que o store não alcançou não entra", () => {
    assert.equal(statusAbertura(d, 1, criado, 30), "janela-aberta");
  });
});

describe("loadAberturaData (#16571)", () => {
  it("lê o store pelo id do Kit; envio sem abertura nenhuma não conta", () => {
    const dir = mkdtempSync(join(tmpdir(), "abertura-16571-"));
    try {
      const path = join(dir, "s.db");
      const db = openDiariaSubscribersDb(path);
      const a = ensureSubscriber(db, "kit", "1", "a@example.com", at("2026-12-23"));
      const b = ensureSubscriber(db, "kit", "2", "b@example.com", at("2026-12-23"));
      const ev = (subscriberId: number, type: "sent" | "open", edicao: string, dia: string) =>
        recordEvent(db, {
          subscriberId,
          platform: "kit",
          type,
          externalEventId: `${subscriberId}:${edicao}:${type}`,
          edicao,
          ts: at(dia),
        });
      ev(a, "sent", "10", "2026-12-24");
      ev(a, "open", "10", "2026-12-24");
      ev(b, "sent", "10", "2026-12-24");
      ev(b, "sent", "11", "2027-01-10"); // sem abertura lida
      const data = loadAberturaData(db, { manifest: { generated_at: at("2027-01-11"), entries: [] } });
      db.close();
      assert.deepEqual([...data.envios.keys()], ["10"]);
      assert.equal(data.porAssinante.get(1)!.abertos.has("10"), true);
      assert.equal(data.porAssinante.get(2)!.abertos.size, 0);
      const semManifest = loadAberturaDataSafe(path)!;
      assert.equal(semManifest.porAssinante.size, 2);
      assert.match(semManifest.manifestErro!, /ausente/);
      assert.equal(statusAbertura(semManifest, 1, rec(1).created_at, 1), "janela-aberta");
      writeFileSync(join(dir, "kit-ingest-manifest.json"), "{ quebrado");
      assert.match(loadAberturaDataSafe(path)!.manifestErro!, /ilegível/);
      assert.equal(loadAberturaDataSafe(join(dir, "nao-existe.db")), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("safra de abertura e métrica (#16571)", () => {
  const ids = [1, 2, 3, 4, 5];
  const snaps = new Map([["2026-12-23", [...ids, 6].map((i) => rec(i))]]);
  const janela: Janela = { de: "2026-12-23", ate: "2026-12-23", granularidade: "dia", fuso: "BRT" };

  it("taxa sobre quem tem dado; sem dado fica fora do denominador; canal sai por série", async () => {
    const d7 = buildAberturaCohort(snaps, "2026-12-23", aberturas(ids, [1, 2]), 7);
    assert.equal(d7.cohort.length, 5);
    assert.equal(d7.semDado, 1);
    const r = await getMetric("doi-confirmacao-dia")!.computar({ janela, decomposicao: "canal", deps: { abertura: { d7 } } });
    assert.equal(r.valor, 0.4);
    assert.equal(r.qualidade, "piso");
    assert.match(r.motivo!, /desde 2026-12-23/);
    assert.deepEqual(r.razao, { numerador: 2, denominador: 5 });
    assert.equal(r.series![0]!.chave, "meta-ads · 7d");
  });

  it("sem store ou janela não passada: indeterminado, nunca zero", async () => {
    for (const data of [null, aberturas(ids, [])]) {
      const d = data ? buildAberturaCohort(snaps, "2026-12-23", data, 30) : buildAberturaCohort(snaps, "2026-12-23", null, 7);
      assert.equal(d.cohort.length, 0);
      const r = await getMetric("doi-confirmacao-dia")!.computar({ janela, deps: { abertura: { d7: d } } });
      assert.equal(r.valor, null);
      assert.equal(r.qualidade, "indeterminado");
    }
  });

  it("findLatestAberturaCohort ignora safras anteriores ao corte", () => {
    const antigas = new Map([["2026-12-20", [rec(1, "2026-12-20")]]]);
    assert.equal(findLatestAberturaCohort(antigas, aberturas(ids, [1]), 7).cohortDate, null);
    assert.equal(findLatestAberturaCohort(snaps, aberturas(ids, [1]), 7).cohortDate, "2026-12-23");
  });
});

describe("alarme de queda não dispara pela troca de definição (#16571)", () => {
  const ponto = (chave: string, valor: number): MedicaoDia => ({
    chave,
    resultado: {
      valor,
      janela: { de: chave, ate: chave, granularidade: "dia", fuso: "BRT" },
      frescor: null,
      qualidade: "exato",
      motivo: null,
    },
  });
  const def = getMetric("doi-confirmacao-dia")!;
  const antigas = Array.from({ length: 13 }, (_, i) => ponto(`2026-12-${String(10 + i).padStart(2, "0")}`, 0.8));

  it("baseline de confirmação contra ponto de abertura: pulado", () => {
    const r = evaluateQuedaAbertura(def, [...antigas, ponto("2026-12-23", 0.3)], antigas.map((m) => m.chave).concat("2026-12-23"), METRICS_HEALTH_THRESHOLDS);
    assert.equal(r.finding, null);
    assert.match(r.skipMotivo!, /primeira abertura/);
  });

  it("com baseline nova suficiente a queda volta a ser avaliada", () => {
    const novas = [23, 24, 25, 26, 27, 28].map((d) => ponto(`2026-12-${d}`, 0.8));
    const serie = [...antigas, ...novas, ponto("2026-12-29", 0.2)];
    const r = evaluateQuedaAbertura(def, serie, serie.map((m) => m.chave), METRICS_HEALTH_THRESHOLDS);
    assert.equal(r.finding?.sinal, "queda");
  });
});

describe("relatório da fase 2 (#16571)", () => {
  const roster = [
    { id: 1, state: "active", created_at: at("2026-12-20"), fields: { origem_paga: "meta-ads" } },
    { id: 2, state: "active", created_at: rec(2).created_at, fields: { origem_paga: "meta-ads" } },
    { id: 3, state: "active", created_at: rec(3).created_at, fields: { origem_paga: "meta-ads" } },
  ];
  const base = { roster, googleIndex: null, metaIndex: null, ga4: null, since: "2026-12-20", until: "2026-12-23" };

  it("confirmação só antes do corte; abertura por canal em 7 e 30 dias; marca a mudança", () => {
    const r = buildPhase2Report({ ...base, aberturas: aberturas([2, 3], [2]) });
    const meta = r.rows.find((x) => x.channel === "meta")!;
    assert.equal(meta.cadastros, 3);
    assert.equal(meta.cadastrosConfirmacao, 1);
    assert.equal(meta.confirmados, 1);
    assert.equal(meta.abertura7.comDado, 2);
    assert.equal(meta.abertura7.semDado, 1);
    assert.equal(meta.abertura7.taxa, 0.5);
    assert.equal(meta.abertura30.janelaAberta, 3);
    assert.equal(meta.abertura30.taxa, null);
    const texto = renderPhase2ReportText(r);
    assert.match(texto, /DEFINIÇÃO MUDA em 2026-12-23/);
    assert.match(texto, /1\/2 50\.0%/);
    assert.match(texto, /Base das colunas de confirmação .*Meta 1,/);
  });

  it("sem store: sem dado, nunca 0%", () => {
    const texto = renderPhase2ReportText(buildPhase2Report(base));
    assert.match(texto, /Meta \| sem dado/);
    assert.doesNotMatch(texto, /0\/\d+ 0\.0%/);
  });
});

describe("limites da janela (#16571)", () => {
  const criado = "2026-12-23T12:00:00.000Z";
  const inicio = Date.parse(criado);
  const dia = 86_400_000;
  const com = (envioMs: number): AberturaData => ({
    porAssinante: new Map([[1, { enviados: new Set(["x"]), abertos: new Set(["x"]) }]]),
    envios: new Map([["x", envioMs]]),
    alcanceMs: inicio + 40 * dia,
    manifestErro: null,
    lacunas: [],
  });
  it("limite inferior: no instante do cadastro conta, 1 ms antes não", () => {
    assert.equal(statusAbertura(com(inicio), 1, criado, 7), "abriu");
    assert.equal(statusAbertura(com(inicio - 1), 1, criado, 7), "sem-dado");
  });
  it("limite superior: em 7 dias exatos conta, 1 ms depois não", () => {
    assert.equal(statusAbertura(com(inicio + 7 * dia), 1, criado, 7), "abriu");
    assert.equal(statusAbertura(com(inicio + 7 * dia + 1), 1, criado, 7), "sem-dado");
  });
  it("só envio fora da janela é sem dado, não 'não abriu'", () => {
    assert.equal(statusAbertura(com(inicio + 20 * dia), 1, criado, 7), "sem-dado");
  });
});

describe("ingestão parcial e envio de teste (#16571)", () => {
  function carregar(entries: IngestManifestEntry[]): AberturaData {
    const dir = mkdtempSync(join(tmpdir(), "abertura-parcial-16571-"));
    try {
      const db = openDiariaSubscribersDb(join(dir, "s.db"));
      const a = ensureSubscriber(db, "kit", "1", "a@example.com", at("2026-12-23"));
      for (const [edicao, dia] of [["10", "2026-12-24"], ["20", "2027-01-10"]] as const) {
        for (const type of ["sent", "open"] as const) {
          recordEvent(db, { subscriberId: a, platform: "kit", type, externalEventId: `${edicao}:${type}`, edicao, ts: at(dia) });
        }
      }
      const data = loadAberturaData(db, { manifest: { generated_at: at("2027-01-11"), entries } });
      db.close();
      return data;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const criado = rec(1).created_at;

  it("broadcast da janela com erro: janela aberta e safra indeterminada", () => {
    const data = carregar([{ id: "11", status: "error", sent_at: at("2026-12-25"), fetched_at: at("2027-01-11") }]);
    assert.equal(statusAbertura(data, 1, criado, 7), "janela-aberta");
    const safra = buildAberturaCohort(new Map([["2026-12-23", [rec(1)]]]), "2026-12-23", data, 7);
    assert.equal(safra.cohort.length, 0);
    assert.match(safra.motivoIndeterminado!, /não lido/);
  });

  const parcial = (sent: number, reportados: number): IngestManifestEntry => ({
    id: "11",
    status: "partial",
    counts: { sent, recipients_reportados: reportados },
    sent_at: at("2026-12-25"),
  });

  it("partial com falta de 1 em 800 conta como lido", () => {
    assert.equal(statusAbertura(carregar([parcial(799, 800)]), 1, criado, 7), "abriu");
  });

  it("partial com falta de 5%, sem counts, ou error, segue lacuna", () => {
    const semCounts: IngestManifestEntry = { id: "11", status: "partial", sent_at: at("2026-12-25") };
    const erro: IngestManifestEntry = { ...parcial(799, 800), status: "error" };
    for (const entry of [parcial(760, 800), semCounts, erro]) {
      assert.equal(statusAbertura(carregar([entry]), 1, criado, 7), "janela-aberta");
    }
  });

  it("o alarme diz quantas safras o envio não lido barrou", () => {
    const data = carregar([parcial(760, 800)]);
    const safra = buildAberturaCohort(new Map([["2026-12-23", [rec(1)]]]), "2026-12-23", data, 7);
    const medicoes: MedicaoDia[] = [
      {
        chave: "2026-12-23",
        resultado: {
          valor: null,
          qualidade: "indeterminado",
          motivo: safra.motivoIndeterminado,
          janela: { de: "2026-12-23", ate: "2026-12-23", granularidade: "dia", fuso: "BRT" },
        } as MedicaoDia["resultado"],
      },
    ];
    const def = getMetric("doi-confirmacao-dia")!;
    const r = evaluateQuedaAbertura(def, medicoes, [], METRICS_HEALTH_THRESHOLDS);
    assert.match(r.skipMotivo!, /1 safra\(s\) barrada\(s\) por envio não lido/);
  });

  it("erro fora da janela ou partial só por link não bloqueia", () => {
    const data = carregar([
      { id: "9", status: "error", sent_at: at("2026-12-01") },
      { id: "10", status: "partial", counts: { sent: 3, recipients_reportados: 3 }, sent_at: at("2026-12-24") },
    ]);
    assert.equal(statusAbertura(data, 1, criado, 7), "abriu");
  });

  it("[teste] não é edição nem avança o alcance", () => {
    const data = carregar([{ id: "20", label: "[teste] edição", status: "ok" }]);
    assert.deepEqual([...data.envios.keys()], ["10"]);
    assert.equal(data.alcanceMs, Date.parse(at("2026-12-24")));
  });
});

describe("sent_at no manifest da ingestão (#16571)", () => {
  it("merge preenche entrada ok e error antigas sem perder campos", () => {
    const antigas: IngestManifestEntry[] = [
      { id: "1", label: "A", status: "ok", counts: { sent: 2 }, fetched_at: at("2026-12-01") },
      { id: "2", label: "B", status: "error", error: "503", fetched_at: at("2026-12-02") },
    ];
    const merged = mergeManifestEntries(
      { generated_at: "x", entries: antigas },
      [
        { id: "1", label: "outro", sent_at: at("2026-11-30") },
        { id: "2", sent_at: at("2026-12-01") },
      ],
      "y",
    );
    assert.deepEqual(merged.entries, [
      { ...antigas[0], sent_at: at("2026-11-30") },
      { ...antigas[1], sent_at: at("2026-12-01") },
    ]);
  });

  it("ingestOneBroadcast grava sent_at em sucesso e em erro", async () => {
    const db = openDiariaSubscribersDb(":memory:");
    const broadcast = { id: 5, subject: "Edição", published_at: at("2026-12-24"), send_at: null };
    const vazio = async () => ({ emails: [] as string[] });
    const ok = await ingestOneBroadcast(db, broadcast, {
      fetchAudience: vazio as never,
      getBroadcastStats: (async () => ({ recipients: 0 })) as never,
    });
    const erro = await ingestOneBroadcast(db, broadcast, {
      fetchAudience: (async () => {
        throw new Error("503");
      }) as never,
      getBroadcastStats: (async () => ({ recipients: 0 })) as never,
    });
    db.close();
    assert.equal(ok.entry.status, "ok");
    assert.equal(ok.entry.sent_at, at("2026-12-24"));
    assert.equal(erro.entry.status, "error");
    assert.equal(erro.entry.sent_at, at("2026-12-24"));
  });
});

describe("casamento por e-mail e leitores (#16571)", () => {
  it("evento em identidade do Kit sem id externo, mesmo e-mail, conta", () => {
    const dir = mkdtempSync(join(tmpdir(), "abertura-email-16571-"));
    try {
      const db = openDiariaSubscribersDb(join(dir, "s.db"));
      const a = ensureSubscriber(db, "kit", "1", "a@example.com", at("2026-12-23"));
      // Identidade partida: 2º subscriber com o mesmo e-mail, sem external_id.
      const ins = db.prepare("INSERT INTO subscriber (created_at, updated_at) VALUES (?, ?)");
      const b = Number(ins.run(at("2026-12-23"), at("2026-12-23")).lastInsertRowid);
      assert.notEqual(a, b);
      db.prepare("INSERT INTO identity_alias (subscriber_id, platform, external_id, email, created_at) VALUES (?, 'kit', NULL, ?, ?)")
        .run(b, "a@example.com", at("2026-12-23"));
      recordEvent(db, { subscriberId: b, platform: "kit", type: "open", externalEventId: "o", edicao: "10", ts: at("2026-12-24") });
      const data = loadAberturaData(db, { manifest: { generated_at: at("2026-12-25"), entries: [] } });
      db.close();
      assert.equal(data.porAssinante.get(1)!.abertos.has("10"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o alarme recua 7 dias", () => {
    assert.deepEqual(diasSafraAbertura(["2027-01-01", "2027-01-08"]), ["2026-12-25", "2027-01-01"]);
  });

  it("painel usa a abertura depois do corte", () => {
    const dir = mkdtempSync(join(tmpdir(), "abertura-painel-16571-"));
    try {
      const snapDir = join(dir, "subscriber-state-snapshots", "kit", "2027-01-05");
      mkdirSync(snapDir, { recursive: true });
      writeFileSync(join(snapDir, "subscribers.jsonl"), serializeSubscriberStateRecords([rec(1)]));
      const input = loadDoiBaselineInput(dir)!;
      assert.ok(input.deps.abertura, "depois do corte o painel mede abertura");
      assert.equal(input.deps.cohort, undefined);
      assert.match(input.deps.abertura.d7.motivoIndeterminado!, /sem dado de abertura/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
