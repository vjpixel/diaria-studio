/**
 * buffer-status-preflight-16073.test.ts (#16073)
 * Preflight fail-soft de status.buffer.com antes do TikTok. Nenhuma rede real: fetch injetado.
 * Fixture no formato real do Statuspage v2 (incidente de 19 a 21/12/2026).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkBufferStatus, evaluateBufferStatus, BUFFER_STATUS_INCIDENTS_URL } from "../scripts/lib/buffer-status-preflight.ts";

const INCIDENT = {
  name: "TikTok photo posts failing to publish",
  status: "identified",
  impact: "major",
  incident_updates: [{ body: "This is affecting photos posts, including carousels. TikTok video posts are publishing as normal." }],
};
const summary = (over: Record<string, unknown> = {}) => ({
  page: { url: "https://status.buffer.com/" },
  components: [{ name: "TikTok", status: "operational" }, { name: "X", status: "operational" }],
  incidents: [],
  ...over,
});
const okFetch = (body: unknown) => async () => ({ ok: true, status: 200, json: async () => body });

const evaluateBufferSummary = (s: unknown) => evaluateBufferStatus({ summary: s });

describe("evaluateBufferStatus (#16073)", () => {
  it("incidente de foto do TikTok gera aviso", () => {
    const r = evaluateBufferSummary(summary({ incidents: [INCIDENT] }));
    assert.equal(r.tiktok_incident, true);
    assert.equal(r.affects_photo_posts, true);
    assert.match(r.warning!, /WARN status\.buffer\.com/);
    assert.match(r.warning!, /TikTok photo posts failing to publish/);
    assert.match(r.warning!, /não bloqueia/);
  });
  it("sem incidente: sem aviso", () => {
    const r = evaluateBufferSummary(summary());
    assert.equal(r.checked, true);
    assert.equal(r.tiktok_incident, false);
    assert.equal(r.warning, undefined);
  });
  it("incidente de outra rede não dispara", () => {
    const r = evaluateBufferSummary(summary({ incidents: [{ name: "Instagram delays", status: "investigating", incident_updates: [{ body: "Reels are slow" }] }] }));
    assert.equal(r.tiktok_incident, false);
  });
  it("incidente resolvido é ignorado", () => {
    assert.equal(evaluateBufferSummary(summary({ incidents: [{ ...INCIDENT, status: "resolved" }] })).tiktok_incident, false);
  });
  it("componente TikTok fora de operação sem incidente listado ainda avisa", () => {
    const r = evaluateBufferSummary(summary({ components: [{ name: "TikTok", status: "partial_outage" }] }));
    assert.equal(r.tiktok_incident, true);
    assert.equal(r.affects_photo_posts, false);
  });
  it("formato inválido lança (o checkBufferStatus converte em checked:false)", () => {
    assert.throws(() => evaluateBufferSummary({ foo: 1 }));
  });
});

describe("checkBufferStatus fail-soft (#16073)", () => {
  it("caminho feliz usa o fetch injetado", async () => {
    const r = await checkBufferStatus({ fetchImpl: okFetch(summary({ incidents: [INCIDENT] })) });
    assert.equal(r.checked, true);
    assert.equal(r.tiktok_incident, true);
  });
  it("HTTP 500 vira checked:false, sem lançar", async () => {
    const r = await checkBufferStatus({ fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }) });
    assert.equal(r.checked, false);
    assert.match(r.reason!, /HTTP 500/);
    assert.equal(r.tiktok_incident, false);
  });
  it("erro de rede vira checked:false", async () => {
    const r = await checkBufferStatus({ fetchImpl: async () => { throw new Error("ECONNRESET"); } });
    assert.equal(r.checked, false);
    assert.match(r.reason!, /ECONNRESET/);
  });
  it("JSON fora do formato vira checked:false", async () => {
    const r = await checkBufferStatus({ fetchImpl: okFetch("<html>")});
    assert.equal(r.checked, false);
  });
  it("timeout aborta e vira checked:false", async () => {
    const hang = (_u: string, init?: { signal?: AbortSignal }) =>
      new Promise<never>((_res, rej) => init?.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" }))));
    const r = await checkBufferStatus({ fetchImpl: hang, timeoutMs: 20 });
    assert.equal(r.checked, false);
    assert.match(r.reason!, /timeout/);
  });
});

/**
 * #17367: formato REAL de status.buffer.com, capturado em 28/12/2026 (GET público
 * de api/v2/summary.json e api/v2/incidents.json), recortado. O summary não tem
 * a chave `incidents`.
 */
const REAL_PAGE = { id: "01JAQVAANK9BQ3TJ084A1V89HH", name: "Buffer", url: "https://status.buffer.com/", updated_at: "2026-11-24T10:47:50Z" };
const realSummary = (tiktok = "operational") => ({
  page: REAL_PAGE,
  status: { description: "All Systems Operational", indicator: "none" },
  components: [
    { id: "01KX388EX7BXPBMQZME4W0X1PA", name: "TikTok", status: tiktok, created_at: "2026-07-09T10:54:59Z", updated_at: "2026-07-09T10:54:59Z", position: 13, page_id: REAL_PAGE.id },
  ],
});
const realIncidents = (status = "resolved") => ({
  page: REAL_PAGE,
  incidents: [
    {
      id: "01MA5XS9FKWZ0J94B6CPBG8E30",
      name: "TikTok photo posts failing to publish",
      status,
      created_at: "2026-12-19T01:13:43Z",
      updated_at: "2026-12-22T11:46:10Z",
      resolved_at: status === "resolved" ? "2026-12-22T11:46:09Z" : null,
      impact: "major",
      page_id: REAL_PAGE.id,
      incident_updates: [{ body: "This is affecting photos posts, including carousels. TikTok video posts are publishing as normal.", status: "identified" }],
    },
  ],
});
const byUrl = (summaryBody: unknown, incidentsBody: unknown) => async (url: string) => {
  const body = url === BUFFER_STATUS_INCIDENTS_URL ? incidentsBody : summaryBody;
  if (body instanceof Error) throw body;
  return { ok: true, status: 200, json: async () => body };
};

describe("#17367: summary.json sem 'incidents'", () => {
  it("conta como consulta feita, sem aviso quando tudo está no ar e o incidente está resolvido", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(realSummary(), realIncidents()) });
    assert.equal(r.checked, true);
    assert.equal(r.tiktok_incident, false);
    assert.equal(r.unchecked, undefined);
    assert.equal(r.warning, undefined);
  });
  it("componente TikTok fora do ar é visto", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(realSummary("major_outage"), realIncidents()) });
    assert.equal(r.tiktok_incident, true);
    assert.match(r.warning!, /componente TikTok/);
  });
  it("incidente não resolvido do incidents.json gera aviso", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(realSummary(), realIncidents("identified")) });
    assert.equal(r.tiktok_incident, true);
    assert.equal(r.affects_photo_posts, true);
    assert.match(r.warning!, /TikTok photo posts failing to publish/);
  });
  it("incidents.json falho: usa os componentes e diz o que não conferiu", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(realSummary(), new Error("ECONNRESET")) });
    assert.equal(r.checked, true);
    assert.equal(r.tiktok_incident, false);
    assert.match(r.warning!, /Não conferido: incidentes \(incidents\.json: ECONNRESET\)/);
  });
  it("summary.json falho: usa os incidentes e diz o que não conferiu", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(new Error("ECONNRESET"), realIncidents("monitoring")) });
    assert.equal(r.checked, true);
    assert.equal(r.tiktok_incident, true);
    assert.match(r.warning!, /Não conferido: componentes \(summary\.json: ECONNRESET\)/);
  });
  it("as duas falhas: checked:false", async () => {
    const r = await checkBufferStatus({ fetchImpl: byUrl(new Error("a"), "<html>") });
    assert.equal(r.checked, false);
    assert.match(r.reason!, /componentes.*incidentes/);
  });
});
