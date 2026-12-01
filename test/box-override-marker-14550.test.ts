/**
 * test/box-override-marker-14550.test.ts (#14550)
 *
 * Achado na 261201: o editor pediu categoria "Apoio"/"Campeões" e título em
 * serifa para boxes escritos direto no `02-reviewed.md`. O rótulo só vinha do
 * `categoria:` do snippet ligado ao slot em `platform.config.json`, e o título
 * serifado só saía em box com botão CTA (`forceCtaPill`). Agora
 * `<!-- categoria: X -->` e `<!-- titulo: Y -->` dentro do bloco do box
 * sobrescrevem os dois, sem snippet e sem mexer na config compartilhada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractContent,
  extractBoxDivulgacao1,
  extractBoxOverrides,
  isBoxDivulgacao1Bold,
  splitBoxOverrides,
  BOX0_SENTINEL,
} from "../scripts/lib/newsletter-parse.ts";
import {
  renderBoxDivulgacao,
  renderHTML,
} from "../scripts/lib/newsletter-render-html.ts";

const EIA = `**É IA?**

Foto teste. [Autor](https://example.com/a) / CC.

Resultado da última edição: 40% das pessoas acertaram.
`;

function d(n: number): string {
  return `**DESTAQUE ${n} | 🚀 LANÇAMENTO**

**[Título D${n}](https://example.com/d${n})**

Corpo do destaque ${n}.

Por que isso importa:

Why do D${n}.
`;
}

function buildReviewed(opts: { box0?: string; box1?: string; box3?: string }): string {
  const intro = opts.box0
    ? `Para esta edição, selecionamos 12 itens.\n\n---\n\n${BOX0_SENTINEL}\n${opts.box0}\n\n---\n\n`
    : `Para esta edição, selecionamos 12 itens.\n\n---\n\n`;
  const gap1 = opts.box1 ? `---\n\n${opts.box1}\n\n` : "";
  const after = opts.box3 ? `---\n\n${opts.box3}\n\n` : "";
  return `${intro}${d(1)}\n${gap1}---\n\n${d(2)}\n---\n\n${d(3)}\n${after}---\n\n${EIA}\n---\n\n**📡 RADAR**\n\n**[Item de radar](https://example.com/r1)**\nResumo do item.\n`;
}

function withEdition<T>(reviewed: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "ed-14550-"));
  try {
    writeFileSync(join(dir, "02-reviewed.md"), reviewed, "utf8");
    writeFileSync(join(dir, "01-eia.md"), EIA, "utf8");
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const count = (s: string, sub: string) => s.split(sub).length - 1;
const SERIF_TITLE_RE = (title: string) =>
  new RegExp(`font-size:26px;line-height:1\\.2;[^"]*">${title}</p>`);

// Caso da 261201: box de prosa sem botão CTA (sem `forceCtaPill`), que antes
// não tinha como sair com título serifado nem com rótulo próprio.
const BOX_CAMPEOES = `<!-- categoria: Campeões -->
<!-- titulo: Campeões de novembro -->

Parabéns a quem acertou mais no É IA? em novembro.

Os prêmios seguem por e-mail nos próximos dias.`;

describe("#14550 splitBoxOverrides", () => {
  it("extrai categoria e título e remove os marcadores do texto", () => {
    const { text, overrides } = splitBoxOverrides(BOX_CAMPEOES);
    assert.deepEqual(overrides, { categoria: "Campeões", titulo: "Campeões de novembro" });
    assert.ok(!text.includes("<!--"), "marcador nunca fica no conteúdo do box");
    assert.ok(text.startsWith("Parabéns"), "sem parágrafo vazio no topo");
  });

  it("sem marcador: texto intacto, overrides nulos", () => {
    const { text, overrides } = splitBoxOverrides("Texto do box.\n\nOutro parágrafo.");
    assert.equal(text, "Texto do box.\n\nOutro parágrafo.");
    assert.deepEqual(overrides, { categoria: null, titulo: null });
  });

  it("aceita 'título' com acento, valor vazio é ignorado e o 1º repetido vence", () => {
    const { overrides } = splitBoxOverrides(
      "<!-- título: Primeiro -->\n<!-- titulo: Segundo -->\n<!-- categoria:   -->\n\nCorpo.",
    );
    assert.deepEqual(overrides, { categoria: null, titulo: "Primeiro" });
  });

  it("saneia markdown do valor (mesmo tratamento do categoria: do snippet)", () => {
    const { overrides } = splitBoxOverrides("<!-- categoria: **Apoio** -->\n\nCorpo.");
    assert.equal(overrides.categoria, "Apoio");
  });

  it("marcador no meio do box não deixa linha em branco dupla", () => {
    const { text } = splitBoxOverrides("Primeiro.\n\n<!-- categoria: Apoio -->\n\nSegundo.");
    assert.equal(text, "Primeiro.\n\nSegundo.");
  });

  it("não confunde com outros comentários (<!-- callout -->, <!-- box0 -->)", () => {
    const { text, overrides } = splitBoxOverrides("<!-- callout -->\nCorpo.");
    assert.equal(text, "<!-- callout -->\nCorpo.");
    assert.deepEqual(overrides, { categoria: null, titulo: null });
  });
});

describe("#14550 parse: marcadores no bloco do box", () => {
  it("slot 1: conteúdo sem marcadores e overrides expostos", () => {
    const md = buildReviewed({ box1: BOX_CAMPEOES });
    const box = extractBoxDivulgacao1(md);
    assert.ok(box && !box.includes("<!--"));
    assert.deepEqual(extractBoxOverrides(md, 1), { categoria: "Campeões", titulo: "Campeões de novembro" });
  });

  it("bold-wrap continua detectado com marcador na 1ª linha", () => {
    const md = buildReviewed({ box1: "<!-- categoria: Apoio -->\n**Apoie a diar.ia.br: [saiba mais](https://apoia.se/diaria)**" });
    assert.equal(isBoxDivulgacao1Bold(md), true);
    assert.ok(!extractBoxDivulgacao1(md)!.startsWith("**"), "o ** estrutural sai como antes");
  });

  it("bloco só com marcadores não vira box vazio", () => {
    const md = buildReviewed({ box1: "<!-- categoria: Apoio -->" });
    assert.equal(extractBoxDivulgacao1(md), null);
  });

  it("extractContent: override vence o snippet e alimenta o título", () => {
    withEdition(buildReviewed({ box1: BOX_CAMPEOES }), (dir) => {
      const c = extractContent(dir);
      assert.equal(c.boxDivulgacao1Categoria, "Campeões");
      assert.equal(c.boxDivulgacaoTituloTexto?.[1], "Campeões de novembro");
    });
  });
});

describe("#14550 render", () => {
  it("pipeline completo slot 1: kicker com a categoria, título serif e nenhum marcador no HTML", () => {
    const html = withEdition(buildReviewed({ box1: BOX_CAMPEOES }), (dir) => renderHTML(extractContent(dir)));
    assert.ok(!html.includes("<!-- categoria"), "marcador não vaza pro HTML");
    assert.ok(!html.includes("<!-- titulo"), "marcador não vaza pro HTML");
    assert.match(html, /&nbsp;Campeões<\/td>/, "kicker usa a categoria do marcador");
    assert.doesNotMatch(html, /&nbsp;Divulgação<\/td>/, "rótulo default não aparece");
    assert.match(html, SERIF_TITLE_RE("Campeões de novembro"), "título serif 26px sem botão CTA");
    const titleIdx = html.indexOf("Campeões de novembro");
    const bodyIdx = html.indexOf("Parabéns a quem acertou");
    assert.ok(titleIdx !== -1 && bodyIdx > titleIdx, "título vem antes do corpo");
  });

  it("pipeline completo slot 0 e slot 3", () => {
    const html = withEdition(
      buildReviewed({
        box0: "<!-- categoria: Apoio -->\n<!-- titulo: Obrigado -->\n\nTexto do apoio no topo.",
        box3: "<!-- categoria: Aviso -->\n\nTexto depois do último destaque.",
      }),
      (dir) => renderHTML(extractContent(dir)),
    );
    assert.match(html, /&nbsp;Apoio<\/td>/);
    assert.match(html, SERIF_TITLE_RE("Obrigado"));
    assert.match(html, /&nbsp;Aviso<\/td>/);
    assert.equal(count(html, "<!-- titulo"), 0);
    assert.equal(count(html, "<!-- categoria"), 0);
  });

  it("box com botão CTA: título do marcador vence o 1º parágrafo, que volta a ser corpo", () => {
    const box = "Apoie a newsletter\n\nSeu apoio mantém a newsletter gratuita.\n\n[Quero apoiar](https://apoia.se/diaria)";
    const html = renderBoxDivulgacao(box, null, false, false, false, null, false, false, "Apoio mensal");
    assert.match(html, SERIF_TITLE_RE("Apoio mensal"));
    assert.doesNotMatch(html, SERIF_TITLE_RE("Apoie a newsletter"), "1º parágrafo não vira 2º título");
    assert.match(html, /Apoie a newsletter/, "1º parágrafo continua no box, como corpo");
    assert.match(html, /Quero apoiar<\/a>/, "botão CTA preservado");
  });

  it("box com imagem explícita: título antes do corpo, sem promover o 1º parágrafo", () => {
    const box = "Primeiro parágrafo.\n\nSegundo parágrafo. [Ler](https://example.com/x)";
    const html = renderBoxDivulgacao(box, "https://example.com/img.jpg", false, true, false, null, false, true, "Título do box");
    assert.match(html, SERIF_TITLE_RE("Título do box"));
    assert.doesNotMatch(html, SERIF_TITLE_RE("Primeiro parágrafo\\."));
  });

  it("sem marcador: render idêntico ao de antes (parâmetro novo default null)", () => {
    const box = "Apoie a newsletter\n\nSeu apoio mantém a newsletter gratuita.\n\n[Quero apoiar](https://apoia.se/diaria)";
    assert.equal(
      renderBoxDivulgacao(box, null, false, false, false, null, false, false, null),
      renderBoxDivulgacao(box, null, false),
    );
    assert.match(renderBoxDivulgacao(box, null, false), SERIF_TITLE_RE("Apoie a newsletter"));
  });
});
