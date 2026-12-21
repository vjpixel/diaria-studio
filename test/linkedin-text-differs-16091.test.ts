/**
 * #16091 — post de feed do LinkedIn semanal publicado com texto diferente do
 * revisado (caso 26w51: rascunho antigo, lista com "- ", "De 21 grupos" em vez
 * de "Dos 21 grupos"). A conferência dizia `wrong-field` ("não é o diálogo do
 * post"), que manda investigar o lugar errado; e o `--record` do artigo
 * publicado direto exigiu gravar o jsonl à mão.
 *
 * Os textos abaixo são montados a partir do incidente (trechos citados na
 * issue); nenhum dado de API externa entra: o "DOM" é o formato do próprio
 * snippet do repo (`{text, anchors, mentions}`). CLI só com `--log` e
 * `--weekly-root` temporários.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { auditFeedPostMention, feedTextDiff, type FeedMentionTarget } from "../scripts/lib/linkedin-feed-mention-audit.ts";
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
const COMPANY = [{ text: "diar.ia.br", base: "https://www.linkedin.com/company/diar.ia.br/" }];

describe("auditFeedPostMention: text-differs (#16091)", () => {
  it("caso 26w51: texto do rascunho antigo, link para a página: text-differs com diff, nunca wrong-field", () => {
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: ANTIGO, anchors: COMPANY }, target: TARGET });
    assert.equal(r.ok, false);
    assert.equal(r.status, "text-differs");
    assert.equal(r.mentionStatus, "mention");
    assert.match(r.message, /texto publicado difere do revisado/);
    assert.ok(r.textDiff && r.textDiff.length > 0);
    assert.ok(r.textDiff.some((h) => h.includes("«Dos»") && h.includes("«De»")), r.textDiff.join("\n"));
    assert.ok(r.textDiff.some((h) => h.includes("verdade: -»")), "marcador de lista aparece no diff");
    assert.doesNotMatch(r.message, /não é o diálogo do post/);
  });

  it("text-differs carrega o veredito da menção no texto publicado (texto puro)", () => {
    const r = auditFeedPostMention({
      sourceText: REVISADO,
      dom: { text: ANTIGO.replace("na diar.ia.br", "na @diar.ia.br") },
      target: TARGET,
    });
    assert.equal(r.status, "text-differs");
    assert.equal(r.mentionStatus, "plain-text");
  });

  it("corpo do artigo (muito maior que o post) continua wrong-field", () => {
    const corpo = Array.from({ length: 400 }, (_, i) => `parágrafo ${i} do artigo sobre IA no trabalho e o que muda`).join(" ");
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: `${REVISADO.split("\n")[0]} ${corpo}`, anchors: COMPANY }, target: TARGET });
    assert.equal(r.status, "wrong-field");
  });

  it("outro campo do diálogo continua wrong-field", () => {
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: "Adicione um comentário" }, target: TARGET });
    assert.equal(r.status, "wrong-field");
    assert.equal(r.textDiff, undefined);
  });

  it("texto idêntico ao revisado segue o veredito da menção (sem text-differs)", () => {
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: REVISADO.replace("@diar.ia.br", "diar.ia.br"), anchors: COMPANY }, target: TARGET });
    assert.equal(r.status, "mention");
    assert.equal(r.textDiff, undefined);
  });
});

describe("feedTextDiff (#16091)", () => {
  it("lista só o que mudou, com o caso original, e limita o tamanho", () => {
    const d = feedTextDiff("Dos 21 grupos saíram três", "De 21 grupos saíram três");
    assert.ok(d);
    assert.deepEqual(d.hunks, ["revisado «Dos» | publicado «De»"]);
  });
  it("campo sem tokens ou grande demais devolve null", () => {
    assert.equal(feedTextDiff("a b", ""), null);
    assert.equal(feedTextDiff("a b", "x ".repeat(2000)), null);
  });
});

const ROOT = resolve(import.meta.dirname, "..");
const CLI = join(ROOT, "scripts", "social-schedule-rotation.ts");
const CYCLE = "26w43"; // 261026

function withWeekly(audit: unknown, fn: (weeklyRoot: string, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "text-differs-16091-"));
  try {
    const weeklyRoot = join(dir, "weekly");
    mkdirSync(join(weeklyRoot, CYCLE, "_internal"), { recursive: true });
    writeFileSync(join(weeklyRoot, CYCLE, FEED_POST_MENTION_REL), JSON.stringify(audit));
    fn(weeklyRoot, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const differs = (mentionStatus: string) => ({ ok: false, status: "text-differs", mentionStatus, message: "texto publicado difere do revisado" });

describe("colagem parcial no diálogo (#16093)", () => {
  it("colagem parcial sai com textComplete false (colagem em andamento: seguir lendo)", () => {
    const parcial = REVISADO.split("\n\n").slice(0, 2).join("\n\n").replace("Dos 21", "De 21");
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: parcial, anchors: COMPANY }, target: TARGET });
    assert.equal(r.ok, false);
    assert.equal(r.textComplete, false);
  });

  it("texto completo que difere sai text-differs com textComplete true (avisar o editor)", () => {
    const r = auditFeedPostMention({ sourceText: REVISADO, dom: { text: ANTIGO, anchors: COMPANY }, target: TARGET });
    assert.equal(r.status, "text-differs");
    assert.equal(r.textComplete, true);
  });
});

describe("trava do #13286 com text-differs (#16091)", () => {
  it("recusa por padrão e aponta --published-direct", () => {
    withWeekly(differs("mention"), (weeklyRoot) => {
      const g = checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot });
      assert.equal(g.ok, false);
      assert.match((g as { reason: string }).reason, /--published-direct/);
    });
  });
  it("passa com allowTextDiffers só se a menção no texto publicado era boa", () => {
    for (const ms of ["mention", "not-needed"]) {
      withWeekly(differs(ms), (weeklyRoot) => {
        assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, allowTextDiffers: true }).ok, true, ms);
      });
    }
    for (const ms of ["plain-text", "site-link", "missing", "unverified", undefined]) {
      withWeekly(differs(ms as string), (weeklyRoot) => {
        assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, allowTextDiffers: true }).ok, false, String(ms));
      });
    }
  });
  it("allowTextDiffers não abre outros status reprovados", () => {
    withWeekly({ ok: false, status: "wrong-field", message: "x" }, (weeklyRoot) => {
      assert.equal(checkLinkedinArticleMentionGate({ publishDate: "261026", weeklyRoot, allowTextDiffers: true }).ok, false);
    });
  });
});

function runCli(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", CLI, ...args], { cwd: ROOT, encoding: "utf8" });
}

describe("CLI --record --published-direct (#16091)", () => {
  const base = ["--record", "--date", "261026", "--kind", "linkedin_article"];

  it("sem --published-direct, text-differs: exit 1, nada gravado", () => {
    withWeekly(differs("mention"), (weeklyRoot, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = runCli([...base, "--time", "17:30", "--weekly-root", weeklyRoot, "--log", log]);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /--published-direct/);
      assert.equal(existsSync(log), false);
    });
  });

  it("com --published-direct --time: grava a linha com published_direct e text_unreviewed, sem editar o jsonl à mão", () => {
    withWeekly(differs("mention"), (weeklyRoot, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = runCli([...base, "--time", "17:30", "--published-direct", "--weekly-root", weeklyRoot, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.equal(row.kind, "linkedin_article");
      assert.equal(row.time, "17:30");
      assert.equal(row.published_direct, true);
      assert.equal(row.text_unreviewed, true);
      assert.match(r.stderr, /ressalva/);
    });
  });

  it("--published-direct sem --time: exit 1", () => {
    withWeekly(differs("mention"), (weeklyRoot, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = runCli([...base, "--published-direct", "--weekly-root", weeklyRoot, "--log", log]);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /exige --time/);
      assert.equal(existsSync(log), false);
    });
  });

  it("publicado direto com a conferência aprovada: grava published_direct sem text_unreviewed", () => {
    withWeekly({ ok: true, status: "mention", message: "ok" }, (weeklyRoot, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = runCli([...base, "--time", "17:30", "--published-direct", "--weekly-root", weeklyRoot, "--log", log]);
      assert.equal(r.status, 0, r.stderr);
      const row = JSON.parse(readFileSync(log, "utf8").trim());
      assert.equal(row.published_direct, true);
      assert.equal(row.text_unreviewed, undefined);
    });
  });

  it("text-differs com a menção reprovada no texto publicado: recusa mesmo com --published-direct", () => {
    withWeekly(differs("plain-text"), (weeklyRoot, dir) => {
      const log = join(dir, "rot.jsonl");
      const r = runCli([...base, "--time", "17:30", "--published-direct", "--weekly-root", weeklyRoot, "--log", log]);
      assert.equal(r.status, 1);
      assert.equal(existsSync(log), false);
    });
  });
});
