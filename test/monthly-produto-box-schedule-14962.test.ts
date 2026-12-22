/**
 * test/monthly-produto-box-schedule-14962.test.ts (#14962)
 *
 * Decisão do editor (07/12/2026): na Clarice News 2611-12 o box de produto é
 * o quiz até 17/12 e depois o NEWS65; o snippet do quiz (formato de
 * divulgação da diária: sem label, CTA sem seta, `utm_source=diaria`) vale
 * como box de produto com a UTM da Clarice, e os envios avisam quando ele
 * vencer.
 *
 * Regressões cobertas: (1) `monthly-produto-box.ts --force` voltava o NEWS65
 * por cima do quiz (config sem agenda); (2) o snippet do quiz saía sem botão
 * e com `utm_source=diaria`; (3) o box vencia em 17/12 sem aviso nos envios.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyProdutoBoxUtmSource,
  parseProdutoBoxSnippet,
  produtoBoxLinkProblems,
  produtoBoxLiveWarning,
  PRODUTO_BOX_RECORD,
  resolveProdutoBoxSchedule,
  resolveProdutoBoxSnippetName,
  resolveProdutoBoxUtmSource,
} from "../scripts/lib/mensal/monthly-produto-box.ts";
import { readProdutoBoxLiveWarning, runProdutoBox, todayIsoBrt } from "../scripts/monthly-produto-box.ts";
import { draftToEmail } from "../scripts/lib/mensal/monthly-render.ts";

const __dir = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dir, "..");
const CONFIG = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf-8"));

/** Formato real de `data/snippets/quiz-nivel-claude.md` (header resumido). */
const QUIZ = `<!--
nome: Quiz nível
categoria: Divulgação
expires: 2026-12-17
-->

Descubra seu nível no uso de chatbots de IA em 8 perguntas

São situações de trabalho.

[Fazer o teste](https://diar.ia.br/quiz/nivel-ia?utm_source=diaria&utm_medium=email&utm_campaign=delegue-claude&utm_content=caixa-quiz-nivel)
`;

const NEWS65 = `<!--
expires: 2026-12-31
cupom: NEWS65
-->

**DIVULGAÇÃO**

Um assistente que escreve seus posts

→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)
`;

const SCHEDULED_CONFIG = {
  monthly_produto_box: {
    snippet: "news65.md",
    schedule: [{ snippet: "quiz.md", until: "2026-12-17" }],
    utm_source: "clarice",
  },
};

function draft(box: string | null): string {
  return [
    "**DESTAQUE 1 | TEMA**",
    "",
    "Texto 1.",
    "",
    "---",
    "",
    "**DESTAQUE 2 | TEMA**",
    "",
    "Texto 2.",
    "",
    "---",
    ...(box ? ["", box, "", "---"] : []),
    "",
    "**DESTAQUE 3 | TEMA**",
    "",
    "Texto 3.",
    "",
  ].join("\n");
}

describe("#14962 — agenda do box de produto", () => {
  it("quiz até 17/12 (inclusive), depois o snippet padrão", () => {
    assert.equal(resolveProdutoBoxSnippetName(SCHEDULED_CONFIG, "2026-12-07"), "quiz.md");
    assert.equal(resolveProdutoBoxSnippetName(SCHEDULED_CONFIG, "2026-12-17"), "quiz.md");
    assert.equal(resolveProdutoBoxSnippetName(SCHEDULED_CONFIG, "2026-12-18"), "news65.md");
    // sem data a agenda é ignorada (compatível com o #14703)
    assert.equal(resolveProdutoBoxSnippetName(SCHEDULED_CONFIG), "news65.md");
  });

  it("entrada malformada da agenda é ignorada, nunca lança", () => {
    const cfg = { monthly_produto_box: { snippet: "p.md", schedule: [{ snippet: "a.md", until: "17/12" }, { until: "2026-12-31" }, null, "x"] } };
    assert.deepEqual(resolveProdutoBoxSchedule(cfg), []);
    assert.equal(resolveProdutoBoxSnippetName(cfg, "2026-12-01"), "p.md");
  });

  it("platform.config.json: agenda sem entrada vencida (#16115), vale o snippet padrão e a UTM da Clarice", () => {
    // A entrada da aula de 17/12 (até 17/12) saiu do config na limpeza do #16115:
    // o mecanismo da agenda é coberto pelo SCHEDULED_CONFIG acima, não pelo
    // config real, que não pode depender de snippet arquivado.
    assert.equal(resolveProdutoBoxSnippetName(CONFIG, "2026-12-10"), CONFIG.monthly_produto_box.snippet);
    assert.equal(resolveProdutoBoxSnippetName(CONFIG, "2026-12-18"), CONFIG.monthly_produto_box.snippet);
    assert.ok(
      resolveProdutoBoxSchedule(CONFIG).every((e: { snippet: string }) => e.snippet !== "aula-delegue-claude-1712.md"),
      "a agenda não aponta mais para o snippet arquivado",
    );
    assert.equal(resolveProdutoBoxUtmSource(CONFIG), "clarice");
  });
});

describe("#14962 — snippet de divulgação comum como box de produto", () => {
  it("o quiz ganha o label e a seta do botão, e passa no check de link", () => {
    const p = parseProdutoBoxSnippet(QUIZ);
    assert.ok(p.body.startsWith("**DIVULGAÇÃO**\n\nDescubra seu nível"));
    assert.match(p.body, /^→ \[Fazer o teste\]\(https:\/\/diar\.ia\.br\/quiz\/nivel-ia\?/m);
    assert.equal(p.expires, "2026-12-17");
    assert.deepEqual(produtoBoxLinkProblems(p.body), []);
  });

  it("snippet que já tem a seta não ganha outra", () => {
    const p = parseProdutoBoxSnippet(NEWS65);
    assert.equal((p.body.match(/→/g) ?? []).length, 1);
  });

  it("utm_source=diaria vira clarice; link sem utm_source fica intocado", () => {
    const body = applyProdutoBoxUtmSource(parseProdutoBoxSnippet(QUIZ).body, "clarice");
    assert.match(body, /\?utm_source=clarice&utm_medium=email&utm_campaign=delegue-claude/);
    assert.ok(!body.includes("utm_source=diaria"));
    const hotmart = parseProdutoBoxSnippet(NEWS65).body;
    assert.equal(applyProdutoBoxUtmSource(hotmart, "clarice"), hotmart);
    assert.equal(applyProdutoBoxUtmSource(body, null), body);
  });

  it("renderiza como Divulgação com botão para o quiz com a UTM da Clarice", () => {
    const body = applyProdutoBoxUtmSource(parseProdutoBoxSnippet(QUIZ).body, "clarice");
    const html = draftToEmail(draft(body), null, "2611").html;
    assert.match(html, /quiz\/nivel-ia\?utm_source=clarice/);
    assert.ok(!html.includes("utm_source=diaria"));
  });
});

describe("#14962 — CLI com a agenda", () => {
  function setup(draftText: string) {
    const dir = mkdtempSync(join(tmpdir(), "produto-box-14962-"));
    const snippets = join(dir, "snippets");
    const monthly = join(dir, "monthly");
    mkdirSync(snippets);
    mkdirSync(monthly);
    writeFileSync(join(snippets, "quiz.md"), QUIZ);
    writeFileSync(join(snippets, "news65.md"), NEWS65);
    writeFileSync(join(monthly, "draft.md"), draftText);
    return { snippets, monthly };
  }
  const quiet = () => {};

  it("--force até 17/12 mantém o quiz (não volta o NEWS65) e grava a UTM no registro", () => {
    const { snippets, monthly } = setup(draft("**CADASTRO**\n\nAssine.\n\n→ [Assinar](https://diar.ia.br/)"));
    const base = { cycle: "2611-12", monthlyDir: monthly, config: SCHEDULED_CONFIG, snippetsRoot: snippets, dryRun: false, log: quiet };
    assert.equal(runProdutoBox({ ...base, force: false, todayIso: "2026-12-07" }), 0);
    assert.equal(runProdutoBox({ ...base, force: true, todayIso: "2026-12-10" }), 0);
    const out = readFileSync(join(monthly, "draft.md"), "utf8");
    assert.match(out, /quiz\/nivel-ia\?utm_source=clarice/);
    assert.ok(!out.includes("NEWS65"));
    const rec = JSON.parse(readFileSync(join(monthly, "_internal", PRODUTO_BOX_RECORD), "utf8"));
    assert.equal(rec.snippet, "quiz.md");
    assert.equal(rec.expires, "2026-12-17");
    assert.equal(rec.utm_source, "clarice");
  });

  it("depois de 17/12, --force troca para o NEWS65", () => {
    const { snippets, monthly } = setup(draft(null));
    const base = { cycle: "2611-12", monthlyDir: monthly, config: SCHEDULED_CONFIG, snippetsRoot: snippets, dryRun: false, log: quiet };
    assert.equal(runProdutoBox({ ...base, force: false, todayIso: "2026-12-07" }), 0);
    assert.equal(runProdutoBox({ ...base, force: true, todayIso: "2026-12-18" }), 0);
    const out = readFileSync(join(monthly, "draft.md"), "utf8");
    assert.match(out, /NEWS65/);
    assert.ok(!out.includes("quiz/nivel-ia"));
  });

  it("todayIsoBrt usa o fuso de Brasília", () => {
    // 02:00 UTC de 18/12 ainda é 17/12 em BRT
    assert.equal(todayIsoBrt(new Date("2026-12-18T02:00:00Z")), "2026-12-17");
  });
});

describe("#14962 — aviso do box em envio", () => {
  const base = { recordSnippet: "quiz.md", recordExpires: "2026-12-17", configuredSnippet: "quiz.md", cycle: "2611-12" };

  it("válido e igual à agenda: sem aviso", () => {
    assert.equal(produtoBoxLiveWarning(base, "2026-12-10"), null);
  });

  it("vence hoje avisa; vencido avisa com o comando de troca", () => {
    assert.match(produtoBoxLiveWarning(base, "2026-12-17") ?? "", /vence hoje \(2026-12-17\)/);
    const w = produtoBoxLiveWarning({ ...base, configuredSnippet: "news65.md" }, "2026-12-18") ?? "";
    assert.match(w, /venceu em 2026-12-17/);
    assert.match(w, /monthly-produto-box\.ts --cycle 2611-12 --force/);
  });

  it("agenda aponta outro snippet que o do draft: avisa mesmo sem vencimento", () => {
    const w = produtoBoxLiveWarning({ ...base, recordExpires: null, configuredSnippet: "news65.md" }, "2026-12-18") ?? "";
    assert.match(w, /o draft tem quiz\.md, mas a agenda .* aponta news65\.md/);
  });

  it("readProdutoBoxLiveWarning lê registro + config; sem registro é null; ilegível vira aviso", () => {
    const root = mkdtempSync(join(tmpdir(), "produto-box-live-14962-"));
    const dir = join(root, "data", "monthly", "2611-12", "_internal");
    assert.equal(readProdutoBoxLiveWarning("2611-12", "2026-12-18", { rootDir: root, config: SCHEDULED_CONFIG }), null);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "quiz.md", expires: "2026-12-17" }));
    assert.equal(readProdutoBoxLiveWarning("2611-12", "2026-12-10", { rootDir: root, config: SCHEDULED_CONFIG }), null);
    assert.match(readProdutoBoxLiveWarning("2611-12", "2026-12-18", { rootDir: root, config: SCHEDULED_CONFIG }) ?? "", /venceu em 2026-12-17/);
    writeFileSync(join(dir, PRODUTO_BOX_RECORD), "{nao json");
    assert.match(readProdutoBoxLiveWarning("2611-12", "2026-12-18", { rootDir: root, config: SCHEDULED_CONFIG }) ?? "", /ilegível/);
  });

  it("os dois envios da Clarice que saem depois do render ligam o aviso em produção", () => {
    for (const f of ["scripts/clarice-novos-run.ts", "scripts/clarice-envio-run.ts"]) {
      const src = readFileSync(resolve(ROOT, f), "utf8");
      assert.match(src, /readProdutoBoxWarning: \(cycle, sendIsoDate\) => readProdutoBoxLiveWarning\(cycle, sendIsoDate, \{ rootDir \}\)/, f);
      assert.match(src, /deps\.readProdutoBoxWarning\?\.\(/, f);
    }
  });
});
