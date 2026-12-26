/**
 * #17093: entry de vídeo do Facebook passava como verificada ("provavelmente
 * já publicado") sem ler `published`/`scheduled_publish_time` do nó `video`.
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

  it("não publicado e sem horário não passa", () => {
    const r = reconcileFbVideo(video(), { is_published: false }, NOW);
    assert.equal(r.verified, false);
    assert.match(r.reason!, /^video_unpublished_without_schedule/);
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

  it("sem o campo `published` não passa", () => {
    const r = reconcileFbVideo(video(), {}, NOW);
    assert.match(r.reason!, /^video_published_unknown/);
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
