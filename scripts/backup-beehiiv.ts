/**
 * backup-beehiiv.ts (#1742)
 *
 * Backup full **manual sob demanda** (MVP) de tudo que a API REST pública do
 * Beehiiv expõe pra esta publicação. Decisão editorial 2026-06-03: começar
 * manual, sem trigger automático — automatizar o disparo (piggyback no Stage 0
 * ou cron remoto) fica pra follow-up depois de validar que o backup roda
 * completo e cabe (especialmente `subscribers.jsonl` da base inteira).
 *
 * Grava em `data/beehiiv-backup/{YYYY-MM-DD}/`:
 *   publication.json        — metadata + stats da publicação
 *   custom-fields.json      — schema de custom fields (inclui poll_sig)
 *   segments.json           — segments definidos
 *   automations.json        — automations
 *   email-blasts.json       — email blasts (se o plano expõe)
 *   tiers.json              — subscription tiers
 *   referral-program.json   — programa de indicação (se configurado)
 *   posts/{post_id}.json    — 1 por post: content (web+email) + stats
 *   subscribers.jsonl       — 1 linha por subscriber (custom fields + tags)
 *   manifest.json           — sumário: timestamp, contagens, status por endpoint
 *
 * **Cobertura:** só o que a REST pública expõe. Per-link clicks e per-subscriber
 * engagement são MCP-only (`list_post_clicks`, `list_post_subscriber_engagement`,
 * cháveis só do top-level Claude — ver beehiiv-sync.ts) e NÃO entram neste MVP;
 * o manifest sinaliza esses gaps em `mcp_only_gaps`. Votos do É IA? vivem no
 * Worker KV (fora do Beehiiv) — o dump deles sai no backup off-site
 * (`scripts/backup-offsite.ts`, #11413), 2º passo da mesma task, que também
 * envia este snapshot cifrado pro bucket R2 privado `diaria-backup`.
 *
 * Uso:
 *   npx tsx scripts/backup-beehiiv.ts                  # backup completo de hoje
 *   npx tsx scripts/backup-beehiiv.ts --date 2026-06-03
 *   npx tsx scripts/backup-beehiiv.ts --out /caminho   # diretório alternativo
 *   npx tsx scripts/backup-beehiiv.ts --no-subscribers # pula a base (mais rápido)
 *   npx tsx scripts/backup-beehiiv.ts --no-content     # posts sem html (só stats)
 *   npx tsx scripts/backup-beehiiv.ts --posts-limit 5  # smoke test
 *   npx tsx scripts/backup-beehiiv.ts --dry-run        # só imprime o plano
 *
 * Env:
 *   BEEHIIV_API_KEY           obrigatório
 *   BEEHIIV_PUBLICATION_ID    opcional — fallback p/ platform.config.json
 *   BEEHIIV_API_URL           opcional — override para tests
 *
 * Output (stdout): JSON do manifest. Stderr: progresso humano.
 * Exit codes: 0=sucesso, 1=erro fatal de IO/API, 2=config inválida.
 */

import "dotenv/config";
import { existsSync, mkdirSync, appendFileSync, rmSync, renameSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "./lib/atomic-write.ts";
import { loadBeehiivConfig, type BeehiivConfig, beehiivApiBase } from "./lib/beehiiv-config.ts";
import { isMainModule, applyCliAction, type CliSpec, parseArgs as parseCliArgs } from "./lib/cli-args.ts";
import { CliExit, runCli } from "./lib/cli-exit.ts";
import { coverageSummary, type EngagementManifest, type EngagementCoverageSummary } from "./lib/beehiiv-engagement-manifest.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// CONFIG_PATH removido: era usado apenas por loadConfig() — agora delegado a loadBeehiivConfig() (#2104)
const BACKUP_ROOT = resolve(ROOT, "data/beehiiv-backup");
const BEEHIIV_API = beehiivApiBase(); // #2834/#2850: base URL centralizada em lib/beehiiv-config.ts

const RATE_LIMIT_DELAY_MS = 300;
const MAX_RETRIES = 5;
const PER_PAGE = 100;

/** Endpoints que existem só no MCP (não na REST pública) — sinalizados no
 *  manifest pra que ninguém assuma que o backup é exaustivo. */
export const MCP_ONLY_GAPS = [
  "per-link clicks (list_post_clicks)",
  "per-subscriber engagement (list_post_subscriber_engagement)",
] as const;

// #2104: Config é re-exportado de scripts/lib/beehiiv-config.ts (dedup de 3 cópias)
export type Config = BeehiivConfig;

export interface EndpointSpec {
  /** Chave no manifest. */
  key: string;
  /** Path relativo à base da API (já com publicationId). */
  path: string;
  /** Nome do arquivo de saída. */
  file: string;
  /** Se o endpoint pagina (envelope { data, total_pages }). */
  paginated: boolean;
  /** 404/403 é tolerado (recurso não configurado no plano). */
  optional?: boolean;
}

/**
 * Enumera os endpoints publication-level a backupar. Pure — testável sem rede.
 *
 * Cobre o escopo declarado em #1742: metadata, custom fields, segments,
 * templates/automations, tiers e referral program.
 */
export function publicationEndpoints(pubId: string): EndpointSpec[] {
  const base = `/publications/${pubId}`;
  return [
    { key: "publication", path: `${base}?expand[]=stats`, file: "publication.json", paginated: false },
    { key: "custom_fields", path: `${base}/custom_fields`, file: "custom-fields.json", paginated: true },
    { key: "segments", path: `${base}/segments`, file: "segments.json", paginated: true },
    { key: "automations", path: `${base}/automations`, file: "automations.json", paginated: true, optional: true },
    { key: "email_blasts", path: `${base}/email_blasts`, file: "email-blasts.json", paginated: true, optional: true },
    { key: "tiers", path: `${base}/tiers`, file: "tiers.json", paginated: true, optional: true },
    { key: "referral_program", path: `${base}/referral_program`, file: "referral-program.json", paginated: false, optional: true },
  ];
}

export interface ManifestEntry {
  key: string;
  file: string;
  status: "ok" | "skipped" | "error";
  count?: number;
  error?: string;
}

export interface Manifest {
  generated_at: string;
  publication_id: string;
  api_base: string;
  options: { subscribers: boolean; content: boolean; posts_limit: number | null; dry_run: boolean };
  endpoints: ManifestEntry[];
  posts: { fetched: number; errors: number };
  subscribers: { fetched: number } | null;
  mcp_only_gaps: readonly string[];
  /**
   * Cobertura do gap `list_post_subscriber_engagement` (#6465), derivada de
   * `data/beehiiv-backup/subscriber-engagement/manifest.json` — leitura
   * local, best-effort, NUNCA toca a MCP daqui (este script roda como
   * script standalone, sem MCP no escopo). `null` quando o manifest de
   * engagement ainda não existe (extração nunca rodou nesta máquina/checkout).
   */
  subscriber_engagement_gap: EngagementCoverageSummary | null;
  totals: { ok: number; skipped: number; error: number };
}

/**
 * Sumariza os resultados num manifest. Pure — testável sem rede.
 */
export function summarizeManifest(input: {
  generatedAt: string;
  publicationId: string;
  apiBase: string;
  options: Manifest["options"];
  endpoints: ManifestEntry[];
  posts: { fetched: number; errors: number };
  subscribers: { fetched: number } | null;
  /** #6465 — pré-calculado pelo caller (leitura de arquivo fica fora desta função pura). */
  subscriberEngagementGap?: EngagementCoverageSummary | null;
}): Manifest {
  const totals = { ok: 0, skipped: 0, error: 0 };
  for (const e of input.endpoints) totals[e.status]++;
  return {
    generated_at: input.generatedAt,
    publication_id: input.publicationId,
    api_base: input.apiBase,
    options: input.options,
    endpoints: input.endpoints,
    posts: input.posts,
    subscribers: input.subscribers,
    mcp_only_gaps: MCP_ONLY_GAPS,
    subscriber_engagement_gap: input.subscriberEngagementGap ?? null,
    totals,
  };
}

/**
 * Lê `data/beehiiv-backup/subscriber-engagement/manifest.json` (produzido por
 * `scripts/list-posts-for-engagement-backup.ts` / `apply-mcp-subscriber-engagement.ts`,
 * #6465) e resume a cobertura — best-effort, NUNCA lança: manifest ausente,
 * ilegível ou corrompido resolve pra `null` (mesma semântica de "não sei",
 * nunca "gap fechado" por omissão).
 */
export function readSubscriberEngagementGapCoverage(
  manifestPath: string,
  readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
): EngagementCoverageSummary | null {
  try {
    const raw = JSON.parse(readFile(manifestPath)) as EngagementManifest;
    if (!raw || !Array.isArray(raw.posts)) return null;
    return coverageSummary(raw);
  } catch {
    return null;
  }
}

export function backupDir(root: string, date: string): string {
  return resolve(root, date);
}

/** YYYY-MM-DD em UTC a partir de um Date. Pure. */
export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Decide o `totalPages` a usar após receber uma página, sem confiar cegamente
 * no campo `total_pages` da resposta. Pure — testável sem rede.
 *
 * Regra: se a API informa `total_pages > 0`, respeita. Senão (campo ausente,
 * 0, ou bug), infere: se a página veio cheia (`got >= perPage`) há mais dados,
 * então estende pra `page + 1`; se veio incompleta, para na página atual.
 * Evita o truncamento silencioso de coleções grandes (subscribers) quando o
 * envelope omite a contagem de páginas.
 */
export function resolveTotalPages(
  gotLength: number,
  totalPagesField: number | null | undefined,
  page: number,
  perPage: number,
): number {
  if (totalPagesField && totalPagesField > 0) return totalPagesField;
  return gotLength >= perPage ? page + 1 : page;
}

/**
 * Decide se há mais páginas a buscar, robusto a endpoints que IGNORAM o tamanho
 * de página pedido. Pure — testável sem rede.
 *
 * Motivação (#1897): `GET /subscriptions` ignora `per_page` (responde sempre
 * `limit=10`) e seu `total_pages` vinha inflado — confiar nele levava a paginação
 * até a página ~101, onde batia no offset cap (~1000) da Beehiiv → HTTP 400 e
 * truncava a base inteira. O fix manda `limit` (respeitado) e drena pela
 * autoridade `total_results`, ignorando `total_pages` por completo.
 *
 * Regra:
 *  - `gotLength === 0` sempre encerra (guard anti-loop-infinito).
 *  - Se `total_results` é conhecido (> 0), drena até `collected >= total_results`.
 *  - Sem `total_results`, cai pro heurístico "página cheia" usando o `limit` REAL
 *    reportado pelo envelope (não o que pedimos — a API pode ter ignorado).
 */
export function hasMorePages(input: {
  collected: number;
  gotLength: number;
  totalResults?: number | null;
  effectiveLimit?: number | null;
  requestedPerPage: number;
}): boolean {
  const { collected, gotLength, totalResults, effectiveLimit, requestedPerPage } = input;
  if (gotLength === 0) return false;
  if (totalResults != null && totalResults > 0) return collected < totalResults;
  const lim = effectiveLimit && effectiveLimit > 0 ? effectiveLimit : requestedPerPage;
  return gotLength >= lim;
}

// #2104: delegado ao helper centralizado em scripts/lib/beehiiv-config.ts
function loadConfig(): Config {
  return loadBeehiivConfig("[backup-beehiiv]");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

interface FetchResult<T> {
  ok: boolean;
  status: number;
  body: T | null;
}

/**
 * Fetch com retry de rate-limit. Retorna `{ ok, status, body }` em vez de
 * lançar em 4xx — assim o caller decide se um 404 num endpoint opcional é
 * skip (tolerado) ou erro.
 */
async function apiFetch<T>(path: string, apiKey: string, retries = 0): Promise<FetchResult<T>> {
  await sleep(RATE_LIMIT_DELAY_MS);
  const res = await fetch(`${BEEHIIV_API}${path}`, {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
  });

  if (res.status === 429 && retries < MAX_RETRIES) {
    const retryAfter = parseInt(res.headers.get("Retry-After") ?? "60", 10);
    const wait = Math.max(retryAfter * 1000, 30_000);
    // #9991: corpo não lido segura o socket e a saída via exitCode.
    await res.body?.cancel().catch(() => {});
    process.stderr.write(
      `[backup-beehiiv] rate-limited — esperando ${Math.round(wait / 1000)}s (tentativa ${retries + 1}/${MAX_RETRIES})\n`,
    );
    await sleep(wait);
    return apiFetch<T>(path, apiKey, retries + 1);
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status, body: null };
  }
  return { ok: true, status: res.status, body: (await res.json()) as T };
}

interface Page<T> {
  data?: T[];
  total_pages?: number;
  total_results?: number;
  limit?: number;
  page?: number;
}

/**
 * Drena todas as páginas de um endpoint paginado, concatenando `data`.
 * Lança em erro não-tolerado; retorna `null` se 404/403 (caller trata como skip).
 */
async function fetchAllPages<T>(
  basePath: string,
  apiKey: string,
): Promise<T[] | null> {
  const items: T[] = [];
  let page = 1;
  let totalPages = 1;
  const sep = basePath.includes("?") ? "&" : "?";
  while (page <= totalPages) {
    const res = await apiFetch<Page<T>>(`${basePath}${sep}per_page=${PER_PAGE}&page=${page}`, apiKey);
    if (!res.ok) {
      if (res.status === 404 || res.status === 403) return null;
      throw new Error(`Beehiiv API ${res.status} em ${basePath} (página ${page})`);
    }
    const body = res.body!;
    const got = body.data ?? [];
    items.push(...got);
    totalPages = resolveTotalPages(got.length, body.total_pages, page, PER_PAGE);
    page++;
  }
  return items;
}

export interface BackupOpts {
  date: string;
  outDir?: string;
  subscribers: boolean;
  content: boolean;
  postsLimit: number | null;
  dryRun: boolean;
  configOverride?: Config;
}

export async function backupBeehiiv(opts: BackupOpts): Promise<Manifest> {
  const cfg = opts.configOverride ?? loadConfig();
  const dir = opts.outDir ?? backupDir(BACKUP_ROOT, opts.date);
  const generatedAt = new Date().toISOString();

  process.stderr.write(
    `[backup-beehiiv] pub=${cfg.publicationId} out=${dir} subscribers=${opts.subscribers} content=${opts.content}${opts.dryRun ? " (dry-run)" : ""}\n`,
  );

  const endpoints: ManifestEntry[] = [];
  const postStats = { fetched: 0, errors: 0 };
  let subscribers: { fetched: number } | null = opts.subscribers ? { fetched: 0 } : null;
  // #6465 — leitura local best-effort, sem tocar MCP; sinaliza no manifest do
  // backup se o gap `list_post_subscriber_engagement` já foi fechado.
  const subscriberEngagementGap = readSubscriberEngagementGapCoverage(
    resolve(BACKUP_ROOT, "subscriber-engagement", "manifest.json"),
  );

  if (opts.dryRun) {
    for (const ep of publicationEndpoints(cfg.publicationId)) {
      process.stderr.write(`[backup-beehiiv] (dry) ${ep.key} → ${ep.file}\n`);
      endpoints.push({ key: ep.key, file: ep.file, status: "skipped" });
    }
    process.stderr.write(`[backup-beehiiv] (dry) posts/ + subscribers.jsonl\n`);
    return summarizeManifest({
      generatedAt,
      publicationId: cfg.publicationId,
      apiBase: BEEHIIV_API,
      options: { subscribers: opts.subscribers, content: opts.content, posts_limit: opts.postsLimit, dry_run: true },
      endpoints,
      posts: postStats,
      subscribers,
      subscriberEngagementGap,
    });
  }

  mkdirSync(resolve(dir, "posts"), { recursive: true });

  // 1. Endpoints publication-level
  for (const ep of publicationEndpoints(cfg.publicationId)) {
    try {
      if (ep.paginated) {
        const items = await fetchAllPages<unknown>(ep.path, cfg.apiKey);
        if (items === null) {
          process.stderr.write(`[backup-beehiiv] ${ep.key}: não disponível (skip)\n`);
          endpoints.push({ key: ep.key, file: ep.file, status: "skipped" });
          continue;
        }
        writeFileAtomic(resolve(dir, ep.file), JSON.stringify(items, null, 2));
        endpoints.push({ key: ep.key, file: ep.file, status: "ok", count: items.length });
        process.stderr.write(`[backup-beehiiv] ${ep.key}: ${items.length} itens\n`);
      } else {
        const res = await apiFetch<{ data?: unknown }>(ep.path, cfg.apiKey);
        if (!res.ok) {
          if (ep.optional && (res.status === 404 || res.status === 403)) {
            process.stderr.write(`[backup-beehiiv] ${ep.key}: não configurado (skip)\n`);
            endpoints.push({ key: ep.key, file: ep.file, status: "skipped" });
            continue;
          }
          throw new Error(`Beehiiv API ${res.status} em ${ep.path}`);
        }
        writeFileAtomic(resolve(dir, ep.file), JSON.stringify(res.body, null, 2));
        endpoints.push({ key: ep.key, file: ep.file, status: "ok", count: 1 });
        process.stderr.write(`[backup-beehiiv] ${ep.key}: ok\n`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[backup-beehiiv] ${ep.key}: ERRO — ${msg}\n`);
      endpoints.push({ key: ep.key, file: ep.file, status: "error", error: msg });
    }
  }

  // 2. Posts — lista + detalhe por post (content + stats)
  try {
    const summaries = await fetchAllPages<{ id: string }>(
      `/publications/${cfg.publicationId}/posts?order_by=publish_date&direction=desc`,
      cfg.apiKey,
    );
    const list = summaries ?? [];
    const limited = opts.postsLimit !== null ? list.slice(0, opts.postsLimit) : list;
    const expand = opts.content
      ? "expand[]=free_web_content&expand[]=free_email_content&expand[]=premium_web_content&expand[]=premium_email_content&expand[]=stats"
      : "expand[]=stats";
    for (const s of limited) {
      const res = await apiFetch<{ data?: unknown }>(
        `/publications/${cfg.publicationId}/posts/${s.id}?${expand}`,
        cfg.apiKey,
      );
      if (!res.ok) {
        postStats.errors++;
        process.stderr.write(`[backup-beehiiv] post ${s.id}: ERRO ${res.status}\n`);
        continue;
      }
      writeFileAtomic(resolve(dir, "posts", `${s.id}.json`), JSON.stringify(res.body, null, 2));
      postStats.fetched++;
    }
    endpoints.push({ key: "posts", file: "posts/", status: "ok", count: postStats.fetched });
    process.stderr.write(`[backup-beehiiv] posts: ${postStats.fetched} salvos, ${postStats.errors} erros\n`);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    process.stderr.write(`[backup-beehiiv] posts: ERRO — ${msg}\n`);
    endpoints.push({ key: "posts", file: "posts/", status: "error", error: msg });
  }

  // 3. Subscribers — JSONL, 1 linha por subscriber (pode ser grande)
  if (opts.subscribers) {
    const subsFile = resolve(dir, "subscribers.jsonl");
    // Escreve num .partial e só renomeia no fim — assim uma falha no meio
    // deixa um arquivo .partial (não um subscribers.jsonl parcial que pareça
    // completo). O manifest também registra o erro.
    const subsPartial = `${subsFile}.partial`;
    try {
      rmSync(subsFile, { force: true });
      rmSync(subsPartial, { force: true });
      let page = 1;
      let count = 0;
      let more = true;
      let totalResults: number | null = null;
      // `/subscriptions` ignora `per_page` (responde sempre limit=10) e infla
      // `total_pages` → usamos `limit` (respeitado) e drenamos por `total_results`
      // via hasMorePages, ignorando `total_pages`. (#1897)
      while (more) {
        const res = await apiFetch<Page<unknown>>(
          // `expand[]=stats` (#5229): traz `open_rate`/`total_received`/
          // `total_unique_clicked` POR ASSINANTE. Sem ele o snapshot registra a
          // origem (`utm_source`) mas não o engajamento, e a análise de coorte
          // por canal de aquisição precisa dos dois no MESMO ponto no tempo —
          // `cohort-engagement.ts` hoje refaz a chamada à API ao vivo, o que
          // mede o engajamento de HOJE contra uma coorte de ONTEM. Também é o
          // que torna o snapshot capaz de reconstruir a origem destruída pela
          // promoção Brevo→Beehiiv (DELETE+CREATE sobrescreve `utm_source`, ver
          // `promoteBeehiivSubscription` em `scripts/evaluate-brevo-diaria.ts`).
          `/publications/${cfg.publicationId}/subscriptions?expand[]=custom_fields&expand[]=tags&expand[]=referrals&expand[]=stats&limit=${PER_PAGE}&page=${page}`,
          cfg.apiKey,
        );
        if (!res.ok) throw new Error(`Beehiiv API ${res.status} em subscriptions (página ${page})`);
        const body = res.body!;
        const got = body.data ?? [];
        const chunk = got.map((sub) => JSON.stringify(sub)).join("\n");
        if (chunk) appendFileSync(subsPartial, chunk + "\n", "utf8");
        count += got.length;
        if (body.total_results != null) totalResults = body.total_results;
        more = hasMorePages({
          collected: count,
          gotLength: got.length,
          totalResults: body.total_results,
          effectiveLimit: body.limit,
          requestedPerPage: PER_PAGE,
        });
        const totalNote = body.total_results != null ? `/${body.total_results}` : "";
        process.stderr.write(`[backup-beehiiv] subscribers: página ${page} (${count}${totalNote} total)\n`);
        page++;
      }
      // Reconciliação anti-truncamento-silencioso (#1897): o loop pode encerrar
      // cedo via guard de página vazia (hiccup da API devolvendo 200 com data:[]
      // antes de drenar tudo). Sem isso, um backup parcial seria gravado como
      // "ok" — exatamente o sintoma do #1897 (faltavam 253 e ninguém viu). Se a
      // API informou total_results e não chegamos lá, falha barulhento: o throw
      // cai no catch → status "error" e o .partial é preservado (não renomeado).
      if (totalResults != null && totalResults > 0 && count < totalResults) {
        throw new Error(
          `subscriptions truncado: ${count}/${totalResults} (loop encerrou antes de drenar total_results)`,
        );
      }
      // Garante que o .partial existe mesmo numa base vazia (0 subscribers),
      // senão renameSync lançaria ENOENT.
      if (!existsSync(subsPartial)) appendFileSync(subsPartial, "", "utf8");
      renameSync(subsPartial, subsFile);
      subscribers = { fetched: count };
      endpoints.push({ key: "subscribers", file: "subscribers.jsonl", status: "ok", count });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(`[backup-beehiiv] subscribers: ERRO — ${msg}\n`);
      endpoints.push({ key: "subscribers", file: "subscribers.jsonl", status: "error", error: msg });
    }
  }

  const manifest = summarizeManifest({
    generatedAt,
    publicationId: cfg.publicationId,
    apiBase: BEEHIIV_API,
    options: { subscribers: opts.subscribers, content: opts.content, posts_limit: opts.postsLimit, dry_run: false },
    endpoints,
    posts: postStats,
    subscribers,
    subscriberEngagementGap,
  });
  writeFileAtomic(resolve(dir, "manifest.json"), JSON.stringify(manifest, null, 2));
  return manifest;
}

function parseArgs(argv: string[]): BackupOpts {
  const { flags, values } = parseCliArgs(argv);
  const limitRaw = values["posts-limit"];
  let postsLimit: number | null = null;
  if (limitRaw !== undefined) {
    const n = parseInt(limitRaw, 10);
    if (!Number.isInteger(n) || n < 0) {
      console.error(`--posts-limit inválido: "${limitRaw}" (esperado inteiro >= 0)`);
      throw new CliExit(2);
    }
    postsLimit = n;
  }
  return {
    date: values["date"] ?? isoDate(new Date()),
    outDir: values["out"],
    subscribers: !flags.has("no-subscribers"),
    content: !flags.has("no-content"),
    postsLimit,
    dryRun: flags.has("dry-run"),
  };
}

const CLI_SPEC: CliSpec = {
  script: "scripts/backup-beehiiv.ts",
  booleans: ["dry-run", "no-subscribers", "no-content"],
  values: ["date", "out", "posts-limit"],
  errorExit: 2,
  usage: [
    "uso: npx tsx scripts/backup-beehiiv.ts [--dry-run] [--no-subscribers] [--no-content] [--date <valor>] [--out <valor>] [--posts-limit <valor>] [--help | -h]",
    "Sem --dry-run lê a API Beehiiv e grava o backup.",
  ].join("\n"),
};

async function main(): Promise<number | void> {
  const argv = process.argv.slice(2);
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) return exit;
  const manifest = await backupBeehiiv(parseArgs(argv));
  console.log(JSON.stringify(manifest, null, 2));
  if (manifest.totals.error > 0) {
    process.stderr.write(`[backup-beehiiv] ⚠ ${manifest.totals.error} endpoint(s) com erro — ver manifest.\n`);
  }
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(e instanceof Error ? e.message : String(e)) });
}
