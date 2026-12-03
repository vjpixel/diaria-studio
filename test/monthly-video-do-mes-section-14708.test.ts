/**
 * test/monthly-video-do-mes-section-14708.test.ts (#14708)
 *
 * O vídeo do mês sai do PARA ENCERRAR (linha solta, #12081) e vira o 1º
 * conteúdo da mensal, em seção própria `**VÍDEO DO MÊS**` entre o resumo e o
 * D1, no modelo da Stack. Cobre a inserção (com migração da linha legada), a
 * descrição tirada do D1, os dois renders, o lint e o guard do injetor da
 * Clarice News contra o vídeo duplicado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  d1FirstParagraph,
  insertVideoDoMesSection,
  VIDEO_DO_MES_DESCRIPTION_MAX_CHARS,
  VIDEO_DO_MES_LEAD,
  NO_D1_REASON,
  VIDEO_DO_MES_SECTION_LABEL,
  videoDoMesDescriptionFromParagraph,
} from "../scripts/lib/mensal/monthly-video-do-mes.ts";
import { videoDoMesRecord } from "../scripts/monthly-video-do-mes.ts";
import { draftToEmail, htmlHasKicker, renderKicker, splitByLabels } from "../scripts/lib/mensal/monthly-render.ts";
import { draftToWebArticle } from "../scripts/lib/mensal/monthly-web-render.ts";
import { APOIADORES_KIT_UTM_PROFILE } from "../scripts/lib/mensal/monthly-apoiadores-kit-render.ts";
import { checkOptionalSectionIntegrity } from "../scripts/lint-monthly-draft.ts";
import {
  buildVideoDoMesHtml,
  injectVideoDoMes,
  VIDEO_DO_MES_END,
  VIDEO_DO_MES_START,
} from "../scripts/lib/mensal/clarice-video-do-mes.ts";

const URL_A = "https://youtu.be/aaaaaaaaaaa";
const URL_B = "https://youtu.be/bbbbbbbbbbb";

const DRAFT = [
  "**INTRO**",
  "",
  "Um mês de agentes.",
  "",
  "---",
  "",
  "**DESTAQUE 1 | MERCADO**",
  "",
  "Título do D1",
  "",
  "Corpo do D1.",
  "",
  "**PARA ENCERRAR**",
  "",
  `${VIDEO_DO_MES_LEAD} [Vídeo velho](${URL_A}).`,
  "",
  "Quer sugerir um tema? Responda.",
  "",
].join("\n");

describe("#14708 — inserção da seção VÍDEO DO MÊS", () => {
  it("entra entre o INTRO e o DESTAQUE 1, com descrição, e tira a linha legada do PARA ENCERRAR", () => {
    const r = insertVideoDoMesSection(DRAFT, { title: "Vídeo [novo]", url: URL_B, description: "Duas frases. Sobre o D1." });
    assert.ok(r.changed);
    assert.equal(r.changed && r.action, "inserted");
    const d = r.draft;
    assert.ok(d.includes(`**VÍDEO DO MÊS**\n\n[Vídeo novo](${URL_B})\n\nDuas frases. Sobre o D1.\n\n---\n\n**DESTAQUE 1`), d);
    assert.ok(d.indexOf("**INTRO**") < d.indexOf(VIDEO_DO_MES_SECTION_LABEL));
    assert.ok(!d.includes(VIDEO_DO_MES_LEAD), "linha legada removida: o vídeo não aparece duas vezes");
    assert.ok(d.includes("**PARA ENCERRAR**\n\nQuer sugerir"), "PARA ENCERRAR sem buraco");
  });

  it("re-rodar com o mesmo vídeo preserva a descrição que o editor reescreveu", () => {
    const first = insertVideoDoMesSection(DRAFT, { title: "V", url: URL_B, description: "Original." });
    assert.ok(first.changed);
    const edited = first.draft.replace("Original.", "Texto do editor.");
    const again = insertVideoDoMesSection(edited, { title: "V", url: URL_B, description: "Original." });
    assert.equal(again.changed, false);
    assert.ok(again.draft.includes("Texto do editor."));
  });

  it("vídeo diferente troca a seção inteira, sem engolir o D1", () => {
    const first = insertVideoDoMesSection(DRAFT, { title: "V1", url: URL_A, description: "Desc 1." });
    assert.ok(first.changed);
    const swapped = insertVideoDoMesSection(first.draft, { title: "V2", url: URL_B });
    assert.ok(swapped.changed);
    assert.ok(!swapped.draft.includes("Desc 1."));
    assert.ok(swapped.draft.includes(`[V2](${URL_B})`));
    assert.equal(swapped.draft.split(VIDEO_DO_MES_SECTION_LABEL).length - 1, 1);
    assert.ok(swapped.draft.includes("**DESTAQUE 1 | MERCADO**\n\nTítulo do D1"));
  });

  it("preserva CRLF do draft", () => {
    const r = insertVideoDoMesSection(DRAFT.replace(/\n/g, "\r\n"), { title: "V", url: URL_B });
    assert.ok(r.changed);
    assert.ok(!/[^\r]\n/.test(r.draft), "nenhum LF solto");
  });
});

describe("#14708 — descrição tirada do D1", () => {
  const REVIEWED = [
    "**DESTAQUE 1 | 🚀 LANÇAMENTO**",
    "",
    "**[Seu artifact vira app](https://claude.com/x)**  ",
    "",
    "A Anthropic passou a deixar que um [artifact](https://claude.com/a) vire programa. O recurso está em beta.",
    "",
    "Segundo parágrafo.",
    "",
    "Por que isso importa:",
    "Algo.",
  ].join("\n");

  it("d1FirstParagraph pega o 1º parágrafo depois do título linkado", () => {
    assert.equal(
      d1FirstParagraph(REVIEWED),
      "A Anthropic passou a deixar que um [artifact](https://claude.com/a) vire programa. O recurso está em beta.",
    );
    assert.equal(d1FirstParagraph("sem destaque"), null);
  });

  it("tira links, cabe no teto e corta em frase inteira (no máximo 3)", () => {
    assert.equal(
      videoDoMesDescriptionFromParagraph("Um [link](https://x.y) aqui. Dois. Três. Quatro."),
      "Um link aqui. Dois. Três.",
    );
    const long = `${"a".repeat(200)}. ${"b".repeat(100)}.`;
    assert.equal(videoDoMesDescriptionFromParagraph(long), `${"a".repeat(200)}.`);
    const huge = `${"c".repeat(VIDEO_DO_MES_DESCRIPTION_MAX_CHARS + 20)}. Outra.`;
    assert.equal(videoDoMesDescriptionFromParagraph(huge), `${"c".repeat(VIDEO_DO_MES_DESCRIPTION_MAX_CHARS + 20)}.`, "1ª frase nunca é cortada");
    assert.equal(videoDoMesDescriptionFromParagraph(""), "");
  });

  it("videoDoMesRecord grava a descrição do D1 da edição do vídeo", () => {
    const rec = videoDoMesRecord(
      { aammdd: "261127", videoId: "x", videoUrl: URL_A, title: "Vídeo", views: 10 },
      () => null,
      new Date("2026-12-01T00:00:00Z"),
      (d) => (d === "261127" ? d1FirstParagraph(REVIEWED) : null),
    );
    assert.equal(rec?.description, "A Anthropic passou a deixar que um artifact vire programa. O recurso está em beta.");
  });
});

describe("#14708 — renders e lint reconhecem a seção", () => {
  const withSection = (() => {
    const r = insertVideoDoMesSection(DRAFT, { title: "Vídeo X", url: URL_B, description: "Descrição curta." });
    assert.ok(r.changed);
    return r.draft;
  })();

  it("splitByLabels faz da seção um bloco próprio", () => {
    const labels = splitByLabels(withSection).map((s) => s.split("\n")[0]);
    assert.deepEqual(labels.slice(0, 3), ["**INTRO**", "**VÍDEO DO MÊS**", "**DESTAQUE 1 | MERCADO**"]);
  });

  it("e-mail: kicker 'Vídeo do mês' com o link, entre o resumo e o D1", () => {
    const { html } = draftToEmail(withSection, null, "2611");
    const resumo = html.indexOf("Resumo do mês");
    const video = html.indexOf("&nbsp;Vídeo do mês</td>");
    const d1 = html.indexOf("Título do D1");
    assert.ok(resumo >= 0 && video > resumo && d1 > video, `ordem: resumo ${resumo}, vídeo ${video}, D1 ${d1}`);
    assert.ok(html.includes("youtu.be/bbbbbbbbbbb"));
    assert.ok(html.includes("Descrição curta."));
  });

  it("página web: mesma seção, mesma posição", () => {
    const { bodyHtml } = draftToWebArticle({ draft: withSection, yymm: "2611", utmProfile: APOIADORES_KIT_UTM_PROFILE, leaderboardBrand: "clarice" });
    const video = bodyHtml.indexOf("Vídeo do mês");
    assert.ok(video >= 0);
    assert.ok(video < bodyHtml.indexOf("Título do D1"));
    assert.ok(bodyHtml.includes("youtu.be/bbbbbbbbbbb"));
  });

  it("lint: rótulo presente é reconhecido como seção", () => {
    assert.deepEqual(checkOptionalSectionIntegrity(withSection).missing, []);
  });

  it("injetor da Clarice News não injeta em HTML que já traz a seção do render (sai ok, sem erro)", () => {
    const { html } = draftToEmail(withSection, null, "2611");
    const block = buildVideoDoMesHtml({ cycle: "2611-12", videoId: "bbbbbbbbbbb", title: "Vídeo X", frase: "Frase." });
    const r = injectVideoDoMes(html, block);
    assert.equal(r.fromRender, true);
    assert.equal(r.replaced, false);
    assert.equal(r.html, html, "nada injetado");
  });

  it("injetor da Clarice News tira o bloco injetado antes quando o render já traz a seção", () => {
    const { html } = draftToEmail(withSection, null, "2611");
    const block = buildVideoDoMesHtml({ cycle: "2611-12", videoId: "bbbbbbbbbbb", title: "Vídeo X", frase: "Frase." });
    assert.ok(block.startsWith(VIDEO_DO_MES_START) && block.trimEnd().endsWith(VIDEO_DO_MES_END), "o bloco já traz os marcadores");
    const withOld = html.replace("<body", `${block}\n<body`);
    assert.notEqual(withOld, html);
    const r = injectVideoDoMes(withOld, block);
    assert.equal(r.fromRender, true);
    assert.equal(r.replaced, true);
    assert.equal(r.html, html, "só a seção do render fica");
  });

  it("htmlHasKicker usa o mesmo trecho que o renderKicker gera", () => {
    assert.ok(htmlHasKicker(renderKicker("Vídeo do mês"), "Vídeo do mês"));
    assert.ok(!htmlHasKicker(renderKicker("Resumo do mês"), "Vídeo do mês"));
  });

  it("guard de exaustividade: os renders não lançam com o draft completo", () => {
    assert.doesNotThrow(() => draftToEmail(withSection, null, "2611"));
    assert.doesNotThrow(() => draftToWebArticle({ draft: withSection, yymm: "2611", utmProfile: APOIADORES_KIT_UTM_PROFILE, leaderboardBrand: "clarice" }));
  });
});

describe("#14716 — review: descrição não perde o começo em ponto sem espaço", () => {
  const cases: Array<[string, string]> = [
    ["A OpenAI lançou o GPT-5.5 com contexto maior. Segunda frase.", "A OpenAI lançou o GPT-5.5 com contexto maior. Segunda frase."],
    ["O Claude 4.5 chegou ao Brasil. Custa menos.", "O Claude 4.5 chegou ao Brasil. Custa menos."],
    ["Foram 12.000 inscritos em uma semana. Recorde.", "Foram 12.000 inscritos em uma semana. Recorde."],
    ["O plano custa R$ 1.200 por ano. Há desconto.", "O plano custa R$ 1.200 por ano. Há desconto."],
    ["A diar.ia.br cobriu o caso. Veja o vídeo.", "A diar.ia.br cobriu o caso. Veja o vídeo."],
    ["O exército dos U.S. Army comprou modelos. Outra.", "O exército dos U.S. Army comprou modelos. Outra."],
    ["O Sr. Altman falou ao Congresso. Dois. Três. Quatro.", "O Sr. Altman falou ao Congresso. Dois. Três."],
  ];
  for (const [input, expected] of cases) {
    it(JSON.stringify(input.slice(0, 30)), () => {
      const out = videoDoMesDescriptionFromParagraph(input, () => assert.fail("não devia avisar"));
      assert.equal(out, expected);
      assert.ok(input.startsWith(out), "sempre prefixo do texto");
    });
  }

  it("frase com aspas de fecho termina na aspa", () => {
    assert.equal(
      videoDoMesDescriptionFromParagraph("Ele disse “basta.” Depois saiu. Fim. Extra."),
      "Ele disse “basta.” Depois saiu. Fim.",
    );
  });
});

describe("#14716 — review: d1FirstParagraph não atravessa para o D2", () => {
  it("D1 sem título linkado não pega o parágrafo do D2", () => {
    const md = [
      "**DESTAQUE 1 | MERCADO**",
      "",
      "Título sem link",
      "",
      "**DESTAQUE 2 | BRASIL**",
      "",
      "**[Título do D2](https://x.y)**",
      "",
      "Parágrafo do D2.",
    ].join("\n");
    assert.equal(d1FirstParagraph(md), null);
  });

  it("D1 com título mas sem parágrafo antes do D2 dá null", () => {
    const md = ["**DESTAQUE 1 | MERCADO**", "", "**[Título](https://x.y)**", "", "**DESTAQUE 2 | BRASIL**", "", "Parágrafo do D2."].join("\n");
    assert.equal(d1FirstParagraph(md), null);
  });

  it("parágrafo que começa com negrito é corpo, não fim", () => {
    const md = [
      "**DESTAQUE 1 | MERCADO**",
      "",
      "**[Título](https://x.y)**",
      "",
      "**OpenAI** lançou um modelo novo. Ele é rápido.",
      "",
      "**Por que isso importa:**",
    ].join("\n");
    assert.equal(d1FirstParagraph(md), "**OpenAI** lançou um modelo novo. Ele é rápido.");
  });
});

describe("#14716 — review: P3 da inserção", () => {
  it("seção já com o vídeo + linha legada: action legacy-dropped", () => {
    const first = insertVideoDoMesSection(DRAFT, { title: "V", url: URL_B });
    assert.ok(first.changed);
    const legacy = first.draft.replace("Quer sugerir um tema?", `${VIDEO_DO_MES_LEAD} [V](${URL_B}).\n\nQuer sugerir um tema?`);
    const r = insertVideoDoMesSection(legacy, { title: "V", url: URL_B });
    assert.ok(r.changed);
    assert.equal(r.changed && r.action, "legacy-dropped");
    assert.ok(!r.draft.includes(VIDEO_DO_MES_LEAD));
  });

  it("draft sem DESTAQUE 1 devolve NO_D1_REASON (a CLI loga aviso)", () => {
    const r = insertVideoDoMesSection("**INTRO**\n\nTexto.\n", { title: "V", url: URL_B });
    assert.equal(r.changed, false);
    assert.equal(!r.changed && r.reason, NO_D1_REASON);
  });
});
