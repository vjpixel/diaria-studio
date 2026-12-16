/**
 * #15747: o link de apoia.se do e-mail de onboarding (Brevo) leva
 * `utm_source`/`utm_medium` do PRÓPRIO canal e um `utm_campaign` distinto das
 * posições da newsletter (#15715). `encerramento-social-apoio.md` é o rodapé da
 * newsletter (não é post social): usa `apoio-rodape`. #15792: o `&` do href do
 * template sai como `&amp;` (HTML válido).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  apoiaSeUrlForCampaign,
  apoiaSeUrlOnboarding,
  apoiaSeHrefOnboarding,
  APOIO_UTM_CAMPAIGN_INTRO,
  APOIO_UTM_CAMPAIGN_RODAPE,
  APOIO_UTM_CAMPAIGN_ONBOARDING,
  DIARIA_APOIASE_URL,
} from "../scripts/lib/canonical-urls.ts";
import { extractSnippetEventKeys, resolveSnippetAudience } from "../scripts/lib/shared/snippet-header.ts";
import { isNonBoxSnippetFileName } from "../scripts/lib/shared/non-box-snippets.ts";

describe("UTM de apoio no onboarding (#15747)", () => {
  it("onboarding: brevo/email + apoio-onboarding", () => {
    const u = new URL(apoiaSeUrlOnboarding());
    assert.equal(u.origin + u.pathname, DIARIA_APOIASE_URL);
    assert.equal(u.searchParams.get("utm_source"), "brevo");
    assert.equal(u.searchParams.get("utm_medium"), "email");
    assert.equal(u.searchParams.get("utm_campaign"), APOIO_UTM_CAMPAIGN_ONBOARDING);
  });

  it("os 3 utm_campaign de apoio (intro, rodapé, onboarding) são distintos", () => {
    const all = [
      APOIO_UTM_CAMPAIGN_INTRO,
      APOIO_UTM_CAMPAIGN_RODAPE,
      APOIO_UTM_CAMPAIGN_ONBOARDING,
    ];
    assert.equal(new Set(all).size, all.length);
  });

  it("rodapé (inclui o encerramento da newsletter): newsletter/email + apoio-rodape", () => {
    const u = new URL(apoiaSeUrlForCampaign(APOIO_UTM_CAMPAIGN_RODAPE));
    assert.equal(u.searchParams.get("utm_source"), "newsletter");
    assert.equal(u.searchParams.get("utm_medium"), "email");
    assert.equal(u.searchParams.get("utm_campaign"), "apoio-rodape");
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
    const rod = apoiaSeUrlForCampaign(APOIO_UTM_CAMPAIGN_RODAPE);
    assert.deepEqual(extractSnippetEventKeys("", [rod]), ["apoio-rodape"]);
    assert.equal(resolveSnippetAudience("", [rod]).audience, "diaria");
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
    // #15792: no atributo HTML o `&` vai escapado como `&amp;`; decodificado, é a URL do helper.
    for (const h of hrefs) {
      assert.equal(h, apoiaSeHrefOnboarding());
      assert.ok(!/&(?!amp;)/.test(h), "nenhum & cru no href");
      assert.equal(h.replace(/&amp;/g, "&"), apoiaSeUrlOnboarding());
    }
  });

  it("apoiaSeHrefOnboarding escapa todos os & e preserva os parâmetros (#15792)", () => {
    const h = apoiaSeHrefOnboarding();
    assert.equal(h.split("&amp;").length, 3);
    const u = new URL(h.replace(/&amp;/g, "&"));
    assert.equal(u.searchParams.get("utm_campaign"), APOIO_UTM_CAMPAIGN_ONBOARDING);
  });
});
