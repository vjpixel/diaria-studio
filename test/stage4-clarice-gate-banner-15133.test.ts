/**
 * test/stage4-clarice-gate-banner-15133.test.ts (#15133)
 *
 * Gate 4 da 261209: a Clarice respondeu sem revisar (sonda com 0 sugestões,
 * `probe_empty`), o Stage 2 seguiu com o texto humanizado e registrou as
 * pendências, e newsletter e social foram aprovados sem a revisão: o aviso
 * era só mais uma linha da lista de warnings dos invariantes.
 *
 * Decisão do editor: aviso forte, sem bloquear. Protege:
 *   1. com a Clarice pendente (newsletter e/ou social), o banner existe,
 *      cita cada pendência e diz que aprovar segue liberado;
 *   2. `check` da apresentação sai 1 sem o banner e 0 com ele, e registra
 *      `warn` `gate_clarice_unavailable` no run-log nos dois casos;
 *   3. com a Clarice em dia, nada muda: sem banner, sem exigência, sem log;
 *   4. o `write` do pré-gate injeta o banner no resumo e o tira quando a
 *      pendência some;
 *   5. o template do gate tem o placeholder no topo do resumo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLARICE_BANNER_TITLE,
  CLARICE_GATE_PLACEHOLDER,
  collectClaricePending,
  readClariceGateBlock,
  renderClariceUnavailableBlock,
} from "../scripts/lib/stage4-clarice-gate-banner.ts";
import {
  checkGatePresentation,
  GATE_PRESENTATION_REL,
  injectNewsletterBlocks,
  main as blocksMain,
} from "../scripts/lib/stage4-newsletter-blocks.ts";
import { readDedupBlock } from "../scripts/lib/stage4-dedup.ts"; // #17325: o bloco Dedup também é exigido
import { PREGATE_SUMMARY_REL } from "../scripts/lib/stage4-pregate.ts";
import { CLARICE_PENDING_REL } from "../scripts/lib/diaria/clarice-pending.ts";
import { computeSectionHashes } from "../scripts/lib/social-lint-rules.ts";
import type { RunLogEvent } from "../scripts/lib/run-log.ts";

const CONSENSUS = "## Assuntos citados em 2+ newsletters (top 10 por score)\n| A | B |\n";
const INTAKE = "## Intake de newsletters (1 newsletter(s), 2 link(s))\nTabela completa: /x/t.md\n";
const SOCIAL = "# Social\n\n## d1\nPost do D1 sobre um modelo novo.\n\n## d2\nPost do D2.\n";

function tmpEdition(): string {
  const root = mkdtempSync(join(tmpdir(), "clarice-banner-15133-"));
  const dir = join(root, "261209");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), "# edição\n");
  writeFileSync(join(dir, "03-social.md"), SOCIAL);
  writeFileSync(join(dir, "_internal", "newsletter-consensus-gate.md"), CONSENSUS);
  writeFileSync(join(dir, "_internal", "newsletter-intake-gate-block.md"), INTAKE);
  return dir;
}

/** Marcador do Stage 2 como na 261209: Clarice respondeu sem revisar. */
function markNewsletterPending(dir: string): void {
  writeFileSync(
    join(dir, CLARICE_PENDING_REL),
    JSON.stringify({
      reason: "clarice_unavailable",
      skipped_at: "2026-12-09T01:50:00.000Z",
      source: "_internal/02-pre-clarice.md",
      edition: "261209",
      last_reason: "a Clarice respondeu sem revisar (sonda de erro conhecido com 0 sugestões, probe_empty)",
    }),
  );
}

/** Registro do humanizador com a Clarice pendente na seção d1 do social (#13848). */
function markSocialPending(dir: string): void {
  const h = computeSectionHashes(SOCIAL).main_d1;
  writeFileSync(
    join(dir, "_internal", ".humanizer-run.json"),
    JSON.stringify({
      version: 1,
      humanizador: [h],
      humanizador_unchanged: [],
      clarice: [],
      clarice_unchanged: [],
      clarice_pending: [{ hash: h, reason: "clarice_unavailable", detail: "exit 6 clarice_unavailable — probe_empty", at: "2026-12-09T01:55:00.000Z" }],
      runs: [],
    }),
  );
}

const cleanup = (dir: string) => rmSync(join(dir, ".."), { recursive: true, force: true });

describe("banner da Clarice no gate 4 (#15133)", () => {
  it("cenário 261209: newsletter + social pendentes = banner com as duas pendências e aprovação liberada", () => {
    const dir = tmpEdition();
    try {
      markNewsletterPending(dir);
      markSocialPending(dir);
      const pending = collectClaricePending(dir);
      assert.deepEqual(pending.map((v) => v.rule), ["clarice-pending", "social-clarice-pending"]);
      const banner = readClariceGateBlock(dir);
      assert.ok(banner.includes(CLARICE_BANNER_TITLE));
      assert.match(banner, /^Newsletter: clarice não rodou \(clarice_unavailable\)/m);
      assert.match(banner, /^Social: main_d1: Clarice não rodou no social \(clarice_unavailable: exit 6 clarice_unavailable — probe_empty\)/m);
      assert.match(banner, /Aprovar continua liberado \(decisão do editor, #15133\)/);
      assert.ok(!banner.includes("⚠️"), "o prefixo do invariante social sai: o banner tem o próprio destaque");
    } finally {
      cleanup(dir);
    }
  });

  it("Clarice em dia: bloco vazio", () => {
    const dir = tmpEdition();
    try {
      assert.deepEqual(collectClaricePending(dir), []);
      assert.equal(readClariceGateBlock(dir), "");
      assert.equal(renderClariceUnavailableBlock([]), "");
    } finally {
      cleanup(dir);
    }
  });

  it("check: apresentação sem o banner sai 1 e registra warn; com o banner sai 0 e registra warn", () => {
    const dir = tmpEdition();
    try {
      markNewsletterPending(dir);
      const base = `📋 REVISÃO EDITORIAL — Edição 261209\n\n${readDedupBlock(dir)}\n${CONSENSUS}\n${INTAKE}`;

      const without: RunLogEvent[] = [];
      const r1 = checkGatePresentation(dir, base, { log: (e) => without.push(e) });
      assert.equal(r1.ok, false, "sem o banner o gate não passa no check");
      assert.equal(r1.clarice_unavailable, true);
      const w1 = without.find((e) => e.message.startsWith("gate_clarice_unavailable"));
      assert.ok(w1, "registro do aviso no run-log");
      assert.equal(w1.level, "warn");
      assert.match(w1.message, /NÃO está no resumo/);

      const withBanner: RunLogEvent[] = [];
      const presented = `${readClariceGateBlock(dir)}\n\n${base}`;
      const r2 = checkGatePresentation(dir, presented, { log: (e) => withBanner.push(e) });
      assert.equal(r2.ok, true, JSON.stringify(r2.blocks));
      const w2 = withBanner.find((e) => e.message.startsWith("gate_clarice_unavailable"));
      assert.ok(w2);
      assert.equal(w2.level, "warn", "o aviso fica no run-log mesmo apresentado (decisão do editor)");
      assert.equal((w2.details as { presented: boolean }).presented, true);

      const noop = () => {};
      writeFileSync(join(dir, GATE_PRESENTATION_REL), base);
      assert.equal(blocksMain(["check", "--edition-dir", dir], noop, noop, () => true), 1);
      writeFileSync(join(dir, GATE_PRESENTATION_REL), presented);
      assert.equal(blocksMain(["check", "--edition-dir", dir], noop, noop, () => true), 0);
    } finally {
      cleanup(dir);
    }
  });

  it("Clarice em dia: check não exige banner nem registra o aviso", () => {
    const dir = tmpEdition();
    try {
      const events: RunLogEvent[] = [];
      const r = checkGatePresentation(dir, `${readDedupBlock(dir)}\n${CONSENSUS}\n${INTAKE}`, { log: (e) => events.push(e) });
      assert.equal(r.ok, true);
      assert.equal(r.clarice_unavailable, false);
      assert.equal(r.blocks.length, 3);
      assert.ok(!events.some((e) => e.message.startsWith("gate_clarice_unavailable")));
    } finally {
      cleanup(dir);
    }
  });

  it("render imprime o banner sob o placeholder só com a Clarice pendente", () => {
    const dir = tmpEdition();
    try {
      let clean = "";
      blocksMain(["render", "--edition-dir", dir], (s) => (clean += s));
      assert.ok(!clean.includes(CLARICE_GATE_PLACEHOLDER));
      markSocialPending(dir);
      let pending = "";
      blocksMain(["render", "--edition-dir", dir], (s) => (pending += s));
      assert.ok(pending.includes(`## ${CLARICE_GATE_PLACEHOLDER}\n`));
      assert.ok(pending.includes(CLARICE_BANNER_TITLE));
    } finally {
      cleanup(dir);
    }
  });

  it("inject grava o banner no resumo do pré-gate e o tira quando a pendência some", () => {
    const dir = tmpEdition();
    try {
      writeFileSync(join(dir, PREGATE_SUMMARY_REL), "## violations_block\n✅\n");
      markNewsletterPending(dir);
      injectNewsletterBlocks(dir);
      const withBanner = readFileSync(join(dir, PREGATE_SUMMARY_REL), "utf8");
      assert.equal(withBanner.match(new RegExp(`^## ${CLARICE_GATE_PLACEHOLDER}$`, "gm"))?.length, 1);
      assert.ok(withBanner.includes(CLARICE_BANNER_TITLE));
      injectNewsletterBlocks(dir);
      assert.equal(readFileSync(join(dir, PREGATE_SUMMARY_REL), "utf8"), withBanner, "reinjetar é idempotente");

      rmSync(join(dir, CLARICE_PENDING_REL));
      injectNewsletterBlocks(dir);
      const after = readFileSync(join(dir, PREGATE_SUMMARY_REL), "utf8");
      assert.ok(!after.includes(CLARICE_GATE_PLACEHOLDER), "seção velha removida com a Clarice retomada");
      assert.match(after, /## violations_block\n✅/);
      assert.match(after, /## newsletter_consensus_block\n/);
    } finally {
      cleanup(dir);
    }
  });

  it("template do gate 4 traz {clarice_unavailable_block} no topo do resumo", () => {
    const gate = readFileSync(new URL("../.claude/agents/orchestrator-stage-4-gate.md", import.meta.url), "utf8");
    const header = gate.indexOf("📋 REVISÃO EDITORIAL — Edição {AAMMDD}");
    const placeholder = gate.indexOf(`{${CLARICE_GATE_PLACEHOLDER}}`, header);
    const destaques = gate.indexOf("━━━ DESTAQUES", header);
    assert.ok(header > 0 && placeholder > header && placeholder < destaques, "placeholder antes dos destaques");
    assert.ok(placeholder < gate.indexOf("{newsletter_consensus_block}", header), "banner antes dos blocos de newsletter");
  });
});
