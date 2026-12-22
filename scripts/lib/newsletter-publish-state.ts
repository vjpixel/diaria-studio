/**
 * newsletter-publish-state.ts — leitura do estado de publicação da newsletter
 * diária (#16117, #16146).
 *
 * O envio é só Kit desde o #11225 e o Kit não escreve `05-published.json`.
 * O estado vive em `_internal/newsletter-kit-published.json` (status, assunto,
 * `scheduled_at`) e `_internal/05-review-kit.json` (resultado do review do
 * e-mail de teste). Este módulo é a fonte única dessa leitura para o relatório
 * da edição (`send-edition-report.ts`) e para o coletor de sinais do
 * auto-reporter (`collect-edition-signals.ts`).
 *
 * Arquivo do Kit que existe e não parseia nunca vira `null`/ausente: devolve
 * `KIT_STATE_UNREADABLE` e avisa por `warn`.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { resolveReadPath } from "./edition-paths.ts";

export interface PublishedNewsletter {
  draft_url?: string;
  status?: string;
  title?: string;
  review_status?: string;
  review_completed?: boolean;
  template_used?: string;
  /** #16117: horário do Schedule no Kit (`newsletter-kit-published.json`). */
  scheduled_at?: string;
  /** #16146: do `05-review-kit.json` (ou do `05-published.json` legado). */
  review_reason?: string;
  review_attempts?: number;
  review_final_issues?: string[];
  /** Só o `05-published.json` legado (Beehiiv) traz isto; o Kit não tem equivalente. */
  unfixed_issues?: Array<{ reason?: string; section?: string; details?: string }>;
}

/** Valor que o estado mostra quando o artefato do Kit existe mas não parseia (#16117). */
export const KIT_STATE_UNREADABLE = "unreadable";

export const KIT_PUBLISHED_FILE = "newsletter-kit-published.json";
export const KIT_REVIEW_FILE = "05-review-kit.json";

export interface LoadOptions {
  /** Prefixo do aviso (default: o nome deste módulo). */
  logTag?: string;
  warn?: (msg: string) => void;
}

function readJsonObject(path: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(readFileSync(path, "utf8"));
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
}

function warnUnreadable(path: string, opts: LoadOptions | undefined): void {
  const warn = opts?.warn ?? ((m: string) => console.warn(m));
  warn(`[${opts?.logTag ?? "newsletter-publish-state"}] ${path} existe mas não é JSON objeto legível (#16117)`);
}

export type KitReviewState =
  | { unreadable: true; path: string }
  | {
      unreadable?: false;
      review_status?: string;
      review_reason?: string;
      review_attempts?: number;
      review_final_issues?: string[];
    };

/**
 * `_internal/05-review-kit.json`: `null` quando o arquivo não existe;
 * `{ unreadable: true }` (com aviso) quando existe e não parseia.
 */
export function loadKitReview(editionDir: string, opts?: LoadOptions): KitReviewState | null {
  const reviewPath = resolve(editionDir, "_internal", KIT_REVIEW_FILE);
  if (!existsSync(reviewPath)) return null;
  const review = readJsonObject(reviewPath);
  if (!review) {
    warnUnreadable(reviewPath, opts);
    return { unreadable: true, path: reviewPath };
  }
  return {
    review_status: str(review.review_status),
    review_reason: str(review.review_reason),
    review_attempts: num(review.review_attempts),
    review_final_issues: strArray(review.review_final_issues),
  };
}

/**
 * `_internal/newsletter-kit-published.json` (status, assunto, `scheduled_at`,
 * link do teste). `null` quando não existe; `status: "unreadable"` (com aviso)
 * quando existe e não parseia.
 */
export function loadKitPublished(editionDir: string, opts?: LoadOptions): PublishedNewsletter | null {
  const kitPath = resolve(editionDir, "_internal", KIT_PUBLISHED_FILE);
  if (!existsSync(kitPath)) return null;
  const kit = readJsonObject(kitPath);
  if (!kit) {
    warnUnreadable(kitPath, opts);
    return { status: KIT_STATE_UNREADABLE };
  }
  return {
    status: str(kit.status) ?? "unknown",
    title: str(kit.subject),
    scheduled_at: str(kit.scheduled_at),
    draft_url: str(kit.ui_test_url),
  };
}

/**
 * Prefere `newsletter-kit-published.json` + `05-review-kit.json` e cai no
 * `05-published.json` legado (Beehiiv) só quando não há estado do Kit. Arquivo
 * do Kit que existe mas não parseia vira `status: "unreadable"` (com warning),
 * nunca `null`/"not_available". Com o `newsletter-kit-published.json`
 * ilegível o review não é lido (o relatório mostra só o status).
 */
export function loadPublished(editionDir: string, opts?: LoadOptions): PublishedNewsletter | null {
  const out = loadKitPublished(editionDir, opts);
  if (out) {
    if (out.status === KIT_STATE_UNREADABLE) return out;
    const review = loadKitReview(editionDir, opts);
    if (review) {
      if (review.unreadable) {
        out.review_status = KIT_STATE_UNREADABLE;
      } else {
        out.review_status = review.review_status;
        out.review_reason = review.review_reason;
        out.review_attempts = review.review_attempts;
        out.review_final_issues = review.review_final_issues;
      }
    }
    return out;
  }
  const path = resolveReadPath(editionDir, "05-published.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PublishedNewsletter;
  } catch {
    return null;
  }
}
