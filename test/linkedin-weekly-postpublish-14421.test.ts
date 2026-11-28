/**
 * test/linkedin-weekly-postpublish-14421.test.ts (#14421)
 *
 * Conferência pós-publicação do artigo semanal do LinkedIn: definição da task
 * local (fireAt em BRT, prompt que aponta para o roteiro), julgamento da
 * âncora "diar.ia.br" do artigo publicado, e-mail ao editor, e o guard de que
 * o Passo 9 da skill não volta a depender de o editor avisar.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ARTICLE_MENTION_DOM_SNIPPET,
  ARTICLE_MENTION_REL,
  POSTPUBLISH_TASK_PLAYBOOK,
  auditArticleMentionAnchor,
  brtFireAt,
  buildPostPublishTaskSpec,
  countExpectedMentionAnchors,
  formatPostPublishAlert,
  parseArticleDomJson,
  postPublishTaskId,
} from "../scripts/lib/linkedin-weekly-postpublish.ts";
import { configArticleTime, runArticleAudit } from "../scripts/linkedin-weekly-postpublish-check.ts";

const ROOT = resolve(import.meta.dirname, "..");
const HTML_WITH_MENTION =
  '<p>Esta é a semana da <a href="https://www.linkedin.com/company/diar.ia.br/">diar.ia.br</a>, com três notícias.</p>' +
  '<p><a href="https://diar.ia.br/?utm_content=cta">Assine</a></p>';
const HTML_NO_MENTION = "<p>Semana sem a marca na abertura.</p>";

describe("brtFireAt", () => {
  it("soma o atraso em BRT com offset -03:00", () => {
    assert.equal(brtFireAt("261130", "09:30"), "2026-11-30T09:50:00-03:00");
  });
  it("vira o dia e o mês", () => {
    assert.equal(brtFireAt("261130", "23:50", 20), "2026-12-01T00:10:00-03:00");
  });
  it("recusa data ou horário inválidos", () => {
    assert.throws(() => brtFireAt("26113", "09:30"));
    // Data com formato certo mas inexistente: antes rolava para o mês seguinte em silêncio.
    assert.throws(() => brtFireAt("261332", "09:30"), /não existe/);
    assert.throws(() => brtFireAt("261131", "09:30"), /não existe/);
    assert.throws(() => brtFireAt("260230", "09:30"), /não existe/);
    assert.throws(() => brtFireAt("261130", "9:30"));
  });
});

describe("buildPostPublishTaskSpec", () => {
  it("monta taskId por ciclo, fireAt 20 min depois e prompt que aponta para o roteiro", () => {
    const s = buildPostPublishTaskSpec({ cycle: "26w48", publishMonday: "261130", publishTime: "09:30" });
    assert.equal(s.taskId, "diaria-ln-semanal-conferencia-26w48");
    assert.equal(s.taskId, postPublishTaskId("26w48"));
    assert.equal(s.fireAt, "2026-11-30T09:50:00-03:00");
    assert.match(s.prompt, /CICLO=26w48, SEGUNDA=261130 e HORARIO=09:30/);
    assert.ok(s.prompt.includes(POSTPUBLISH_TASK_PLAYBOOK.replace(/\//g, "\\")));
    assert.match(s.prompt, /nunca pergunte nada/);
  });
  it("o roteiro apontado existe e cobre menção, âncora, --record e e-mail", () => {
    const p = join(ROOT, POSTPUBLISH_TASK_PLAYBOOK);
    assert.ok(existsSync(p));
    const md = readFileSync(p, "utf8");
    for (const s of [
      "weekly-feed-post-mention-audit.ts --snippet",
      "--article-snippet",
      "--article-dom-json",
      "--record --date {SEGUNDA} --kind linkedin_article",
      "--alert --date {SEGUNDA}",
    ]) {
      assert.ok(md.includes(s), `roteiro sem "${s}"`);
    }
  });
});

describe("configArticleTime", () => {
  it("lê o horário do artigo do config (default 09:30 com a rotação desligada)", () => {
    assert.equal(configArticleTime({ publishing: { social: { linkedin_weekly_article_time: "10:15" } } }, "261130"), "10:15");
    assert.equal(configArticleTime({}, "261130"), "09:30");
  });
});

describe("auditArticleMentionAnchor", () => {
  it("conta só as âncoras para a página no render", () => {
    assert.equal(countExpectedMentionAnchors(HTML_WITH_MENTION), 1);
    assert.equal(countExpectedMentionAnchors(HTML_NO_MENTION), 0);
  });
  it("ok quando a âncora aponta para a página (com ou sem www/barra)", () => {
    const a = auditArticleMentionAnchor(
      { root: ".reader-article-content", anchors: [{ text: "diar.ia.br", base: "https://linkedin.com/company/diar.ia.br" }] },
      HTML_WITH_MENTION,
    );
    assert.equal(a.status, "ok");
  });
  it("rewritten quando o LinkedIn trocou o href para o site (#10385)", () => {
    const a = auditArticleMentionAnchor({ root: ".reader-article-content", anchors: [{ text: "diar.ia.br", base: "http://diar.ia.br/" }] }, HTML_WITH_MENTION);
    assert.equal(a.status, "rewritten");
    assert.match(a.message, /http:\/\/diar\.ia\.br/);
    assert.match(a.message, /https:\/\/www\.linkedin\.com\/company\/diar\.ia\.br\//);
  });
  it("missing quando a âncora sumiu do corpo", () => {
    const a = auditArticleMentionAnchor({ root: ".reader-article-content", anchors: [{ text: "Assine", base: "https://diar.ia.br/" }] }, HTML_WITH_MENTION);
    assert.equal(a.status, "missing");
  });
  it("inconclusivo (nunca ok) quando o snippet não identificou o corpo do artigo", () => {
    // Página inteira com link de cabeçalho para a página: antes do fix o fallback `main` daria ok falso.
    const a = auditArticleMentionAnchor(
      { root: null, anchors: [{ text: "diar.ia.br", base: "https://www.linkedin.com/company/diar.ia.br/" }] },
      HTML_WITH_MENTION,
    );
    assert.equal(a.status, "inconclusivo");
    assert.match(a.message, /corpo do artigo publicado não foi identificado/);
  });
  it("snippet não cai na página inteira: sem seletor do corpo devolve root null", () => {
    assert.doesNotMatch(ARTICLE_MENTION_DOM_SNIPPET, /querySelector\("main"\)/);
    assert.doesNotMatch(ARTICLE_MENTION_DOM_SNIPPET, /, article"/);
    assert.match(ARTICLE_MENTION_DOM_SNIPPET, /root: null/);
  });
  it("not-applicable quando o render não tinha a âncora", () => {
    assert.equal(auditArticleMentionAnchor({ root: null, anchors: [] }, HTML_NO_MENTION).status, "not-applicable");
  });
});

describe("parseArticleDomJson", () => {
  it("aceita JSON dentro de JSON (saída do javascript_tool)", () => {
    const inner = JSON.stringify({ url: "https://x/pulse/a", anchors: [{ text: "diar.ia.br", base: "https://x/" }] });
    assert.equal(parseArticleDomJson(JSON.stringify(inner)).anchors.length, 1);
  });
  it("root ausente no JSON vira null (fail-closed)", () => {
    assert.equal(parseArticleDomJson(JSON.stringify({ anchors: [] })).root, null);
    assert.equal(parseArticleDomJson(JSON.stringify({ root: ".reader-article-content", anchors: [] })).root, ".reader-article-content");
  });
  it("propaga o erro do snippet", () => {
    assert.throws(() => parseArticleDomJson(JSON.stringify({ error: "corpo do artigo nao encontrado" })), /snippet falhou/);
  });
});

describe("runArticleAudit", () => {
  it("grava o resultado em _internal/ln-article-mention.json do ciclo", () => {
    const dir = mkdtempSync(join(tmpdir(), "ln-14421-"));
    try {
      writeFileSync(join(dir, "ln-26w48.html"), HTML_WITH_MENTION);
      mkdirSync(join(dir, "_internal"));
      const dom = join(dir, "dom.json");
      writeFileSync(dom, JSON.stringify({ root: ".reader-article-content", anchors: [{ text: "diar.ia.br", base: "http://diar.ia.br/" }] }));
      const a = runArticleAudit({ cycleDir: dir, cycle: "26w48", domJsonPath: dom, now: new Date("2026-11-30T12:50:00Z") });
      assert.equal(a.status, "rewritten");
      const saved = JSON.parse(readFileSync(join(dir, ARTICLE_MENTION_REL), "utf8"));
      assert.equal(saved.status, "rewritten");
      assert.equal(saved.em, "2026-11-30T12:50:00.000Z");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("formatPostPublishAlert", () => {
  it("lista cada problema numerado no corpo", () => {
    const m = formatPostPublishAlert({ cycle: "26w48", publishMonday: "261130", problems: ["menção virou texto", " âncora para o site "] });
    assert.match(m.subject, /26w48/);
    assert.match(m.body, /1\. menção virou texto/);
    assert.match(m.body, /2\. âncora para o site/);
  });
});

describe("SKILL.md Passo 9 (#14421)", () => {
  const skill = readFileSync(join(ROOT, ".claude/skills/diaria-linkedin-semanal/SKILL.md"), "utf8");
  const passo9 = skill.slice(skill.indexOf("## Passo 9"), skill.indexOf("## Reuso do agendamento"));
  it("não pede ao editor que avise antes de agendar", () => {
    assert.ok(passo9.length > 0);
    assert.doesNotMatch(passo9, /me avise antes de agendar/i);
    assert.doesNotMatch(passo9, /quando o editor disser que colou/i);
  });
  it("cria a task de conferência pós-publicação", () => {
    assert.ok(passo9.includes("linkedin-weekly-postpublish-check.ts --task-spec --date {publish-monday}"));
    assert.ok(passo9.includes("mcp__scheduled-tasks__create_scheduled_task"));
    assert.ok(passo9.includes(POSTPUBLISH_TASK_PLAYBOOK));
  });
});
