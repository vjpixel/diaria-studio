/**
 * Regressão #16253 — o substituto de um destaque ilegível repetia o assunto de
 * outro destaque.
 *
 * Caso real (edição 261223): o D1 (tecnoblog, HTTP 403) foi trocado pelo
 * runner-up do The Decoder, sobre venda de acesso antecipado a modelos. O D3
 * já era "Introducing OpenAI Voyager". Título e resumo do substituto não citam
 * Voyager; só o corpo da página.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkUnreadableHighlightFallback,
  planUnreadableHighlightFallback,
  sameStorySignal,
  type PrimarySourceStatus,
} from "../scripts/lib/diaria/unreadable-highlight-fallback.ts";
import { MAX_CANDIDATE_FETCHES, replaceUnreadableHighlights } from "../scripts/replace-unreadable-highlights.ts";
import { POOL_SOURCES_DIR, POOL_SOURCES_MANIFEST } from "../scripts/lib/diaria/pool-sources.ts";
import { urlKey } from "../scripts/lib/fact-check-extra-sources.ts";

const D1 = "https://tecnoblog.net/noticias/pto-com-a-openai-assinantes-se-revoltam-com-chatgpt-apos-mudanca/";
const D2 = "https://www.startse.com/artigos/com-o-gpt-63-astra-a-privacidade-ficou-mais-exposta-1/";
const D3 = "https://openai.com/index/voyager";
const DECODER = "https://the-decoder.com/openai-and-anthropic-reportedly-float-nine-figure-deals-for-exclusive-access-to-unreleased-ai-models";
const CANALTECH = "https://canaltech.com.br/inteligencia-artificial/google-lanca-app-de-rival-do-claude-code-para-celulares/";

/** Trechos do texto baixado em 261223 (`fact-check-sources/d3.txt`). */
const DECODER_TEXT = [
  "OpenAI and Anthropic reportedly float nine-figure deals for exclusive access to unreleased AI models",
  "OpenAI and Anthropic are reportedly offering select partners the chance to pay for access to their most advanced unreleased AI models.",
  "Some of those conversations covered nine-figure contracts, according to sources involved in the talks who spoke to Axios. OpenAI is launching an invitation-only program called Voyager . Vetted corporate and research partners get access to GPT-Ada as well as early models previously reserved for internal use.",
  "OpenAI told Axios its commitment to broadly accessible AI hasn't changed and that Voyager simply opens up models early that otherwise would have stayed in-house.",
].join("\n");

function art(url: string, title: string, summary: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { url, title, summary, verify_verdict: "accessible", ...extra };
}

const h1 = art(D1, "ChatGPT causa revolta entre usuários após mudança", "Até então, o ChatGPT tinha duas abas: Chat, para as conversas, e Work, para tarefas longas que a inteligência artificial executa em etapas.");
const h2 = art(D2, "Com o GPT-6.3 Astra, a privacidade ficou mais exposta", "Em teste de uma startup, o novo modelo da OpenAI deduziu quatro de cinco PINs só pelo gesto da mão.", { negative_impact: true });
const h3 = art(D3, "Introducing OpenAI Voyager", "OpenAI Voyager is a new program giving companies and researchers access to the next major leaps in AI capabilities.");
const decoder = art(DECODER, "OpenAI and Anthropic reportedly float nine-figure deals for exclusive access to unreleased AI models", "OpenAI and Anthropic are reportedly in talks with select partners about exclusive access to unreleased frontier AI models, with some potential deals worth nine figures, according to Axios.");
const canaltech = art(CANALTECH, "Google lança app de rival do Claude Code para celulares", "O Google lançou um aplicativo móvel nativo do Google Antigravity para Android e iOS.");

const highlights = [h1, h2, h3].map((a, i) => ({ rank: i + 1, url: a.url, article: a }));
const wrap = (a: Record<string, unknown>) => ({ url: a.url, article: a });
const edition = (runnersUp: Record<string, unknown>[]) => ({
  highlights,
  runners_up: runnersUp.map(wrap),
  lancamento: [],
  radar: [],
  use_melhor: [],
  video: [],
});
const MANIFEST: PrimarySourceStatus[] = [
  { destaque: 1, url: D1, status: "blocked", erro: "HTTP 403: fonte bloqueada; tente equivalente" },
  { destaque: 2, url: D2, status: "ok", words: 1589 },
  { destaque: 3, url: D3, status: "ok", words: 600 },
];
const texts = new Map([[urlKey(DECODER), DECODER_TEXT]]);
const plan = (runnersUp: Record<string, unknown>[], candidateTexts?: Map<string, string>) =>
  planUnreadableHighlightFallback({
    capped: edition(runnersUp),
    approved: edition(runnersUp),
    manifest: MANIFEST,
    extras: [],
    sourcesDir: "/x",
    candidateTexts,
  });

describe("sameStorySignal (#16253)", () => {
  it("só o corpo cita o assunto: sem o texto não casa, com o texto casa", () => {
    assert.equal(sameStorySignal(wrap(h3), wrap(decoder)), null);
    assert.equal(sameStorySignal(wrap(h3), wrap(decoder), DECODER_TEXT), "texto cita: Voyager");
  });

  it("uma citação só, ou palavra também usada em minúscula, não conta", () => {
    assert.equal(sameStorySignal(wrap(h3), wrap(decoder), "Leia também: Introducing Voyager"), null);
    assert.equal(sameStorySignal(wrap(h3), wrap(decoder), "Voyager, Voyager and the voyager probe"), null);
  });

  it("empresas diferentes não casam só pelo nome no texto", () => {
    assert.equal(sameStorySignal(wrap(h3), wrap(canaltech), "A Voyager. Outra vez a Voyager."), null);
  });
});

describe("planUnreadableHighlightFallback — mesmo assunto (#16253)", () => {
  it("261223: o substituto sobre o Voyager é preterido pelo próximo legível", () => {
    const [a] = plan([decoder, canaltech], texts);
    assert.equal(a.action, "replaced");
    if (a.action !== "replaced") return;
    assert.equal(a.replacement.url, CANALTECH);
    assert.equal(a.same_story, undefined);
  });

  it("sem alternativa: entra, com o par anotado", () => {
    const [a] = plan([decoder], texts);
    assert.equal(a.action, "replaced");
    if (a.action !== "replaced") return;
    assert.equal(a.replacement.url, DECODER);
    assert.deepEqual(a.same_story, { destaque: 3, url: D3, title: "Introducing OpenAI Voyager", signal: "texto cita: Voyager" });
  });
});

describe("replaceUnreadableHighlights — lê o texto do candidato (#16253)", () => {
  async function run(runnersUp: Record<string, unknown>[], check: (dir: string, r: Awaited<ReturnType<typeof replaceUnreadableHighlights>>) => void) {
    const dir = mkdtempSync(join(tmpdir(), "same-story-16253-"));
    try {
      const sources = join(dir, "_internal", "fact-check-sources");
      mkdirSync(sources, { recursive: true });
      for (const f of ["01-approved.json", "01-approved-capped.json"]) {
        writeFileSync(join(dir, "_internal", f), JSON.stringify(edition(runnersUp)));
      }
      writeFileSync(join(sources, "manifest.json"), JSON.stringify(MANIFEST));
      const fetchImpl = (async (input: string | URL | Request) => {
        const body = urlKey(String(input)) === urlKey(DECODER) ? DECODER_TEXT : "Texto de outra notícia sem relação.";
        return new Response(`<html><body><article><p>${body}</p></article></body></html>`, { headers: { "content-type": "text/html" } });
      }) as typeof fetch;
      const r = await replaceUnreadableHighlights(dir, {
        fetchImpl,
        // O re-download real reescreveria o manifest; aqui o substituto fica legível.
        refreshImpl: (async () => {
          const approved = JSON.parse(readFileSync(join(dir, "_internal", "01-approved-capped.json"), "utf8"));
          const manifest = approved.highlights.map((h: { url: string }, i: number) => ({ destaque: i + 1, url: h.url, status: "ok", words: 900 }));
          writeFileSync(join(sources, "manifest.json"), JSON.stringify(manifest));
          return { stale_before: true, refetched: true, failed: [], sources: [] };
        }) as never,
      });
      check(dir, r);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("baixa o candidato, pretere o que repete o D3", async () => {
    await run([decoder, canaltech], (dir, r) => {
      const approved = JSON.parse(readFileSync(join(dir, "_internal", "01-approved.json"), "utf8"));
      assert.equal(approved.highlights[0].url, CANALTECH);
      assert.ok(!r.notes.some((n) => n.includes("mesmo assunto")));
    });
  });

  it("sem alternativa, o gate 4 mostra o par; o aviso some se o D3 for trocado", async () => {
    await run([decoder], (dir, r) => {
      assert.ok(r.notes.some((n) => n.includes("D1 e D3") && n.includes("Voyager")), r.notes.join("\n"));
      const [v] = checkUnreadableHighlightFallback(dir);
      assert.match(v.message, /D1 e D3 \("Introducing OpenAI Voyager"\) tratam do mesmo assunto/);
      const path = join(dir, "_internal", "01-approved.json");
      const approved = JSON.parse(readFileSync(path, "utf8"));
      approved.highlights[2] = wrap(canaltech);
      writeFileSync(path, JSON.stringify(approved));
      assert.doesNotMatch(checkUnreadableHighlightFallback(dir)[0].message, /mesmo assunto/);
    });
  });
});

describe("planUnreadableHighlightFallback — dois destaques ilegíveis (#16253)", () => {
  it("o que ainda vai sair não compara; o substituto já escolhido compara", () => {
    const repeat = art("https://example.com/ai-labs-early-access", decoder.title as string, decoder.summary as string);
    // D1 (tecnoblog) e D2 (Voyager) ilegíveis.
    const slots = [h1, h3, h2].map((a, i) => ({ rank: i + 1, url: a.url, article: a }));
    const data = { ...edition([decoder, repeat, canaltech]), highlights: slots };
    assert.ok(sameStorySignal(wrap(decoder), wrap(repeat)), "premissa: o 2º candidato repete o 1º");
    const actions = planUnreadableHighlightFallback({
      capped: data,
      approved: data,
      manifest: [
        { destaque: 1, url: D1, status: "blocked", erro: "HTTP 403" },
        { destaque: 2, url: D3, status: "blocked", erro: "HTTP 403" },
        { destaque: 3, url: D2, status: "ok", words: 900 },
      ],
      extras: [],
      sourcesDir: "/x",
      candidateTexts: texts,
    });
    assert.deepEqual(
      actions.map((a) => (a.action === "replaced" ? [a.replacement.url, a.same_story] : a.action)),
      [[DECODER, undefined], [CANALTECH, undefined]],
    );
  });
});

describe("replaceUnreadableHighlights — teto de downloads (#16253)", () => {
  it("acima do teto, anota que o candidato foi comparado sem o texto, uma vez por URL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "same-story-cap-16253-"));
    try {
      const internal = join(dir, "_internal");
      const sources = join(internal, "fact-check-sources");
      const pool = join(internal, POOL_SOURCES_DIR);
      mkdirSync(sources, { recursive: true });
      mkdirSync(pool, { recursive: true });
      // Repetem o D3 pelo texto: o D1 passa por um a um até o teto.
      const repeats = Array.from({ length: MAX_CANDIDATE_FETCHES }, (_, i) =>
        art(`https://site${i}.example.com/openai-deals-${i}`, decoder.title as string, decoder.summary as string),
      );
      // Acima do teto. Quando o D1 o escolhe, o D2 (só aceita negativo) troca de
      // `first` para `second`, cujo texto faz o planner rodar outra vez.
      const overCap = art("https://over.example.net/antigravity-mobile", canaltech.title as string, canaltech.summary as string);
      const first = art("https://first.example.org/antigravity-app", canaltech.title as string, canaltech.summary as string, { negative_impact: true });
      const second = art("https://second.example.org/chip-fab-fire", "Incêndio para fábrica de chips em Taiwan", "A produção de semicondutores foi suspensa por uma semana depois do fogo na unidade.", { negative_impact: true });
      const manifestPool = [first, second].map((c, i) => {
        writeFileSync(join(pool, `p${i}.txt`), "Outra notícia sem relação.");
        return { url: c.url, status: "ok", file: `p${i}.txt` };
      });
      writeFileSync(join(pool, POOL_SOURCES_MANIFEST), JSON.stringify(manifestPool));
      const data = edition([...repeats, overCap, first, second]);
      for (const f of ["01-approved.json", "01-approved-capped.json"]) writeFileSync(join(internal, f), JSON.stringify(data));
      writeFileSync(join(sources, "manifest.json"), JSON.stringify([MANIFEST[0], { ...MANIFEST[1], status: "blocked" }, MANIFEST[2]]));
      const fetchImpl = (async () =>
        new Response(`<html><body><article><p>${DECODER_TEXT}</p></article></body></html>`, { headers: { "content-type": "text/html" } })) as typeof fetch;
      const r = await replaceUnreadableHighlights(dir, { fetchImpl, dryRun: true });
      const notes = r.notes.filter((n) => n.startsWith("candidato comparado sem o texto"));
      assert.equal(notes.length, 1, r.notes.join("\n"));
      assert.ok(notes[0].endsWith(overCap.url as string), notes[0]);
      assert.deepEqual(
        r.actions.map((x) => x.action === "replaced" && x.replacement.url),
        [overCap.url, second.url],
        "premissa: houve replanejamento depois do teto",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
