/**
 * test/meta-capi-staleness-7776.test.ts (#7776, follow-up do #5504; #16625)
 *
 * Cobre `scripts/lib/meta-capi-staleness.ts`: staleness pura, leitura de rede
 * injetável (mock, NUNCA chama a Meta ao vivo) e o veredito consolidado.
 *
 * Fonte do formato das fixtures do `/stats` (conferida em 23/12/2026):
 *   - https://developers.facebook.com/docs/marketing-api/reference/ads-pixel/stats/
 *     (`event_source=SERVER_ONLY`, `start_time`, janela de 7 dias, `data` + `paging`);
 *   - https://developers.facebook.com/docs/marketing-api/reference/ads-pixel-stats-result/
 *     (linha `{aggregation, start_time, data}`);
 *   - facebook-python-business-sdk, `adobjects/adspixelstats.py` (`value`, `count`).
 * A documentação não traz resposta de exemplo. O formato das fixtures segue um
 * GET real de 23/12/2026 (v27.0, token com `ads_read`): linhas
 * `{start_time, aggregation, data:[{value, count}]}` só para horas com evento,
 * `start_time` como `2026-12-23T19:00:00+0000`, `paging.cursors.after` +
 * `paging.next`. Valores e contagens são inventados.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeCapiStaleness,
  fetchDatasetServerLastFiredTime,
  evaluateMetaCapiStaleness,
  resolveCapiReadToken,
  classifyCannotVerify,
  cannotVerifyGuidance,
  sanitizeMetaMessage,
  shouldSendMetaCapiStalenessAlarm,
  markMetaCapiStalenessAlarmed,
  emptyMetaCapiStalenessAlarmState,
  buildMetaCapiStalenessAlarmEmail,
  DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS,
  META_CAPI_STALENESS_DEFAULT_DATASET_ID,
  type MetaCapiStalenessEvaluation,
} from "../scripts/lib/meta-capi-staleness.ts";

const NOW = new Date("2026-09-09T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();

/** `start_time` no formato da resposta real: `2026-09-09T11:00:00+0000`. */
const metaTime = (iso: string) => iso.replace(/\.\d{3}Z$/, "+0000");

const row = (start_time: string, count = 3) => ({
  aggregation: "event",
  start_time,
  data: [{ value: "CompleteRegistration", count }],
});
const respond = (body: unknown, status = 200) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const read = (fetchImpl: typeof fetch) => fetchDatasetServerLastFiredTime({ accessToken: "s3cr3to", fetchImpl }, NOW);

describe("#7776 — computeCapiStaleness", () => {
  it("acima do threshold é stale; no threshold não (fronteira: >, não >=)", () => {
    assert.deepEqual(computeCapiStaleness(daysAgo(5), NOW, 2), { isStale: true, daysSinceLastFired: 5 });
    assert.deepEqual(computeCapiStaleness(daysAgo(2), NOW, 2), { isStale: false, daysSinceLastFired: 2 });
  });

  it("usa o threshold padrão quando omitido", () => {
    assert.equal(computeCapiStaleness(daysAgo(DEFAULT_CAPI_STALENESS_THRESHOLD_DAYS + 1), NOW).isStale, true);
  });
});

describe("#16625 — leitura do /stats de eventos de servidor", () => {
  it("pede SERVER_ONLY nos últimos 7 dias, token só no header (#7893)", async () => {
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const u = new URL(String(url));
      assert.equal(u.pathname.endsWith(`/${META_CAPI_STALENESS_DEFAULT_DATASET_ID}/stats`), true);
      assert.equal(u.searchParams.get("event_source"), "SERVER_ONLY");
      assert.equal(u.searchParams.get("aggregation"), "event");
      const window = NOW.getTime() / 1000 - Number(u.searchParams.get("start_time"));
      assert.ok(window > 6 * 86_400 && window < 7 * 86_400);
      assert.doesNotMatch(u.href, /access_token=|segredo/);
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer segredo");
      return new Response(JSON.stringify({ data: [row(daysAgo(0))] }), { status: 200 });
    }) as unknown as typeof fetch;
    const r = await fetchDatasetServerLastFiredTime({ accessToken: "segredo", fetchImpl }, NOW);
    assert.equal(r.ok, true);
  });

  it("segue paging.next pelo cursor after e usa a hora mais recente com count > 0", async () => {
    let calls = 0;
    const fetchImpl = (async (url: string | URL) => {
      calls++;
      const second = new URL(String(url)).searchParams.get("after") === "c1";
      const body = second
        ? { data: [row(metaTime(daysAgo(1))), row(daysAgo(0), 0)], paging: { cursors: { after: "c2" } } }
        : { data: [row(metaTime(daysAgo(4)))], paging: { next: "https://x", cursors: { after: "c1" } } };
      return new Response(JSON.stringify(body), { status: 200 });
    }) as unknown as typeof fetch;
    assert.deepEqual(await read(fetchImpl), { ok: true, serverLastFiredTime: daysAgo(1) });
    assert.equal(calls, 2);
  });

  it("paginação sem cursor: não afirma stale a partir de leitura parcial", async () => {
    const r = await read(respond({ data: [row(daysAgo(4))], paging: { next: "https://x" } }));
    assert.equal(r.ok, false);
  });

  it("200 sem evento nenhum é cannot-verify, nunca 'nunca disparou'", async () => {
    const r = await evaluateMetaCapiStaleness({ accessToken: "tok", fetchImpl: respond({ data: [] }) }, NOW);
    assert.equal(r.verdict, "cannot-verify");
    assert.equal(r.cannotVerifyReason, "no_data");
  });

  it("linha legível zerada ou sem itens é no_data, não formato desconhecido", async () => {
    for (const data of [[row(daysAgo(0), 0)], [{ ...row(daysAgo(0)), data: [] }]]) {
      const r = await read(respond({ data }));
      assert.equal(!r.ok && r.reason, "no_data");
    }
  });

  it("200 em formato inesperado é cannot-verify", async () => {
    for (const body of [{ id: "x" }, { data: [{ count: 1 }] }]) {
      const r = await read(respond(body));
      assert.equal(!r.ok && r.reason, "unexpected_response");
    }
    const html = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
    const r = await read(html);
    assert.equal(!r.ok && r.reason, "unexpected_response");
  });

  it("evento recente → ok; antigo → stale", async () => {
    const ok = await evaluateMetaCapiStaleness({ accessToken: "tok", fetchImpl: respond({ data: [row(daysAgo(0))] }) }, NOW);
    assert.equal(ok.verdict, "ok");
    const old = await evaluateMetaCapiStaleness({ accessToken: "tok", fetchImpl: respond({ data: [row(daysAgo(5))] }) }, NOW);
    assert.equal(old.verdict, "stale");
    assert.equal(old.check?.daysSinceLastFired, 5);
  });

  it("400 (#100) traz código e mensagem sanitizada, classificados como permanentes", async () => {
    const r = await read(
      respond({ error: { code: 100, message: "(#100) Missing Permission s3cr3to https://g.co/?access_token=s3cr3to" } }, 400),
    );
    assert.ok(!r.ok && r.reason === "meta_error");
    if (!r.ok) {
      assert.equal(r.detail.code, 100);
      assert.match(r.detail.message!, /Missing Permission/);
      assert.doesNotMatch(r.detail.message!, /s3cr3to|https/);
      assert.equal(classifyCannotVerify(r.reason, r.detail), "permanent");
    }
  });

  it("rede, 5xx e limite de uso são passageiros", () => {
    assert.equal(classifyCannotVerify("network_error"), "transient");
    assert.equal(classifyCannotVerify("meta_error", { status: 503 }), "transient");
    assert.equal(classifyCannotVerify("meta_error", { status: 400, code: 80004 }), "transient");
    assert.equal(classifyCannotVerify("meta_error", { status: 400, code: 190 }), "permanent");
  });

  it("rede fora (fetch lança) e sem token não lançam", async () => {
    const boom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const r = await read(boom);
    assert.equal(!r.ok && r.reason, "network_error");
    const none = await evaluateMetaCapiStaleness({ accessToken: undefined, fetchImpl: boom }, NOW);
    assert.equal(none.cannotVerifyReason, "not_configured");
  });

  it("ordem do token: leitura, anúncios, envio; vazio passa adiante", () => {
    const all = { META_CAPI_READ_TOKEN: "r", META_ADS_ACCESS_TOKEN: "a", META_CAPI_ACCESS_TOKEN: "s" };
    assert.equal(resolveCapiReadToken(all), "r");
    assert.equal(resolveCapiReadToken({ ...all, META_CAPI_READ_TOKEN: "" }), "a");
    assert.equal(resolveCapiReadToken({ META_CAPI_ACCESS_TOKEN: "s" }), "s");
    assert.equal(resolveCapiReadToken({}), undefined);
  });

  it("código 100 só manda mexer no token quando é Missing Permission", () => {
    const perm = cannotVerifyGuidance("meta_error", "permanent", { code: 100, message: "(#100) Missing Permission" });
    const param = cannotVerifyGuidance("meta_error", "permanent", { code: 100, message: "(#100) Invalid parameter" });
    assert.match(perm, /permissão ou token/);
    assert.match(param, /parâmetro inválido/);
    assert.match(param, /Não é caso de trocar o token/);
  });

  it("sanitiza token longo, e-mail, id e menção", () => {
    const out = sanitizeMetaMessage(`EAAB${"x".repeat(30)} a@example.com 123456789012 @fulano\n\`y\``);
    assert.equal(out, "[token] [email] [id] fulano y");
  });
});

const evalStale: MetaCapiStalenessEvaluation = {
  verdict: "stale",
  check: { isStale: true, daysSinceLastFired: 7 },
  serverLastFiredTime: "2026-09-02T00:00:00Z",
  cannotVerifyReason: null,
};

describe("#7776 — idempotência do e-mail (1x/dia-calendário)", () => {
  it("envia no 1º dia, não reenvia no mesmo, reenvia no seguinte", () => {
    assert.equal(shouldSendMetaCapiStalenessAlarm(evalStale, emptyMetaCapiStalenessAlarmState(), NOW), true);
    assert.equal(shouldSendMetaCapiStalenessAlarm(evalStale, markMetaCapiStalenessAlarmed(NOW), NOW), false);
    const yesterday = new Date(NOW.getTime() - 86_400_000);
    assert.equal(shouldSendMetaCapiStalenessAlarm(evalStale, markMetaCapiStalenessAlarmed(yesterday), NOW), true);
  });

  it("verdict ok ou cannot-verify nunca envia", () => {
    for (const verdict of ["ok", "cannot-verify"] as const) {
      const e = { ...evalStale, verdict };
      assert.equal(shouldSendMetaCapiStalenessAlarm(e, emptyMetaCapiStalenessAlarmState(), NOW), false);
    }
  });
});

describe("#7776 — buildMetaCapiStalenessAlarmEmail", () => {
  it("cita a contagem de dias e o secret", () => {
    const { subject, body } = buildMetaCapiStalenessAlarmEmail(evalStale, "");
    assert.match(subject, /Meta-Capi-Staleness-Alarm/);
    assert.match(body, /7 dia\(s\)/);
    assert.match(body, /META_CAPI_ACCESS_TOKEN/);
  });
});
