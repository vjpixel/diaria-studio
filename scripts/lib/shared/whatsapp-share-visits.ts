/**
 * whatsapp-share-visits.ts (#16231) — contador de visitas à página da edição
 * que chegam pelo botão "Compartilhar no WhatsApp"
 * (`/p/{slug}?utm_source=whatsapp&utm_medium=share&utm_campaign={AAMMDD}`).
 * O Worker `site` grava; `scripts/whatsapp-share-report.ts` lê.
 *
 * Sem dado pessoal: a chave leva só classe, edição e dia BRT. O user agent é
 * classificado e descartado; IP, cookie e referer não entram.
 *
 * A mesma UTM está no botão da própria página `/p/`, então parte das visitas
 * pode vir de quem compartilhou pelo site, e não pelo e-mail.
 */
import { classifyVisitor } from "./page-usage.ts";
import { WHATSAPP_SHARE_UTM } from "./utm-registry.ts";

/**
 * `pessoa` = navegador; `previa` = o WhatsApp montando o card do link (indício
 * de mensagem montada, não de leitura); `outro` = o resto que não é bot.
 */
export const SHARE_VISIT_CLASSES = ["pessoa", "previa", "outro"] as const;
export type ShareVisitClass = (typeof SHARE_VISIT_CLASSES)[number];

export const SHARE_VISIT_KEY_PREFIX = "counter:wa-share:";

/** `null` = bot conhecido, não conta. */
export function classifyShareVisit(userAgent: string | null): ShareVisitClass | null {
  // Antes da classifyVisitor, que devolve "unknown" para este UA. Só o
  // prefixo: navegador que cite WhatsApp no meio do UA segue sendo pessoa.
  if (userAgent && /^WhatsApp\//i.test(userAgent)) return "previa";
  const visitor = classifyVisitor(userAgent);
  if (visitor === "bot") return null;
  return visitor === "human" ? "pessoa" : "outro";
}

export function shareVisitCounterKey(visitClass: ShareVisitClass, edition: string, day: string): string {
  return `${SHARE_VISIT_KEY_PREFIX}${visitClass}:${edition}:${day}`;
}

/** Chave a incrementar para esta requisição, ou `null` (nada é gravado). */
export function shareVisitKeyForRequest(url: URL, userAgent: string | null, day: string): string | null {
  if (url.searchParams.get("utm_source") !== WHATSAPP_SHARE_UTM.source) return null;
  if (url.searchParams.get("utm_medium") !== WHATSAPP_SHARE_UTM.medium) return null;
  const edition = url.searchParams.get("utm_campaign") ?? "";
  if (!/^\d{6}$/.test(edition)) return null;
  const visitClass = classifyShareVisit(userAgent);
  return visitClass ? shareVisitCounterKey(visitClass, edition, day) : null;
}

export function parseShareVisitKey(key: string): { visitClass: ShareVisitClass; edition: string; day: string } | null {
  const m = key.match(/^counter:wa-share:(pessoa|previa|outro):(\d{6}):(\d{4}-\d{2}-\d{2})$/);
  return m ? { visitClass: m[1] as ShareVisitClass, edition: m[2], day: m[3] } : null;
}
