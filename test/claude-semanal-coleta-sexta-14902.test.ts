/**
 * test/claude-semanal-coleta-sexta-14902.test.ts
 *
 * Regressão do #14902: com a semana exibida de sábado a sexta (#14844) e o
 * volume cortado pela semana exibida (#14855), a coleta do envio anterior
 * feita na SEXTA antes do fim do dia deixava o item publicado depois dela,
 * ainda na sexta, fora de todos os e-mails: a semana seguinte o coletava
 * (janela começa 48h antes da coleta), mas o dia BRT (sexta) é anterior ao
 * sábado exibido e ele não contava nem era usado pelo writer.
 *
 * Cenário da issue: envio 261129 coletado na sexta 27/11 às 15:00 BRT
 * (`feedsFetchedAt` 27/11 18:00Z); item oficial publicado na sexta 27/11 às
 * 20:00 BRT (23:00Z); semana 261206.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  candidatesInDisplayWeek,
  resolveClaudeSemanalWeek,
  selectWeekCandidates,
  type ClaudeSemanalCandidate,
} from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths } from "../scripts/lib/claude-semanal-store.ts";
import { runClaudeSemanalCollect } from "../scripts/claude-semanal-collect.ts";

const WEEK = "261206"; // domingo; semana exibida 28/nov (sáb) a 4/dez (sex)
const PREV_WEEK = "261129";
const FETCH_SEXTA_TARDE = "2026-11-27T18:00:00.000Z"; // sexta 27/11, 15:00 BRT

const cand = (slug: string, publishedAt: string): ClaudeSemanalCandidate => ({
  url: `https://claude.com/blog/${slug}`,
  title: slug,
  published_at: publishedAt,
  summary: "",
  source: "Blog do Claude",
});

describe("coleta do envio anterior na sexta antes do fim do dia (#14902)", () => {
  const week = resolveClaudeSemanalWeek(WEEK, 0, [PREV_WEEK], () => FETCH_SEXTA_TARDE);

  it("displayFrom é a coleta anterior quando ela foi feita antes do fim da sexta dela", () => {
    assert.equal(week.displayFirstDay, "2026-11-28");
    assert.equal(week.displayFrom, FETCH_SEXTA_TARDE);
  });

  it("o item da sexta publicado depois da coleta é coletado E conta na semana exibida", () => {
    const depois = cand("sexta-noite", "2026-11-27T23:00:00.000Z"); // sexta 20:00 BRT
    const sel = selectWeekCandidates([depois], week, new Map());
    assert.deepEqual(sel.candidates.map((c) => c.title), ["sexta-noite"], "entra na janela de coleta");
    assert.deepEqual(
      candidatesInDisplayWeek(sel.candidates, week).map((c) => c.title),
      ["sexta-noite"],
      "sem o #14902 ele ficava fora do volume e do e-mail",
    );
  });

  it("o publicado antes da coleta anterior (já lido nela) segue fora; o datado só 'sexta' também", () => {
    const list = [
      cand("sexta-manha", "2026-11-27T13:00:00.000Z"), // sexta 10:00 BRT, antes da coleta
      cand("sexta-so-dia", "2026-11-27"), // meia-noite BRT: a coleta anterior pode tê-lo lido
      cand("quinta", "2026-11-26T23:00:00.000Z"),
      cand("sabado", "2026-11-28T15:00:00.000Z"),
    ];
    assert.deepEqual(candidatesInDisplayWeek(list, week).map((c) => c.title), ["sabado"]);
  });

  it("coleta anterior feita depois do fim da sexta: displayFrom null, corte segue pelo sábado", () => {
    const tarde = resolveClaudeSemanalWeek(WEEK, 0, [PREV_WEEK], () => "2026-11-28T15:00:00.000Z");
    assert.equal(tarde.displayFrom, null);
    const list = [cand("sexta-noite", "2026-11-27T23:00:00.000Z"), cand("sabado", "2026-11-28T15:00:00.000Z")];
    assert.deepEqual(candidatesInDisplayWeek(list, tarde).map((c) => c.title), ["sabado"]);
  });

  it("sem envio anterior ou sem feedsFetchedAt: displayFrom null", () => {
    assert.equal(resolveClaudeSemanalWeek(WEEK, 0).displayFrom, null);
    assert.equal(resolveClaudeSemanalWeek(WEEK, 0, [PREV_WEEK]).displayFrom, null);
  });

  it("item depois de lastDay nunca conta, mesmo posterior a displayFrom", () => {
    const list = [cand("sabado-envio", "2026-12-05T15:00:00.000Z")];
    assert.deepEqual(candidatesInDisplayWeek(list, week), []);
  });

  describe("collect", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "claude-semanal-14902-"));
      writeFileSync(
        join(dir, "platform.config.json"),
        JSON.stringify({
          kit_claude_semanal: {
            audience_tag: "claude-semanal",
            audience_niveis: ["patrono"],
            send_weekday: 0,
            send_time_brt: "08:00",
            min_items: 1,
            max_items: 15,
            sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
          },
        }),
      );
      const p = claudeSemanalPaths(dir, PREV_WEEK);
      mkdirSync(p.internalDir, { recursive: true });
      writeFileSync(p.publishedPath, JSON.stringify({ status: "sent", week: PREV_WEEK, broadcastId: 1, items: [] }));
      writeFileSync(p.candidatesPath, JSON.stringify({ week: PREV_WEEK, feedsFetchedAt: FETCH_SEXTA_TARDE, candidates: [] }));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("grava window.displayFrom e conta o item da sexta à noite no volume", async () => {
      const articles = [
        { url: "https://claude.com/blog/sexta-manha", title: "sexta manhã", published_at: "2026-11-27T13:00:00Z", summary: "" },
        { url: "https://claude.com/blog/sexta-noite", title: "sexta noite", published_at: "2026-11-27T23:00:00Z", summary: "" },
        { url: "https://claude.com/blog/terca", title: "terça", published_at: "2026-12-01T12:00:00Z", summary: "" },
      ];
      const out = await runClaudeSemanalCollect({
        rootDir: dir,
        dataRoot: dir,
        week: WEEK,
        log: () => {},
        now: () => new Date("2026-12-05T15:00:00.000Z"),
        deps: {
          fetchFeed: async (o) => ({
            source: o.sourceName,
            method: "rss" as const,
            feed_url: o.url,
            articles: [{ url: "https://claude.com/blog/velho", title: "velho", published_at: "2026-10-01T00:00:00Z", summary: "" }, ...articles],
          }),
        },
      });
      assert.equal(out.window.displayFrom, FETCH_SEXTA_TARDE);
      assert.equal(out.candidates.length, 3);
      assert.equal(out.display_week_count, 2, "terça + sexta à noite; a sexta de manhã já foi lida na coleta anterior");
      const saved = JSON.parse(readFileSync(claudeSemanalPaths(dir, WEEK).candidatesPath, "utf8"));
      assert.equal(saved.window.displayFrom, FETCH_SEXTA_TARDE);
    });
  });
});
