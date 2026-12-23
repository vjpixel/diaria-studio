import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  perguntaFrequenciaAtiva,
  parseFrequenciaUrl,
  frequenciaUrl,
  buildFrequenciaPageHtml,
  frequenciaPagePath,
  stripPerguntaFrequencia,
  FREQUENCIA_OPCOES,
} from "../scripts/lib/pergunta-frequencia.ts";
import { apurarFrequencia, formatarResultado } from "../scripts/lib/pergunta-frequencia-resultado.ts";
import { coletarVotos, type ResultadoDeps } from "../scripts/pergunta-frequencia-resultado.ts";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import { buildArchivePageHtml } from "../scripts/lib/site-archive-pages.ts";
import site from "../workers/site/src/index.ts";

const cfg = { enabled: true, first_edition: "261224", editions: 5 };

test("janela: 5 dias úteis a partir da 261224, sem fim de semana", () => {
  const on = (d: string) => perguntaFrequenciaAtiva(d, cfg);
  assert.equal(on("261223"), false, "véspera");
  assert.equal(on("261224"), true, "1ª");
  assert.equal(on("261226"), false, "sábado");
  assert.equal(on("261227"), false, "domingo");
  assert.equal(on("261230"), true, "5ª");
  assert.equal(on("261231"), false, "6ª");
  assert.equal(perguntaFrequenciaAtiva("261224", { ...cfg, enabled: false }), false);
  assert.equal(perguntaFrequenciaAtiva("261224", undefined), false);
  assert.equal(on("xxxxxx"), false);
});

test("config do repo liga a janela na 261224", () => {
  const real = JSON.parse(readFileSync(resolve("platform.config.json"), "utf8")).pergunta_frequencia;
  assert.deepEqual([real.enabled, real.first_edition, real.editions], [true, "261224", 5]);
});

const content = (edition: string) => ({
  title: "t",
  subtitle: "s",
  coverageLine: "Abertura da edição.",
  eia: { edition, credit: "" },
  destaques: [{ n: 1 as const, category: "PESQUISA", title: "Destaque um", body: "corpo", why: "porque", url: "https://example.com/a" }],
  sections: [],
});

test("bloco: só no esp kit, dentro da janela, antes do D1 e depois da abertura", () => {
  const kit = renderHTML(content("261224") as never, { esp: "kit", perguntaFrequencia: cfg });
  const pos = kit.indexOf("Como você prefere receber");
  assert.ok(pos > kit.indexOf("Abertura da edição."), "depois da abertura");
  assert.ok(pos < kit.indexOf("Destaque um"), "antes do D1");
  for (const o of FREQUENCIA_OPCOES) assert.ok(kit.includes(frequenciaUrl(o.slug, "261224")), o.slug);
  assert.doesNotMatch(kit, /[→←]/);
  assert.equal(stripPerguntaFrequencia(kit).includes("/frequencia/"), false);
  assert.ok(stripPerguntaFrequencia(kit).includes("Destaque um"));
  for (const opts of [{}, { esp: "brevo" as const }, { esp: "brevo" as const, fullDocument: true }, { fullDocument: true }]) {
    assert.ok(!renderHTML(content("261224") as never, { ...opts, perguntaFrequencia: cfg }).includes("/frequencia/"));
  }
  assert.ok(!renderHTML(content("261231") as never, { esp: "kit", perguntaFrequencia: cfg }).includes("/frequencia/"));
});

test("acervo do site gerado a partir do HTML do Kit não leva o bloco", () => {
  const kit = renderHTML(content("261224") as never, { esp: "kit", perguntaFrequencia: cfg });
  const page = buildArchivePageHtml({
    slug: "x",
    title: "x",
    status: "confirmed",
    content: { free: { web: `<html><head></head><body>${kit.replace(/\{\{[^}]*\}\}/g, "u")}</body></html>` } },
  } as never);
  assert.ok(!page.includes("/frequencia/"));
});

test("link: caminho casa com UTM extra; outros hosts e edições ausentes não", () => {
  assert.deepEqual(parseFrequenciaUrl(`${frequenciaUrl("os-dois", "261224")}&utm_campaign=z`), {
    slug: "os-dois",
    edition: "261224",
  });
  assert.equal(parseFrequenciaUrl("https://diar.ia.br/frequencia/os-dois"), null);
  assert.equal(parseFrequenciaUrl("https://exemplo.com/frequencia/os-dois?ed=261224"), null);
  assert.equal(parseFrequenciaUrl("https://diar.ia.br/frequencia/nunca?ed=261224"), null);
});

test("apuração: vale a edição mais recente; duas opções na mesma edição = indefinido", () => {
  const sent = ["a@x.com", "b@x.com", "c@x.com", "d@x.com"];
  const r = apurarFrequencia([
    { edition: "261224", publico: "diaria", sent, opens: ["a@x.com"], votes: { "todo-dia": ["a@x.com", "b@x.com"] } },
    {
      edition: "261225",
      publico: "diaria",
      sent,
      opens: ["A@x.com"],
      votes: { "os-dois": ["A@x.com", "c@x.com"], "todo-dia": ["c@x.com"] },
    },
    { edition: "261224", publico: "frio", sent: ["f@x.com"], opens: [], votes: { "uma-vez-por-semana": ["f@x.com"] } },
  ]);
  assert.deepEqual(r.diaria.votos, { "todo-dia": 1, "uma-vez-por-semana": 0, "os-dois": 1, indefinido: 1 });
  assert.equal(r.diaria.votantes, 2);
  assert.equal(r.diaria.destinatarios, 4);
  assert.equal(r.diaria.recorte.frequente["os-dois"], 1);
  assert.equal(r.diaria.recorte.pouco["todo-dia"], 1);
  assert.equal(r.frio.votos["uma-vez-por-semana"], 1);
  assert.doesNotMatch(formatarResultado(r), /@/);
});

test("coleta: casa por caminho com UTM diferente, separa frio, ignora teste e broadcast sem o bloco", async () => {
  const b = (id: number, extra: object = {}) => ({ id, subject: "s", send_at: "2026-12-24T09:00:00Z", description: null, ...extra });
  const link = `${frequenciaUrl("todo-dia", "261224")}&utm_source=q${"x"}`;
  const deps: ResultadoDeps = {
    listCompleted: async () =>
      [b(1), b(2, { description: "Semanal frio (#11221) — edição 261224" }), b(3, { subject: "[teste] s" }), b(4), b(5, { send_at: "2026-12-01T09:00:00Z" })] as never,
    getContent: async (id) => (id === 4 ? "<p>sem bloco</p>" : `<a href="${frequenciaUrl("todo-dia", "261224")}">`),
    getLinkClicks: async () => [{ url: link, unique_clicks: 1 }, { url: "https://example.com", unique_clicks: 9 }] as never,
    clickers: async (id) => [`${id}@x.com`],
    audience: async (id) => [`${id}@x.com`],
    warn: () => assert.fail("sem aviso"),
  };
  const got = await coletarVotos("261224", deps);
  assert.deepEqual(got.map((x) => [x.publico, x.votes["todo-dia"]]), [["diaria", ["1@x.com"]], ["frio", ["2@x.com"]]]);
});

test("páginas: três rotas commitadas, noindex, iguais ao gerador, fora do sitemap", () => {
  const sitemap = readFileSync(resolve("workers/site/public/sitemap.xml"), "utf8");
  assert.ok(!sitemap.includes("/frequencia/"));
  for (const { slug, label } of FREQUENCIA_OPCOES) {
    const html = readFileSync(resolve("workers/site/public", frequenciaPagePath(slug)), "utf8").replace(/\r\n/g, "\n");
    assert.equal(html, buildFrequenciaPageHtml(slug));
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.ok(html.includes(`Voto registrado: ${label}.`));
  }
});

test("Worker: serve a página da opção e devolve 404 para opção desconhecida", async () => {
  const env = {
    ASSETS: {
      fetch: async (req: Request) => {
        const slug = new URL(req.url).pathname.split("/")[2];
        const known = FREQUENCIA_OPCOES.some((o) => o.slug === slug);
        return known
          ? new Response(buildFrequenciaPageHtml(slug as never), { headers: { "content-type": "text/html" } })
          : new Response("nf", { status: 404 });
      },
    },
  };
  const get = (p: string) => site.fetch(new Request(`https://diar.ia.br${p}`), env as never, { waitUntil() {} } as never);
  for (const o of FREQUENCIA_OPCOES) assert.equal((await get(`/frequencia/${o.slug}?ed=261224`)).status, 200);
  assert.equal((await get("/frequencia/nunca")).status, 404);
});
