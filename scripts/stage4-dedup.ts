#!/usr/bin/env npx tsx
/**
 * stage4-dedup.ts (#17325)
 *
 * Dedup automático do pré-gate da Etapa 4 (§4c.11): preset `dedup` do
 * check-invariants + lista de pares de `dedup-candidate-pairs.ts`, julgados
 * por assunto pelo agente `dedup-judge`. Só avisa e recomenda.
 *
 * Uso:
 *   npx tsx scripts/stage4-dedup.ts prepare  --edition-dir DIR [--force]
 *       [--past data/past-editions.md] [--editions-dir data/editions] [--window 5]
 *   npx tsx scripts/stage4-dedup.ts finalize --edition-dir DIR
 *   npx tsx scripts/stage4-dedup.ts block    --edition-dir DIR
 *
 * #17634: par com o mesmo conteúdo dos dois lados reaproveita o veredito
 * (`_internal/04-dedup-cache.json`); só par novo ou alterado vai ao agente.
 * `--force` descarta os vereditos guardados.
 *
 * `prepare` imprime `{ needs_agent, pairs, pairs_path, out_path }`;
 * `needs_agent: false` quando o resultado já vale para o `02-reviewed.md` atual
 * ou não há par a julgar. `finalize` valida a saída do agente e grava
 * `_internal/04-dedup.json`. Exit 0 = ok; 1 = dedup não rodou (o bloco diz o
 * motivo; nunca bloqueia o gate); 2 = uso inválido. `block` sempre sai 0.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { isMainModule, parseArgsSimple, findUnknownFlags } from "./lib/cli-args.ts";
import { logEvent, type RunLogEvent } from "./lib/run-log.ts";
import { getRulesForStage } from "./lib/invariant-checks/index.ts";
import { DEDUP_PRESET_RULES } from "./check-invariants.ts";
import { findCandidatePairs, findStudyPairs, readEditionItems, readPastHighlights, readPastItems, withPublishedText, type PairItem } from "./dedup-candidate-pairs.ts";
import {
  DEDUP_CACHE_REL,
  DEDUP_PAIRS_REL,
  DEDUP_RESULT_REL,
  DEDUP_VERDICTS_REL,
  oneLine,
  readDedupBlock,
  readJsonOrNull,
  renderDedupResult,
  reviewedSha,
  validateVerdicts,
  type CachedVerdict,
  type DedupPair,
  type DedupPairsFile,
  type DedupResult,
  type DedupSide,
  type PresetFinding,
} from "./lib/stage4-dedup.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const TEXT_MAX = 1500;

export interface DedupDeps {
  runPreset?: (editionDir: string) => PresetFinding[];
  log?: (e: RunLogEvent) => unknown;
}

/** As regras do preset `dedup`, no processo. Regra que lança derruba o preset inteiro. */
export function runDedupPreset(editionDir: string): PresetFinding[] {
  return getRulesForStage(4)
    .filter((r) => DEDUP_PRESET_RULES.includes(r.id))
    .flatMap((r) => r.run(editionDir).map((v) => ({ rule: v.rule, message: v.message })));
}

function writeJson(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", "utf8");
}

function side(i: PairItem): DedupSide {
  return {
    label: i.label,
    title: i.title,
    url: i.url,
    text: oneLine(i.fullText ?? i.extra ?? "", TEXT_MAX),
    ...(i.edition ? { edition: i.edition } : {}),
  };
}

/**
 * O que o agente leu de um par: os dois lados inteiros, inclusive o rótulo
 * (a recomendação cita o item por ele). Qualquer diferença = par novo.
 */
function pairContentHash(scope: string, a: PairItem, b: PairItem): string {
  const parts = [a, b].map((i) => [i.label, i.title, i.url, i.fullText ?? i.extra ?? "", i.edition ?? ""]);
  return createHash("sha256").update(JSON.stringify([scope, ...parts])).digest("hex");
}

/** Grava o resultado e registra no run-log (é o registro do `--no-gates`). */
function saveResult(editionDir: string, result: DedupResult, deps: DedupDeps): void {
  writeJson(resolve(editionDir, DEDUP_RESULT_REL), result);
  const found = result.findings.length + result.preset.length;
  const ed = basename(editionDir);
  try {
    (deps.log ?? logEvent)({
      edition: /^\d{6}$/.test(ed) ? ed : null,
      stage: 4,
      agent: "orchestrator",
      level: result.status === "failed" || found > 0 ? "warn" : "info",
      message:
        result.status === "failed"
          ? `dedup_gate_nao_rodou: ${result.reason}`
          : `dedup_gate: ${result.pairs_read} par(es) lido(s), ${result.findings.length} achado(s), ${result.preset.length} aviso(s) do preset`,
      details: { block: renderDedupResult(result) },
    });
  } catch {
    // logging nunca derruba o passo
  }
}

function resultFrom(list: DedupPairsFile, over: Partial<DedupResult>): DedupResult {
  return {
    version: 1,
    status: "ok",
    reason: null,
    reviewed_sha256: list.reviewed_sha256,
    pairs_read: list.pairs.length + (list.reused?.count ?? 0),
    edition_items: list.edition_items,
    past_items: list.past_items,
    window: list.window,
    study_pairs: list.study_pairs,
    study_highlights: list.study_highlights,
    study_skipped: list.study_skipped,
    findings: list.reused?.findings ?? [],
    preset: list.preset,
    ...over,
  };
}

/** Preset que falhou deixa o dedup incompleto, mesmo com a leitura feita. */
function withPresetError(list: DedupPairsFile, r: DedupResult): DedupResult {
  return list.preset_error ? { ...r, status: "failed", reason: `preset falhou (${list.preset_error})` } : r;
}

export interface PrepareOptions {
  pastPath?: string;
  editionsDir?: string;
  window?: number;
  force?: boolean;
}

export interface PrepareOutput {
  ok: boolean;
  needs_agent: boolean;
  fresh?: boolean;
  pairs?: number;
  pairs_path?: string;
  out_path?: string;
  reason?: string;
}

export function prepareDedup(editionDir: string, opts: PrepareOptions = {}, deps: DedupDeps = {}): PrepareOutput {
  const dir = resolve(editionDir);
  const sha = reviewedSha(dir);
  if (sha === null) return { ok: false, needs_agent: false, reason: "02-reviewed.md ausente" };
  const resultPath = resolve(dir, DEDUP_RESULT_REL);
  const pairsPath = resolve(dir, DEDUP_PAIRS_REL);
  const outPath = resolve(dir, DEDUP_VERDICTS_REL);
  const previous = readJsonOrNull<DedupResult>(resultPath);
  if (!opts.force && previous?.status === "ok" && previous.reviewed_sha256 === sha) {
    return { ok: true, needs_agent: false, fresh: true, pairs: previous.pairs_read };
  }
  const cachePath = resolve(dir, DEDUP_CACHE_REL);
  for (const p of [resultPath, pairsPath, outPath, ...(opts.force ? [cachePath] : [])]) rmSync(p, { force: true });

  const window = opts.window ?? 5;
  let list: DedupPairsFile;
  try {
    const aammdd = basename(dir);
    if (!/^\d{6}$/.test(aammdd)) throw new Error(`diretório da edição sem AAMMDD: ${aammdd}`);
    const edition = readEditionItems(readFileSync(resolve(dir, "02-reviewed.md"), "utf8"));
    if (edition.length === 0) throw new Error("nenhum item lido do 02-reviewed.md");
    const pastPath = resolve(opts.pastPath ?? "data/past-editions.md");
    if (!existsSync(pastPath)) throw new Error("past-editions.md ausente");
    const editionsDir = resolve(opts.editionsDir ?? "data/editions");
    const past = withPublishedText(readPastItems(readFileSync(pastPath, "utf8"), aammdd, window), editionsDir);
    if (past.length === 0) throw new Error("past-editions.md sem item de edição anterior");
    const byConcept = findCandidatePairs(edition, past);
    const highlights = readPastHighlights(editionsDir, aammdd);
    const byStudy = findStudyPairs(edition, highlights.items, byConcept);
    const all: DedupPair[] = [...byConcept, ...byStudy].map((p, i) => ({
      id: `p${i + 1}`,
      scope: p.scope,
      shared: p.shared,
      a: side(p.a),
      b: side(p.b),
      content_hash: pairContentHash(p.scope, p.a, p.b),
    }));
    // Os vereditos guardados passam pelo mesmo validador da saída do agente;
    // entrada inválida manda o par de volta para o agente.
    const cache = readJsonOrNull<Record<string, CachedVerdict>>(cachePath) ?? {};
    const pairs: DedupPair[] = [];
    const reused = { count: 0, findings: [] as DedupResult["findings"] };
    for (const p of all) {
      const hit = cache[p.content_hash!];
      const one = { pairs_id: "cache", pairs: [p] } as unknown as DedupPairsFile;
      const check = hit ? validateVerdicts(one, { pairs_id: "cache", verdicts: [{ ...hit, id: p.id }] }) : null;
      if (check?.ok) {
        reused.count++;
        reused.findings.push(...check.findings);
      } else pairs.push(p);
    }
    let preset: PresetFinding[] = [];
    let presetError: string | null = null;
    try {
      preset = (deps.runPreset ?? runDedupPreset)(dir);
    } catch (e) {
      presetError = oneLine((e as Error).message, 200);
    }
    list = {
      version: 1,
      pairs_id: createHash("sha256").update(sha + JSON.stringify(pairs)).digest("hex").slice(0, 12),
      reviewed_sha256: sha,
      edition_items: edition.length,
      past_items: past.length,
      window,
      study_pairs: byStudy.length,
      study_highlights: highlights.items.length,
      study_skipped: highlights.skipped,
      preset,
      preset_error: presetError,
      pairs,
      reused,
    };
  } catch (e) {
    const reason = oneLine((e as Error).message, 300);
    saveResult(dir, {
      version: 1, status: "failed", reason, reviewed_sha256: sha, pairs_read: 0,
      edition_items: 0, past_items: 0, window, findings: [], preset: [],
    }, deps);
    return { ok: false, needs_agent: false, reason };
  }

  writeJson(pairsPath, list);
  if (list.pairs.length === 0) {
    const r = withPresetError(list, resultFrom(list, {}));
    saveResult(dir, r, deps);
    return { ok: r.status === "ok", needs_agent: false, pairs: r.pairs_read, ...(r.reason ? { reason: r.reason } : {}) };
  }
  return { ok: true, needs_agent: true, pairs: list.pairs.length, pairs_path: pairsPath, out_path: outPath };
}

/** Guarda os vereditos já validados, pelo conteúdo de cada par. */
function saveVerdicts(dir: string, list: DedupPairsFile, data: { verdicts: Array<CachedVerdict & { id: string }> }): void {
  const path = resolve(dir, DEDUP_CACHE_REL);
  const cache = readJsonOrNull<Record<string, CachedVerdict>>(path) ?? {};
  const byId = new Map(list.pairs.map((p) => [p.id, p]));
  for (const { id, class: cls, repeats, recommendation } of data.verdicts) {
    const hash = byId.get(id)?.content_hash;
    if (hash) cache[hash] = { class: cls, repeats, recommendation };
  }
  writeJson(path, cache);
}

export function finalizeDedup(editionDir: string, deps: DedupDeps = {}): DedupResult | null {
  const dir = resolve(editionDir);
  const list = readJsonOrNull<DedupPairsFile>(resolve(dir, DEDUP_PAIRS_REL));
  if (!list || !Array.isArray(list.pairs)) return null;
  let result: DedupResult;
  if (reviewedSha(dir) !== list.reviewed_sha256) {
    result = resultFrom(list, { status: "failed", reason: "02-reviewed.md mudou depois da lista de pares", pairs_read: 0, preset: [] });
  } else {
    const data = readJsonOrNull<unknown>(resolve(dir, DEDUP_VERDICTS_REL));
    const check = data === null
      ? { ok: false as const, reason: "o agente de leitura não gravou uma saída legível" }
      : validateVerdicts(list, data);
    if (check.ok) saveVerdicts(dir, list, data as { verdicts: Array<CachedVerdict & { id: string }> });
    result = check.ok
      ? withPresetError(list, resultFrom(list, { findings: [...check.findings, ...(list.reused?.findings ?? [])] }))
      : resultFrom(list, { status: "failed", reason: check.reason, pairs_read: 0 });
  }
  saveResult(dir, result, deps);
  return result;
}

const USAGE =
  "Uso: stage4-dedup.ts prepare|finalize|block --edition-dir DIR [--force] [--past F] [--editions-dir D] [--window 5]";

export function main(
  argv: string[],
  out: (s: string) => void = console.log,
  err: (s: string) => void = console.error,
  deps: DedupDeps = {},
): number {
  const [sub, ...rest] = argv;
  const unknown = findUnknownFlags(rest, ["edition-dir", "force", "past", "editions-dir", "window"]);
  const args = parseArgsSimple(rest.filter((a) => a !== "--force"));
  const dir = args["edition-dir"];
  const window = args["window"] === undefined ? undefined : Number(args["window"]);
  if (unknown.length > 0 || !dir || !["prepare", "finalize", "block"].includes(sub) || (window !== undefined && !(window > 0))) {
    err(unknown.length > 0 ? `flag desconhecida: ${unknown.join(", ")}\n${USAGE}` : USAGE);
    return 2;
  }
  if (sub === "block") {
    out(readDedupBlock(dir));
    return 0;
  }
  if (sub === "prepare") {
    const r = prepareDedup(dir, { pastPath: args["past"], editionsDir: args["editions-dir"], window, force: rest.includes("--force") }, deps);
    out(JSON.stringify(r));
    return r.ok ? 0 : 1;
  }
  const r = finalizeDedup(dir, deps);
  if (!r) {
    err("dedup não rodou: lista de pares ausente (rodar prepare antes)");
    return 1;
  }
  out(renderDedupResult(r));
  return r.status === "ok" ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
