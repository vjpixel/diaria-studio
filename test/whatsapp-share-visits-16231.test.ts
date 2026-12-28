/**
 * #16231: contador de visitas pelo botão "Compartilhar no WhatsApp" no Worker
 * `site` e a leitura por edição.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyShareVisit,
  SHARE_VISIT_TTL_SECONDS,
  shareVisitKeyForRequest,
} from "../scripts/lib/shared/whatsapp-share-visits.ts";
import {
  argError,
  buildReport,
  clicksByEdition,
  fetchVisitCounters,
  formatReport,
  signupsByEdition,
  visitsByEdition,
} from "../scripts/whatsapp-share-report.ts";
import { buildWhatsappEditionUrl } from "../scripts/lib/newsletter-render-html.ts";
import { brtDayKey } from "../scripts/lib/shared/brt.ts";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";

const BROWSER = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const PREVIEW = "WhatsApp/2.23.20 A";
const URL_BOTAO = "https://diar.ia.br/p/uma-edicao?utm_source=whatsapp&utm_medium=share&utm_campaign=261216";

function env(store: Map<string, string>, asset = () => new Response("<html></html>", { status: 200 }), kvFails = false): Env {
  return {
    ASSETS: { fetch: async () => asset() } as unknown as Env["ASSETS"],
    POLL: { get: async () => null } as unknown as Env["POLL"],
    CURSOS_SUBSCRIBERS: {
      get: async (k: string) => {
        if (kvFails) throw new Error("KV fora");
        return store.get(k) ?? null;
      },
      put: async (k: string, v: string) => void store.set(k, v),
    } as unknown as Env["CURSOS_SUBSCRIBERS"],
  };
}

async function visit(url: string, ua: string | null, e: Env, method = "GET"): Promise<Response> {
  return worker.fetch(new Request(url, { method, headers: ua ? { "User-Agent": ua } : {} }), e);
}

const shareKeys = (store: Map<string, string>) => [...store].filter(([k]) => k.startsWith("counter:wa-share:"));

describe("#16231 contador no Worker site", () => {
  it("soma pessoa, previa e outro por edição e dia BRT; bot não soma", async () => {
    const store = new Map<string, string>();
    const e = env(store);
    const day = brtDayKey();
    await visit(URL_BOTAO, BROWSER, e);
    await visit(URL_BOTAO, BROWSER, e);
    await visit(URL_BOTAO, PREVIEW, e);
    await visit(URL_BOTAO, "okhttp/4.9", e);
    await visit(URL_BOTAO, "Mozilla/5.0 (compatible; Googlebot/2.1)", e);
    assert.deepEqual(Object.fromEntries(shareKeys(store)), {
      [`counter:wa-share:pessoa:261216:${day}`]: "2",
      [`counter:wa-share:previa:261216:${day}`]: "1",
      [`counter:wa-share:outro:261216:${day}`]: "1",
    });
  });

  it("casa com a URL que o botão do e-mail gera", async () => {
    const store = new Map<string, string>();
    await visit(buildWhatsappEditionUrl("261216", "Título do D1"), BROWSER, env(store));
    assert.equal(shareKeys(store).length, 1);
  });

  it("UA ausente é outro; WhatsApp no meio do UA segue pessoa", () => {
    assert.equal(classifyShareVisit(null), "outro");
    assert.equal(classifyShareVisit(`${BROWSER} WhatsApp/2.0`), "pessoa");
  });

  it("sem a UTM, com campanha fora do formato, HEAD ou fora de /p/ não grava", async () => {
    const store = new Map<string, string>();
    const e = env(store);
    const q = "utm_source=whatsapp&utm_medium=share";
    await visit("https://diar.ia.br/p/x", BROWSER, e);
    await visit("https://diar.ia.br/p/x?utm_source=whatsapp&utm_medium=referral&utm_campaign=261216", BROWSER, e);
    await visit(`https://diar.ia.br/p/x?${q}`, BROWSER, e);
    await visit(`https://diar.ia.br/p/x?${q}&utm_campaign=convite-leitor`, BROWSER, e);
    await visit(`https://diar.ia.br/p/x?${q}&utm_campaign=2612160`, BROWSER, e);
    await visit(`https://diar.ia.br/?${q}&utm_campaign=261216`, BROWSER, e);
    await visit(URL_BOTAO, BROWSER, e, "HEAD");
    assert.equal(shareKeys(store).length, 0);
  });

  it("#17267: só conta data AAMMDD que existe e não passa de D+1", () => {
    const day = "2026-12-31";
    const key = (campaign: string) =>
      shareVisitKeyForRequest(
        new URL(`https://diar.ia.br/p/x?utm_source=whatsapp&utm_medium=share&utm_campaign=${campaign}`),
        BROWSER,
        day,
      );
    for (const ok of ["261231", "270101", "261001", "250102"]) assert.ok(key(ok), ok);
    // mês 00 e 13, dia 00 e 32, 30/02, D+2 e datas distantes
    for (const no of ["261301", "260001", "261200", "261232", "260230", "270102", "991231", "999999", "000000"]) {
      assert.equal(key(no), null, no);
    }
  });

  it("#17267: o contador do WhatsApp grava com prazo; o de /edicao segue sem", async () => {
    const puts: [string, unknown][] = [];
    const e = env(new Map());
    e.CURSOS_SUBSCRIBERS = {
      get: async () => null,
      put: async (k: string, _v: string, opts?: unknown) => void puts.push([k, opts]),
    } as unknown as Env["CURSOS_SUBSCRIBERS"];
    await visit(URL_BOTAO, BROWSER, e);
    await visit("https://diar.ia.br/edicao", BROWSER, e);
    assert.equal(puts.length, 2);
    assert.match(puts[0][0], /^counter:wa-share:/);
    assert.deepEqual(puts[0][1], { expirationTtl: SHARE_VISIT_TTL_SECONDS });
    assert.equal(puts[1][1], undefined);
  });

  it("o 307 da barra final não conta; o fallback do Kit (404) conta", async () => {
    const store = new Map<string, string>();
    await visit(URL_BOTAO, BROWSER, env(store, () => new Response(null, { status: 307 })));
    assert.equal(shareKeys(store).length, 0);
    const res = await visit(URL_BOTAO, BROWSER, env(store, () => new Response(null, { status: 404 })));
    assert.equal(res.status, 302);
    assert.equal(shareKeys(store).length, 1);
  });

  it("usa waitUntil: a resposta não espera o KV", async () => {
    const pending: Promise<unknown>[] = [];
    const e = env(new Map());
    e.CURSOS_SUBSCRIBERS = { get: () => new Promise(() => {}), put: async () => {} } as unknown as Env["CURSOS_SUBSCRIBERS"];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
    const res = await worker.fetch(new Request(URL_BOTAO, { headers: { "User-Agent": BROWSER } }), e, ctx as never);
    assert.equal(res.status, 200);
    assert.ok(pending.length >= 1);
  });

  it("falha do KV não muda a resposta", async (t) => {
    t.mock.method(console, "error", () => {});
    const res = await visit(URL_BOTAO, BROWSER, env(new Map(), undefined, true));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "<html></html>");
  });
});

// Cabeçalho real de data/link-ctr-table.csv; linhas sintéticas no formato de build-link-ctr.ts.
const CSV = [
  "date,post_title,section_title,anchor,base_url,domain,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct,category,section,origin,enrichment_state",
  "2026-12-16,T,BRASIL,Compartilhar no WhatsApp,https://wa.me?utm_medium=share&utm_campaign=261216,wa.me,100,8,8,8.00,Outro,Destaque,BR,enriched_n",
  "2026-12-16,T,Para encerrar,Convide pelo WhatsApp,https://wa.me?utm_medium=referral&utm_campaign=convite-leitor,wa.me,100,1,1,1.00,Outro,Outro,INT,enriched_n",
  "2026-12-15,[teste] T,BRASIL,Compartilhar no WhatsApp,https://wa.me?utm_medium=share&utm_campaign=261216,wa.me,1,5,5,0.00,Outro,Destaque,BR,enriched_n",
  "2026-12-14,T,BRASIL,Compartilhar no WhatsApp,https://wa.me?utm_medium=share&utm_campaign=261214,wa.me,100,9,9,9.00,Outro,Destaque,BR,enriched_n",
  "2026-12-17,T,BRASIL,Compartilhar no WhatsApp,https://wa.me?utm_medium=share&utm_campaign=261217,wa.me,0,0,0,,Outro,Destaque,BR,never_enriched",
].join("\n");

describe("#16231 leitura por edição", () => {
  it("cliques: só o botão de compartilhar, sem teste; não coletado é null", () => {
    assert.deepEqual(Object.fromEntries(clicksByEdition(CSV)), { "261216": 8, "261214": 9, "261217": null });
  });

  it("cadastros: sem conta interna, sem contar alias duas vezes", () => {
    const rows = [
      { subscriberId: 1, edition: "261216", email: "a@example.com" },
      { subscriberId: 1, edition: "261216", email: "a2@example.com" },
      { subscriberId: 2, edition: "261216", email: "interna@example.com" },
      { subscriberId: 3, edition: null, email: null },
    ];
    const got = signupsByEdition(rows, (email) => email.startsWith("interna@"));
    assert.deepEqual(Object.fromEntries(got), { "261216": 1, "": 1 });
  });

  it("tabela por edição; totais só a partir do início da medição e com clique conhecido", () => {
    const visits = visitsByEdition([
      { key: "counter:wa-share:pessoa:261216:2026-12-16", value: "3" },
      { key: "counter:wa-share:pessoa:261216:2026-12-17", value: "1" },
      { key: "counter:wa-share:previa:261216:2026-12-16", value: "2" },
      { key: "counter:wa-share:pessoa:261214:2026-12-16", value: "7" },
    ]);
    const report = buildReport(clicksByEdition(CSV), visits, new Map());
    assert.deepEqual(
      report.rows.map((r) => [r.edition, r.clicks, r.pessoa, r.measured]),
      [["261214", 9, 7, false], ["261216", 8, 4, true], ["261217", null, 0, true]],
    );
    assert.deepEqual(report.totals, { editions: 1, clicks: 8, previa: 2, pessoa: 4, signups: 0, ratio: 0.5 });
    const text = formatReport(report);
    assert.match(text, /261214.*parcial/);
    assert.match(text, /261217\s+\?/);
    assert.match(text, /a partir de 20 edições/);
  });

  it("--csv, --db e --desde sem valor são erro, não caem no padrão", () => {
    assert.match(argError(["--csv"]) ?? "", /--csv/);
    assert.match(argError(["--db", "--json"]) ?? "", /--db/);
    assert.match(argError(["--csv="]) ?? "", /--csv/);
    assert.match(argError(["--desde"]) ?? "", /--desde/);
    assert.equal(argError(["--csv", "a.csv", "--db=b.db", "--desde", "261216", "--json"]), null);
  });

  it("fonte ausente sai como ?, nunca zero", () => {
    const visits = visitsByEdition([{ key: "counter:wa-share:pessoa:261216:2026-12-16", value: "3" }]);
    const report = buildReport(null, visits, null);
    assert.equal(report.rows[0].clicks, null);
    assert.equal(report.rows[0].signups, null);
    assert.equal(report.totals.ratio, null);
  });

  it("lê os contadores por prefixo na API do KV", async () => {
    const key = "counter:wa-share:pessoa:261216:2026-12-16";
    const fetchFn = async (url: string) =>
      new Response(
        JSON.stringify(
          url.includes("/bulk/get")
            ? { success: true, result: { values: { [key]: "5" } } }
            : { success: true, result: [{ name: key }], result_info: {} },
        ),
      );
    const got = await fetchVisitCounters({ accountId: "a", token: "t", namespaceId: "n", fetchFn });
    assert.deepEqual(got, [{ key, value: "5" }]);
  });
});
