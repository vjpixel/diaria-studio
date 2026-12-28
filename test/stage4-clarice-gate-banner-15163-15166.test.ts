/**
 * test/stage4-clarice-gate-banner-15163-15166.test.ts (#15163, #15166)
 *
 * Follow-ups do banner da Clarice no gate 4 (#15133, PR #15162).
 *
 * #15166 — o banner é o único bloco de cópia literal cujo texto varia sem a
 * pendência mudar: `--edition-dir` como foi passado e `last_attempt_at` do
 * marcador. Caso A: o editor escolhe "esperar a API", o `resume` falha de
 * novo e o banner já apresentado deixa de bater com o recalculado. Caso B:
 * pré-gate e gate passam `--edition-dir` em formas diferentes. Nos dois o
 * `check` saía 1 e a sessão colava um segundo banner. Protege: o `check`
 * aceita o banner com caminho/horário diferentes e continua exigindo o banner
 * (e cada pendência) de verdade.
 *
 * #15163 — aprovar pelo painel `/revisao` (fast-path `stage4-decision.ts
 * --read` com `usable: true`) e `--no-gates` (`auto_approve`) pulavam o
 * resumo e o `check`: nem banner nem `warn` `gate_clarice_unavailable`.
 * Protege: o `--read` usável grava o warn (`via: painel`) e devolve o banner;
 * o `record --via auto_approve` grava e imprime; o painel do Studio recebe o
 * banner no resumo do gate.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  CLARICE_BANNER_TITLE,
  main as bannerMain,
  normalizeClariceBannerLine,
  readClariceGateBlock,
  recordClariceGateUnavailable,
} from "../scripts/lib/stage4-clarice-gate-banner.ts";
import { checkGatePresentation } from "../scripts/lib/stage4-newsletter-blocks.ts";
import { readDedupBlock } from "../scripts/lib/stage4-dedup.ts"; // #17325: o bloco Dedup também é exigido
import {
  computeGateContentHashes,
  readStage4DecisionForConsumption,
  writeStage4ApprovedDecision,
} from "../scripts/lib/stage4-decision.ts";
import { buildClariceUnavailable, buildGateSummary } from "../scripts/studio-ui/studio-gate.ts";
import { CLARICE_PENDING_REL } from "../scripts/lib/diaria/clarice-pending.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";

const CONSENSUS = "## Assuntos citados em 2+ newsletters (top 10 por score)\n| A | B |\n";
const INTAKE = "## Intake de newsletters (1 newsletter(s), 2 link(s))\nTabela completa: /x/t.md\n";
const CONTENT_FILES = ["02-reviewed.md", "03-social.md"];

function tmpEdition(): string {
  const root = mkdtempSync(join(tmpdir(), "clarice-banner-15163-"));
  const dir = join(root, "data", "editions", "261209");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "# edição\n");
  writeFileSync(join(dir, "03-social.md"), "# Social\n\n## d1\nPost.\n");
  writeFileSync(join(dir, "_internal", "newsletter-consensus-gate.md"), CONSENSUS);
  writeFileSync(join(dir, "_internal", "newsletter-intake-gate-block.md"), INTAKE);
  return dir;
}

const rootOf = (dir: string) => resolve(dir, "..", "..", "..");
const cleanup = (dir: string) => rmSync(rootOf(dir), { recursive: true, force: true });

function markPending(dir: string, extra: Record<string, string> = {}): void {
  writeFileSync(
    join(dir, CLARICE_PENDING_REL),
    JSON.stringify({
      reason: "clarice_unavailable",
      skipped_at: "2026-12-09T01:50:00.000Z",
      source: "_internal/02-pre-clarice.md",
      edition: "261209",
      ...extra,
    }),
  );
}

// Sem resultado de dedup na fixture, o bloco é o mesmo texto para qualquer diretório.
const dedupNotRun = () => {
  const dir = tmpEdition();
  const text = readDedupBlock(dir);
  cleanup(dir);
  return text;
};
const base = `📋 REVISÃO EDITORIAL — Edição 261209\n\n${dedupNotRun()}\n${CONSENSUS}\n${INTAKE}`;
const noLog = () => {};

describe("#15166: banner conferido sem caminho e sem horário da última tentativa", () => {
  it("caso A: resume falhou de novo depois da apresentação = check segue 0 com o banner já apresentado", () => {
    const dir = tmpEdition();
    try {
      markPending(dir, { last_attempt_at: "2026-12-09T09:00:00.000Z", last_outcome: "failed:6", last_reason: "a Clarice não respondeu em 60s." });
      const presented = `${readClariceGateBlock(dir)}\n\n${base}`;
      markPending(dir, { last_attempt_at: "2026-12-09T10:30:00.000Z", last_outcome: "failed:6", last_reason: "certificado TLS recusado." });
      assert.notEqual(readClariceGateBlock(dir), presented.split("\n\n")[0], "o banner recalculado mudou");
      const r = checkGatePresentation(dir, presented, { log: noLog });
      assert.equal(r.ok, true, JSON.stringify(r.blocks));
    } finally {
      cleanup(dir);
    }
  });

  it("caso B: pré-gate com --edition-dir relativo e barra final, gate com o absoluto = check 0", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const rel = `${relative(process.cwd(), dir)}/`;
      const fromPregate = readClariceGateBlock(rel);
      assert.ok(fromPregate.includes(`--edition-dir ${rel}`), "o banner traz o caminho como foi passado");
      const r = checkGatePresentation(dir, `${fromPregate}\n\n${base}`, { log: noLog });
      assert.equal(r.ok, true, JSON.stringify(r.blocks));
    } finally {
      cleanup(dir);
    }
  });

  it("caminho com espaço (OneDrive no Windows) vira <DIR> inteiro, com e sem --edition depois", () => {
    assert.equal(
      normalizeClariceBannerLine("Retomar: npx tsx scripts/clarice-pending.ts resume --edition-dir C:/Users/x/OneDrive - Pessoal/data/editions/261209 --edition 261209"),
      "Retomar: npx tsx scripts/clarice-pending.ts resume --edition-dir <DIR> --edition 261209",
    );
    assert.equal(
      normalizeClariceBannerLine("registrar com npx tsx scripts/check-humanizer-social.ts --record-run --step clarice --edition-dir /a b/261209/"),
      "registrar com npx tsx scripts/check-humanizer-social.ts --record-run --step clarice --edition-dir <DIR>",
    );
  });

  it("a frase da última tentativa sai inteira, mesmo com ponto no motivo", () => {
    assert.equal(
      normalizeClariceBannerLine("Newsletter: clarice não rodou (x): sem revisão. Última tentativa de retomar em 2026-12-09T10:30:00.000Z, failed:6: timeout em 60s. tente de novo. Retomar antes de aprovar: cmd"),
      "Newsletter: clarice não rodou (x): sem revisão. Retomar antes de aprovar: cmd",
    );
  });

  it("o check continua exigindo o banner: sem ele sai 1; com uma pendência a mais também", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      assert.equal(checkGatePresentation(dir, base, { log: noLog }).ok, false);
      const onlyTitle = `${CLARICE_BANNER_TITLE}\n\n${base}`;
      assert.equal(checkGatePresentation(dir, onlyTitle, { log: noLog }).ok, false, "só o título não basta");
    } finally {
      cleanup(dir);
    }
  });
});

describe("#15163: aviso da Clarice nos caminhos sem check (painel e auto_approve)", () => {
  it("fast-path do painel: --read usável com a Clarice pendente grava warn via painel e devolve o banner", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      writeStage4ApprovedDecision(dir, {
        now: () => new Date(Date.now() + 60_000),
        contentHashes: computeGateContentHashes(dir, CONTENT_FILES),
      });
      const events: RunLogEvent[] = [];
      const r = readStage4DecisionForConsumption(dir, CONTENT_FILES, { log: (e) => events.push(e) });
      assert.equal(r.usable, true);
      assert.ok(r.clarice_unavailable_block?.includes(CLARICE_BANNER_TITLE));
      const w = events.find((e) => e.message.startsWith("gate_clarice_unavailable"));
      assert.ok(w, "warn gravado no caminho do painel");
      assert.equal(w.level, "warn");
      assert.equal(w.edition, "261209");
      assert.equal((w.details as { via: string }).via, "painel");
    } finally {
      cleanup(dir);
    }
  });

  it("fast-path do painel com a Clarice em dia: sem banner e sem log", () => {
    const dir = tmpEdition();
    try {
      writeStage4ApprovedDecision(dir, {
        now: () => new Date(Date.now() + 60_000),
        contentHashes: computeGateContentHashes(dir, CONTENT_FILES),
      });
      const events: RunLogEvent[] = [];
      const r = readStage4DecisionForConsumption(dir, CONTENT_FILES, { log: (e) => events.push(e) });
      assert.equal(r.usable, true);
      assert.equal(r.clarice_unavailable_block, undefined);
      assert.equal(events.length, 0);
    } finally {
      cleanup(dir);
    }
  });

  it("decisão não usável (stale) não loga: o fluxo normal passa pelo check", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      writeStage4ApprovedDecision(dir, { now: () => new Date(Date.now() + 60_000) });
      const events: RunLogEvent[] = [];
      const r = readStage4DecisionForConsumption(dir, CONTENT_FILES, { log: (e) => events.push(e) });
      assert.equal(r.usable, false);
      assert.equal(r.clarice_unavailable_block, undefined);
      assert.equal(events.length, 0);
    } finally {
      cleanup(dir);
    }
  });

  it("auto_approve: record --via auto_approve imprime o banner, grava o warn e sai 0", () => {
    const dir = tmpEdition();
    try {
      markPending(dir);
      const events: RunLogEvent[] = [];
      let out = "";
      const code = bannerMain(["record", "--edition-dir", dir, "--via", "auto_approve"], (s) => (out += s), noLog, (e) => events.push(e));
      assert.equal(code, 0);
      assert.ok(out.includes(CLARICE_BANNER_TITLE));
      assert.equal(events.length, 1);
      assert.equal((events[0].details as { via: string }).via, "auto_approve");
      assert.equal(events[0].level, "warn");
    } finally {
      cleanup(dir);
    }
  });

  it("record com a Clarice em dia não grava nada; uso inválido sai 2", () => {
    const dir = tmpEdition();
    try {
      const events: RunLogEvent[] = [];
      assert.deepEqual(recordClariceGateUnavailable(dir, "auto_approve", { log: (e) => events.push(e) }), { banner: "", logged: false });
      assert.equal(events.length, 0);
      assert.equal(bannerMain(["record", "--edition-dir", dir, "--via", "sim"], noLog, noLog, noLog), 2);
      assert.equal(bannerMain(["record", "--edition-dir", dir], noLog, noLog, noLog), 2);
    } finally {
      cleanup(dir);
    }
  });

  it("painel do Studio: o resumo do gate traz o banner (vazio com a Clarice em dia)", () => {
    const dir = tmpEdition();
    try {
      assert.equal(buildClariceUnavailable(dir), "");
      markPending(dir);
      const summary = buildGateSummary(rootOf(dir), "261209");
      assert.ok(summary.clariceUnavailable.includes(CLARICE_BANNER_TITLE));
      assert.ok(summary.checklist.every((c) => !/clarice/i.test(c.label)), "aviso, não item bloqueante do checklist");
    } finally {
      cleanup(dir);
    }
  });

  it("rv-gate.js desenha o banner no topo e revisao.html tem o container", () => {
    const js = readFileSync(new URL("../scripts/studio-ui/public/rv-gate.js", import.meta.url), "utf8");
    assert.match(js, /renderClarice\(summary\.clariceUnavailable\)/);
    const html = readFileSync(new URL("../scripts/studio-ui/public/revisao.html", import.meta.url), "utf8");
    const clarice = html.indexOf('id="rv-gate-clarice"');
    assert.ok(clarice > 0 && clarice < html.indexOf('id="rv-gate-checklist"'), "banner antes do checklist");
  });

  it("playbooks: o fast-path imprime o banner do --read e o auto_approve roda o record", () => {
    const gate = readFileSync(new URL("../.claude/agents/orchestrator-stage-4-gate.md", import.meta.url), "utf8");
    assert.match(gate, /apresentar só o `clarice_unavailable_block` do JSON/);
    const pre = readFileSync(new URL("../.claude/agents/orchestrator-stage-4.md", import.meta.url), "utf8");
    assert.match(pre, /stage4-clarice-gate-banner\.ts record --edition-dir \{EDITION_DIR\} --via auto_approve/);
  });
});
