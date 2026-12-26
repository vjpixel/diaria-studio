/**
 * #17093: entry de vídeo do Facebook passava como verificada ("provavelmente
 * já publicado") sem ler `published`/`scheduled_publish_time` do nó `video`.
 *
 * Fonte do formato: os fixtures são a saída normalizada de `fetchVideoState`
 * (`published` vira `is_published`; horário em segundos unix), não uma resposta
 * capturada da Graph. `published` e `scheduled_publish_time` são documentados
 * como parâmetros de escrita em
 * https://developers.facebook.com/docs/graph-api/reference/page/videos/ e não
 * constam na referência de leitura do nó,
 * https://developers.facebook.com/docs/graph-api/reference/video/ (ambas
 * conferidas em 26/12/2026). Por isso a ausência é um caso testado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { reconcileFbVideo, verifyFacebookEntries } from "../scripts/verify-stage-4-dispatch.ts";
import { loadFacebookPagesConfig, resolveFacebookPages } from "../scripts/lib/facebook-pages.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const NOW = new Date("2026-05-07T12:00:00Z");
const AT = "2026-05-08T09:00:00Z";
const AT_SEC = Date.parse(AT) / 1000;

const video = (over: Partial<PostEntry> = {}): PostEntry => ({
  platform: "facebook",
  destaque: "d1",
  url: null,
  status: "scheduled",
  scheduled_at: AT,
  fb_post_id: "v1",
  media_format: "video",
  ...over,
});

describe("#17093 reconcileFbVideo", () => {
  it("agendado no horário do registro passa", () => {
    const r = reconcileFbVideo(video(), { is_published: false, scheduled_publish_time: AT_SEC }, NOW);
    assert.equal(r.verified, true);
    assert.equal((r.external_state as { published: boolean }).published, false);
  });

  it("publicado passa", () => {
    assert.equal(reconcileFbVideo(video(), { is_published: true }, NOW).verified, true);
  });

  it("não publicado e sem horário é não verificável", () => {
    const r = reconcileFbVideo(video(), { is_published: false }, NOW);
    assert.equal(r.verified, false);
    assert.equal(r.unverifiable, true);
    assert.match(r.reason!, /^não verificável/);
  });

  it("horário diferente do registro não passa", () => {
    const r = reconcileFbVideo(video(), { is_published: false, scheduled_publish_time: AT_SEC + 3600 }, NOW);
    assert.match(r.reason!, /^scheduled_at_mismatch/);
    assert.equal(r.verified, false);
  });

  it("horário vencido sem publicação não passa", () => {
    const r = reconcileFbVideo(video(), { is_published: false, scheduled_publish_time: NOW.getTime() / 1000 - 60 }, NOW);
    assert.match(r.reason!, /^scheduled_at_in_past/);
  });

  it("sem o campo `published` é não verificável, com horário igual, vencido ou ausente", () => {
    for (const graph of [{}, { scheduled_publish_time: AT_SEC }, { scheduled_publish_time: NOW.getTime() / 1000 - 60 }]) {
      const r = reconcileFbVideo(video(), graph, NOW);
      assert.equal(r.unverifiable, true);
      assert.equal(r.verified, false);
    }
  });

  it("sem `published` e horário futuro diferente do registro não passa", () => {
    const r = reconcileFbVideo(video(), { scheduled_publish_time: AT_SEC + 3600 }, NOW);
    assert.match(r.reason!, /^scheduled_at_mismatch/);
    assert.equal(r.unverifiable, undefined);
  });

  it("#100 de campo inexistente é não verificável", () => {
    const r = reconcileFbVideo(video(), { error: { code: 100, message: "(#100) Tried accessing nonexisting field (published)" } }, NOW);
    assert.equal(r.unverifiable, true);
  });

  it("erro da Graph não passa", () => {
    const r = reconcileFbVideo(video(), { error: { message: "boom" } }, NOW);
    assert.equal(r.reason, "graph_api_error: boom");
  });

  it("rascunho sem horário no registro passa", () => {
    const r = reconcileFbVideo(video({ status: "draft", scheduled_at: null }), { is_published: false }, NOW);
    assert.equal(r.verified, true);
  });
});

describe("#17093 verifyFacebookEntries com vídeo", () => {
  const config = {
    publishing: {
      social: {
        facebook: {
          pages: [{ slug: "diaria", enabled: true, page_id_env: "FACEBOOK_PAGE_ID", token_env: "FACEBOOK_PAGE_ACCESS_TOKEN" }],
        },
      },
    },
  };
  const pages = resolveFacebookPages(loadFacebookPagesConfig(config), { FACEBOOK_PAGE_ID: "111", FACEBOOK_PAGE_ACCESS_TOKEN: "tok" });

  it("lê o nó de vídeo, nunca o GET de post", async () => {
    const asked: string[] = [];
    const r = await verifyFacebookEntries([video()], pages, "v25.0", {
      fetchScheduled: async () => ({ data: [] }),
      fetchPost: async () => assert.fail("vídeo não usa o GET de post"),
      fetchVideo: async (id) => {
        asked.push(id);
        return { is_published: false };
      },
    });
    assert.deepEqual(asked, ["v1"]);
    assert.equal(r.results[0].verified, false);
    assert.equal(r.results[0].page, "diaria");
  });

  it("falha de rede na leitura do vídeo marca unverified", async () => {
    const r = await verifyFacebookEntries([video()], pages, "v25.0", {
      fetchScheduled: async () => ({ data: [] }),
      fetchVideo: async () => {
        throw new Error("timeout");
      },
    });
    assert.equal(r.results[0].reason, "fetch_error: timeout");
  });
});
