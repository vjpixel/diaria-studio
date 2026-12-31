#!/usr/bin/env npx tsx
/**
 * stage1-repeat-judge.ts (#18004)
 *
 * Julgamento semântico de repetição ANTES da escrita, só em `--auto` (sem gate
 * 1). As heurísticas não separam repetição de item legítimo (título genérico
 * em fonte oficial, `possible_repeat`, `full_body_warnings`), então aqui elas
 * só montam os pares; quem decide é o agente `dedup-judge`. Só `repeticao`
 * remove, e só de RADAR/LANÇAMENTOS; o item vai inteiro para
 * `01-same-fact-removed.json`, que o gate 4 apresenta para restauração.
 *
 * Uso:
 *   npx tsx scripts/stage1-repeat-judge.ts prepare --edition-dir DIR
 *   npx tsx scripts/stage1-repeat-judge.ts apply   --edition-dir DIR
 *
 * `prepare` imprime `{ needs_agent, pairs, pairs_path, out_path }`. `apply`
 * sai 1 sem remover nada se a saída do agente faltar ou for de outra lista.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { readPublishedUrls } from "./check-highlight-themes.ts";
import { extractCompanyMentionsFromUrl } from "./dedup-intra-edition.ts";
import { applyCliAction, isMainModule, parseArgs, refuseDryRunEntrypoint, type CliSpec } from "./lib/cli-args.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import { readPastStoryItems } from "./lib/invariant-checks/stage-4/repeticao.ts";
import { isOfficialLancamentoUrl } from "./lib/launch-heuristics.ts";
import { isEditorPinned } from "./lib/pool-quality.ts";
import { SAME_FACT_REMOVABLE_KINDS } from "./lib/same-fact-check.ts";
import { REPEAT_APPLIED_REL, REPEAT_PAIRS_REL } from "./lib/stage1-repeat-pending.ts";
import { oneLine, readJsonOrNull, validateVerdicts, type DedupPair, type DedupSide } from "./lib/stage4-dedup.ts";
import { canonicalize } from "./lib/url-utils.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "stage1-repeat-judge.ts");

export const PAIRS_REL = REPEAT_PAIRS_REL;
export const VERDICTS_REL = "_internal/01-repeat-verdicts.json";
const REMOVED_REL = "_internal/01-same-fact-removed.json";

type Item = Record<string, any>;

const art = (i: Item): Item => i?.article ?? i ?? {};

function side(label: string, i: Item): DedupSide {
  const a = art(i);
  return { label, title: String(a.title ?? ""), url: String(a.url ?? i.url ?? ""), text: oneLine(String(a.summary ?? ""), 1500) };
}

const hasWord = (text: string, w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, "u").test(text);

/** Item PUBLICADO de edição passada; null = não saiu (ou não dá para provar) e não vira par. */
export type PastLookup = (edition: string, title: string) => Item | null;

export function buildRepeatPairs(approved: Item, themeCheck: Item | null, past: PastLookup): DedupPair[] {
  // Os destaques também aparecem nos buckets; não são item do pool.
  const highlightUrls = new Set(
    ((approved.highlights ?? []) as Item[]).map((h) => canonicalize(String(art(h).url ?? h.url ?? ""))),
  );
  const pool = new Map<string, { bucket: string; item: Item }>();
  for (const bucket of SAME_FACT_REMOVABLE_KINDS) {
    for (const item of (approved[bucket] ?? []) as Item[]) {
      const url = art(item).url;
      if (url && !highlightUrls.has(canonicalize(url))) pool.set(canonicalize(url), { bucket, item });
    }
  }
  const pairs: DedupPair[] = [];
  const add = (p: Omit<DedupPair, "id">) => pairs.push({ id: `p${pairs.length + 1}`, ...p });

  const warnings = [
    ...((themeCheck?.full_body_warnings ?? []) as Item[]).map((w) => ({ ...w, url: w.candidate_url })),
    ...((themeCheck?.secondary_warnings ?? []) as Item[]).filter((w) => w.possible_repeat).map((w) => ({ ...w, url: w.item_url })),
  ] as Item[];
  const seen = new Set<string>();
  for (const w of warnings) {
    const key = `${w.url}|${w.matched_edition}|${w.matched_title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const hit = w.url ? pool.get(canonicalize(w.url)) : undefined;
    if (!hit) continue;
    // Item cortado no cap ou no gate 4 nunca chegou ao leitor.
    const published = past(w.matched_edition, w.matched_title);
    if (!published) continue;
    add({
      scope: "past", shared: [], a: side(hit.bucket, hit.item),
      b: { ...side(w.matched_edition, published), edition: w.matched_edition, title: w.matched_title },
    });
  }

  // Post oficial com título que nem cita a empresa: a cobertura só é
  // alcançável pela marca do domínio.
  for (const [n, h] of ((approved.highlights ?? []) as Item[]).entries()) {
    const url = String(art(h).url ?? h.url ?? "");
    if (!url || !isOfficialLancamentoUrl(url)) continue;
    const title = String(art(h).title ?? "").toLowerCase();
    const brands = [...extractCompanyMentionsFromUrl(url)].filter((b) => !hasWord(title, b));
    for (const { bucket, item } of pool.values()) {
      const text = `${art(item).title ?? ""} ${art(item).summary ?? ""}`.toLowerCase();
      const shared = brands.filter((b) => hasWord(text, b));
      if (shared.length) add({ scope: "edition", shared, a: side(bucket, item), b: side(`D${n + 1}`, h) });
    }
  }
  return pairs;
}

/**
 * O aviso traz o título do `01-approved.json` (vale só se a URL está no
 * `02-reviewed.md`) ou o publicado, reescrito, do próprio `02-reviewed.md`.
 */
export function pastLookup(editionDir: string): PastLookup {
  const current = resolve(editionDir);
  const aammdd = basename(current);
  const parent = dirname(current);
  const root = basename(parent) === aammdd.slice(0, 4) ? dirname(parent) : parent;
  const dirs = enumerateEditionDirs(root);
  // Folga sobre as janelas dos avisos (até 10 edições).
  const published = readPastStoryItems(root, aammdd, 30);
  return (edition, title) => {
    const dir = dirs.get(edition);
    const urls = dir ? readPublishedUrls(dir) : null;
    if (!dir || !urls) return null;
    const data = readJsonOrNull<Item>(resolve(dir, "_internal/01-approved.json"))
      ?? readJsonOrNull<Item>(resolve(dir, "01-approved.json"));
    const approved = ["highlights", "radar", "lancamento", "use_melhor", "video"]
      .flatMap((k) => (data?.[k] ?? []) as Item[])
      .find((i) => String(art(i).title ?? i.title ?? "").trim() === title
        && urls.has(canonicalize(String(art(i).url ?? i.url ?? ""))));
    if (approved) return approved;
    return published.find((i) => i.aammdd === edition && i.title.trim() === title) ?? null;
  };
}

export function prepare(editionDir: string) {
  const approved = JSON.parse(readFileSync(resolve(editionDir, "_internal/01-approved.json"), "utf8")) as Item;
  const themeCheck = readJsonOrNull<Item>(resolve(editionDir, "_internal/01-highlight-theme-check.json"));
  const pairs = buildRepeatPairs(approved, themeCheck, pastLookup(editionDir));
  const pairs_id = createHash("sha256").update(JSON.stringify(pairs)).digest("hex").slice(0, 16);
  const pairs_path = resolve(editionDir, PAIRS_REL);
  rmSync(resolve(editionDir, REPEAT_APPLIED_REL), { force: true });
  writeFileSync(pairs_path, JSON.stringify({ pairs_id, pairs }, null, 2), "utf8");
  return { needs_agent: pairs.length > 0, pairs: pairs.length, pairs_path, out_path: resolve(editionDir, VERDICTS_REL) };
}

export function apply(editionDir: string): { ok: boolean; removed: number; reason?: string } {
  const list = readJsonOrNull<{ pairs_id: string; pairs: DedupPair[] }>(resolve(editionDir, PAIRS_REL));
  if (!list) return { ok: false, removed: 0, reason: "lista de pares ausente" };
  const markApplied = () =>
    writeFileSync(resolve(editionDir, REPEAT_APPLIED_REL), JSON.stringify({ pairs_id: list.pairs_id }), "utf8");
  const check = validateVerdicts(list, readJsonOrNull(resolve(editionDir, VERDICTS_REL)));
  if (!check.ok) {
    markApplied();
    return { ok: false, removed: 0, reason: check.reason };
  }

  const hits = new Map<string, { pair: DedupPair; repeats: string }>();
  // Item com vários pares: basta um `repeticao` (um fato já publicado basta).
  for (const f of check.findings) {
    if (f.class !== "repeticao") continue;
    const pair = list.pairs.find((p) => p.id === f.id)!;
    hits.set(canonicalize(pair.a.url), { pair, repeats: f.repeats });
  }
  const approvedPath = resolve(editionDir, "_internal/01-approved.json");
  const approved = JSON.parse(readFileSync(approvedPath, "utf8")) as Item;
  const removed: Item[] = [];
  for (const bucket of SAME_FACT_REMOVABLE_KINDS) {
    if (!Array.isArray(approved[bucket])) continue;
    approved[bucket] = (approved[bucket] as Item[]).filter((item) => {
      const a = art(item);
      const hit = a.url ? hits.get(canonicalize(a.url)) : undefined;
      if (!hit || isEditorPinned(item) || isEditorPinned(a)) return true;
      if (item.same_fact_demoted || a.same_fact_demoted) return true;
      const b = hit.pair.b;
      removed.push({
        bucket, title: a.title, url: a.url, item, matched_edition: b.edition ?? basename(resolve(editionDir)),
        ...(b.edition ? {} : { scope: "current-edition" }),
        matched_title: b.title, matched_url: b.url, matched_bucket: b.edition ? "past" : "highlight",
        shared_products: [], evidence: "judge", repeats: hit.repeats,
      });
      return false;
    });
  }
  if (removed.length > 0) {
    const logPath = resolve(editionDir, REMOVED_REL);
    const previous: Item[] = existsSync(logPath) ? JSON.parse(readFileSync(logPath, "utf8")).removed ?? [] : [];
    const entries = new Map([...previous, ...removed].map((r) => [`${r.bucket}:${r.url}`, r]));
    // Log antes do approved: falha no meio não pode remover sem registro.
    writeFileSync(logPath, JSON.stringify({ removed: [...entries.values()] }, null, 2), "utf8");
    writeFileSync(approvedPath, JSON.stringify(approved, null, 2), "utf8");
  }
  markApplied();
  return { ok: true, removed: removed.length };
}

const CLI_SPEC: CliSpec = {
  script: "scripts/stage1-repeat-judge.ts",
  values: ["edition-dir"],
  positional: (v) => v === "prepare" || v === "apply",
  errorExit: 2,
};

function main(argv: string[]): void {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  const { positional, values } = parseArgs(argv);
  const [cmd] = positional;
  const dir = values["edition-dir"];
  if (!dir || !cmd) {
    console.error("Uso: stage1-repeat-judge.ts prepare|apply --edition-dir DIR");
    process.exitCode = 2;
    return;
  }
  const out = cmd === "prepare" ? prepare(dir) : apply(dir);
  process.stdout.write(JSON.stringify(out) + "\n");
  if ("ok" in out && !out.ok) {
    console.error(`[stage1-repeat-judge] nada removido: ${out.reason}`);
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) main(process.argv.slice(2));
