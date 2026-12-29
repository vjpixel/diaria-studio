/**
 * scripts/lib/single-writer-guard.ts (#7174, #17767)
 *
 * Escritor único de arquivo em `data/`: cópia de conflito de sync ao lado do
 * alvo indica que outra máquina gravou nele, e a escrita não pode seguir.
 */
import { readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { conflictChainOriginalName } from "./sync-conflict-copy.ts";

/**
 * Detecta cópias de conflito pro arquivo alvo: `.conflictN` do rclone bisync
 * (#17687) e o padrão do OneDrive,
 * medido em `data/run-log.jsonl` (23 cópias, anterior ao rename da máquina
 * #7682 — os arquivos reais levam o nome antigo: `run-log-Neo{,-2..-10}.jsonl`,
 * `run-log-Zenbook{,-2..-6}.jsonl`, `run-log-predator{,-safeBackup-*}.jsonl`).
 * Com um `.db` SQLite no meio, a bifurcação é pior que ruído — ver docstring
 * de `scripts/lib/kit-subscribers-ingest.ts::ingestKitRoster`. Retorna os
 * nomes de arquivo encontrados (vazio = nenhum conflito). @pure sobre a
 * lista de arquivos já lida (a leitura do diretório é do chamador). */
export function detectSiblingConflictFiles(filesInDir: readonly string[], expectedBasename: string): string[] {
  const dot = expectedBasename.lastIndexOf(".");
  const stem = dot === -1 ? expectedBasename : expectedBasename.slice(0, dot);
  const ext = dot === -1 ? "" : expectedBasename.slice(dot);
  // Casa "{stem}-QUALQUERCOISA{ext}" (ex: "diaria-subscribers-Neo.db",
  // "captura-log-safeBackup-0001.jsonl") mas nunca o arquivo esperado em si.
  const re = new RegExp(`^${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-.+${ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  return filesInDir.filter((f) => {
    const original = conflictChainOriginalName(f);
    if (original !== null) return original === expectedBasename || re.test(original);
    return f !== expectedBasename && re.test(f);
  });
}

/**
 * Mensagem de aborto para quem grava o banco de assinantes (roster, webhooks,
 * Brevo e Beehiiv escrevem no mesmo `.db`); `null` sem cópia de conflito dele.
 * A pasta do banco precisa existir.
 */
export function dbConflictAbortMessage(dbPath: string): string | null {
  const dbDir = dirname(dbPath);
  const conflicts = detectSiblingConflictFiles(readdirSync(dbDir), basename(dbPath));
  if (conflicts.length === 0) return null;
  return `❌ cópias de conflito de sync em ${dbDir}: ${conflicts.join(", ")} — abortando a escrita (escritor único). Conferir as cópias e mover para _conflitos-AAMMDD/.`;
}
