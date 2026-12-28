import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { adicionarPerguntaNaPrevia, NOTA_PREVIA_FREQUENCIA } from "../scripts/lib/pergunta-frequencia-previa.ts";
import {
  perguntaFrequenciaAtiva,
  parseFrequenciaUrl,
  frequenciaUrl,
  buildFrequenciaPageHtml,
  stripPerguntaFrequencia,
  FREQUENCIA_OPCOES,
} from "../scripts/lib/pergunta-frequencia.ts";
import { apurarFrequencia, formatarResultado } from "../scripts/lib/pergunta-frequencia-resultado.ts";
import { coletarVotos, type ResultadoDeps } from "../scripts/pergunta-frequencia-resultado.ts";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import { buildArchivePageHtml } from "../scripts/lib/site-archive-pages.ts";
import site from "../workers/site/src/index.ts";
import { editionLinkFromFeed, VER_EDICOES_TEXTO, VOLTAR_EDICAO_TEXTO } from "../scripts/lib/shared/frequencia-voltar.ts";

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
  for (const editions of [undefined, "5", 0, -1, 2.5]) {
    assert.equal(perguntaFrequenciaAtiva("261224", { ...cfg, editions } as never), false, String(editions));
  }
  assert.equal(perguntaFrequenciaAtiva("261224", { ...cfg, enabled: "true" } as never), false);
  const virada = { ...cfg, first_edition: "261230" };
  for (const d of ["261230", "261231", "270101", "270104", "270105"]) assert.equal(perguntaFrequenciaAtiva(d, virada), true, d);
  assert.equal(perguntaFrequenciaAtiva("270106", virada), false);
});

test("config do repo liga a janela na 261224", () => {
  const real = JSON.parse(readFileSync(resolve("platform.config.json"), "utf8")).pergunta_frequencia;
  assert.deepEqual([real.enabled, real.first_edition, real.editions], [true, "261224", 6]);
  for (const d of ["261224", "261225", "261228", "261229", "261230", "261231"]) {
    assert.equal(perguntaFrequenciaAtiva(d, real), true, d);
  }
  for (const d of ["261223", "261226", "261227", "270101"]) assert.equal(perguntaFrequenciaAtiva(d, real), false, d);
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
  // O espaço separa os botões onde a margem de inline é ignorada (Outlook).
  assert.equal(kit.match(/\/frequencia\/[^"]+"[^>]*>[^<]*<\/a> <a /g)?.length, FREQUENCIA_OPCOES.length - 1);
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

test("apuração: edição mais recente vale; duas opções = indefinido; recorte só com 3+ edições", () => {
  const sent = ["a@x.com", "b@x.com", "c@x.com", "d@x.com"];
  const r = apurarFrequencia([
    { edition: "261224", sent, opens: ["a@x.com"], votes: { "todo-dia": ["a@x.com", "b@x.com"] } },
    { edition: "261225", sent, opens: ["A@x.com"], votes: { "os-dois": ["A@x.com", "c@x.com"], "todo-dia": ["c@x.com"] } },
    { edition: "261228", sent: [...sent.slice(0, 3), "n@x.com"], opens: [], votes: { "todo-dia": ["n@x.com"] } },
  ]);
  assert.deepEqual(r.votos, { "todo-dia": 2, "uma-vez-por-semana": 0, "os-dois": 1, indefinido: 1 });
  assert.equal(r.votantes, 3);
  assert.equal(r.destinatarios, 5);
  assert.equal(r.recorte.frequente["os-dois"], 1);
  assert.equal(r.recorte.pouco["todo-dia"], 1);
  assert.equal(r.recorte.sem_base["todo-dia"], 1);
  assert.equal(r.recorte.sem_base.destinatarios, 2);
  assert.doesNotMatch(formatarResultado(r), /@/);
});

// Formato das respostas do Kit: resposta real vista em 23/12/2026 (broadcast
// 27802876) — `send_at` ISO, `/broadcasts/{id}/clicks` com `url` + `unique_clicks`,
// `/subscribers/filter` com `email_address` (já reduzido a `DrainResult`).
const broadcast = (id: number, extra: object = {}) => ({
  id,
  subject: "s",
  send_at: "2026-12-24T09:00:00Z",
  ...extra,
});
const drain = (...emails: string[]) => ({ emails, descartadas: 0 });
const link = `${frequenciaUrl("todo-dia", "261224")}&utm_source=q`;
const fakeDeps = (over: Partial<ResultadoDeps> = {}): ResultadoDeps => ({
  listCompleted: async () =>
    [broadcast(1), broadcast(3, { subject: "[teste] s" }), broadcast(6, { subject: "[TESTE] s" }), broadcast(4), broadcast(5, { send_at: "2026-12-01T09:00:00Z" })] as never,
  getContent: async (id) => (id === 4 ? "<p>sem bloco</p>" : `<a href="${frequenciaUrl("todo-dia", "261224")}">`),
  getRecipients: async () => 1,
  getLinkClicks: async () => [{ url: link, unique_clicks: 1 }, { url: "https://example.com", unique_clicks: 9 }] as never,
  clickers: async () => drain("1@x.com"),
  audience: async () => drain("1@x.com"),
  testEmails: async () => [],
  ...over,
});

test("coleta: casa por caminho com UTM diferente; ignora teste, data anterior e broadcast sem o bloco", async () => {
  const got = await coletarVotos("261224", fakeDeps());
  assert.deepEqual(got.broadcasts.map((x) => x.votes["todo-dia"]), [["1@x.com"]]);
  assert.deepEqual(got.avisos, []);
});

test("coleta: divergência vira aviso; zero do filtro e enviados vazios são erro", async () => {
  const got = await coletarVotos(
    "261224",
    fakeDeps({ clickers: async () => ({ emails: ["1@x.com", "2@x.com"], descartadas: 1 }), getRecipients: async () => 7 }),
  );
  const avisos = got.avisos.join("\n");
  assert.match(avisos, /filtro devolveu 2 e o Kit conta 1/);
  assert.match(avisos, /1 linha\(s\) sem e-mail/);
  assert.match(avisos, /stats\.recipients/);
  assert.match(formatarResultado(apurarFrequencia(got.broadcasts), got.avisos), /AVISO: /);
  await assert.rejects(coletarVotos("261224", fakeDeps({ clickers: async () => drain() })), /não devolveu ninguém/);
  await assert.rejects(coletarVotos("261224", fakeDeps({ audience: async () => drain() })), /enviados veio vazio/);
});

test("coleta: nenhum broadcast é erro; edição já passada sem broadcast vira aviso", async () => {
  await assert.rejects(coletarVotos("261224", fakeDeps({ listCompleted: async () => [] })), /nenhum broadcast/);
  await assert.rejects(coletarVotos("261224", fakeDeps({ getContent: async () => "<p>sem bloco</p>" })), /nenhum broadcast/);
  const { avisos } = await coletarVotos("261224", fakeDeps(), { editions: 6, now: new Date("2026-12-29T08:00:00Z") });
  assert.deepEqual(
    avisos.map((a) => a.match(/^edição (\d{6})/)?.[1]),
    ["261225", "261228"],
    "261229 ainda não saiu às 05:00 BRT",
  );
});

test("coleta: aberturas vazias viram aviso", async () => {
  const got = await coletarVotos("261224", fakeDeps({ audience: async (_id, type) => (type === "opens" ? drain() : drain("1@x.com")) }));
  assert.match(got.avisos.join("\n"), /aberturas veio vazio/);
});

test("coleta: único votante apagado do Kit só segue com --seguir-sem-votante, sem o voto", async () => {
  const doisLinks = (cliquesVazio: number) =>
    fakeDeps({
      getLinkClicks: async () =>
        [
          { url: link, unique_clicks: cliquesVazio },
          { url: frequenciaUrl("os-dois", "261224"), unique_clicks: 1 },
        ] as never,
      clickers: async (_id, url) => (url === link ? drain() : drain("2@x.com")),
    });
  await assert.rejects(coletarVotos("261224", doisLinks(1)), /--seguir-sem-votante/);
  for (const n of [1, 2]) {
    const got = await coletarVotos("261224", doisLinks(n), { seguirSemVotante: true });
    assert.deepEqual(got.broadcasts.map((x) => x.votes), [{ "os-dois": ["2@x.com"] }]);
    assert.match(got.avisos.join("\n"), /ficaram de fora/);
  }
  const seguir = { seguirSemVotante: true };
  await assert.rejects(coletarVotos("261224", doisLinks(3), seguir), /Não parece votante apagado/);
  await assert.rejects(coletarVotos("261224", fakeDeps({ clickers: async () => drain() }), seguir), /todos os links vazios/);
});

test("coleta: voto de endereço de teste é avisado e continua na conta; leitura falha vira aviso", async () => {
  const got = await coletarVotos("261224", fakeDeps({ testEmails: async () => [" 1@X.com ", "outro@x.com"] }));
  assert.match(got.avisos.join("\n"), /^1 votante\(s\) são endereços que recebem o e-mail de teste/);
  assert.equal(apurarFrequencia(got.broadcasts).votos["todo-dia"], 1);
  assert.doesNotMatch(got.avisos.join("\n"), /@/);
  const falhou = await coletarVotos(
    "261224",
    fakeDeps({
      testEmails: async () => {
        throw new Error("429");
      },
    }),
  );
  assert.match(falhou.avisos.join("\n"), /endereços de teste não lidos \(429\)/);
});

test("prévia do gate 4: mostra o bloco só na janela, depois do body, sem duplicar o do Kit", () => {
  const neutro = renderHTML(content("261231") as never, { fullDocument: true });
  const na = adicionarPerguntaNaPrevia(neutro, "261231", { ...cfg, editions: 6 });
  assert.ok(na.includes(NOTA_PREVIA_FREQUENCIA));
  assert.ok(na.includes(frequenciaUrl("os-dois", "261231")));
  assert.ok(na.indexOf(NOTA_PREVIA_FREQUENCIA) > na.search(/<body/i));
  assert.equal(adicionarPerguntaNaPrevia(neutro, "270101", { ...cfg, editions: 6 }), neutro);
  assert.equal(adicionarPerguntaNaPrevia(na, "261231", { ...cfg, editions: 6 }), na);
});

test("embed-images-base64: só newsletter-final.html ganha o bloco, e o arquivo de origem não muda", () => {
  const root = mkdtempSync(join(tmpdir(), "previa-16537-"));
  const dir = join(root, "261224");
  mkdirSync(dir);
  writeFileSync(join(dir, "images.json"), "{}");
  for (const [nome, leva] of [["newsletter-final.html", true], ["social-preview.html", false]] as const) {
    writeFileSync(join(dir, nome), "<p>x</p>");
    const out = join(dir, `out-${nome}`);
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve("scripts/embed-images-base64.ts"), "--html", join(dir, nome), "--images", join(dir, "images.json"), "--edition-dir", dir, "--out", out],
      { encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(out, "utf8").includes("/frequencia/"), leva, nome);
    assert.equal(readFileSync(join(dir, nome), "utf8"), "<p>x</p>");
  }
  rmSync(root, { recursive: true, force: true });
});

const publicFile = (path: string) => resolve("workers/site/public", `.${path}`, "index.html");

test("páginas: três rotas commitadas, noindex, iguais ao gerador, fora do sitemap", () => {
  const sitemap = readFileSync(resolve("workers/site/public/sitemap.xml"), "utf8");
  assert.ok(!sitemap.includes("/frequencia/"));
  for (const { slug, label } of FREQUENCIA_OPCOES) {
    const html = readFileSync(publicFile(`/frequencia/${slug}`), "utf8").replace(/\r\n/g, "\n");
    assert.equal(html, buildFrequenciaPageHtml(slug));
    assert.match(html, /<meta name="robots" content="noindex">/);
    assert.ok(html.includes(`Voto registrado: ${label}.`));
  }
});

test("Worker: serve os arquivos reais de public/frequencia e 404 para opção desconhecida", async () => {
  const env = {
    ASSETS: {
      fetch: async (req: Request) => {
        const file = publicFile(new URL(req.url).pathname);
        return existsSync(file) ? new Response(readFileSync(file, "utf8")) : new Response("nf", { status: 404 });
      },
    },
  };
  const get = (p: string) => site.fetch(new Request(`https://diar.ia.br${p}`), env as never, { waitUntil() {} } as never);
  for (const o of FREQUENCIA_OPCOES) {
    const res = await get(`/frequencia/${o.slug}?ed=261224`);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes(`Voto registrado: ${o.label}.`));
  }
  assert.equal((await get("/frequencia/nunca")).status, 404);
});

const FEED = `<rss><channel>
<item><link>https://diar.ia.br/p/edicao-nova</link><pubDate>Mon, 28 Dec 2026 09:00:00 GMT</pubDate></item>
<item><link>https://diar.ia.br/p/edicao-da-vespera-de-natal</link><pubDate>Thu, 24 Dec 2026 09:00:00 GMT</pubDate></item>
<item><link>https://exemplo.com/p/fora</link><pubDate>Wed, 23 Dec 2026 09:00:00 GMT</pubDate></item>
</channel></rss>`;

/** Pede a página ao Worker com o HTML real commitado e um feed de fixture (#17333). */
async function getComFeed(path: string, feed: string | null = FEED, init?: RequestInit) {
  const env = {
    ASSETS: {
      fetch: async (req: Request) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/feed.xml") {
          if (feed === null) throw new Error("feed fora");
          return new Response(feed);
        }
        return new Response(readFileSync(publicFile(pathname), "utf8"), { headers: { ETag: '"x"' } });
      },
    },
  };
  return site.fetch(new Request(`https://diar.ia.br${path}`, init), env as never, { waitUntil() {} } as never);
}

const utm = "utm_source=diaria-frequencia&amp;utm_medium=site&amp;utm_campaign=voltar-edicao";
const linkHome = `<a href="https://diar.ia.br/?${utm}">${VER_EDICOES_TEXTO}</a>`;

test("volta: edição válida leva o link para a /p/ daquela data, nas três páginas", async () => {
  for (const { slug } of FREQUENCIA_OPCOES) {
    const res = await getComFeed(`/frequencia/${slug}?ed=261224&utm_source=q`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes(`<a href="https://diar.ia.br/p/edicao-da-vespera-de-natal?${utm}">${VOLTAR_EDICAO_TEXTO}</a>`), slug);
    assert.ok(!html.includes(VER_EDICOES_TEXTO));
    assert.equal(res.headers.get("ETag"), null);
    assert.equal(res.headers.get("Cache-Control"), "no-cache");
    assert.doesNotMatch(html, /[→←]/);
  }
  const head = await getComFeed("/frequencia/os-dois?ed=261224", FEED, { method: "HEAD" });
  assert.equal(await head.text(), "");
});

test("volta: valor malicioso ou desconhecido nunca entra na página e cai na home", async () => {
  const ruins = [
    '"><script>alert(1)</script>',
    "https://exemplo.com/",
    "//exemplo.com",
    "261224x",
    "261224/../x",
    "261225", // sem edição nessa data
    "261223", // link do feed fora de diar.ia.br/p/
  ];
  for (const ed of ruins) {
    const res = await getComFeed(`/frequencia/todo-dia?ed=${encodeURIComponent(ed)}`);
    const html = await res.text();
    assert.equal(res.status, 200, ed);
    assert.equal(html, buildFrequenciaPageHtml("todo-dia").replace(/\n/g, html.includes("\r\n") ? "\r\n" : "\n"), ed);
  }
  assert.equal(editionLinkFromFeed(FEED, "261224"), "https://diar.ia.br/p/edicao-da-vespera-de-natal");
});

test("volta: sem parâmetro ou com feed fora, a página estática já traz o link para a home", async () => {
  assert.ok(buildFrequenciaPageHtml("os-dois").includes(linkHome), "vale sem JavaScript e sem Worker");
  assert.doesNotMatch(buildFrequenciaPageHtml("os-dois"), /<script/);
  for (const [path, feed] of [["/frequencia/os-dois", FEED], ["/frequencia/os-dois?ed=261224", null]] as const) {
    const res = await getComFeed(path, feed);
    assert.equal(res.status, 200);
    assert.ok((await res.text()).includes(linkHome), path);
  }
});
