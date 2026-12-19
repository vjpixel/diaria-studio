/**
 * studio-pageviews.ts (#15967, fatia interna) — log append-only local de
 * visitas ao Studio: `data/studio-pageviews.jsonl`, uma linha JSON por
 * requisição de página ou de API (assets estáticos não entram).
 *
 * Vive em `scripts/lib/` (não em `scripts/studio-ui/`) porque o relatório
 * `scripts/page-usage-report.ts` também importa daqui, e a fronteira do
 * `test/lib-boundary.test.ts` (#5899, #14000) proíbe scripts fora de
 * studio-ui/ de importar studio-ui/**.
 *
 * Fail-soft: qualquer erro de escrita é engolido; registrar nunca derruba a
 * requisição. Sem serviço externo. A coleta nos Workers fica fora desta fatia.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getMachineId } from "./machine-id.ts";

export type PageviewKind = "page" | "api";

export interface PageviewRecord {
  ts: string;
  route: string;
  kind: PageviewKind;
  machine: string;
}

const ASSET_RE = /\.(css|js|mjs|map|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|txt)$/i;

export function pageviewsPath(rootDir: string): string {
  return resolve(rootDir, "data", "studio-pageviews.jsonl");
}

/** Normaliza a rota: sem query, sem barra final, ids numéricos/AAMMDD viram `:id`. */
export function normalizeRoute(urlPath: string): string {
  const base = (urlPath.split("?")[0] || "/").replace(/\/+$/, "") || "/";
  return base
    .split("/")
    .map((seg) => (/^\d{4,}$/.test(seg) ? ":id" : seg))
    .join("/");
}

/** Classifica a requisição; `null` = não registrar (asset estático). */
export function classifyRoute(urlPath: string): PageviewKind | null {
  const route = normalizeRoute(urlPath);
  if (route === "/api" || route.startsWith("/api/")) return "api";
  if (ASSET_RE.test(route)) return null;
  return "page";
}

/** Registra a visita. Nunca lança. Retorna true se gravou. */
export function recordPageview(
  rootDir: string,
  urlPath: string,
  now: Date = new Date(),
  machine: string = getMachineId(),
): boolean {
  try {
    const kind = classifyRoute(urlPath);
    if (!kind) return false;
    const rec: PageviewRecord = {
      ts: now.toISOString(),
      route: normalizeRoute(urlPath),
      kind,
      machine,
    };
    const file = pageviewsPath(rootDir);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(rec) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}
