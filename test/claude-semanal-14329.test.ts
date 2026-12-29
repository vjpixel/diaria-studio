/**
 * test/claude-semanal-14329.test.ts (#14329)
 *
 * E-mail semanal "Claude na semana": miolo puro (`scripts/lib/claude-semanal.ts`),
 * coleta (`scripts/claude-semanal-collect.ts`) e envio
 * (`scripts/publish-claude-semanal-kit.ts`) com o Kit MOCKADO — nenhum teste
 * chama a API de verdade.
 *
 * Critérios de pronto da issue cobertos aqui: tag vazia/inexistente recusa o
 * envio (nunca cai na base inteira), `public: false` no payload, dedup entre
 * semanas, e a semana nunca é pulada por falta de itens.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClaudeSemanalGuardError,
  ClaudeSemanalIncidentError,
  claudeSemanalCopyProblems,
  claudeSemanalDraftProblems,
  claudeSemanalWindowBanner,
  feedCoverageGap,
  defaultClaudeSemanalWeek,
  evaluateClaudeSemanalVolume,
  formatClaudeSemanalRange,
  isOfficialClaudeUrl,
  normalizeClaudeSemanalUrl,
  parseClaudeSemanalDraft,
  renderClaudeSemanalEmail,
  resolveClaudeSemanalConfig,
  resolveClaudeSemanalSendAt,
  resolveClaudeSemanalWeek,
  selectWeekCandidates,
  sentUrlsFromRecords,
  type ClaudeSemanalDraft,
} from "../scripts/lib/claude-semanal.ts";
import { claudeSemanalPaths } from "../scripts/lib/claude-semanal-store.ts";
import {
  buildClaudeSemanalBroadcastInput,
  runClaudeSemanal,
  verifyClaudeSemanalReread,
  type ClaudeSemanalDeps,
} from "../scripts/publish-claude-semanal-kit.ts";
import { runClaudeSemanalCollect } from "../scripts/claude-semanal-collect.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import type { CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WEEK = "261129"; // domingo
const NOW = new Date("2026-11-28T15:00:00.000Z"); // sábado, antes do envio

const BASE_CONFIG = {
  audience_tag: "claude-semanal",
  audience_niveis: ["patrono"],
  send_weekday: 0,
  send_time_brt: "08:00",
  min_items: 8,
  max_items: 15,
  preview_text: "Exclusivo para apoiadores",
  footer_note: "Você recebe este e-mail porque apoia a diar.ia.br.",
  sources: [{ name: "Blog do Claude", url: "https://claude.com/resources/articles/rss.xml", kind: "rss" }],
};

function item(n: number, url = `https://claude.com/blog/item-${n}`) {
  return {
    title: `Recurso novo ${n}`,
    resumo: "O app ganhou um recurso. Vale para os planos Pro e Max.",
    como_usar: "No app, abra um projeto e ative o recurso em Configurações.",
    url,
  };
}

function draft(n = 10, week = WEEK): ClaudeSemanalDraft {
  const items = Array.from({ length: n }, (_, i) => item(i + 1));
  return {
    week,
    subject: "Claude ganha memória nos projetos",
    subject_options: ["Claude ganha memória nos projetos"],
    intro: "A semana trouxe memória nos projetos e um comando novo no Claude Code.",
    sections: [
      { id: "lancamentos", items: items.slice(0, 3) },
      { id: "dia-a-dia", items: items.slice(3, 6) },
      { id: "claude-code", items: items.slice(6, 8) },
      { id: "aprenda", items: items.slice(8) },
    ],
  };
}

// ── config ────────────────────────────────────────────────────────────────

describe("resolveClaudeSemanalConfig (#14329)", () => {
  it("aceita o bloco do platform.config.json real", () => {
    const cfg = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
    const r = resolveClaudeSemanalConfig(cfg.kit_claude_semanal);
    assert.equal(r.ok, true, r.ok ? "" : r.reason);
    if (!r.ok) return;
    // #14544: Claude em Dia é do Conselho e do Núcleo (o Clube recebe o Atualiza AI).
    assert.deepEqual(r.config.audienceNiveis, ["mantenedor", "patrono"], "Conselho e Núcleo (#14544)");
    assert.ok(!r.config.audienceNiveis.includes("apoiador"), "Clube fica fora (#14544)");
    assert.ok(!r.config.audienceNiveis.includes("amigo"), "Comunidade fica fora");
    assert.match(cfg.kit_claude_semanal.footer_note, /no Conselho ou no Núcleo/);
    assert.doesNotMatch(cfg.kit_claude_semanal.footer_note, /Clube/);
    assert.equal(r.config.sendWeekday, 0);
    assert.equal(r.config.sendTimeBrt, "18:00");
    assert.equal(r.config.minItems, 8);
    assert.equal(r.config.maxItems, 15);
    assert.ok(r.config.sources.every((s) => isOfficialClaudeUrl(s.url)), "toda fonte configurada é oficial");
  });

  it("tag ausente ou vazia recusa — nunca default silencioso (base inteira, #6126)", () => {
    for (const audience_tag of [undefined, "", "   "]) {
      const r = resolveClaudeSemanalConfig({ ...BASE_CONFIG, audience_tag });
      assert.equal(r.ok, false);
      if (!r.ok) assert.match(r.reason, /BASE INTEIRA/);
    }
  });

  it("níveis ausentes, vazios ou inválidos recusam (o público é config, nunca suposto)", () => {
    assert.equal(resolveClaudeSemanalConfig({ ...BASE_CONFIG, audience_niveis: undefined }).ok, false);
    assert.equal(resolveClaudeSemanalConfig({ ...BASE_CONFIG, audience_niveis: [] }).ok, false);
    assert.equal(resolveClaudeSemanalConfig({ ...BASE_CONFIG, audience_niveis: ["vip"] }).ok, false);
  });

  it("trocar o público é só config: outros níveis passam sem mudar código", () => {
    const r = resolveClaudeSemanalConfig({ ...BASE_CONFIG, audience_niveis: ["mantenedor", "Patrono "] });
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(r.config.audienceNiveis, ["mantenedor", "patrono"]);
  });

  it("fonte de terceiro no config é recusada", () => {
    const r = resolveClaudeSemanalConfig({
      ...BASE_CONFIG,
      sources: [{ name: "Blog de terceiro", url: "https://example.com/claude-tips", kind: "page" }],
    });
    assert.equal(r.ok, false);
  });
});

// ── semana e horário ──────────────────────────────────────────────────────

describe("semana e horário (#14329)", () => {
  it("sem envio anterior: janela recua 14 dias (BRT) e o banner avisa", () => {
    const w = resolveClaudeSemanalWeek(WEEK, 0);
    assert.equal(w.firstDay, "2026-11-15");
    assert.equal(w.lastDay, "2026-11-27", "a semana termina na sexta anterior ao envio (#14844)");
    assert.equal(w.windowStart, "2026-11-15T03:00:00.000Z");
    assert.equal(w.windowEnd, "2026-11-28T03:00:00.000Z", "fim da sexta, 23:59 BRT (#14844)");
    assert.equal(w.displayFirstDay, "2026-11-21", "o e-mail exibe sábado a sexta, não a janela de coleta (#14844)");
    assert.equal(w.previousWeekSent, false);
    assert.match(claudeSemanalWindowBanner(w) ?? "", /sem nenhum envio anterior/);
  });

  it("semana anterior enviada: a janela começa 48h antes do feedsFetchedAt da coleta dela, sem banner", () => {
    // Coleta na sexta, antes do fim da janela de 261122 (2026-11-21T03:00Z, #14844).
    const fetched = "2026-11-20T19:30:00.000Z";
    const w = resolveClaudeSemanalWeek(WEEK, 0, ["261122"], (wk) => (wk === "261122" ? fetched : null));
    assert.equal(w.windowStart, "2026-11-18T19:30:00.000Z");
    assert.equal(w.windowAnchor, "coleta-do-ultimo-envio");
    assert.equal(w.firstDay, "2026-11-18");
    assert.equal(w.lastSentWeek, "261122");
    assert.equal(w.previousWeekSent, true);
    assert.equal(claudeSemanalWindowBanner(w), null);
  });

  it("coleta do último envio sem feedsFetchedAt: recua para o dia desse envio − 7 dias − 48h, com banner", () => {
    const w = resolveClaudeSemanalWeek(WEEK, 0, ["261122"]);
    assert.equal(w.windowAnchor, "ultimo-envio-menos-7d");
    assert.equal(w.windowStart, "2026-11-13T03:00:00.000Z");
    assert.match(claudeSemanalWindowBanner(w) ?? "", /não tem feedsFetchedAt legível/);
  });

  it("semanas perdidas: a janela recua até a coleta do último envio (− 48h), e o banner diz isso", () => {
    const w = resolveClaudeSemanalWeek(WEEK, 0, ["261025", "261101", WEEK, "261206"], (wk) =>
      wk === "261101" ? "2026-10-30T18:00:00.000Z" : null,
    );
    assert.equal(w.lastSentWeek, "261101", "só envios ANTERIORES ancoram");
    assert.equal(w.windowStart, "2026-10-28T18:00:00.000Z");
    assert.equal(w.firstDay, "2026-10-28");
    assert.match(claudeSemanalWindowBanner(w) ?? "", /desde a coleta do último envio \(261101\)/);
  });

  it("#14844: envio 261206 cobre sábado 28/nov a sexta 4/dez, e a janela fecha no fim da sexta", () => {
    const w = resolveClaudeSemanalWeek("261206", 0, ["261129"], (wk) => (wk === "261129" ? "2026-11-27T20:00:00.000Z" : null));
    assert.equal(w.displayFirstDay, "2026-11-28");
    assert.equal(w.lastDay, "2026-12-04");
    assert.equal(formatClaudeSemanalRange(w.displayFirstDay, w.lastDay), "28/nov a 4/dez");
    assert.equal(w.windowEnd, "2026-12-05T03:00:00.000Z", "sexta 04/12 23:59 BRT é o último instante da janela");
    // Item da sexta à noite entra; do sábado e do domingo do envio fica para a semana seguinte.
    const sel = selectWeekCandidates(
      [
        { url: "https://claude.com/blog/sexta-noite", title: "Sexta à noite", published_at: "2026-12-05T02:59:00Z" },
        { url: "https://claude.com/blog/sabado-do-envio", title: "Sábado do envio", published_at: "2026-12-05T03:00:00Z" },
        { url: "https://claude.com/blog/domingo-do-envio", title: "Domingo do envio", published_at: "2026-12-06T12:00:00Z" },
      ],
      w,
      new Map(),
    );
    assert.deepEqual(sel.candidates.map((c) => c.title), ["Sexta à noite"]);
    assert.deepEqual(sel.outOfWindow.map((c) => c.title), ["Sábado do envio", "Domingo do envio"]);
  });

  it("#14844: coleta anterior feita no sábado ancora no fim da sexta daquela semana (− 48h), não na coleta", () => {
    // 261129 coletado no sábado 28/11 à noite; a janela dele fechou na sexta 27/11 23:59 BRT.
    const w = resolveClaudeSemanalWeek("261206", 0, ["261129"], (wk) => (wk === "261129" ? "2026-11-28T22:00:00.000Z" : null));
    assert.equal(w.windowAnchor, "coleta-do-ultimo-envio");
    assert.equal(w.windowStart, "2026-11-26T03:00:00.000Z");
    assert.equal(w.firstDay, "2026-11-26");
  });

  it("data fora do dia de envio configurado é recusada", () => {
    assert.throws(() => resolveClaudeSemanalWeek("261128", 0), ClaudeSemanalGuardError);
    assert.throws(() => resolveClaudeSemanalWeek("261340", 0), ClaudeSemanalGuardError);
  });

  it("semana default é o próximo domingo, hoje incluído", () => {
    assert.equal(defaultClaudeSemanalWeek(NOW, 0), WEEK);
    assert.equal(defaultClaudeSemanalWeek(new Date("2026-11-29T10:00:00.000Z"), 0), WEEK);
    assert.equal(defaultClaudeSemanalWeek(new Date("2026-11-30T12:00:00.000Z"), 0), "261206");
  });

  it("domingo 08:00 BRT = 11:00 UTC", () => {
    assert.deepEqual(resolveClaudeSemanalSendAt(WEEK, "08:00", NOW), { sendAt: "2026-11-29T11:00:00.000Z", late: false });
  });

  it("horário já passado não pula a semana: agenda para daqui a pouco e marca late", () => {
    const late = resolveClaudeSemanalSendAt(WEEK, "08:00", new Date("2026-11-29T12:00:00.000Z"));
    assert.equal(late.late, true);
    assert.equal(late.sendAt, "2026-11-29T12:10:00.000Z");
  });
});

// ── fonte oficial e dedup ─────────────────────────────────────────────────

describe("fonte oficial e dedup entre semanas (#14329)", () => {
  it("só Anthropic/Claude (e o GitHub da anthropics) contam como oficiais", () => {
    for (const u of [
      "https://www.anthropic.com/news/claude-x",
      "https://claude.com/blog/x",
      "https://support.claude.com/en/articles/1",
      "https://code.claude.com/docs/en/changelog",
      "https://academy.claude.com/",
      "https://github.com/anthropics/claude-code/releases/tag/v2.0.0",
    ]) {
      assert.equal(isOfficialClaudeUrl(u), true, u);
    }
    for (const u of [
      "https://github.com/someone/claude-tips",
      "https://anthropic.com.evil.example/x",
      "https://www.reddit.com/r/ClaudeAI/",
      "http://www.anthropic.com/news",
      "https://claude.ai/share/abc-123",
      "https://claude.ai/public/artifacts/xyz",
      "nota",
    ]) {
      assert.equal(isOfficialClaudeUrl(u), false, u);
    }
  });

  it("normalização casa www, barra final e utm", () => {
    assert.equal(
      normalizeClaudeSemanalUrl("https://WWW.anthropic.com/news/x/?utm_source=a"),
      normalizeClaudeSemanalUrl("https://anthropic.com/news/x"),
    );
  });

  it("o fragmento separa as entradas de uma página de release notes (a página não vira 'já enviada' inteira)", () => {
    const page = "https://support.claude.com/en/articles/12138966-release-notes";
    const week = resolveClaudeSemanalWeek(WEEK, 0);
    const { sent } = sentUrlsFromRecords(
      [{ week: "261122", raw: { status: "sent", items: [{ url: `${page}#2026-11-20`, title: "A", section: "dia-a-dia" }] } }],
      WEEK,
    );
    const sel = selectWeekCandidates(
      [
        { url: `${page}#2026-11-20`, title: "Velha", published_at: "2026-11-22T12:00:00Z" },
        { url: `${page}#2026-11-25`, title: "Nova", published_at: "2026-11-25T12:00:00Z" },
      ],
      week,
      sent,
    );
    assert.deepEqual(sel.candidates.map((c) => c.title), ["Nova"]);
    assert.equal(sel.alreadySent.length, 1);
  });

  it("link repetido: permitido entre itens do Claude Code (um item por mudança do release), recusado nas outras seções", () => {
    const rel = "https://github.com/anthropics/claude-code/releases/tag/v2.1.0";
    const d = draft(10);
    d.sections[2].items = [item(7, rel), item(8, rel)];
    assert.deepEqual(claudeSemanalDraftProblems(d, { sent: new Map() }), []);
    const d2 = draft(10);
    d2.sections[1].items[1] = item(99, d2.sections[1].items[0].url);
    const p = claudeSemanalDraftProblems(d2, { sent: new Map() });
    assert.ok(p.some((x) => /link repetido/.test(x)), p.join("\n"));
  });

  it("registros sent de outras semanas viram o conjunto de dedup; pending e a própria semana não contam", () => {
    const { sent, unreadable } = sentUrlsFromRecords(
      [
        { week: "261122", raw: { status: "sent", items: [{ url: "https://claude.com/blog/a/", title: "A", section: "dia-a-dia" }] } },
        { week: "261115", raw: { status: "pending" } },
        { week: WEEK, raw: { status: "sent", items: [{ url: "https://claude.com/blog/b", title: "B", section: "dia-a-dia" }] } },
        { week: "261108", raw: null },
      ],
      WEEK,
    );
    assert.equal(sent.get(normalizeClaudeSemanalUrl("https://claude.com/blog/a")), "261122");
    assert.equal(sent.has(normalizeClaudeSemanalUrl("https://claude.com/blog/b")), false);
    assert.deepEqual(unreadable, ["261108"]);
  });

  it("selectWeekCandidates: já enviado, fora da janela, sem data e terceiro ficam de fora", () => {
    const week = resolveClaudeSemanalWeek(WEEK, 0);
    const sent = new Map([[normalizeClaudeSemanalUrl("https://claude.com/blog/velho"), "261122"]]);
    const sel = selectWeekCandidates(
      [
        { url: "https://claude.com/blog/novo", title: "Novo", published_at: "2026-11-25T12:00:00Z" },
        { url: "https://claude.com/blog/novo/", title: "Novo de novo", published_at: "2026-11-25T12:00:00Z" },
        { url: "https://claude.com/blog/velho", title: "Velho", published_at: "2026-11-25T12:00:00Z" },
        { url: "https://claude.com/blog/antigo", title: "Antigo", published_at: "2026-11-10T12:00:00Z" },
        { url: "https://claude.com/blog/sem-data", title: "Sem data", published_at: null },
        { url: "https://example.com/dica", title: "Dica", published_at: "2026-11-25T12:00:00Z" },
      ],
      week,
      sent,
    );
    assert.deepEqual(sel.candidates.map((c) => c.url), ["https://claude.com/blog/novo"]);
    assert.deepEqual(sel.alreadySent.map((c) => c.week), ["261122"]);
    assert.equal(sel.outOfWindow.length, 1);
    assert.equal(sel.rejected.length, 2);
  });

  it("rascunho com item já enviado em outra semana é recusado", () => {
    const d = draft();
    const sent = new Map([[normalizeClaudeSemanalUrl(d.sections[0].items[0].url), "261122"]]);
    const problems = claudeSemanalDraftProblems(d, { sent });
    assert.ok(problems.some((p) => /já enviado na semana 261122/.test(p)), problems.join("\n"));
  });
});

// ── volume: nunca pula semana ─────────────────────────────────────────────

describe("volume — a semana nunca é pulada (#14329)", () => {
  it("nenhuma contagem produz uma saída de pular/não enviar", () => {
    for (let n = 0; n <= 20; n++) {
      const v = evaluateClaudeSemanalVolume(n, 8, 15);
      assert.ok(["ok", "abaixo", "acima"].includes(v.kind), `kind inesperado: ${v.kind}`);
      if (v.kind === "abaixo") {
        assert.match(v.instrucao, /ampliar a coleta/);
        assert.match(v.instrucao, /nunca é pulada/);
      }
    }
  });

  it("o gate da skill não oferece pular a semana", () => {
    const skill = readFileSync(join(ROOT, ".claude/skills/diaria-claude-semanal/SKILL.md"), "utf8");
    const gate = skill.slice(skill.indexOf("## Passo 6"), skill.indexOf("## Passo 7"));
    assert.ok(gate.length > 0, "Passo 6 (gate) ausente");
    const options = gate.split("\n").filter((l) => /^- \*\*/.test(l));
    assert.ok(options.length >= 2, "gate sem opções listadas");
    for (const o of options) assert.doesNotMatch(o, /pular|não enviar|cancelar|sem e-mail/i, o);
  });

  it("#14857: Passo 4 prevê o fallback REST da Clarice antes do halt banner", () => {
    const skill = readFileSync(join(ROOT, ".claude/skills/diaria-claude-semanal/SKILL.md"), "utf8");
    const passo4 = skill.slice(skill.indexOf("## Passo 4"), skill.indexOf("## Passo 5"));
    assert.ok(passo4.length > 0, "Passo 4 ausente");
    assert.match(
      passo4,
      /scripts\/clarice-correct\.ts --in \{S\}-texto\.txt --out \{S\}\.json --corrected-out \{S\}-corrigido\.txt --retry/,
    );
    // O --out é lista plana sem o campo de origem: o texto volta pelos parágrafos do
    // --corrected-out, com contagem conferida, e cai pro REST um campo por vez
    // quando o filtro descarta algo ou a contagem não bate (#14857 review).
    assert.match(passo4, /mesmo número de parágrafos/);
    assert.match(passo4, /dropped/);
    assert.match(passo4, /REST um campo por\s+vez \(`--in \{S\}-campo\.txt --out \{S\}-campo\.json --retry`/);
    assert.doesNotMatch(passo4, /aplicação acima, campo a campo/);
    assert.match(passo4, /scripts\/clarice-filter\.ts --suggestions \{S\}\.json --out \{S\}-filtrado\.json/);
    // O halt (#738) só vem depois de o REST também falhar, nunca direto na ausência da ferramenta MCP.
    assert.match(passo4, /Halt banner \(#738\) só quando o REST também\s+falha/);
    assert.doesNotMatch(passo4, /Clarice indisponível = halt banner/);
  });
});

// ── cópia e render ────────────────────────────────────────────────────────

describe("cópia e render (#14329)", () => {
  it("seta, markdown e URL no texto são recusados", () => {
    assert.ok(claudeSemanalCopyProblems("Abra o app → Configurações", "x").length > 0);
    assert.ok(claudeSemanalCopyProblems("Use o **modo** novo", "x").length > 0);
    assert.ok(claudeSemanalCopyProblems("- item", "x").length > 0);
    assert.ok(claudeSemanalCopyProblems("Veja em https://claude.com", "x").length > 0);
    assert.deepEqual(claudeSemanalCopyProblems("No app, abra um projeto - e siga.", "x"), []);
  });

  it("volume fora de min..max nunca é problema bloqueante (é aviso à parte)", () => {
    assert.deepEqual(claudeSemanalDraftProblems(draft(10), { sent: new Map() }), []);
    assert.deepEqual(claudeSemanalDraftProblems(draft(5), { sent: new Map() }), []);
    assert.equal(evaluateClaudeSemanalVolume(5, 8, 15).kind, "abaixo");
  });

  it("parse estrito: semana errada, seção desconhecida e campo vazio lançam", () => {
    assert.throws(() => parseClaudeSemanalDraft({ ...draft(), week: "261122" }, WEEK), ClaudeSemanalGuardError);
    assert.throws(
      () => parseClaudeSemanalDraft({ ...draft(), sections: [{ id: "comunidade", items: [] }] }, WEEK),
      ClaudeSemanalGuardError,
    );
    const bad = draft();
    (bad.sections[0].items[0] as { como_usar: string }).como_usar = "";
    assert.throws(() => parseClaudeSemanalDraft(bad, WEEK), ClaudeSemanalGuardError);
  });

  it("render: seções na ordem fixa, Como usar, sem seta, chaves escapadas para o Liquid do Kit", () => {
    const d = draft(10);
    d.sections[1].items[0].resumo = "Use {{ variavel }} no prompt.";
    const r = renderClaudeSemanalEmail(d, resolveClaudeSemanalWeek(WEEK, 0), { previewText: "Exclusivo para apoiadores", footerNote: null });
    assert.equal(r.subject, "Claude em Dia: Claude ganha memória nos projetos");
    // #15390: o h1 do corpo usa o nome da recompensa, como o assunto.
    assert.match(r.html, />Claude em Dia<\/h1>/);
    assert.doesNotMatch(r.html, /Claude na semana/);
    assert.equal(r.previewText, "Exclusivo para apoiadores");
    const order = ["Lançamentos", "No dia a dia", "Claude Code", "Aprenda"].map((t) => r.html.indexOf(`>${t}</h2>`));
    assert.deepEqual([...order].sort((a, b) => a - b), order);
    assert.ok(order.every((i) => i > 0));
    assert.match(r.html, /<strong>Como usar:<\/strong>/);
    assert.doesNotMatch(r.html, /[→←]/);
    assert.doesNotMatch(r.html, /\{\{/);
    assert.match(r.html, /21\/nov a 27\/nov/);
  });
});

// ── envio com Kit mockado ─────────────────────────────────────────────────

interface Calls {
  created: CreateBroadcastInput[];
  deleted: number[];
}

function mockDeps(
  calls: Calls,
  opts: { tagId?: number | null; members?: number; reread?: Record<string, unknown> | null } = {},
): Partial<ClaudeSemanalDeps> {
  const tagId = opts.tagId === undefined ? 42 : opts.tagId;
  let deleted = false;
  return {
    findTagId: async () => tagId,
    countTagMembers: async () => opts.members ?? 7,
    createBroadcast: async (input) => {
      calls.created.push(input);
      return { id: 9001 };
    },
    getBroadcast: async () => {
      if (deleted) throw new KitApiError("not found", 404, "");
      return (
        opts.reread ?? {
          subscriber_filter: calls.created.at(-1)?.subscriber_filter,
          status: "scheduled",
          send_at: calls.created.at(-1)?.send_at,
          public: false,
        }
      );
    },
    deleteBroadcast: async (id) => {
      calls.deleted.push(id);
      deleted = true;
    },
    resolveKitConfig: () => ({ ok: true, config: { apiKey: "test", baseUrl: "https://kit.invalid" } }) as never,
    sleep: async () => {},
  };
}

describe("publish-claude-semanal-kit com Kit mockado (#14329)", () => {
  let dir: string;
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);

  function setup(config: Record<string, unknown> = BASE_CONFIG, d: ClaudeSemanalDraft = draft()) {
    writeFileSync(join(dir, "platform.config.json"), JSON.stringify({ kit_claude_semanal: config }));
    const p = claudeSemanalPaths(dir, d.week);
    mkdirSync(p.internalDir, { recursive: true });
    writeFileSync(p.draftPath, JSON.stringify(d));
    return p;
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-semanal-14329-"));
    logs.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (mode: Parameters<typeof runClaudeSemanal>[0]["mode"], deps: Partial<ClaudeSemanalDeps>, week = WEEK) =>
    runClaudeSemanal({ rootDir: dir, dataRoot: dir, week, mode, log, now: () => NOW, deps });

  it("tag inexistente no Kit recusa o envio e não cria broadcast", async () => {
    const p = setup();
    const calls: Calls = { created: [], deleted: [] };
    await assert.rejects(run({ kind: "send", force: false }, mockDeps(calls, { tagId: null })), (e: Error) => {
      assert.ok(e instanceof ClaudeSemanalGuardError);
      assert.match(e.message, /não existe no Kit/);
      return true;
    });
    assert.equal(calls.created.length, 0);
    assert.equal(existsSync(p.publishedPath), false, "nenhum registro gravado");
  });

  it("tag VAZIA (0 membros) recusa o envio e não cria broadcast", async () => {
    setup();
    const calls: Calls = { created: [], deleted: [] };
    await assert.rejects(run({ kind: "send", force: false }, mockDeps(calls, { members: 0 })), (e: Error) => {
      assert.ok(e instanceof ClaudeSemanalGuardError);
      assert.match(e.message, /VAZIA/);
      return true;
    });
    assert.equal(calls.created.length, 0);
  });

  it("tag vazia no config recusa antes de qualquer chamada ao Kit", async () => {
    setup({ ...BASE_CONFIG, audience_tag: "" });
    const calls: Calls = { created: [], deleted: [] };
    let looked = false;
    await assert.rejects(
      run({ kind: "send", force: false }, { ...mockDeps(calls), findTagId: async () => ((looked = true), 42) }),
      ClaudeSemanalGuardError,
    );
    assert.equal(looked, false);
    assert.equal(calls.created.length, 0);
  });

  it("envio: payload com public: false, filtro da tag, agendado para domingo 08:00 BRT; registro com os itens", async () => {
    const p = setup();
    const calls: Calls = { created: [], deleted: [] };
    const res = await run({ kind: "send", force: false }, mockDeps(calls));
    assert.equal(res.kind, "enviado");
    assert.equal(calls.created.length, 1);
    const input = calls.created[0];
    assert.equal(input.public, false);
    assert.deepEqual(input.subscriber_filter, [{ all: [{ type: "tag", ids: [42] }] }]);
    assert.equal(input.send_at, "2026-11-29T11:00:00.000Z");
    const rec = JSON.parse(readFileSync(p.publishedPath, "utf8"));
    assert.equal(rec.status, "sent");
    assert.equal(rec.items.length, 10);
    assert.equal(rec.audienceMemberCount, 7);
  });

  it("dedup entre semanas: item enviado numa semana é recusado no rascunho da seguinte", async () => {
    setup();
    await run({ kind: "send", force: false }, mockDeps({ created: [], deleted: [] }));

    const next = draft(10, "261206");
    next.sections[0].items[0] = item(1); // mesma URL já enviada em 261129
    setup(BASE_CONFIG, next);
    const calls: Calls = { created: [], deleted: [] };
    await assert.rejects(
      runClaudeSemanal({
        rootDir: dir,
        dataRoot: dir,
        week: "261206",
        mode: { kind: "send", force: false },
        log,
        now: () => new Date("2026-12-05T15:00:00.000Z"),
        deps: mockDeps(calls),
      }),
      (e: Error) => {
        assert.ok(e instanceof ClaudeSemanalGuardError);
        assert.match(e.message, /já enviado na semana 261129/);
        return true;
      },
    );
    assert.equal(calls.created.length, 0);
  });

  it("dedup na coleta: o collect tira o que já saiu em outra semana", async () => {
    setup();
    await run({ kind: "send", force: false }, mockDeps({ created: [], deleted: [] }));
    setup(BASE_CONFIG, draft(10, "261206"));
    const out = await runClaudeSemanalCollect({
      rootDir: dir,
      dataRoot: dir,
      week: "261206",
      log,
      now: () => new Date("2026-12-05T15:00:00.000Z"),
      deps: {
        fetchFeed: async (o) => ({
          source: o.sourceName,
          method: "rss",
          feed_url: o.url,
          articles: [
            { url: "https://claude.com/blog/item-1", title: "Já saiu", published_at: "2026-12-01T12:00:00Z", summary: "" },
            { url: "https://claude.com/blog/novo", title: "Novo", published_at: "2026-12-02T12:00:00Z", summary: "" },
          ],
        }),
      },
    });
    assert.deepEqual(out.candidates.map((c) => c.url), ["https://claude.com/blog/novo"]);
    assert.deepEqual(out.already_sent.map((c) => c.week), ["261129"]);
    assert.equal(out.volume.kind, "abaixo", "volume baixo pede ampliar a coleta, não pular");
  });

  it("--merge soma ao coletado e, na mesma URL, o texto do merge vence o do feed", async () => {
    setup();
    const p = claudeSemanalPaths(dir, WEEK);
    const feedDeps = {
      fetchFeed: async (o: { url: string; sourceName: string }) => ({
        source: o.sourceName,
        method: "rss" as const,
        feed_url: o.url,
        articles: [{ url: "https://github.com/anthropics/claude-code/releases/tag/v2.1.0", title: "v2.1.0", published_at: "2026-11-25T12:00:00Z", summary: "trunc…" }],
      }),
    };
    await runClaudeSemanalCollect({ rootDir: dir, dataRoot: dir, week: WEEK, log, now: () => NOW, deps: feedDeps });
    const mergePath = join(dir, "merge-14329.json");
    writeFileSync(
      mergePath,
      JSON.stringify([
        { url: "https://github.com/anthropics/claude-code/releases/tag/v2.1.0", title: "v2.1.0", published_at: "2026-11-25T12:00:00Z", summary: "texto completo" },
        { url: "https://www.anthropic.com/news/x", title: "Notícia", published_at: "2026-11-26T12:00:00Z", summary: "" },
      ]),
    );
    const out = await runClaudeSemanalCollect({ rootDir: dir, dataRoot: dir, week: WEEK, mergePath, log, now: () => NOW });
    assert.equal(out.candidates.length, 2);
    assert.equal(out.candidates.find((c) => c.url.includes("releases"))?.summary, "texto completo");
    assert.ok(existsSync(p.candidatesPath));

    // Recoleta sem --merge não apaga o que veio das páginas.
    const again = await runClaudeSemanalCollect({ rootDir: dir, dataRoot: dir, week: WEEK, log, now: () => NOW, deps: feedDeps });
    assert.deepEqual(again.candidates.map((c) => c.url).sort(), out.candidates.map((c) => c.url).sort());
    assert.equal(again.candidates.find((c) => c.url.includes("releases"))?.summary, "texto completo");
  });

  it("semana já enviada responde ja-enviado sem criar outro broadcast", async () => {
    setup();
    await run({ kind: "send", force: false }, mockDeps({ created: [], deleted: [] }));
    const calls: Calls = { created: [], deleted: [] };
    const res = await run({ kind: "send", force: false }, mockDeps(calls));
    assert.equal(res.kind, "ja-enviado");
    assert.equal(calls.created.length, 0);
  });

  it("releitura com public: true cancela o broadcast (exclusão conferida)", async () => {
    const p = setup();
    const calls: Calls = { created: [], deleted: [] };
    const deps = mockDeps(calls);
    const baseGet = deps.getBroadcast!;
    let first = true;
    deps.getBroadcast = async (id, c) => {
      if (first) {
        first = false;
        return { subscriber_filter: calls.created[0].subscriber_filter, status: "scheduled", send_at: calls.created[0].send_at, public: true };
      }
      return baseGet(id, c);
    };
    await assert.rejects(run({ kind: "send", force: false }, deps), (e: Error) => {
      assert.ok(e instanceof ClaudeSemanalIncidentError);
      assert.equal((e as ClaudeSemanalIncidentError).cancelled, true);
      return true;
    });
    assert.deepEqual(calls.deleted, [9001]);
    assert.equal(existsSync(p.publishedPath), false, "registro removido: nada saiu");
  });

  it("registro pending (tentativa interrompida) bloqueia o reenvio sem --force", async () => {
    const p = setup();
    writeFileSync(p.publishedPath, JSON.stringify({ status: "pending", week: WEEK, attemptedAt: "x" }));
    const calls: Calls = { created: [], deleted: [] };
    await assert.rejects(run({ kind: "send", force: false }, mockDeps(calls)), ClaudeSemanalIncidentError);
    assert.equal(calls.created.length, 0);
  });

  it("dry-run nunca chama o Kit e grava a prévia", async () => {
    const p = setup();
    const res = await run(
      { kind: "dry-run", checkAudience: false },
      {
        findTagId: async () => assert.fail("dry-run chamou o Kit"),
        createBroadcast: async () => assert.fail("dry-run criou broadcast"),
        resolveKitConfig: () => assert.fail("dry-run resolveu a config do Kit"),
      },
    );
    assert.equal(res.kind, "dry-run");
    if (res.kind === "dry-run") assert.deepEqual(res.problems, []);
    assert.ok(existsSync(p.previewHtmlPath));
    assert.ok(existsSync(p.previewTextPath));
  });

  it("--check-audience devolve a contagem da tag e recusa tag vazia", async () => {
    setup();
    const ok = await run({ kind: "dry-run", checkAudience: true }, mockDeps({ created: [], deleted: [] }, { members: 3 }));
    assert.equal(ok.kind === "dry-run" && ok.audienceMemberCount, 3);
    await assert.rejects(
      run({ kind: "dry-run", checkAudience: true }, mockDeps({ created: [], deleted: [] }, { members: 0 })),
      ClaudeSemanalGuardError,
    );
  });
});

describe("payload e releitura puros (#14329)", () => {
  it("buildClaudeSemanalBroadcastInput sempre public: false", () => {
    const d = draft();
    const email = renderClaudeSemanalEmail(d, resolveClaudeSemanalWeek(WEEK, 0), { previewText: null, footerNote: null });
    const input = buildClaudeSemanalBroadcastInput(email, WEEK, { tagName: "t", tagId: 5, memberCount: 2 } as never, "2026-11-29T11:00:00.000Z");
    assert.equal(input.public, false);
    assert.deepEqual(input.subscriber_filter, [{ all: [{ type: "tag", ids: [5] }] }]);
  });

  it("releitura: rascunho (sem agendamento) não confirma; filtro diferente diverge", () => {
    const filter = [{ all: [{ type: "tag", ids: [5] }] }];
    assert.equal(verifyClaudeSemanalReread({ subscriber_filter: filter, status: "draft", send_at: null }, 5, "2026-11-29T11:00:00Z").verified, null);
    assert.equal(verifyClaudeSemanalReread({ subscriber_filter: [], status: "scheduled", send_at: "2026-11-29T11:00:00Z" }, 5, "2026-11-29T11:00:00Z").verified, false);
    assert.equal(
      verifyClaudeSemanalReread({ subscriber_filter: filter, status: "scheduled", send_at: "2026-11-29T11:00:00Z", public: false }, 5, "2026-11-29T11:00:00Z").verified,
      true,
    );
  });
});
