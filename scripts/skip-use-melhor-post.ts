/**
 * skip-use-melhor-post.ts (#14956)
 *
 * Omite o 4º post social (USE MELHOR, `## um`) de UMA edição, num passo só e
 * idempotente. Antes era manual (edição 261207): apagar os `## um`, mover os
 * slides e o estado, tirar as chaves `um_carousel_*`, refazer o selo do
 * humanizador — esquecer um passo deixava invariantes `use-melhor-*` ou o
 * publicador tentando o 4º post.
 *
 * O que faz:
 *   1. backup em `_internal/_forensic/skip-use-melhor-{UTC}/` de `03-social.md`,
 *      `06-public-images.json`, `_internal/use-melhor-post.json` e da pendência
 *      `_internal/use-melhor-refresh-pending.json` (os que existirem);
 *   2. `turnUseMelhorPostOff` (#13977, o mesmo de `refresh-use-melhor-post.ts
 *      --off`): estado com `item: null` + `editor_off: true` (registro da
 *      omissão que o Stage 5 lê: `planUseMelhorDispatch` devolve `skip` nível
 *      info e nenhum canal despacha o `um`), tira os `## um` de `# Social` e
 *      `# Curto`, as chaves `um_carousel_*` e refaz o selo do humanizador
 *      quando ele batia antes;
 *   3. MOVE os slides `04-um-carousel-*-4x5.jpg` e o carimbo
 *      `_internal/.use-melhor-carousel-hash.json` para a mesma pasta de backup
 *      (o preview do Studio listaria os slides pelo carimbo).
 * Com `item: null` os invariantes `use-melhor-*` do Stage 4 ficam inertes e o
 * resumo do gate mostra a omissão sem ⚠️.
 *
 * Rodar de novo com a omissão completa é no-op (sem backup novo). Desfazer:
 * `refresh-use-melhor-post.ts --edition-dir ... --on` (re-seleciona; os slides
 * são regerados no fluxo normal).
 *
 * Uso: npx tsx scripts/skip-use-melhor-post.ts --edition-dir data/editions/AAMMDD/ [--reason "<motivo>"]
 * Exit 0 ok/no-op; 1 falha (o lote do passo 2 é revertido); 2 uso errado.
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import {
  loadUseMelhorPostConfigState,
  readUseMelhorPostState,
  removeUseMelhorUmSections,
  useMelhorPostStatePath,
  type UseMelhorPostConfigState,
} from "./lib/use-melhor-post.ts";
import { useMelhorCarouselHashPath, useMelhorSlotFromImageKey } from "./lib/use-melhor-slide-files.ts";
import {
  isUseMelhorSkipNoop,
  listUseMelhorCarouselFiles,
  skipUseMelhorForensicDirName,
  skipUseMelhorNextSteps,
  type SkipUseMelhorSnapshot,
} from "./lib/skip-use-melhor-post.ts";
import { turnUseMelhorPostOff, type UseMelhorOffDeps, type UseMelhorOffResult } from "./refresh-use-melhor-post.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "skip-use-melhor-post.ts"); // #17821

const ROOT = resolve(import.meta.dirname, "..");
const PENDING_REL = "_internal/use-melhor-refresh-pending.json";
export const DEFAULT_SKIP_REASON = "editor pediu o social sem o Use Melhor nesta edição (skip-use-melhor-post.ts)";

export interface SkipUseMelhorResult {
  status: "skipped" | "noop";
  /** Pasta de backup (ausente no no-op). */
  forensic_dir?: string;
  off?: UseMelhorOffResult;
  /** Arquivos movidos para o backup (slides + carimbo), relativos à edição. */
  moved: string[];
  next_steps: string[];
}

function readText(p: string): string | null {
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

function countUmImageKeys(imagesText: string | null): number {
  if (imagesText === null) return 0;
  try {
    const images = (JSON.parse(imagesText) as { images?: Record<string, unknown> })?.images;
    return images && typeof images === "object" ? Object.keys(images).filter((k) => useMelhorSlotFromImageKey(k) !== null).length : 0;
  } catch {
    return 0; // ilegível: o `turnUseMelhorPostOff` acusa e recusa antes de escrever
  }
}

/** Lê do disco o retrato que decide o no-op. */
export function snapshotUseMelhorSkip(editionDir: string): SkipUseMelhorSnapshot {
  const social = readText(resolve(editionDir, "03-social.md"));
  return {
    editorOff: readUseMelhorPostState(editionDir)?.editor_off === true,
    umSections: social === null ? 0 : removeUseMelhorUmSections(social).removed,
    umImageKeys: countUmImageKeys(readText(resolve(editionDir, "06-public-images.json"))),
    carouselFiles: listUseMelhorCarouselFiles(readdirSync(editionDir)).length,
    hasStamp: existsSync(useMelhorCarouselHashPath(editionDir)),
    hasPending: existsSync(resolve(editionDir, PENDING_REL)),
  };
}

/**
 * #14956: omite o 4º post desta edição (ver docblock do arquivo). Lança em
 * falha do passo 2, com o lote dele revertido e a pasta de backup apagada.
 */
export function skipUseMelhorPost(
  editionDir: string,
  reason: string,
  config: Pick<UseMelhorPostConfigState, "enabled" | "time">,
  opts: { now?: Date; deps?: UseMelhorOffDeps } = {},
): SkipUseMelhorResult {
  const dir = resolve(editionDir);
  if (!existsSync(dir)) throw new Error(`edição não encontrada: ${dir}`);
  const next_steps = skipUseMelhorNextSteps(editionDir);
  if (isUseMelhorSkipNoop(snapshotUseMelhorSkip(dir))) return { status: "noop", moved: [], next_steps };

  const now = opts.now ?? new Date();
  const forensic = resolve(dir, "_internal", "_forensic", skipUseMelhorForensicDirName(now));
  mkdirSync(forensic, { recursive: true });
  const backups: Array<[string, string]> = [
    [resolve(dir, "03-social.md"), "03-social.md"],
    [resolve(dir, "06-public-images.json"), "06-public-images.json"],
    [useMelhorPostStatePath(dir), "use-melhor-post.json"],
    [resolve(dir, PENDING_REL), "use-melhor-refresh-pending.json"],
  ];
  for (const [src, name] of backups) if (existsSync(src)) copyFileSync(src, resolve(forensic, name));

  let off: UseMelhorOffResult;
  try {
    off = turnUseMelhorPostOff(dir, reason, config, { now, deps: opts.deps });
  } catch (e) {
    rmSync(forensic, { recursive: true, force: true });
    throw e;
  }

  const moved: string[] = [];
  for (const f of listUseMelhorCarouselFiles(readdirSync(dir))) {
    renameSync(resolve(dir, f), resolve(forensic, f));
    moved.push(f);
  }
  const stamp = useMelhorCarouselHashPath(dir);
  if (existsSync(stamp)) {
    renameSync(stamp, resolve(forensic, basename(stamp)));
    moved.push(`_internal/${basename(stamp)}`);
  }
  return { status: "skipped", forensic_dir: forensic, off, moved, next_steps };
}

function main(): number {
  const args = parseArgs(process.argv.slice(2));
  const editionDir = args.values["edition-dir"];
  if (!editionDir) {
    console.error('uso: skip-use-melhor-post.ts --edition-dir <dir> [--reason "<motivo>"]');
    return 2;
  }
  if (args.flags.has("reason") && !args.values["reason"]?.trim()) {
    console.error('skip-use-melhor-post: --reason exige o motivo ("--reason \\"<motivo>\\"")');
    return 2;
  }
  const reason = args.values["reason"]?.trim() || DEFAULT_SKIP_REASON;
  try {
    const config = loadUseMelhorPostConfigState(ROOT, basename(resolve(editionDir)));
    const r = skipUseMelhorPost(editionDir, reason, config);
    console.log(JSON.stringify(r, null, 2));
    if (r.status === "noop") console.error("skip-use-melhor-post: 4º post já omitido nesta edição — nada a fazer.");
    if (r.off?.seal === "skipped-stale-seal") {
      console.error("skip-use-melhor-post: selo do humanizador já estava defasado antes — mantido; re-humanizar o social como de costume.");
    }
    for (const s of r.next_steps) console.error(`próximo passo: ${s}`);
    return 0;
  } catch (e) {
    console.error(`skip-use-melhor-post: falhou — ${(e as Error).message}`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = main();
