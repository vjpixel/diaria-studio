/**
 * #17450: a correção por slug de texto publicado valia só na geração da página;
 * `collect-annual` lia o cache com o valor antigo. Agora vale na leitura.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { destaquesForPost } from "../scripts/collect-annual.ts";
import { correctPublishedPost, loadUnifiedEditionCache } from "../scripts/lib/shared/edition-cache-reader.ts";
import { buildEditionArchivePost } from "../scripts/lib/edition-site-page.ts";

const SLUG = "cfm-normatiza-o-uso-da-ia-na-medicina";
const WRONG = "R$ 42,8 milhões";
const RIGHT = "R$ 4,28 milhões por ano";

const html = `<html><body><table><tr><td><h6>MERCADO</h6><h1><a href="https://exemplo.com/a">Anatel e Serpro fecham contrato</a></h1><p>Contrato de ${WRONG} para IA.</p><p><strong>Por que isso importa:</strong></p><p>São ${WRONG}.</p></td></tr></table></body></html>`;

describe("correção de texto publicado na leitura do cache (#17450)", () => {
  it("collect-annual recebe o valor corrigido do cache Beehiiv", () => {
    const dir = mkdtempSync(join(tmpdir(), "corrections-17450-"));
    try {
      writeFileSync(
        join(dir, "post_a.json"),
        JSON.stringify({ slug: SLUG, status: "confirmed", publish_date: 1772200000, content: { free: { web: html } } }),
      );
      const [post] = loadUnifiedEditionCache({ beehiivPostsDir: dir, kitBroadcastsDir: join(dir, "sem-kit") });
      const { destaques } = destaquesForPost(post, "260227", new Map(), []);
      assert.equal(destaques.length, 1);
      const text = `${destaques[0].body} ${destaques[0].why}`;
      assert.ok(text.includes(RIGHT), text);
      assert.ok(!text.includes(WRONG), text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a página montada dos artefatos locais também recebe a correção", () => {
    const built = buildEditionArchivePost({
      html: `<p>${WRONG}</p>`,
      postUrl: `https://diar.ia.br/p/${SLUG}`,
      title: "T",
      publishedAtIso: null,
    } as Parameters<typeof buildEditionArchivePost>[0]);
    assert.ok(built.ok && built.post.content!.free!.web!.includes(RIGHT));
  });

  it("corrige só o slug listado, sem mutar o original, e reaplicar não muda nada", () => {
    const post = { slug: SLUG, subtitle: WRONG, content: { free: { web: WRONG, email: WRONG } } };
    const once = correctPublishedPost(post);
    assert.deepEqual(once, { slug: SLUG, subtitle: RIGHT, content: { free: { web: RIGHT, email: RIGHT } } });
    assert.equal(post.content.free.web, WRONG);
    assert.deepEqual(correctPublishedPost(once), once);
    const other = { slug: "outra", content: { free: { web: WRONG } } };
    assert.equal(correctPublishedPost(other), other);
  });
});
