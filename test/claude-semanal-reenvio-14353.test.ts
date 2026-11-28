/**
 * test/claude-semanal-reenvio-14353.test.ts (#14329, re-review do PR #14353)
 *
 * Reenvio entre semanas no e-mail "Claude na semana":
 *   A1. a janela começa no `collectedAt` da coleta da última semana `sent`
 *       (fallback: dia desse envio − 7), não recua sempre 14 dias;
 *   A2. o dedup tem chaves que não dependem da URL exata — título normalizado,
 *       versão do Claude Code, página de release + dia;
 *   B.  `pending`/`cancel-failed` gravam `items`, que contam no dedup como
 *       possivelmente enviados; `--mark-sent --broadcast-id N` registra um
 *       envio que saiu, conferido por GET, sem nenhum POST.
 * Kit MOCKADO: nenhum teste chama a API de verdade.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClaudeSemanalGuardError,
  ClaudeSemanalIncidentError,
  candidateInfoIndex,
  claudeCodeVersion,
  claudeSemanalDedupKeys,
  claudeSemanalDraftProblems,
  findAlreadySent,
  resolveClaudeSemanalWeek,
  selectWeekCandidates,
  sentUrlsFromRecords,
  type ClaudeSemanalDraft,
} from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths } from "../scripts/lib/claude-semanal-store.ts";
import { markSentProblems, resolveCliMode, runClaudeSemanal, type ClaudeSemanalDeps } from "../scripts/publish-claude-semanal-kit.ts";
import { runClaudeSemanalCollect } from "../scripts/claude-semanal-collect.ts";
import { buildTagFilter, type CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";

const WEEK = "261129";
const NEXT = "261206";
const NOW = new Date("2026-11-28T15:00:00.000Z");
const PAGE = "https://support.claude.com/en/articles/12138966-release-notes";
const REL = "https://github.com/anthropics/claude-code/releases/tag/v2.1.43";
const CHANGELOG = "https://code.claude.com/docs/en/changelog";

const BASE_CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 8,
  max_items: 15,
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};

function draft(urls: string[], week = WEEK): ClaudeSemanalDraft {
  const items = urls.map((url, i) => ({
    title: `Recurso novo número ${i + 1} do app`,
    resumo: "O app ganhou um recurso. Vale para os planos Pro e Max.",
    como_usar: "No app, abra um projeto e ative o recurso em Configurações.",
    url,
  }));
  return { week, subject: "Claude ganha memória", intro: "A semana trouxe memória.", sections: [{ id: "dia-a-dia", items }] };
}

describe("A1 — janela ancorada na coleta do último envio", () => {
  let dir: string;
  const log = () => {};
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14353r-"));
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: BASE_CONFIG }));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function writeWeek(week: string, collectedAt: string | null, record: Record<string, unknown> | null) {
    const p = claudeSemanalPaths(dir, week);
    mkdirSync(p.internalDir, { recursive: true });
    if (collectedAt) writeFileSync(p.candidatesPath, JSON.stringify({ week, collectedAt, candidates: [] }));
    if (record) writeFileSync(p.publishedPath, JSON.stringify(record));
  }
  const sentRecord = (week: string) => ({ status: "sent", week, broadcastId: 1, sendAt: "x", items: [] });
  const feed = (articles: { url: string; published_at: string }[]) => ({
    fetchFeed: async (o: { url: string; sourceName: string }) => ({
      source: o.sourceName,
      method: "rss" as const,
      feed_url: o.url,
      articles: articles.map((a) => ({ ...a, title: `Título longo do item ${a.url}`, summary: "" })),
    }),
  });

  it("o collect usa o collectedAt gravado da semana sent anterior: o que a semana enviada já viu fica de fora", async () => {
    writeWeek(WEEK, "2026-11-28T20:00:00.000Z", sentRecord(WEEK));
    const out = await runClaudeSemanalCollect({
      rootDir: dir,
      dataRoot: dir,
      week: NEXT,
      log,
      now: () => new Date("2026-12-05T15:00:00.000Z"),
      deps: feed([
        { url: "https://claude.com/blog/visto-na-semana-anterior", published_at: "2026-11-27T12:00:00Z" },
        { url: "https://claude.com/blog/depois-da-coleta-anterior", published_at: "2026-11-29T05:00:00Z" },
      ]),
    });
    assert.equal(out.window.start, "2026-11-28T20:00:00.000Z");
    assert.equal(out.window.anchor, "coleta-do-ultimo-envio");
    assert.deepEqual(out.candidates.map((c) => c.url), ["https://claude.com/blog/depois-da-coleta-anterior"]);
  });

  it("depois de uma semana perdida, a janela recua até a coleta da última semana enviada (nada some)", async () => {
    writeWeek(WEEK, "2026-11-28T20:00:00.000Z", sentRecord(WEEK));
    const out = await runClaudeSemanalCollect({
      rootDir: dir,
      dataRoot: dir,
      week: "261213",
      log,
      now: () => new Date("2026-12-12T15:00:00.000Z"),
      deps: feed([{ url: "https://claude.com/blog/semana-perdida", published_at: "2026-12-01T12:00:00Z" }]),
    });
    assert.equal(out.window.start, "2026-11-28T20:00:00.000Z");
    assert.deepEqual(out.candidates.map((c) => c.url), ["https://claude.com/blog/semana-perdida"]);
    assert.match(out.banner ?? "", /semana anterior não tem envio registrado/);
  });

  it("collectedAt posterior ao fim da janela é ignorado (fallback para o dia do envio − 7)", () => {
    const w = resolveClaudeSemanalWeek(NEXT, 0, [WEEK], () => "2027-01-01T00:00:00.000Z");
    assert.equal(w.windowAnchor, "ultimo-envio-menos-7d");
    assert.equal(w.windowStart, "2026-11-22T03:00:00.000Z");
  });
});

describe("A2 — chaves de dedup independentes da URL exata", () => {
  it("versão do Claude Code: título, tag do GitHub e âncora do changelog dão a mesma versão", () => {
    assert.equal(claudeCodeVersion("v2.1.43"), "2.1.43");
    assert.equal(claudeCodeVersion("/anthropics/claude-code/releases/tag/v2.1.43"), "2.1.43");
    assert.equal(claudeCodeVersion("/docs/en/changelog#2-1-43"), "2.1.43");
    assert.equal(claudeCodeVersion("2026-11-20"), null, "data não é versão");
  });

  it("release do GitHub × entrada do changelog com a mesma versão casam", () => {
    const { sent } = sentUrlsFromRecords([{ week: WEEK, raw: { status: "sent", items: [{ url: REL, title: "Claude Code ganha modo plano", section: "claude-code" }] } }], NEXT);
    assert.equal(findAlreadySent(sent, { url: `${CHANGELOG}#2-1-43`, title: "2.1.43" }), WEEK);
    assert.equal(findAlreadySent(sent, { url: `${CHANGELOG}#2-1-44`, title: "2.1.44" }), undefined);
  });

  it("release notes: âncora × #AAAA-MM-DD da mesma entrada casam pela página + dia", () => {
    const { sent } = sentUrlsFromRecords(
      [{ week: WEEK, raw: { status: "sent", items: [{ url: `${PAGE}#memoria-nos-projetos`, title: "Memória nos projetos", section: "dia-a-dia", published_at: "2026-11-25T12:00:00.000Z" }] } }],
      NEXT,
    );
    const week = resolveClaudeSemanalWeek(NEXT, 0);
    const sel = selectWeekCandidates(
      [
        { url: `${PAGE}#2026-11-25`, title: "Entrada", published_at: "2026-11-25T15:00:00Z" },
        { url: `${PAGE}#2026-12-02`, title: "Outra entrada", published_at: "2026-12-02T15:00:00Z" },
      ],
      week,
      sent,
    );
    assert.deepEqual(sel.alreadySent.map((c) => c.url), [`${PAGE}#2026-11-25`]);
    assert.deepEqual(sel.candidates.map((c) => c.url), [`${PAGE}#2026-12-02`]);
  });

  it("título normalizado casa URL diferente (acento, caixa e pontuação não importam); título curto não vira chave", () => {
    const { sent } = sentUrlsFromRecords(
      [{ week: WEEK, raw: { status: "sent", items: [{ url: "https://claude.com/blog/a", title: "Projetos ganham memória!", section: "dia-a-dia" }] } }],
      NEXT,
    );
    assert.equal(findAlreadySent(sent, { url: "https://www.anthropic.com/news/b", title: "projetos GANHAM memoria" }), WEEK);
    assert.ok(!claudeSemanalDedupKeys({ url: "https://claude.com/x", title: "Novidades" }).some((k) => k.startsWith("title:")));
  });

  it("o rascunho é recusado quando o item casa por uma chave secundária (dados vindos dos candidatos)", () => {
    const { sent } = sentUrlsFromRecords(
      [{ week: WEEK, raw: { status: "sent", items: [{ url: `${PAGE}#a`, title: "X", section: "dia-a-dia", published_at: "2026-11-25T00:00:00.000Z" }] } }],
      NEXT,
    );
    const d = draft([`${PAGE}#2026-11-25`], NEXT);
    const info = candidateInfoIndex([{ url: `${PAGE}#2026-11-25`, published_at: "2026-11-25T10:00:00.000Z" }]);
    const problems = claudeSemanalDraftProblems(d, { sent, candidateInfo: info });
    assert.ok(problems.some((p) => /já enviado na semana 261129/.test(p)), problems.join("\n"));
  });
});

// ── B: pending/cancel-failed com items e --mark-sent ───────────────────────

interface Calls {
  created: CreateBroadcastInput[];
  deleted: number[];
  gets: number[];
}

function deps(calls: Calls, reread: Record<string, unknown> | null = null): Partial<ClaudeSemanalDeps> {
  return {
    findTagId: async () => 42,
    countTagMembers: async () => 7,
    createBroadcast: async (input) => {
      calls.created.push(input);
      return { id: 9001 };
    },
    getBroadcast: async (id) => {
      calls.gets.push(id);
      return (
        reread ?? {
          subscriber_filter: buildTagFilter(42),
          status: "scheduled",
          send_at: "2026-11-29T11:00:00.000Z",
          public: false,
          description: `diar.ia.br Claude na semana — ${WEEK}`,
          subject: "Claude na semana: Claude ganha memória",
        }
      );
    },
    deleteBroadcast: async (id) => {
      calls.deleted.push(id);
    },
    resolveKitConfig: () => ({ ok: true, config: { apiKey: "test", baseUrl: "https://kit.invalid" } }) as never,
    sleep: async () => {},
  };
}

describe("B — tentativa interrompida e --mark-sent", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  const URLS = Array.from({ length: 8 }, (_, i) => `https://claude.com/blog/b-${i}`);

  function setup(d: ClaudeSemanalDraft = draft(URLS)) {
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: BASE_CONFIG }));
    const p = claudeSemanalPaths(dir, d.week);
    mkdirSync(p.internalDir, { recursive: true });
    writeFileSync(p.draftPath, JSON.stringify(d));
    return p;
  }
  const run = (mode: Parameters<typeof runClaudeSemanal>[0]["mode"], d: Partial<ClaudeSemanalDeps>) =>
    runClaudeSemanal({ rootDir: dir, dataRoot: dir, week: WEEK, mode, log, now: () => NOW, deps: d });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14353b-"));
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("o pending gravado antes do POST leva os items, e o dedup da semana seguinte os conta", async () => {
    const p = setup();
    const calls: Calls = { created: [], deleted: [], gets: [] };
    const d = deps(calls);
    d.createBroadcast = async () => {
      throw new Error("timeout");
    };
    await assert.rejects(run({ kind: "send", force: false }, d), ClaudeSemanalIncidentError);
    const rec = JSON.parse(readFileSync(p.publishedPath, "utf8"));
    assert.equal(rec.status, "pending");
    assert.equal(rec.items.length, 8);
    const { sent, skipped } = sentUrlsFromRecords([{ week: WEEK, raw: rec }], NEXT);
    assert.equal(findAlreadySent(sent, { url: URLS[0] }), WEEK, "possivelmente enviado conta no dedup");
    assert.deepEqual(skipped, [`${WEEK} (pending)`]);
  });

  it("o cancel-failed também leva os items", async () => {
    const p = setup();
    const calls: Calls = { created: [], deleted: [], gets: [] };
    const d = deps(calls, { subscriber_filter: [], status: "scheduled", send_at: "2026-11-29T11:00:00.000Z" });
    d.deleteBroadcast = async () => {
      throw new Error("500");
    };
    await assert.rejects(run({ kind: "send", force: false }, d), ClaudeSemanalIncidentError);
    const rec = JSON.parse(readFileSync(p.publishedPath, "utf8"));
    assert.equal(rec.status, "cancel-failed");
    assert.equal(rec.items.length, 8);
  });

  it("--mark-sent: confere o broadcast por GET e grava o sent sem POST, com os items do pending", async () => {
    const p = setup();
    writeFileSync(
      p.publishedPath,
      JSON.stringify({ status: "pending", week: WEEK, attemptedAt: "x", items: [{ url: URLS[0], title: "Do pending", section: "dia-a-dia" }] }),
    );
    const calls: Calls = { created: [], deleted: [], gets: [] };
    const res = await run({ kind: "mark-sent", broadcastId: 777 }, deps(calls));
    assert.equal(res.kind, "marcado-enviado");
    assert.equal(calls.created.length, 0, "nenhum POST");
    assert.equal(calls.deleted.length, 0);
    assert.deepEqual(calls.gets, [777]);
    const rec = JSON.parse(readFileSync(p.publishedPath, "utf8"));
    assert.equal(rec.status, "sent");
    assert.equal(rec.broadcastId, 777);
    assert.equal(rec.markedSent, true);
    assert.equal(rec.sendAt, "2026-11-29T11:00:00.000Z");
    assert.deepEqual(rec.items.map((i: { title: string }) => i.title), ["Do pending"]);
    // depois disso, o --send responde "já enviado"
    const again = await run({ kind: "send", force: false }, deps({ created: [], deleted: [], gets: [] }));
    assert.equal(again.kind, "ja-enviado");
  });

  it("--mark-sent recusa (sem gravar) broadcast que não confere: filtro, public, status", async () => {
    const cases: Record<string, unknown>[] = [
      { subscriber_filter: buildTagFilter(41), status: "scheduled", send_at: "2026-11-29T11:00:00.000Z", public: false },
      { subscriber_filter: buildTagFilter(42), status: "scheduled", send_at: "2026-11-29T11:00:00.000Z", public: true },
      { subscriber_filter: buildTagFilter(42), status: "scheduled", send_at: "2026-11-29T11:00:00.000Z" },
      { subscriber_filter: buildTagFilter(42), status: "draft", send_at: null, public: false },
      { subscriber_filter: buildTagFilter(42), status: "completed", public: false, description: "outra coisa" },
    ];
    for (const reread of cases) {
      const p = setup();
      writeFileSync(p.publishedPath, JSON.stringify({ status: "pending", week: WEEK, attemptedAt: "x", items: [] }));
      const calls: Calls = { created: [], deleted: [], gets: [] };
      await assert.rejects(run({ kind: "mark-sent", broadcastId: 777 }, deps(calls, reread)), ClaudeSemanalGuardError);
      assert.equal(JSON.parse(readFileSync(p.publishedPath, "utf8")).status, "pending", JSON.stringify(reread));
      assert.equal(calls.created.length, 0);
    }
  });

  it("--mark-sent sem registro de tentativa recusa; com cancel-failed de outro broadcast também", async () => {
    setup();
    await assert.rejects(run({ kind: "mark-sent", broadcastId: 777 }, deps({ created: [], deleted: [], gets: [] })), /não tem registro de tentativa/);
    const p = setup();
    writeFileSync(p.publishedPath, JSON.stringify({ status: "cancel-failed", week: WEEK, broadcastId: 9001, sendAt: "x", reason: "r", at: "x", items: [] }));
    await assert.rejects(run({ kind: "mark-sent", broadcastId: 777 }, deps({ created: [], deleted: [], gets: [] })), /é do broadcast 9001/);
  });

  it("markSentProblems aceita agendado ou enviado com filtro certo e public: false", () => {
    assert.deepEqual(
      markSentProblems({ subscriber_filter: buildTagFilter(42), status: "completed", public: false }, 42, WEEK),
      [],
    );
  });

  it("resolveCliMode: --mark-sent exige --broadcast-id e não combina com --send", () => {
    assert.deepEqual(resolveCliMode(["--mark-sent", "--broadcast-id", "123"]), { kind: "mark-sent", broadcastId: 123 });
    assert.throws(() => resolveCliMode(["--mark-sent"]), ClaudeSemanalGuardError);
    assert.throws(() => resolveCliMode(["--mark-sent", "--broadcast-id", "abc"]), ClaudeSemanalGuardError);
    assert.throws(() => resolveCliMode(["--mark-sent", "--broadcast-id", "1", "--send"]), ClaudeSemanalGuardError);
  });
});
