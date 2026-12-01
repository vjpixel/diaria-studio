/**
 * test/plano-gratuito-selo-14538.test.ts (#14538, #14544)
 *
 * Selo "Plano gratuito: sim/não" nos três formatos das recompensas de apoio:
 *   - miolo (`scripts/lib/plano-gratuito-selo.ts`): selo sem fonte, trecho fora
 *     da fonte, fonte não oficial e trecho na direção errada são recusados;
 *   - Claude em Dia (`claude-semanal.ts`): campo `plano_gratuito` no rascunho,
 *     conferido contra título e resumo do candidato, e o render do e-mail;
 *   - Atualiza AI (`circle-stack-copy.ts`, `circle-stack-render.ts`,
 *     `publish-circle-stack.ts`): campo `planoGratuito` na nota, aplicado na
 *     seleção, recusado na leitura da seleção quando posto à mão sem fonte;
 *   - Manual de Bolso (`check-plano-gratuito-selo.ts`): linha do selo sem link
 *     oficial ao lado é recusada.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatPlanoGratuitoSelo,
  guideSeloProblems,
  hasPlanoGratuitoSeloLiteral,
  parsePlanoGratuitoSelo,
  planoGratuitoSeloProblems,
} from "../scripts/lib/plano-gratuito-selo.ts";
import { isPlanoGratuitoSourceUrl } from "../scripts/lib/plano-gratuito-fontes.ts";
import {
  ClaudeSemanalGuardError,
  candidateSourceTextIndex,
  claudeSemanalDraftProblems,
  isOfficialClaudeUrl,
  parseClaudeSemanalDraft,
  renderClaudeSemanalEmail,
  resolveClaudeSemanalWeek,
} from "../scripts/lib/claude-semanal.ts";
import { applyStackCopy, buildStackWriterInput, parseStackCopy } from "../scripts/lib/circle-stack-copy.ts";
import { renderCircleStackPost, type CircleStackItem, type CircleStackSelection } from "../scripts/lib/circle-stack-render.ts";
import { parseStoredCircleStackSelection } from "../scripts/publish-circle-stack.ts";
import { main as checkGuideMain } from "../scripts/check-plano-gratuito-selo.ts";

const FREE_TRECHO = "Available on Free, Pro, Max and Ultra plans";
const PAID_TRECHO = "Available for Pro and Max users";

describe("miolo do selo (#14538)", () => {
  const check = (sourceTexts: string[], url = "https://claude.com/blog/x") => ({
    url,
    isOfficialUrl: isOfficialClaudeUrl,
    sourceTexts,
    where: "item",
  });

  it("formato fixo e curto", () => {
    assert.equal(formatPlanoGratuitoSelo("sim"), "Plano gratuito: sim");
    assert.equal(formatPlanoGratuitoSelo("nao"), "Plano gratuito: não");
  });

  it("parse: ausente = sem selo; valor fora de sim/não é erro; 'não' com til vale", () => {
    assert.deepEqual(parsePlanoGratuitoSelo(undefined), { selo: null, error: null });
    assert.match(parsePlanoGratuitoSelo({ valor: "talvez", trecho: "x" }).error ?? "", /inválido/);
    assert.equal(parsePlanoGratuitoSelo({ valor: "não", trecho: PAID_TRECHO }).selo?.valor, "nao");
    assert.equal(parsePlanoGratuitoSelo({ valor: "sim" }).selo?.trecho, "", "trecho ausente vira vazio e é recusado depois");
  });

  it("selo sem fonte é recusado", () => {
    const p = planoGratuitoSeloProblems({ valor: "sim", trecho: "" }, check([FREE_TRECHO]));
    assert.equal(p.length, 1);
    assert.match(p[0], /sem fonte/);
  });

  it("trecho literal da fonte passa; trecho que não está na fonte é suposição", () => {
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "sim", trecho: FREE_TRECHO }, check([`New feature. ${FREE_TRECHO}.`])), []);
    // Aspas e espaços tipográficos não atrapalham a busca literal.
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "sim", trecho: "available  on free, pro" }, check([FREE_TRECHO])), []);
    const p = planoGratuitoSeloProblems({ valor: "sim", trecho: "Disponível em todos os planos" }, check(["Novo recurso no app."]));
    assert.ok(p.some((x) => /não está na fonte/.test(x)), p.join("\n"));
  });

  it("sem texto da fonte para conferir, o selo é recusado", () => {
    const p = planoGratuitoSeloProblems({ valor: "sim", trecho: FREE_TRECHO }, check([]));
    assert.ok(p.some((x) => /sem fonte verificável/.test(x)));
  });

  it("fonte não oficial barra o selo", () => {
    const p = planoGratuitoSeloProblems({ valor: "sim", trecho: FREE_TRECHO }, check([FREE_TRECHO], "https://techcrunch.com/claude"));
    assert.ok(p.some((x) => /sem fonte oficial/.test(x)));
  });

  it("trecho na direção errada: 'sim' sem gratuito, 'sim' que exclui o gratuito, 'não' sem plano pago", () => {
    assert.ok(planoGratuitoSeloProblems({ valor: "sim", trecho: PAID_TRECHO }, check([PAID_TRECHO])).some((x) => /não menciona o plano gratuito/.test(x)));
    const neg = "This feature is not available on the Free plan";
    assert.ok(planoGratuitoSeloProblems({ valor: "sim", trecho: neg }, check([neg])).some((x) => /exclui o plano gratuito/.test(x)));
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: neg }, check([neg])).filter((x) => /plano pago/.test(x)), [
      `item: "Plano gratuito: não" com trecho que não menciona plano pago ("${neg}")`,
    ]);
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "nao", trecho: PAID_TRECHO }, check([PAID_TRECHO])), []);
    // "no plano gratuito" (português) não é negação.
    const pt = "O recurso chega também no plano gratuito";
    assert.deepEqual(planoGratuitoSeloProblems({ valor: "sim", trecho: pt }, check([pt])), []);
  });

  it("'Plano gratuito:' escrito à mão no texto é detectado", () => {
    assert.equal(hasPlanoGratuitoSeloLiteral("Funciona. Plano gratuito: sim"), true);
    assert.equal(hasPlanoGratuitoSeloLiteral("Vale também para o plano gratuito."), false);
  });
});

// ── Claude em Dia ─────────────────────────────────────────────────────────

const WEEK = "261129";
const URL1 = "https://claude.com/blog/memoria";
const baseItem = (over: Record<string, unknown> = {}) => ({
  title: "Memória chega aos projetos",
  resumo: "Os projetos guardam o contexto entre conversas.",
  como_usar: "No app, abra um projeto e ative a memória.",
  url: URL1,
  ...over,
});
const rawDraft = (it: Record<string, unknown>) => ({
  week: WEEK,
  subject: "Claude ganha memória nos projetos",
  intro: "A semana trouxe memória nos projetos.",
  sections: [{ id: "lancamentos", items: [it] }],
});
const candidates = [{ url: URL1, title: "Memory in Projects", summary: `Projects now remember context. ${FREE_TRECHO}.` }];

describe("Claude em Dia: selo no rascunho (#14538)", () => {
  const problems = (it: Record<string, unknown>) =>
    claudeSemanalDraftProblems(parseClaudeSemanalDraft(rawDraft(it), WEEK), {
      sent: new Map(),
      candidateSources: candidateSourceTextIndex(candidates),
    });

  it("selo com trecho literal do candidato passa e sai no e-mail", () => {
    const d = parseClaudeSemanalDraft(rawDraft(baseItem({ plano_gratuito: { valor: "sim", trecho: FREE_TRECHO } })), WEEK);
    assert.deepEqual(problems(baseItem({ plano_gratuito: { valor: "sim", trecho: FREE_TRECHO } })), []);
    const email = renderClaudeSemanalEmail(d, resolveClaudeSemanalWeek(WEEK, 0), { previewText: null, footerNote: null });
    assert.match(email.html, /<strong>Plano gratuito:<\/strong> sim/);
    assert.match(email.text, /Como usar: .*\nPlano gratuito: sim/);
  });

  it("item sem o campo não leva selo (ausência não é 'não')", () => {
    const d = parseClaudeSemanalDraft(rawDraft(baseItem()), WEEK);
    assert.doesNotMatch(renderClaudeSemanalEmail(d, resolveClaudeSemanalWeek(WEEK, 0), { previewText: null, footerNote: null }).html, /Plano gratuito/);
  });

  it("lint barra selo sem fonte e selo com trecho que não está no candidato", () => {
    assert.ok(problems(baseItem({ plano_gratuito: { valor: "sim" } })).some((p) => /sem fonte/.test(p)));
    assert.ok(
      problems(baseItem({ plano_gratuito: { valor: "sim", trecho: "Available to everyone on the Free plan" } })).some((p) => /não está na fonte/.test(p)),
    );
  });

  it("selo escrito no resumo ou no como usar é recusado", () => {
    assert.ok(problems(baseItem({ resumo: "Memória nos projetos. Plano gratuito: sim." })).some((p) => /escrito no texto/.test(p)));
    assert.ok(problems(baseItem({ como_usar: "Plano gratuito: não. Abra um projeto." })).some((p) => /como usar.*escrito no texto/.test(p)));
  });

  it("valor inválido quebra o parse (rascunho quebrado nunca vira e-mail)", () => {
    assert.throws(
      () => parseClaudeSemanalDraft(rawDraft(baseItem({ plano_gratuito: { valor: "talvez", trecho: FREE_TRECHO } })), WEEK),
      (e: unknown) => e instanceof ClaudeSemanalGuardError && /plano_gratuito/.test((e as Error).message),
    );
  });
});

// ── Atualiza AI (Stack) ───────────────────────────────────────────────────

const N8N_URL = "https://blog.n8n.io/n8n-2";
const N8N_BODY = "O n8n lançou a versão 2, disponível em todos os planos, inclusive o gratuito.";
const stackItem = (over: Partial<CircleStackItem>): CircleStackItem => ({
  editionDate: "261020", url: "https://ex.com/x", title: "Título", body: "Corpo.", why: "", ...over,
});
const stackSel = (): CircleStackSelection => ({
  cycle: "26w44",
  contentWindow: ["261019", "261020"],
  destaques: [stackItem({ url: "https://www.anthropic.com/news/x", title: "Anthropic lança X", body: "A Anthropic lançou o X.", why: "Importa." })],
  lancamentos: [stackItem({ url: N8N_URL, title: "n8n 2.0 sai com agentes", body: N8N_BODY })],
  useMelhor: [],
  radar: [stackItem({ url: "https://news.example.com/estudo", title: "Estudo mede uso de IA", body: "Um estudo, inclusive no plano gratuito." })],
  weeklyEditions: [],
});
const copyWith = (n8nExtra: Record<string, unknown> = {}, radarExtra: Record<string, unknown> = {}) =>
  JSON.stringify({
    cycle: "26w44",
    opening: "O n8n ganhou agentes nativos.",
    notes: [
      { url: N8N_URL, stackNote: "Dá para montar o agente direto no fluxo.", ...n8nExtra },
      { url: "https://news.example.com/estudo", stackNote: "O número ajuda a calibrar a promessa.", ...radarExtra },
    ],
  });

describe("Atualiza AI: selo na nota do item (#14538)", () => {
  it("insumo do agente diz se o item tem fonte oficial", () => {
    const input = buildStackWriterInput(stackSel(), "/c.json");
    assert.equal(input.items.find((i) => i.url === N8N_URL)?.officialSource, true);
    assert.equal(input.items.find((i) => i.url.includes("news.example"))?.officialSource, false);
  });

  it("selo com trecho do item oficial é aplicado e sai no post (e no e-mail, que usa o mesmo render)", () => {
    const trecho = "disponível em todos os planos, inclusive o gratuito";
    const { copy, problems } = parseStackCopy(copyWith({ planoGratuito: { valor: "sim", trecho } }), stackSel());
    assert.deepEqual(problems, []);
    const applied = applyStackCopy(stackSel(), copy!);
    assert.deepEqual(applied.lancamentos[0].planoGratuito, { valor: "sim", trecho });
    const post = renderCircleStackPost(applied).markdown;
    assert.match(post, /Dá para montar o agente direto no fluxo\. Plano gratuito: sim\./);
    assert.doesNotMatch(post.split("Estudo mede uso de IA")[1] ?? "", /Plano gratuito/);
  });

  it("selo sem fonte, fora do texto do item ou em item não oficial é recusado", () => {
    const semFonte = parseStackCopy(copyWith({ planoGratuito: { valor: "sim" } }), stackSel());
    assert.ok(semFonte.problems.some((p) => /sem fonte/.test(p)), semFonte.problems.join("\n"));
    const fora = parseStackCopy(copyWith({ planoGratuito: { valor: "sim", trecho: "grátis para sempre em todos os planos" } }), stackSel());
    assert.ok(fora.problems.some((p) => /não está na fonte/.test(p)));
    const naoOficial = parseStackCopy(copyWith({}, { planoGratuito: { valor: "sim", trecho: "inclusive no plano gratuito" } }), stackSel());
    assert.ok(naoOficial.problems.some((p) => /sem fonte oficial/.test(p)));
  });

  it("'Plano gratuito:' escrito na descrição é recusado", () => {
    const r = parseStackCopy(copyWith({ stackNote: "Agentes no fluxo. Plano gratuito: sim." }), stackSel());
    assert.ok(r.problems.some((p) => /escrito na descrição/.test(p)));
  });

  it("nova cópia sem selo tira o selo da rodada anterior", () => {
    const comSelo: CircleStackSelection = {
      ...stackSel(),
      lancamentos: [{ ...stackSel().lancamentos[0], planoGratuito: { valor: "sim", trecho: "inclusive o gratuito" } }],
    };
    const { copy } = parseStackCopy(copyWith(), comSelo);
    assert.equal(applyStackCopy(comSelo, copy!).lancamentos[0].planoGratuito, undefined);
  });

  it("seleção editada à mão com selo sem fonte é recusada antes do envio", () => {
    const raw = (selo: unknown) =>
      JSON.stringify({ ...stackSel(), lancamentos: [{ ...stackSel().lancamentos[0], planoGratuito: selo }] });
    assert.throws(() => parseStoredCircleStackSelection(raw({ valor: "sim" }), "/x.json", "26w44"), /sem fonte/);
    assert.doesNotThrow(() =>
      parseStoredCircleStackSelection(raw({ valor: "sim", trecho: "em todos os planos, inclusive o gratuito" }), "/x.json", "26w44"),
    );
  });
});

// ── Manual de Bolso ───────────────────────────────────────────────────────

describe("Manual de Bolso: lint do guia (#14538)", () => {
  it("selo com link oficial na mesma linha ou na linha Fonte passa", () => {
    assert.deepEqual(guideSeloProblems("# Guia\n\nPlano gratuito: sim (fonte: https://claude.com/pricing)\n", isPlanoGratuitoSourceUrl), []);
    assert.deepEqual(guideSeloProblems("Plano gratuito: não\nFonte: https://support.claude.com/en/articles/1\n", isPlanoGratuitoSourceUrl), []);
  });

  it("selo sem link, ou com link não oficial, é recusado", () => {
    assert.match(guideSeloProblems("Plano gratuito: sim\n\nTexto do guia.", isPlanoGratuitoSourceUrl)[0], /sem fonte/);
    assert.match(guideSeloProblems("Plano gratuito: sim (fonte: https://techcrunch.com/x)", isPlanoGratuitoSourceUrl)[0], /não é oficial/);
  });

  it("CLI sai 1 com selo sem fonte e 0 com fonte oficial", () => {
    const dir = mkdtempSync(join(tmpdir(), "selo-guia-"));
    const bad = join(dir, "bad.md");
    const good = join(dir, "good.md");
    writeFileSync(bad, "# Guia\nPlano gratuito: sim\n");
    writeFileSync(good, "# Guia\nPlano gratuito: sim (fonte: https://claude.com/pricing)\n");
    const err = console.error;
    const log = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      assert.equal(checkGuideMain(["--file", bad]), 1);
      assert.equal(checkGuideMain(["--file", good]), 0);
      assert.equal(checkGuideMain([]), 2);
    } finally {
      console.error = err;
      console.log = log;
    }
  });
});
