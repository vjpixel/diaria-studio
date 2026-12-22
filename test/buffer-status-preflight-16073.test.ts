/**
 * buffer-status-preflight-16073.test.ts (#16073)
 * Preflight fail-soft de status.buffer.com antes do TikTok. Nenhuma rede real: fetch injetado.
 * Fixture no formato real do Statuspage v2 (incidente de 19 a 21/12/2026).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { checkBufferStatus, evaluateBufferSummary } from "../scripts/lib/buffer-status-preflight.ts";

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

describe("evaluateBufferSummary (#16073)", () => {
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
    assert.equal(r.reason, "HTTP 500");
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
