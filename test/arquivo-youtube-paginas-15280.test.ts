/**
 * test/arquivo-youtube-paginas-15280.test.ts (#15280)
 *
 * Trava o que a auditoria do YouTube API Services (#15227,
 * docs/youtube-api-audit-form.md) procura nas três páginas do Worker
 * `arquivo`: a seção YouTube da política de privacidade (link para a Google
 * Privacy Policy, o que é lido e guardado, revogação), a seção do YouTube na
 * página `/app` e a página `/termos` com o link para os Termos do YouTube.
 *
 * Também trava a honestidade da política: o prazo declarado (30 dias para o
 * dado de outros canais) é o que `scripts/expire-youtube-third-party-data.ts`
 * cumpre (item d da #15280); o dado do canal próprio segue sem prazo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import worker from "../workers/arquivo/src/index.ts";
import { renderPrivacyPage } from "../workers/arquivo/src/render-privacy.ts";
import { renderAppPage } from "../workers/arquivo/src/render-app.ts";
import { renderTermsPage } from "../workers/arquivo/src/render-terms.ts";

const YT_TERMS = "https://www.youtube.com/t/terms";
const GOOGLE_PRIVACY = "https://policies.google.com/privacy";
const GOOGLE_PERMISSIONS = "https://security.google.com/settings/security/permissions";

function youtubeSection(html: string): string {
  const start = html.indexOf('<h2 id="youtube">');
  assert.ok(start >= 0, "seção YouTube ausente");
  const end = html.indexOf("<h2", start + 1);
  return html.slice(start, end === -1 ? undefined : end);
}

describe("#15280 — política de privacidade: seção YouTube", () => {
  const section = youtubeSection(renderPrivacyPage());

  it("declara o uso dos YouTube API Services e linka Google Privacy Policy e Termos do YouTube", () => {
    assert.match(section, /YouTube API Services/);
    assert.ok(section.includes(GOOGLE_PRIVACY));
    assert.ok(section.includes(YT_TERMS));
  });

  it("descreve o que é lido do canal próprio e de outros canais", () => {
    assert.match(section, /nosso canal/);
    assert.match(section, /outros canais/);
    assert.match(section, /miniaturas/);
  });

  it("explica como revogar o acesso e como pedir exclusão", () => {
    assert.ok(section.includes(GOOGLE_PERMISSIONS));
    assert.match(section, /revogad/);
    assert.match(section, /exclusão/);
  });

  it("declara a expiração de 30 dias do dado de outros canais, que o código cumpre (#15280 item d)", () => {
    assert.match(section, /dados de outros canais são apagados 30 dias depois da coleta/);
    // a amostra versionada saiu do git: a página não pode mais citá-la
    assert.doesNotMatch(section, /repositório público/);
    // o dado do canal próprio segue sem prazo; a revogação não promete prazo que nenhum código cumpre
    assert.match(section, /nosso canal ficam guardados sem prazo automático de exclusão/);
    assert.doesNotMatch(section, /em até \d+ dias/);
  });
});

describe("#15280 — página /app: seção Publicação no YouTube", () => {
  const html = renderAppPage();

  it("tem a seção do YouTube, sem perder a do Google Ads", () => {
    const section = youtubeSection(html);
    assert.match(section, /Publicação no YouTube/);
    assert.match(section, /@diariabr/);
    assert.match(section, /não é distribuída, vendida/);
    assert.match(html, /Google Ads/);
  });

  it("linka a seção YouTube da política e os termos", () => {
    assert.match(html, /arquivo\.diar\.ia\.br\/privacidade#youtube/);
    assert.match(html, /arquivo\.diar\.ia\.br\/termos/);
    assert.ok(html.includes(YT_TERMS));
  });
});

describe("#15280 — GET /termos no Worker arquivo", () => {
  it("responde 200 em HTML, com e sem barra final", async () => {
    for (const path of ["/termos", "/termos/"]) {
      const res = await worker.fetch(new Request(`https://arquivo.diar.ia.br${path}`));
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("Content-Type") ?? "", /text\/html/);
    }
  });

  it("tem a frase da III.A.1 com o link para os Termos do YouTube e linka a política", () => {
    const html = renderTermsPage();
    assert.match(html, /<html lang="pt-BR">/);
    assert.match(html, /você concorda com os <a href="https:\/\/www\.youtube\.com\/t\/terms">Termos de Serviço do YouTube<\/a>/);
    assert.match(html, /arquivo\.diar\.ia\.br\/privacidade/);
    assert.ok(html.includes(GOOGLE_PRIVACY));
  });

  it("é indexável", () => {
    assert.doesNotMatch(renderTermsPage(), /name="robots"[^>]*noindex/);
  });

  it("a política e o /app linkam os termos no rodapé", () => {
    assert.match(renderPrivacyPage(), /<footer>.*arquivo\.diar\.ia\.br\/termos/s);
    assert.match(renderAppPage(), /<footer>.*arquivo\.diar\.ia\.br\/termos/s);
  });
});
