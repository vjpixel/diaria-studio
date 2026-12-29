/**
 * verify-stage-4-dispatch.ts (#917)
 *
 * Agente revisor pos-publicacao. Roda APOS publish-facebook.ts +
 * publish-linkedin.ts retornarem e ANTES do gate humano de Etapa 4.
 *
 * Valida que cada entry em 06-social-published.json tem reflexo real no
 * destino:
 *   - Facebook: GET Graph API -> confirma post existe + scheduled_publish_time
 *     futuro (ou ja published).
 *   - LinkedIn: GET Cloudflare Worker /list -> confirma entry no KV
 *     (matching por destaque ou worker_queue_key).
 *
 * Output: relatorio JSON pra orchestrator + report human-readable em stderr.
 * Exit codes:
 *   0 = todos os posts confirmados (count auto-derivado de fbEntries + liEntries;
 *       edição normal pós-#3627: 6 = 3 FB + 3 LI [main only — comment_diaria/
 *       comment_pixel aposentados, decisão do editor 260716]. Edições legadas
 *       ainda podem ter até 9 entries LinkedIn (3 main + 3 comment_diaria +
 *       3 comment_pixel) — a lógica é dinâmica, conta o que existir de fato.)
 *   1 = >=1 post nao passou na verificacao (gate humano ve o problema)
 *   2 = erro de input (arquivo missing, env missing, etc.)
 *
 * Uso:
 *   npx tsx scripts/verify-stage-4-dispatch.ts \
 *     --edition-dir data/editions/260507/ \
 *     [--strict]   # se exit 1 quando count != 6 (default warn)
 *
 * Pre-requisitos:
 *   - data/editions/{ed}/_internal/06-social-published.json (output de Etapa 4a)
 *   - credencial de cada página Facebook que aparece nas entries (#10458):
 *     a `diaria` usa FACEBOOK_PAGE_ID/FACEBOOK_PAGE_ACCESS_TOKEN (fallback
 *     ~/.config/diaria/.fb-credentials.json); as outras, as env vars declaradas em
 *     publishing.social.facebook.pages. /scheduled_posts é consultado POR
 *     página, com o token dela.
 *   - DIARIA_LINKEDIN_CRON_URL + DIARIA_LINKEDIN_CRON_TOKEN no env (Worker /list)
 */

import { loadProjectEnv } from "./lib/env-loader.ts";
loadProjectEnv();

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { readSocialPublished, type PostEntry } from "./lib/social-published-store.ts";
import {
  DEFAULT_FACEBOOK_PAGE_SLUG,
  loadResolvedFacebookPages,
  resolveFacebookPageForEntry,
  type ResolvedFacebookPage,
} from "./lib/facebook-pages.ts"; // #10458
import { LINKEDIN_GUIDED_ROUTE } from "./linkedin-video-guiado.ts";
import { fetchVideoState, type GraphPostResponse } from "./verify-facebook-posts.ts"; // #17093
import { META_GRAPH_VERSION } from "./lib/shared/meta-graph.ts"; // #14124
import { parseArgs as parseArgsLib, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { resolveSocialWorkerToken, resolveSocialWorkerUrlFromRoot } from "./lib/worker-queue-client.ts"; // #14062
refuseDryRunEntrypoint(import.meta.url, "verify-stage-4-dispatch.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Resolve URL do Worker LinkedIn com mesma precedência de publish-linkedin.ts:
 * env DIARIA_LINKEDIN_CRON_URL > platform.config.json.
 * Sem essa fallback, o verifier falhava quando o URL era só do config (#975).
 */
function resolveLinkedinWorkerUrl(): string {
  // #14062: env vazia cai pro config (forma `if (fromEnv)` de sempre).
  return resolveSocialWorkerUrlFromRoot(ROOT, { emptyEnvFallsThrough: true });
}

// ---- Tipos ----

export interface VerifyResult {
  destaque: string;
  platform: string;
  expected_status: string;
  verified: boolean;
  /** #17093: a Graph não informou o bastante para afirmar estado. Não é verificado nem falha. */
  unverifiable?: boolean;
  reason?: string;
  external_state?: unknown;
  /** #595 — subtype do entry (main / comment_diaria / comment_pixel). */
  subtype?: string;
  /** #10458 — página do Facebook da entry (só `platform: "facebook"`; sem `page` na entry = `diaria`). */
  page?: string;
}

export interface VerifyReport {
  ok: boolean;
  expected_count: number;
  actual_count: number;
  results: VerifyResult[];
  warnings: string[];
}

interface FbGraphResponse {
  id?: string;
  scheduled_publish_time?: number;
  created_time?: string;
  permalink_url?: string;
  error?: { message: string; code?: number };
}

interface FbScheduledPost {
  id: string;
  scheduled_publish_time?: number;
  message?: string;
}

interface FbScheduledPostsResponse {
  data?: FbScheduledPost[];
  error?: { message: string; code?: number };
}

interface WorkerListResponse {
  count: number;
  items: Array<{
    key: string;
    channel?: string;
    text: string;
    image_url: string | null;
    scheduled_at: string;
    destaque: string;
    created_at: string;
    // #595 — opcionais; presentes pra entries enfileiradas após o rollout.
    webhook_target?: "diaria" | "pixel";
    action?: "post" | "comment";
    parent_destaque?: string;
  }>;
}

const PLATFORM_LABELS: Record<string, string> = {
  facebook: "FB",
  linkedin: "LinkedIn",
  instagram: "Instagram",
  threads: "Threads",
};

/**
 * #15137 — rótulo do `Expected: N (...)` derivado das entries reais, um termo
 * por plataforma na ordem em que aparecem. Antes era o literal "3 FB + 3
 * LinkedIn", que ficava errado com Instagram/Threads (12 entries) ou com edição
 * parcial. Lista vazia vira "nenhuma entry".
 */
export function formatExpectedBreakdown(entries: Array<Pick<PostEntry, "platform">>): string {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.platform, (counts.get(e.platform) ?? 0) + 1);
  if (counts.size === 0) return "nenhuma entry";
  return [...counts]
    .map(([platform, n]) => `${n} ${PLATFORM_LABELS[platform] ?? platform}`)
    .join(" + ");
}

// ---- Facebook verifier ----

/**
 * Lista posts agendados pra Page (`/{page_id}/scheduled_posts`). Endpoint correto
 * pra verificar agendamentos em Graph API v25.0+ (#974). O endpoint legacy
 * `/{post_id}?fields=is_published,scheduled_publish_time` não existe mais — Graph
 * retorna `(#100) Tried accessing nonexisting field`.
 */
export async function fetchFbScheduledPosts(
  pageId: string,
  pageToken: string,
  apiVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FbScheduledPostsResponse> {
  const fields = "id,scheduled_publish_time,message";
  const url = `https://graph.facebook.com/${apiVersion}/${pageId}/scheduled_posts?fields=${fields}&limit=100`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `OAuth ${pageToken}` },
  });
  return (await res.json()) as FbScheduledPostsResponse;
}

/**
 * Confirma que um post existe (publicado ou ainda válido) via GET simples por id.
 * Usado como fallback quando o post não está em `/scheduled_posts` (já publicado
 * ou janela de agendamento passou). Pede só `id` + `permalink_url` pra evitar
 * o erro `(#100) Tried accessing nonexisting field`.
 */
export async function fetchFbPostState(
  postId: string,
  pageToken: string,
  apiVersion: string,
  fetchImpl: typeof fetch = fetch,
): Promise<FbGraphResponse> {
  const fields = "id,permalink_url,created_time";
  const url = `https://graph.facebook.com/${apiVersion}/${postId}?fields=${fields}`;
  const res = await fetchImpl(url, {
    headers: { Authorization: `OAuth ${pageToken}` },
  });
  return (await res.json()) as FbGraphResponse;
}

/**
 * Faz match de PostEntry com a lista `/scheduled_posts` da Page (#974).
 * Graph API retorna IDs no formato `{page_id}_{post_id}`; o fb_post_id que
 * gravamos pode ser só o sufixo. Match por sufixo (endsWith) cobre os dois.
 */
export function findScheduledMatch(
  fbPostId: string,
  scheduled: FbScheduledPost[],
): FbScheduledPost | undefined {
  return scheduled.find(
    (sp) => sp.id === fbPostId || sp.id.endsWith(`_${fbPostId}`) || fbPostId.endsWith(`_${sp.id}`),
  );
}

/**
 * Reconcilia FB entry contra (1) lista `/scheduled_posts` (preferred), com
 * fallback (2) GET simples por post_id pra confirmar que existe (caso já
 * tenha sido publicado/expirado e saido da queue). Pure -- testavel sem network.
 *
 * `directGraph` é opcional — só consultado quando `scheduledPosts` não tem match.
 */
export function reconcileFb(
  entry: PostEntry,
  scheduledPosts: FbScheduledPost[],
  directGraph?: FbGraphResponse,
  now: Date = new Date(),
): VerifyResult {
  const base: VerifyResult = {
    destaque: entry.destaque,
    platform: "facebook",
    expected_status: entry.status,
    verified: false,
  };

  const fbPostId = (entry.fb_post_id as string | undefined) ?? "";
  if (!fbPostId) return { ...base, reason: "no_fb_post_id" };

  const match = findScheduledMatch(fbPostId, scheduledPosts);
  if (match) {
    // #1180: detect "scheduled_at in past" — post ainda está em /scheduled_posts
    // mas a hora já passou. Próximo tick do Brevo/FB publica imediato (= sai
    // antes do horário planejado da wave). Falha grave.
    const scheduledMs =
      typeof match.scheduled_publish_time === "number"
        ? match.scheduled_publish_time * 1000
        : null;

    // #1183: fallback pra entry.scheduled_at quando o Graph API omite o campo
    // scheduled_publish_time (mudança de schema, post em estado transitório,
    // bug de paginação). Sem isso, o silent-fail mesma classe que #1180 queria
    // fechar volta. Defesa em profundidade per invariante #573.
    let effectiveMs = scheduledMs;
    let viaEntry = false;
    if (effectiveMs === null && typeof entry.scheduled_at === "string") {
      const localMs = Date.parse(entry.scheduled_at);
      if (Number.isFinite(localMs)) {
        effectiveMs = localMs;
        viaEntry = true;
      }
    }

    if (effectiveMs !== null && effectiveMs < now.getTime()) {
      const source = viaEntry
        ? "via entry.scheduled_at (FB omitiu scheduled_publish_time)"
        : "scheduled_publish_time";
      return {
        ...base,
        reason: `scheduled_at_in_past: ${source} ${new Date(effectiveMs).toISOString()} ja passou de ${now.toISOString()} — post vai publicar imediato no proximo tick`,
        external_state: {
          scheduled_publish_time: match.scheduled_publish_time,
          scheduled_iso: new Date(effectiveMs).toISOString(),
          matched_id: match.id,
          ...(viaEntry ? { fallback_source: "entry.scheduled_at" } : {}),
        },
      };
    }
    return {
      ...base,
      verified: true,
      external_state: {
        scheduled_publish_time: match.scheduled_publish_time,
        scheduled_iso:
          effectiveMs !== null ? new Date(effectiveMs).toISOString() : null,
        matched_id: match.id,
        ...(viaEntry ? { fallback_source: "entry.scheduled_at" } : {}),
      },
    };
  }

  // Fallback: post não está em /scheduled_posts. Pode ser:
  //   (a) já publicado (passou o scheduled_publish_time)
  //   (b) deletado/expirado
  // GET por id confirma existência sem campos quebrados.
  if (directGraph) {
    if (directGraph.error) {
      return {
        ...base,
        reason: `graph_api_error: ${directGraph.error.message}`,
        external_state: directGraph.error,
      };
    }
    if (directGraph.id) {
      return {
        ...base,
        verified: true,
        external_state: {
          post_exists: true,
          permalink_url: directGraph.permalink_url,
          created_time: directGraph.created_time,
          note: "not in /scheduled_posts — provavelmente já publicado",
        },
      };
    }
    return { ...base, reason: "graph_returned_no_id", external_state: directGraph };
  }

  return {
    ...base,
    reason: "post_missing: nao esta em /scheduled_posts e fallback GET nao foi feito",
  };
}

/**
 * #17093: reconcilia uma entry de vídeo (`media_format: "video"`). O
 * `fb_post_id` dela é o nó `video`, que não aparece em `/scheduled_posts` e
 * existe mesmo sem estar no ar: passa publicado, ou não publicado com horário
 * futuro igual ao do registro. `graph` vem de `fetchVideoState` (horário em
 * segundos unix). Pure.
 *
 * A referência do nó Video
 * (https://developers.facebook.com/docs/graph-api/reference/video/) não lista
 * `published` nem `scheduled_publish_time`: a falta de um deles (ou o #100 de
 * campo inexistente) sai como `unverifiable`, nunca como falha.
 */
export function reconcileFbVideo(
  entry: PostEntry,
  graph: GraphPostResponse,
  now: Date = new Date(),
): VerifyResult {
  const base: VerifyResult = {
    destaque: entry.destaque,
    platform: "facebook",
    expected_status: entry.status,
    verified: false,
  };
  const unverifiable = (why: string): VerifyResult => ({
    ...base,
    unverifiable: true,
    reason: `não verificável: ${why}`,
    external_state: graph.error ?? graph,
  });
  if (graph.error) {
    if (graph.error.code === 100 && /nonexisting field/i.test(graph.error.message)) {
      return unverifiable(`a Graph recusou o campo (${graph.error.message})`);
    }
    return { ...base, reason: `graph_api_error: ${graph.error.message}`, external_state: graph.error };
  }
  // #17165: falha informada pela API reprova, nunca é `unverifiable`.
  if (graph.publish_error !== undefined) {
    return {
      ...base,
      reason: `facebook_publish_error: ${graph.publish_error}`,
      external_state: { publish_status: "error", error: graph.publish_error },
    };
  }
  if (graph.is_published === true) {
    return {
      ...base,
      verified: true,
      external_state: {
        published: true,
        permalink_url: graph.permalink_url,
        created_time: graph.created_time,
        note: "vídeo publicado",
      },
    };
  }
  const graphSec = graph.scheduled_publish_time;
  const recordMs = typeof entry.scheduled_at === "string" ? Date.parse(entry.scheduled_at) : NaN;
  const differsFromRecord = graphSec !== undefined && Number.isFinite(recordMs) && Math.floor(recordMs / 1000) !== graphSec;
  if (graph.is_published !== false) {
    // Horário futuro diferente do registro é fato observado, mesmo sem `published`.
    if (!(differsFromRecord && graphSec * 1000 >= now.getTime())) {
      return unverifiable("a Graph não informou `published`");
    }
  }
  const external_state = {
    published: graph.is_published ?? null,
    scheduled_iso: graphSec === undefined ? null : new Date(graphSec * 1000).toISOString(),
  };
  if (graphSec === undefined) {
    if (entry.status === "draft" && !entry.scheduled_at) {
      return { ...base, verified: true, external_state: { ...external_state, note: "rascunho sem horário" } };
    }
    return unverifiable("vídeo não publicado e a Graph não informou `scheduled_publish_time`");
  }
  if (graphSec * 1000 < now.getTime()) {
    return {
      ...base,
      reason: `scheduled_at_in_past: vídeo não publicado com horário ${external_state.scheduled_iso} anterior a ${now.toISOString()}`,
      external_state,
    };
  }
  if (differsFromRecord) {
    return {
      ...base,
      reason: `scheduled_at_mismatch: página agendada para ${external_state.scheduled_iso}, registro diz ${entry.scheduled_at}`,
      external_state,
    };
  }
  return { ...base, verified: true, external_state };
}

// ---- LinkedIn verifier ----

export async function fetchLinkedinQueue(
  workerUrl: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<WorkerListResponse> {
  const url = workerUrl.replace(/\/+$/, "") + "/list";
  const res = await fetchImpl(url, {
    headers: { "X-Diaria-Token": token },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Worker /list HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as WorkerListResponse;
}

/**
 * Reconcilia LinkedIn entry com queue do Worker. Pure -- testavel sem network.
 *
 * #595: edição agora tem 9 LinkedIn entries (3 main + 3 comment_diaria + 3
 * comment_pixel). Match por `worker_queue_key` (UUID único) é o caminho
 * primário; fallback por (destaque, subtype/action) é necessário porque
 * destaque sozinho retorna múltiplos itens.
 */
export function reconcileLinkedin(
  entry: PostEntry,
  queueItems: WorkerListResponse["items"],
  now: Date = new Date(),
): VerifyResult {
  const subtype = (entry.subtype as string | undefined) ?? "main";
  const base: VerifyResult = {
    destaque: entry.destaque,
    platform: "linkedin",
    expected_status: entry.status,
    verified: false,
    subtype, // #595 — sempre exposto pra desambiguar 9 entries por edição
  };

  // #1690: post_pixel é post MANUAL no feed pessoal (Claude in Chrome), NUNCA
  // enfileirado no Worker. Reconciliar contra a queue daria FAIL espúrio (não
  // existe item) — tratar como verificado-manual (status vem do próprio entry).
  if (subtype === "post_pixel") {
    return {
      ...base,
      verified: true,
      reason: "post_pixel: publicação manual no feed pessoal (Chrome), fora do Worker queue (#1690)",
    };
  }

  // #16582: vídeo agendado no compositor da página; o carrossel já saiu da fila.
  // Sem este desvio, a busca por destaque daria falha falsa ou casaria com outro item.
  if (entry.route === LINKEDIN_GUIDED_ROUTE) {
    return {
      ...base,
      unverifiable: true,
      reason: "vídeo agendado à mão na página do LinkedIn: conferir em Posts agendados",
    };
  }

  /** #1180/#1183: detect past-schedule. Worker cron dispara no próximo tick
   * (~1min) → publica imediato. Se queue item omitir scheduled_at (#1183 —
   * silent-fail observado em FB equivalente), cai pra entry.scheduled_at como
   * fallback determinístico em vez de retornar false (= não-past) silente.
   * Retorna { past: boolean; viaEntry: boolean; effective: string|null }. */
  const evaluateSchedule = (
    queueScheduledAt: string | undefined,
  ): { past: boolean; viaEntry: boolean; effective: string | null } => {
    const tryParse = (s: string | undefined): number | null => {
      if (typeof s !== "string" || s.length === 0) return null;
      const ms = Date.parse(s);
      return Number.isFinite(ms) ? ms : null;
    };
    let ms = tryParse(queueScheduledAt);
    let viaEntry = false;
    if (ms === null) {
      const entryMs = tryParse(entry.scheduled_at as string | undefined);
      if (entryMs !== null) {
        ms = entryMs;
        viaEntry = true;
      }
    }
    if (ms === null) return { past: false, viaEntry: false, effective: null };
    return {
      past: ms < now.getTime(),
      viaEntry,
      effective: new Date(ms).toISOString(),
    };
  };

  // #1180: fallback_used significa que Worker falhou e Make foi acionado
  // diretamente — Make IGNORA scheduled_at e publica IMEDIATO. Pra wave que
  // deveria ser agendada pro futuro, isso é FALHA grave (post sai antes do
  // horário planejado). Antes (#917) marcava verified=true porque "não
  // enfileiravel" — mas isso esconde o bug do editor. Agora marca falha.
  if (entry.fallback_used) {
    return {
      ...base,
      verified: false,
      reason: `fallback_used_immediate_publish: Worker falhou, Make fire-now (post foi/sera publicado IMEDIATO, ignorando scheduled_at=${entry.scheduled_at ?? "?"}). Acao sugerida: post ja saiu — pra desfazer, deletar do LinkedIn manualmente e republicar com novo agendamento`,
      external_state: { fallback_used: true, subtype },
    };
  }

  // Match por worker_queue_key (mais preciso) — UUID único, sempre 1:1.
  const expectedKey = entry.worker_queue_key as string | undefined;
  const matchByKey = expectedKey
    ? queueItems.find((it) => it.key === expectedKey)
    : null;

  if (matchByKey) {
    // #1180/#1183: item está na queue MAS scheduled_at já passou → vai disparar
    // no próximo tick do cron worker (~1min), publicação imediata. Inclui
    // fallback pra entry.scheduled_at quando Worker omite o campo (#1183).
    const sched = evaluateSchedule(matchByKey.scheduled_at);
    if (sched.past) {
      const source = sched.viaEntry
        ? "via entry.scheduled_at (Worker omitiu scheduled_at)"
        : "queue item";
      return {
        ...base,
        reason: `scheduled_at_in_past: ${source} ${sched.effective} ja passou de ${now.toISOString()} — worker vai disparar imediato no proximo tick`,
        external_state: {
          key: matchByKey.key,
          scheduled_at: matchByKey.scheduled_at,
          subtype,
          webhook_target: matchByKey.webhook_target,
          action: matchByKey.action,
          ...(sched.viaEntry ? { fallback_source: "entry.scheduled_at" } : {}),
        },
      };
    }
    return {
      ...base,
      verified: true,
      external_state: {
        key: matchByKey.key,
        scheduled_at: matchByKey.scheduled_at,
        subtype,
        webhook_target: matchByKey.webhook_target,
        action: matchByKey.action,
      },
    };
  }

  // #595 — Fallback por (destaque, action, webhook_target). Sem isso, 3 entries
  // por destaque colapsariam num só match destaque-based.
  const expectedAction = subtype === "main" ? "post" : "comment";
  const expectedTarget = subtype === "comment_pixel" ? "pixel" : "diaria";
  const matchesNarrow = queueItems.filter((it) => {
    if (it.destaque !== entry.destaque) return false;
    // Backward-compat: items sem webhook_target/action pré-#595 → main only
    const itAction = it.action ?? "post";
    const itTarget = it.webhook_target ?? "diaria";
    return itAction === expectedAction && itTarget === expectedTarget;
  });

  if (matchesNarrow.length === 0) {
    return {
      ...base,
      reason: `nenhum item no Worker KV pro (${entry.destaque}, ${subtype}) (queue silent fail?)`,
      external_state: { queue_size: queueItems.length, subtype },
    };
  }

  // Múltiplos itens narrow -> pegar o mais próximo do entry.scheduled_at
  const expectedSched = entry.scheduled_at;
  const best = expectedSched
    ? matchesNarrow.reduce((acc, it) => {
        const accDiff = Math.abs(Date.parse(acc.scheduled_at) - Date.parse(expectedSched));
        const itDiff = Math.abs(Date.parse(it.scheduled_at) - Date.parse(expectedSched));
        return itDiff < accDiff ? it : acc;
      }, matchesNarrow[0])
    : matchesNarrow[0];

  // #1180/#1183: detectar past-schedule também no path narrow, com fallback.
  const narrowSched = evaluateSchedule(best.scheduled_at);
  if (narrowSched.past) {
    const source = narrowSched.viaEntry
      ? "via entry.scheduled_at (Worker omitiu scheduled_at)"
      : "queue item (narrow match)";
    return {
      ...base,
      reason: `scheduled_at_in_past: ${source} ${narrowSched.effective} ja passou de ${now.toISOString()} — worker vai disparar imediato no proximo tick`,
      external_state: {
        key: best.key,
        scheduled_at: best.scheduled_at,
        multiple_matches: matchesNarrow.length,
        subtype,
        webhook_target: best.webhook_target,
        action: best.action,
        ...(narrowSched.viaEntry ? { fallback_source: "entry.scheduled_at" } : {}),
      },
    };
  }
  return {
    ...base,
    verified: true,
    external_state: {
      key: best.key,
      scheduled_at: best.scheduled_at,
      multiple_matches: matchesNarrow.length,
      subtype,
      webhook_target: best.webhook_target,
      action: best.action,
    },
  };
}

// ---- Main ----

/**
 * #10458: verifica as entries do Facebook agrupadas por página. Cada página
 * usa o próprio token e o próprio /scheduled_posts — com 2 páginas ligadas, a
 * lista de uma não serve pra achar o post da outra (e o token de uma não lê o
 * post da outra). Página que não está no config ou sem credencial marca só as
 * entries DELA como unverified (`unknown_fb_page` / `missing_fb_token` /
 * `missing_fb_page_id`); as outras seguem. Fetch injetável pra teste.
 */
export async function verifyFacebookEntries(
  fbEntries: PostEntry[],
  pages: ResolvedFacebookPage[],
  apiVersion: string,
  deps: {
    fetchScheduled?: typeof fetchFbScheduledPosts;
    fetchPost?: typeof fetchFbPostState;
    fetchVideo?: typeof fetchVideoState;
  } = {},
): Promise<{ results: VerifyResult[]; warnings: string[] }> {
  const fetchScheduled = deps.fetchScheduled ?? fetchFbScheduledPosts;
  const fetchPost = deps.fetchPost ?? fetchFbPostState;
  const fetchVideo = deps.fetchVideo ?? fetchVideoState;
  const results: VerifyResult[] = [];
  const warnings: string[] = [];
  // Agrupar preservando a ordem de 1ª aparição de cada página.
  const bySlug = new Map<string, PostEntry[]>();
  for (const e of fbEntries) {
    const slug = resolveFacebookPageForEntry(e, pages).slug;
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug)!.push(e);
  }
  const unverified = (e: PostEntry, slug: string, reason: string): VerifyResult => ({
    destaque: e.destaque,
    platform: "facebook",
    expected_status: e.status,
    verified: false,
    reason,
    page: slug,
  });
  for (const [slug, entries] of bySlug) {
    const where = slug === DEFAULT_FACEBOOK_PAGE_SLUG ? "" : ` (pagina ${slug})`;
    const res = resolveFacebookPageForEntry(entries[0], pages);
    if (!res.ok) {
      if (res.reason === "unknown_fb_page") {
        warnings.push(
          `pagina Facebook "${slug}" nao existe em publishing.social.facebook.pages -- ` +
            `${entries.length} FB entr${entries.length === 1 ? "y" : "ies"} marcada(s) como unverified.`,
        );
        for (const e of entries) results.push(unverified(e, slug, "unknown_fb_page"));
        continue;
      }
      const page = pages.find((p) => p.slug === slug)!;
      // Mantém os reasons de sempre (missing_fb_token tem precedência, como antes).
      const reason = page.token ? "missing_fb_page_id" : "missing_fb_token";
      warnings.push(
        `${res.missing.join("/")} ausente${where} -- pulando verificacao Graph API. ` +
          "FB entries serao marcadas como unverified.",
      );
      for (const e of entries) results.push(unverified(e, slug, reason));
      continue;
    }
    const { pageId, token } = res.page;
    let scheduledPosts: FbScheduledPost[] = [];
    try {
      const resp = await fetchScheduled(pageId, token, apiVersion);
      if (resp.error) {
        warnings.push(`/scheduled_posts${where} retornou erro: ${resp.error.message}`);
      } else {
        scheduledPosts = resp.data ?? [];
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`/scheduled_posts${where} falhou: ${msg}`);
    }
    for (const e of entries) {
      const fbId = (e.fb_post_id as string | undefined) ?? null;
      if (!fbId || e.status === "failed") {
        results.push(unverified(e, slug, e.status === "failed" ? "publish_failed" : "no_fb_post_id"));
        continue;
      }
      if (e.media_format === "video") {
        try {
          const state = await fetchVideo(fbId, token, apiVersion);
          results.push({ ...reconcileFbVideo(e, state), page: slug });
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push(unverified(e, slug, `fetch_error: ${msg}`));
        }
        continue;
      }
      if (findScheduledMatch(fbId, scheduledPosts)) {
        results.push({ ...reconcileFb(e, scheduledPosts), page: slug });
        continue;
      }
      try {
        const direct = await fetchPost(fbId, token, apiVersion);
        results.push({ ...reconcileFb(e, scheduledPosts, direct), page: slug });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        results.push(unverified(e, slug, `fetch_error: ${msg}`));
      }
    }
  }
  return { results, warnings };
}

/** #13099 — fail closed for missing history, IDs or a platform lookup failure. */
export async function fetchVerifiedDispatch(workerUrl: string, workerToken: string, key: string): Promise<{ items: unknown[] } | null> {
  try {
    const url = new URL("/fired", workerUrl);
    url.searchParams.set("key", key);
    url.searchParams.set("verify", "true");
    const res = await fetch(url, { headers: { "X-Diaria-Token": workerToken }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      // #9991: corpo não lido segura o socket e atrasa a saída do processo.
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const fired = await res.json() as { verification?: { verified: boolean }; items?: unknown[] };
    return fired.verification?.verified === true && Array.isArray(fired.items) && fired.items.length === 1
      ? { items: fired.items } : null;
  } catch {
    return null;
  }
}

async function main(): Promise<number | void> {
  const argv = process.argv.slice(2);
  // #2834: --strict é flag booleana incondicional no parser local original
  // (sempre true quando presente, independente do que vem depois) — argv.includes
  // preserva isso; parseArgsLib().flags exigiria --strict seguido de -- ou fim.
  const strict = argv.includes("--strict");
  const editionDirRaw = parseArgsLib(argv).values["edition-dir"];
  if (!editionDirRaw) {
    console.error("Uso: verify-stage-4-dispatch.ts --edition-dir <path> [--strict]");
    return 2;
  }
  const editionDir = resolve(ROOT, editionDirRaw);

  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  const publishedPath = existsSync(internalPath)
    ? internalPath
    : existsSync(rootPath)
      ? rootPath
      : null;
  if (!publishedPath) {
    console.error(`[verify] arquivo nao encontrado:\n  ${internalPath}\n  ${rootPath}`);
    return 2;
  }

  const published = readSocialPublished(publishedPath);
  const fbEntries = published.posts.filter((p) => p.platform === "facebook");
  const liEntries = published.posts.filter((p) => ["linkedin", "instagram", "threads"].includes(p.platform));

  const warnings: string[] = [];
  const results: VerifyResult[] = [];

  // Facebook verification (#974: usar /scheduled_posts em vez de /{post_id})
  // #10458: cada entry FB é verificada com a credencial DA PÁGINA dela
  // (sem `page` = diaria), e /scheduled_posts é consultado uma vez por página.
  if (fbEntries.length > 0) {
    let fbPages: ResolvedFacebookPage[] = [];
    let fbApiVersion = process.env.FACEBOOK_API_VERSION ?? META_GRAPH_VERSION;
    let config: unknown = {};
    try {
      config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    } catch {
      // config ausente/ilegível → fallback de compat do helper (só a `diaria`, env de sempre).
    }
    try {
      const loaded = loadResolvedFacebookPages(ROOT, config);
      fbPages = loaded.pages;
      fbApiVersion = loaded.apiVersion;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`config de paginas do Facebook invalido (${msg}) -- FB entries serao marcadas como unverified.`);
    }
    const fb = await verifyFacebookEntries(fbEntries, fbPages, fbApiVersion);
    results.push(...fb.results);
    warnings.push(...fb.warnings);
  }

  const workerUrl = resolveLinkedinWorkerUrl();
  const workerToken = resolveSocialWorkerToken();
  if ((!workerUrl || !workerToken) && liEntries.length > 0) {
    warnings.push(
      "DIARIA_LINKEDIN_CRON_URL/TOKEN ausente -- pulando verificacao Worker KV. " +
        "LinkedIn entries serao marcadas como unverified (exceto fallback_used).",
    );
    for (const e of liEntries) {
      if (e.fallback_used) {
        results.push(reconcileLinkedin(e, []));
      } else {
        results.push({
          destaque: e.destaque,
          platform: e.platform,
          expected_status: e.status,
          verified: false,
          reason: "missing_worker_creds",
          subtype: (e.subtype as string | undefined) ?? "main",
        });
      }
    }
  } else if (liEntries.length > 0) {
    let queueItems: WorkerListResponse["items"] = [];
    try {
      const queueResp = await fetchLinkedinQueue(workerUrl, workerToken);
      queueItems = queueResp.items;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(`Worker /list falhou: ${msg}`);
    }
    for (const e of liEntries) {
      if (e.status === "failed") {
        results.push({
          destaque: e.destaque,
          platform: e.platform,
          expected_status: e.status,
          verified: false,
          reason: "publish_failed",
          subtype: (e.subtype as string | undefined) ?? "main",
        });
        continue;
      }
      const candidates = queueItems.filter(it =>
        (it.channel ?? "linkedin") === e.platform && (!e.worker_queue_key || it.key === e.worker_queue_key));
      const queued = { ...reconcileLinkedin(e, candidates), platform: e.platform };
      // #13099 — a removed queue entry is not proof of publication. Check the
      // recorded platform ID through the authenticated Worker (credentials stay there).
      if (!queued.verified && e.worker_queue_key && !queueItems.some(it => it.key === e.worker_queue_key)) {
        const fired = await fetchVerifiedDispatch(workerUrl, workerToken, String(e.worker_queue_key));
        if (fired) {
          results.push({ ...queued, verified: true, reason: "platform_id_confirmed", external_state: fired.items });
          continue;
        }
      }
      results.push(queued);
    }
  }

  // expectedCount = entries reais em 06-social-published.json (não hardcoded 6).
  // Suporta edicoes parciais (so LinkedIn, so 1-2 destaques de teste, etc).
  // Edicao normal tem 3 por canal (FB, LinkedIn, Instagram, Threads); count mismatch so sinaliza se algum
  // destaque ficou fora do esperado, nao desvio editorial intencional.
  const expectedCount = fbEntries.length + liEntries.length;
  const actualCount = results.filter((r) => r.verified).length;
  // `unverifiable` não reprova, mas fica fora de `actual_count` e vai pros warnings (lidos no Stage 6).
  const unverifiable = results.filter((r) => r.unverifiable);
  for (const r of unverifiable) warnings.push(`${r.platform}/${r.destaque}: ${r.reason}`);
  const ok = strict
    ? actualCount + unverifiable.length === expectedCount
    : results.every((r) => r.verified || r.unverifiable);

  // Detectar bug de merge #918: total != soma fb + li sugere sobrescrita
  // (entries silenciosamente perdidas durante write concorrente).
  const totalEntries = published.posts.filter(
    (p) => ["linkedin", "instagram", "threads", "facebook"].includes(p.platform),
  ).length;
  if (totalEntries !== expectedCount) {
    warnings.push(
      `count mismatch: 06-social-published.json tem ${totalEntries} entries social, ` +
        `mas reconcile reconstruiu so ${expectedCount} (${fbEntries.length} FB + ${liEntries.length} LI). ` +
        "Possivel bug de merge em 06-social-published.json (#918).",
    );
  }

  const report: VerifyReport = {
    ok,
    expected_count: expectedCount,
    actual_count: actualCount,
    results,
    warnings,
  };

  // Persistir relatorio
  const reportPath = resolve(editionDir, "_internal", "06-verify-dispatch.json");
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  } catch (e) {
    warnings.push(`nao consegui gravar ${reportPath}: ${(e as Error).message}`);
  }

  // Output: JSON pra stdout, report pra stderr
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");

  console.error("\n=== Stage 4 Dispatch Verification ===");
  console.error(`Expected: ${expectedCount} (${formatExpectedBreakdown([...fbEntries, ...liEntries])})`);
  console.error(`Verified: ${actualCount}/${results.length}`);
  for (const r of results) {
    const tag = r.verified ? "OK  " : r.unverifiable ? "N/V " : "FAIL";
    const note = r.reason ? ` -- ${r.reason}` : "";
    const label = r.page && r.page !== DEFAULT_FACEBOOK_PAGE_SLUG ? `${r.platform}[${r.page}]` : r.platform;
    console.error(`  [${tag}] ${label}/${r.destaque} (status=${r.expected_status})${note}`);
  }
  if (warnings.length > 0) {
    console.error("\nWarnings:");
    for (const w of warnings) console.error(`  - ${w}`);
  }
  console.error("");

  return ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) {
  // #9911: grava process.exitCode em vez de process.exit — no Windows (Node 24) o exit logo após um fetch sai 127.
  runCli(main, { onError: (e) => console.error("Fatal error:", e), errorCode: 2 });
}
