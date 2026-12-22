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
import { appendFile, mkdir } from "node:fs/promises";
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

/** Janela de dedup das chamadas de API por rota (polling dos painéis). */
export const API_THROTTLE_MS = 5 * 60_000;
const lastApiWrite = new Map<string, number>();
/** Só para testes. */
export function resetApiThrottle(): void {
  lastApiWrite.clear();
}

/** E/S injetável (testes simulam disco lento ou com falha). */
export interface PageviewIo {
  mkdir: (dir: string) => Promise<unknown>;
  append: (file: string, data: string) => Promise<void>;
}

const defaultIo: PageviewIo = {
  mkdir: (dir) => mkdir(dir, { recursive: true }),
  append: (file, data) => appendFile(file, data, "utf8"),
};

/**
 * Registra a visita de forma ASSÍNCRONA (#15998): `data/` pode ser mount do
 * Drive e escrita síncrona que trava pararia o Studio inteiro. O chamador NÃO
 * deve dar await; a promessa nunca rejeita (resolve true se gravou).
 */
export function recordPageview(
  rootDir: string,
  urlPath: string,
  now: Date = new Date(),
  machine: string = getMachineId(),
  io: PageviewIo = defaultIo,
): Promise<boolean> {
  try {
    const kind = classifyRoute(urlPath);
    if (!kind) return Promise.resolve(false);
    const rec: PageviewRecord = {
      ts: now.toISOString(),
      route: normalizeRoute(urlPath),
      kind,
      machine,
    };
    const file = pageviewsPath(rootDir);
    // Polling de painel não pode inflar o JSONL sem limite (achado da PR #15970):
    // API repetida na mesma rota dentro da janela conta uma vez só.
    if (kind === "api") {
      const key = `${file}\t${rec.route}`;
      const prev = lastApiWrite.get(key);
      if (prev !== undefined && now.getTime() - prev < API_THROTTLE_MS && now.getTime() >= prev) {
        return Promise.resolve(false);
      }
      lastApiWrite.set(key, now.getTime());
    }
    const line = JSON.stringify(rec) + "\n";
    return Promise.resolve()
      .then(() => io.mkdir(dirname(file)))
      .then(() => io.append(file, line))
      .then(
        () => true,
        () => false,
      );
  } catch {
    return Promise.resolve(false);
  }
}
