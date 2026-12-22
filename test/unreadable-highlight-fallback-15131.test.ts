/**
 * Regressão #15131 — destaque com página não lida (403) chegava ao writer e
 * ao gate só com título e resumo.
 *
 * Caso real (edição 261209): o D3 (tecnoblog, único destaque de impacto
 * negativo) passou no verify do Stage 1 pelo fallback de navegador e levou
 * 403 no download da Etapa 2. Um item de pool do mesmo domínio também deu 403.
 * Os runners_up não eram negativos.
 *
 * Esperado: o D3 sai, entra o próximo candidato legível e NEGATIVO de outro
 * domínio, os dois approved mudam juntos, o log fica para o gate 4, e o item
 * enviado pelo editor nunca é descartado.
 */
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkUnreadableHighlightFallback,
  planUnreadableHighlightFallback,
  unreadDownloadReason,
  UNREADABLE_HIGHLIGHTS_LOG,
  type PrimarySourceStatus,
} from "../scripts/lib/diaria/unreadable-highlight-fallback.ts";
import { replaceUnreadableHighlights } from "../scripts/replace-unreadable-highlights.ts";
import type { ExtraSourceEntry } from "../scripts/lib/fact-check-extra-sources.ts";

const D1 = "https://about.fb.com/news/2026/12/introducing-scam-alert-on-whatsapp";
const D2 = "https://blog.google/nano-banana-3/";
const D3 = "https://tecnoblog.net/noticias/profissionais-de-ti-estressados/";
const RU1 = "https://about.fb.com/news/2026/12/meet-muse";
const RU2 = "https://mittechreview.com.br/a-maquina-aprendeu-a-comprar/";
const SAME_HOST_NEG = "https://tecnoblog.net/noticias/outro-golpe-com-ia/";
const AP_NEG = "https://apnews.com/article/d5b36b40e9086d99e62387ff016e37dc";
const LONG = "Resumo longo o bastante para contar como fonte lida pelo Stage 1, com mais de sessenta caracteres.";

function art(url: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { url, title: `t${createHash("sha1").update(url).digest("hex")}`, summary: LONG, verify_verdict: "accessible", ...extra };
}
function hl(rank: number, url: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { rank, score: 90 - rank, bucket: "radar", url, article: art(url, extra) };
}

function edition261209(opts: { d3Extra?: Record<string, unknown> } = {}) {
  const highlights = [hl(1, D1), hl(2, D2), hl(3, D3, { negative_impact: true, ...opts.d3Extra })];
  const runners_up = [
    { score: 83, bucket: "lancamento", url: RU1, article: art(RU1) },
    { score: 83, bucket: "radar", url: RU2, article: art(RU2) },
  ];
  const approved = {
    highlights,
    runners_up,
    lancamento: [art(D1), art(RU1)],
    radar: [
      art(D3, { negative_impact: true, score: 81 }),
      art(SAME_HOST_NEG, { negative_impact: true, score: 78 }),
      art(AP_NEG, { negative_impact: true, score: 75 }),
      art("https://ex.com/neutro", { score: 99 }),
    ],
    use_melhor: [],
    video: [],
  };
  const capped = {
    highlights,
    runners_up,
    lancamento: [art(RU1)],
    radar: [art("https://ex.com/neutro", { score: 99 })],
    use_melhor: [],
    video: [],
  };
  return { approved, capped };
}

const MANIFEST_403: PrimarySourceStatus[] = [
  { destaque: 1, url: D1, status: "ok", words: 488 },
  { destaque: 2, url: D2, status: "ok", words: 1949 },
  { destaque: 3, url: D3, status: "blocked", erro: "HTTP 403: fonte bloqueada; tente equivalente" },
];

describe("planUnreadableHighlightFallback (#15131)", () => {
  it("cenário 261209: D3 negativo com 403 → próximo negativo legível de OUTRO domínio", () => {
    const { approved, capped } = edition261209();
    const plan = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras: [], sourcesDir: "/x" });
    assert.equal(plan.length, 1);
    const a = plan[0];
    assert.equal(a.action, "replaced");
    if (a.action !== "replaced") return;
    assert.equal(a.destaque, 3);
    assert.equal(a.replacement.url, AP_NEG, "pula os runners_up (não negativos) e o tecnoblog (mesmo domínio do 403)");
    assert.equal(a.replacement.bucket, "radar");
    assert.equal(a.replacement.negative_required, true);
  });

  it("destaque não negativo → o 1º runner-up legível entra", () => {
    const { approved, capped } = edition261209();
    const manifest: PrimarySourceStatus[] = [
      { destaque: 1, url: D1, status: "ok", words: 488 },
      { destaque: 2, url: D2, status: "error", erro: "HTTP 500" },
      { destaque: 3, url: D3, status: "ok", words: 900 },
    ];
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest, extras: [], sourcesDir: "/x" });
    assert.equal(a.action, "replaced");
    if (a.action === "replaced") {
      assert.equal(a.replacement.url, RU1, "o domínio que falhou é o do D2; RU1 (about.fb.com) segue elegível");
      assert.equal(a.replacement.bucket, "runners_up");
      assert.equal(a.replacement.negative_required, false);
    }
  });

  it("fonte equivalente da mesma história baixada → writer usa ela, destaque fica", () => {
    const { approved, capped } = edition261209();
    const extras: ExtraSourceEntry[] = [
      { destaque: 3, k: 1, url: "https://g1.globo.com/ti-estresse", origin: "cluster", primary_url: D3, status: "ok", erro: null, bytes: 9000, fetched_at: "", completeness: "full", words: 700 },
    ];
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras, sourcesDir: "/src" });
    assert.equal(a.action, "equivalent_source");
    if (a.action === "equivalent_source") assert.equal(a.equivalent_path, join("/src", "d3-extra-1.txt"));
  });

  it("equivalente só com prévia de paywall ou casca de JS não conta", () => {
    const { approved, capped } = edition261209();
    const base = { destaque: 3, origin: "cluster" as const, primary_url: D3, status: "ok" as const, erro: null, bytes: 1, fetched_at: "" };
    const extras: ExtraSourceEntry[] = [
      { ...base, k: 1, url: "https://a.com/x", completeness: "preview", words: 900 },
      { ...base, k: 2, url: "https://b.com/x", completeness: "full", words: 40 },
    ];
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras, sourcesDir: "/src" });
    assert.equal(a.action, "replaced");
  });

  it("link enviado pelo editor: avisa, nunca descarta", () => {
    for (const extra of [{ editor_submitted: true }, { flag: "editor_submitted" }]) {
      const { approved, capped } = edition261209({ d3Extra: extra });
      const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras: [], sourcesDir: "/x" });
      assert.equal(a.action, "editor_submitted_kept");
    }
  });

  it("sem candidato negativo legível → no_candidate com o motivo", () => {
    const { approved, capped } = edition261209();
    (approved.radar as Record<string, unknown>[]).splice(2, 1); // tira o AP
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras: [], sourcesDir: "/x" });
    assert.equal(a.action, "no_candidate");
    if (a.action === "no_candidate") assert.equal(a.negative_required, true);
  });

  it("candidato com fonte não lida no Stage 1 (403 no verify) é pulado", () => {
    const { approved, capped } = edition261209();
    (approved.radar as Record<string, unknown>[])[2] = art(AP_NEG, { negative_impact: true, score: 75, verify_verdict: "anti_bot" });
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras: [], sourcesDir: "/x" });
    assert.equal(a.action, "no_candidate");
  });

  it("candidato de domínio que já tem 2 URLs na edição é pulado (#5735)", () => {
    const { approved, capped } = edition261209();
    (capped.radar as unknown[]).push(art("https://apnews.com/a"), art("https://apnews.com/b"));
    const [a] = planUnreadableHighlightFallback({ capped, approved, manifest: MANIFEST_403, extras: [], sourcesDir: "/x" });
    assert.equal(a.action, "no_candidate");
  });

  it("tudo lido, ou só prévia de paywall → nada a fazer", () => {
    const { approved, capped } = edition261209();
    const ok: PrimarySourceStatus[] = MANIFEST_403.map((m) => ({ ...m, status: "ok", words: 500 }));
    assert.deepEqual(planUnreadableHighlightFallback({ capped, approved, manifest: ok, extras: [], sourcesDir: "/x" }), []);
    assert.equal(unreadDownloadReason({ destaque: 1, url: D1, status: "ok", completeness: "preview", words: 80 }), null);
    assert.match(unreadDownloadReason({ destaque: 1, url: D1, status: "ok", words: 30 }) ?? "", /30 palavras/);
  });
});

function longHtml(u: string): string {
  return `<html><body><article><p>${`Texto real da matéria ${u} com conteúdo suficiente. `.repeat(40)}</p></article></body></html>`;
}

function fakeFetch(blockedHosts: string[]): typeof fetch {
  return (async (input: string | URL) => {
    const u = String(input);
    if (blockedHosts.some((h) => u.includes(h))) return new Response("forbidden", { status: 403, headers: { "content-type": "text/html" } });
    return new Response(longHtml(u), { status: 200, headers: { "content-type": "text/html" } });
  }) as unknown as typeof fetch;
}

function setupDir(opts: { d3Extra?: Record<string, unknown> } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "unread-hl-15131-"));
  const ed = join(root, "261209");
  const internal = join(ed, "_internal");
  mkdirSync(join(internal, "fact-check-sources"), { recursive: true });
  const { approved, capped } = edition261209(opts);
  writeFileSync(join(internal, "01-approved.json"), JSON.stringify(approved), "utf8");
  writeFileSync(join(internal, "01-approved-capped.json"), JSON.stringify(capped), "utf8");
  writeFileSync(join(internal, "fact-check-sources", "manifest.json"), JSON.stringify(MANIFEST_403), "utf8");
  return ed;
}

const readJ = (p: string) => JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown[]>;
const urlOf = (h: unknown) => (h as { url?: string; article?: { url?: string } }).url ?? (h as { article: { url: string } }).article.url;

describe("replaceUnreadableHighlights — troca aplicada e re-download (#15131)", () => {
  it("D3 com 403 sai dos dois approved, AP entra na posição 3, log e aviso no gate 4", async () => {
    const ed = setupDir();
    const internal = join(ed, "_internal");
    try {
      const r = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net"]), now: () => new Date("2026-12-09T01:00:00Z") });
      assert.equal(r.changed, true);
      for (const f of ["01-approved.json", "01-approved-capped.json"]) {
        const j = readJ(join(internal, f));
        assert.deepEqual(j.highlights.map(urlOf), [D1, D2, AP_NEG], f);
        const pool = ["lancamento", "radar", "use_melhor", "video", "runners_up"].flatMap((b) => (j[b] ?? []).map(urlOf));
        assert.ok(!pool.includes(D3), `${f}: o destaque ilegível sai também do pool (senão bloqueia o gate, #13884)`);
      }
      const capped = readJ(join(internal, "01-approved-capped.json"));
      assert.ok(!(capped.radar ?? []).map(urlOf).includes(AP_NEG), "capped não repete o destaque no pool");
      const manifest = JSON.parse(readFileSync(join(internal, "fact-check-sources", "manifest.json"), "utf8")) as PrimarySourceStatus[];
      assert.equal(manifest.find((m) => m.destaque === 3)?.url, AP_NEG);
      assert.equal(manifest.find((m) => m.destaque === 3)?.status, "ok", "fonte do substituto re-baixada");
      assert.ok(r.sources?.some((s) => s.destaque === 3 && s.path && !s.error));
      assert.ok(existsSync(join(internal, UNREADABLE_HIGHLIGHTS_LOG)));
      const gate = checkUnreadableHighlightFallback(ed);
      assert.equal(gate.length, 1);
      assert.equal(gate[0].severity, "warning");
      assert.match(gate[0].message, /D3 trocado na Etapa 2/);
      assert.match(gate[0].message, /tecnoblog/);
      // Re-rodar a Etapa 2 não apaga o histórico nem troca de novo.
      const again = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net"]) });
      assert.equal(again.changed, false);
      assert.equal(checkUnreadableHighlightFallback(ed).length, 1);
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });

  it("enviado pelo editor: approved intacto, aviso no gate", async () => {
    const ed = setupDir({ d3Extra: { editor_submitted: true } });
    const internal = join(ed, "_internal");
    try {
      const before = readFileSync(join(internal, "01-approved.json"), "utf8");
      const r = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net"]) });
      assert.equal(r.changed, false);
      assert.equal(readFileSync(join(internal, "01-approved.json"), "utf8"), before);
      assert.match(checkUnreadableHighlightFallback(ed)[0]?.message ?? "", /enviado pelo editor mantido/);
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });

  it("re-download lança depois da troca → changed sem sources, com nota", async () => {
    const ed = setupDir();
    try {
      const r = await replaceUnreadableHighlights(ed, {
        refreshImpl: async () => {
          throw new Error("approved ilegível");
        },
      });
      assert.equal(r.changed, true);
      assert.equal(r.sources, undefined);
      assert.ok(r.notes.some((n) => /re-download das fontes falhou.*approved ilegível/.test(n)));
      assert.equal(checkUnreadableHighlightFallback(ed).length, 1);
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });

  it("troca que falha (substituto fora do 01-approved.json) não vira 'replaced' e o gate 4 avisa (#15208)", async () => {
    // D3 não negativo: o 1º runner-up (RU1, só no capped) é o escolhido, mas o
    // lookup roda contra o 01-approved.json, que não tem runners_up.
    const ed = setupDir({ d3Extra: { negative_impact: false } });
    const internal = join(ed, "_internal");
    const approved = readJ(join(internal, "01-approved.json"));
    delete (approved as Record<string, unknown>).runners_up;
    // Sem pool aproveitável: só os runners_up (que falham na troca) são candidatos.
    approved.lancamento = [art(D1)];
    approved.radar = [art(D3)];
    writeFileSync(join(internal, "01-approved.json"), JSON.stringify(approved), "utf8");
    const before = readFileSync(join(internal, "01-approved-capped.json"), "utf8");
    try {
      const r = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net"]) });
      assert.equal(r.changed, false, "nada foi trocado");
      assert.equal(readFileSync(join(internal, "01-approved-capped.json"), "utf8"), before);
      assert.equal(r.actions.filter((a) => a.action === "replaced").length, 0, "troca que falhou não entra como feita");
      const nc = r.actions.find((a) => a.action === "no_candidate");
      assert.ok(nc && nc.destaque === 3 && nc.url === D3, "o slot fica registrado como sem troca");
      assert.match(nc.reason, /troca por .*mittechreview.* falhou/);
      assert.ok(!r.notes.some((n) => /→/.test(n)), "a nota não descreve uma troca que não aconteceu");
      const log = JSON.parse(readFileSync(join(internal, UNREADABLE_HIGHLIGHTS_LOG), "utf8")) as { events: Array<{ action: string }> };
      assert.ok(!log.events.some((e) => e.action === "replaced"), "o log não grava 'replaced'");
      const gate = checkUnreadableHighlightFallback(ed);
      assert.equal(gate.length, 1, "o D3 com página não lida chega ao gate 4");
      assert.match(gate[0].message, /D3 sem a página lida/);
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });

  it("troca que falha não é escolhida de novo: o candidato seguinte entra (#15248)", async () => {
    const ed = setupDir({ d3Extra: { negative_impact: false } });
    const internal = join(ed, "_internal");
    const approved = readJ(join(internal, "01-approved.json"));
    delete (approved as Record<string, unknown>).runners_up;
    writeFileSync(join(internal, "01-approved.json"), JSON.stringify(approved), "utf8");
    try {
      // maxRounds 1: as duas trocas que falham (runners_up) não gastam o teto.
      const r = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net"]), maxRounds: 1 });
      assert.equal(r.changed, true);
      const urls = readJ(join(internal, "01-approved-capped.json")).highlights.map(urlOf);
      assert.equal(urls[2], "https://ex.com/neutro");
      assert.equal(r.actions.filter((a) => a.action === "replaced").length, 1);
      assert.equal(r.actions.filter((a) => a.action === "no_candidate").length, 0);
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });

  it("substituto também com 403 → tenta o seguinte na rodada 2", async () => {
    const ed = setupDir();
    const internal = join(ed, "_internal");
    // Um 2º negativo legível de outro domínio, abaixo do AP.
    const approved = readJ(join(internal, "01-approved.json"));
    (approved.radar as unknown[]).push(art("https://g1.globo.com/golpe-ia", { negative_impact: true, score: 70 }));
    writeFileSync(join(internal, "01-approved.json"), JSON.stringify(approved), "utf8");
    try {
      const r = await replaceUnreadableHighlights(ed, { fetchImpl: fakeFetch(["tecnoblog.net", "apnews.com"]) });
      assert.equal(r.actions.filter((a) => a.action === "replaced").length, 2, "D3 → AP (403) → g1");
      assert.deepEqual(readJ(join(internal, "01-approved-capped.json")).highlights.map(urlOf), [D1, D2, "https://g1.globo.com/golpe-ia"]);
      const msg = checkUnreadableHighlightFallback(ed)[0]?.message ?? "";
      assert.ok(msg.includes(D3), "o aviso cita o destaque original da cadeia");
      assert.ok(msg.includes(AP_NEG), "e o intermediário");
    } finally {
      rmSync(join(ed, ".."), { recursive: true, force: true });
    }
  });
});
