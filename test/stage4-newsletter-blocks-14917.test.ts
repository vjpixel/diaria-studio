/**
 * test/stage4-newsletter-blocks-14917.test.ts (#14917)
 *
 * Gate 4 da 261207: a tabela de assuntos citados em 2+ newsletters e o intake
 * não chegaram ao editor. O bloco do pré-gate tinha sido reescrito pelo agente
 * (coluna Newsletters trocada por contagens, título inventado) e nada
 * conferia se a apresentação trazia os dois blocos.
 *
 * Protege:
 *   1. `stage4-pregate.ts write` regrava as duas seções do resumo como cópia
 *      LITERAL dos arquivos do script (a versão reescrita some);
 *   2. `check` acusa bloco ausente ou reescrito, registra warn no run-log e
 *      sai 1; com os dois blocos literais, info e exit 0;
 *   3. o `audit-newsletter-intake.ts` grava o bloco do intake com o caminho
 *      da tabela completa.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkBlocksPresented,
  checkGatePresentation,
  injectNewsletterBlocksIntoSummary,
  readNewsletterGateBlock,
  renderNewsletterIntakeGateBlock,
  NEWSLETTER_GATE_BLOCKS,
  GATE_PRESENTATION_REL,
  main as blocksMain,
} from "../scripts/lib/stage4-newsletter-blocks.ts";
import { snapshotStage4Pregate, writeStage4Pregate, PREGATE_SUMMARY_REL, type CheckRunner } from "../scripts/lib/stage4-pregate.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";
import { readDedupBlock } from "../scripts/lib/stage4-dedup.ts"; // #17325: o bloco Dedup também é exigido

const CONSENSUS = [
  "## Assuntos citados em 2+ newsletters (top 10 por score)",
  "| Assunto | Newsletters | Score | Status |",
  "| --- | --- | --- | --- |",
  "| título pendente (blog.google/products/gemini) | The Rundown AI, Ben's Bites, TLDR AI | 82 | Entrou (DESTAQUE) |",
  "| OpenAI lança modelo X | The Rundown AI, TLDR AI | 75 | Saiu: repetido |",
  "",
].join("\n");

const INTAKE_BLOCK = renderNewsletterIntakeGateBlock({
  threads: 12,
  links: 140,
  multiCitedLines: ["## Citados em 2+ newsletters", "Nenhum link citado por 2 ou mais newsletters distintas.", ""],
  pendingSenders: ["news@exemplo.com"],
  fullTablePath: "/x/_internal/newsletter-intake-gate.md",
}).join("\n");

/** Versão que o agente headless gravou na 261207: contagens no lugar da lista, título reescrito. */
const REWRITTEN = [
  "## newsletter_consensus_block",
  "| Assunto | Nº | Score |",
  "| Gemini 4 Live / Live Translate (blog.google) | 3 | 82 |",
  "",
  "## newsletter_intake_block",
  "12 newsletters, 140 links; arquivo: _internal/newsletter-intake-gate.md",
  "",
  "## bloqueios",
  "nenhum",
  "",
].join("\n");

function tmpEdition(name = "261207"): string {
  const root = mkdtempSync(join(tmpdir(), "nl-blocks-14917-"));
  const dir = join(root, name);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "# edição\n");
  writeFileSync(join(dir, "03-social.md"), "## d1\npost\n");
  writeFileSync(join(dir, "_internal", "newsletter-consensus-gate.md"), CONSENSUS);
  writeFileSync(join(dir, "_internal", "newsletter-intake-gate-block.md"), INTAKE_BLOCK);
  return dir;
}

const CLEAN: CheckRunner = (script) =>
  script === "lint-newsletter-md.ts"
    ? { status: 0, stdout: JSON.stringify({ stage: 4, passed: true, checks: [] }), stderr: "" }
    : { status: 0, stdout: "", stderr: "" };

describe("stage4-newsletter-blocks — pré-gate copia literalmente (#14917)", () => {
  it("write do pré-gate troca a versão reescrita pela cópia do arquivo e preserva as outras seções", () => {
    const dir = tmpEdition();
    try {
      writeFileSync(join(dir, PREGATE_SUMMARY_REL), `## fact_check_block\n✅ ok\n\n${REWRITTEN}`);
      snapshotStage4Pregate(dir);
      writeStage4Pregate(dir, { runCheck: CLEAN });
      const summary = readFileSync(join(dir, PREGATE_SUMMARY_REL), "utf8");
      assert.ok(summary.includes(CONSENSUS.trimEnd()), "consenso literal no resumo");
      assert.ok(summary.includes(INTAKE_BLOCK.trimEnd()), "intake literal no resumo");
      assert.ok(!summary.includes("Gemini 4 Live / Live Translate"), "título reescrito removido");
      assert.ok(!summary.includes("| Assunto | Nº | Score |"), "tabela com contagens removida");
      assert.match(summary, /## fact_check_block\n✅ ok/);
      assert.match(summary, /## bloqueios\nnenhum/);
      assert.equal(summary.match(/^## newsletter_consensus_block$/gm)?.length, 1);
      assert.equal(summary.match(/^## newsletter_intake_block$/gm)?.length, 1);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("título de dentro do bloco (## Assuntos ...) não é lido como seção: reinjetar é idempotente", () => {
    const blocks = NEWSLETTER_GATE_BLOCKS.map((b) => ({
      placeholder: b.placeholder,
      text: b.placeholder === "newsletter_consensus_block" ? CONSENSUS.trimEnd() : INTAKE_BLOCK.trimEnd(),
    }));
    const once = injectNewsletterBlocksIntoSummary("## violations_block\n✅\n", blocks);
    const twice = injectNewsletterBlocksIntoSummary(once, blocks);
    assert.equal(twice, once);
    assert.match(once, /## violations_block\n✅/);
  });

  it("arquivo ausente vira aviso visível; intake antigo cai no ponteiro da tabela completa", () => {
    const dir = tmpEdition();
    try {
      rmSync(join(dir, "_internal", "newsletter-consensus-gate.md"));
      rmSync(join(dir, "_internal", "newsletter-intake-gate-block.md"));
      assert.match(readNewsletterGateBlock(dir, NEWSLETTER_GATE_BLOCKS[0]), /⚠️ _internal\/newsletter-consensus-gate\.md ausente/);
      assert.match(readNewsletterGateBlock(dir, NEWSLETTER_GATE_BLOCKS[1]), /⚠️ .*ausente/);
      writeFileSync(join(dir, "_internal", "newsletter-intake-gate.md"), "| Score | Título |\n");
      assert.match(readNewsletterGateBlock(dir, NEWSLETTER_GATE_BLOCKS[1]), /tabela completa: .*newsletter-intake-gate\.md$/);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("stage4-newsletter-blocks — check da apresentação (#14917)", () => {
  it("cenário 261207: resumo em prosa sem as tabelas = os dois ausentes, warn no run-log", () => {
    const dir = tmpEdition();
    try {
      const events: RunLogEvent[] = [];
      const prose = "📋 REVISÃO EDITORIAL — Edição 261207\n12 newsletters, 140 links, 1 remetente pendente.\nD1 ...\n" + readDedupBlock(dir);
      const r = checkGatePresentation(dir, prose, { log: (e) => events.push(e) });
      assert.equal(r.ok, false);
      assert.deepEqual(r.blocks.map((b) => b.present), [true, false, false]);
      assert.equal(events.length, 1);
      assert.equal(events[0].level, "warn");
      assert.equal(events[0].edition, "261207");
      assert.equal(events[0].stage, 4);
      assert.match(events[0].message, /^gate_newsletter_blocks_missing: newsletter_consensus_block, newsletter_intake_block$/);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("bloco reescrito (contagens no lugar da lista de newsletters) não passa", () => {
    const [consensus] = checkBlocksPresented(REWRITTEN, [{ placeholder: "newsletter_consensus_block", text: CONSENSUS }]);
    assert.equal(consensus.present, false);
    assert.ok(consensus.missing_lines.some((l) => l.includes("The Rundown AI, Ben's Bites, TLDR AI")));
  });

  it("os dois blocos literais (com recuo/espaços diferentes) passam, info no run-log", () => {
    const dir = tmpEdition();
    try {
      const events: RunLogEvent[] = [];
      const indented = CONSENSUS.split("\n").map((l) => `  ${l.replace(/ \| /g, "  |  ")}`).join("\n");
      const presented = `📋 REVISÃO EDITORIAL\n\n${indented}\n\n${INTAKE_BLOCK}\n━━━ DESTAQUES ━━━\n${readDedupBlock(dir)}\n`;
      const r = checkGatePresentation(dir, presented, { log: (e) => events.push(e) });
      assert.equal(r.ok, true, JSON.stringify(r.blocks));
      assert.equal(events[0].level, "info");
      assert.match(events[0].message, /gate revisao: blocos de newsletter apresentados/);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("CLI check: exit 1 sem os blocos, 0 com eles, 2 sem o arquivo de apresentação", () => {
    const dir = tmpEdition();
    try {
      const noop = () => {};
      const silentLog = () => true;
      assert.equal(blocksMain(["check", "--edition-dir", dir], noop, noop, silentLog), 2);
      writeFileSync(join(dir, GATE_PRESENTATION_REL), "só prosa\n");
      assert.equal(blocksMain(["check", "--edition-dir", dir], noop, noop, silentLog), 1);
      writeFileSync(join(dir, GATE_PRESENTATION_REL), `${readDedupBlock(dir)}\n${CONSENSUS}\n${INTAKE_BLOCK}`);
      assert.equal(blocksMain(["check", "--edition-dir", dir], noop, noop, silentLog), 0);
      assert.equal(blocksMain(["check"], noop, noop, silentLog), 2);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("render imprime os dois blocos literais sob o nome do placeholder", () => {
    const dir = tmpEdition();
    try {
      let printed = "";
      assert.equal(blocksMain(["render", "--edition-dir", dir], (s) => (printed += s)), 0);
      assert.ok(printed.includes(`## newsletter_consensus_block\n${CONSENSUS.trimEnd()}`));
      assert.ok(printed.includes(`## newsletter_intake_block\n${INTAKE_BLOCK.trimEnd()}`));
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("audit-newsletter-intake grava o bloco do intake (#14917)", () => {
  it("o script escreve newsletter-intake-gate-block.md com o ponteiro da tabela completa", () => {
    const src = readFileSync(new URL("../scripts/audit-newsletter-intake.ts", import.meta.url), "utf8");
    assert.match(src, /newsletter-intake-gate-block\.md/);
    assert.match(src, /renderNewsletterIntakeGateBlock\(/);
    const lines = renderNewsletterIntakeGateBlock({ threads: 2, links: 5, multiCitedLines: [], pendingSenders: [], fullTablePath: "/p/t.md" });
    assert.ok(lines.some((l) => l === "Tabela completa (score, título, newsletter, destino e URL dos 5 links): /p/t.md"));
    assert.ok(lines.some((l) => l.endsWith("nenhum")));
  });
});
