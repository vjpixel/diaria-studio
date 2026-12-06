/**
 * #14846 — o post semanal do LinkedIn reusa o texto do Facebook (#8052) e
 * saía com `utm_source=facebook` no link do arquivo, atribuindo ao Facebook
 * o clique vindo do LinkedIn. Regressão: a legenda do LinkedIn mantém o
 * texto do Facebook, mas o link do arquivo leva o triplo PRÓPRIO do LinkedIn.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatFacebookWeekly,
  toLinkedInWeeklyCaption,
  buildFacebookWeeklyArchiveUrl,
  buildLinkedInWeeklyArchiveUrl,
  buildThreadsWeeklyArchiveUrl,
  buildTwitterWeeklyArchiveUrl,
  buildInstagramWeeklyArchiveUrl,
} from "../scripts/lib/format-weekly-social.ts";
import {
  LINKEDIN_WEEKLY_ARCHIVE_UTM,
  UTM_EMITTERS,
  findUtmEmitterCollisions,
} from "../scripts/lib/shared/utm-registry.ts";

const items = [
  { title: "Primeiro título", whyItMatters: "Contexto um." },
  { title: "Segundo título" },
];

describe("toLinkedInWeeklyCaption (#14846)", () => {
  it("troca o UTM do Facebook pelo do LinkedIn e mantém o resto do texto", () => {
    const fb = formatFacebookWeekly(items as any, "clicked");
    assert.match(fb, /utm_source=facebook/, "pré-condição: o texto do Facebook leva utm_source=facebook");

    const li = toLinkedInWeeklyCaption(fb);
    assert.doesNotMatch(li, /utm_source=facebook/);
    assert.match(li, /utm_source=linkedin/);
    assert.ok(li.includes(buildLinkedInWeeklyArchiveUrl()));
    // Só a URL muda: o texto do Facebook com a URL trocada é idêntico.
    assert.equal(li, fb.replace(buildFacebookWeeklyArchiveUrl(), buildLinkedInWeeklyArchiveUrl()));
  });

  it("vale também com intro editada pelo editor", () => {
    const fb = formatFacebookWeekly(items as any, "clicked", "Intro do editor.");
    const li = toLinkedInWeeklyCaption(fb);
    assert.ok(li.startsWith("Intro do editor."));
    assert.doesNotMatch(li, /utm_source=facebook/);
  });

  it("texto sem a URL do Facebook volta igual", () => {
    assert.equal(toLinkedInWeeklyCaption("sem link"), "sem link");
    assert.equal(toLinkedInWeeklyCaption(""), "");
  });
});

describe("LINKEDIN_WEEKLY_ARCHIVE_UTM (#14846)", () => {
  it("tem source próprio e URL distinta de todos os outros canais", () => {
    assert.equal(LINKEDIN_WEEKLY_ARCHIVE_UTM.source, "linkedin");
    const li = buildLinkedInWeeklyArchiveUrl();
    for (const other of [
      buildFacebookWeeklyArchiveUrl(),
      buildThreadsWeeklyArchiveUrl(),
      buildTwitterWeeklyArchiveUrl(),
      buildInstagramWeeklyArchiveUrl(),
    ]) {
      assert.notEqual(li, other);
    }
  });

  it("está cadastrado em UTM_EMITTERS como ativo, sem colisão", () => {
    const e = UTM_EMITTERS.find((x) => x.id === "linkedin-weekly-archive");
    assert.ok(e, "entrada linkedin-weekly-archive ausente de UTM_EMITTERS");
    assert.equal(e.source, "linkedin");
    assert.equal(e.medium, "organic_social");
    assert.equal(e.campaignPattern, "weekly-archive");
    assert.equal(e.status, "ativo");
    assert.deepEqual(findUtmEmitterCollisions(), []);
  });
});
