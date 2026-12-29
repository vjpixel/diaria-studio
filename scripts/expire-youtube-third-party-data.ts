/**
 * scripts/expire-youtube-third-party-data.ts (#15280, item d)
 *
 * Expira o dado de vídeos de OUTROS canais lido pela YouTube Data API depois
 * de 30 dias da coleta (Developer Policies III.E.4.d; decisão do editor de
 * 11/12/2026). Regras e formato da redução em
 * `scripts/lib/diaria/youtube-third-party-retention.ts`.
 *
 *   - `{data}/editions/**\/_internal/youtube-title-research*.json`: reduzido a
 *     agregados (sem título, ID nem canal), `status: "expired"`.
 *   - `{data}/youtube-capa-benchmark/{AAAA-MM-DD}/`: apagado inteiro
 *     (miniaturas + JSON com títulos e IDs).
 *
 * Roda sozinho: `youtube-title-research.ts` (Stage 2 de toda edição, Stage 4 e
 * `/diaria-video-roteiro`) e `youtube-capa-benchmark.ts` chamam
 * `sweepThirdPartyYouTubeData` no início, fail-soft. Este CLI é o caminho
 * manual (auditoria, limpeza fora do fluxo).
 *
 * Uso:
 *   npx tsx scripts/expire-youtube-third-party-data.ts [--data-dir DIR] [--dry-run] [--now ISO]
 *
 * Stdout: JSON `{ dry_run, reduced, deleted, errors }` (caminhos). Exit 0 com a
 * varredura feita (mesmo com erro pontual, listado em `errors`); 1 quando
 * algum item falhou; 2 uso inválido.
 */

import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findUnknownFlags, isMainModule, parseArgs, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import {
  THIRD_PARTY_RETENTION_DAYS,
  isExpired,
  parseCollectedAt,
  reduceTitleResearch,
} from "./lib/diaria/youtube-third-party-retention.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_FLAGS = ["data-dir", "dry-run", "now", "help"] as const;

/** Arquivos da pesquisa de títulos dentro de `_internal/` (D1 do Stage 2 e roteiro de vídeo). */
const TITLE_RESEARCH_FILE_RE = /^youtube-title-research(-roteiro)?\.json$/;
export const CAPA_BENCHMARK_DIRNAME = "youtube-capa-benchmark";

export interface SweepOptions {
  dataDir: string;
  now: Date;
  dryRun?: boolean;
  days?: number;
}

export interface SweepResult {
  dry_run: boolean;
  reduced: string[];
  deleted: string[];
  errors: { path: string; error: string }[];
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * `_internal/` de cada edição, nos dois layouts: aninhado por mês
 * (`editions/{AAMM}/{AAMMDD}/`) e o plano antigo (`editions/{AAMMDD}/`).
 */
export function editionInternalDirs(editionsRoot: string): string[] {
  const out: string[] = [];
  for (const a of safeReaddir(editionsRoot)) {
    const lvl1 = join(editionsRoot, a);
    if (!isDir(lvl1)) continue;
    if (isDir(join(lvl1, "_internal"))) out.push(join(lvl1, "_internal"));
    for (const b of safeReaddir(lvl1)) {
      if (b === "_internal") continue;
      const internal = join(lvl1, b, "_internal");
      if (isDir(internal)) out.push(internal);
    }
  }
  return out;
}

/** Data da coleta de um arquivo: `generated_at`, senão a modificação do arquivo. */
function collectedAtOf(path: string, json: Record<string, unknown> | null): Date {
  return parseCollectedAt(json?.generated_at) ?? statSync(path).mtime;
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Varre `dataDir` e expira o que passou da janela. Nunca lança: erro de um
 * item vai para `errors` e a varredura segue.
 */
export function sweepThirdPartyYouTubeData(opts: SweepOptions): SweepResult {
  const days = opts.days ?? THIRD_PARTY_RETENTION_DAYS;
  const result: SweepResult = { dry_run: Boolean(opts.dryRun), reduced: [], deleted: [], errors: [] };

  for (const internal of editionInternalDirs(join(opts.dataDir, "editions"))) {
    for (const name of safeReaddir(internal)) {
      if (!TITLE_RESEARCH_FILE_RE.test(name)) continue;
      const path = join(internal, name);
      try {
        const json = readJson(path);
        if (json?.status === "expired") continue;
        if (!isExpired(collectedAtOf(path, json), opts.now, days)) continue;
        if (!json) {
          // JSON ilegível não dá para reduzir; o dado de terceiros sai junto com o arquivo.
          if (!opts.dryRun) rmSync(path, { force: true });
          result.deleted.push(path);
          continue;
        }
        if (!opts.dryRun) writeFileSync(path, JSON.stringify(reduceTitleResearch(json, opts.now), null, 2) + "\n");
        result.reduced.push(path);
      } catch (e) {
        result.errors.push({ path, error: (e as Error).message });
      }
    }
  }

  const benchRoot = join(opts.dataDir, CAPA_BENCHMARK_DIRNAME);
  for (const name of safeReaddir(benchRoot)) {
    const dir = join(benchRoot, name);
    if (!isDir(dir)) continue;
    try {
      const jsonPath = join(dir, "benchmark.json");
      const json = existsSync(jsonPath) ? readJson(jsonPath) : null;
      const collected =
        parseCollectedAt(basename(dir)) ?? parseCollectedAt(json?.generated_at) ?? statSync(existsSync(jsonPath) ? jsonPath : dir).mtime;
      if (!isExpired(collected, opts.now, days)) continue;
      if (!opts.dryRun) rmSync(dir, { recursive: true, force: true });
      result.deleted.push(dir);
    } catch (e) {
      result.errors.push({ path: dir, error: (e as Error).message });
    }
  }
  return result;
}

/**
 * Chamada fail-soft dos scripts que coletam (pesquisa de títulos, benchmark):
 * expira o que venceu e avisa no stderr, sem nunca derrubar quem chamou.
 */
export function expireThirdPartyYouTubeDataSoft(dataDir: string, now: Date, warn: (msg: string) => void): void {
  try {
    const r = sweepThirdPartyYouTubeData({ dataDir, now });
    const n = r.reduced.length + r.deleted.length;
    if (n) warn(`[info] dado de outros canais do YouTube com mais de ${THIRD_PARTY_RETENTION_DAYS} dias: ${r.reduced.length} reduzido(s) a agregados, ${r.deleted.length} apagado(s) (#15280)`);
    for (const e of r.errors) warn(`[aviso] expiração de dado do YouTube falhou em ${e.path}: ${e.error} (#15280)`);
  } catch (e) {
    warn(`[aviso] expiração de dado do YouTube falhou: ${(e as Error).message} (#15280)`);
  }
}

/**
 * `data/` a partir do diretório de uma edição: o pai da pasta `editions` que
 * a contém. `null` quando a edição não mora sob uma pasta `editions` (diretório
 * temporário de teste, por exemplo): aí não há o que varrer.
 */
export function dataDirFromEditionDir(editionDir: string): string | null {
  let cur = resolve(editionDir);
  for (;;) {
    const parent = dirname(cur);
    if (parent === cur) return null;
    if (basename(cur) === "editions") return parent;
    cur = parent;
  }
}

async function main(): Promise<number> {
  if (refuseDryRunValue(process.argv.slice(2), "expire-youtube-third-party-data")) return 2; // #17711
  const argv = process.argv.slice(2);
  const usage = "uso: expire-youtube-third-party-data.ts [--data-dir DIR] [--dry-run] [--now ISO]";
  const unknown = findUnknownFlags(argv, KNOWN_FLAGS);
  const args = parseArgs(argv);
  if (unknown.length || args.flags.has("help")) {
    if (unknown.length) console.error(`flag(s) desconhecida(s): ${unknown.join(", ")}`);
    console.error(usage);
    return unknown.length ? 2 : 0;
  }
  const now = args.values.now ? parseCollectedAt(args.values.now) : new Date();
  if (!now) {
    console.error(`--now inválido (ISO, ex. 2026-12-11T00:00:00Z)\n${usage}`);
    return 2;
  }
  const dataDir = resolve(args.values["data-dir"] ?? join(ROOT, "data"));
  const r = sweepThirdPartyYouTubeData({ dataDir, now, dryRun: args.flags.has("dry-run") });
  console.log(JSON.stringify(r));
  return r.errors.length ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  void runCli(main, { onError: (e) => console.error(`erro: ${(e as Error).message}`) });
}
