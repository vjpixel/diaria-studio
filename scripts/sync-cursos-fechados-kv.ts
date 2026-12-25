/**
 * sync-cursos-fechados-kv.ts (#16884): grava no KV os cursos NOVOS fechados.
 *
 * A fonte é `data/cursos/cursos-fechados.json` (fora do git, porque o repo é
 * público; #16394), no formato do seed: `{ "courses": [ ... ] }`. O arquivo é a
 * lista inteira: cada gravação substitui o valor do KV, e lista vazia tira
 * todos. O Worker `cursos` lê a chave em runtime, sem deploy.
 *
 * Uso:
 *   npx tsx scripts/sync-cursos-fechados-kv.ts            # só valida
 *   npx tsx scripts/sync-cursos-fechados-kv.ts --push     # grava no KV
 *   ... --file caminho.json
 *
 * Env do --push: CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_WORKERS_TOKEN.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { loadCourses, validateCourses, type Course } from "./build-cursos-page.ts";
import { findUnknownFlags, getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { uploadTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { CURSOS_FECHADOS_KV_KEY, parseClosedCourses } from "./lib/shared/cursos-fechados.ts";

const ROOT = resolve(import.meta.dirname, "..");
export const DEFAULT_FECHADOS_PATH = resolve(ROOT, "data/cursos/cursos-fechados.json");
/** Binding `CURSOS_SUBSCRIBERS` de `workers/cursos/wrangler.toml`. */
export const CURSOS_KV_NAMESPACE_ID = "a3415c3bf4b840d6975dbac290b99153";

/** Problemas que impedem a gravação. Pure. */
export function checkClosedCourses(courses: Course[], seed: Course[]): string[] {
  const { errors, warnings } = validateCourses(courses);
  const problems = [...errors, ...warnings];
  const seedIds = new Set(seed.map((c) => c.id));
  const seedUrls = new Set(seed.map((c) => c.url));
  for (const c of courses) {
    if (seedIds.has(c.id) || seedUrls.has(c.url)) problems.push(`${c.id}: já está no seed público`);
    if (c.featured || c.teaser) problems.push(`${c.id}: featured/teaser é curso aberto, e aberto vai no seed`);
  }
  return problems;
}

export async function main(
  argv: string[] = process.argv.slice(2),
  upload: typeof uploadTextToWorkerKV = uploadTextToWorkerKV,
): Promise<number> {
  const unknown = findUnknownFlags(argv, ["push", "file"]);
  if (unknown.length > 0) {
    console.error(`flag desconhecida: ${unknown.join(", ")} (aceitas: --push, --file)`);
    return 2;
  }
  const file = getArg(argv, "file") || DEFAULT_FECHADOS_PATH;
  if (!existsSync(file)) {
    console.error(`arquivo não encontrado: ${file}`);
    return 1;
  }
  const raw = readFileSync(file, "utf8");
  const list = (JSON.parse(raw) as { courses?: unknown }).courses;
  if (!Array.isArray(list)) {
    console.error(`${file}: sem o array "courses"`);
    return 1;
  }
  const problems = checkClosedCourses(list as Course[], loadCourses());
  // O que o Worker descartaria não pode ser gravado.
  const { invalid } = parseClosedCourses(raw);
  if (invalid > 0) problems.push(`${invalid} curso(s) fora do formato que o Worker aceita`);
  if (problems.length > 0) {
    console.error(`nada foi gravado:\n  ${problems.join("\n  ")}`);
    return 1;
  }
  if (!hasFlag(argv, "push")) {
    console.log(`${list.length} curso(s) fechado(s) válidos. Nada foi gravado (use --push).`);
    return 0;
  }
  loadProjectEnv();
  await upload(JSON.stringify({ courses: list }), CURSOS_FECHADOS_KV_KEY, {
    kvNamespaceId: CURSOS_KV_NAMESPACE_ID,
    contentType: "application/json",
  });
  console.log(`${list.length} curso(s) fechado(s) gravados em ${CURSOS_FECHADOS_KV_KEY}.`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  void runCli(() => main());
}
