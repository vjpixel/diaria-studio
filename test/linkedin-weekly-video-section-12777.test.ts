/**
 * test/linkedin-weekly-video-section-12777.test.ts (#12777)
 *
 * Newsletter semanal do LinkedIn: o principal vídeo da semana (#13023) ganha seção
 * própria, desde o #13818 o 1º item do artigo (antes da manchete 1) com o título
 * do vídeo no cabeçalho (até ali "Vídeo da semana", depois da manchete que ele
 * comentava), com o
 * link no TEXTO (o LinkedIn não linka imagem) e sem `<img>` no HTML colado. A
 * linha única antes do fecho (#12081) saiu. A CLI copia a imagem sem overlay
 * da edição do vídeo para o editor subir à mão. A auditoria pós-paste desconta
 * o auto-link do LinkedIn sobre "diar.ia.br" em texto puro (a frase da seção
 * tinha uma menção até o #13045; hoje ela vem do corpo de manchete).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  renderLinkedinWeeklyHtml,
  LINKEDIN_WEEKLY_VIDEO_LEAD,
  LINKEDIN_WEEKLY_VIDEO_LINK_TEXT,
  LINKEDIN_WEEKLY_VIDEO_TAIL,
  type WeeklyLinkedinRenderInput,
} from "../scripts/lib/weekly-linkedin-render.ts";
import {
  auditLinkedinPaste,
  countUnlinkedWordmarkMentions,
  extractAnchorsFromHtml,
  isExpectedWordmarkAutoLink,
  stripHtmlToText,
} from "../scripts/lib/linkedin-paste-audit.ts";
import { main, VIDEO_IMAGE_FILENAME } from "../scripts/render-linkedin-weekly.ts";

const VIDEO_URL = "https://youtu.be/bbbbbbbbbbb";

function input(extra: Partial<WeeklyLinkedinRenderInput> = {}): WeeklyLinkedinRenderInput {
  return {
    cycle: "26w45",
    headlines: [
      { title: "Golpe da selfie", body: "Corpo 1.", why: "Porque 1.", editionDate: "261103" },
      { title: "Google paga para sair", body: "Corpo 2.", why: "Porque 2.", editionDate: "261104" },
      { title: "Multa no STF", body: "Corpo 3.", why: "Porque 3.", editionDate: "261105" },
    ],
    weeklyEditions: [
      { editionDate: "261103", url: "https://diar.ia.br/p/a", destaques: ["Golpe da selfie", "Outro A"] },
      { editionDate: "261104", url: "https://diar.ia.br/p/b", destaques: ["Google paga para sair", "Outro B"] },
      { editionDate: "261105", url: "https://diar.ia.br/p/c", destaques: ["Multa no STF", "Outro C"] },
    ],
    opening: "Desde o ano passado, escrevo a diar.ia.br, newsletter de IA.",
    closing: "Fecho.",
    ...extra,
  };
}

// #13818: o cabeçalho da seção é o título do vídeo ("T" nestes fixtures).
const SECTION_H2 = "<h2>T</h2>";

describe("#12777/#13818 — seção do vídeo da semana no render", () => {
  it("#13818: 1º item, antes da manchete 1 e depois do CTA da abertura, com o link no texto e sem <img>", () => {
    const { html, warnings } = renderLinkedinWeeklyHtml(input({ video: { title: "T", url: VIDEO_URL, editionDate: "261103" } }));
    const sec = html.indexOf(SECTION_H2);
    assert.ok(sec > html.indexOf("Assinar a edição diária grátis"), "depois do CTA da abertura");
    assert.ok(sec < html.indexOf("<h2>Golpe da selfie</h2>"), "antes da manchete 1");
    const after = html.slice(sec).split("\n");
    assert.equal(
      after[1],
      `<p>${LINKEDIN_WEEKLY_VIDEO_LEAD}<a href="${VIDEO_URL}?utm_source=linkedin&amp;utm_medium=newsletter&amp;utm_campaign=ln-26w45&amp;utm_content=video">${LINKEDIN_WEEKLY_VIDEO_LINK_TEXT}</a>${LINKEDIN_WEEKLY_VIDEO_TAIL}</p>`,
    );
    assert.equal(after[2], "<hr/>");
    assert.ok(!/<img/i.test(html), "sem <img> no HTML colado");
    assert.ok(!html.includes("Clique"), "sem convite a clicar na imagem");
    assert.equal(html.split(SECTION_H2).length - 1, 1, "uma seção só");
    assert.deepEqual(warnings, []);
  });

  it("regressão #12081: a linha antiga antes do fecho saiu", () => {
    const { html } = renderLinkedinWeeklyHtml(input({ video: { title: "Título do vídeo", url: VIDEO_URL, editionDate: "261103" } }));
    assert.ok(!html.includes("Vídeo mais assistido da semana no canal da diar.ia.br:"));
    assert.ok(!/<a [^>]*>Título do vídeo<\/a>/.test(html), "título do vídeo não aparece como âncora");
    const fecho = html.indexOf("<p>Fecho.</p>");
    assert.ok(html.lastIndexOf("utm_content=video") < fecho);
  });

  it("#13818: cabeçalho é o título do vídeo (escapado, espaços colapsados), não 'Vídeo da semana'", () => {
    const { html } = renderLinkedinWeeklyHtml(
      input({ video: { title: "  Gemini 4   Hydrogen <beta> ", url: VIDEO_URL, editionDate: "261103" } }),
    );
    assert.ok(html.includes("<h2>Gemini 4 Hydrogen &lt;beta&gt;</h2>"), html);
    assert.ok(!html.includes("<h2>Vídeo da semana</h2>"), "cabeçalho fixo antigo saiu");
  });

  it("#13818: frase fixa sem 'o destaque acima' (o vídeo vem antes das manchetes)", () => {
    const { html } = renderLinkedinWeeklyHtml(input({ video: { title: "T", url: VIDEO_URL, editionDate: "261103" } }));
    assert.equal(LINKEDIN_WEEKLY_VIDEO_LEAD, "Eu comento esta notícia no ");
    assert.ok(!stripHtmlToText(html).includes("destaque acima"));
    assert.ok(stripHtmlToText(html).includes("Eu comento esta notícia no YouTube."));
  });

  it("#13818: a posição não depende de qual manchete o vídeo comenta (manchete 3 ou nenhuma), sem warning", () => {
    for (const editionDate of ["261105", "261106", undefined]) {
      const { html, warnings } = renderLinkedinWeeklyHtml(
        input({
          useMelhor: { title: "Use", url: "https://ex.com/u", description: "Desc.", editorComment: "x" },
          video: { title: "T", url: VIDEO_URL, editionDate },
        }),
      );
      const sec = html.indexOf(SECTION_H2);
      assert.ok(sec >= 0 && sec < html.indexOf("<h2>Golpe da selfie</h2>"), `antes da manchete 1 (edição ${editionDate})`);
      assert.ok(sec < html.indexOf("<h3>🛠️ Use melhor</h3>"));
      assert.deepEqual(warnings, [], `sem o warning de posição antigo (edição ${editionDate})`);
    }
  });

  it("título do vídeo terminando em domínio nu: warning (auto-linkagem do LinkedIn)", () => {
    const { warnings } = renderLinkedinWeeklyHtml(input({ video: { title: "Comento a diar.ia.br", url: VIDEO_URL } }));
    assert.ok(warnings.some((w) => w.includes("domínio nu")), warnings.join("\n"));
  });

  it("sem vídeo (ou campo vazio), sem seção", () => {
    assert.ok(!renderLinkedinWeeklyHtml(input()).html.includes(SECTION_H2));
    assert.ok(!renderLinkedinWeeklyHtml(input({ video: null })).html.includes(SECTION_H2));
    assert.ok(!renderLinkedinWeeklyHtml(input({ video: { title: " ", url: VIDEO_URL } })).html.includes("utm_content=video"));
  });

  it("sem manchetes: seção logo depois da abertura", () => {
    const { html } = renderLinkedinWeeklyHtml(input({ headlines: [], video: { title: "T", url: VIDEO_URL, editionDate: "261103" } }));
    assert.ok(html.indexOf(SECTION_H2) > html.indexOf("Assinar a edição diária grátis"));
    assert.ok(html.indexOf(SECTION_H2) < html.indexOf("<p>Fecho.</p>"));
  });
});

describe("#12777 — auditoria pós-paste com menção da marca em texto puro", () => {
  // Desde o #13045 a seção do vídeo não tem mais menção em texto puro (o
  // wordmark fica dentro do link "YouTube da diar.ia.br"); a menção solta
  // agora vem do corpo de uma manchete.
  const base = input();
  const sourceHtml = renderLinkedinWeeklyHtml(
    input({
      headlines: [{ ...base.headlines[0], body: "A diar.ia.br mostrou o golpe." }, ...base.headlines.slice(1)],
      video: { title: "T", url: VIDEO_URL, editionDate: "261103" },
    }),
  ).html;
  const sourceAnchors = extractAnchorsFromHtml(sourceHtml);
  const textLen = stripHtmlToText(sourceHtml).length;

  it("conta só a menção em texto puro (a da abertura é texto puro desde o #15085; a do vídeo não existe)", () => {
    assert.equal(countUnlinkedWordmarkMentions(sourceHtml), 2, "abertura (#15085) + corpo da manchete");
    assert.equal(
      countUnlinkedWordmarkMentions(renderLinkedinWeeklyHtml(input({ video: { title: "T", url: VIDEO_URL, editionDate: "261103" } })).html),
      1,
      "#13045: a seção do vídeo não deixa menção solta; sobra só a da abertura (#15085)",
    );
    assert.equal(countUnlinkedWordmarkMentions("<p>sem marca</p>"), 0);
    assert.equal(countUnlinkedWordmarkMentions("<p>veja https://diar.ia.br/p/x</p>"), 0, "URL colada não é menção");
  });

  it("auto-link do LinkedIn sobre a menção não reprova a contagem", () => {
    const pasted = [...sourceAnchors.map((a) => ({ href: a.href, text: a.text })), { href: "http://diar.ia.br/", text: "diar.ia.br" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.deepEqual(r.issues, []);
    assert.ok(r.ok);
  });

  it("âncora a mais que NÃO é o auto-link do wordmark continua reprovando", () => {
    const pasted = [...sourceAnchors.map((a) => ({ href: a.href, text: a.text })), { href: "https://ex.com/", text: "outra" }];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.ok(r.issues.some((i) => /Contagem de âncoras diverge/.test(i)));
  });

  it("mais auto-links que menções em texto puro: o excedente reprova", () => {
    const extra = { href: "http://diar.ia.br/", text: "diar.ia.br" };
    // 2 menções em texto puro na fonte (abertura, #15085, + manchete): o 3º auto-link sobra.
    const pasted = [...sourceAnchors.map((a) => ({ href: a.href, text: a.text })), extra, extra, extra];
    const r = auditLinkedinPaste({ sourceHtml, pastedAnchors: pasted, pastedTextLength: textLen });
    assert.ok(r.issues.some((i) => /Contagem de âncoras diverge/.test(i)));
  });

  it("isExpectedWordmarkAutoLink: só texto = wordmark e href na home sem UTM", () => {
    assert.ok(isExpectedWordmarkAutoLink({ href: "http://diar.ia.br/", text: "diar.ia.br" }));
    assert.ok(isExpectedWordmarkAutoLink({ href: "https://www.diar.ia.br", text: " diar.ia.br " }));
    assert.ok(!isExpectedWordmarkAutoLink({ href: "https://diar.ia.br/?utm_content=cta-fim", text: "diar.ia.br" }));
    assert.ok(!isExpectedWordmarkAutoLink({ href: "https://diar.ia.br/p/x", text: "diar.ia.br" }));
    assert.ok(!isExpectedWordmarkAutoLink({ href: "https://diar.ia.br/", text: "Assine" }));
    assert.ok(!isExpectedWordmarkAutoLink({ href: "nao-e-url", text: "diar.ia.br" }));
  });
});

describe("#12777 — CLI copia a imagem do vídeo (fail-soft)", () => {
  let root = "";
  const originalArgv = process.argv;
  afterEach(() => {
    process.argv = originalArgv;
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  function setup(video: unknown, withImageFor: string[]): string {
    root = mkdtempSync(join(tmpdir(), "ln-video-12777-"));
    const sel = join(root, "data", "weekly", "26w45", "_internal");
    mkdirSync(sel, { recursive: true });
    const base = input();
    writeFileSync(
      join(sel, "ln-selection.json"),
      JSON.stringify({ cycle: "26w45", headlines: base.headlines, useMelhor: null, weeklyEditions: base.weeklyEditions, video }),
    );
    for (const d of withImageFor) {
      const dir = join(root, "data", "editions", d.slice(0, 4), d);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "04-d1-2x1.jpg"), `img-${d}`);
      writeFileSync(join(dir, "04-d1-2x1-play.jpg"), `play-${d}`);
    }
    process.argv = ["node", "render-linkedin-weekly.ts", "--cycle", "26w45"];
    return root;
  }

  it("copia a 04-d1-2x1.jpg (sem play) da edição do vídeo e grava videoImagePath", () => {
    const r = setup({ title: "T", url: VIDEO_URL, editionDate: "261105" }, ["261103", "261105"]);
    main(r);
    const out = join(r, "data", "weekly", "26w45");
    assert.equal(readFileSync(join(out, VIDEO_IMAGE_FILENAME), "utf8"), "img-261105", "sem o overlay de play");
    assert.equal(readFileSync(join(out, "04-d1-2x1.jpg"), "utf8"), "img-261103", "capa segue da manchete 1");
    const meta = JSON.parse(readFileSync(join(out, "ln-26w45.json"), "utf8"));
    assert.equal(meta.videoImagePath, join(out, VIDEO_IMAGE_FILENAME));
    assert.ok(readFileSync(join(out, "ln-26w45.html"), "utf8").includes(SECTION_H2));
  });

  it("imagem ausente na edição do vídeo: warning, sem abortar", () => {
    const r = setup({ title: "T", url: VIDEO_URL, editionDate: "261105" }, ["261103"]);
    main(r);
    const out = join(r, "data", "weekly", "26w45");
    assert.ok(!existsSync(join(out, VIDEO_IMAGE_FILENAME)));
    const meta = JSON.parse(readFileSync(join(out, "ln-26w45.json"), "utf8"));
    assert.equal(meta.videoImagePath, null);
    assert.ok(meta.warnings.some((w: string) => w.includes("#12777")));
  });

  it("sem vídeo: videoImagePath null, sem warning de imagem do vídeo", () => {
    const r = setup(null, ["261103"]);
    main(r);
    const meta = JSON.parse(readFileSync(join(r, "data", "weekly", "26w45", "ln-26w45.json"), "utf8"));
    assert.equal(meta.videoImagePath, null);
    assert.ok(!meta.warnings.some((w: string) => w.includes("#12777")));
  });
});
