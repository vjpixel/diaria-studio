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
 *  4. Bios das redes (decisões do editor de 10/12): nas que aceitam vários
 *     links (Instagram, Threads, Facebook) o quiz é link ADICIONAL e
 *     permanente; nas de campo único (X, TikTok, LinkedIn, Apoia.se) o link
 *     principal troca para o quiz até 17/12/2026. As superfícies permanentes
 *     de assinatura continuam no inventário, intactas.
 *  5. `validUntil` é lido: passado o dia, `computeDrift` acusa `vencida`.
 *  6. O `/utms` mostra a URL que vai no painel (Apoia.se: só `utm_source`).
 *  7. Link "Aula Delegue ao Claude" do YouTube com UTM, até 17/12.
 *  8. #15201: em 21/12 as trocas temporárias foram revertidas; as entradas
 *     viram `aposentado` (não somem, para os cliques antigos) e os links
 *     adicionais seguem ativos.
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
  QUIZ_BIO_SWAP_UNTIL,
  QUIZ_NIVEL_IA_PATH,
  QUIZ_NIVEL_IA_URL,
  DELEGUECLAUDE_AULA_URL,
  UTM_EMITTERS,
  buildExternalSurfaceLiveUrl,
  buildExternalSurfaceUrl,
  findExternalUtmSurface,
  findUtmEmitter,
} from "../scripts/lib/shared/utm-registry.ts";
import { buildIndexHtml, homeQuizUrl, renderHomeQuizSection } from "../scripts/lib/site-home-page.ts";
import { computeDrift } from "../scripts/studio-ui/studio-utms.ts";
import type { ExternalUtmSurface } from "../scripts/lib/shared/utm-registry.ts";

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
      assert.equal(s.appliedAt, "2026-12-09");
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

const ADDITIONAL_URLS: Record<string, string> = {
  "perfil-facebook-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=facebook&utm_medium=bio&utm_campaign=perfil-facebook-quiz",
  "perfil-threads-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=threads&utm_medium=bio&utm_campaign=perfil-threads-quiz",
  // Perfil pessoal do editor no Facebook: URL já no ar, tem que bater exatamente.
  "perfil-facebook-vjpixel-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=facebook-vjpixel&utm_medium=bio&utm_campaign=perfil-facebook-vjpixel-quiz",
};

/** Aplicadas e conferidas no ar em 09/12/2026. */
const APPLIED_2026_12_09 = [
  "perfil-facebook-quiz",
  "perfil-threads-quiz",
  "perfil-facebook-vjpixel-quiz",
  "perfil-youtube-quiz",
  "perfil-youtube-aula",
  "perfil-linktree-pixel-quiz",
  "perfil-twitter-quiz",
  "perfil-linkedin-quiz",
];

/** #15201: trocas temporárias e nunca aplicadas, aposentadas em 21/12/2026. */
const RETIRED_IDS = [
  "perfil-twitter-quiz",
  "perfil-linkedin-quiz",
  "perfil-youtube-aula",
  "perfil-tiktok-quiz",
  "perfil-apoiase-quiz",
  "perfil-instagram-quiz",
];

const SWAP_URLS: Record<string, string> = {
  "perfil-twitter-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=twitter&utm_medium=bio&utm_campaign=perfil-twitter-quiz",
  "perfil-linkedin-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=linkedin&utm_medium=bio&utm_campaign=perfil-linkedin-quiz",
  "perfil-tiktok-quiz":
    "https://diar.ia.br/quiz/nivel-ia?utm_source=tiktok&utm_medium=bio&utm_campaign=perfil-tiktok-quiz",
  // Valor colado: o Apoia.se trunca no `&` (buildExternalSurfaceLiveUrl).
  "perfil-apoiase-quiz": "https://diar.ia.br/quiz/nivel-ia?utm_source=apoiase-quiz",
};

const YOUTUBE_AULA_URL =
  "https://diar.ia.br/evento/delegueclaude?utm_source=youtube&utm_medium=bio&utm_campaign=perfil-youtube-aula";

describe("#15179 — quiz nas bios das redes", () => {
  it("redes multi-link: quiz como link adicional e permanente", () => {
    for (const [id, url] of Object.entries(ADDITIONAL_URLS)) {
      const s = findExternalUtmSurface(id);
      assert.ok(s, `${id} ausente`);
      assert.equal(s.medium, EXTERNAL_SURFACE_MEDIUM, id);
      assert.equal(s.campaign, id, id);
      assert.equal(s.validUntil, undefined, `${id} é permanente`);
      assert.equal(s.noSignupExpected, true, id);
      assert.equal(s.appliedAt, APPLIED_2026_12_09.includes(id) ? "2026-12-09" : undefined, id);
      assert.equal(buildExternalSurfaceLiveUrl(s), url, id);
    }
  });

  it("redes de campo único: troca temporária até 17/12, hoje aposentada (#15201)", () => {
    assert.equal(QUIZ_BIO_SWAP_UNTIL, "2026-12-17");
    for (const [id, url] of Object.entries(SWAP_URLS)) {
      const s = findExternalUtmSurface(id);
      assert.ok(s, `${id} ausente: aposentada não sai do inventário (cliques antigos)`);
      assert.equal(s.status, "aposentado", id);
      assert.equal(s.medium, EXTERNAL_SURFACE_MEDIUM, id);
      assert.equal(s.campaign, id, id);
      assert.equal(s.validUntil, QUIZ_BIO_SWAP_UNTIL, id);
      assert.equal(s.noSignupExpected, true, id);
      assert.equal(s.appliedAt, APPLIED_2026_12_09.includes(id) ? "2026-12-09" : undefined, id);
      assert.equal(buildExternalSurfaceLiveUrl(s), url, id);
    }
  });

  it("appliedAt de 09/12/2026 nas superfícies já no ar, e só nelas entre as do quiz", () => {
    for (const id of APPLIED_2026_12_09) {
      assert.equal(findExternalUtmSurface(id)?.appliedAt, "2026-12-09", id);
    }
    // #15223: estas o editor decidiu nunca aplicar.
    for (const id of ["perfil-instagram-quiz", "perfil-tiktok-quiz", "perfil-apoiase-quiz"]) {
      assert.ok(findExternalUtmSurface(id), id);
      assert.equal(findExternalUtmSurface(id)?.appliedAt, undefined, id);
    }
  });

  it("#15223: perfil pessoal do Facebook aponta para a URL do perfil, não /me", () => {
    assert.equal(findExternalUtmSurface("perfil-facebook-vjpixel-quiz")?.panelUrl, "https://www.facebook.com/vjpixel");
  });

  it("as superfícies permanentes de assinatura continuam intactas", () => {
    for (const id of ["perfil-instagram", "perfil-facebook", "perfil-threads", "perfil-twitter", "perfil-tiktok", "perfil-apoiase"]) {
      const s = findExternalUtmSurface(id);
      assert.ok(s, id);
      assert.equal(s.campaign, id);
      assert.equal(s.baseUrl, undefined, `${id} não pode apontar pro quiz`);
      assert.equal(s.validUntil, undefined, id);
    }
    const li = findExternalUtmSurface("perfil-linkedin");
    assert.equal(li?.campaign, "company_page_cta");
    assert.equal(li?.medium, "organic_social");
  });

  it("Apoia.se: utm_source exclusivo da troca e drift por source", () => {
    const s = findExternalUtmSurface("perfil-apoiase-quiz");
    assert.ok(s);
    assert.equal(s.driftKey, "source");
    assert.equal(EXTERNAL_UTM_SURFACES.filter((x) => x.source === s.source).length, 1);
  });

  it("tabela da doc: só os links adicionais ficam como ativos (#15201)", () => {
    const doc = readFileSync(resolve(ROOT, "docs/utm-superficies-externas.md"), "utf8");
    const row = (id: string) => doc.split("\n").find((l) => l.startsWith("|") && l.includes(`\`${id}\``));
    for (const id of Object.keys(ADDITIONAL_URLS)) {
      const line = row(id);
      assert.ok(line, `${id} fora da tabela`);
      assert.doesNotMatch(line, /até 17\/12/, `${id} é permanente`);
    }
    const ativas = doc.slice(0, doc.indexOf("**Aposentadas"));
    for (const id of RETIRED_IDS) {
      assert.ok(!ativas.includes(`\`${id}\``), `${id} aposentada não pode estar na parte de ativas`);
      assert.ok(row(id)?.includes("revertido") || row(id)?.includes("Nunca aplicada"), `${id} sem linha na tabela de aposentadas`);
    }
  });
});

describe("#15179 — link da aula no YouTube", () => {
  it("perfil-youtube-aula com UTM, base na aula, validade até 17/12 e aposentada", () => {
    const s = findExternalUtmSurface("perfil-youtube-aula");
    assert.ok(s);
    assert.equal(s.status, "aposentado");
    assert.equal(s.source, "youtube");
    assert.equal(s.medium, EXTERNAL_SURFACE_MEDIUM);
    assert.equal(s.campaign, "perfil-youtube-aula");
    assert.equal(s.baseUrl, DELEGUECLAUDE_AULA_URL);
    assert.equal(s.validUntil, QUIZ_BIO_SWAP_UNTIL);
    assert.equal(s.noSignupExpected, true);
    assert.equal(buildExternalSurfaceLiveUrl(s), YOUTUBE_AULA_URL);
    assert.equal(NEXTAGS_KEYWORD_LINKS.aula.path, "/evento/delegueclaude");
  });
});

describe("#15179 — drift `vencida` (validUntil lido)", () => {
  const temp: ExternalUtmSurface = {
    id: "t-quiz",
    label: "T — quiz",
    source: "twitter",
    medium: EXTERNAL_SURFACE_MEDIUM,
    campaign: "perfil-twitter-t",
    panelUrl: "https://x.com/settings/profile",
    field: "Website",
    description: "d",
    status: "ativo",
    noSignupExpected: true,
    validUntil: "2026-12-17",
  };

  it("no último dia ainda não venceu", () => {
    const f = computeDrift([], {}, { externals: [temp], todayBrt: "2026-12-17" });
    assert.deepEqual(f, []);
  });

  it("no dia seguinte vira `vencida`, mesmo com noSignupExpected e sem appliedAt", () => {
    const f = computeDrift([], {}, { externals: [temp], todayBrt: "2026-12-18" });
    assert.equal(f.length, 1);
    assert.equal(f[0].kind, "vencida");
    assert.equal(f[0].key, "t-quiz");
    assert.match(f[0].detail, /2026-12-17/);
  });

  it("aplicada e vencida: acusa vencida, e só uma vez", () => {
    const f = computeDrift([], {}, { externals: [{ ...temp, appliedAt: "2026-12-10" }], todayBrt: "2026-12-20" });
    assert.deepEqual(f.map((x) => x.kind), ["vencida"]);
  });

  it("aposentada depois da data não acusa nada", () => {
    const f = computeDrift([], {}, { externals: [{ ...temp, status: "aposentado" }], todayBrt: "2026-12-20" });
    assert.deepEqual(f, []);
  });

  it("temporárias aposentadas (#15201) não acusam `vencida` em nenhuma data", () => {
    const before = computeDrift([], {}, { externals: EXTERNAL_UTM_SURFACES, todayBrt: "2026-12-17", campaignCounts: {} });
    assert.deepEqual(before.filter((x) => x.kind === "vencida"), []);
    const after = computeDrift([], {}, { externals: EXTERNAL_UTM_SURFACES, todayBrt: "2026-12-22", campaignCounts: {} });
    assert.deepEqual(after.filter((x) => x.kind === "vencida"), []);
  });

  it("a tela do /utms sabe rotular `vencida`", () => {
    const js = readFileSync(resolve(ROOT, "scripts/studio-ui/public/utms.js"), "utf8");
    assert.match(js, /f\.kind === "vencida"/);
  });
});

describe("#15179 — URL mostrada no /utms é a que vai no painel", () => {
  it("driftKey source leva só o utm_source; as demais, os 3 parâmetros", () => {
    const ap = findExternalUtmSurface("perfil-apoiase");
    assert.ok(ap);
    assert.equal(buildExternalSurfaceLiveUrl(ap), "https://diar.ia.br/?utm_source=apoiase");
    const yt = findExternalUtmSurface("perfil-youtube");
    assert.ok(yt);
    assert.equal(buildExternalSurfaceLiveUrl(yt), buildExternalSurfaceUrl(yt));
  });
});

describe("#15201 — reversão das trocas de bio (21/12/2026)", () => {
  const KEPT_ACTIVE = [
    "perfil-youtube-quiz",
    "perfil-threads-quiz",
    "perfil-facebook-quiz",
    "perfil-facebook-vjpixel-quiz",
    "perfil-linktree-pixel-quiz",
  ];

  it("nenhuma das ids revertidas reaparece como superfície ativa", () => {
    for (const id of RETIRED_IDS) {
      const s = findExternalUtmSurface(id);
      assert.ok(s, `${id} some do inventário: perderia a atribuição dos cliques antigos`);
      assert.equal(s.status, "aposentado", `${id} voltou a ativa`);
    }
    const ativas = EXTERNAL_UTM_SURFACES.filter((x) => x.status === "ativo").map((x) => x.id);
    for (const id of RETIRED_IDS) assert.ok(!ativas.includes(id), id);
  });

  it("os links adicionais do quiz seguem ativos", () => {
    for (const id of KEPT_ACTIVE) {
      assert.equal(findExternalUtmSurface(id)?.status, "ativo", id);
    }
  });

  it("nenhuma superfície temporária (validUntil) segue ativa", () => {
    assert.deepEqual(
      EXTERNAL_UTM_SURFACES.filter((x) => x.validUntil && x.status === "ativo").map((x) => x.id),
      [],
    );
  });
});
