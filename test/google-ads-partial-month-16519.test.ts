/**
 * test/google-ads-partial-month-16519.test.ts (#16519, regressão #633)
 *
 * A ingestão do Google Ads regravava o mês mais antigo da janela móvel com a
 * soma dos dias que ainda estavam nela.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runGoogleAdsIngest, type FetchLike } from "../scripts/lib/google-ads-ingest.ts";
import type { SpendRow } from "../scripts/lib/aquisicao-spend.ts";

const AUTH = {
  clientId: "id",
  clientSecret: "secret",
  refreshToken: "refresh",
  developerToken: "dev",
  loginCustomerId: "1",
  customerId: "1",
};
const CANAL = "Google Ads (UTM)";

/** 12 dias de setembro (05..15 e 23), 1 milhão de micros = R$ 1 por dia, mais outubro. */
const DAYS = [
  ...Array.from({ length: 11 }, (_, i) => `2026-09-${String(i + 5).padStart(2, "0")}`),
  "2026-09-23",
  "2026-10-02",
];

/**
 * A API falsa aplica o `BETWEEN` da query, como a real. Formato da resposta:
 *  - `results[]`: https://developers.google.com/google-ads/api/rest/common/search
 *  - chaves em lowerCamelCase (`costMicros`):
 *    https://developers.google.com/google-ads/api/rest/design/json-mappings
 *  - `segments.date` em yyyy-MM-dd:
 *    https://developers.google.com/google-ads/api/fields/v21/segments#segments.date
 *  - `metrics.cost_micros` é INT64, que o JSON de protobuf serializa como string:
 *    https://developers.google.com/google-ads/api/fields/v21/metrics#metrics.cost_micros
 *    e https://protobuf.dev/programming-guides/json/
 */
const api: FetchLike = async (url, init) => {
  if (url.includes("oauth2")) return new Response(JSON.stringify({ access_token: "t" }), { status: 200 });
  const { query } = JSON.parse(String(init?.body)) as { query: string };
  const [, since, until] = /BETWEEN '([\d-]+)' AND '([\d-]+)'/.exec(query)!;
  const results = DAYS.filter((d) => d >= since && d <= until).map((date) => ({
    segments: { date },
    metrics: { costMicros: "1000000" },
  }));
  return new Response(JSON.stringify({ results }), { status: 200 });
};

const row = (mes: string, valor: number): SpendRow => ({ canal: CANAL, mes, moeda: "BRL", valor, fonte: "anterior" });

async function ingest(now: string, existingRows: SpendRow[]) {
  const r = await runGoogleAdsIngest(api, { auth: AUTH, existingRows, canal: CANAL, now: new Date(now) });
  assert.equal(r.kind, "updated");
  return r.kind === "updated" ? new Map(r.rows.map((x) => [x.mes, x.valor])) : new Map<string, number>();
}

describe("#16519 — mês parcialmente coberto não é regravado para menos", () => {
  it("janela móvel que só alcançaria o último dia preserva o mês de 12 dias", async () => {
    // 2026-12-21 menos 89 dias = 2026-09-23, o último dia com gasto.
    const rows = await ingest("2026-12-21T12:50:00Z", [row("2026-09", 12)]);
    assert.equal(rows.get("2026-09"), 12);
  });

  it("mês que saiu da janela fica como está", async () => {
    const rows = await ingest("2027-01-05T12:50:00Z", [row("2026-09", 12)]);
    assert.equal(rows.get("2026-09"), 12);
    assert.equal(rows.get("2026-10"), 1);
  });

  it("ajuste para menos num mês inteiro dentro da janela continua valendo", async () => {
    const rows = await ingest("2026-12-21T12:50:00Z", [row("2026-10", 50)]);
    assert.equal(rows.get("2026-10"), 1);
  });
});
