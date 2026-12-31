/**
 * test/cleanup-preserved-report-section-15651.test.ts (#15651)
 *
 * A tabela de worktrees preservados que o cleanup imprime no fim (#15004)
 * passa a entrar no `report.md` da rodada com `--report`, numa seção
 * `## Worktrees preservados` entre marcadores. Antes, o coordenador anexava à
 * mão (e na rodada 261215 foi preciso). Cobre: formato da seção, idempotência
 * (2ª gravação substitui, não duplica), fail-soft (relatório ausente não é
 * criado, erro de escrita e triagem que falha viram aviso) e a fiação
 * `runTriageWithReport` com um repositório git temporário real.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildPreservedSection,
  upsertPreservedSection,
  renderTriageReport,
  PRESERVED_SECTION_START,
  PRESERVED_SECTION_END,
  PRESERVED_SECTION_HEADING,
  type TriageFacts,
  type TriageDecision,
} from "../scripts/lib/worktree-triage.ts";
import {
  runTriageWithReport,
  writePreservedSectionToReport,
  type ReportIo,
  type TriageDeps,
} from "../scripts/triage-preserved-worktrees.ts";
import { resolveReportArg } from "../scripts/cleanup-merged-worktrees.ts";
import { resolveAgainstMainCheckout } from "../scripts/lib/main-checkout-root.ts";

const NOW_ISO = "2026-12-15T13:00:00.000Z";

const tmpRoots: string[] = [];
after(() => {
  for (const d of tmpRoots) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "preserved-report-15651-"));
  tmpRoots.push(d);
  return d;
}

function row(name: string, branch: string, verdict: TriageDecision["verdict"], blockers: string[]): {
  facts: TriageFacts;
  decision: TriageDecision;
} {
  return {
    facts: {
      path: `/x/.claude/worktrees/${name}`,
      name,
      branch,
      locked: false,
      lockReason: null,
      lockPidAlive: null,
      lastActivityMs: 0,
      dirty: { tracked: 0, untracked: 0, total: 0 },
      unpushedCommits: 11,
      untrackedSize: { files: 0, bytes: 0 },
      pr: { state: "none", prNumbers: [] },
      inUse: false,
      registryReadable: true,
    },
    decision: { verdict, blockers, salvageable: true, idleDays: 40 },
  };
}

const TRIAGE_OUTPUT = renderTriageReport([
  row("agent-a1", "overnight/batch-threads-worker", "manter", ["branch sem PR (trabalho nunca enviado)"]),
]);

const REPORT = "# Relatório overnight 261215\n\n## Unidades\n\n- #1: mergeada\n";

test("seção tem marcadores, H2 e a tabela da triagem, sem o H1 da triagem", () => {
  const block = buildPreservedSection(TRIAGE_OUTPUT, NOW_ISO);
  const lines = block.split("\n");
  assert.equal(lines[0], PRESERVED_SECTION_START);
  assert.equal(lines[1], PRESERVED_SECTION_HEADING);
  assert.equal(lines.at(-1), PRESERVED_SECTION_END);
  assert.ok(block.includes(NOW_ISO));
  assert.ok(!block.includes("# Triagem de worktrees preservados"), "H1 da triagem não entra na seção");
  assert.ok(block.includes("1 worktree(s) avaliado(s), 0 descartável(is) com resgate."));
  assert.ok(block.includes("| worktree | branch |"));
  assert.ok(block.includes("| agent-a1 | overnight/batch-threads-worker | 40 |"));
  assert.ok(block.includes("branch sem PR (trabalho nunca enviado)"));
});

test("triagem que falhou vira linha de aviso no lugar da tabela", () => {
  const block = buildPreservedSection(null, NOW_ISO, "triagem dos preservados falhou (exit 2): git worktree list falhou");
  assert.ok(block.includes("Aviso: triagem dos preservados falhou (exit 2): git worktree list falhou."));
  assert.ok(!block.includes("| worktree |"));
  assert.ok(block.startsWith(PRESERVED_SECTION_START) && block.endsWith(PRESERVED_SECTION_END));
});

test("upsert acrescenta no fim e preserva o relatório", () => {
  const out = upsertPreservedSection(REPORT, buildPreservedSection(TRIAGE_OUTPUT, NOW_ISO));
  assert.ok(out.startsWith(REPORT.trimEnd() + "\n\n" + PRESERVED_SECTION_START));
  assert.ok(out.endsWith(PRESERVED_SECTION_END + "\n"));
});

test("upsert é idempotente: 2ª gravação substitui o bloco, nunca duplica", () => {
  const block = buildPreservedSection(TRIAGE_OUTPUT, NOW_ISO);
  const once = upsertPreservedSection(REPORT, block);
  const twice = upsertPreservedSection(once, block);
  assert.equal(twice, once);

  // Conteúdo novo (outra hora, outra tabela) troca o bloco no lugar.
  const other = buildPreservedSection(renderTriageReport([]), "2026-12-16T01:00:00.000Z");
  const replaced = upsertPreservedSection(once, other);
  assert.equal(replaced.split(PRESERVED_SECTION_START).length - 1, 1);
  assert.equal(replaced.split(PRESERVED_SECTION_HEADING).length - 1, 1);
  assert.ok(replaced.includes("0 worktree(s) avaliado(s)"));
  assert.ok(!replaced.includes("agent-a1"));
  assert.ok(replaced.startsWith(REPORT.trimEnd()));
});

test("upsert não mexe em texto depois do bloco (ex.: bloco do reconcile)", () => {
  const block = buildPreservedSection(TRIAGE_OUTPUT, NOW_ISO);
  const withTail = upsertPreservedSection(REPORT, block) + "\n<!-- overnight-reconcile:start -->\nX\n<!-- overnight-reconcile:end -->\n";
  const again = upsertPreservedSection(withTail, buildPreservedSection(renderTriageReport([]), NOW_ISO));
  assert.ok(again.endsWith("<!-- overnight-reconcile:start -->\nX\n<!-- overnight-reconcile:end -->\n"));
});

test("writePreservedSectionToReport: relatório ausente não é criado (fail-soft)", () => {
  const p = join(tmp(), "report.md");
  const r = writePreservedSectionToReport(p, TRIAGE_OUTPUT, { nowIso: NOW_ISO });
  assert.equal(r.ok, false);
  assert.match(r.message, /não existe/);
  assert.equal(existsSync(p), false);
});

test("writePreservedSectionToReport: grava, e 2ª chamada mantém uma seção só", () => {
  const p = join(tmp(), "report.md");
  writeFileSync(p, REPORT);
  assert.equal(writePreservedSectionToReport(p, TRIAGE_OUTPUT, { nowIso: NOW_ISO }).ok, true);
  assert.equal(writePreservedSectionToReport(p, TRIAGE_OUTPUT, { nowIso: NOW_ISO }).ok, true);
  const content = readFileSync(p, "utf8");
  assert.equal(content.split(PRESERVED_SECTION_START).length - 1, 1);
  assert.ok(content.startsWith(REPORT.trimEnd()));
});

test("writePreservedSectionToReport: erro de escrita vira aviso, nunca lança", () => {
  const io: ReportIo = {
    exists: () => true,
    read: () => REPORT,
    write: () => {
      throw new Error("EACCES");
    },
  };
  const r = writePreservedSectionToReport("/r/report.md", TRIAGE_OUTPUT, { nowIso: NOW_ISO }, io);
  assert.equal(r.ok, false);
  assert.match(r.message, /EACCES/);
});

function deps(logs: string[]): TriageDeps {
  return {
    prsForBranch: () => [],
    listActiveSessions: () => ({ sessions: [], readable: true }),
    isPidAlive: () => null,
    removeWorktree: () => {
      throw new Error("removeWorktree não pode ser chamado pela triagem do relatório");
    },
    nowMs: Date.parse(NOW_ISO),
    log: (l) => logs.push(l),
  };
}

function initRepo(): string {
  const d = tmp();
  const git = (...a: string[]) => {
    const r = spawnSync("git", a, { cwd: d, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "master");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  return d;
}

test("runTriageWithReport: triagem real grava a seção e mantém o stdout", () => {
  const repo = initRepo();
  const report = join(tmp(), "report.md");
  writeFileSync(report, REPORT);
  const logs: string[] = [];
  const code = runTriageWithReport({}, repo, deps(logs), report);
  assert.equal(code, 0);
  assert.ok(logs.some((l) => l.includes("# Triagem de worktrees preservados")), "a tabela segue no stdout");
  const content = readFileSync(report, "utf8");
  assert.ok(content.includes(PRESERVED_SECTION_HEADING));
  assert.ok(content.includes("0 worktree(s) avaliado(s)"));
  // 2ª rodada do cleanup no mesmo relatório: uma seção só.
  runTriageWithReport({}, repo, deps([]), report);
  assert.equal(readFileSync(report, "utf8").split(PRESERVED_SECTION_START).length - 1, 1);
});

test("runTriageWithReport: --discard nunca passa para a triagem do relatório", () => {
  const repo = initRepo();
  const report = join(tmp(), "report.md");
  writeFileSync(report, REPORT);
  const logs: string[] = [];
  const code = runTriageWithReport({ discard: "true" }, repo, deps(logs), report);
  assert.equal(code, 0);
  assert.ok(!logs.some((l) => l.includes("descarte:")), "não entrou no modo descarte");
});

test("runTriageWithReport: triagem que falha vira aviso na seção, exit da triagem preservado", () => {
  const notRepo = tmp();
  const report = join(tmp(), "report.md");
  writeFileSync(report, REPORT);
  const logs: string[] = [];
  const code = runTriageWithReport({}, join(notRepo, "nao-existe"), deps(logs), report);
  assert.equal(code, 2);
  const content = readFileSync(report, "utf8");
  assert.ok(content.includes(PRESERVED_SECTION_HEADING));
  assert.match(content, /Aviso: triagem dos preservados falhou \(exit 2\)/);
});

test("#16107 — triagem que falha COM extraOutput deixa no relatório o aviso e a tabela dos travados", () => {
  const notRepo = tmp();
  const report = join(tmp(), "report.md");
  writeFileSync(report, REPORT);
  const extra = "Travados preservados pelo cleanup (#16107):\n\n| agent-x | overnight/fix-1 | claude agent | PR aberta |";
  const code = runTriageWithReport({}, join(notRepo, "nao-existe"), deps([]), report, undefined, extra);
  assert.equal(code, 2);
  const content = readFileSync(report, "utf8");
  assert.match(content, /Aviso: triagem dos preservados falhou \(exit 2\)/);
  assert.ok(content.includes("Travados preservados pelo cleanup (#16107):"));
  assert.ok(content.includes("| agent-x | overnight/fix-1 | claude agent | PR aberta |"));
});

test("#16107 — triagem que falha SEM extraOutput (ou vazio) sai como antes", () => {
  for (const extra of [undefined, "", "  \n"]) {
    const report = join(tmp(), "report.md");
    writeFileSync(report, REPORT);
    runTriageWithReport({}, join(tmp(), "nao-existe"), deps([]), report, undefined, extra);
    const content = readFileSync(report, "utf8");
    assert.match(content, /Aviso: triagem dos preservados falhou \(exit 2\)/);
    assert.ok(!content.includes("Travados preservados"));
  }
});

test("runTriageWithReport sem reportPath não escreve nada", () => {
  const repo = initRepo();
  const report = join(tmp(), "report.md");
  writeFileSync(report, REPORT);
  runTriageWithReport({}, repo, deps([]), undefined);
  assert.equal(readFileSync(report, "utf8"), REPORT);
});

test("resolveReportArg: flag sem valor não vira caminho; relativo resolve contra o checkout principal", () => {
  assert.equal(resolveReportArg(undefined), undefined);
  assert.equal(resolveReportArg("true"), undefined);
  assert.equal(resolveReportArg("  "), undefined);
  assert.equal(resolveReportArg("data/overnight/261215/report.md"), resolveAgainstMainCheckout("data/overnight/261215/report.md"));
});
