#!/usr/bin/env node
/**
 * gc-data-dir.ts (#7278)
 *
 * Inventaria e (só com `--apply`) remove cache/intermediário/backup
 * redundante sob `data/` — a pasta do editor, sincronizada por Google Drive,
 * com conteúdo de negócio. Política pura em `scripts/lib/data-dir-gc-policy.ts`
 * (buckets, guard de exclusão, retenção); este script é só a camada fina de
 * I/O (walk do filesystem + dry-run/apply), seguindo a convenção
 * ESTRUTURAL de `prune-audience-history.ts` (#7129) — lib pura + script
 * fino + idempotente. **O DEFAULT do dry-run diverge de propósito**:
 * `prune-audience-history.ts` aplica por padrão (`--dry-run` precisa ser
 * passado pra SÓ listar) porque seu blast radius é baixo (snapshot de
 * audiência, regenerável). Aqui o dado é `data/` inteiro — conteúdo de
 * negócio do editor — então o default é invertido: `--dry-run` é
 * IMPLÍCITO, `--apply` precisa ser passado pra agir.
 *
 * **`--dry-run` é o DEFAULT — `main()` só lista candidatos e por quê, nunca
 * apaga nada, a menos que `--apply` seja passado explicitamente.** O
 * inventário medido vale mais que a deleção; a deleção é decisão do editor
 * (corpo da issue #7278).
 *
 * Escopo desta fatia (ver docstring de `data-dir-gc-policy.ts` pro
 * detalhamento e o que fica de fora — agendamento armado, alarme de cota,
 * normalização de layout de `editions/{AAMMDD}` são follow-up separado):
 *   1. `_internal/_forensic/` de edição FECHADA (Stage 6 concluído).
 *   2. `tmp-*` em `_internal/` de edição FECHADA.
 *   3. `*-embedded.html` em `_internal/` de edição FECHADA.
 *   4. Cópias-irmãs de conflito do OneDrive (`-safeBackup-*`, sufixo de
 *      máquina, `.bak[-data]`) em QUALQUER lugar sob `data/` — **OPT-IN
 *      desde #9732**: listadas no inventário, mas o `--apply` só remove com
 *      `--include-bucket backup-sibling`. Mesmo com o opt-in: nunca store
 *      (`*.db*`/`*.sqlite*`) nem arquivo editorial (`0N-*.md`, `*.md` sob
 *      `editions/`), só cópia cujo arquivo canônico existe ao lado, agrupadas
 *      por família (nome canônico) e com idade conservadora (> 28d pelo mais
 *      recente entre mtime/ctime/birthtime — a renomeação de conflito
 *      preserva o mtime do original).
 *   5. `.mv-cache-*.json` (cache MillionVerifier, qualquer idade > 30d) —
 *      **OPT-IN desde #9725**: listado no inventário, mas o `--apply` só
 *      remove com `--include-bucket mv-cache` (pode guardar resultado pago
 *      ainda não persistido nos CSVs — caso de 260728, 13k e-mails).
 *   6. `diaria-subscribers/*.db.backup-*` (+ sidecars `-shm`/`-wal`) —
 *      mantém os N conjuntos mais recentes por `.db` (`--db-backup-keep`,
 *      default 3, #9725) e, fora deles, só remove backup com ≥ 14 dias pelo
 *      timestamp do NOME (`--db-backup-min-age-days`, #9730). Cópia de
 *      conflito do OneDrive de um backup entra no conjunto de origem.
 *
 * `beehiiv-backup/` NUNCA é removido (guard). Desde #9725 o dry-run imprime
 * um RELATÓRIO dos snapshots semanais (`YYYY-MM-DD/`) com tamanho e quais
 * uma retenção dos `--beehiiv-keep` (default 4) mais recentes liberaria —
 * nunca o snapshot mais antigo de cada mês (piso mensal, #10710) —
 * apagar é decisão do editor, fora deste script.
 *
 * **Agendado (#9725):** `Diaria-Gc-Data-Dir-Weekly` em
 * `scripts/lib/scheduled-tasks.ts` roda `--apply` semanal na `300` (seguido
 * de um passo best-effort de dry-run que deixa o relatório de
 * `beehiiv-backup/` no log, #9730), sem
 * `--include-bucket` (mv-cache e backup-sibling ficam de fora, #9732) e sem `--data-root` (argv
 * estático do registro — a premissa de "humano digitando o path" abaixo
 * continua valendo pro único caminho que aceita `--data-root`).
 *
 * "Edição fechada" = `_internal/.step-6-done.json` existe (Stage 6/
 * Agendamento concluído, `scripts/lib/pipeline-state.ts::sentinelExists`) —
 * critério sugerido no corpo da issue. Edição em andamento nunca é tocada,
 * mesmo que velha (uma edição pode ficar em rascunho por decisão editorial).
 *
 * `dataRoot` é injetável (default `<repo>/data`) — mesmo padrão de
 * `resolveRunLogPath(rootDir)` (`run-log.ts`) — pra testes rodarem contra
 * um tmpdir fixture em vez do `data/` real (junction pro Google Drive do
 * editor, nunca tocado por teste). **Premissa assumida, registrada e não
 * validada (achado de review):** `--data-root` não é sanitizado além do
 * `existsSync` em `main()` — sem checagem de path traversal, symlink fora
 * da árvore esperada, ou formato. Aceitável pro modelo de confiança atual
 * (CLI operado por humano digitando o valor, mesma classe de `--db`/
 * `--manifest` nos scripts de ingestão) — revisitar SE este script for
 * chamado por algo que não seja um humano digitando o path (ex: agendado
 * via `scheduled-tasks.ts`, item 4 do follow-up desta issue, recebendo o
 * valor de config em vez de argv).
 *
 * Uso:
 *   npx tsx scripts/gc-data-dir.ts [--apply] [--json] [--data-root <path>]
 *     [--include-bucket mv-cache,backup-sibling] [--db-backup-keep N]
 *     [--db-backup-min-age-days N] [--beehiiv-keep N]
 *
 * Flag malformada (bucket desconhecido, N < 1, sem valor) aborta com exit 2
 * antes de qualquer varredura — nunca cai no default em silêncio.
 *
 * Sem `--apply`: lista cada candidato (path, bucket, tamanho, motivo) +
 * total por bucket. Com `--apply`: remove de fato, best-effort por arquivo
 * (mesmo padrão de `invalidateSiblingManifests`/`atomicCommitRebuild` —
 * `data/` é junctioned pro Google Drive, que segura arquivo por ~100-500ms
 * durante sync; falha em 1 arquivo não aborta a run inteira nem impede os
 * demais) — e sai com `process.exitCode = 1` se QUALQUER remoção falhar
 * (achado de review: antes disso, um chamador que só olhasse o exit code
 * via `--apply` sem supervisão nunca saberia que remoções falharam).
 *
 * **Varredura é fail-soft por entrada, não por run inteira (achado de
 * review):** `readdirSync`/`statSync` podem lançar por causa do MESMO
 * comportamento do Google Drive documentado em `data-dir-gc-policy.ts`
 * (arquivo "sumindo" durante sync, ~100-500ms) — inclusive durante
 * `--dry-run`, que este script apresenta como "sempre seguro". Cada
 * entrada ilegível é pulada e contada em `scanErrors` (reportado em texto
 * e no `--json`) em vez de derrubar o inventário inteiro por um `ENOENT`
 * de meio de sync.
 */

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, getIntArg, getStringArg, hasFlag, isMainModule, applyCliAction, type CliSpec, refuseDryRun } from "./lib/cli-args.ts";
import { sentinelExists } from "./lib/pipeline-state.ts";
import {
  type GcCandidate,
  type GcBucket,
  type AgedFile,
  type BeehiivSnapshotReport,
  type SnapshotDirInfo,
  isForensicCacheDir,
  isTmpIntermediateFilename,
  isEmbeddedHtmlFilename,
  isBackupSiblingFilename,
  isMvCacheFilename,
  parseDbBackupFilename,
  isBeehiivSnapshotDirName,
  classifyBackupSiblings,
  classifyMvCache,
  classifyDbBackups,
  planBeehiivSnapshotReport,
  resolveEnabledBuckets,
  guardCandidates,
  DB_BACKUP_DIR,
  BACKUP_SIBLING_RETENTION_DAYS,
  DB_BACKUP_KEEP_DEFAULT,
  DB_BACKUP_MIN_AGE_DAYS_DEFAULT,
  BEEHIIV_SNAPSHOT_KEEP_REPORT_DEFAULT,
} from "./lib/data-dir-gc-policy.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_DATA_ROOT = resolve(ROOT, "data");

// ---------------------------------------------------------------------------
// FS helpers (não-puros — vivem aqui, não no lib de política)
// ---------------------------------------------------------------------------

function toRelPath(dataRoot: string, absPath: string): string {
  return relative(dataRoot, absPath).replace(/\\/g, "/");
}

function ageDaysOf(mtimeMs: number, nowMs: number): number {
  return Math.floor((nowMs - mtimeMs) / 86_400_000);
}

/** Timestamp de onde sai a IDADE de uma cópia-irmã (#9732). Injetável só
 *  pra teste: `utimesSync` não recua ctime/birthtime, então uma fixture não
 *  consegue envelhecer o arquivo pelo critério de produção. */
export type SiblingTimestampFn = (st: import("node:fs").Stats) => number;

/** @default de `SiblingTimestampFn` — o MAIS RECENTE entre mtime, ctime e
 *  birthtime (#9732). A renomeação de conflito do OneDrive preserva o mtime
 *  do original (uma cópia nasce "velha"); rename/criação atualizam ctime
 *  (Linux e NTFS) e a cópia que chega por sync nasce com birthtime novo.
 *  Pegar o máximo erra só pro lado seguro (arquivo parece mais novo). */
export const conservativeTimestampMs: SiblingTimestampFn = (st) =>
  Math.max(st.mtimeMs, st.ctimeMs, Number.isFinite(st.birthtimeMs) ? st.birthtimeMs : 0);

/** `readdirSync` fail-soft (achado de review) — o mesmo comportamento do
 *  cliente Google Drive documentado em `data-dir-gc-policy.ts` (arquivo
 *  "sumindo" durante sync) pode fazer QUALQUER `readdirSync`/`statSync`
 *  lançar no meio da varredura, inclusive em `--dry-run`. Uma falha aqui
 *  não pode derrubar o inventário inteiro — só pula a entrada e anota o
 *  motivo em `scanErrors` (reportado no summary, texto e `--json`). */
function tryReaddir(absDir: string, scanErrors: string[]): import("node:fs").Dirent[] {
  try {
    return readdirSync(absDir, { withFileTypes: true });
  } catch (e) {
    scanErrors.push(`readdir ${absDir}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** `statSync` fail-soft — mesma razão de `tryReaddir`. `null` = entrada pulada. */
function tryStat(absPath: string, scanErrors: string[]): import("node:fs").Stats | null {
  try {
    return statSync(absPath);
  } catch (e) {
    scanErrors.push(`stat ${absPath}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** Soma recursiva de tamanho — usado só pro bucket `_forensic/` (removido
 *  como árvore inteira, não arquivo a arquivo). Entrada ilegível é pulada,
 *  não aborta a soma do resto da árvore. */
function dirSizeBytes(absDir: string, scanErrors: string[]): number {
  let total = 0;
  for (const entry of tryReaddir(absDir, scanErrors)) {
    const p = resolve(absDir, entry.name);
    if (entry.isDirectory()) {
      total += dirSizeBytes(p, scanErrors);
    } else if (entry.isFile()) {
      const st = tryStat(p, scanErrors);
      if (st) total += st.size;
    }
  }
  return total;
}

/** Lista arquivos (não-recursiva) diretamente sob `absDir`, com tamanho e idade. */
function listFilesShallow(dataRoot: string, absDir: string, nowMs: number, scanErrors: string[]): AgedFile[] {
  if (!existsSync(absDir)) return [];
  const out: AgedFile[] = [];
  for (const entry of tryReaddir(absDir, scanErrors)) {
    if (!entry.isFile()) continue;
    const p = resolve(absDir, entry.name);
    const st = tryStat(p, scanErrors);
    if (!st) continue;
    out.push({ relPath: toRelPath(dataRoot, p), sizeBytes: st.size, ageDays: ageDaysOf(st.mtimeMs, nowMs), mtimeMs: st.mtimeMs });
  }
  return out;
}

/** Walk recursivo de `data/` inteiro pra achar cópias-irmãs de conflito e
 *  cache MV — não desce em `_internal/_forensic` de edição fechada (já
 *  contado como 1 candidato só) nem nos diretórios do guard (evita gastar
 *  tempo andando `beehiiv-backup/`, que pode ser grande). */
function walkForSiblingsAndCache(
  dataRoot: string,
  absDir: string,
  nowMs: number,
  siblings: AgedFile[],
  mvCache: AgedFile[],
  dbBackups: AgedFile[],
  scanErrors: string[],
  siblingTimestamp: SiblingTimestampFn,
): void {
  if (!existsSync(absDir)) return;
  for (const entry of tryReaddir(absDir, scanErrors)) {
    const p = resolve(absDir, entry.name);
    const rel = toRelPath(dataRoot, p);
    if (entry.isDirectory()) {
      if (rel === "beehiiv-backup" || rel.startsWith("beehiiv-backup/")) continue;
      if (rel === "snippets" || rel.startsWith("snippets/")) continue;
      if (isForensicCacheDir(rel)) continue; // contado à parte, pelo passo de edições
      walkForSiblingsAndCache(dataRoot, p, nowMs, siblings, mvCache, dbBackups, scanErrors, siblingTimestamp);
      continue;
    }
    if (!entry.isFile()) continue;
    const st = tryStat(p, scanErrors);
    if (!st) continue;
    const aged: AgedFile = { relPath: rel, sizeBytes: st.size, ageDays: ageDaysOf(st.mtimeMs, nowMs), mtimeMs: st.mtimeMs };
    // Bucket 6 (#9725): só arquivos DIRETAMENTE sob `diaria-subscribers/`.
    // Exclusivo com os demais — um backup do store nunca é tratado como
    // cópia-irmã (retenção por N, não por idade).
    if (rel === `${DB_BACKUP_DIR}/${entry.name}` && parseDbBackupFilename(entry.name)) {
      dbBackups.push(aged);
      continue;
    }
    // mv-cache tem PRECEDÊNCIA e é exclusivo (#9725, achado no dry-run real
    // de 06/10/2026): `.mv-cache-…-predator-safeBackup-0001.json` também
    // casa `isBackupSiblingFilename`, e cair no bucket `backup-sibling`
    // (default do --apply) furaria o opt-in do mv-cache — a cópia-irmã de
    // conflito do cache pode ser justamente a que guarda o resultado pago.
    if (isMvCacheFilename(entry.name)) {
      mvCache.push(aged);
      continue;
    }
    // Idade CONSERVADORA (#9732) — nunca o mtime cru, que a renomeação de
    // conflito herda do original. #9735: o MESMO timestamp vale pra ordem
    // (`mtimeMs`, que `classifyBackupSiblings` usa pra escolher a cópia mais
    // recente da família) — com o mtime cru ali, a cópia preservada podia ser
    // a mais ANTIGA, justamente a que herdou o mtime do original.
    if (isBackupSiblingFilename(entry.name)) {
      const ts = siblingTimestamp(st);
      siblings.push({ ...aged, ageDays: ageDaysOf(ts, nowMs), mtimeMs: ts });
    }
  }
}

/** Relatório (#9725) dos snapshots semanais `beehiiv-backup/YYYY-MM-DD/` —
 *  SÓ LEITURA: soma tamanho e diz quais uma retenção por N liberaria. Nada
 *  aqui vira `GcCandidate`; `--apply` nunca toca `beehiiv-backup/`. */
export function collectBeehiivBackupReport(
  dataRoot: string,
  keep: number = BEEHIIV_SNAPSHOT_KEEP_REPORT_DEFAULT,
  scanErrors: string[] = [],
): BeehiivSnapshotReport | null {
  const root = resolve(dataRoot, "beehiiv-backup");
  if (!existsSync(root)) return null;
  const snapshots: SnapshotDirInfo[] = [];
  for (const entry of tryReaddir(root, scanErrors)) {
    if (!entry.isDirectory() || !isBeehiivSnapshotDirName(entry.name)) continue;
    const abs = resolve(root, entry.name);
    snapshots.push({ relPath: toRelPath(dataRoot, abs), sizeBytes: dirSizeBytes(abs, scanErrors) });
  }
  return planBeehiivSnapshotReport(snapshots, keep);
}

/** Enumera diretórios de edição, nos DOIS layouts (#7278 achado colateral):
 *  `editions/{YYMM}/{AAMMDD}` (atual) e `editions/{AAMMDD}` (residual, 15
 *  diretórios medidos em julho/2026). Normalizar pro layout único é
 *  follow-up separado — este script só precisa ENXERGAR os dois pra não
 *  errar silenciosamente. */
function listEditionDirs(editionsRoot: string, scanErrors: string[]): string[] {
  if (!existsSync(editionsRoot)) return [];
  const out: string[] = [];
  for (const entry of tryReaddir(editionsRoot, scanErrors)) {
    if (!entry.isDirectory()) continue;
    if (/^\d{6}$/.test(entry.name)) {
      out.push(resolve(editionsRoot, entry.name)); // layout flat residual
      continue;
    }
    if (/^\d{4}$/.test(entry.name)) {
      const monthDir = resolve(editionsRoot, entry.name);
      for (const sub of tryReaddir(monthDir, scanErrors)) {
        if (sub.isDirectory() && /^\d{6}$/.test(sub.name)) out.push(resolve(monthDir, sub.name));
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Coleta de candidatos
// ---------------------------------------------------------------------------

export interface CollectResult {
  candidates: GcCandidate[];
  /** Entradas que não puderam ser lidas durante a varredura (best-effort,
   *  ver docstring do módulo) — "readdir/stat <path>: <motivo>". Nunca
   *  aborta o inventário; só sinaliza que ele pode estar incompleto ali. */
  scanErrors: string[];
}

export interface CollectOptions {
  /** Conjuntos de backup do store preservados por `.db` (#9725). Default 3. */
  dbBackupKeep?: number;
  /** Piso de idade (dias, pelo stamp no nome) pra remover backup do store (#9730). Default 14. */
  dbBackupMinAgeDays?: number;
  /** De onde sai a idade das cópias-irmãs (#9732). Default
   *  `conservativeTimestampMs`; só teste sobrescreve. */
  siblingTimestamp?: SiblingTimestampFn;
}

/** Inventário COMPLETO — inclui buckets opt-in (`mv-cache`); quem decide o
 *  que o `--apply` remove é `main()` via `resolveEnabledBuckets`. */
export function collectCandidates(
  dataRoot: string = DEFAULT_DATA_ROOT,
  nowMs: number = Date.now(),
  opts: CollectOptions = {},
): CollectResult {
  if (!existsSync(dataRoot)) return { candidates: [], scanErrors: [] };
  const candidates: GcCandidate[] = [];
  const scanErrors: string[] = [];
  const editionsRoot = resolve(dataRoot, "editions");

  // Buckets 1-3: dentro de `_internal/` de edições FECHADAS.
  for (const editionDir of listEditionDirs(editionsRoot, scanErrors)) {
    if (!sentinelExists(editionDir, 6)) continue; // não fechada — nunca tocar
    const internalDir = resolve(editionDir, "_internal");
    if (!existsSync(internalDir)) continue;

    const forensicDir = resolve(internalDir, "_forensic");
    if (existsSync(forensicDir)) {
      candidates.push({
        relPath: toRelPath(dataRoot, forensicDir),
        bucket: "forensic-cache",
        sizeBytes: dirSizeBytes(forensicDir, scanErrors),
        reason: "cache intra-edição de HTML bruto (url-body-cache.ts) — edição fechada, #959 já proíbe expor a agentes",
      });
    }

    for (const f of listFilesShallow(dataRoot, internalDir, nowMs, scanErrors)) {
      const basename = f.relPath.split("/").pop()!;
      if (isTmpIntermediateFilename(basename)) {
        candidates.push({
          ...f,
          bucket: "tmp-intermediate",
          reason: "intermediário do Stage 1 — resultado já vive em 01-approved.json/01-categorized.md, edição fechada",
        });
      } else if (isEmbeddedHtmlFilename(basename)) {
        candidates.push({
          ...f,
          bucket: "embedded-html",
          reason: "render derivado (regenerável do markdown), edição fechada",
        });
      }
    }
  }

  // Buckets 4-5: qualquer lugar sob `data/`; bucket 6: `diaria-subscribers/`.
  const siblings: AgedFile[] = [];
  const mvCache: AgedFile[] = [];
  const dbBackups: AgedFile[] = [];
  walkForSiblingsAndCache(
    dataRoot,
    dataRoot,
    nowMs,
    siblings,
    mvCache,
    dbBackups,
    scanErrors,
    opts.siblingTimestamp ?? conservativeTimestampMs,
  );
  candidates.push(
    ...classifyBackupSiblings(siblings, BACKUP_SIBLING_RETENTION_DAYS, {
      canonicalExists: (rel) => existsSync(resolve(dataRoot, rel)),
    }),
  );
  candidates.push(...classifyMvCache(mvCache));
  candidates.push(
    ...classifyDbBackups(dbBackups, opts.dbBackupKeep ?? DB_BACKUP_KEEP_DEFAULT, {
      nowMs,
      minAgeDays: opts.dbBackupMinAgeDays ?? DB_BACKUP_MIN_AGE_DAYS_DEFAULT,
    }),
  );

  return { candidates: guardCandidates(candidates), scanErrors };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Assinatura de `rmSync` — injetável em `main()` só pra teste (regressão
 *  portável do exit code sob falha de remoção, achado de review; mockar
 *  `node:fs` não funciona sob tsx+Node24 neste repo, ver comentário em
 *  test/stage4-capture-state.test.ts). Produção sempre usa o `rmSync` real. */
export type RmFn = (path: string, opts: { recursive: boolean; force: boolean }) => void;

const CLI_SPEC: CliSpec = {
  script: "scripts/gc-data-dir.ts",
  booleans: ["apply", "json", "dry-run"],
  values: ["data-root", "include-bucket", "db-backup-keep", "db-backup-min-age-days", "beehiiv-keep"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/gc-data-dir.ts [--apply] [--json] [--dry-run] [--data-root <valor>] [--include-bucket <valor>] [--db-backup-keep <valor>] [--db-backup-min-age-days <valor>] [--beehiiv-keep <valor>] [--help | -h]",
    "Sem --apply só lista; com --apply REMOVE arquivos de data/.",
  ].join("\n"),
};

export function main(
  argv: string[] = process.argv.slice(2),
  rmFn: RmFn = rmSync,
  /** Só teste (#9732): idade das cópias-irmãs — ver `SiblingTimestampFn`. */
  siblingTimestamp: SiblingTimestampFn = conservativeTimestampMs,
): void {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) {
    process.exitCode = exit;
    return;
  }
  if (refuseDryRun(argv, "gc-data-dir", ["apply"])) {
    process.exitCode = 2;
    return;
  }
  const apply = hasFlag(argv, "apply");
  const asJson = hasFlag(argv, "json");
  const dataRoot = getArg(argv, "data-root") || DEFAULT_DATA_ROOT;

  // Flags novas (#9725) validadas ANTES de qualquer varredura/remoção —
  // fail-closed: flag malformada aborta com exit 2, nunca degrada pro
  // default em silêncio (um `--include-bucket mvcache` com typo não pode
  // virar "rodou sem incluir"; um `--db-backup-keep 0` não pode apagar todos).
  let enabledBuckets: Set<GcBucket>;
  let dbBackupKeep: number;
  let dbBackupMinAgeDays: number;
  let beehiivKeep: number;
  try {
    const includeRaw = getStringArg(argv, "include-bucket", { example: "mv-cache" });
    enabledBuckets = resolveEnabledBuckets(includeRaw ? includeRaw.split(",") : []);
    dbBackupKeep = getIntArg(argv, "db-backup-keep", { min: 1 }) ?? DB_BACKUP_KEEP_DEFAULT;
    dbBackupMinAgeDays = getIntArg(argv, "db-backup-min-age-days", { min: 1 }) ?? DB_BACKUP_MIN_AGE_DAYS_DEFAULT;
    beehiivKeep = getIntArg(argv, "beehiiv-keep", { min: 1 }) ?? BEEHIIV_SNAPSHOT_KEEP_REPORT_DEFAULT;
  } catch (e) {
    console.error(`[gc-data-dir] ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
    return;
  }

  if (!existsSync(dataRoot)) {
    console.error(`[gc-data-dir] ${dataRoot} não existe — nada a fazer (ver docs/setup.md, passo 2b).`);
    return;
  }

  const collected = collectCandidates(dataRoot, Date.now(), { dbBackupKeep, dbBackupMinAgeDays, siblingTimestamp });
  const scanErrors = collected.scanErrors;
  // `candidates` = o que o `--apply` remove; `optInSkipped` = inventariado
  // mas fora do default (ex: `mv-cache`), só removido com --include-bucket.
  const candidates = collected.candidates.filter((c) => enabledBuckets.has(c.bucket));
  const optInSkipped = collected.candidates.filter((c) => !enabledBuckets.has(c.bucket));
  const totalBytes = candidates.reduce((sum, c) => sum + c.sizeBytes, 0);
  const optInSkippedBytes = optInSkipped.reduce((sum, c) => sum + c.sizeBytes, 0);
  // Relatório de `beehiiv-backup/` só no dry-run (#9725): o `--apply`
  // agendado não precisa andar ~1 GB de snapshots toda semana pra um
  // relatório que ninguém lê no log do timer.
  const beehiivReport = apply ? null : collectBeehiivBackupReport(dataRoot, beehiivKeep, scanErrors);

  // Remoção acontece ANTES de qualquer output — achado de review: o
  // `--json` saía ANTES do loop de `--apply` e nunca refletia o que de
  // fato foi removido (nem sucesso nem falha por arquivo). Agora TODO
  // output (texto ou `--json`) é emitido depois do efeito já ter
  // acontecido — nunca afirma resultado antes dele existir.
  let removed = 0;
  let failed = 0;
  const removals: Array<{ rel_path: string; removed: boolean; error?: string }> = [];
  if (apply) {
    for (const c of candidates) {
      const abs = resolve(dataRoot, c.relPath);
      try {
        rmFn(abs, { recursive: true, force: true });
        removed++;
        removals.push({ rel_path: c.relPath, removed: true });
      } catch (e) {
        failed++;
        const message = e instanceof Error ? e.message : String(e);
        removals.push({ rel_path: c.relPath, removed: false, error: message });
        console.error(
          `⚠️  [gc-data-dir] falha ao remover ${c.relPath}: ${message} — seguindo (best-effort).`,
        );
      }
    }
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          apply,
          enabled_buckets: [...enabledBuckets],
          total_bytes: totalBytes,
          candidates,
          opt_in_skipped: optInSkipped,
          opt_in_skipped_bytes: optInSkippedBytes,
          ...(apply ? {} : { beehiiv_backup_report: beehiivReport }),
          scan_errors: scanErrors,
          ...(apply ? { removed, failed, removals } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    for (const c of candidates) {
      console.log(`[${c.bucket}] ${formatBytes(c.sizeBytes).padStart(9)}  ${c.relPath}  — ${c.reason}`);
    }
    const byBucket = new Map<string, { count: number; bytes: number }>();
    for (const c of candidates) {
      const cur = byBucket.get(c.bucket) ?? { count: 0, bytes: 0 };
      cur.count++;
      cur.bytes += c.sizeBytes;
      byBucket.set(c.bucket, cur);
    }
    console.log("");
    for (const [bucket, { count, bytes }] of byBucket) {
      console.log(`  ${bucket}: ${count} item(ns), ${formatBytes(bytes)}`);
    }
    if (optInSkipped.length > 0) {
      const names = [...new Set(optInSkipped.map((c) => c.bucket))].join(",");
      console.log(
        `\nℹ️  ${optInSkipped.length} item(ns), ${formatBytes(optInSkippedBytes)} em bucket(s) opt-in (${names}) — ` +
          `inventariados mas NÃO removidos sem --include-bucket ${names} (#9725):`,
      );
      for (const c of optInSkipped) {
        console.log(`    [${c.bucket}] ${formatBytes(c.sizeBytes).padStart(9)}  ${c.relPath}`);
      }
    }
    if (beehiivReport) {
      console.log(
        `\n📦 beehiiv-backup/ (SÓ RELATÓRIO — nunca removido por este script, decisão do editor, #9725): ` +
          `${beehiivReport.kept.length + beehiivReport.wouldRemove.length} snapshot(s), ${formatBytes(beehiivReport.totalBytes)}; ` +
          `mantendo os ${beehiivReport.keep} mais recentes + o mais antigo de cada mês ` +
          `(${beehiivReport.monthlyFloor.length} pelo piso mensal, #10710), ${beehiivReport.wouldRemove.length} liberariam ` +
          `${formatBytes(beehiivReport.wouldRemoveBytes)}:`,
      );
      for (const s of beehiivReport.wouldRemove) {
        console.log(`    ${formatBytes(s.sizeBytes).padStart(9)}  ${s.relPath}`);
      }
    }
    if (scanErrors.length > 0) {
      console.log(
        `\n⚠️  ${scanErrors.length} entrada(s) não puderam ser lidas durante a varredura (puladas — ` +
          `inventário acima é PARCIAL nesses pontos, não um erro fatal):`,
      );
      for (const err of scanErrors) console.log(`    ${err}`);
    }
    console.log(
      `\n[gc-data-dir] total: ${candidates.length} item(ns), ${formatBytes(totalBytes)}` +
        (apply
          ? ` — --apply: ${removed} removido(s), ${failed} falha(s).`
          : " [dry-run — nada removido; rode com --apply pra remover de fato]"),
    );
  }

  // Achado de review: sem isto, um chamador que só olhasse o exit code de
  // `--apply` (ex: agendado sem supervisão — o follow-up da issue) veria
  // sucesso mesmo com TODAS as remoções tendo falhado.
  if (apply && failed > 0) {
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
