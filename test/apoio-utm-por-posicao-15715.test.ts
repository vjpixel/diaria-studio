/**
 * #15715: o link de apoia.se/diaria da intro, do rodapé e das boxes precisa de
 * `utm_campaign` distinto por posição, senão o Kit agrega os cliques na mesma URL.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  apoiaSeUrlForCampaign,
  APOIO_UTM_CAMPAIGN_INTRO,
  APOIO_UTM_CAMPAIGN_RODAPE,
  DIARIA_APOIASE_URL,
} from "../scripts/lib/canonical-urls.ts";
import { readFileSync } from "node:fs";
import { formatCoverageLine } from "../scripts/lib/inbox-stats.ts";

const apoioUrlOf = (md: string): URL => {
  const m = md.match(/\((https:\/\/apoia\.se\/diaria[^)\s]*)\)/);
  assert.ok(m, "link de apoio ausente");
  return new URL(m[1]);
};

describe("UTM de apoio por posição (#15715)", () => {
  it("intro e rodapé saem com utm_campaign distintos", () => {
    const intro = apoioUrlOf(
      formatCoverageLine({ editorSubmissions: 1, diariaDiscovered: 2, selected: 3 }),
    );
    const rodape = new URL(apoiaSeUrlForCampaign(APOIO_UTM_CAMPAIGN_RODAPE));
    assert.equal(intro.searchParams.get("utm_campaign"), "apoio-intro");
    assert.equal(rodape.searchParams.get("utm_campaign"), "apoio-rodape");
    assert.notEqual(APOIO_UTM_CAMPAIGN_INTRO, APOIO_UTM_CAMPAIGN_RODAPE);
  });

  it("preserva host/path e o par utm_source/utm_medium", () => {
    const u = new URL(apoiaSeUrlForCampaign("apoio-box-x"));
    assert.equal(u.origin + u.pathname, DIARIA_APOIASE_URL);
    assert.equal(u.searchParams.get("utm_source"), "newsletter");
    assert.equal(u.searchParams.get("utm_medium"), "email");
    assert.equal(u.searchParams.get("utm_campaign"), "apoio-box-x");
  });

  it("template do rodapé (PARA ENCERRAR) carrega utm_campaign=apoio-rodape, distinto da intro", () => {
    const tpl = readFileSync(new URL("../context/templates/newsletter.md", import.meta.url), "utf8");
    const rodape = apoioUrlOf(tpl);
    assert.equal(rodape.href, apoiaSeUrlForCampaign(APOIO_UTM_CAMPAIGN_RODAPE));
    assert.equal(rodape.searchParams.get("utm_campaign"), "apoio-rodape");
    const intro = apoioUrlOf(
      formatCoverageLine({ editorSubmissions: 1, diariaDiscovered: 2, selected: 3 }),
    );
    assert.equal(intro.searchParams.get("utm_campaign"), "apoio-intro");
    assert.notEqual(rodape.searchParams.get("utm_campaign"), intro.searchParams.get("utm_campaign"));
  });
});
