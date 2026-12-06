/**
 * test/claude-semanal-summary-vazio-14854.test.ts (#14854)
 *
 * Regressão: os 13 candidatos do feed "Blog do Claude" chegaram com `summary`
 * de 0 caracteres (edição 261206) e nada na coleta apontava que a skill tinha
 * de abrir esses posts. Agora a coleta lista os candidatos de resumo curto em
 * `summaries_to_fetch`, e o `--merge` na mesma URL os tira da lista.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAUDE_SEMANAL_SUMMARY_MIN_CHARS,
  candidatesNeedingSummary,
  type ClaudeSemanalCandidate,
} from "../scripts/lib/claude-semanal.ts";
import { runClaudeSemanalCollect } from "../scripts/claude-semanal-collect.ts";

const WEEK = "261129";
const NOW = new Date("2026-11-28T15:00:00.000Z");
const CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 8,
  max_items: 15,
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};
const LONG = "O Claude ganhou memória nos projetos. Available on Free, Pro, Max and Ultra plans, a partir desta semana.";

function cand(url: string, summary: string): ClaudeSemanalCandidate {
  return { url, title: url.split("/").pop() ?? "x", published_at: "2026-11-25T00:00:00.000Z", summary, source: "Blog do Claude" };
}

describe("candidatesNeedingSummary (#14854)", () => {
  it("lista resumo vazio e curto, ignora o que já serve ao writer", () => {
    const out = candidatesNeedingSummary([
      cand("https://claude.com/resources/articles/a", ""),
      cand("https://claude.com/resources/articles/b", "   curto   "),
      cand("https://claude.com/resources/articles/c", LONG),
    ]);
    assert.deepEqual(
      out.map((o) => [o.url.split("/").pop(), o.summary_chars]),
      [
        ["a", 0],
        ["b", 5],
      ],
    );
    assert.ok(LONG.length >= CLAUDE_SEMANAL_SUMMARY_MIN_CHARS);
    assert.equal(out[0].published_at, "2026-11-25T00:00:00.000Z", "leva a data para o remerge na mesma URL");
  });
});

describe("collect: summaries_to_fetch (#14854)", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14854-"));
    logs.length = 0;
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: CONFIG }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const POSTS = ["https://claude.com/resources/articles/memoria", "https://claude.com/resources/articles/projetos"];
  const blogFeed = {
    fetchFeed: async (o: { url: string; sourceName: string }) => ({
      source: o.sourceName,
      method: "rss" as const,
      feed_url: o.url,
      articles: [
        { url: "https://claude.com/resources/articles/antigo", title: "antigo", published_at: "2026-10-01T00:00:00Z", summary: "" },
        ...POSTS.map((url) => ({ url, title: url.split("/").pop() ?? "x", published_at: "2026-11-25T00:00:00Z", summary: "" })),
      ],
    }),
  };
  const collect = (extra: Partial<Parameters<typeof runClaudeSemanalCollect>[0]>) =>
    runClaudeSemanalCollect({ rootDir: dir, dataRoot: dir, week: WEEK, log, now: () => NOW, ...extra });

  it("post do blog com summary vazio entra em summaries_to_fetch e no arquivo gravado", async () => {
    const out = await collect({ deps: blogFeed });
    assert.deepEqual(
      out.summaries_to_fetch.map((s) => s.url),
      POSTS,
    );
    assert.ok(logs.some((l) => /summaries_to_fetch/.test(l)));
    const p = join(dir, "data", "claude-semanal", WEEK, "_internal", "01-candidates.json");
    const saved = JSON.parse(readFileSync(p, "utf8"));
    assert.equal(saved.summaries_to_fetch.length, 2);
  });

  it("--merge na mesma URL com o texto da página tira o item da lista e o resumo vence", async () => {
    await collect({ deps: blogFeed });
    const mergePath = join(dir, "merge-14854.json");
    writeFileSync(
      mergePath,
      JSON.stringify([{ url: POSTS[0], title: "memoria", published_at: "2026-11-25T00:00:00Z", summary: LONG, source: "Blog do Claude" }]),
    );
    const out = await collect({ mergePath, deps: { fetchFeed: async () => assert.fail("merge sobre coleta legível não rebusca") } });
    assert.deepEqual(
      out.summaries_to_fetch.map((s) => s.url),
      [POSTS[1]],
    );
    assert.equal(out.candidates.find((c) => c.url === POSTS[0])?.summary, LONG);
    assert.equal(out.candidates.length, 2, "o remerge não duplica o candidato");
  });
});
