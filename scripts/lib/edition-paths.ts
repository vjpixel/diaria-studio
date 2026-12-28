/**
 * edition-paths.ts (#158)
 *
 * Helper pra resolver paths de outputs JSON da pipeline. A convenção do
 * projeto é manter na raiz de `data/editions/{AAMMDD}/` apenas arquivos
 * gate-facing (revisados pelo editor) e mover internals pra `_internal/`.
 *
 * Outputs JSON (rastreabilidade, não revisados pelo editor) devem morar
 * em `_internal/`. Mas edições antigas (260418→260426) ainda têm na raiz.
 *
 * Esses helpers fazem read com dual-path (prefere `_internal/`, fallback
 * pra root) e write sempre em `_internal/`. Backward-compat sem migração.
 */

import { existsSync } from "node:fs";
import { basename, resolve, join } from "node:path";

/**
 * Filenames cobertos pelo move pra _internal/.
 * 01-eia-meta.json e 01-eia-sd-prompt.json já estão em _internal/ (não
 * mudaram convenção). Esses são os outros que precisaram migrar:
 */
export const INTERNAL_JSON_FILES = [
  "04-d1-sd-prompt.json",
  "04-d2-sd-prompt.json",
  "04-d3-sd-prompt.json",
  "05-published.json",
  "05-social-preview.json", // #1739: URL do social preview (persistida no Stage 4)
  "06-social-published.json",
] as const;

export type InternalJsonName = (typeof INTERNAL_JSON_FILES)[number];

/**
 * Resolve path pra LEITURA: prefere `_internal/{name}`, fallback pra
 * `{name}` na raiz. Use isso em todo script que lê esses JSONs.
 *
 * Retorna o path como string. NÃO valida existência — caller deve usar
 * `existsSync` se quer saber se o arquivo está lá.
 */
export function resolveReadPath(
  editionDir: string,
  name: InternalJsonName,
): string {
  const internalPath = resolve(editionDir, "_internal", name);
  if (existsSync(internalPath)) return internalPath;
  // Fallback: raiz (edições antigas)
  return resolve(editionDir, name);
}

/**
 * Resolve path pra ESCRITA: sempre `_internal/{name}`. Use isso em todo
 * script novo. Edições antigas continuam funcionando porque os reads têm
 * fallback.
 *
 * Note: caller é responsável por garantir que o diretório `_internal/`
 * existe antes do `writeFileSync` (mkdirSync com `recursive: true`).
 */
export function resolveWritePath(
  editionDir: string,
  name: InternalJsonName,
): string {
  return resolve(editionDir, "_internal", name);
}

/**
 * Verifica se um arquivo existe em qualquer um dos 2 paths possíveis.
 * Útil pra resume logic onde só importa a presença, não o local.
 */
export function existsInEditionDir(
  editionDir: string,
  name: InternalJsonName,
): boolean {
  return (
    existsSync(resolve(editionDir, "_internal", name)) ||
    existsSync(resolve(editionDir, name))
  );
}

// ─── Construção do path da edição (#2463) ─────────────────────────────────────
//
// Centralização do path `data/editions/{AAMMDD}/` num único ponto. Hoje o
// layout é FLAT; a futura reorg para `data/editions/{AAMM}/{AAMMDD}/` (#2463)
// muda SÓ aqui — os call-sites passam a chamar `editionDir(aammdd)` em vez de
// montar a string à mão. Este PR introduz o helper retornando o layout ATUAL
// (flat); a migração dos call-sites + a troca de layout vêm em PRs seguintes.

/**
 * Raiz das edições, path RELATIVO (`data/editions`). Ponto único pra futura
 * reorg #2463 (ex: `find-current-edition` varre a partir daqui).
 */
export function editionsRoot(): string {
  return join("data", "editions");
}

/**
 * Diretório de uma edição a partir do AAMMDD. Layout (#2463, a partir deste
 * PR) = NESTED por mês: `data/editions/{AAMM}/{AAMMDD}`. É o ÚNICO ponto de
 * construção desse path — a migração das pastas EXISTENTES no disco (flat →
 * nested) é feita separadamente por `scripts/migrate-edition-layout.ts`
 * (gated, Gate B com o editor); este helper já assume o layout novo.
 * Retorna path RELATIVO sem barra final. Valida o formato AAMMDD (exatamente
 * 6 dígitos) — lança erro claro em input malformado, já que é um path
 * builder crítico para correção (rodar Stage destrutivo na pasta errada).
 */
export function editionDir(aammdd: string): string {
  if (!/^\d{6}$/.test(aammdd)) {
    throw new Error(
      `editionDir: AAMMDD inválido: ${JSON.stringify(aammdd)} (esperado exatamente 6 dígitos)`,
    );
  }
  const aamm = aammdd.slice(0, 4);
  return join(editionsRoot(), aamm, aammdd);
}

/**
 * Extrai `AAMMDD` do basename de um `--edition-dir` (flat OU nested — o
 * diretório da edição em si sempre se chama `AAMMDD`, seja ele
 * `data/editions/{AAMMDD}/` ou `data/editions/{YYMM}/{AAMMDD}/`). `null` se
 * o basename não bater no padrão de 6 dígitos.
 */
export function editionAammddFromDir(editionDir: string): string | null {
  const base = basename(resolve(editionDir));
  return /^\d{6}$/.test(base) ? base : null;
}
