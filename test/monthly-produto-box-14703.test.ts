/**
 * test/monthly-produto-box-14703.test.ts (#14703)
 *
 * Pedido do editor (03/12/2026): o box entre o D2 e o D3 da mensal vende
 * sempre um produto nosso, lido de um snippet apontado por
 * `platform.config.json` → `monthly_produto_box`, no lugar do `**CADASTRO**`
 * fixo (#12040). Regressão: o slot volta a sair com o CADASTRO (ou vazio) e o
 * lint deixa passar; cupom vencido antes do envio passa sem aviso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ALREADY_PRESENT_REASON,
  insertProdutoBox,
  NO_SLOT_REASON,
  parseProdutoBoxSnippet,
  produtoBoxExpiryWarning,
  produtoBoxLinkProblems,
  PRODUTO_BOX_RECORD,
  resolveProdutoBoxSnippetName,
} from "../scripts/lib/mensal/monthly-produto-box.ts";
import { checkProdutoBox, checkOptionalSectionIntegrity, readProdutoBoxWarning } from "../scripts/lint-monthly-draft.ts";
import { runProdutoBox } from "../scripts/monthly-produto-box.ts";
import { draftToEmail, normalizeLabel, splitByLabels } from "../scripts/lib/mensal/monthly-render.ts";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dir, "..");
const TEMPLATE = readFileSync(resolve(ROOT, "context/templates/newsletter-monthly.md"), "utf-8");
const WRITER = readFileSync(resolve(ROOT, ".claude/agents/writer-monthly.md"), "utf-8");
const CONFIG = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf-8"));

const SNIPPET = `<!--
nome: Produto teste
categoria: Divulgação
expires: 2026-12-31
cupom: NEWS65
preco: R$ 19,95 (cheio R$ 57)
-->

**DIVULGAÇÃO**

Um assistente que escreve seus posts

Aula em vídeo da diar.ia.br, passo a passo.

→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf)
`;

const CADASTRO = `**CADASTRO**

Receba a diar.ia.br de segunda a sexta

Você recebe esta curadoria uma vez por mês.

→ [Assinar a edição diária](https://diar.ia.br/?utm_source=clarice)`;

function draft(slot: string | null): string {
  const mid = slot === null ? "" : `${slot}\n\n---\n\n`;
  return `**ASSUNTO**

Assunto

---

**DESTAQUE 1 | IA**

Título 1

Corpo 1.

---

**DESTAQUE 2 | IA**

Título 2

Corpo 2.

---

${mid}**DESTAQUE 3 | IA**

Título 3

Corpo 3.

---

**PARA ENCERRAR**

Tchau.
`;
}

const BODY = parseProdutoBoxSnippet(SNIPPET).body;

function labels(d: string): string[] {
  return splitByLabels(d).map((c) => normalizeLabel(c.split("\n")[0]));
}

describe("#14703 — snippet do box de produto", () => {
  it("lê corpo e header (expires, cupom, preço)", () => {
    const p = parseProdutoBoxSnippet(SNIPPET);
    assert.ok(p.body.startsWith("**DIVULGAÇÃO**\n"));
    assert.ok(!p.body.includes("<!--"));
    assert.equal(p.expires, "2026-12-31");
    assert.equal(p.cupom, "NEWS65");
    assert.equal(p.preco, "R$ 19,95 (cheio R$ 57)");
  });

  it("snippet sem label ganha **DIVULGAÇÃO**; outro label é recusado", () => {
    assert.ok(parseProdutoBoxSnippet("Título\n\n→ [x](https://a.com)").body.startsWith("**DIVULGAÇÃO**\n\nTítulo"));
    assert.throws(() => parseProdutoBoxSnippet(CADASTRO), /CADASTRO/);
    // título em negrito e caixa alta não é label de seção: vira o título do box
    assert.ok(parseProdutoBoxSnippet("**NOVO CURSO**\n\n→ [x](https://a.com)").body.startsWith("**DIVULGAÇÃO**\n\n**NOVO CURSO**"));
  });

  it("link sem destino, placeholder e box sem link são problemas", () => {
    assert.deepEqual(produtoBoxLinkProblems(BODY), []);
    assert.equal(produtoBoxLinkProblems("**DIVULGAÇÃO**\n\n→ [Comprar]()").length, 1);
    assert.match(produtoBoxLinkProblems("**DIVULGAÇÃO**\n\n→ [Comprar](#)")[0], /sem destino/);
    assert.match(produtoBoxLinkProblems("**DIVULGAÇÃO**\n\n→ [Comprar](url-do-produto)")[0], /sem destino/);
    assert.match(produtoBoxLinkProblems("**DIVULGAÇÃO**\n\nSó texto.")[0], /sem nenhum link/);
    assert.ok(produtoBoxLinkProblems("**DIVULGAÇÃO**\n\n[Placeholder — produto]\n\n→ [x](https://a.com)").some((p) => /placeholder/.test(p)));
  });

  it("config aponta o snippet do ciclo", () => {
    assert.equal(resolveProdutoBoxSnippetName(CONFIG), "conteudo-autentico-news65.md");
    assert.equal(resolveProdutoBoxSnippetName({}), null);
    assert.equal(resolveProdutoBoxSnippetName({ monthly_produto_box: { snippet: " " } }), null);
  });
});

describe("#14703 — inserção entre D2 e D3", () => {
  it("troca o CADASTRO pelo box de produto", () => {
    const r = insertProdutoBox(draft(CADASTRO), BODY);
    assert.ok(r.changed && r.action === "replaced-cadastro");
    const ls = labels(r.draft);
    assert.ok(!ls.includes("CADASTRO"), ls.join(","));
    assert.deepEqual(ls.slice(ls.indexOf("DESTAQUE 2 | IA"), ls.indexOf("DESTAQUE 3 | IA") + 1), ["DESTAQUE 2 | IA", "DIVULGAÇÃO", "DESTAQUE 3 | IA"]);
  });

  it("slot vazio: insere o box, e re-rodar não muda nada", () => {
    const r = insertProdutoBox(draft(null), BODY);
    assert.ok(r.changed && r.action === "inserted");
    assert.equal(r.draft, draft(BODY));
    const again = insertProdutoBox(r.draft, BODY);
    assert.equal(again.changed, false);
    assert.equal(!again.changed && again.reason, ALREADY_PRESENT_REASON);
  });

  it("box já presente (reescrito no gate) fica; --force troca", () => {
    const edited = draft(BODY.replace("Aula em vídeo", "Aula gravada"));
    assert.equal(insertProdutoBox(edited, BODY).changed, false);
    const forced = insertProdutoBox(edited, BODY, { force: true });
    assert.ok(forced.changed && forced.action === "replaced");
    assert.equal(forced.draft, draft(BODY));
  });

  it("CADASTRO ao lado de um DIVULGAÇÃO sai", () => {
    const r = insertProdutoBox(draft(`${BODY}\n\n---\n\n${CADASTRO}`), BODY);
    assert.ok(r.changed && r.action === "cadastro-dropped");
    assert.equal(r.draft, draft(BODY));
  });

  it("D3 colado no D2 sem separador também recebe o box", () => {
    const d = draft(null).replace("Corpo 2.\n\n---\n\n**DESTAQUE 3", "Corpo 2.\n\n**DESTAQUE 3");
    const r = insertProdutoBox(d, BODY);
    assert.ok(r.changed);
    assert.ok(checkProdutoBox(r.draft).ok, JSON.stringify(checkProdutoBox(r.draft)));
  });

  it("preserva CRLF", () => {
    const r = insertProdutoBox(draft(CADASTRO).replace(/\n/g, "\r\n"), BODY);
    assert.ok(r.changed);
    assert.ok(!/[^\r]\n/.test(r.draft));
    assert.equal(r.draft, draft(BODY).replace(/\n/g, "\r\n"));
  });

  it("draft sem D2/D3 não é tocado", () => {
    const r = insertProdutoBox("**ASSUNTO**\n\nx\n", BODY);
    assert.equal(!r.changed && r.reason, NO_SLOT_REASON);
  });
});

describe("#14703 — lint da mensal", () => {
  it("reprova slot com CADASTRO ou vazio, aprova com o box de produto", () => {
    const cad = checkProdutoBox(draft(CADASTRO));
    assert.equal(cad.ok, false);
    assert.match(cad.problems[0], /CADASTRO antigo/);
    assert.equal(checkProdutoBox(draft(null)).ok, false);
    assert.deepEqual(checkProdutoBox(draft(BODY)), { ok: true, problems: [] });
    assert.ok(checkOptionalSectionIntegrity(draft(BODY)).ok);
  });

  it("reprova box com link sem destino", () => {
    const r = checkProdutoBox(draft("**DIVULGAÇÃO**\n\nTítulo\n\n→ [Comprar]()"));
    assert.equal(r.ok, false);
    assert.match(r.problems[0], /sem destino/);
  });

  it("box de produto renderiza como Divulgação, com botão para o produto", () => {
    const { html } = draftToEmail(draft(BODY), null, "2611");
    assert.ok(html.includes("&nbsp;Divulgação"), "kicker Divulgação ausente");
    assert.match(html, /<a href="https:\/\/pay\.hotmart\.com\/U107768057V[^"]*"[^>]*>Quero montar meu assistente<\/a>/);
    assert.doesNotMatch(html, /Assinar a edição diária/);
  });
});

describe("#14703 — validade do cupom contra o envio", () => {
  it("vencido antes do envio avisa; válido no envio, não", () => {
    assert.match(produtoBoxExpiryWarning("2026-12-31", "2027-01-02").warning ?? "", /vence em 2026-12-31, antes do envio \(2027-01-02\)/);
    assert.equal(produtoBoxExpiryWarning("2026-12-31", "2026-12-05").warning, null);
    assert.equal(produtoBoxExpiryWarning("2026-12-31", "2026-12-31").warning, null);
    assert.equal(produtoBoxExpiryWarning(null, "2026-12-05").warning, null);
    assert.match(produtoBoxExpiryWarning("31/12", "2026-12-05").warning ?? "", /ilegível/);
  });
});

describe("#14703 — CLI monthly-produto-box", () => {
  function setup(snippet = SNIPPET, draftText: string | null = draft(CADASTRO)) {
    const dir = mkdtempSync(join(tmpdir(), "produto-box-14703-"));
    const snippets = join(dir, "snippets");
    const monthly = join(dir, "monthly");
    mkdirSync(snippets);
    mkdirSync(monthly);
    writeFileSync(join(snippets, "p.md"), snippet);
    if (draftText !== null) writeFileSync(join(monthly, "draft.md"), draftText);
    return { snippets, monthly };
  }
  const quiet = () => {};

  it("insere no draft e grava o registro; cupom vencido vira aviso que o lint lê", () => {
    const { snippets, monthly } = setup(SNIPPET.replace("2026-12-31", "2027-01-01"));
    // ciclo 2612-01: envio no 1º sábado de jan/2027 (02/01) — o cupom vence 01/01.
    const code = runProdutoBox({ cycle: "2612-01", monthlyDir: monthly, config: { monthly_produto_box: { snippet: "p.md" } }, snippetsRoot: snippets, dryRun: false, force: false, log: quiet });
    assert.equal(code, 0);
    assert.ok(checkProdutoBox(readFileSync(join(monthly, "draft.md"), "utf8")).ok);
    const rec = JSON.parse(readFileSync(join(monthly, "_internal", PRODUTO_BOX_RECORD), "utf8"));
    assert.equal(rec.snippet, "p.md");
    assert.equal(rec.cupom, "NEWS65");
    assert.equal(rec.send_date, "2027-01-02");
    assert.match(readProdutoBoxWarning(monthly) ?? "", /antes do envio/);
  });

  it("sem produto configurado, snippet ausente ou link sem destino: exit 1, draft intacto", () => {
    const { snippets, monthly } = setup();
    const before = readFileSync(join(monthly, "draft.md"), "utf8");
    const base = { cycle: "2611-12", monthlyDir: monthly, snippetsRoot: snippets, dryRun: false, force: false, log: quiet };
    assert.equal(runProdutoBox({ ...base, config: {} }), 1);
    assert.equal(runProdutoBox({ ...base, config: { monthly_produto_box: { snippet: "nao-existe.md" } } }), 1);
    writeFileSync(join(snippets, "ruim.md"), "**DIVULGAÇÃO**\n\nTítulo\n\n→ [Comprar]()\n");
    assert.equal(runProdutoBox({ ...base, config: { monthly_produto_box: { snippet: "ruim.md" } } }), 1);
    assert.equal(readFileSync(join(monthly, "draft.md"), "utf8"), before);
    assert.equal(existsSync(join(monthly, "_internal", PRODUTO_BOX_RECORD)), false);
  });

  it("--dry-run não grava nada", () => {
    const { snippets, monthly } = setup();
    const before = readFileSync(join(monthly, "draft.md"), "utf8");
    assert.equal(runProdutoBox({ cycle: "2611-12", monthlyDir: monthly, config: { monthly_produto_box: { snippet: "p.md" } }, snippetsRoot: snippets, dryRun: true, force: false, log: quiet }), 0);
    assert.equal(readFileSync(join(monthly, "draft.md"), "utf8"), before);
    assert.equal(existsSync(join(monthly, "_internal")), false);
  });
});

describe("#14703 — template e writer-monthly", () => {
  it("template põe DIVULGAÇÃO entre D2 e D3 e não emite mais CADASTRO", () => {
    assert.doesNotMatch(TEMPLATE, /^\*\*CADASTRO\*\*$/m);
    const d2 = TEMPLATE.indexOf("**DESTAQUE 2 |");
    const d3 = TEMPLATE.indexOf("**DESTAQUE 3 |");
    assert.ok(d2 > 0 && d3 > d2);
    assert.match(TEMPLATE.slice(d2, d3), /^\*\*DIVULGAÇÃO\*\*$/m);
    assert.match(TEMPLATE.slice(d2, d3), /monthly-produto-box\.ts/);
  });

  it("writer-monthly não emite CADASTRO nem box entre D2 e D3", () => {
    assert.doesNotMatch(WRITER, /^\s*\*\*CADASTRO\*\*$/m);
    assert.match(WRITER, /monthly-produto-box\.ts/);
  });
});
