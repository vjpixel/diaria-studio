/**
 * #15747: o link de apoia.se do e-mail de onboarding (Brevo) e do encerramento
 * dos posts sociais leva `utm_source`/`utm_medium` do PRÓPRIO canal e um
 * `utm_campaign` distinto das posições da newsletter (#15715).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  apoiaSeUrlForCampaign,
  apoiaSeUrlOnboarding,
  apoiaSeUrlEncerramentoSocial,
  APOIO_UTM_CAMPAIGN_INTRO,
  APOIO_UTM_CAMPAIGN_RODAPE,
  APOIO_UTM_CAMPAIGN_ONBOARDING,
  APOIO_UTM_CAMPAIGN_ENCERRAMENTO_SOCIAL,
  DIARIA_APOIASE_URL,
} from "../scripts/lib/canonical-urls.ts";
import { extractSnippetEventKeys, resolveSnippetAudience } from "../scripts/lib/shared/snippet-header.ts";
import { isNonBoxSnippetFileName } from "../scripts/lib/shared/non-box-snippets.ts";

describe("UTM de apoio no onboarding e no encerramento social (#15747)", () => {
  it("onboarding: brevo/email + apoio-onboarding", () => {
    const u = new URL(apoiaSeUrlOnboarding());
    assert.equal(u.origin + u.pathname, DIARIA_APOIASE_URL);
    assert.equal(u.searchParams.get("utm_source"), "brevo");
    assert.equal(u.searchParams.get("utm_medium"), "email");
    assert.equal(u.searchParams.get("utm_campaign"), APOIO_UTM_CAMPAIGN_ONBOARDING);
  });

  it("encerramento social: social/organic_social + apoio-encerramento-social", () => {
    const u = new URL(apoiaSeUrlEncerramentoSocial());
    assert.equal(u.searchParams.get("utm_source"), "social");
    assert.equal(u.searchParams.get("utm_medium"), "organic_social");
    assert.equal(u.searchParams.get("utm_campaign"), APOIO_UTM_CAMPAIGN_ENCERRAMENTO_SOCIAL);
  });

  it("os 4 utm_campaign de apoio (intro, rodapé, onboarding, social) são distintos", () => {
    const all = [
      APOIO_UTM_CAMPAIGN_INTRO,
      APOIO_UTM_CAMPAIGN_RODAPE,
      APOIO_UTM_CAMPAIGN_ONBOARDING,
      APOIO_UTM_CAMPAIGN_ENCERRAMENTO_SOCIAL,
    ];
    assert.equal(new Set(all).size, all.length);
  });

  it("sem 2º argumento, o default segue newsletter/email (#15715 intacto)", () => {
    const u = new URL(apoiaSeUrlForCampaign("apoio-box-x"));
    assert.equal(u.searchParams.get("utm_source"), "newsletter");
    assert.equal(u.searchParams.get("utm_medium"), "email");
  });

  it("atribuição do box-click-report: a campanha vira event key e o utm_source brevo vira audiência brevo", () => {
    const onb = apoiaSeUrlOnboarding();
    assert.deepEqual(extractSnippetEventKeys("", [onb]), ["apoio-onboarding"]);
    assert.deepEqual(resolveSnippetAudience("", [onb]), { audience: "brevo", source: "utm_source" });
    const soc = apoiaSeUrlEncerramentoSocial();
    assert.deepEqual(extractSnippetEventKeys("", [soc]), ["apoio-encerramento-social"]);
    assert.equal(resolveSnippetAudience("", [soc]).audience, "diaria");
  });

  it("os dois arquivos seguem fora do pool de boxes (não entram no ranking por cliques)", () => {
    assert.ok(isNonBoxSnippetFileName("onboarding-3.md"));
    assert.ok(isNonBoxSnippetFileName("encerramento-social-apoio.md"));
  });

  it("template versionado do onboarding-3 usa a URL do helper nos dois links", () => {
    const html = readFileSync(
      new URL("../context/templates/onboarding/onboarding-3.md", import.meta.url),
      "utf8",
    );
    const hrefs = [...html.matchAll(/href="(https:\/\/apoia\.se\/diaria[^"]*)"/g)].map((m) => m[1]);
    assert.equal(hrefs.length, 2);
    for (const h of hrefs) assert.equal(h, apoiaSeUrlOnboarding());
  });
});
