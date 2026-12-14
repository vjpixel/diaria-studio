/**
 * linkedin-post-replacement.ts (#15610)
 *
 * Núcleo transacional da substituição de um post do LinkedIn que já saiu.
 * Sem I/O próprio: o chamador injeta publicar/verificar/apagar/registrar, o
 * que deixa a ordem (e o que NUNCA acontece) testável sem rede.
 *
 * Ordem fixa, cada passo só roda se o anterior confirmou:
 *   1. publicar o substituto (chave idempotente PRÓPRIA da substituição);
 *   2. obter o URN do substituto (só existe depois que o post dispara);
 *   3. conferir o substituto pela API (PUBLISHED);
 *   4. SÓ ENTÃO apagar o antigo;
 *   5. registrar os dois URNs.
 * Falhou o 1, 2 ou 3: o antigo fica intacto.
 */

export const REPLACEMENT_NAMESPACE = "linkedin-daily-replace";

/** Chave idempotente da substituição. `n` separa substituições sucessivas do mesmo post. */
export function replacementIdempotencyKey(edition: string, destaque: string, n = 1): string {
  const key = `${REPLACEMENT_NAMESPACE}${n > 1 ? `-${n}` : ""}:${edition}:${destaque}:main`;
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) throw new Error(`idempotency_key inválida: ${JSON.stringify(key)}`);
  return key;
}

const URN_RE = /^urn:li:(share|ugcPost):\d+$/;
export function isPostUrn(s: unknown): s is string {
  return typeof s === "string" && URN_RE.test(s);
}

export type VerifyOutcome = { ok: true } | { ok: false; reason: string };
export type DeleteOutcome = { outcome: "deleted" } | { outcome: "not_found" } | { outcome: "error"; error: string };

export interface ReplacementDeps {
  /** Enfileira/publica o substituto; devolve a chave usada. Nunca roda em dry-run. */
  publishReplacement: () => Promise<{ ok: true; detail?: string } | { ok: false; reason: string }>;
  /** URN do substituto já publicado, ou null se ainda não disparou/ não informado. */
  resolveNewUrn: () => Promise<string | null>;
  verifyNew: (urn: string) => Promise<VerifyOutcome>;
  deleteOld: (urn: string) => Promise<DeleteOutcome>;
  record: (info: { oldUrn: string; newUrn: string; deleteOutcome: "deleted" | "not_found" }) => void;
  /** Substituto já enfileirado numa rodada anterior (retomada). */
  alreadyPublished: boolean;
}

export type ReplacementStatus =
  | "dry_run"
  | "publish_failed"
  | "awaiting_new_urn"
  | "verify_failed"
  | "delete_failed"
  | "replaced";

export interface ReplacementResult {
  status: ReplacementStatus;
  steps: string[];
  detail?: string;
  oldUrn: string;
  newUrn?: string;
}

export async function runReplacement(oldUrn: string, confirm: boolean, deps: ReplacementDeps): Promise<ReplacementResult> {
  const steps: string[] = [];
  if (!isPostUrn(oldUrn)) throw new Error(`URN antigo inválido: ${JSON.stringify(oldUrn)}`);
  if (!confirm) {
    return {
      status: "dry_run",
      oldUrn,
      steps: [
        deps.alreadyPublished ? "substituto já enfileirado (retomada)" : "publicar substituto (chave própria)",
        "obter URN do substituto",
        "conferir substituto pela API",
        `apagar antigo ${oldUrn}`,
        "registrar os dois URNs",
      ],
    };
  }
  if (!deps.alreadyPublished) {
    const p = await deps.publishReplacement();
    if (!p.ok) return { status: "publish_failed", oldUrn, steps, detail: p.reason };
    steps.push("substituto publicado");
  } else {
    steps.push("substituto já enfileirado (retomada)");
  }
  const newUrn = await deps.resolveNewUrn();
  if (!newUrn) return { status: "awaiting_new_urn", oldUrn, steps, detail: "URN do substituto ainda não informado — o antigo NÃO foi apagado" };
  if (!isPostUrn(newUrn)) return { status: "verify_failed", oldUrn, newUrn, steps, detail: `URN novo inválido: ${JSON.stringify(newUrn)}` };
  if (newUrn === oldUrn) return { status: "verify_failed", oldUrn, newUrn, steps, detail: "URN novo igual ao antigo — nada a substituir" };
  const v = await deps.verifyNew(newUrn);
  if (!v.ok) return { status: "verify_failed", oldUrn, newUrn, steps, detail: `${v.reason} — o antigo NÃO foi apagado` };
  steps.push("substituto verificado");
  const d = await deps.deleteOld(oldUrn);
  if (d.outcome === "error") return { status: "delete_failed", oldUrn, newUrn, steps, detail: d.error };
  steps.push(d.outcome === "deleted" ? "antigo apagado" : "antigo já não existia (404)");
  deps.record({ oldUrn, newUrn, deleteOutcome: d.outcome });
  steps.push("URNs registrados");
  return { status: "replaced", oldUrn, newUrn, steps };
}

const API = "https://api.linkedin.com/rest/posts";
type FetchFn = typeof fetch;

function headers(token: string, version: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "LinkedIn-Version": version, "X-Restli-Protocol-Version": "2.0.0" };
}

/** GET do post: só `lifecycleState: PUBLISHED` conta. Nunca lança. */
export async function verifyLinkedInPost(urn: string, token: string, version: string, fetchImpl: FetchFn = fetch): Promise<VerifyOutcome> {
  try {
    const res = await fetchImpl(`${API}/${encodeURIComponent(urn)}`, { headers: headers(token, version) });
    const body = await res.text();
    if (!res.ok) return { ok: false, reason: `GET HTTP ${res.status}: ${body.slice(0, 200)}` };
    const state = (JSON.parse(body) as { lifecycleState?: unknown }).lifecycleState;
    return state === "PUBLISHED" ? { ok: true } : { ok: false, reason: `lifecycleState=${String(state)}` };
  } catch (e) {
    return { ok: false, reason: (e as Error).message ?? String(e) };
  }
}

/** DELETE do post. 404 = já não existe. Nunca lança. */
export async function deleteLinkedInPost(urn: string, token: string, version: string, fetchImpl: FetchFn = fetch): Promise<DeleteOutcome> {
  try {
    const res = await fetchImpl(`${API}/${encodeURIComponent(urn)}`, { method: "DELETE", headers: headers(token, version) });
    if (res.status === 404) return { outcome: "not_found" };
    if (res.ok) return { outcome: "deleted" };
    return { outcome: "error", error: `DELETE HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` };
  } catch (e) {
    return { outcome: "error", error: (e as Error).message ?? String(e) };
  }
}
