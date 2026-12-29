/**
 * #17842: medição do Facebook com um token sem `pages_read_user_content`.
 * Formas das respostas (insights com `period` lifetime e day, reações `{}`,
 * erro `(#10)`) lidas na Graph v25.0 da página em 29/12/2026; métricas em
 * https://developers.facebook.com/docs/graph-api/reference/insights/
 * Sucesso dos comentários (`summary.total_count`), pela documentação, sem
 * resposta real porque o token é recusado:
 * https://developers.facebook.com/docs/graph-api/reference/object/comments/
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { comparableFacebookRows, measureFacebookPost } from "../scripts/lib/facebook-rotation-measure.ts";

const DENIED = "HTTP 400 (#10) This endpoint requires the 'pages_read_user_content' permission or the 'Page Public Content Access' feature.";
const base = { edicao: "261225", destaque: "d1", pedido: "video", planejado: null, medido_em: "x" };

const insights = (reach: number, reactions: unknown = {}) => ({
  data: [
    { name: "post_total_media_view_unique", period: "lifetime", values: [{ value: reach }] },
    { name: "post_media_view", period: "lifetime", values: [{ value: 173 }] },
    { name: "post_reactions_by_type_total", period: "lifetime", values: [{ value: reactions }] },
    { name: "post_total_media_view_unique", period: "day", values: [{ value: 0, end_time: "2026-12-26T08:00:00+0000" }] },
  ],
});

/** Simula a Graph: pedir `reactions` ou `comments` no nó sem a permissão recusa a resposta inteira. */
function graph(opts: { insights?: unknown; commentsError?: string; comments?: unknown; shares?: number } = {}) {
  return async (path: string, label: string) => {
    if (path.includes("/insights")) return (opts.insights ?? insights(163)) as Record<string, unknown>;
    if (/reactions|comments/.test(path)) {
      if (opts.commentsError) throw new Error(`${label}: ${opts.commentsError}`);
      return (opts.comments ?? { id: "p_9" }) as Record<string, unknown>;
    }
    return { permalink_url: "https://fb/p", created_time: "2026-12-23T15:00:00+0000", ...(opts.shares ? { shares: { count: opts.shares } } : {}), id: "p_9" };
  };
}

describe("#17842 medição do Facebook sem pages_read_user_content", () => {
  it("recusa (#10): mede com comentários ausentes e reações do insight", async () => {
    const row = await measureFacebookPost(graph({ commentsError: DENIED, shares: 1, insights: insights(163, { like: 2, love: 1 }) }), "p_9", base);
    assert.deepEqual([row.comments, row.likes, row.shares, row.total_interactions], [null, 3, 1, 4]);
    assert.deepEqual([row.reach, row.views], [163, 173]);
  });

  it("alcance é o da entrada lifetime, mesmo com a de day antes", async () => {
    const res = insights(163);
    res.data.reverse();
    const row = await measureFacebookPost(graph({ commentsError: DENIED, insights: res }), "p_9", base);
    assert.equal(row.reach, 163);
  });

  it("zero real fica zero; métrica ausente não vira zero", async () => {
    const zero = await measureFacebookPost(graph({ comments: { comments: { summary: { total_count: 0 } } }, insights: insights(0) }), "p_9", base);
    assert.deepEqual([zero.reach, zero.likes, zero.comments, zero.total_interactions], [0, 0, 0, 0]);
    for (const name of ["post_total_media_view_unique", "post_reactions_by_type_total"]) {
      const res = { data: insights(5).data.filter((m) => !(m.name === name && m.period === "lifetime")) };
      await assert.rejects(measureFacebookPost(graph({ commentsError: DENIED, insights: res }), "p_9", base), new RegExp(`insights sem ${name}`));
    }
  });

  it("outro erro HTTP, ou resposta sem o resumo, continua erro", async () => {
    for (const commentsError of ["HTTP 500", "HTTP 400 (#100) Unsupported get request", "HTTP 401 (#190) Error validating access token"]) {
      await assert.rejects(measureFacebookPost(graph({ commentsError }), "p_9", base), (e: Error) => e.message.includes(commentsError));
    }
    await assert.rejects(measureFacebookPost(graph(), "p_9", base), /sem o resumo de comentários/);
  });

  it("placar: com um post sem comentários, ninguém conta comentários", async () => {
    const com = await measureFacebookPost(graph({ comments: { comments: { summary: { total_count: 4 } } }, shares: 1 }), "p_9", base);
    const sem = await measureFacebookPost(graph({ commentsError: DENIED, shares: 1 }), "p_9", base);
    const mixed = comparableFacebookRows([com, sem]);
    assert.equal(mixed.semComentarios, true);
    assert.deepEqual(mixed.rows.map((r) => r.total_interactions), [1, 1]);
    assert.equal(com.total_interactions, 5, "a linha gravada não muda");
    const all = comparableFacebookRows([com]);
    assert.deepEqual([all.semComentarios, all.rows[0].total_interactions], [false, 5]);
  });
});
