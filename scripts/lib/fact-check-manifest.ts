/**
 * `fact-check-sources/manifest.json`: formato e leitura. Escrito por
 * `prefetchHighlightSources` (`run-fact-checker.ts`); vive em lib para o replay
 * de eval também ler (#17360).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SourceCompleteness } from "./diaria/paywall-preview.ts";

export interface ManifestEntry {
  destaque: number;
  url: string;
  status: "ok" | "blocked" | "error";
  erro: string | null;
  bytes: number;
  fetched_at: string;
  /**
   * (#12537) Só em `status: "ok"`: `preview` = o texto baixado é a prévia que o
   * paywall serve, não o artigo inteiro (`lib/diaria/paywall-preview.ts`).
   * Ausente em manifest anterior ao #12537 (lido como desconhecido).
   */
  completeness?: SourceCompleteness;
  /** (#12537) Sinais de paywall achados na página (vazio = página aberta). */
  paywall_signals?: string[];
  /** (#12537) Palavras do texto extraído. */
  words?: number;
}

/**
 * (#8782) Lê `manifest.json` já existente em `{dir}`, se houver.
 * Retorna `null` se ausente ou ilegível (JSON malformado, shape inesperado) —
 * fail-soft: tratado como "sem cache" pelo caller, nunca lança.
 */
export function readExistingManifest(dir: string): ManifestEntry[] | null {
  const p = join(dir, "manifest.json");
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!Array.isArray(raw)) return null;
    return raw as ManifestEntry[];
  } catch {
    return null;
  }
}
