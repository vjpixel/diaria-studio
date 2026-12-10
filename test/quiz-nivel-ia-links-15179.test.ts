/**
 * test/quiz-nivel-ia-links-15179.test.ts (#15179)
 *
 * O quiz de nível (`diar.ia.br/quiz/nivel-ia`, #14820) só chegava ao leitor
 * por superfícies pontuais (box da edição, DM da NexTags). Esta issue fixa o
 * link em três lugares, e este teste trava cada um:
 *
 *  1. Home: bloco com o link do quiz e a UTM interna da home
 *     (`utm_source=diaria-site&utm_medium=home&utm_campaign=quiz-nivel-ia`),
 *     registrada em `UTM_EMITTERS` e presente no `index.html` commitado.
 *  2. YouTube e Linktree: superfícies externas com `utm_medium=bio`,
 *     `utm_campaign` próprio e URL montada sobre a página do quiz.
 *  3. As superfícies novas não viram drift `sem_conversao` quando aplicadas:
 *     o quiz não leva ao cadastro da diária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  EXTERNAL_SURFACE_MEDIUM,
  EXTERNAL_UTM_SURFACES,
  HOME_QUIZ_UTM,
  NEXTAGS_KEYWORD_LINKS,
  QUIZ_NIVEL_IA_PATH,
  QUIZ_NIVEL_IA_URL,
  UTM_EMITTERS,
  buildExternalSurfaceUrl,
  findExternalUtmSurface,
  findUtmEmitter,
} from "../scripts/lib/shared/utm-registry.ts";
import { buildIndexHtml, homeQuizUrl, renderHomeQuizSection } from "../scripts/lib/site-home-page.ts";
import { computeDrift } from "../scripts/studio-ui/studio-utms.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const YOUTUBE_QUIZ_URL =
  "https://diar.ia.br/quiz/nivel-ia?utm_source=youtube&utm_medium=bio&utm_campaign=perfil-youtube-quiz";
const LINKTREE_QUIZ_URL =
  "https://diar.ia.br/quiz/nivel-ia?utm_source=linktree&utm_medium=bio&utm_campaign=perfil-linktree-pixel-quiz";
const HOME_QUIZ_HREF = "/quiz/nivel-ia?utm_source=diaria-site&utm_medium=home&utm_campaign=quiz-nivel-ia";

describe("#15179 — bloco do quiz na home", () => {
  it("homeQuizUrl leva ao quiz com a UTM interna da home", () => {
    assert.equal(homeQuizUrl(), HOME_QUIZ_HREF);
    assert.deepEqual({ ...HOME_QUIZ_UTM }, {
      source: "diaria-site",
      medium: "home",
      campaign: "quiz-nivel-ia",
    });
  });

  it("buildIndexHtml renderiza o bloco com o link escapado", () => {
    const html = buildIndexHtml({ feature: null, archive: [] });
    assert.match(html, /<section class="quiz" id="quiz">/);
    assert.ok(
      html.includes(`href="${HOME_QUIZ_HREF.replace(/&/g, "&amp;")}"`),
      "link do quiz ausente ou sem a UTM da home",
    );
    assert.match(html, /Qual seu nível no uso de chatbots de IA\?/);
  });

  it("o bloco vem antes dos cadernos especiais", () => {
    const html = buildIndexHtml({ feature: null, archive: [] });
    const quiz = html.indexOf('<section class="quiz"');
    const specials = html.indexOf('<section class="specials"');
    assert.ok(quiz > 0 && specials > quiz, "bloco do quiz fora da posição esperada");
  });

  it("copy sem seta e com a marca em minúscula", () => {
    const section = renderHomeQuizSection();
    assert.doesNotMatch(section, /[→←]/);
    assert.doesNotMatch(section, /Diar\.ia|Diária/);
  });

  it("o index.html commitado já traz o bloco (home regenerada)", () => {
    const committed = readFileSync(resolve(ROOT, "workers/site/public/index.html"), "utf8");
    assert.ok(
      committed.includes(`href="${HOME_QUIZ_HREF.replace(/&/g, "&amp;")}"`),
      "workers/site/public/index.html sem o bloco do quiz: rodar `npx tsx scripts/gen-home-page.ts`",
    );
  });

  it("o emissor da home está no inventário, sem conversão esperada", () => {
    const e = findUtmEmitter("home-quiz-nivel-ia-15179");
    assert.ok(e, "home-quiz-nivel-ia-15179 ausente de UTM_EMITTERS");
    assert.equal(e.source, HOME_QUIZ_UTM.source);
    assert.equal(e.medium, HOME_QUIZ_UTM.medium);
    assert.equal(e.campaignPattern, HOME_QUIZ_UTM.campaign);
    assert.equal(e.originFile, "scripts/lib/site-home-page.ts");
    assert.equal(e.noSignupExpected, true);
    // Mesmo campaign da DM da NexTags; o source separa os dois.
    assert.equal(HOME_QUIZ_UTM.campaign, NEXTAGS_KEYWORD_LINKS.quiz.campaign);
    const sameCampaign = UTM_EMITTERS.filter((x) => x.campaignPattern === HOME_QUIZ_UTM.campaign);
    assert.equal(new Set(sameCampaign.map((x) => x.source)).size, sameCampaign.length);
  });

  it("o path do quiz tem fonte única", () => {
    assert.equal(QUIZ_NIVEL_IA_PATH, "/quiz/nivel-ia");
    assert.equal(NEXTAGS_KEYWORD_LINKS.quiz.path, QUIZ_NIVEL_IA_PATH);
    assert.equal(QUIZ_NIVEL_IA_URL, "https://diar.ia.br/quiz/nivel-ia");
  });
});

describe("#15179 — superfícies externas do quiz (YouTube e Linktree)", () => {
  const youtube = findExternalUtmSurface("perfil-youtube-quiz");
  const linktree = findExternalUtmSurface("perfil-linktree-pixel-quiz");

  it("estão registradas com medium bio e campaign próprio", () => {
    assert.ok(youtube, "perfil-youtube-quiz ausente");
    assert.ok(linktree, "perfil-linktree-pixel-quiz ausente");
    assert.equal(youtube.source, "youtube");
    assert.equal(linktree.source, "linktree");
    for (const s of [youtube, linktree]) {
      assert.equal(s.medium, EXTERNAL_SURFACE_MEDIUM);
      assert.equal(s.status, "ativo");
      assert.equal(s.appliedAt, undefined, "ainda não aplicada no painel");
      assert.equal(s.noSignupExpected, true);
      assert.equal(s.baseUrl, QUIZ_NIVEL_IA_URL);
    }
    assert.equal(youtube.campaign, "perfil-youtube-quiz");
    assert.equal(linktree.campaign, "perfil-linktree-pixel-quiz");
  });

  it("buildExternalSurfaceUrl gera exatamente as URLs a colar nos painéis", () => {
    assert.ok(youtube && linktree);
    assert.equal(buildExternalSurfaceUrl(youtube), YOUTUBE_QUIZ_URL);
    assert.equal(buildExternalSurfaceUrl(linktree), LINKTREE_QUIZ_URL);
  });

  it("base explícita continua vencendo a da superfície", () => {
    assert.ok(youtube);
    assert.equal(
      buildExternalSurfaceUrl(youtube, "https://diar.ia.br/"),
      "https://diar.ia.br/?utm_source=youtube&utm_medium=bio&utm_campaign=perfil-youtube-quiz",
    );
  });

  it("o campaign do quiz não colide com os botões de cadastro do mesmo Linktree", () => {
    const linktrees = EXTERNAL_UTM_SURFACES.filter((s) => s.source === "linktree");
    assert.equal(new Set(linktrees.map((s) => s.campaign)).size, linktrees.length);
  });

  it("aplicada e sem cadastro não vira drift: o quiz não converte por definição", () => {
    assert.ok(youtube && linktree);
    const applied = [youtube, linktree].map((s) => ({ ...s, appliedAt: "2026-12-10" }));
    const findings = computeDrift([], {}, { externals: applied, campaignCounts: {} });
    assert.deepEqual(findings.filter((f) => f.kind === "sem_conversao"), []);
  });

  it("superfície de cadastro aplicada e sem conversão continua virando drift", () => {
    const base = findExternalUtmSurface("perfil-linktree-pixel");
    assert.ok(base);
    const findings = computeDrift([], {}, { externals: [base], campaignCounts: {} });
    assert.ok(findings.some((f) => f.key === "perfil-linktree-pixel" && f.kind === "sem_conversao"));
  });

  it("documentado na tabela de docs/utm-superficies-externas.md", () => {
    const doc = readFileSync(resolve(ROOT, "docs/utm-superficies-externas.md"), "utf8");
    assert.ok(doc.includes("`perfil-youtube-quiz`"));
    assert.ok(doc.includes("`perfil-linktree-pixel-quiz`"));
  });
});
