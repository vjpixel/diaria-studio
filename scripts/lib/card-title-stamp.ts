/**
 * Carimbo de "com QUAL título o card 4:5 foi gerado" (#15705).
 *
 * O título do destaque vira pixel no card 4:5 e na capa do carrossel
 * (`04-dN-4x5.jpg`, `04-dN-carousel-cover-4x5.jpg`). Editar o título em
 * `02-reviewed.md` no gate da Etapa 4 não toca essas imagens, e nenhum
 * invariante comparava o título gravado com o atual (261216: o editor viu o
 * título antigo no preview social, 3 vezes no mesmo gate).
 *
 * `generateCard` grava o hash do título aqui a cada card diário gerado;
 * o invariante `card-title-stale` compara com o título atual. Módulo folha
 * (só node:fs/path/crypto) para ser importado pelo gerador e pelo invariante
 * sem ciclo.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type CardTitleHashes = Record<string, string>;

export function cardTitleStampPath(editionDir: string): string {
  return resolve(editionDir, "_internal", ".card-title-hash.json");
}

/** Hash curto do título normalizado (espaços colapsados), estável entre máquinas. */
export function hashCardTitle(title: string): string {
  const norm = title.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(norm).digest("hex").slice(0, 16);
}

/** Ausente/ilegível → `{}` (sem entrada = não dá pra verificar; nunca lança). */
export function readCardTitleHashes(editionDir: string): CardTitleHashes {
  const path = cardTitleStampPath(editionDir);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { hashes?: CardTitleHashes };
    return data.hashes && typeof data.hashes === "object" ? data.hashes : {};
  } catch {
    return {};
  }
}

/** Mescla a entrada de `destaque` no carimbo (tmp + rename). */
export function writeCardTitleHash(editionDir: string, destaque: string, title: string): void {
  const path = cardTitleStampPath(editionDir);
  mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
  const merged = { ...readCardTitleHashes(editionDir), [destaque]: hashCardTitle(title) };
  const tmp = path + ".tmp";
  writeFileSync(tmp, JSON.stringify({ hashes: merged, generated_at: new Date().toISOString() }, null, 2) + "\n", "utf8");
  renameSync(tmp, path);
}
