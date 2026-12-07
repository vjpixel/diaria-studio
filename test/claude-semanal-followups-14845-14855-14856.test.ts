/**
 * test/claude-semanal-followups-14845-14855-14856.test.ts
 *
 * Regressões do "Claude na semana" (`/diaria-claude-semanal`):
 *   - #14855: o `volume` da coleta contava os candidatos da sobreposição de 48h
 *     da janela (quinta e sexta da semana anterior), que o writer não usa; e
 *     item datado só pelo dia (sábado) era lido como 21h de sexta em BRT e
 *     entrava na janela que acaba no fim da sexta.
 *   - #14856: `audienceMemberCount` vinha da listagem agregada da tag no Kit,
 *     defasada por horas depois do sync (16 listados quando eram 9, edição
 *     261206); gate e registro mostravam o número falso.
 *   - #14845: o item apontava para `claude.com/changelog#2026-12-01`; o
 *     changelog só serve para descobrir, cada novidade entra com a página dela.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeSemanalGuardError,
  candidatesInDisplayWeek,
  changelogCandidatesToResolve,
  claudeSemanalDraftProblems,
  isClaudeChangelogUrl,
  parseClaudeSemanalPublishedAt,
  resolveClaudeSemanalAudienceCount,
  resolveClaudeSemanalWeek,
  selectWeekCandidates,
  type ClaudeSemanalCandidate,
  type ClaudeSemanalDraft,
} from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths } from "../scripts/lib/claude-semanal-store.ts";
import { runClaudeSemanalCollect } from "../scripts/claude-semanal-collect.ts";
import { runClaudeSemanal, type ClaudeSemanalDeps } from "../scripts/publish-claude-semanal-kit.ts";

const WEEK = "261206"; // domingo; semana exibida 28/nov (sáb) a 4/dez (sex)
const PREV_WEEK = "261129";

const CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 3,
  max_items: 15,
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};

function writeConfig(dir: string): void {
  writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: CONFIG }));
}

/** Semana anterior `sent`, com a coleta lida no sábado 28/11 (âncora da janela). */
function writePreviousWeekSent(dir: string): void {
  const p = claudeSemanalPaths(dir, PREV_WEEK);
  mkdirSync(p.internalDir, { recursive: true });
  writeFileSync(
    p.publishedPath,
    JSON.stringify({
      status: "sent",
      week: PREV_WEEK,
      broadcastId: 1,
      items: [{ url: "https://claude.com/blog/antigo", title: "Item antigo da semana anterior enviada", section: "lancamentos" }],
    }),
  );
  writeFileSync(p.candidatesPath, JSON.stringify({ week: PREV_WEEK, feedsFetchedAt: "2026-11-28T15:00:00.000Z", candidates: [] }));
}

// ── #14855: data só com o dia é dia civil BRT ─────────────────────────────

describe("published_at só com o dia (#14855)", () => {
  it("vira meia-noite BRT, nunca meia-noite UTC (21h do dia anterior em BRT)", () => {
    assert.equal(new Date(parseClaudeSemanalPublishedAt("2026-12-05")).toISOString(), "2026-12-05T03:00:00.000Z");
    assert.equal(parseClaudeSemanalPublishedAt("2026-12-05T10:00:00Z"), Date.parse("2026-12-05T10:00:00Z"));
    assert.ok(Number.isNaN(parseClaudeSemanalPublishedAt("2026-02-30")));
    assert.ok(Number.isNaN(parseClaudeSemanalPublishedAt(null)));
  });

  it("item datado só 'sábado' fica fora da janela que acaba no fim da sexta; o de sexta entra", () => {
    const week = resolveClaudeSemanalWeek(WEEK, 0);
    const sel = selectWeekCandidates(
      [
        { url: "https://claude.com/blog/sabado", title: "Novidade de sábado", published_at: "2026-12-05" },
        { url: "https://claude.com/blog/sexta", title: "Novidade de sexta", published_at: "2026-12-04" },
      ],
      week,
      new Map(),
    );
    assert.deepEqual(sel.candidates.map((c) => c.url), ["https://claude.com/blog/sexta"]);
    assert.deepEqual(sel.outOfWindow.map((c) => c.url), ["https://claude.com/blog/sabado"]);
  });
});

// ── #14855: volume conta só a semana exibida ──────────────────────────────

describe("volume conta só a semana exibida (#14855)", () => {
  const c = (day: string): ClaudeSemanalCandidate => ({
    url: `https://claude.com/blog/${day}`,
    title: day,
    published_at: `${day}T15:00:00.000Z`,
    summary: "",
    source: "Blog do Claude",
  });

  it("candidatesInDisplayWeek corta a sobreposição antes do sábado; semana perdida conta tudo", () => {
    const week = resolveClaudeSemanalWeek(WEEK, 0, [PREV_WEEK], () => "2026-11-28T15:00:00.000Z");
    assert.equal(week.displayFirstDay, "2026-11-28");
    const list = [c("2026-11-26"), c("2026-11-27"), c("2026-11-28"), c("2026-12-04")];
    assert.deepEqual(candidatesInDisplayWeek(list, week).map((x) => x.title), ["2026-11-28", "2026-12-04"]);
    const perdida = resolveClaudeSemanalWeek(WEEK, 0);
    assert.equal(perdida.previousWeekSent, false);
    assert.equal(candidatesInDisplayWeek(list, perdida).length, 4);
  });

  describe("collect", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "claude-semanal-14855-"));
      writeConfig(dir);
      writePreviousWeekSent(dir);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("3 candidatos da quinta/sexta anterior não fazem o volume sair 'ok' com 2 exibíveis", async () => {
      const articles = [
        ...["a", "b", "c"].map((s) => ({ url: `https://claude.com/blog/overlap-${s}`, title: `overlap ${s}`, published_at: "2026-11-27T12:00:00Z", summary: "" })),
        ...["d", "e"].map((s) => ({ url: `https://claude.com/blog/semana-${s}`, title: `semana ${s}`, published_at: "2026-12-01T12:00:00Z", summary: "" })),
      ];
      const out = await runClaudeSemanalCollect({
        rootDir: dir,
        dataRoot: dir,
        week: WEEK,
        log: () => {},
        now: () => new Date("2026-12-05T15:00:00.000Z"),
        deps: {
          fetchFeed: async (o) => ({ source: o.sourceName, method: "rss" as const, feed_url: o.url, articles: [{ url: "https://claude.com/blog/velho", title: "velho", published_at: "2026-10-01T00:00:00Z", summary: "" }, ...articles] }),
        },
      });
      assert.equal(out.window.previousWeekSent, true);
      assert.equal(out.candidates.length, 5, "a sobreposição segue nos candidatos (o dedup cobre)");
      assert.equal(out.display_week_count, 2);
      assert.equal(out.volume.kind, "abaixo", JSON.stringify(out.volume));
      assert.equal(out.volume.count, 2);
    });
  });
});

// ── #14856: contagem da audiência conferida por assinante ─────────────────

describe("contagem da audiência (#14856)", () => {
  it("a conferida por assinante vence a listagem agregada defasada, com aviso", () => {
    const r = resolveClaudeSemanalAudienceCount({ listed: 16, confirmed: 9, notConfirmed: ["a@x.com"] });
    assert.equal(r.count, 9);
    assert.equal(r.listed, 16);
    assert.equal(r.source, "confirmada-por-assinante");
    assert.equal(r.divergent, true);
    assert.match(r.note ?? "", /16.*9/);
  });

  it("sem conferência (número cru ou GET falhou) usa a agregada, rotulada", () => {
    assert.deepEqual(resolveClaudeSemanalAudienceCount(7), { count: 7, listed: 7, source: "listagem-agregada", divergent: false, note: null });
    const r = resolveClaudeSemanalAudienceCount({ listed: 7, confirmed: null, unverifiedReason: "GET singular falhou" });
    assert.equal(r.count, 7);
    assert.match(r.note ?? "", /sem conferência/);
  });

  describe("publish com Kit mockado", () => {
    let dir: string;
    const logs: string[] = [];
    const draft: ClaudeSemanalDraft = {
      week: WEEK,
      subject: "Claude ganha app para Apple Watch",
      intro: "A semana trouxe o app do Claude no Apple Watch.",
      sections: [
        {
          id: "lancamentos",
          items: [{ title: "Claude chega ao Apple Watch", resumo: "O app do Claude chegou ao relógio.", como_usar: "No iPhone, instale o app do relógio.", url: "https://claude.com/blog/apple-watch" }],
        },
      ],
    };
    const created: unknown[] = [];
    const deps = (): Partial<ClaudeSemanalDeps> => ({
      findTagId: async () => 42,
      countTagMembers: async () => ({ listed: 16, confirmed: 9, notConfirmed: ["saiu@x.com"] }),
      createBroadcast: async (input) => {
        created.push(input);
        return { id: 9001 };
      },
      getBroadcast: async () => ({
        subscriber_filter: (created.at(-1) as { subscriber_filter: unknown }).subscriber_filter,
        status: "scheduled",
        send_at: (created.at(-1) as { send_at: string }).send_at,
        public: false,
      }),
      deleteBroadcast: async () => {},
      resolveKitConfig: () => ({ ok: true, config: { apiKey: "test", baseUrl: "https://kit.invalid" } }) as never,
      sleep: async () => {},
    });
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "claude-semanal-14856-"));
      logs.length = 0;
      created.length = 0;
      writeConfig(dir);
      const p = claudeSemanalPaths(dir, WEEK);
      mkdirSync(p.internalDir, { recursive: true });
      writeFileSync(p.draftPath, JSON.stringify(draft));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const run = (mode: Parameters<typeof runClaudeSemanal>[0]["mode"]) =>
      runClaudeSemanal({ rootDir: dir, dataRoot: dir, week: WEEK, mode, log: (m) => logs.push(m), now: () => new Date("2026-12-05T15:00:00.000Z"), deps: deps() });

    it("--check-audience mostra 9 (conferidos), não 16 (listagem), e avisa a divergência", async () => {
      const res = await run({ kind: "dry-run", checkAudience: true });
      assert.equal(res.kind, "dry-run");
      if (res.kind !== "dry-run") return;
      assert.equal(res.audienceMemberCount, 9);
      assert.equal(res.audienceListedCount, 16);
      assert.equal(res.audienceCountSource, "confirmada-por-assinante");
      assert.ok(logs.some((l) => /AVISO de audiência/.test(l) && /saiu@x\.com/.test(l)));
    });

    it("--send grava 9 no registro, com a contagem agregada rotulada ao lado", async () => {
      const res = await run({ kind: "send", force: false });
      assert.equal(res.kind, "enviado");
      const rec = JSON.parse(readFileSync(claudeSemanalPaths(dir, WEEK).publishedPath, "utf8"));
      assert.equal(rec.audienceMemberCount, 9);
      assert.equal(rec.audienceListedCount, 16);
      assert.equal(rec.audienceCountSource, "confirmada-por-assinante");
    });
  });
});

// ── #14845: changelog nunca é o link do item ──────────────────────────────

describe("changelog do Claude nunca é o link do item (#14845)", () => {
  it("isClaudeChangelogUrl: changelog e release notes do Claude sim; Claude Code e página própria não", () => {
    for (const u of [
      "https://claude.com/changelog#2026-12-01",
      "https://www.claude.com/changelog",
      "https://support.claude.com/en/articles/12138966-release-notes#h_2026-12-01",
      "https://docs.claude.com/en/release-notes/api",
      "https://platform.claude.com/docs/en/release-notes/overview",
    ]) {
      assert.equal(isClaudeChangelogUrl(u), true, u);
    }
    for (const u of [
      "https://claude.com/blog/apple-watch",
      "https://support.claude.com/en/articles/123-usar-o-claude-no-apple-watch",
      "https://code.claude.com/docs/en/changelog#2-1-43",
      "https://github.com/anthropics/claude-code/releases/tag/v2.1.43",
      "https://docs.claude.com/en/release-notes/claude-code",
      "https://github.com/anthropics/anthropic-sdk-python/releases",
      "não é url",
    ]) {
      assert.equal(isClaudeChangelogUrl(u), false, u);
    }
  });

  const draftWith = (url: string, section: "lancamentos" | "claude-code" = "lancamentos"): ClaudeSemanalDraft => ({
    week: WEEK,
    subject: "Claude ganha app para Apple Watch",
    intro: "A semana trouxe o app do Claude no Apple Watch.",
    sections: [{ id: section, items: [{ title: "Claude chega ao Apple Watch", resumo: "O app do Claude chegou ao relógio.", como_usar: "No iPhone, instale o app do relógio.", url }] }],
  });

  it("rascunho com o link do changelog é recusado; com a página própria, passa", () => {
    const bad = claudeSemanalDraftProblems(draftWith("https://claude.com/changelog#2026-12-01"), { sent: new Map() });
    assert.equal(bad.length, 1, JSON.stringify(bad));
    assert.match(bad[0], /changelog/);
    assert.deepEqual(claudeSemanalDraftProblems(draftWith("https://claude.com/blog/apple-watch"), { sent: new Map() }), []);
    assert.deepEqual(
      claudeSemanalDraftProblems(draftWith("https://code.claude.com/docs/en/changelog#2-1-43", "claude-code"), { sent: new Map() }),
      [],
      "Claude Code segue apontando para o changelog/release dele",
    );
  });

  it("o --send recusa o rascunho com o link do changelog antes de chamar o Kit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-semanal-14845-"));
    try {
      writeConfig(dir);
      const p = claudeSemanalPaths(dir, WEEK);
      mkdirSync(p.internalDir, { recursive: true });
      writeFileSync(p.draftPath, JSON.stringify(draftWith("https://claude.com/changelog#2026-12-01")));
      let called = false;
      await assert.rejects(
        runClaudeSemanal({
          rootDir: dir,
          dataRoot: dir,
          week: WEEK,
          mode: { kind: "send", force: false },
          log: () => {},
          now: () => new Date("2026-12-05T15:00:00.000Z"),
          deps: { findTagId: async () => ((called = true), 42), resolveKitConfig: () => ((called = true), { ok: false, reason: "x" }) as never },
        }),
        (e: Error) => e instanceof ClaudeSemanalGuardError && /changelog/.test(e.message),
      );
      assert.equal(called, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("changelogCandidatesToResolve lista só os candidatos com link de changelog", () => {
    const base = { title: "x", published_at: "2026-12-01T12:00:00.000Z", summary: "", source: "Changelog" };
    const out = changelogCandidatesToResolve([
      { ...base, url: "https://claude.com/changelog#2026-12-01" },
      { ...base, url: "https://claude.com/blog/apple-watch" },
    ]);
    assert.deepEqual(out.map((o) => o.url), ["https://claude.com/changelog#2026-12-01"]);
  });
});
