/**
 * #16094 — follow-up da #16091: a conferência do post de feed publicado do LinkedIn semanal precisa
 * detectar texto divergente de verdade. Casos: (1) o snippet do post publicado acha o post mesmo com o
 * texto do rascunho antigo (caso 26w51) e a saída, passada pelo auditor, dá `text-differs`; (2) divergência
 * fora do trecho distintivo também; (3) ruído de renderização não gera falso positivo; (4) trava recusa
 * `textComplete: false` e aceita `unverified` com a confirmação visual; (5) divergência aceita em artigo
 * agendado não grava `published_direct`.
 *
 * SUPOSIÇÃO declarada: não há captura real do DOM do LinkedIn à mão. O "DOM" abaixo é uma árvore mínima
 * (elemento com `innerText` = texto dos filhos, separados por "\n") que executa o snippet gerado de verdade;
 * o formato do ruído ("…ver mais", "hashtag#IA") vem da lista da issue, não de uma captura.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  auditFeedPostMention,
  buildPublishedPostSnippet,
  type FeedMentionDom,
  type FeedMentionTarget,
} from "../scripts/lib/linkedin-feed-mention-audit.ts";
import { FEED_POST_MENTION_REL, checkLinkedinArticleMentionGate } from "../scripts/lib/linkedin-article-mention-gate.ts";

const TARGET: FeedMentionTarget = { name: "diar.ia.br", urn: "urn:li:organization:110742958" };
const REVISADO = [
  "Dos 21 grupos de IA que acompanhei esta semana, só três viraram notícia de verdade.",
  "No artigo, tem o que cada uma delas muda no seu trabalho, escrito na @diar.ia.br para quem não tem tempo de ler tudo.",
  "Leia o artigo completo e me diga qual delas mais te surpreendeu.",
].join("\n\n");
const ANTIGO = [
  "De 21 grupos de IA que acompanhei esta semana, só três viraram notícia de verdade:",
  "- o que cada uma delas muda no seu trabalho",
  "- escrito na diar.ia.br para quem não tem tempo de ler tudo",
  "Tem também um guia prático. Leia o artigo completo e me diga qual delas mais te surpreendeu.",
].join("\n");

// ---- DOM simulado mínimo ----
class El {
  parentElement: El | null = null;
  children: El[] = [];
  constructor(public tag: string, public own = "", public href = "") {}
  add(c: El): El { c.parentElement = this; this.children.push(c); return this; }
  get innerText(): string { return this.children.length ? [this.own, ...this.children.map((c) => c.innerText)].filter(Boolean).join("\n") : this.own; }
  get textContent(): string { return this.innerText; }
  contains(o: El): boolean { for (let n: El | null = o; n; n = n.parentElement) if (n === this) return true; return false; }
  descendants(): El[] { return this.children.flatMap((c) => [c, ...c.descendants()]); }
  getAttribute(n: string): string | null { return n === "href" ? this.href : null; }
  querySelectorAll(sel: string): El[] {
    if (sel === "a") return this.descendants().filter((e) => e.tag === "a");
    if (sel === "body *") return this.descendants();
    return []; // seletor de menção por atributo: sem elemento de menção no DOM simulado
  }
}
function pageWith(postText: string): El {
  const body = new El("body");
  const other = new El("div").add(new El("p", "Siga a diar.ia.br e veja o vertical de hoje sobre agentes de IA no trabalho."));
  const post = new El("div");
  const text = new El("span", postText);
  post.add(text);
  text.add(new El("a", "diar.ia.br", "https://www.linkedin.com/company/diar.ia.br/"));
  body.add(other).add(new El("div", "Comentários: ótimo post, parabéns pelo trabalho!")).add(post);
  return body;
}
function runSnippet(snippet: string, body: El): FeedMentionDom & { error?: string } {
  const out = new Function("document", "location", `return ${snippet}`)(body, { href: "https://www.linkedin.com/feed/update/urn:li:activity:1" });
  return JSON.parse(out);
}
const audit = (dom: FeedMentionDom, source = REVISADO) => auditFeedPostMention({ sourceText: source, dom, target: TARGET });
const COMPANY = [{ text: "diar.ia.br", base: "https://www.linkedin.com/company/diar.ia.br/" }];

describe("--post-snippet + auditor com o texto antigo publicado (#16094 item 1)", () => {
  it("caso 26w51: o snippet acha o post com o rascunho antigo e o auditor devolve text-differs com o diff", () => {
    const dom = runSnippet(buildPublishedPostSnippet(REVISADO, TARGET), pageWith(ANTIGO));
    assert.equal(dom.error, undefined, JSON.stringify(dom));
    const r = audit(dom);
    assert.equal(r.status, "text-differs", r.message);
    assert.equal(r.ok, false);
    assert.ok(r.textDiff?.some((h) => h.includes("«Dos»") && h.includes("«De»")), String(r.textDiff));
    assert.equal(r.mentionStatus, "mention");
  });

  it("texto revisado publicado intacto: o snippet acha o post e a conferência aprova (mention)", () => {
    const dom = runSnippet(buildPublishedPostSnippet(REVISADO, TARGET), pageWith(REVISADO.replace("@diar.ia.br", "diar.ia.br")));
    const r = audit(dom);
    assert.equal(r.status, "mention", r.message);
    assert.equal(r.ok, true);
  });

  it("página sem o post (nem parecido): continua 'post nao encontrado na pagina'", () => {
    const body = new El("body").add(new El("div", "Siga a diar.ia.br e veja o vertical de hoje sobre agentes."));
    assert.equal(runSnippet(buildPublishedPostSnippet(REVISADO, TARGET), body).error, "post nao encontrado na pagina");
  });

  it("o fallback não escolhe outro post só por ter a menção: texto sem parentesco não vira contêiner", () => {
    const body = new El("body").add(
      new El("div", "Hoje o vertical da diar.ia.br fala de agentes que escrevem código e revisam pull requests sozinhos, sem parar para perguntar nada a ninguém durante a noite inteira de trabalho no servidor."),
    );
    assert.equal(runSnippet(buildPublishedPostSnippet(REVISADO, TARGET), body).error, "post nao encontrado na pagina");
  });
});

describe("divergência com o trecho distintivo presente (#16094 item 2)", () => {
  it("parágrafos trocados mantendo o da linha mais longa: text-differs, não mention", () => {
    const [p1, p2, p3] = REVISADO.split("\n\n");
    const trocado = [p1.replace("Dos 21", "Dos 12"), p3, p2].join("\n\n").replace("@diar.ia.br", "diar.ia.br");
    const r = audit({ text: trocado, anchors: COMPANY });
    assert.equal(r.status, "text-differs", r.message);
    assert.ok(r.textDiff && r.textDiff.length > 0);
  });

  it("colagem parcial (textComplete false) com o trecho presente continua 'siga lendo': nunca text-differs nem ok (#16099)", () => {
    const parcial = REVISADO.split("\n\n").slice(0, 2).join("\n\n").replace("@diar.ia.br", "diar.ia.br");
    const r = audit({ text: parcial, anchors: COMPANY });
    assert.equal(r.status, "incomplete");
    assert.equal(r.ok, false);
    assert.equal(r.textComplete, false);
  });
});

describe("ruído de renderização não é divergência (#16094 item 2)", () => {
  const base = REVISADO.replace("@diar.ia.br", "diar.ia.br");
  const cases: Record<string, [string, string]> = {
    "espaços e quebras de linha diferentes": [REVISADO, base.replace(/\n\n/g, "\n").replace(/ de /g, "  de ")],
    '"…ver mais" no fim': [REVISADO, `${base}\n…ver mais`],
    '"see more" no fim': [REVISADO, `${base} … see more`],
    "hashtags no fim (rendidas como hashtag#IA)": [`${REVISADO}\n\n#IA #Notícias`, `${base}\n\nhashtag#IA hashtag#Notícias`],
    "nbsp no meio do texto": [REVISADO, base.replace("Leia o artigo", "Leia o artigo")],
    "nome da menção sem @ (como o innerText rende)": [REVISADO, base],
  };
  for (const [nome, [src, text]] of Object.entries(cases)) {
    it(nome, () => {
      const r = audit({ text, anchors: COMPANY }, src);
      assert.equal(r.status, "mention", `${nome}: ${r.message}`);
      assert.equal(r.ok, true);
    });
  }
});

describe("trava do --record: textComplete e menção unverified (#16094 item 3)", () => {
  const CYCLE = "26w43"; // 261026
  function withWeekly(aud: unknown, fn: (weeklyRoot: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "text-differs-16094-"));
    try {
      const weeklyRoot = join(dir, "weekly");
      mkdirSync(join(weeklyRoot, CYCLE, "_internal"), { recursive: true });
      writeFileSync(join(weeklyRoot, CYCLE, FEED_POST_MENTION_REL), JSON.stringify(aud));
      fn(weeklyRoot);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const differs = (mentionStatus: string, textComplete?: boolean) => ({ ok: false, status: "text-differs", mentionStatus, textComplete, message: "x" });
  const gate = (weeklyRoot: string, o: { allowTextDiffers?: boolean; allowUnverified?: boolean }) =>
    checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, ...o });

  it("textComplete false é recusado mesmo com allowTextDiffers (e a mensagem manda ler de novo)", () => {
    withWeekly(differs("mention", false), (w) => {
      const g = gate(w, { allowTextDiffers: true });
      assert.equal(g.ok, false);
      assert.match((g as { reason: string }).reason, /incompleto/);
    });
  });
  it("textComplete true (ou ausente em JSON antigo) passa com a menção boa", () => {
    withWeekly(differs("mention", true), (w) => assert.equal(gate(w, { allowTextDiffers: true }).ok, true));
    withWeekly(differs("mention", undefined), (w) => assert.equal(gate(w, { allowTextDiffers: true }).ok, true));
  });
  it("unverified + allowTextDiffers sozinho recusa; com a confirmação visual passa", () => {
    withWeekly(differs("unverified", true), (w) => {
      assert.equal(gate(w, { allowTextDiffers: true }).ok, false);
      assert.equal(gate(w, { allowUnverified: true }).ok, false);
      assert.equal(gate(w, { allowTextDiffers: true, allowUnverified: true }).ok, true);
    });
  });
  it("a confirmação visual não abre plain-text/missing/site-link", () => {
    for (const ms of ["plain-text", "missing", "site-link"]) {
      withWeekly(differs(ms, true), (w) => assert.equal(gate(w, { allowTextDiffers: true, allowUnverified: true }).ok, false, ms));
    }
  });
});

describe("CLI --record: divergência aceita em artigo agendado (#16094 item 4)", () => {
  const ROOT = resolve(import.meta.dirname, "..");
  const CLI = join(ROOT, "scripts", "social-schedule-rotation.ts");
  const CYCLE = "26w43";
  const run = (args: string[]) => spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: ROOT, encoding: "utf8" });
  function withWeekly(aud: unknown, fn: (weeklyRoot: string, log: string) => void): void {
    const dir = mkdtempSync(join(tmpdir(), "text-differs-16094-cli-"));
    try {
      const weeklyRoot = join(dir, "weekly");
      mkdirSync(join(weeklyRoot, CYCLE, "_internal"), { recursive: true });
      writeFileSync(join(weeklyRoot, CYCLE, FEED_POST_MENTION_REL), JSON.stringify(aud));
      fn(weeklyRoot, join(dir, "rot.jsonl"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const differs = (mentionStatus: string) => ({ ok: false, status: "text-differs", mentionStatus, textComplete: true, message: "x" });
  const base = ["--record", "--date", "261026", "--kind", "linkedin_article"];

  it("--accept-text-differs grava text_unreviewed e NÃO grava published_direct", () => {
    withWeekly(differs("mention"), (w, log) => {
      const r = run([...base, "--accept-text-differs", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.equal(row.text_unreviewed, true);
      assert.equal(row.published_direct, undefined);
    });
  });
  it("sem a flag, text-differs segue recusado; com --published-direct junto, a combinação é recusada", () => {
    withWeekly(differs("mention"), (w, log) => {
      assert.equal(run([...base, "--weekly-root", w, "--log", log]).status, 1);
      const r = run([...base, "--time", "17:30", "--accept-text-differs", "--published-direct", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /não combinam/);
      assert.equal(existsSync(log), false);
    });
  });
  it("--published-direct + --mention-visual-ok com menção unverified: grava as duas marcas", () => {
    withWeekly(differs("unverified"), (w, log) => {
      assert.equal(run([...base, "--time", "17:30", "--published-direct", "--weekly-root", w, "--log", log]).status, 1);
      const r = run([...base, "--time", "17:30", "--published-direct", "--mention-visual-ok", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.equal(row.published_direct, true);
      assert.equal(row.text_unreviewed, true);
    });
  });
  it("--accept-text-differs com conferência aprovada (sem divergência) grava a linha normal, sem marca", () => {
    withWeekly({ ok: true, status: "mention", message: "ok" }, (w, log) => {
      const r = run([...base, "--accept-text-differs", "--weekly-root", w, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.equal(row.text_unreviewed, undefined);
      assert.equal(row.published_direct, undefined);
    });
  });
});
