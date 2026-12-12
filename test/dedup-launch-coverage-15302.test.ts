/**
 * test/dedup-launch-coverage-15302.test.ts (#15302)
 *
 * Regressão: o Pass-1g (#15260) removia em silêncio matéria de FUNCIONALIDADE
 * NOVA de produto existente. O par "empresa + nome" identifica a linha de
 * produto, não o anúncio. Reproduzido contra o past-editions.md real
 * (currentAammdd=261212): "Google Tradutor lança modo de conversa offline
 * para 40 idiomas" casava "Google Tradutor passa a traduzir voz em menos de
 * 2 s" (261203) e saía do pool. Agora fica, marcado para o editor; o caso
 * Claude Ship (#15260) continua removido.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  findLaunchCoverage,
  hasUnmatchedFeatureTerms,
  type PastOfficialLaunch,
} from "../scripts/lib/launch-coverage-dedup.ts";
import { dedup } from "../scripts/dedup.ts";

/** Linhas reais de past-editions.md (261203, 261119, 261125). */
const TRADUTOR_LAUNCH: PastOfficialLaunch = {
  url: "https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-live-gemini-4-live-translate/",
  title: "Google Tradutor passa a traduzir voz em menos de 2 s",
  aammdd: "261203",
};
const VIDS_LAUNCH: PastOfficialLaunch = {
  url: "https://blog.google/products-and-platforms/products/workspace/vids-personal-avatars-no-cost/",
  title: "Anyone can create a personal avatar of themselves in Google Vids, at no cost",
  aammdd: "261119",
};
const SHIP_LAUNCH: PastOfficialLaunch = {
  url: "https://claude.com/resources/articles/introducing-claude-ship",
  title: "Claude Ship revisa, corrige e aprova pull requests",
  aammdd: "261125",
};

const TRADUTOR_ARTICLE = {
  url: "https://canaltech.com.br/apps/google-tradutor-lanca-modo-de-conversa-offline/",
  title: "Google Tradutor lança modo de conversa offline para 40 idiomas",
  summary: "",
};
const VIDS_ARTICLE = {
  url: "https://tecnoblog.net/noticias/google-vids-lanca-edicao-por-voz/",
  title: "Google Vids lança edição por voz em português",
  summary: "",
};
const SHIP_ARTICLE = {
  url: "https://exame.com/inteligencia-artificial/claude-ship-anthropic-lanca-ia-que-revisa-corrige-e-aprova-codigo-antes-de-ele-ir-ao-ar/",
  title: "Claude Ship: Anthropic lança IA que revisa, corrige e aprova código antes de ele ir ao ar",
  summary: "",
};

function runDedup(articles: Record<string, unknown>[], launches: PastOfficialLaunch[], current = "261212") {
  return dedup(
    articles as never, new Set(), 0.85, [], 0.7, [], 0.6, undefined, 0.55, new Set(), [], [],
    new Map(), new Map(), new Map(), [], new Set(), new Map(), launches, current,
  );
}

const ALL = [TRADUTOR_LAUNCH, VIDS_LAUNCH, SHIP_LAUNCH];

describe("#15302 — funcionalidade nova de produto existente só marca", () => {
  it("Google Tradutor: casa o par, mas não é removível", () => {
    const m = findLaunchCoverage(TRADUTOR_ARTICLE, ALL, "261212");
    assert.ok(m, "o match continua existindo (vira marcação)");
    assert.deepEqual(m.shared, ["google tradutor"]);
    assert.equal(m.removable, false);
  });

  it("Google Vids: casa o par, mas não é removível", () => {
    const m = findLaunchCoverage(VIDS_ARTICLE, ALL, "261212");
    assert.ok(m);
    assert.equal(m.removable, false);
  });

  it("Claude Ship (#15260) continua removível", () => {
    const m = findLaunchCoverage(SHIP_ARTICLE, ALL, "261212");
    assert.ok(m);
    assert.equal(m.removable, true);
  });

  it("par fora do slug oficial (linha de produto) só marca, mesmo sem termo de funcionalidade", () => {
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/google-tradutor", title: "Google lança o Google Tradutor", summary: "" },
      [TRADUTOR_LAUNCH],
      "261212",
    );
    assert.ok(m);
    assert.equal(m.removable, false);
  });

  it("título que só nomeia o produto lançado continua removível", () => {
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/anthropic-lanca-claude-ship", title: "Anthropic lança o Claude Ship", summary: "" },
      [SHIP_LAUNCH],
      "261212",
    );
    assert.ok(m);
    assert.equal(m.removable, true);
  });

  it("funcionalidade que o oficial não cita marca, mesmo com o par no slug", () => {
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/claude-ship-gitlab", title: "Anthropic lança integração do Claude Ship com GitLab", summary: "" },
      [SHIP_LAUNCH],
      "261212",
    );
    assert.ok(m);
    assert.equal(m.removable, false);
  });
});

describe("#15302 — hasUnmatchedFeatureTerms", () => {
  it("termo do candidato ecoado no oficial (flexão incluída) não é funcionalidade nova", () => {
    assert.equal(hasUnmatchedFeatureTerms(SHIP_ARTICLE.title, SHIP_LAUNCH, ["claude ship"]), false);
    assert.equal(
      hasUnmatchedFeatureTerms("Claude Ship corrigir pull requests", SHIP_LAUNCH, ["claude ship"]),
      false,
    );
  });

  it("termo do candidato ausente do título e do slug oficial é funcionalidade nova", () => {
    assert.equal(hasUnmatchedFeatureTerms(TRADUTOR_ARTICLE.title, TRADUTOR_LAUNCH, ["google tradutor"]), true);
    assert.equal(hasUnmatchedFeatureTerms(VIDS_ARTICLE.title, VIDS_LAUNCH, ["google vids"]), true);
  });
});

describe("#15351 — 1 termo com eco não apaga os termos sem eco", () => {
  /** Lançamento da reprodução da issue (título do anúncio com "revisa e corrige código"). */
  const SHIP_LAUNCH_15351: PastOfficialLaunch = {
    url: "https://claude.com/resources/articles/introducing-claude-ship",
    title: "Introducing Claude Ship: revisa e corrige código",
    aammdd: "261125",
  };

  it("título misto (integração + GitLab sem eco, revisar + código com eco) só marca", () => {
    const title = "Anthropic lança integração do Claude Ship com GitLab para revisar código";
    assert.equal(hasUnmatchedFeatureTerms(title, SHIP_LAUNCH_15351, ["claude ship"]), true);
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/claude-ship-gitlab-revisar", title, summary: "" },
      [SHIP_LAUNCH_15351],
      "261212",
    );
    assert.ok(m, "o match continua existindo (vira marcação)");
    assert.equal(m.removable, false);
  });

  it("título que só nomeia o produto e a plataforma nova (sem termo com eco) só marca", () => {
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/claude-ship-gitlab", title: "Anthropic lança Claude Ship com suporte a GitLab", summary: "" },
      [SHIP_LAUNCH_15351],
      "261212",
    );
    assert.ok(m);
    assert.equal(m.removable, false);
  });

  it("nome capitalizado novo nunca entra na tolerância de 1 termo", () => {
    assert.equal(
      hasUnmatchedFeatureTerms("Claude Ship revisa, corrige e aprova pull requests no GitLab", SHIP_LAUNCH, ["claude ship"]),
      true,
    );
  });

  it("todo termo com eco segue removível", () => {
    const m = findLaunchCoverage(
      { url: "https://exame.com/ia/claude-ship-revisa", title: "Anthropic lança Claude Ship, que revisa e corrige código", summary: "" },
      [SHIP_LAUNCH_15351],
      "261212",
    );
    assert.ok(m);
    assert.equal(m.removable, true);
  });
});

describe("#15302 — dedup Pass-1g", () => {
  it("Google Tradutor e Google Vids ficam no pool marcados; Claude Ship sai", () => {
    const r = runDedup([TRADUTOR_ARTICLE, VIDS_ARTICLE, SHIP_ARTICLE], ALL);
    const kept = r.kept.map((a) => a.url);
    assert.ok(kept.includes(TRADUTOR_ARTICLE.url));
    assert.ok(kept.includes(VIDS_ARTICLE.url));
    assert.ok(!kept.includes(SHIP_ARTICLE.url));
    for (const a of r.kept) assert.match(String(a.event_dedup_flagged), /launch-coverage/);
    assert.deepEqual(r.removed.map((x) => x.url), [SHIP_ARTICLE.url]);
  });
});
