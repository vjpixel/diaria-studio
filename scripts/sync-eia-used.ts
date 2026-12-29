/**
 * sync-eia-used.ts (#369)
 *
 * Sincroniza `data/eia-used.json` a partir dos arquivos `_internal/01-eia-meta.json`
 * das edições locais. Garante que imagens já usadas — mesmo que o pipeline tenha
 * rodado em outra máquina ou o arquivo tenha sido apagado — sejam registradas
 * e não reusadas pelo eia-composer.
 *
 * Uso:
 *   npx tsx scripts/sync-eia-used.ts [--editions-dir data/editions/] [--dry-run]
 *
 * Output (stdout): JSON { scanned, added, already_present, skipped_no_meta }
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { parseEiaMeta } from "./lib/schemas/eia-meta.ts"; // #1031
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
// #4125 (item 7): lock sobre data/eia-used.json — mesma classe de race de
// eia-log-used.ts (ver rationale completo lá), mesmo mecanismo de
// scripts/lib/social-published-store.ts (#758/#918), extraído em
// scripts/lib/file-lock.ts. `withFileLock` (não acquireLock/releaseLock
// crus) porque o call site abaixo é exatamente o padrão acquire→try→
// finally-release que o helper existe pra encapsular.
import { withFileLock } from "./lib/file-lock.ts";
import { getStringArg, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const EAI_USED_PATH = resolve(ROOT, "data", "eia-used.json");

interface EaiUsedEntry {
  edition_date: string;
  image_date: string;
  title: string;
  credit: string;
  url: string;
  used_at: string;
}

// (EaiMeta interface local removida em #1031 — usa central EiaMeta inferido
// de parseEiaMeta. Schema central tem wikimedia required + image_url required;
// cast removido pra evitar mascarar drift futuro.)

/**
 * `--editions-dir <dir>` e `--dry-run`, via `cli-args.ts` (#14128). O parser
 * próprio de antes consumia o token seguinte sempre: `--editions-dir --dry-run`
 * lia `--dry-run` como diretório e o modo real gravava `data/eia-used.json`
 * (o dry-run se perdia). Agora `--editions-dir` sem valor lança, e `--dry-run`
 * vale por presença do token, em qualquer posição.
 * @pure
 */
export function parseSyncEiaArgs(argv: string[]): { editionsDir: string | undefined; dryRun: boolean } {
  return {
    editionsDir: getStringArg(argv, "editions-dir", { example: "data/editions/" }),
    dryRun: argv.includes("--dry-run"),
  };
}

function loadEaiUsed(): EaiUsedEntry[] {
  // #257 migration: ler new path primeiro, fallback p/ legacy `eai-used.json`.
  // Quando o novo arquivo for gravado pela primeira vez, ele assume; até lá,
  // o registro histórico continua sendo respeitado.
  const candidates = [
    EAI_USED_PATH,
    resolve(ROOT, "data", "eai-used.json"),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      return JSON.parse(readFileSync(path, "utf8")) as EaiUsedEntry[];
    } catch {
      continue;
    }
  }
  return [];
}

function isTitlePresent(entries: EaiUsedEntry[], title: string): boolean {
  const norm = title.toLowerCase().trim();
  return entries.some((e) => e.title.toLowerCase().trim() === norm);
}

function main() {
  if (refuseDryRunValue(process.argv.slice(2), "sync-eia-used")) { process.exitCode = 2; return; } // #17711
  let parsed: ReturnType<typeof parseSyncEiaArgs>;
  try {
    parsed = parseSyncEiaArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`[sync-eia-used] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const editionsDir = resolve(ROOT, parsed.editionsDir ?? "data/editions/");
  const dryRun = parsed.dryRun;

  // #2463: enumera ambos os layouts (flat legado + nested novo) em vez de
  // um readdirSync raso que só enxerga o flat.
  const editionDirsByAammdd = enumerateEditionDirs(editionsDir);
  const editionDirs = [...editionDirsByAammdd.keys()].sort();
  if (editionDirs.length === 0 && !existsSync(editionsDir)) {
    console.log(JSON.stringify({ scanned: 0, added: 0, already_present: 0, skipped_no_meta: 0 }));
    return;
  }

  // #4125 (item 7): lock em torno do read-modify-write inteiro (mesmo
  // arquivo/mecanismo que eia-log-used.ts, ver rationale completo lá) —
  // sem isso, uma execução concorrente de eia-log-used.ts entre o `loadEaiUsed()`
  // abaixo e o `writeFileSync` no fim deste main() teria sua entrada
  // silenciosamente perdida quando este script sobrescrevesse com
  // `[...existing, ...toAdd]` baseado num `existing` já desatualizado.
  const lockPath = EAI_USED_PATH + ".lock";
  withFileLock(lockPath, () => runSync(editionDirs, editionDirsByAammdd, dryRun));
}

/** Extraído de main() (#4125 item 7) — corpo real da sincronização, agora sob lock. */
function runSync(
  editionDirs: string[],
  editionDirsByAammdd: Map<string, string>,
  dryRun: boolean,
): void {
  const existing = loadEaiUsed();
  const toAdd: EaiUsedEntry[] = [];

  let skipped = 0;
  let alreadyPresent = 0;

  for (const yymmdd of editionDirs) {
    const editionDir = editionDirsByAammdd.get(yymmdd)!;
    // #257 migration: tentar novo nome primeiro, fallback p/ legacy.
    // Garante que edições históricas (com `01-eai-meta.json`) sejam reconstruídas
    // corretamente após o rename, evitando que o set de POTDs usadas vire zero.
    const candidates = [
      join(editionDir, "_internal", "01-eia-meta.json"),
      join(editionDir, "_internal", "01-eai-meta.json"),
    ];
    const metaPath = candidates.find((p) => existsSync(p));
    if (!metaPath) {
      skipped++;
      continue;
    }

    let meta;
    try {
      // #1031: schema-validated parse via central parseEiaMeta
      // (sem cast: TypeScript infere o tipo central; código usa optional
      // chaining então não quebra com fields opcionais)
      meta = parseEiaMeta(JSON.parse(readFileSync(metaPath, "utf8")));
    } catch {
      skipped++;
      continue;
    }

    const wiki = meta.wikimedia;
    if (!wiki?.title || !wiki?.image_date_used) {
      skipped++;
      continue;
    }

    const title = wiki.title;
    const allEntries = [...existing, ...toAdd];

    if (isTitlePresent(allEntries, title)) {
      alreadyPresent++;
      continue;
    }

    // Converter AAMMDD → ISO para edition_date
    const editionIso = `20${yymmdd.slice(0, 2)}-${yymmdd.slice(2, 4)}-${yymmdd.slice(4, 6)}`;

    toAdd.push({
      edition_date: editionIso,
      image_date: wiki.image_date_used,
      title,
      credit: wiki.credit ?? "",
      url: wiki.image_url ?? "",
      used_at: meta.composed_at ?? new Date().toISOString(),
    });
  }

  if (toAdd.length > 0 && !dryRun) {
    const updated = [...existing, ...toAdd];
    // #4125 (item 7): tmp+rename — mesmo padrão atômico de
    // social-published-store.ts (rename nunca deixa EAI_USED_PATH pela
    // metade se o processo for interrompido no meio do write).
    const tmpPath = EAI_USED_PATH + ".tmp";
    writeFileSync(tmpPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    renameSync(tmpPath, EAI_USED_PATH);
  }

  const result = {
    scanned: editionDirs.length,
    added: toAdd.length,
    already_present: alreadyPresent,
    skipped_no_meta: skipped,
    // #865: sempre boolean explícito — antes `dryRun || undefined` omitia
    // o campo quando false, criando shape variável no JSON output.
    dry_run: dryRun,
  };

  if (dryRun && toAdd.length > 0) {
    console.error(`[sync-eia-used] dry-run: ${toAdd.length} entradas seriam adicionadas:`);
    for (const e of toAdd) {
      console.error(`  + ${e.edition_date} — ${e.title} (${e.image_date})`);
    }
  }

  console.log(JSON.stringify(result));
}

if (isMainModule(import.meta.url)) main();
