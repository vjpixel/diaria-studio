/**
 * #15967 (fatia externa): coleta por path nos Workers públicos e relatório
 * externo. Cobre os achados da PR #15970: escrita assíncrona (waitUntil),
 * timestamp malformado, polling sem limite no log do Studio.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUsagePoint, classifyVisitor, withPageUsage, type UsageDataset } from "../scripts/lib/shared/page-usage.ts";
import { buildExternalReport, parseExternal, parseDay, formatExternal } from "../scripts/lib/page-usage-external.ts";
import { recordPageview, resetApiThrottle, API_THROTTLE_MS, pageviewsPath } from "../scripts/lib/studio-pageviews.ts";

const HUMAN_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36";
const html = (status = 200) => new Response("<html></html>", { status, headers: { "content-type": "text/html; charset=utf-8" } });
const req = (url: string, headers: Record<string, string> = {}) => new Request(url, { headers });

function fakeDataset() {
  const points: Array<{ indexes: string[]; blobs: string[] }> = [];
  const dataset: UsageDataset = { writeDataPoint: (p) => void points.push(p) };
  return { points, dataset };
}

test("bot e crawler de IA não viram uso: nada é gravado", () => {
  for (const ua of ["GPTBot/1.1", "ClaudeBot/1.0", "Googlebot/2.1", "CCBot/2.0", "Bytespider"]) {
    assert.equal(classifyVisitor(ua), "bot", ua);
    assert.equal(buildUsagePoint("cursos", req("https://x.diar.ia.br/a", { "user-agent": ua }), html()), null, ua);
  }
});

test("ponto gravado não carrega query, e-mail, IP nem UA cru", () => {
  const p = buildUsagePoint(
    "cursos",
    req("https://cursos.diar.ia.br/curso-x?email=a@b.com&token=SEGREDO&utm_medium=email", {
      "user-agent": HUMAN_UA,
      referer: "https://mail.example.com/u/12345",
      "cf-connecting-ip": "1.2.3.4",
    }),
    html(),
  );
  assert.ok(p);
  const dump = JSON.stringify(p);
  for (const leak of ["a@b.com", "SEGREDO", "12345", "1.2.3.4", "Mozilla", "mail.example.com"]) {
    assert.ok(!dump.includes(leak), `vazou ${leak}`);
  }
  assert.deepEqual(p!.blobs, ["cursos", "/curso-x", "human", "email", "page"]);
});

test("só GET 200 HTML conta; 404, POST e asset ficam de fora", () => {
  const ua = { "user-agent": HUMAN_UA };
  assert.equal(buildUsagePoint("site", req("https://s/a", ua), html(404)), null);
  assert.equal(buildUsagePoint("site", new Request("https://s/a", { method: "POST", headers: ua }), html()), null);
  assert.equal(buildUsagePoint("site", req("https://s/logo.png", ua), new Response("x", { headers: { "content-type": "image/png" } })), null);
});

test("withPageUsage grava via ctx.waitUntil, sem atrasar a resposta", async () => {
  const { points, dataset } = fakeDataset();
  const waited: Promise<unknown>[] = [];
  const w = withPageUsage("livros", { fetch: async (_r: Request, _e: unknown, _c?: unknown) => html() });
  const res = await w.fetch(req("https://l/livro", { "user-agent": HUMAN_UA }), { PAGE_USAGE: dataset }, { waitUntil: (p: Promise<unknown>) => waited.push(p) });
  assert.equal(res.status, 200);
  assert.equal(waited.length, 1, "a escrita foi entregue ao waitUntil");
  await Promise.all(waited);
  assert.equal(points.length, 1);
});

test("falha do dataset nunca derruba a resposta", async () => {
  const dataset: UsageDataset = { writeDataPoint: () => { throw new Error("AE fora"); } };
  const w = withPageUsage("livros", { fetch: async (_r: Request, _e: unknown) => html() });
  const res = await w.fetch(req("https://l/livro", { "user-agent": HUMAN_UA }), { PAGE_USAGE: dataset });
  assert.equal(res.status, 200);
});

test("sem binding PAGE_USAGE o Worker segue igual (preserva handlers extras)", async () => {
  const w = withPageUsage("poll", { fetch: async () => html(), scheduled: () => "ok" } as { fetch(r: Request, e: unknown): Promise<Response>; scheduled(): string });
  assert.equal((await w.fetch(req("https://p/"), {})).status, 200);
  assert.equal(w.scheduled(), "ok");
});

test("parseExternal: timestamp malformado é descartado e contado, não lança", () => {
  const { rows, skipped } = parseExternal({
    data: [
      { surface: "site", path: "/a", visitor: "human", origin: "search", day: "2026-12-01 00:00:00", visits: "3" },
      { surface: "site", path: "/b", visitor: "human", origin: "search", day: "ontem", visits: 1 },
      { surface: "site", path: "/c", visitor: "human", origin: "search", day: 123, visits: 1 },
      { surface: "site", path: "/d", visitor: "human", origin: "search", visits: 1 },
    ],
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].visits, 3);
  assert.equal(skipped, 3);
  assert.equal(parseDay("2026-12-01 00:00:00"), Date.parse("2026-12-01T00:00:00Z"));
  assert.throws(() => parseExternal("nada"), /Formato inválido/);
});

test("relatório externo: só humano conta, origem aparece, janela de 60d protege contra falso positivo", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const { rows } = parseExternal([
    { surface: "poll", path: "/confirmado", visitor: "human", origin: "email", day: "2026-12-10 00:00:00", visits: 4 },
    { surface: "poll", path: "/velha", visitor: "unknown", origin: "direct-or-unattributed", day: "2026-12-10 00:00:00", visits: 9 },
    { surface: "poll", path: "/antiga", visitor: "human", origin: "search", day: "2026-09-25 00:00:00", visits: 2 },
  ]);
  const longo = buildExternalReport(rows, now, { coverageSince: new Date("2026-08-01") });
  const by = Object.fromEntries(longo.map((r) => [r.path, r]));
  assert.equal(by["/confirmado"].d30, 4);
  assert.equal(by["/confirmado"].topOrigin, "email");
  assert.equal(by["/confirmado"].removalCandidate, "nao");
  assert.equal(by["/velha"].d90, 0, "visitante não classificado não é uso humano");
  assert.equal(by["/velha"].unclassified90, 9);
  assert.equal(by["/velha"].removalCandidate, "indeterminado", "não classificado > 0 nunca fecha 'sim' (#16006)");
  assert.equal(by["/antiga"].d90, 2);
  assert.equal(by["/antiga"].removalCandidate, "sim");
  const curto = buildExternalReport(rows, now, { coverageSince: new Date("2026-12-01") });
  assert.ok(curto.every((r) => r.removalCandidate === "indeterminado"), "coleta < 60d não conclui nada");
  assert.ok(formatExternal(longo).includes("candidata_remocao"));
});

test("navegador embutido do iOS (Instagram/Facebook) é humano, não 'unknown' (#16006)", () => {
  const instagram =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21C62 Instagram 312.0.0.22.114 (iPhone14,5; iOS 17_2; pt_BR; pt-BR; scale=3.00; 1170x2532; 540786329)";
  const facebook =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/21C62 [FBAN/FBIOS;FBAV/450.0.0.38.108;FBBV/565;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/17.2;FBSS/3;FBID/phone;FBLC/pt_BR]";
  assert.equal(classifyVisitor(instagram), "human");
  assert.equal(classifyVisitor(facebook), "human");
  assert.equal(classifyVisitor("Mozilla/5.0 (iPhone) Mobile/15E148 Googlebot/2.1"), "bot");
  assert.equal(classifyVisitor("Mozilla/5.0 (compatible; foo)"), "unknown");
});

test("relatório: unclassified90 > 0 com d60=0 é indeterminado; com d60>0 segue 'nao' (#16006)", () => {
  const now = new Date("2026-12-20T00:00:00Z");
  const { rows } = parseExternal([
    { surface: "poll", path: "/x", visitor: "unknown", origin: "external", day: "2026-12-10 00:00:00", visits: 3 },
    { surface: "poll", path: "/y", visitor: "unknown", origin: "external", day: "2026-12-10 00:00:00", visits: 3 },
    { surface: "poll", path: "/y", visitor: "human", origin: "external", day: "2026-12-10 00:00:00", visits: 1 },
  ]);
  const by = Object.fromEntries(buildExternalReport(rows, now, { coverageSince: new Date("2026-08-01") }).map((r) => [r.path, r]));
  assert.equal(by["/x"].removalCandidate, "indeterminado");
  assert.equal(by["/y"].removalCandidate, "nao");
});

test("log do Studio: polling de API na mesma rota não cresce sem limite", async () => {
  const root = mkdtempSync(join(tmpdir(), "pv15967-"));
  try {
    resetApiThrottle();
    const t0 = new Date("2026-12-20T10:00:00Z");
    for (let i = 0; i < 50; i++) {
      await recordPageview(root, "/api/state", new Date(t0.getTime() + i * 1000), "m1");
    }
    await recordPageview(root, "/api/state", new Date(t0.getTime() + API_THROTTLE_MS + 1), "m1");
    await recordPageview(root, "/pagina", new Date(t0.getTime() + 1000), "m1");
    await recordPageview(root, "/pagina", new Date(t0.getTime() + 2000), "m1");
    const lines = readFileSync(pageviewsPath(root), "utf8").trim().split("\n");
    assert.equal(lines.filter((l) => l.includes("/api/state")).length, 2);
    assert.equal(lines.filter((l) => l.includes("/pagina")).length, 2, "páginas não são deduplicadas");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
