#!/usr/bin/env npx tsx
/**
 * scripts/eval-prompt-regression.ts (#8143)
 *
 * Eval de regressão de prompt: re-executa `writer-destaque`/`social-writer`
 * (candidato = versão em disco, baseline = versão em `--baseline-ref`, default
 * `origin/master`) sobre fixtures de edições CONGELADAS
 * (`scripts/lib/replay-stage-input.ts`, preset "2" — `_internal/
 * 01-approved.json`) e compara os dois PAREADO sobre o MESMO input, via
 * graders mecânicos já existentes (`scripts/lib/prompt-regression-eval.ts`
 * — ver docstring daquele módulo para o desenho completo: repetição com
 * checagem de maioria, comparação pareada nunca-nota-isolada, dry-run
 * default).
 *
 * Complementar à Camada 3 da #7972 (`distillation-backtest.ts`, read-only
 * sobre texto JÁ PRODUZIDO por edições passadas) — este script RE-EXECUTA o
 * agent de verdade, o que aquele módulo explicitamente não faz.
 *
 * ## Uso
 *
 *   # dry-run (default) — monta os fixtures, mostra o plano de execução,
 *   # NUNCA spawna `claude` nem gasta token:
 *   npx tsx scripts/eval-prompt-regression.ts \
 *     --agent social-writer --reference-editions 260401,260402,260403
 *
 *   # rodada real — gasta token de verdade (assinatura claude.ai, nunca API
 *   # — #5608/#6714, filtragem herdada de callClaudeCli):
 *   npx tsx scripts/eval-prompt-regression.ts \
 *     --agent social-writer --reference-editions 260401,...,260410 \
 *     --repetitions 3 --live --out data/prompt-eval/social-writer-260410.json
 *
 * `--reference-editions` é uma lista CSV explícita de AAMMDD (o coordenador
 * decide quais 10 usar, ex: as mais recentes com `_internal/01-approved.json`
 * em disco — não é descoberta automática aqui, mesmo espírito de
 * `replay-stage-input.ts`, que também recebe a edição de referência
 * explícita).
 *
 * Pela CLI, os fixtures nascem numa pasta temporária, apagada no fim, nunca em
 * `data/editions/` (#17420). `--keep-fixtures` preserva a pasta e imprime o
 * caminho no stderr. Com `--live` sem `--out` nem `--json` a pasta também é
 * preservada: ela seria o único lugar com os textos gerados (ver
 * `shouldKeepFixtures`). Com `--live`, também é preservada se a rodada lançar
 * erro. Com `--repetitions` maior que 1, as saídas anteriores à última ficam em
 * `replay-*-repeticoes/r{N}/`, ao lado do fixture. O `--out` é testado antes da
 * primeira chamada (#17441).
 *
 * Cada fixture (baseline e candidato, por edição) grava seu PRÓPRIO
 * `_internal/cost.json` via `writeCostArtifact` (`edition-cost.ts`) — gasto
 * MEDIDO a partir do `usage` retornado por `claude --print --output-format
 * json`, nunca estimado (só em modo `--live`; dry-run não grava custo, não
 * há execução real).
 */

import { closeSync, cpSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve, join, dirname } from "node:path";
import { parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { buildReplayDirName, createReplayFixture, withTemporaryEvalFixtures } from "./lib/replay-stage-input.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import {
  findApprovedTitleLeaks,
  findTitleLeaks,
  materializeContext,
  materializeSources,
  materializeUseMelhor,
  materializeYoutubeResearch,
  readPublishedDestaques,
  type MissingItem,
} from "./lib/prompt-eval-context.ts";
import { REQUIRED_READS } from "../.claude/hooks/require-writer-context-reads.mjs";
import { resolveRepoRoot } from "./lib/session-registry.ts";
import { urlsMatch } from "./lib/url-utils.ts";
import { writeCostArtifact, type AgentCostEntry } from "./lib/edition-cost.ts";
import { applyStage2Caps, type ApprovedJson } from "./lib/apply-stage2-caps.ts";
import {
  isPromptEvalAgent,
  readAgentBodyFromDisk,
  readAgentBodyAtGitRef,
  readAgentModelSpecFromDisk,
  readAgentModelSpecAtGitRef,
  parseArms,
  type AgentModelSpec,
  type EvalArm,
  readApprovedHighlight,
  readApprovedHighlightTitles,
  buildWriterDestaqueInput,
  buildSocialWriterInput,
  runAgentRepetitions,
  checkRepetitionConsistency,
  compareBaselineVsCandidate,
  carouselCardsSourceCaveat,
  verdictsFromOutcomes,
  type PromptEvalAgent,
  type GraderDelta,
  type AgentRunOutcome,
  type RunAgentRepetitionsOptions,
} from "./lib/prompt-regression-eval.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(import.meta.dirname, "..");
export const DEFAULT_REPETITIONS = 3;
export const DEFAULT_BASELINE_REF = "origin/master";
type CallClaudeCliFn = RunAgentRepetitionsOptions["callClaudeCliFn"];
/** `writer-destaque` roda contra D1 nesta 1ª fatia — avaliar os 3 em paralelo é extensão natural (fora de escopo da issue #8143, que pede só "o agent alterado", sem mandato de cobrir os 3 slots por edição). */
const WRITER_DESTAQUE_SLOT: 1 | 2 | 3 = 1;

interface EditionSideOutcome {
  /** `baseline`, `candidate` ou `arm:{modelo}[:{effort}]` (#9003). */
  side: string;
  /** Modelo/effort efetivamente passados ao `claude -p` neste lado (#9003). `undefined` só em dry-run (execução real exige modelo, #9043 item 6). */
  model?: string;
  effort?: string;
  edition: string;
  testDirName: string;
  outcomes: AgentRunOutcome[];
}


interface EditionEvalResult {
  edition: string;
  baseline: EditionSideOutcome;
  candidate: EditionSideOutcome;
  deltas: GraderDelta[];
  /** Braços extras (`--arms`): corpo do candidato em outros modelos/effort, comparados ao baseline (#9003). */
  arms: Array<{ arm: EvalArm; outcome: EditionSideOutcome; deltas: GraderDelta[] }>;
  /** `false` quando faltou fonte ou contexto: fica fora do resumo dos deltas (#17360). */
  comparable: boolean;
  missing: MissingItem[];
  context_notes: string[];
}

export interface PromptRegressionEvalReport {
  agent: PromptEvalAgent;
  baseline_ref: string;
  repetitions: number;
  dry_run: boolean;
  editions: EditionEvalResult[];
  /** Ressalvas de leitura do relatório (#12183 item 6) — ex.: baseline e candidato medem textos diferentes. */
  caveats?: string[];
  summary?: EvalReportSummary;
}

export interface EvalReportSummary {
  editions_total: number;
  editions_comparable: number;
  not_comparable: string[];
  /** Vereditos de cada lado contra o baseline, só nas edições comparáveis e sem "não executado". */
  comparisons: Array<{ side: string; label: string; editions: number; deltas: Record<GraderDelta["verdict"], number> }>;
  /** Edições cujo material não pôde ser montado: a rodada não mediu. */
  errored: string[];
  /** Por lado, em TODAS as edições: sem arquivo gravado, saída inválida e não executado. */
  sides: Array<{ side: string; failed: number; invalid: number; not_executed: number; runs: number }>;
  not_executed: number;
}

export function comparisonLabel(side: string): string {
  return `${side === "candidate" ? "candidato" : side.replace(/^arm:/, "")} x baseline`;
}

export function summarizeEvalReport(report: Pick<PromptRegressionEvalReport, "editions">): EvalReportSummary {
  const comparisons = new Map<string, EvalReportSummary["comparisons"][number]>();
  const sides = new Map<string, EvalReportSummary["sides"][number]>();
  for (const e of report.editions) {
    for (const { outcome, deltas } of [{ outcome: e.candidate, deltas: e.deltas }, ...e.arms]) {
      const side = outcome.side;
      const row = comparisons.get(side) ?? {
        side,
        label: comparisonLabel(side),
        editions: 0,
        deltas: { regressed: 0, improved: 0, unchanged: 0, inconclusive: 0, "not-applicable": 0 },
      };
      comparisons.set(side, row);
      if (!e.comparable || skipped(e.baseline) || skipped(outcome)) continue;
      row.editions++;
      for (const d of deltas) row.deltas[d.verdict]++;
    }
    for (const s of [e.baseline, e.candidate, ...e.arms.map((a) => a.outcome)]) {
      const row = sides.get(s.side) ?? { side: s.side, failed: 0, invalid: 0, not_executed: 0, runs: 0 };
      for (const o of s.outcomes) {
        if (o.dryRun) continue;
        row.runs++;
        if (o.notExecuted) row.not_executed++;
        else if (o.failure?.kind === "invalid-output" || o.failure?.kind === "stop-reason") row.invalid++;
        else if (!o.producedOutput) row.failed++;
      }
      sides.set(s.side, row);
    }
  }
  const notComparable = report.editions.filter((e) => !e.comparable).map((e) => e.edition);
  return {
    editions_total: report.editions.length,
    editions_comparable: report.editions.length - notComparable.length,
    not_comparable: notComparable,
    errored: report.editions.filter((e) => e.missing?.some((m) => m.kind === "error")).map((e) => e.edition),
    comparisons: [...comparisons.values()],
    sides: [...sides.values()],
    not_executed: [...sides.values()].reduce((n, s) => n + s.not_executed, 0),
  };
}

/** Linhas do resumo, iguais no terminal e no markdown da PR. */
export function summaryLines(summary: EvalReportSummary): string[] {
  return [
    ...summary.comparisons.map((c) => {
      const t = c.deltas;
      return `deltas ${c.label} (${c.editions} edição(ões)): ${t.regressed} regressed, ${t.improved} improved, ${t.unchanged} unchanged, ${t.inconclusive} inconclusive${t["not-applicable"] ? `, ${t["not-applicable"]} não se aplica(m)` : ""}`;
    }),
    ...summary.sides.flatMap((s) => [
      `sem arquivo gravado (${s.side}): ${s.failed} de ${s.runs} execuções`,
      ...(s.invalid ? [`saída inválida (${s.side}): ${s.invalid} de ${s.runs} execuções`] : []),
      ...(s.not_executed ? [`NÃO EXECUTADO (${s.side}): ${s.not_executed} de ${s.runs} execuções`] : []),
    ]),
  ];
}

/** Execução não feita, ou nenhuma edição comparável: a rodada não mediu. */
export function exitCodeFor(report: Pick<PromptRegressionEvalReport, "summary">): number {
  const s = report.summary;
  if (!s) return 0;
  return s.not_executed > 0 || s.editions_comparable === 0 || s.errored.length > 0 ? 1 : 0;
}

/** Mensagem do `exit 1`; no dry-run não houve execução a medir. */
export function incompleteRunMessage(report: Pick<PromptRegressionEvalReport, "summary" | "dry_run">): string {
  const s = report.summary;
  const errored = s?.errored.length ? `, ${s.errored.length} edição(ões) com erro no material` : "";
  const counts = `${s?.editions_comparable} edição(ões) comparável(eis)${errored}`;
  return report.dry_run
    ? `[error] dry-run: o plano não está completo, ${counts} (motivos acima e no JSON).`
    : `[error] rodada sem medição completa: ${s?.not_executed} execução(ões) não executada(s), ${counts} (motivos acima e no JSON).`;
}

const skipped = (s: EditionSideOutcome): boolean => s.outcomes.some((o) => o.notExecuted);

/** Uma linha por falha do modelo e por execução não feita, com o motivo. */
export function collectSideFailures(side: { side: string; outcomes: AgentRunOutcome[] }): string[] {
  return side.outcomes.flatMap((o) => {
    const where = `${side.side}, repetição ${o.repetitionIndex}`;
    const oneLine = (t: string): string => t.replace(/\s+/g, " ").slice(0, 400);
    if (o.notExecuted) return [`não executado (${where}): ${oneLine(o.notExecuted)}`];
    return o.failure ? [`falha ${o.failure.kind} (${where}): ${oneLine(o.failure.reason)}`] : [];
  });
}

/** `warnings` distintos de um lado, com a contagem; resposta sem JSON entra como item próprio. */
export function collectSideWarnings(side: { outcomes: AgentRunOutcome[] }): Array<{ text: string; count: number }> {
  const counts = new Map<string, number>();
  for (const o of side.outcomes) {
    if (o.dryRun || o.notExecuted) continue;
    for (const w of o.agentWarnings ?? ["(resposta sem campo warnings legível: warnings desconhecidos)"]) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  }
  return [...counts].map(([text, count]) => ({ text, count }));
}

/** O material de UMA edição, montado uma vez e copiado para cada lado. */
interface EditionMaterial {
  stagingDir: string;
  input: Record<string, unknown>;
  outPathRel: string;
  extraOutputRel: string[];
  missing: MissingItem[];
  notes: string[];
}

/**
 * Em produção o coordenador passa `_internal/01-approved-capped.json`; o preset
 * "2" do fixture só congela `01-approved.json`, então o capped é derivado dele
 * com o mesmo `applyStage2Caps`.
 */
function prepareEditionMaterial(params: {
  agent: PromptEvalAgent;
  edition: string;
  editionsRootDir: string;
  fixtureRootDir?: string;
  rootDir: string;
  agentBodies: string[];
  /** `context/` do baseline, também sujeito à checagem de vazamento. */
  baselineContext: ReadonlyMap<string, string>;
}): EditionMaterial {
  const { agent, edition, rootDir } = params;
  const label = `${agent}-${edition}-material`;
  const testDir = join(params.fixtureRootDir ?? params.editionsRootDir, buildReplayDirName(label));
  try {
    createReplayFixture({
      editionsRootDir: params.editionsRootDir,
      referenceAammdd: edition,
      outputRootDir: params.fixtureRootDir,
      stage: "2",
      label,
      force: true,
    });
    return fillEditionMaterial(params, testDir);
  } catch (err) {
    rmSync(testDir, { recursive: true, force: true });
    throw err;
  }
}

function fillEditionMaterial(params: Parameters<typeof prepareEditionMaterial>[0], testDir: string): EditionMaterial {
  const { agent, edition, rootDir } = params;
  const approvedJsonPath = join(testDir, "_internal", "01-approved.json");
  if (!existsSync(approvedJsonPath)) {
    throw new Error(`eval-prompt-regression: _internal/01-approved.json ausente em ${testDir} — fixture incompleto.`);
  }
  const approved = JSON.parse(readFileSync(approvedJsonPath, "utf8")) as ApprovedJson;
  const { approved: capped } = applyStage2Caps(approved);
  const cappedPath = join(testDir, "_internal", "01-approved-capped.json");
  writeFileSync(cappedPath, JSON.stringify(capped, null, 2) + "\n", "utf8");

  const context = materializeContext({ agent, rootDir, testDir, edition });
  const missing = [...context.missing];
  const notes = [...context.notes];
  const referenceDir = resolveEditionDir(params.editionsRootDir, edition);

  const editionRoots = [rootDir];
  try {
    editionRoots.push(resolveRepoRoot(rootDir));
  } catch {
    // fora de um repo git: só rootDir
  }
  const published = readPublishedDestaques([
    referenceDir,
    ...editionRoots.map((r) => resolveEditionDir(join(r, "data", "editions"), edition)),
  ]);
  if (!published?.length) {
    notes.push("02-reviewed.md sem destaques legíveis: vazamento de título publicado não verificado");
  }

  let input: Record<string, unknown>;
  let outPathRel: string;
  let extraOutputRel: string[] = [];
  const extraMaterials: string[] = [];
  let leakTitles = (published ?? []).map((d) => d.title);

  if (agent === "writer-destaque") {
    const article = readApprovedHighlight(cappedPath, WRITER_DESTAQUE_SLOT);
    const peerTitles = readApprovedHighlightTitles(cappedPath).filter((_, idx) => idx !== WRITER_DESTAQUE_SLOT - 1);
    // #8168: `readApprovedHighlightTitles` devolve "" em silêncio; edição de 2
    // destaques é legítima, então só avisa.
    if (peerTitles.length < 2 || peerTitles.some((t) => !t)) {
      console.warn(
        `[eval-prompt-regression] fixture com peer title incompleto (highlights totais no fixture: ${peerTitles.length + 1}, esperado 3). Esperado em edições legítimas de 2 destaques.`,
      );
    }
    // Com título publicado na URL do slot, só ele. Sem nenhum (URL trocada depois
    // do approved), valem os órfãos: os que não casam com outro slot.
    const otherUrls = (capped.highlights ?? [])
      .filter((_, idx) => idx !== WRITER_DESTAQUE_SLOT - 1)
      .map((h) => h.article?.url ?? (h as { url?: string }).url ?? "");
    const own = (published ?? []).filter((d) => urlsMatch(d.url, article.url));
    const orphans = (published ?? []).filter((d) => !otherUrls.some((u) => u && urlsMatch(d.url, u)));
    leakTitles = (own.length ? own : orphans).map((d) => d.title);
    if (published?.length && !leakTitles.length) {
      notes.push("02-reviewed.md só tem títulos de outros destaques: vazamento de título não verificado");
    }
    let categoryLabel = own[0]?.label;
    if (!categoryLabel) {
      categoryLabel = article.category ?? "NOTÍCIAS";
      notes.push(`category_label: rótulo publicado não encontrado para a URL do destaque; usado "${categoryLabel}" em todos os lados`);
    }
    outPathRel = `_internal/02-d${WRITER_DESTAQUE_SLOT}-draft.md`;
    const imagePromptRel = `_internal/02-d${WRITER_DESTAQUE_SLOT}-prompt.md`;
    extraOutputRel = [imagePromptRel];
    const sources = materializeSources(referenceDir, testDir, [[WRITER_DESTAQUE_SLOT, article.url]]);
    missing.push(...sources.missing);
    notes.push(...sources.notes);
    const youtube = materializeYoutubeResearch(referenceDir, testDir, article.url);
    if (youtube.note) notes.push(youtube.note);
    if (youtube.path) extraMaterials.push(youtube.path);
    input = buildWriterDestaqueInput({
      destaqueN: WRITER_DESTAQUE_SLOT,
      article,
      categoryLabel,
      peerTitles,
      editionDate: edition,
      sourceTextPathRel: sources.paths[`d${WRITER_DESTAQUE_SLOT}`],
      youtubeTitleResearchPathRel: youtube.path,
      outPathRel,
      imagePromptOutPathRel: imagePromptRel,
    });
  } else {
    outPathRel = "_internal/03-social.tmp.md";
    const slots = readApprovedHighlightTitles(cappedPath)
      .slice(0, 3)
      .map((_, i) => [i + 1, readApprovedHighlight(cappedPath, (i + 1) as 1 | 2 | 3).url] as const);
    if (slots.length === 0) missing.push({ kind: "source", what: "highlights", reason: "01-approved.json sem destaques" });
    const sources = materializeSources(referenceDir, testDir, slots);
    const um = materializeUseMelhor(referenceDir, testDir);
    missing.push(...sources.missing, ...(um.missing ? [um.missing] : []));
    notes.push(...sources.notes, ...(um.note ? [um.note] : []));
    input = buildSocialWriterInput({
      approvedJsonPathRel: "_internal/01-approved-capped.json",
      outDirRel: ".",
      outPathRel,
      sourceTextPathsRel: { ...sources.paths, ...(um.sourcePath ? { um: um.sourcePath } : {}) },
      useMelhorPostPathRel: um.postPath,
    });
  }

  if (published) {
    const read = (rel: string) => (existsSync(join(testDir, rel)) ? [{ what: rel, text: readFileSync(join(testDir, rel), "utf8") }] : []);
    missing.push(
      ...findTitleLeaks(
        leakTitles,
        [
          ...[...REQUIRED_READS[agent], ...extraMaterials].flatMap(read),
          ...[...params.baselineContext].map(([rel, text]) => ({ what: `${rel} (baseline)`, text })),
          ...params.agentBodies.map((text) => ({ what: `.claude/agents/${agent}.md`, text })),
        ],
      ),
    );
    const gate1Path = [referenceDir, ...editionRoots.map((r) => resolveEditionDir(join(r, "data", "editions"), edition))]
      .map((d) => join(d, "_internal", "01-approved.gate1.json"))
      .find((p) => existsSync(p));
    let gate1: unknown = null;
    if (gate1Path) {
      try {
        gate1 = JSON.parse(readFileSync(gate1Path, "utf8"));
      } catch (err) {
        notes.push(`01-approved.gate1.json ilegível, tratado como ausente: ${(err as Error).message}`);
      }
    }
    const inApproved = findApprovedTitleLeaks(leakTitles, "_internal/01-approved-capped.json", capped, gate1);
    missing.push(...inApproved.missing);
    notes.push(...inApproved.notes);
  }
  // Os 2 corpos repetem o mesmo vazamento.
  const unique = [...new Map(missing.map((m) => [`${m.what}\n${m.reason}`, m])).values()];
  return { stagingDir: testDir, input, outPathRel, extraOutputRel, missing: unique, notes };
}

function runSideForEdition(params: {
  agent: PromptEvalAgent;
  edition: string;
  side: string;
  /**
   * Letra do diretório de trabalho: o nome não pode dizer ao agent que lado ele é.
   * Cada rodada sobrescreve os diretórios, inclusive o `-c` de outro `--arms`; os
   * textos ficam no JSON de `--out`.
   */
  slot: string;
  agentBody: string;
  material: EditionMaterial;
  editionsRootDir: string;
  fixtureRootDir?: string;
  rootDir: string;
  repetitions: number;
  dryRun: boolean;
  spec: AgentModelSpec;
  /** Arquivos gravados por cima do material, só neste lado. */
  overlay?: ReadonlyMap<string, string>;
  callClaudeCliFn?: CallClaudeCliFn;
}): EditionSideOutcome {
  const label = `${params.agent}-${params.edition}-${params.slot}`;
  const manifest = createReplayFixture({
    editionsRootDir: params.editionsRootDir,
    referenceAammdd: params.edition,
    outputRootDir: params.fixtureRootDir,
    stage: "2",
    label,
    force: true,
  });
  const testDir = join(params.fixtureRootDir ?? params.editionsRootDir, manifest.test_dir_name);
  // Ao lado do fixture, não dentro: o agent não pode ler a repetição anterior.
  const archiveDirAbs = `${testDir}-repeticoes`;
  rmSync(archiveDirAbs, { recursive: true, force: true });
  // Todos os lados partem do MESMO material, sem reler a edição (#17360).
  cpSync(params.material.stagingDir, testDir, {
    recursive: true,
    force: true,
    filter: (src) => !src.endsWith("replay-manifest.json"),
  });
  for (const [rel, text] of params.overlay ?? []) {
    mkdirSync(dirname(join(testDir, rel)), { recursive: true });
    writeFileSync(join(testDir, rel), text, "utf8");
  }

  const outcomes = runAgentRepetitions({
    agent: params.agent,
    agentBody: params.agentBody,
    input: params.material.input,
    cwd: testDir,
    producedFileAbsPath: join(testDir, params.material.outPathRel),
    extraOutputAbsPaths: params.material.extraOutputRel.map((rel) => join(testDir, rel)),
    archiveDirAbs,
    editionDirForGrading: testDir,
    rootDir: params.rootDir,
    repetitions: params.repetitions,
    dryRun: params.dryRun,
    model: params.spec.model,
    effort: params.spec.effort,
    tools: params.spec.tools,
    callClaudeCliFn: params.callClaudeCliFn,
  });

  if (!params.dryRun) {
    // #8168: repetição com `usage === null` sai do custo medido; avisar.
    for (const o of outcomes) {
      if (o.usage === null && !o.notExecuted) {
        console.error(
          `[eval-prompt-regression] ${label} (${params.side}) repetição ${o.repetitionIndex}: usage null (JSON da resposta do CLI não parseou) — esta repetição NÃO entra em cost.json, custo medido fica incompleto pra ela.`,
        );
      }
    }
    const costEntries: AgentCostEntry[] = outcomes
      .filter((o) => o.usage !== null)
      .map((o) => ({
        stage: 2,
        agent_type: `${params.agent}-eval`,
        subagent_tokens: o.usage!.subagent_tokens,
        tool_uses: o.usage!.tool_uses,
        duration_ms: o.usage!.duration_ms,
        recorded_at: new Date().toISOString(),
      }));
    if (costEntries.length > 0) {
      writeCostArtifact(testDir, manifest.test_dir_name, costEntries);
    }
  }

  return { side: params.side, model: params.spec.model, effort: params.spec.effort, edition: params.edition, testDirName: manifest.test_dir_name, outcomes };
}

export function runPromptRegressionEval(params: {
  agent: PromptEvalAgent;
  referenceEditions: string[];
  editionsRootDir: string;
  fixtureRootDir?: string;
  baselineRef: string;
  repetitions: number;
  dryRun: boolean;
  rootDir: string;
  readAgentBodyFromDiskFn?: typeof readAgentBodyFromDisk;
  readAgentBodyAtGitRefFn?: typeof readAgentBodyAtGitRef;
  callClaudeCliFn?: CallClaudeCliFn;
  /** Modelo/effort do frontmatter do candidato (disco) e do baseline (`baselineRef`) — injetável pra teste (#9003). */
  readAgentModelSpecFromDiskFn?: typeof readAgentModelSpecFromDisk;
  readAgentModelSpecAtGitRefFn?: typeof readAgentModelSpecAtGitRef;
  /** Braços extras (`--arms`, #9003): rodam o corpo do candidato nesses modelos/effort. */
  arms?: EvalArm[];
  /** Conteúdo de um arquivo em `baselineRef`; `null` = não versionado lá. */
  readFileAtRefFn?: typeof readFileAtGitRef;
  /** Chamado após cada edição com o relatório até ali (o CLI grava o `--out` parcial). */
  onEdition?: (partial: PromptRegressionEvalReport) => void;
}): PromptRegressionEvalReport {
  const readDisk = params.readAgentBodyFromDiskFn ?? readAgentBodyFromDisk;
  const readRef = params.readAgentBodyAtGitRefFn ?? readAgentBodyAtGitRef;

  const candidateBody = readDisk(params.rootDir, params.agent);
  const baselineBody = readRef(params.rootDir, params.agent, params.baselineRef);
  // #9003: o frontmatter de cada lado decide `--model`/`--effort`. Quando o chamador injeta
  // só os leitores de CORPO (testes de fluxo sem git real), não há frontmatter a ler: spec
  // vazio. Com leitores reais, falha de leitura LANÇA (nunca cai em silêncio pro mesmo
  // modelo nos dois lados). #9043 item 6: spec sem `model` em execução REAL agora LANÇA
  // aqui (antes caía no default `"sonnet"` de `runAgentRepetitions`) — só o dry-run, que
  // nunca chama o CLI, aceita spec vazio.
  const bodyReadersInjected = params.readAgentBodyFromDiskFn !== undefined || params.readAgentBodyAtGitRefFn !== undefined;
  const readSpecDisk = params.readAgentModelSpecFromDiskFn ?? (bodyReadersInjected ? (): AgentModelSpec => ({}) : readAgentModelSpecFromDisk);
  const readSpecRef = params.readAgentModelSpecAtGitRefFn ?? (bodyReadersInjected ? (): AgentModelSpec => ({}) : readAgentModelSpecAtGitRef);
  const candidateSpec = readSpecDisk(params.rootDir, params.agent);
  const baselineSpec = readSpecRef(params.rootDir, params.agent, params.baselineRef);
  if (!params.dryRun) {
    const missing = [
      ...(candidateSpec.model ? [] : ["candidato (disco)"]),
      ...(baselineSpec.model ? [] : [`baseline (${params.baselineRef})`]),
    ];
    if (missing.length > 0) {
      throw new Error(
        `eval ${params.agent}: modelo não resolvido no frontmatter de ${missing.join(" e ")} — declare \`model:\` no agent (ou injete readAgentModelSpec*Fn em teste); nunca roda num default silencioso (#9043 item 6).`,
      );
    }
  }

  const cardsCaveat = carouselCardsSourceCaveat(params.agent, baselineBody, candidateBody);
  const caveats = [
    ...(cardsCaveat ? [cardsCaveat] : []),
    ...(params.dryRun
      ? []
      : ["ressalva: o replay entrega os arquivos de fonte e contexto, mas não prova que o agent os leu (em produção o hook require-writer-context-reads exige a leitura)."]),
  ];
  // O baseline lê o `context/` de `baselineRef`: com o do disco nos dois lados, a mudança da PR some.
  const readContextRef = params.readFileAtRefFn ?? (bodyReadersInjected ? () => null : readFileAtGitRef);
  const baselineContext = new Map<string, string>();
  const contextNotes: string[] = [];
  for (const rel of REQUIRED_READS[params.agent].filter((r: string) => r.startsWith("context/"))) {
    const atRef = readContextRef(params.rootDir, rel, params.baselineRef);
    if (atRef === null) continue;
    const disk = join(params.rootDir, rel);
    // Checkout com autocrlf não é mudança de conteúdo.
    const lf = (t: string): string => t.replace(/\r\n/g, "\n");
    if (existsSync(disk) && lf(readFileSync(disk, "utf8")) === lf(atRef)) continue;
    baselineContext.set(rel, atRef);
    contextNotes.push(`${rel}: difere do disco; o baseline usa a versão de ${params.baselineRef}`);
  }
  const editions: EditionEvalResult[] = [];
  const buildReport = (): PromptRegressionEvalReport => ({
    agent: params.agent,
    baseline_ref: params.baselineRef,
    repetitions: params.repetitions,
    dry_run: params.dryRun,
    editions,
    caveats,
    summary: summarizeEvalReport({ editions }),
  });

  for (const edition of params.referenceEditions) {
    let material: EditionMaterial;
    try {
      material = prepareEditionMaterial({
        agent: params.agent,
        edition,
        editionsRootDir: params.editionsRootDir,
        fixtureRootDir: params.fixtureRootDir,
        rootDir: params.rootDir,
        agentBodies: [candidateBody, baselineBody],
        baselineContext,
      });
    } catch (err) {
      const empty = (side: string): EditionSideOutcome => ({ side, edition, testDirName: "", outcomes: [] });
      editions.push({
        edition,
        baseline: empty("baseline"),
        candidate: empty("candidate"),
        deltas: [],
        arms: [],
        comparable: false,
        missing: [{ kind: "error", what: "material", reason: (err as Error).message }],
        context_notes: [],
      });
      params.onEdition?.(buildReport());
      continue;
    }
    const run = (side: string, slot: string, agentBody: string, spec: AgentModelSpec, overlay?: ReadonlyMap<string, string>): EditionSideOutcome =>
      runSideForEdition({
        overlay,
        slot,
        agent: params.agent,
        edition,
        side,
        agentBody,
        spec,
        material,
        editionsRootDir: params.editionsRootDir,
        fixtureRootDir: params.fixtureRootDir,
        rootDir: params.rootDir,
        repetitions: params.repetitions,
        dryRun: params.dryRun,
        callClaudeCliFn: params.callClaudeCliFn,
      });

    try {
      const baseline = run("baseline", "a", baselineBody, baselineSpec, baselineContext);
      const candidate = run("candidate", "b", candidateBody, candidateSpec);
      const baselineConsistency = checkRepetitionConsistency(verdictsFromOutcomes(baseline.outcomes));
      // Com execução não feita não há veredito a mostrar.
      const compare = (side: EditionSideOutcome): GraderDelta[] =>
        skipped(baseline) || skipped(side)
          ? []
          : compareBaselineVsCandidate(baselineConsistency, checkRepetitionConsistency(verdictsFromOutcomes(side.outcomes)));
      const arms = (params.arms ?? []).map((arm, i) => {
        // Braço = corpo e ferramentas do candidato, em outro modelo/effort.
        const side = `arm:${arm.model}${arm.effort ? `:${arm.effort}` : ""}`;
        const outcome = run(side, String.fromCharCode("c".charCodeAt(0) + i), candidateBody, { ...arm, tools: candidateSpec.tools });
        return { arm, outcome, deltas: compare(outcome) };
      });
      editions.push({
        edition,
        baseline,
        candidate,
        deltas: compare(candidate),
        arms,
        comparable: material.missing.length === 0,
        missing: material.missing,
        context_notes: [...material.notes, ...contextNotes],
      });
    } finally {
      rmSync(material.stagingDir, { recursive: true, force: true });
    }
    params.onEdition?.(buildReport());
  }

  return buildReport();
}

/** `git show ref:path`; `null` só quando o arquivo não existe naquele ref. */
export function readFileAtGitRef(rootDir: string, relPath: string, ref: string): string | null {
  try {
    return execFileSync("git", ["show", `${ref}:${relPath}`], { cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: { ...process.env, LC_ALL: "C" } });
  } catch (err) {
    const stderr = String((err as { stderr?: unknown }).stderr ?? "");
    if (/does not exist in|exists on disk, but not in/.test(stderr)) return null;
    throw new Error(`git show ${ref}:${relPath} falhou: ${stderr || (err as Error).message}`);
  }
}

function formatReport(report: PromptRegressionEvalReport): string {
  const lines: string[] = [];
  lines.push(`[eval-prompt-regression] agent=${report.agent} baseline_ref=${report.baseline_ref} repetitions=${report.repetitions} dry_run=${report.dry_run}`);
  if (report.dry_run) {
    lines.push(`  dry-run: nenhum "claude" real foi chamado — ${report.editions.length} edição(ões) x 2 lados (baseline/candidato) x ${report.repetitions} repetição(ões) planejadas.`);
  }
  for (const c of report.caveats ?? []) lines.push(`  ${c}`);
  const summary = summarizeEvalReport(report);
  lines.push(`  edições comparáveis: ${summary.editions_comparable} de ${summary.editions_total}`);
  if (!report.dry_run) lines.push(...summaryLines(summary).map((l) => `  ${l}`));
  for (const e of report.editions) {
    lines.push(`  edição ${e.edition}:${e.comparable ? "" : " NÃO COMPARÁVEL"}`);
    for (const m of e.missing) lines.push(`    faltou ${m.what}: ${m.reason}`);
    for (const note of e.context_notes) lines.push(`    nota: ${note}`);
    for (const s of [e.baseline, e.candidate, ...e.arms.map((a) => a.outcome)]) {
      for (const f of collectSideFailures(s)) lines.push(`    ${f}`);
      for (const w of collectSideWarnings(s)) lines.push(`    warning (${s.side}, ${w.count}x): ${w.text}`);
    }
    if (!e.comparable) continue;
    for (const d of e.deltas) {
      lines.push(`    ${d.name}: ${d.verdict}`);
    }
    for (const a of e.arms) {
      lines.push(`    braço ${a.arm.model}${a.arm.effort ? `:${a.arm.effort}` : ""} (vs baseline):`);
      for (const d of a.deltas) lines.push(`      ${d.name}: ${d.verdict}`);
    }
  }
  return lines.join("\n");
}

/**
 * Rodada real gasta limite de uso: sem `--out` nem `--json` (as duas saídas que
 * levam o `rawText`), os textos só existem nos fixtures, que então ficam.
 */
export function shouldKeepFixtures(o: { keepFlag: boolean; live: boolean; outPath?: string; json: boolean }): boolean {
  return o.keepFlag || (o.live && !o.outPath && !o.json);
}

/** Lança se `absPath` não puder ser gravado, sem alterar um arquivo já existente. */
export function assertOutWritable(absPath: string): void {
  try {
    mkdirSync(dirname(absPath), { recursive: true });
    const existed = existsSync(absPath);
    closeSync(openSync(absPath, "a"));
    if (!existed) rmSync(absPath, { force: true });
  } catch (e) {
    throw new Error(`--out ${absPath} não pode ser gravado: ${(e as Error).message}`);
  }
}

/**
 * Roda o eval numa pasta temporária. A gravação final (`writeFinal`) acontece
 * antes de a pasta ser apagada, e com `live` uma exceção a preserva (#17441).
 */
export function runInEvalFixtures(o: {
  live: boolean;
  keep: boolean;
  run: (fixtureRootDir: string) => PromptRegressionEvalReport;
  writeFinal?: (report: PromptRegressionEvalReport) => void;
}): PromptRegressionEvalReport {
  return withTemporaryEvalFixtures(
    (fixtureRootDir) => {
      if (o.keep) console.error(`[eval-prompt-regression] fixtures mantidos em ${fixtureRootDir}`);
      const report = o.run(fixtureRootDir);
      o.writeFinal?.(report);
      return report;
    },
    { keep: o.keep, keepOnError: o.live },
  );
}

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const agentRaw = values["agent"];
  const referenceEditionsCsv = values["reference-editions"];
  const repetitions = values["repetitions"] ? Number(values["repetitions"]) : DEFAULT_REPETITIONS;
  const baselineRef = values["baseline-ref"] ?? DEFAULT_BASELINE_REF;
  const live = flags.has("live");
  const outPath = values["out"];
  const json = flags.has("json");
  const keepFlag = flags.has("keep-fixtures") || values["keep-fixtures"] !== undefined;
  const keepFixtures = shouldKeepFixtures({ keepFlag, live, outPath, json });
  let arms: EvalArm[] | undefined;
  if (values["arms"]) {
    try {
      arms = parseArms(values["arms"]);
    } catch (e) {
      console.error(`[error] ${(e as Error).message}`);
      process.exit(1);
    }
  }

  if (!agentRaw || !isPromptEvalAgent(agentRaw)) {
    console.error("Uso: eval-prompt-regression.ts --agent writer-destaque|social-writer --reference-editions AAMMDD,AAMMDD,... [--repetitions N] [--baseline-ref REF] [--editions-dir path] [--arms modelo[:effort],...] [--live] [--out arquivo.json] [--keep-fixtures]");
    process.exit(1);
  }
  if (!referenceEditionsCsv) {
    console.error("[error] precisa de --reference-editions <lista-csv-AAMMDD>");
    process.exit(1);
  }
  const referenceEditions = referenceEditionsCsv
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (referenceEditions.length === 0) {
    console.error("[error] --reference-editions ficou vazio após parse");
    process.exit(1);
  }
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    console.error(`[error] --repetitions deve ser um inteiro ≥ 1, recebido "${values["repetitions"]}"`);
    process.exit(1);
  }

  // #8143: `--editions-dir` override — este worktree/sandbox não tem a
  // junction `data/` -> Google Drive (`CLAUDE.md` §2b), então o default
  // `data/editions` sob `ROOT` fica vazio aqui. Numa máquina com a junction
  // presente (o caso normal de uso), o default funciona sem essa flag —
  // ela existe pra apontar explicitamente pro editions-root real (ou pra um
  // fixture root de teste) quando o default não resolve.
  const editionsRootDir = values["editions-dir"] ? resolve(ROOT, values["editions-dir"]) : resolve(ROOT, "data", "editions");

  const writeOut = (r: PromptRegressionEvalReport): void => {
    const absOut = resolve(ROOT, outPath!);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, JSON.stringify(r, null, 2) + "\n", "utf8");
  };

  let report: PromptRegressionEvalReport;
  try {
    if (outPath) assertOutWritable(resolve(ROOT, outPath));
    report = runInEvalFixtures({
      live,
      keep: keepFixtures,
      writeFinal: outPath ? writeOut : undefined,
      run: (fixtureRootDir) =>
        runPromptRegressionEval({
          agent: agentRaw,
          referenceEditions,
          editionsRootDir,
          fixtureRootDir,
          baselineRef,
          repetitions,
          dryRun: !live,
          rootDir: ROOT,
          arms,
          onEdition: outPath ? writeOut : undefined,
        }),
    });
  } catch (e) {
    console.error(`[error] ${(e as Error).message}`);
    process.exit(1);
  }

  console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
  if (exitCodeFor(report) !== 0) {
    console.error(incompleteRunMessage(report));
    process.exitCode = exitCodeFor(report);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "eval-prompt-regression.ts", ["live"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main();
}
