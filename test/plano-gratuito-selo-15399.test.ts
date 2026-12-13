/**
 * test/plano-gratuito-selo-15399.test.ts (#15399, #15397, #15386)
 *
 *   - #15399: no lugar de "Plano gratuito: não", o selo lista os planos em que
 *     o recurso vale ("Planos: Pro, Max, Ultra e Team"), no Claude em Dia e no
 *     Atualiza AI. Cada plano tem de estar escrito no trecho; selo "não" sem a
 *     lista é recusado nos dois e-mails ("paid plans" sem nomes fica sem selo).
 *     O Manual de Bolso segue com "Plano gratuito: não".
 *   - #15397: "all Claude plans" (uma palavra de marca entre all e plans)
 *     sustenta "sim"; "all paid Claude plans" e "all Pro users" não.
 *   - #15386: "de graça" e "sem custo" contam como menção ao plano gratuito
 *     (caso real: Muse, Stack 26w50); "sem custo adicional" não.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatPlanoGratuitoSelo,
  guideSeloProblems,
  parsePlanoGratuitoSelo,
  planoGratuitoSeloProblems,
  planosOrdenados,
  trechoIncluiPlanoGratuito,
} from "../scripts/lib/plano-gratuito-selo.ts";
import {
  candidateSourceTextIndex,
  claudeSemanalDraftProblems,
  isOfficialClaudeUrl,
  parseClaudeSemanalDraft,
  renderClaudeSemanalEmail,
  resolveClaudeSemanalWeek,
} from "../scripts/lib/claude-semanal.ts";
import { applyStackCopy, parseStackCopy } from "../scripts/lib/circle-stack-copy.ts";
import { renderCircleStackPost, type CircleStackItem, type CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import { parseStoredCircleStackSelection } from "../scripts/publish-circle-stack.ts";

const check = (sourceTexts: string[], exigePlanos = false) => ({
  url: "https://claude.com/blog/x",
  isOfficialUrl: isOfficialClaudeUrl,
  sourceTexts,
  where: "item",
  exigePlanos,
});

describe("#15399: lista de planos no lugar de 'Plano gratuito: não'", () => {
  it("formato: plural, singular, ordem de preço e nome canônico", () => {
    assert.equal(formatPlanoGratuitoSelo("nao", ["Team", "Max", "Pro", "Ultra"]), "Planos: Pro, Max, Ultra e Team");
    assert.equal(formatPlanoGratuitoSelo("nao", ["enterprise", "Teams"]), "Planos: Team e Enterprise");
    assert.equal(formatPlanoGratuitoSelo("nao", ["Enterprise"]), "Plano: Enterprise");
    assert.equal(formatPlanoGratuitoSelo("nao"), "Plano gratuito: não", "sem lista = forma antiga (Manual de Bolso)");
    assert.equal(formatPlanoGratuitoSelo("sim", ["Pro"]), "Plano gratuito: sim", "'sim' continua igual");
    assert.deepEqual(planosOrdenados(["Max", "Pro", "Max", "Inexistente"]), ["Pro", "Max"]);
  });

  it("parse: planos é lista de textos; forma errada é erro", () => {
    const ok = parsePlanoGratuitoSelo({ valor: "nao", trecho: "x", planos: [" Pro ", "Max", ""] });
    assert.deepEqual(ok.kind === "ok" ? ok.selo.planos : null, ["Pro", "Max"]);
    assert.equal(parsePlanoGratuitoSelo({ valor: "nao", trecho: "x", planos: "Pro" }).kind, "erro");
    assert.equal(parsePlanoGratuitoSelo({ valor: "nao", trecho: "x", planos: [1] }).kind, "erro");
  });

  it("cada plano listado tem de estar no trecho; nome desconhecido é recusado", () => {
    const t = "Available for Pro, Max, Ultra and Team plans";
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: t, planos: ["Pro", "Max", "Ultra", "Team"] }, check([t], true)), []);
    const inventado = planoGratuitoSeloProblems({ valor: "nao", trecho: t, planos: ["Pro", "Enterprise"] }, check([t], true));
    assert.ok(inventado.some((p) => /"Enterprise" não está escrito no trecho/.test(p)), inventado.join("\n"));
    const desconhecido = planoGratuitoSeloProblems({ valor: "nao", trecho: t, planos: ["Gold"] }, check([t], true));
    assert.ok(desconhecido.some((p) => /fora da lista conhecida/.test(p)));
    // "Teams" no trecho sustenta "Team"; "plano pro" em minúscula também.
    const teams = "Disponível para Teams e Enterprise";
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: teams, planos: ["Team", "Enterprise"] }, check([teams], true)), []);
    const pro = "Recurso exclusivo do plano pro e do plano max";
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: pro, planos: ["Pro", "Max"] }, check([pro], true)), []);
  });

  it("canal que exige a lista recusa 'não' sem planos ('paid plans' sem nomes fica sem selo); o Manual de Bolso também, desde o #15501", () => {
    const t = "This feature is available on paid plans";
    const exigido = planoGratuitoSeloProblems({ valor: "nao", trecho: t }, check([t], true));
    assert.ok(exigido.some((p) => /sem a lista de planos/.test(p)), exigido.join("\n"));
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: t }, check([t], false)), []);
    const fonte = '\nFonte: https://support.claude.com/x — "Projects are available for Pro and Max users"\n';
    assert.match(guideSeloProblems("Plano gratuito: não" + fonte, () => true).join("\n"), /não é mais o formato do guia/);
    assert.deepEqual(guideSeloProblems("Planos: Pro e Max" + fonte, () => true), []);
  });

  it("'sim' com lista de planos é recusado", () => {
    const t = "Available on Free, Pro and Max plans";
    assert.ok(planoGratuitoSeloProblems({ valor: "sim", trecho: t, planos: ["Pro"] }, check([t], true)).some((p) => /lista só vale/.test(p)));
  });
});

// ── Claude em Dia ─────────────────────────────────────────────────────────

const WEEK = "261129";
const URL1 = "https://claude.com/blog/tag";
const TAG_TRECHO = "Claude Tag is available on Team and Enterprise plans";
const item = (over: Record<string, unknown> = {}) => ({
  title: "Claude Tag chega ao Slack",
  resumo: "O Claude responde nas conversas do Slack.",
  como_usar: "Marque o Claude numa conversa do Slack.",
  url: URL1,
  ...over,
});
const rawDraft = (it: Record<string, unknown>) => ({
  week: WEEK,
  subject: "Claude no Slack",
  intro: "A semana trouxe o Claude no Slack.",
  sections: [{ id: "lancamentos", items: [it] }],
});
const candidates = [{ url: URL1, title: "Claude Tag", summary: `Claude joins Slack threads. ${TAG_TRECHO}.` }];
const problems = (it: Record<string, unknown>) =>
  claudeSemanalDraftProblems(parseClaudeSemanalDraft(rawDraft(it), WEEK), {
    sent: new Map(),
    candidateSources: candidateSourceTextIndex(candidates),
  });

describe("#15399: Claude em Dia", () => {
  it("'não' com planos passa e o e-mail mostra os planos, nunca 'Plano gratuito: não'", () => {
    const it0 = item({ plano_gratuito: { valor: "nao", trecho: TAG_TRECHO, planos: ["Enterprise", "Team"] } });
    assert.deepEqual(problems(it0), []);
    const email = renderClaudeSemanalEmail(parseClaudeSemanalDraft(rawDraft(it0), WEEK), resolveClaudeSemanalWeek(WEEK, 0), {
      previewText: null,
      footerNote: null,
    });
    assert.match(email.html, /<strong>Planos:<\/strong> Team e Enterprise/);
    assert.match(email.text, /Como usar: .*\nPlanos: Team e Enterprise/);
    assert.doesNotMatch(email.html + email.text, /Plano gratuito/);
  });

  it("'não' sem planos é recusado no lint", () => {
    assert.ok(problems(item({ plano_gratuito: { valor: "nao", trecho: TAG_TRECHO } })).some((p) => /sem a lista de planos/.test(p)));
  });
});

// ── Atualiza AI (Stack) ───────────────────────────────────────────────────

const OFFICIAL_URL = "https://www.anthropic.com/news/claude-duet";
const DUET_BODY = "O Claude Duet chega aos planos Pro, Max, Ultra e Team.";
const stackItem = (over: Partial<CircleStackItem>): CircleStackItem => ({
  editionDate: "261020", url: "https://ex.com/x", title: "Título", body: "Corpo.", why: "", ...over,
});
const stackSel = (): CircleStackSelection => ({
  cycle: "26w44",
  contentWindow: ["261019", "261020"],
  destaques: [stackItem({ url: "https://www.anthropic.com/news/x", title: "Anthropic lança X", body: "A Anthropic lançou o X.", why: "Importa." })],
  lancamentos: [stackItem({ url: OFFICIAL_URL, title: "Claude Duet", body: DUET_BODY })],
  useMelhor: [],
  radar: [],
  weeklyEditions: [],
});
const copyWith = (extra: Record<string, unknown>) =>
  JSON.stringify({ cycle: "26w44", opening: "O Duet chegou.", notes: [{ url: OFFICIAL_URL, stackNote: "Dois agentes no mesmo chat.", ...extra }] });

describe("#15399: Atualiza AI", () => {
  const trecho = "chega aos planos Pro, Max, Ultra e Team";
  it("'não' com planos passa e o post mostra os planos", () => {
    const { copy, problems: p } = parseStackCopy(copyWith({ planoGratuito: { valor: "nao", trecho, planos: ["Team", "Pro", "Max", "Ultra"] } }), stackSel());
    assert.deepEqual(p, []);
    const post = renderCircleStackPost(applyStackCopy(stackSel(), copy!)).markdown;
    assert.match(post, /Dois agentes no mesmo chat\. Planos: Pro, Max, Ultra e Team\./);
    assert.doesNotMatch(post, /Plano gratuito/);
  });

  it("'não' sem planos é recusado na cópia e na seleção editada à mão", () => {
    const r = parseStackCopy(copyWith({ planoGratuito: { valor: "nao", trecho } }), stackSel());
    assert.ok(r.problems.some((x) => /sem a lista de planos/.test(x)), r.problems.join("\n"));
    const raw = JSON.stringify({ ...stackSel(), lancamentos: [{ ...stackSel().lancamentos[0], planoGratuito: { valor: "nao", trecho } }] });
    assert.throws(() => parseStoredCircleStackSelection(raw, "/x.json", "26w44"), /sem a lista de planos/);
  });
});

// ── #15397 e #15386: o que sustenta "sim" ─────────────────────────────────

describe("#15397: 'all Claude plans' sustenta 'sim'", () => {
  const qb = "Intuit QuickBooks in Claude is available today in the U.S. on all Claude plans.";
  it("frase real do QuickBooks passa como 'sim'", () => {
    assert.equal(trechoIncluiPlanoGratuito(qb), true);
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "sim", trecho: qb }, check([qb])), []);
    assert.equal(trechoIncluiPlanoGratuito("Disponível em todos os planos do Claude."), true);
    assert.equal(trechoIncluiPlanoGratuito("Available to every Claude user."), true);
  });
  it("'all paid Claude plans', 'all Pro users' e 'every Enterprise plan' não sustentam 'sim'", () => {
    for (const t of ["Available on all paid Claude plans.", "Available to all Pro users.", "Included in every Enterprise plan.", "Available on all Claude paid plans."]) {
      assert.equal(trechoIncluiPlanoGratuito(t), false, t);
      assert.ok(planoGratuitoSeloProblems({ valor: "sim", trecho: t }, check([t])).length > 0, t);
    }
  });
});

describe("#15386: 'de graça' e 'sem custo' mencionam o plano gratuito", () => {
  const muse = "de graça e com assinatura opcional para quem quiser mais uso";
  it("trecho real do Muse (Stack 26w50) passa como 'sim'", () => {
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "sim", trecho: muse }, check([`O Muse sai ${muse}.`])), []);
  });
  it("'sem custo', 'gratuita' passam; 'sem custo adicional' e 'não é de graça' não", () => {
    assert.equal(trechoIncluiPlanoGratuito("O recurso fica disponível sem custo para todos"), true);
    assert.equal(trechoIncluiPlanoGratuito("A ferramenta é gratuita para qualquer conta"), true);
    assert.equal(trechoIncluiPlanoGratuito("Assinantes Pro usam sem custo adicional"), false);
    assert.equal(trechoIncluiPlanoGratuito("O recurso não é de graça"), false);
  });
  it("teste do pago em português não conta como plano gratuito (#15409)", () => {
    assert.equal(trechoIncluiPlanoGratuito("Disponível de graça por 30 dias no plano Pro"), false);
    assert.equal(trechoIncluiPlanoGratuito("Assinantes Pro testam sem custo no primeiro mês"), false);
    assert.equal(trechoIncluiPlanoGratuito("A ferramenta é de graça para qualquer conta"), true);
  });
});
