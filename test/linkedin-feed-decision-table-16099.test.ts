/**
 * #16099 — terceira passada na conferência do post de feed do LinkedIn semanal (follow-up #16094, #16091).
 * Em vez de remendar caso a caso, o comportamento sai de UMA tabela de decisão (colada no corpo da PR e no
 * docstring de `auditFeedPostMention`) e os testes a percorrem de forma parametrizada:
 *
 *   1. auditor: origem (diálogo x post publicado) x campo (é o post / outro campo) x texto completo x
 *      divergência x veredito da menção  ->  status, ok, textComplete;
 *   2. trava do `--record`: JSON da conferência x flags (--published-direct, --accept-text-differs,
 *      --mention-visual-ok)  ->  grava ou recusa;
 *   3. CLI `--record` de ponta a ponta nos casos novos (post publicado mais curto);
 *   4. limpeza dos rótulos de expandir/recolher e "#" separado por quebra de linha.
 *
 * SUPOSIÇÃO declarada: o formato real do DOM do LinkedIn (como o "…ver mais" é renderizado, se a hashtag vira
 * "hashtag#IA") não foi capturado; as formas abaixo vêm da lista da issue. Só arquivos temporários.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  FEED_MENTION_DOM_SNIPPET,
  auditFeedPostMention,
  buildPublishedPostSnippet,
  cleanFeedDiffText,
  feedTextDiff,
  FEED_TEXT_SIMILAR_DICE,
  type FeedMentionDom,
  type FeedMentionOrigin,
  type FeedMentionTarget,
} from "../scripts/lib/linkedin-feed-mention-audit.ts";
import { FEED_POST_MENTION_REL, checkLinkedinArticleMentionGate } from "../scripts/lib/linkedin-article-mention-gate.ts";
import { parseDomJson, runMentionAudit } from "../scripts/weekly-feed-post-mention-audit.ts";
import { feedPostPath } from "../scripts/lib/weekly-feed-post-review.ts";

const TARGET: FeedMentionTarget = { name: "diar.ia.br", urn: "urn:li:organization:110742958" };
const P1 = "Dos 21 grupos de IA que acompanhei esta semana, só três viraram notícia de verdade.";
const P2 = "No artigo, tem o que cada uma delas muda no seu trabalho, escrito na @diar.ia.br para quem não tem tempo de ler tudo.";
const P3 = "Leia o artigo completo e me diga qual delas mais te surpreendeu.";
const REVISADO = [P1, P2, P3].join("\n\n");
const RENDER = (t: string) => t.replace("@diar.ia.br", "diar.ia.br");
const OK_TEXT = RENDER(REVISADO);
const COMPANY = [{ text: "diar.ia.br", base: "https://www.linkedin.com/company/diar.ia.br/" }];
const SITE = [{ text: "diar.ia.br", base: "https://diar.ia.br/" }];
const ANTIGO = [
  "De 21 grupos de IA que acompanhei esta semana, só três viraram notícia de verdade:",
  "- o que cada uma delas muda no seu trabalho",
  "- escrito na diar.ia.br para quem não tem tempo de ler tudo",
  "Tem também um guia prático. Leia o artigo completo e me diga qual delas mais te surpreendeu.",
].join("\n");
// mesmo comprimento do revisado, mantendo o início da linha mais longa (trecho distintivo presente)
const REESCRITO_COM_TRECHO = [
  "Resumo rápido da semana com três notícias que você precisa conhecer hoje.",
  "No artigo, tem o que cada uma delas muda numa empresa pequena, num banco grande e num hospital, com exemplos reais da diar.ia.br para ler com calma depois do almoço.",
  "Conte nos comentários qual das três foi a sua preferida e por que escolheu essa.",
].join("\n\n");
// quase todo reescrito, sem o trecho da linha mais longa
const REESCRITO_SEM_TRECHO =
  "Resumo do que rolou nos grupos de IA: três notícias merecem a sua atenção e estão explicadas passo a passo no artigo da diar.ia.br, sem pressa e sem jargão para ninguém.";

const audit = (text: string, origin: FeedMentionOrigin, anchors: FeedMentionDom["anchors"] = COMPANY, source = REVISADO) =>
  auditFeedPostMention({ sourceText: source, dom: { text, anchors, origin } as FeedMentionDom, target: TARGET });

// ---------------------------------------------------------------------------
// 1. Auditor: tabela de decisão
// ---------------------------------------------------------------------------
interface AuditRow {
  nome: string;
  text: string;
  anchors?: FeedMentionDom["anchors"];
  source?: string;
  dialog: { status: string; ok: boolean; textComplete?: boolean };
  published: { status: string; ok: boolean; textComplete?: boolean };
}
const same = (v: { status: string; ok: boolean; textComplete?: boolean }) => ({ dialog: v, published: v });

const AUDIT_ROWS: AuditRow[] = [
  // linha 0: texto revisado sem "@nome" (fora do domínio da comparação, #16093 nota)
  { nome: "0: texto revisado sem @nome", source: "sem menção", text: "sem menção", ...same({ status: "not-needed", ok: true }) },
  // linha 1: outro campo / página inteira
  { nome: "1: outro campo do diálogo", text: "Adicione um comentário", ...same({ status: "wrong-field", ok: false, textComplete: false }) },
  { nome: "1: corpo do artigo grande demais", text: `${P1} ${"parágrafo do artigo sobre IA no trabalho e o que muda ".repeat(400)}`, ...same({ status: "wrong-field", ok: false }) },
  { nome: "1: quase todo reescrito, sem o trecho, Dice baixo", text: REESCRITO_SEM_TRECHO, ...same({ status: "wrong-field", ok: false, textComplete: false }) },
  // linhas 2 e 5: texto incompleto (diálogo = siga lendo; publicado = divergência)
  {
    nome: "2/5: colagem parcial COM o trecho (sem o último parágrafo)",
    text: RENDER([P1, P2].join("\n\n")),
    dialog: { status: "incomplete", ok: false, textComplete: false },
    published: { status: "text-differs", ok: false, textComplete: false },
  },
  {
    nome: "2/5: colagem parcial SEM o trecho, mas parecida (falta a linha mais longa)",
    text: RENDER([P1, P3].join("\n\n")),
    dialog: { status: "incomplete", ok: false, textComplete: false },
    published: { status: "text-differs", ok: false, textComplete: false },
  },
  {
    nome: "2/5: post publicado sem um parágrafo",
    text: RENDER([P2, P3].join("\n\n")),
    dialog: { status: "incomplete", ok: false, textComplete: false },
    published: { status: "text-differs", ok: false, textComplete: false },
  },
  // linhas 3 e 6: texto completo com divergência (mesmo veredito nas duas origens), sem corte de similaridade
  { nome: "3/6: rascunho antigo completo", text: ANTIGO, ...same({ status: "text-differs", ok: false, textComplete: true }) },
  { nome: "3/6: um número trocado", text: OK_TEXT.replace("Dos 21", "Dos 12"), ...same({ status: "text-differs", ok: false, textComplete: true }) },
  { nome: "3/6: parágrafos trocados de lugar", text: RENDER([P1, P3, P2].join("\n\n")), ...same({ status: "text-differs", ok: false, textComplete: true }) },
  { nome: "3/6: quase todo reescrito COM o trecho (Dice < 0,6, sem corte)", text: REESCRITO_COM_TRECHO, ...same({ status: "text-differs", ok: false, textComplete: true }) },
  // linhas 4 e 7: texto completo e sem divergência: vale o veredito da menção
  { nome: "4/7: idêntico, âncora da página", text: OK_TEXT, ...same({ status: "mention", ok: true, textComplete: true }) },
  { nome: "4/7: idêntico, "+'"@diar.ia.br" ainda digitado', text: REVISADO, anchors: [], ...same({ status: "plain-text", ok: false, textComplete: true }) },
  { nome: "4/7: idêntico, nome virou link para o site", text: OK_TEXT, anchors: SITE, ...same({ status: "site-link", ok: false, textComplete: true }) },
  { nome: "4/7: idêntico, nome apagado", text: OK_TEXT.replace("diar.ia.br", ""), anchors: [], ...same({ status: "missing", ok: false, textComplete: true }) },
  { nome: "4/7: idêntico, nome sem sinal de menção", text: OK_TEXT, anchors: [], ...same({ status: "unverified", ok: false, textComplete: true }) },
];

describe("auditor: tabela de decisão origem x campo x completo x divergência (#16099)", () => {
  for (const row of AUDIT_ROWS) {
    for (const origin of ["dialog", "published"] as const) {
      it(`${row.nome} [${origin}]`, () => {
        const r = audit(row.text, origin, row.anchors ?? COMPANY, row.source ?? REVISADO);
        const want = row[origin];
        assert.equal(r.status, want.status, r.message);
        assert.equal(r.ok, want.ok);
        if (want.textComplete !== undefined) assert.equal(r.textComplete, want.textComplete);
        assert.equal(r.origin, origin, "a origem lida vai no resultado (e no JSON gravado)");
      });
    }
  }

  it("premissa da linha 3/6: o reescrito COM o trecho tem Dice abaixo do corte antigo (o bug do #16099 item 1)", () => {
    const d = feedTextDiff(REVISADO, REESCRITO_COM_TRECHO, "diar.ia.br");
    assert.ok(d && d.similarity < FEED_TEXT_SIMILAR_DICE, String(d?.similarity));
  });

  it("invariante: ok:true só com texto completo e sem divergência (varre toda a tabela)", () => {
    for (const row of AUDIT_ROWS) {
      for (const origin of ["dialog", "published"] as const) {
        const r = audit(row.text, origin, row.anchors ?? COMPANY, row.source ?? REVISADO);
        if (r.ok && r.status !== "not-needed") {
          assert.equal(r.textComplete, true, `${row.nome} [${origin}]`);
          assert.equal(r.textDiff, undefined, `${row.nome} [${origin}]`);
        }
      }
    }
  });

  it("text-differs carrega o diff e o veredito da menção; incompleto avisa que o post é mais curto", () => {
    const r = audit(RENDER([P2, P3].join("\n\n")), "published");
    assert.equal(r.status, "text-differs");
    assert.ok(r.textDiff?.some((h) => h.includes("«Dos 21 grupos")), String(r.textDiff));
    assert.equal(r.mentionStatus, "mention");
    assert.match(r.message, /MAIS CURTO/);
  });

  it("origem ausente no DOM (arquivo antigo, JSON à mão) vale diálogo: o lado conservador", () => {
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: RENDER([P1, P2].join("\n\n")), anchors: COMPANY }, target: TARGET });
    assert.equal(r.origin, "dialog");
    assert.equal(r.status, "incomplete");
  });
});

describe("origem gravada pelos snippets e pelo CLI (#16099)", () => {
  it("--snippet devolve origin dialog; --post-snippet devolve origin published", () => {
    const fakeBox = { innerText: OK_TEXT, querySelectorAll: () => [] as unknown[] };
    const doc = { querySelectorAll: () => [fakeBox] };
    const dialog = JSON.parse(new Function("document", "location", `return ${FEED_MENTION_DOM_SNIPPET}`)(doc, { href: "https://www.linkedin.com/" }));
    assert.equal(dialog.origin, "dialog");
    assert.match(buildPublishedPostSnippet(REVISADO, TARGET), /origin: "published"/);
  });

  it("parseDomJson lê a origem; sem ela ou com valor estranho, diálogo", () => {
    assert.equal(parseDomJson(JSON.stringify({ text: "x", origin: "published" })).origin, "published");
    assert.equal(parseDomJson(JSON.stringify({ text: "x" })).origin, "dialog");
    assert.equal(parseDomJson(JSON.stringify({ text: "x", origin: "outra" })).origin, "dialog");
  });

  it("runMentionAudit grava a origem no JSON da conferência", () => {
    const dir = mkdtempSync(join(tmpdir(), "audit-16099-"));
    try {
      const cycleDir = join(dir, "26w43");
      mkdirSync(join(cycleDir, "_internal"), { recursive: true });
      writeFileSync(feedPostPath(cycleDir), REVISADO);
      const domPath = join(dir, "dom-16099.json");
      writeFileSync(domPath, JSON.stringify({ text: RENDER([P2, P3].join("\n\n")), origin: "published", anchors: COMPANY }));
      const r = runMentionAudit({ cycleDir, domJsonPath: domPath, target: TARGET, now: new Date("2026-12-21T12:00:00Z") });
      assert.equal(r.status, "text-differs");
      const saved = JSON.parse(readFileSync(join(cycleDir, FEED_POST_MENTION_REL), "utf8"));
      assert.equal(saved.origin, "published");
      assert.equal(saved.textComplete, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Trava do --record: JSON x flags
// ---------------------------------------------------------------------------
const CYCLE = "26w43"; // 261026
function withWeekly(aud: unknown, fn: (weeklyRoot: string, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "gate-16099-"));
  try {
    const weeklyRoot = join(dir, "weekly");
    mkdirSync(join(weeklyRoot, CYCLE, "_internal"), { recursive: true });
    writeFileSync(join(weeklyRoot, CYCLE, FEED_POST_MENTION_REL), JSON.stringify(aud));
    fn(weeklyRoot, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
type Flags = "nenhuma" | "published-direct" | "accept-text-differs" | "mention-visual-ok" | "pd+mv" | "atd+mv";
const FLAGS: Record<Flags, { allowTextDiffers?: boolean; allowUnverified?: boolean }> = {
  nenhuma: {},
  "published-direct": { allowTextDiffers: true },
  "accept-text-differs": { allowTextDiffers: true },
  "mention-visual-ok": { allowUnverified: true },
  "pd+mv": { allowTextDiffers: true, allowUnverified: true },
  "atd+mv": { allowTextDiffers: true, allowUnverified: true },
};
const allFlags = Object.keys(FLAGS) as Flags[];
const only = (ok: Flags[]): Record<Flags, boolean> => Object.fromEntries(allFlags.map((f) => [f, ok.includes(f)])) as Record<Flags, boolean>;
const never = only([]);

interface GateRow {
  nome: string;
  json: Record<string, unknown>;
  aceita: Record<Flags, boolean>;
  textIncomplete?: boolean;
}
const differs = (mentionStatus: string, extra: Record<string, unknown> = {}) => ({ ok: false, status: "text-differs", mentionStatus, message: "x", ...extra });
const GATE_ROWS: GateRow[] = [
  { nome: "mention completo", json: { ok: true, status: "mention", textComplete: true, origin: "dialog" }, aceita: only(allFlags) },
  { nome: "mention sem textComplete (arquivo antigo do #13286)", json: { ok: true, status: "mention" }, aceita: only(allFlags) },
  { nome: "not-needed", json: { ok: true, status: "not-needed" }, aceita: only(allFlags) },
  { nome: "mention com textComplete:false (aprovado pelo código antigo): nunca", json: { ok: true, status: "mention", textComplete: false }, aceita: never },
  { nome: "mention com textComplete:false, origem published: nunca", json: { ok: true, status: "mention", textComplete: false, origin: "published" }, aceita: never },
  { nome: "incomplete (diálogo): nunca", json: { ok: false, status: "incomplete", textComplete: false, origin: "dialog" }, aceita: never },
  { nome: "wrong-field: nunca", json: { ok: false, status: "wrong-field", textComplete: false }, aceita: never },
  { nome: "plain-text/site-link/missing: nunca", json: { ok: false, status: "plain-text", textComplete: true }, aceita: never },
  { nome: "unverified completo", json: { ok: false, status: "unverified", textComplete: true }, aceita: only(["mention-visual-ok", "pd+mv", "atd+mv"]) },
  { nome: "unverified com textComplete:false: nunca", json: { ok: false, status: "unverified", textComplete: false }, aceita: never },
  {
    nome: "text-differs completo, menção boa",
    json: differs("mention", { textComplete: true, origin: "dialog" }),
    aceita: only(["published-direct", "accept-text-differs", "pd+mv", "atd+mv"]),
  },
  {
    nome: "text-differs completo, menção unverified",
    json: differs("unverified", { textComplete: true, origin: "published" }),
    aceita: only(["pd+mv", "atd+mv"]),
  },
  { nome: "text-differs completo, menção plain-text: nunca", json: differs("plain-text", { textComplete: true }), aceita: never },
  {
    nome: "text-differs INCOMPLETO, post publicado (mais curto, divergência aceita): registra e marca",
    json: differs("mention", { textComplete: false, origin: "published" }),
    aceita: only(["published-direct", "accept-text-differs", "pd+mv", "atd+mv"]),
    textIncomplete: true,
  },
  {
    nome: "text-differs INCOMPLETO, post publicado, menção unverified: precisa da confirmação visual",
    json: differs("unverified", { textComplete: false, origin: "published" }),
    aceita: only(["pd+mv", "atd+mv"]),
    textIncomplete: true,
  },
  { nome: "text-differs INCOMPLETO, post publicado, menção plain-text: nunca", json: differs("plain-text", { textComplete: false, origin: "published" }), aceita: never },
  { nome: "text-differs INCOMPLETO, origem diálogo: nunca", json: differs("mention", { textComplete: false, origin: "dialog" }), aceita: never },
  { nome: "text-differs INCOMPLETO, sem origem (arquivo antigo): conservador, nunca", json: differs("mention", { textComplete: false }), aceita: never },
];

describe("trava do --record: JSON da conferência x flags (#16099)", () => {
  for (const row of GATE_ROWS) {
    it(row.nome, () => {
      withWeekly(row.json, (weeklyRoot) => {
        for (const f of allFlags) {
          const g = checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, ...FLAGS[f] });
          assert.equal(g.ok, row.aceita[f], `flags=${f}: ${g.ok ? "aceitou" : (g as { reason: string }).reason}`);
          if (g.ok && row.json.status === "text-differs") {
            assert.equal(g.textIncomplete === true, row.textIncomplete === true, `flags=${f}`);
          }
        }
      });
    });
  }

  it("a recusa por texto incompleto manda ler de novo", () => {
    withWeekly(differs("mention", { textComplete: false, origin: "dialog" }), (weeklyRoot) => {
      const g = checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, allowTextDiffers: true });
      assert.equal(g.ok, false);
      assert.match((g as { reason: string }).reason, /incompleto/);
    });
    withWeekly({ ok: false, status: "incomplete", textComplete: false, origin: "dialog" }, (weeklyRoot) => {
      assert.match((checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot }) as { reason: string }).reason, /incompleto/);
    });
  });
});

// ---------------------------------------------------------------------------
// 3. CLI --record de ponta a ponta: post publicado mais curto
// ---------------------------------------------------------------------------
const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "scripts", "social-schedule-rotation.ts");
const run = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: ROOT, encoding: "utf8" });
const base = ["--record", "--date", "261026", "--kind", "linkedin_article"];

describe("CLI --record: post publicado mais curto (#16099)", () => {
  const shorter = differs("mention", { textComplete: false, origin: "published" });

  it("--published-direct --time grava published_direct + text_unreviewed + text_incomplete", () => {
    withWeekly(shorter, (w, dir) => {
      const log = join(dir, "rot.jsonl");
      assert.equal(run([...base, "--time", "17:30", "--weekly-root", w, "--log", log]).status, 1, "sem flag recusa");
      const r = run([...base, "--time", "17:30", "--published-direct", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.deepEqual([row.published_direct, row.text_unreviewed, row.text_incomplete], [true, true, true]);
    });
  });

  it("--accept-text-differs (artigo agendado) grava text_unreviewed + text_incomplete, sem published_direct", () => {
    withWeekly(shorter, (w, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = run([...base, "--accept-text-differs", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.deepEqual([row.published_direct, row.text_unreviewed, row.text_incomplete], [undefined, true, true]);
    });
  });

  it("colagem parcial do diálogo (incomplete, ou text-differs sem origem published): exit 1, nada gravado", () => {
    for (const aud of [
      { ok: false, status: "incomplete", textComplete: false, origin: "dialog" },
      differs("mention", { textComplete: false, origin: "dialog" }),
      { ok: true, status: "mention", textComplete: false },
    ]) {
      withWeekly(aud, (w, dir) => {
        const log = join(dir, "rot.jsonl");
        for (const extra of [[], ["--accept-text-differs"], ["--time", "17:30", "--published-direct"]]) {
          const r = run([...base, ...extra, "--weekly-root", w, "--log", log]);
          assert.equal(r.status, 1, `${JSON.stringify(aud)} ${extra.join(" ")}`);
        }
        assert.equal(existsSync(log), false);
      });
    }
  });

  it("texto completo e sem divergência não ganha marca nenhuma", () => {
    withWeekly({ ok: true, status: "mention", textComplete: true, origin: "published" }, (w, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = run([...base, "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.deepEqual([row.published_direct, row.text_unreviewed, row.text_incomplete], [undefined, undefined, undefined]);
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Limpeza do ruído de renderização
// ---------------------------------------------------------------------------
describe("rótulos de expandir/recolher só no fim e como rótulo (#16099 item 2)", () => {
  const labels = ["…mais", "...mais", "…more", "...more", "…ver mais", "… see more", "ver mais", "ver menos", "see more", "see less"];
  for (const label of labels) {
    for (const sep of [" ", "\n"]) {
      it(`"${label}" no fim (sep ${JSON.stringify(sep)}) não vira divergência, no post publicado`, () => {
        const r = audit(`${OK_TEXT}${sep}${label}`, "published");
        assert.equal(r.status, "mention", r.message);
        assert.equal(r.ok, true);
      });
    }
  }

  it("a palavra 'mais' do texto do editor, no fim de um parágrafo ou do post, nunca é apagada", () => {
    assert.equal(cleanFeedDiffText("Quer saber mais"), "Quer saber mais");
    assert.equal(cleanFeedDiffText("Não quero ver mais.\n\nOutro parágrafo"), "Não quero ver mais.\n\nOutro parágrafo");
    assert.equal(cleanFeedDiffText("Clique em ver mais para abrir o artigo.\n\nOutro"), "Clique em ver mais para abrir o artigo.\n\nOutro");
    // fim de parágrafo no meio do texto: "…ver mais" só sai se for o fim do texto inteiro
    assert.match(cleanFeedDiffText("A lista segue…mais\n\nOutro parágrafo"), /segue…mais/);
    // sem o 'mais' do editor o texto diverge (a palavra não foi absorvida pela limpeza)
    const src = `${REVISADO}\n\nQuem quer saber mais`;
    assert.equal(audit(RENDER(src), "published", COMPANY, src).status, "mention");
    assert.equal(audit(RENDER(src).replace("saber mais", "saber"), "published", COMPANY, src).status, "text-differs");
  });

  it("rótulo antes das hashtags do fim também sai (as hashtags saem primeiro)", () => {
    const r = audit(`${OK_TEXT}\n…ver mais\n#IA`, "published", COMPANY, `${REVISADO}\n\n#IA`);
    assert.equal(r.status, "mention", r.message);
  });
});

describe("'#' separado do texto da hashtag por quebra de linha (#16099 item 4)", () => {
  it("'#\\nIA' e 'hashtag#\\nIA' não geram text-differs", () => {
    const src = `${REVISADO}\n\n#IA #Notícias`;
    for (const tail of ["#\nIA #\nNotícias", "hashtag#\nIA hashtag#\nNotícias", "#IA #Notícias", "hashtag#IA hashtag#Notícias"]) {
      const r = audit(`${OK_TEXT}\n\n${tail}`, "published", COMPANY, src);
      assert.equal(r.status, "mention", `${JSON.stringify(tail)}: ${r.message}`);
    }
  });
});
