/**
 * #15178: destaque da aula /evento/delegueclaude na home de cursos.diar.ia.br,
 * com validade embutida — o Worker tira o bloco do ar em 17/12/2026 às 18h BRT
 * (21:00Z) sem depender de um segundo deploy.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import worker, { applyEventHighlightExpiry, type Env } from "../workers/cursos/src/index.ts";
import { CURSOS_FULL_HTML } from "../workers/cursos/src/courses-full.generated.ts";
import {
  CURSOS_EVENT_HIGHLIGHT,
  EVENT_HIGHLIGHT_END,
  EVENT_HIGHLIGHT_START_PREFIX,
  hasEventHighlight,
  renderEventHighlight,
  stripExpiredEventHighlights,
  type CursosEventHighlight,
} from "../scripts/lib/shared/cursos-event-highlight.ts";
import { makeTrackedKvNamespace } from "./_helpers/make-tracked-kv.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEASER_FILE = readFileSync(resolve(ROOT, "workers/cursos/public/index.html"), "utf8");

const ATE = "2026-12-17T21:00:00Z";
const ANTES = Date.parse("2026-12-17T20:59:59Z");
const DEPOIS = Date.parse(ATE);

const SAMPLE: CursosEventHighlight = {
  eyebrow: "Aula gratuita",
  title: "Título <teste>",
  description: "Descrição",
  cta: "Quero participar",
  url: "https://diar.ia.br/evento/x?a=1&b=2",
  ate: ATE,
};

describe("#15178 — destaque configurado", () => {
  it("aponta pra /evento/delegueclaude com UTM, sai às 18h BRT de 17/12 e o CTA não tem seta (#9721)", () => {
    assert.ok(CURSOS_EVENT_HIGHLIGHT, "destaque configurado");
    const h = CURSOS_EVENT_HIGHLIGHT!;
    assert.ok(h.url.startsWith("https://diar.ia.br/evento/delegueclaude?"), h.url);
    assert.match(h.url, /utm_source=cursos/);
    assert.equal(h.ate, "2026-12-17T21:00:00Z");
    for (const text of [h.cta, h.title, h.eyebrow, h.description]) {
      assert.ok(!/[→←]/.test(text), `seta em: ${text}`);
    }
  });

  it("o teaser commitado e o HTML completo trazem o bloco com o link do evento", () => {
    for (const [nome, html] of [
      ["teaser", TEASER_FILE],
      ["full", CURSOS_FULL_HTML],
    ] as const) {
      assert.ok(html.includes(`${EVENT_HIGHLIGHT_START_PREFIX}${ATE} -->`), `${nome}: marcador de abertura`);
      assert.ok(html.includes(EVENT_HIGHLIGHT_END), `${nome}: marcador de fim`);
      assert.ok(html.includes('href="https://diar.ia.br/evento/delegueclaude?'), `${nome}: link do evento`);
    }
  });
});

describe("#15178 — renderEventHighlight", () => {
  it("escapa o texto e embute a validade no marcador e no script inline", () => {
    const out = renderEventHighlight(SAMPLE);
    assert.ok(out.includes("Título &lt;teste&gt;"));
    assert.ok(out.includes("a=1&amp;b=2"));
    assert.ok(out.includes(`${EVENT_HIGHLIGHT_START_PREFIX}${ATE} -->`));
    assert.ok(out.includes(`Date.now()>=${Date.parse(ATE)}`));
  });

  it("null não renderiza nada", () => {
    assert.equal(renderEventHighlight(null), "");
  });

  it("ate fora do formato ISO UTC é recusado no build", () => {
    assert.throws(() => renderEventHighlight({ ...SAMPLE, ate: "2026-12-17 18:00" }), /ate inválido/);
  });
});

describe("#15178 — stripExpiredEventHighlights", () => {
  const page = `<header>x</header>\n${renderEventHighlight(SAMPLE)}  <div class="filters">y</div>`;

  it("antes da validade mantém o bloco", () => {
    const r = stripExpiredEventHighlights(page, ANTES);
    assert.equal(r.changed, false);
    assert.equal(r.html, page);
  });

  it("a partir da validade remove o bloco inteiro, sem sobrar marcador", () => {
    const r = stripExpiredEventHighlights(page, DEPOIS);
    assert.equal(r.changed, true);
    assert.equal(r.html, `<header>x</header>\n  <div class="filters">y</div>`);
    assert.equal(hasEventHighlight(r.html), false);
  });

  it("validade ilegível no marcador remove o bloco (fail-closed)", () => {
    const broken = page.replace(`ate=${ATE}`, "ate=amanha");
    assert.equal(hasEventHighlight(stripExpiredEventHighlights(broken, ANTES).html), false);
  });

  it("marcador sem fim fica intocado", () => {
    const semFim = page.replace(EVENT_HIGHLIGHT_END, "");
    assert.equal(stripExpiredEventHighlights(semFim, DEPOIS).html, semFim);
  });

  it("o HTML real commitado perde o bloco depois da data e mantém o resto", () => {
    const r = stripExpiredEventHighlights(TEASER_FILE, DEPOIS);
    assert.equal(r.changed, true);
    assert.ok(!r.html.includes("evento/delegueclaude"));
    assert.ok(r.html.includes('<div class="filters">'));
    assert.ok(r.html.includes("</header>"));
  });
});

describe("#15178 — Worker cursos", () => {
  function envWithTeaser(html: string): Env {
    return {
      ASSETS: {
        fetch: async () =>
          new Response(html, { headers: { "Content-Type": "text/html", ETag: '"abc"', "Last-Modified": "x" } }),
      } as unknown as Fetcher,
      CURSOS_SUBSCRIBERS: makeTrackedKvNamespace(),
      COOKIE_HMAC_SECRET: "cookie-secret",
    };
  }

  it("applyEventHighlightExpiry remove o bloco vencido e o ETag (sem ETag, nada de 304 com a cópia antiga)", async () => {
    const res = new Response(TEASER_FILE, { headers: { "Content-Type": "text/html", ETag: '"abc"' } });
    const out = await applyEventHighlightExpiry(res, DEPOIS);
    const body = await out.text();
    assert.equal(hasEventHighlight(body), false);
    assert.equal(out.headers.get("ETag"), null);
  });

  it("antes da data o bloco segue, mas sem ETag/Last-Modified", async () => {
    const res = new Response(TEASER_FILE, { headers: { "Content-Type": "text/html", ETag: '"abc"', "Last-Modified": "x" } });
    const out = await applyEventHighlightExpiry(res, ANTES);
    assert.equal(hasEventHighlight(await out.text()), true);
    assert.equal(out.headers.get("ETag"), null);
    assert.equal(out.headers.get("Last-Modified"), null);
  });

  it("HTML sem marcador e resposta não-HTML passam intactos", async () => {
    const semBloco = new Response("<html>ok</html>", { headers: { "Content-Type": "text/html", ETag: '"z"' } });
    const a = await applyEventHighlightExpiry(semBloco, DEPOIS);
    assert.equal(a, semBloco);
    const naoHtml = new Response(TEASER_FILE, { headers: { "Content-Type": "text/plain" } });
    assert.equal(await applyEventHighlightExpiry(naoHtml, DEPOIS), naoHtml);
  });

  it("GET / passa a resposta da home pelo filtro (teaser hoje, com o bloco enquanto vale)", async () => {
    const res = await worker.fetch(new Request("https://cursos.diar.ia.br/"), envWithTeaser(TEASER_FILE));
    const body = await res.text();
    // O relógio real decide: antes de 17/12 21:00Z o bloco aparece, depois some.
    assert.equal(hasEventHighlight(body), Date.now() < DEPOIS);
    assert.equal(res.headers.get("ETag"), null);
  });
});
