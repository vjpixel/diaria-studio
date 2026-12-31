/** #12188: deterministic intake ledger, complete link scores and gate report.
 * --edition AAMMDD [--edition-dir path] [--require-scores]
 * --edition-dir path sem --edition deduz a edição do nome da pasta (#16255).
 * --sender email --from AAMMDD --to AAMMDD: read-only ledger query.
 * --decisions batch.json [--edition AAMMDD]: persist explicit editor decisions
 *   in the versioned registry. Rejections only persist for senders the gate
 *   offered (`pending_senders` of that edition's report) — never for an
 *   address the discovery kept out of the offer (item 6, privacy).
 *   A natural person's rejection goes to `data/newsletter-senders-local.json`,
 *   outside git (#16649); `--local-registry path` overrides it. A rejection of
 *   a sender without bulk-sending signal requires an explicit `pessoa_fisica`.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { processThreads, type CapturedThread } from "./capture-newsletter-urls.ts";
import type { DiscoveredThread, FetchManifestEvent } from "./fetch-newsletter-threads.ts";
import { canonicalize } from "./lib/url-utils.ts";
import {
  classifySender, consensusAlwaysSenders, detectBulkService, loadSenderRegistry, senderKey, validateSenderDecision, validateSenderRegistry,
  DEFAULT_BULK_SERVICE_DOMAINS, isLocalOnlyDecision, LOCAL_SENDER_REGISTRY_FILE, withLocalRejections,
  type SenderRegistry, type SenderDecision,
} from "./lib/newsletter-senders.ts";
import { isPersonalProviderEmail } from "./lib/email-allowlist.mjs";
import { computeIntakeFingerprint, reviewedEntries } from "./lib/newsletter-intake-fingerprint.ts";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { buildNewsletterConsensus, consensusUnscoredArticles, renderNewsletterConsensus, renderNewsletterConsensusSummary, type ConsensusFunnel, type ConsensusFunnelItem } from "./lib/newsletter-consensus.ts";
import { buildMultiCited, renderMultiCitedSection } from "./lib/newsletter-multi-cited.ts";
import { renderNewsletterIntakeGateBlock } from "./lib/stage4-newsletter-blocks.ts";
import { linkMissing, linkMissingBlocks, linkMissingScore, linkMissingTitle, OUT_OF_EDITION } from "./lib/newsletter-intake-link-rules.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "audit-newsletter-intake.ts"); // #17821

export interface IntakeThread extends CapturedThread {
  capture_error?: string;
  newsletter_headers?: boolean;
  list_id?: string;
  list_unsubscribe?: string;
  return_path?: string;
}
type Item = Record<string, unknown>;
export interface LinkAudit {
  url: string; title: string; score: number | null;
  /** `falha-fetch` (#12188): sem score/título porque a leitura da URL falhou (motivo em `fetch_error`). */
  score_status: "pontuado" | "pendente" | "falha-fetch";
  thread_id: string; newsletter: string; destino: string;
  /** false = removido antes do pool (dedup/data); null = pool desconhecido (ex.: Stage 0). */
  in_pool: boolean | null;
  fetch_error?: string;
}
// #12188/#12593: regras de bloqueio por link vivem em lib, compartilhadas com o invariante do Stage 4.
export { linkMissing, linkMissingBlocks, linkMissingScore, linkMissingTitle, OUT_OF_EDITION } from "./lib/newsletter-intake-link-rules.ts";
export interface IntakeOptions {
  /** Registros reais de dedup/janela para explicar assuntos fora da edição. */
  removals?: Item[];
  /** Threads da descoberta (`discovered-newsletters.json`) — só auditoria. */
  discovered?: DiscoveredThread[];
  bulkDomains?: string[];
  /** Threads que falharam na captura por remetente e não chegaram ao arquivo. */
  failedThreads?: Array<{ thread_id: string; error?: string }>;
  /** #12188: urlKey → motivo da falha de fetch/enrich registrada. */
  fetchFailures?: Map<string, string>;
}
export function urlKey(url: string): string { return canonicalize(url).toLowerCase(); }
/**
 * #12593: chave de JUNÇÃO de score/título — `urlKey` sem distinguir `http:` de `https:`.
 * O scoring canonicaliza `http://huggingface.co/x` para `https://`, e o link capturado
 * na newsletter ficava "sem score" mesmo pontuado.
 */
export function joinKey(url: string): string { return urlKey(url).replace(/^http:\/\//, "https://"); }
/** Accept pool, chunk, fallback and approved shapes without selecting only finalists. */
export function collectItems(value: unknown): Item[] { return collectItemsSkipping(value, NO_SKIP); }
/** `collectItems` sem descer nas chaves de `skipKeys`. Separada para `flatMap(collectItems)` seguir seguro. */
function collectItemsSkipping(value: unknown, skipKeys: ReadonlySet<string>): Item[] {
  if (Array.isArray(value)) return value.flatMap((v) => collectItemsSkipping(v, skipKeys));
  if (!value || typeof value !== "object") return [];
  const obj = value as Item;
  const article = obj.article && typeof obj.article === "object" ? obj.article as Item : undefined;
  const normalized = article && typeof article.url === "string" ? {...article, ...obj, url: article.url} : obj;
  return [...(typeof normalized.url === "string" ? [normalized] : []),
    ...Object.entries(obj).filter(([key]) => key !== "article" && !skipKeys.has(key)).flatMap(([, child]) => collectItemsSkipping(child, skipKeys))];
}
const NO_SKIP: ReadonlySet<string> = new Set();
/**
 * #12593: fontes fundidas num cluster (`cluster_sources`) não vão ao scorer como item próprio —
 * quem é pontuado é o item principal. Para a auditoria elas saíram antes do scoring (dedup).
 */
const NOT_IN_POOL_KEYS: ReadonlySet<string> = new Set(["cluster_sources"]);
/** Keys of `01-approved.json` that are NOT in the edition (fallback without 02-reviewed.md). */
const NOT_IN_EDITION_KEYS = new Set(["runners_up", "all_scored", "coverage", "rejected", "dropped"]);
const DESTAQUE = "destaque";

export function buildIntake(threads: IntakeThread[], registry: SenderRegistry, scores: unknown[], pool: unknown, final: unknown,
  alwaysConsiderSenders: string[] = [], metadata: unknown[] = [], opts: IntakeOptions = {}) {
  const scored = new Map<string, Item>();
  for (const item of scores.flatMap(collectItems)) {
    // #12593: sem faixa 0-100 — o score final soma bônus/penalidades ao score_base (72 + bônus = 102 num
    // destaque; 2 + newsletter:+5 + source-unread:-10 = -3). A faixa descartava esses scores reais, que
    // viravam "sem score" e bloqueavam o sentinel.
    if (typeof item.score !== "number" || !Number.isFinite(item.score)) continue;
    for (const alias of [item.url, item.resolvedFrom, item.original_url]) {
      if (typeof alias === "string") scored.set(joinKey(alias), item);
    }
  }
  // Join redirects resolved by enrichment back to the captured URL.
  const metadataItems = [...metadata, pool, final].flatMap(collectItems);
  for (let pass = 0; pass < 3; pass++) for (const item of metadataItems) {
    const aliases = [item.url, item.resolvedFrom, item.original_url].filter((u): u is string => typeof u === "string").map(joinKey);
    const match = aliases.map((k) => scored.get(k)).find(Boolean);
    if (match) for (const key of aliases) scored.set(key, match);
  }
  const titles = new Map<string, string>();
  for (const item of [...scores, ...metadata, pool, final].flatMap(collectItems)) {
    if (typeof item.title === "string" && !item.title.startsWith("(newsletter:")) {
      for (const alias of [item.url, item.resolvedFrom, item.original_url]) if (typeof alias === "string") titles.set(joinKey(alias), item.title);
    }
  }
  const poolKeys = new Set(collectItemsSkipping(pool, NOT_IN_POOL_KEYS).flatMap((i) => [i.url, i.resolvedFrom, i.original_url])
    .filter((u): u is string => typeof u === "string").map(joinKey)); // #12593: mesma chave da junção de score
  const destinations = new Map<string, string>();
  // #12188 item 8: "destaque" wins over any section that also lists the URL.
  const setDestination = (key: string, destination: string) => {
    if (destinations.get(key) !== DESTAQUE) destinations.set(key, destination);
  };
  function visit(value: unknown, section = "seção") {
    if (Array.isArray(value)) { value.forEach((v) => visit(v, section)); return; }
    if (!value || typeof value !== "object") return;
    const item = value as Item;
    if (typeof item.url === "string") setDestination(urlKey(item.url), typeof item.destination === "string" ? item.destination : section);
    for (const [key, child] of Object.entries(item)) {
      if (NOT_IN_EDITION_KEYS.has(key)) continue;
      visit(child, /^(highlights|destaques)$/.test(key) ? DESTAQUE : ["radar", "lancamento", "use_melhor", "video"].includes(key) ? key : section);
    }
  }
  visit(final);
  const links: LinkAudit[] = [];
  const poolKnown = pool !== undefined;
  /** #12188 item 3: só as URLs auditadas entram na impressão digital do 02-reviewed.md. */
  const fingerprintKeys = new Set<string>();
  const rows = threads.map((thread) => {
    const classification = classifySender(thread.sender, registry);
    const extraction = processThreads([thread], {processed_thread_ids: []}, {alwaysConsiderSenders});
    const articles = extraction.articles;
    if (classification.classificacao === "IA") for (const article of articles) {
      const key = urlKey(article.url);
      const match = scored.get(joinKey(article.url));
      const matchKey = typeof match?.url === "string" ? urlKey(match.url) : undefined;
      fingerprintKeys.add(key); if (matchKey) fingerprintKeys.add(matchKey);
      const destination = destinations.get(key) ?? (matchKey ? destinations.get(matchKey) : undefined);
      const fetchError = opts.fetchFailures?.get(key) ?? (matchKey ? opts.fetchFailures?.get(matchKey) : undefined);
      const link: LinkAudit = {url: article.url, title: titles.get(joinKey(article.url)) ?? (typeof match?.title === "string" ? match.title : article.title),
        score: typeof match?.score === "number" ? match.score : null, score_status: match ? "pontuado" : "pendente",
        thread_id: thread.thread_id, newsletter: thread.sender, destino: destination ?? OUT_OF_EDITION,
        in_pool: poolKnown ? poolKeys.has(joinKey(article.url)) || (matchKey !== undefined && poolKeys.has(joinKey(matchKey))) : null};
      if (fetchError && linkMissing(link)) { link.fetch_error = fetchError; if (link.score === null) link.score_status = "falha-fetch"; }
      links.push(link);
    }
    const threadLinks = links.filter((l) => l.thread_id === thread.thread_id);
    const pending = threadLinks.filter((l) => l.score === null).length;
    const untitled = threadLinks.filter((l) => !l.title.trim() || l.title.startsWith("(newsletter:")).length;
    const fetchFailed = threadLinks.filter((l) => l.fetch_error).length;
    const inPool = articles.filter((a) => poolKeys.has(joinKey(a.url))).length;
    const ia = classification.classificacao === "IA";
    // #12188 item 3: approved newsletter with 0 links is a failure, never "lida".
    const [estado, estado_motivo] =
      thread.capture_error ? ["falhou", thread.capture_error]
      : !ia ? ["ignorada", classification.classificacao_motivo]
      : articles.length === 0 ? ["falhou", `Newsletter aprovada sem nenhum link capturado (${extraction.result.urls_extracted} extraídos, ${extraction.result.urls_filtered} filtrados)`]
      : pending || untitled ? ["falhou", `${pending} links aguardam pontuação; ${untitled} aguardam título${fetchFailed ? `; ${fetchFailed} com falha de fetch/enrich registrada` : ""}`]
      : poolKnown && inPool < articles.length ? ["parcial", `${articles.length - inPool} de ${articles.length} links capturados não chegaram ao pool (dedup/filtro)`]
      // #12188: sem tmp-articles-raw.json (ex.: auditoria do Stage 0) não dá para afirmar "lida".
      : !poolKnown ? ["pool desconhecido", "Links extraídos e pontuados; pool ainda não montado"]
      : ["lida", "Links extraídos e pontuados; sem resumo"];
    return {thread_id: thread.thread_id, remetente: thread.sender, assunto: thread.subject, data: thread.date,
      ...classification, links_extraidos: extraction.result.urls_extracted,
      links_capturados: articles.length, links_no_pool: inPool,
      links_pontuados: ia ? articles.length - pending : 0,
      estado, estado_motivo,
    };
  });
  const capturedIds = new Set(threads.map((t) => t.thread_id));
  // Threads that failed in the sender-group capture never enter captured-newsletters.json
  // (a placeholder would count as a newsletter in the coverage line); the intake keeps them.
  const seenFailed = new Set<string>();
  for (const failed of opts.failedThreads ?? []) {
    if (capturedIds.has(failed.thread_id) || seenFailed.has(failed.thread_id)) continue;
    seenFailed.add(failed.thread_id);
    rows.push({thread_id: failed.thread_id, remetente: "", assunto: "", data: "", classificacao: "incerta", remetente_status: "novo-pendente",
      classificacao_motivo: "Thread da busca por remetente aprovado sem metadados legíveis", links_extraidos: 0, links_capturados: 0,
      links_no_pool: 0, links_pontuados: 0, estado: "falhou", estado_motivo: failed.error ?? "Falha na captura"});
  }
  links.sort((a,b) => (b.score ?? -1) - (a.score ?? -1) || a.url.localeCompare(b.url) || a.thread_id.localeCompare(b.thread_id));
  // #16649: a captura passa pelo mesmo filtro da descoberta. Sem os cabeçalhos
  // (captura antiga) não dá para decidir pelo serviço: provedor pessoal nunca é
  // oferecido, e o resto só fica de fora se `newsletter_headers` for false.
  const pendingSenders = new Set<string>();
  const unsignaled = new Set<string>();
  const signaled = new Set<string>();
  for (const thread of threads) {
    if (!thread.sender || classifySender(thread.sender, registry).remetente_status !== "novo-pendente") continue;
    const headers = [thread.list_id, thread.list_unsubscribe, thread.return_path];
    const bulk = detectBulkService([...headers, thread.sender], opts.bulkDomains) !== null;
    if (bulk) signaled.add(senderKey(thread.sender));
    const offer = bulk
      || (!headers.some(Boolean) && thread.newsletter_headers !== false && !isPersonalProviderEmail(senderKey(thread.sender)));
    (offer ? pendingSenders : unsignaled).add(senderKey(thread.sender));
  }
  // #12188 items 1 and 6: discovery only offers bulk-service senders; the rest is a count.
  const discovery = {threads: 0, oferecidos: [] as Array<{thread_id: string; remetente: string; assunto: string; data: string; servico: string}>,
    fora_de_servico_conhecido: 0, rejeitados: 0, aprovados_fora_da_captura: 0};
  for (const thread of opts.discovered ?? []) {
    if (capturedIds.has(thread.thread_id)) continue;
    discovery.threads++;
    const status = classifySender(thread.sender, registry).remetente_status;
    if (status === "rejeitado") { discovery.rejeitados++; continue; }
    if (status === "aprovado") { discovery.aprovados_fora_da_captura++; continue; }
    const service = detectBulkService([thread.list_id, thread.list_unsubscribe, thread.return_path, thread.sender], opts.bulkDomains);
    if (!service) { discovery.fora_de_servico_conhecido++; continue; }
    pendingSenders.add(senderKey(thread.sender));
    signaled.add(senderKey(thread.sender));
    discovery.oferecidos.push({thread_id: thread.thread_id, remetente: thread.sender, assunto: thread.subject, data: thread.date, servico: service});
  }
  const countedOnly = new Set([...unsignaled].filter((s) => !pendingSenders.has(s)));
  // #16649: linha só contada não leva endereço nem assunto para o JSON e o ledger.
  for (const row of rows) if (row.remetente && countedOnly.has(senderKey(row.remetente))) { row.remetente = ""; row.assunto = ""; }
  const citedMulti = buildMultiCited(links, joinKey); // #13314
  const finalItems = collectItemsSkipping(final, NOT_IN_EDITION_KEYS);
  let destaqueIndex = 0;
  const consensusFinal = finalItems.map((item) => ({...item,
    destination: item.destination === DESTAQUE ? `D${++destaqueIndex}` : item.destination}));
  const consensus = buildNewsletterConsensus(links, [...metadata, ...scores, pool].flatMap(collectItems), consensusFinal, opts.removals ?? [], joinKey,
    consensusAlwaysSenders(registry));
  return {rows, links, newsletter_consensus: consensus, cited_multi: citedMulti, pending_senders: [...pendingSenders].sort(), captured_without_bulk_service: countedOnly.size, bulk_service_senders: [...signaled].sort(), discovery, fingerprint_keys: [...fingerprintKeys].sort()};
}
/** Arquivos de `_internal/` lidos como `removals` (motivo de saída de cada link). */
export const INTAKE_REMOVAL_FILES: readonly string[] = ["tmp-dedup-output.json", "tmp-filtered.json", "tmp-dates-reviewed.json",
  "dedup-intra-edition-stats.json", "01-same-fact-removed.json", "02-caps-removed.json"];
function json(path: string): unknown { return JSON.parse(readFileSync(path, "utf8")); }
/** #14615: funil do Stage 1 para o Status do resumo do gate 4; ausente/ilegível vira aviso, nunca erro. */
export function readConsensusFunnel(path: string): ConsensusFunnel {
  if (!existsSync(path)) return {status: "missing"};
  try {
    const items = (json(path) as {items?: unknown} | null)?.items;
    if (!Array.isArray(items)) return {status: "invalid", detail: "sem items[]"};
    return {status: "ok", items: items as ConsensusFunnelItem[]};
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error(`[audit-newsletter-intake] WARN stage1-funnel.json ilegível: ${detail}`);
    return {status: "invalid", detail};
  }
}
function optional(path: string): unknown { return existsSync(path) ? json(path) : undefined; }
function cache(path: string): unknown {
  try { return optional(path); } catch (error) {
    console.error(`[audit-newsletter-intake] WARN cache ilegível ignorado (${basename(path)}): ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
export function appendSnapshots(path: string, edition: string, rows: unknown[]): number {
  mkdirSync(dirname(path), {recursive: true});
  const previous = existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const hashes = new Map(previous.map((r) => [r.thread_id, r.snapshot_hash]));
  let added = 0;
  for (const row of rows) {
    const hash = createHash("sha256").update(JSON.stringify(row)).digest("hex");
    const id = (row as {thread_id: string}).thread_id;
    if (hashes.get(id) === hash) continue;
    appendFileSync(path, JSON.stringify({edition, at: new Date().toISOString(), snapshot_hash: hash, ...row as object}) + "\n");
    hashes.set(id, hash); added++;
  }
  return added;
}
/**
 * Validates the whole batch BEFORE writing; the registry file is only replaced
 * by an atomic rename of an already-validated document. `offered` = senders the
 * gate offered: rejections outside it are skipped (never written to the seed).
 */
export function applyDecisions(path: string, batch: Record<string, SenderDecision>, offered?: Set<string>, localPath?: string, signaled: Set<string> = new Set()): {applied: number; skipped_rejections: number; local_rejections?: number} {
  const registry = loadSenderRegistry(path);
  // #16649: leitura estrita na escrita, para nunca sobrescrever um arquivo local corrompido.
  const local: SenderRegistry = localPath && existsSync(localPath) ? loadSenderRegistry(localPath) : {version: 1, senders: {}};
  if (!batch || typeof batch !== "object" || Array.isArray(batch) || !Object.keys(batch).length) throw new Error("Lote de decisões vazio/inválido");
  const next: SenderRegistry = {version: 1, senders: {...registry.senders}};
  const nextLocal: SenderRegistry = {version: 1, senders: {...local.senders}};
  let applied = 0; let skipped = 0; let localRejections = 0; let seedChanged = false; let localChanged = false;
  for (const [index, [sender, decision]] of Object.entries(batch).entries()) {
    const key = senderKey(sender);
    validateSenderDecision(key, decision);
    if (decision.status === "rejeitado" && !offered?.has(key)) { skipped++; continue; }
    // #16649: sem o sinal pode ser pessoa física; quem monta o lote tem que dizer. Sem o endereço na mensagem.
    if (decision.status === "rejeitado" && decision.pessoa_fisica === undefined && !signaled.has(key)) {
      throw new Error(`Rejeição sem sinal de envio em massa exige "pessoa_fisica": true ou false (entrada ${index + 1} do lote); nada foi gravado`);
    }
    if (isLocalOnlyDecision(key, decision)) {
      if (!localPath) throw new Error("Rejeição de pessoa física sem caminho do registro local; nada foi gravado");
      nextLocal.senders[key] = decision; localChanged = true;
      if (Object.hasOwn(next.senders, key)) { delete next.senders[key]; seedChanged = true; }
      applied++; localRejections++; continue;
    }
    if (Object.hasOwn(nextLocal.senders, key)) { delete nextLocal.senders[key]; localChanged = true; }
    seedChanged = true;
    // #13885: nova decisão sem o campo preserva a marca de consenso já gravada.
    const prevFlag = next.senders[key]?.consensus_ai_always;
    next.senders[key] = decision.consensus_ai_always === undefined && prevFlag !== undefined
      ? {...decision, consensus_ai_always: prevFlag} : decision;
    applied++;
  }
  validateSenderRegistry(next);
  validateSenderRegistry(nextLocal);
  // Local primeiro: se a 2ª escrita falhar, a rejeição não se perde.
  if (localChanged && localPath) { mkdirSync(dirname(localPath), {recursive: true}); writeRegistry(localPath, nextLocal); }
  if (seedChanged) writeRegistry(path, next);
  return {applied, skipped_rejections: skipped, ...(localRejections ? {local_rejections: localRejections} : {})};
}
function writeRegistry(path: string, registry: SenderRegistry): void {
  const tmp = path + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(registry, null, 2) + "\n");
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, {force: true});
    throw new Error(`Falha ao gravar o registro; registro preservado: ${error instanceof Error ? error.message : String(error)}`);
  }
}
/** Latest event per scope (#12188 item 9): the manifest is append-only. */
export function latestManifestEvents(manifestPath: string): FetchManifestEvent[] {
  if (!existsSync(manifestPath)) return [];
  const events = readFileSync(manifestPath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as FetchManifestEvent);
  return [...new Map(events.map((e) => [e.scope ?? e.query ?? "", e])).values()];
}
/**
 * #12516: total no inbox (último evento por escopo) × total registrado.
 * `captured-newsletters.json` ACUMULA threads de rodadas anteriores
 * (`mergeCaptured` mantém as antigas), então o excesso no registro não é perda:
 * só um id esperado ausente do registro é. A contagem "registrado" é restrita
 * ao conjunto do último evento, para o número do aviso ser comparável.
 */
export function captureCountWarning(events: FetchManifestEvent[], recordedIds: Iterable<string>): string | null {
  const expected = new Set(events.flatMap((e) => e.thread_ids ?? []));
  const recorded = new Set(recordedIds);
  const present = [...expected].filter((id) => recorded.has(id)).length;
  return present === expected.size ? null : `total no inbox na janela (${expected.size}) != total registrado (${present})`;
}
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
/**
 * #12188 P3: registro dentro do repo vai RELATIVO (`seed/newsletter-senders.json`),
 * para o invariante recomputar contra o seed local em qualquer máquina — o path
 * absoluto gravado numa máquina não existe na outra (data/ sincroniza por Google Drive).
 */
export function portableRegistryPath(path: string, root = REPO_ROOT): string {
  const rel = relative(root, path);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel.replace(/\\/g, "/") : path;
}
export type DiscoveryFileStatus = "ok" | "ausente" | "ilegível";
export function readDiscovered(path: string): {threads: DiscoveredThread[]; status: DiscoveryFileStatus} {
  if (!existsSync(path)) return {threads: [], status: "ausente"};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    return Array.isArray(parsed) ? {threads: parsed as DiscoveredThread[], status: "ok"} : {threads: [], status: "ilegível"};
  } catch { return {threads: [], status: "ilegível"}; }
}
/**
 * #12188 itens 6-8: descoberta que não varreu tudo nunca vira "0 encontradas".
 * `events` = último evento por escopo do manifesto da descoberta.
 */
export function discoveryWarnings(events: FetchManifestEvent[], fileStatus: DiscoveryFileStatus): string[] {
  const out: string[] = [];
  if (!events.length) out.push("Descoberta indisponível: manifesto ausente (discovered-newsletters.json.fetch.jsonl)");
  for (const event of events) {
    if (event.failed) out.push(`Descoberta de remetentes novos falhou: ${event.error}`);
    if (event.capped) out.push("Descoberta atingiu o teto de threads com mais resultados na busca — remetentes novos podem ter ficado de fora");
  }
  const unread = events.flatMap((e) => (e.outcomes ?? []).filter((o) => o.outcome === "falhou")).length;
  if (unread) out.push(`${unread} thread(s) da descoberta não foram lidas (falha ao ler metadados)`);
  if (fileStatus === "ilegível") out.push("Descoberta indisponível: arquivo ilegível (discovered-newsletters.json)");
  else if (fileStatus === "ausente" && events.some((e) => !e.failed)) out.push("Descoberta indisponível: arquivo ausente (discovered-newsletters.json)");
  return out;
}
/** Motivos de enrich que contam como "tentou ler a URL e falhou". */
const ENRICH_FAILURE_REASONS = new Set(["fetch_failed", "no_metadata_found"]);
/**
 * #12188 item 1: falhas de leitura registradas. Duas fontes, ambas em `_internal/`:
 * - `newsletter-unscored.enrich.json` — stdout do `enrich-inbox-articles.ts`
 *   (`outcomes[]` com `enriched: false` e `reason`);
 * - `newsletter-fetch-failures.json` — `[{url, reason}]` gravado no gate quando
 *   o scorer não conseguiu ler a URL (paywall, 403, challenge).
 */
export function readFetchFailures(internal: string): Map<string, string> {
  const out = new Map<string, string>();
  const enrich = cache(resolve(internal, "newsletter-unscored.enrich.json")) as {outcomes?: Array<{url?: unknown; enriched?: unknown; reason?: unknown}>} | undefined;
  for (const o of Array.isArray(enrich?.outcomes) ? enrich.outcomes : []) {
    if (typeof o?.url === "string" && o.enriched === false && typeof o.reason === "string" && ENRICH_FAILURE_REASONS.has(o.reason)) out.set(urlKey(o.url), `enrich: ${o.reason}`);
  }
  const manual = cache(resolve(internal, "newsletter-fetch-failures.json"));
  for (const f of Array.isArray(manual) ? manual : []) {
    const entry = f as {url?: unknown; reason?: unknown};
    if (typeof entry?.url === "string" && typeof entry.reason === "string" && entry.reason.trim()) out.set(urlKey(entry.url), entry.reason.trim());
  }
  return out;
}
export function main(argv = process.argv.slice(2)): void {
  const {values, flags} = parseArgs(argv);
  const dataDir = resolve(values["data-dir"] ?? "data");
  const registryPath = resolve(values.registry ?? "seed/newsletter-senders.json");
  const localRegistryPath = resolve(values["local-registry"] ?? `${dataDir}/${LOCAL_SENDER_REGISTRY_FILE}`);
  // #16255: sem isto, `--edition-dir` sozinho caía na listagem do ledger e saía com 0 sem auditar.
  if (flags.has("edition-dir") || values["edition-dir"] === "") throw new Error("--edition-dir foi passado sem valor");
  if (values["edition-dir"] && !values.edition) {
    const name = basename(resolve(values["edition-dir"]));
    if (!/^\d{6}$/.test(name)) throw new Error("--edition-dir sem --edition: a pasta não se chama AAMMDD; passe --edition AAMMDD");
    values.edition = name;
  }
  const editionDirOf = (edition: string) => resolve(values["edition-dir"] ?? `${dataDir}/editions/${edition}`);
  if (values.decisions) {
    let offered: Set<string> | undefined;
    let signaled: Set<string> | undefined;
    if (values.edition) {
      const report = optional(resolve(editionDirOf(values.edition), "_internal/newsletter-link-scores.json")) as {pending_senders?: string[]; bulk_service_senders?: string[]} | undefined;
      signaled = new Set((report?.bulk_service_senders ?? []).map(senderKey));
      offered = new Set((report?.pending_senders ?? []).map(senderKey));
    }
    const outcome = applyDecisions(registryPath, json(values.decisions) as Record<string, SenderDecision>, offered, localRegistryPath, signaled);
    if (outcome.skipped_rejections) console.error(`[audit-newsletter-intake] ${outcome.skipped_rejections} rejeição(ões) de remetente não oferecido no gate ficaram fora do seed (#12188, privacidade)`);
    if (outcome.local_rejections) console.error(`[audit-newsletter-intake] ${outcome.local_rejections} rejeição(ões) de pessoa física gravada(s) só em ${localRegistryPath}, fora do git (#16649)`);
    console.log(JSON.stringify(outcome));
    return;
  }
  if (!values.edition) {
    const ledger = resolve(dataDir, "newsletter-intake");
    const entries = existsSync(ledger) ? readdirSync(ledger).filter((f) => /^\d{6}\.jsonl$/.test(f)).sort().flatMap((f) => {
      const edition = basename(f, ".jsonl");
      if (values.from && edition < values.from || values.to && edition > values.to) return [];
      return readFileSync(resolve(ledger, f), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    }).filter((r) => !values.sender || senderKey(r.remetente) === senderKey(values.sender)) : [];
    console.log(JSON.stringify(entries, null, 2)); return;
  }
  if (!/^\d{6}$/.test(values.edition)) throw new Error("--edition deve ser AAMMDD");
  const editionDir = editionDirOf(values.edition);
  const internal = resolve(editionDir, "_internal");
  mkdirSync(internal, {recursive: true});
  const capturedPath = resolve(internal, "captured-newsletters.json");
  const threads = (optional(capturedPath) ?? []) as IntakeThread[];
  if (!Array.isArray(threads)) throw new Error("captured-newsletters deve ser array");
  const discoveredRead = readDiscovered(resolve(internal, "discovered-newsletters.json"));
  const scores = ["tmp-allscored.json", "tmp-scored.json", "newsletter-extra-scores.json", "01-approved.json"].map((f) => optional(resolve(internal, f)));
  // #12593: "pool" = o que foi de fato distribuído ao scoring (`tmp-scoring-pool.json`, pós dedup/data/cap),
  // não o bruto pré-dedup. Com o bruto, ~500 links removidos por dedup/data contavam como "no pool sem score"
  // e bloqueavam o sentinel em toda edição. Edição sem o pool de scoring (anterior ao #2496) cai no bruto.
  const rawPool = optional(resolve(internal, "tmp-articles-raw.json"));
  const pool = optional(resolve(internal, "tmp-scoring-pool.json")) ?? rawPool;
  const metadata = ["tmp-dates-reviewed.json", "captured-newsletter-articles.json"].map((f) => optional(resolve(internal, f)));
  // O bruto segue como fonte de título/metadado dos links que saíram antes do scoring.
  if (pool !== rawPool) metadata.push(rawPool);
  metadata.push(cache(resolve(internal, "newsletter-link-scores.json")), cache(resolve(internal, "newsletter-unscored.json")),
    // #15913: títulos buscados por resolve-consensus-titles.ts (o scorer-chunk não lê URL em headless).
    cache(resolve(internal, "newsletter-resolved-titles.json")));
  const reviewedPath = resolve(editionDir, "02-reviewed.md");
  const final = existsSync(reviewedPath) ? reviewedEntries(readFileSync(reviewedPath, "utf8")) : optional(resolve(internal, "01-approved.json"));
  const config = optional(resolve("platform.config.json")) as {newsletter_auto_capture?: {always_consider_senders?: string[]; bulk_service_domains?: string[]}} | undefined;
  const bulkDomains = Array.isArray(config?.newsletter_auto_capture?.bulk_service_domains) ? config.newsletter_auto_capture.bulk_service_domains : DEFAULT_BULK_SERVICE_DOMAINS;
  const captureEvents = latestManifestEvents(resolve(internal, "captured-newsletters.json.fetch.jsonl"));
  const failedThreads = captureEvents.flatMap((e) => (e.outcomes ?? []).filter((o) => o.outcome === "falhou").map((o) => ({thread_id: o.thread_id, error: o.error})));
  const fetchFailures = readFetchFailures(internal);
  const registryWarnings: string[] = [];
  const registry = withLocalRejections(loadSenderRegistry(registryPath), localRegistryPath, (m) => { registryWarnings.push(m); console.error(`[audit-newsletter-intake] WARN ${m}`); });
  const result = buildIntake(threads, registry, scores, pool, final, config?.newsletter_auto_capture?.always_consider_senders, metadata,
    {discovered: discoveredRead.threads, bulkDomains, failedThreads, fetchFailures,
      // #14916: 02-caps-removed.json (= CAPS_REMOVED_FILE de lib/apply-stage2-caps.ts) traz o motivo
      // dos cortes do Stage 2 (radar-cap, model-card, domain-limit, global-cap...).
      removals: [...INTAKE_REMOVAL_FILES]
        .flatMap((f) => { const data = optional(resolve(internal, f)) as {removed?: unknown} | undefined;
          return collectItems(Array.isArray(data) ? data : data?.removed); })});
  // #12188 item 3: depois do buildIntake — a impressão digital do 02-reviewed.md
  // só cobre as URLs auditadas (trocar link de Radar não-newsletter não conta).
  const fingerprint = computeIntakeFingerprint(editionDir, registryPath, result.fingerprint_keys, localRegistryPath);
  const ledger = resolve(dataDir, `newsletter-intake/${values.edition}.jsonl`);
  appendSnapshots(ledger, values.edition, result.rows);
  const warnings: string[] = [...registryWarnings];
  if (!existsSync(capturedPath)) warnings.push("Captura indisponível: captured-newsletters.json ausente");
  if (captureEvents.length) {
    for (const event of captureEvents) if (event.failed) warnings.push(`capture_failed: ${event.error}`);
    const countWarning = captureCountWarning(captureEvents, result.rows.map((r) => r.thread_id));
    if (countWarning) warnings.push(countWarning);
  } else warnings.push("Total no inbox na janela indisponível: manifesto da captura ausente");
  warnings.push(...discoveryWarnings(latestManifestEvents(resolve(internal, "discovered-newsletters.json.fetch.jsonl")), discoveredRead.status));
  if (result.discovery.aprovados_fora_da_captura) warnings.push(`${result.discovery.aprovados_fora_da_captura} thread(s) de remetente aprovado achada(s) só pela descoberta — re-rodar a captura por remetente`);
  if (existsSync(resolve(internal, ".capture-newsletter-failed.json"))) warnings.push("capture_failed: captura Gmail falhou");
  if (result.rows.some((r) => r.estado === "falhou")) warnings.push("Há newsletters com estado falhou; conferir motivos no intake");
  if (result.rows.some((r) => r.estado === "parcial")) warnings.push("Há newsletters com links que não chegaram ao pool; conferir motivos no intake");
  const pendingConsensus = result.newsletter_consensus.filter((g) => g.score === null);
  if (pendingConsensus.length) warnings.push(`${pendingConsensus.length} assunto(s) de consenso sem score real; pontuar newsletter-consensus-unscored.json (informativo, não bloqueia)`);
  const fetchFailedLinks = result.links.filter((l) => l.fetch_error && linkMissing(l));
  if (fetchFailedLinks.length) warnings.push(`${fetchFailedLinks.length} link(s) sem score/título por falha de fetch/enrich registrada (paywall, 403, challenge) — auditoria, não bloqueia`);
  const outOfPool = result.links.filter((l) => !l.fetch_error && l.in_pool === false && linkMissing(l));
  if (outOfPool.length) warnings.push(`${outOfPool.length} link(s) removido(s) antes do pool (dedup/data) sem score/título — score opcional, só auditoria`);
  // #12593: pontuado, fora da edição, só o título é placeholder — avaliado, não bloqueia.
  const scoredUntitled = result.links.filter((l) => !l.fetch_error && l.in_pool !== false && !linkMissingScore(l) && linkMissingTitle(l) && l.destino === OUT_OF_EDITION);
  if (scoredUntitled.length) warnings.push(`${scoredUntitled.length} link(s) pontuado(s) fora da edição com título placeholder — título só de auditoria, não bloqueia`);
  const missing = [...new Map(result.links.filter(linkMissing).map((l) => [urlKey(l.url), l])).values()];
  const blocking = result.links.filter(linkMissingBlocks);
  // Same input contract as scorer-chunk. Supplemental scores never change selection.
  const metadataItems = [...metadata, pool].flatMap(collectItems);
  const supplemental = missing.map((link) => ({...metadataItems.find((i) => typeof i.url === "string" && urlKey(i.url) === urlKey(link.url)), ...link, flag: "newsletter_extracted"}));
  writeFileSync(resolve(internal, "newsletter-unscored.json"), JSON.stringify({articles: supplemental, categorized: {radar: supplemental, lancamento: [], use_melhor: [], video: []}}, null, 2) + "\n");
  writeFileSync(resolve(internal, "newsletter-link-scores.json"), JSON.stringify({...result, warnings, input_fingerprint: fingerprint, registry_path: portableRegistryPath(registryPath), local_registry_path: portableRegistryPath(localRegistryPath)}, null, 2) + "\n");
  const cell = (value: unknown) => String(value).replace(/[\r\n|]/g, " ");
  const scoreCell = (l: LinkAudit) => l.score ?? (l.fetch_error ? `FALHA FETCH (${cell(l.fetch_error)})` : "PENDENTE");
  writeFileSync(resolve(internal, "newsletter-consensus-gate.md"),
    renderNewsletterConsensusSummary(result.newsletter_consensus, readConsensusFunnel(resolve(internal, "stage1-funnel.json")), joinKey).join("\n") + "\n");
  const consensusUnscored = consensusUnscoredArticles(result.newsletter_consensus, metadataItems, joinKey);
  writeFileSync(resolve(internal, "newsletter-consensus-unscored.json"), JSON.stringify({articles: consensusUnscored,
    categorized: {radar: consensusUnscored, lancamento: [], use_melhor: [], video: []}}, null, 2) + "\n");
  const report = ["## Intake de newsletters de IA", ...warnings.map((w) => `⚠️ ${w}`), "", ...renderNewsletterConsensus(result.newsletter_consensus), ...renderMultiCitedSection(result.cited_multi),
    `Remetentes novos pendentes (decidir em um lote): ${result.pending_senders.join(", ") || "nenhum"}`,
    `Descoberta: ${result.discovery.threads} thread(s) fora da captura; ${result.discovery.oferecidos.length} de serviço de envio conhecido (oferecidas acima), ${result.discovery.fora_de_servico_conhecido} sem serviço conhecido (só contagem), ${result.discovery.rejeitados} de remetente rejeitado`,
    `Captura: ${result.captured_without_bulk_service} remetente(s) sem sinal de envio em massa (só contagem)`,
    "", "| Score | Título | Newsletter | Destino | URL |", "| --- | --- | --- | --- | --- |",
    ...result.links.map((l) => `| ${scoreCell(l)} | ${cell(l.title)} | ${cell(l.newsletter)} | ${cell(l.destino)} | ${cell(l.url)} |`)];
  writeFileSync(resolve(internal, "newsletter-intake-gate.md"), report.join("\n") + "\n");
  // #14917: bloco do gate copiado literalmente para `{newsletter_intake_block}` (stage4-newsletter-blocks.ts).
  writeFileSync(resolve(internal, "newsletter-intake-gate-block.md"), renderNewsletterIntakeGateBlock({threads: result.rows.length, links: result.links.length,
    multiCitedLines: renderMultiCitedSection(result.cited_multi), pendingSenders: result.pending_senders, capturedWithoutBulk: result.captured_without_bulk_service, fullTablePath: resolve(internal, "newsletter-intake-gate.md")}).join("\n") + "\n");
  console.log(JSON.stringify({threads: result.rows.length, links: result.links.length, cited_multi: result.cited_multi.length, missing_scores: result.links.filter((l) => l.score === null).length, missing_titles: result.links.filter((l) => !l.title.trim() || l.title.startsWith("(newsletter:")).length,
    blocking_missing: blocking.length, fetch_failed: fetchFailedLinks.length, out_of_pool_missing: outOfPool.length, scored_untitled_out_of_edition: scoredUntitled.length,
    pending_senders: result.pending_senders, captured_without_bulk_service: result.captured_without_bulk_service, discovery: {...result.discovery, oferecidos: result.discovery.oferecidos.length}, warnings}));
  // #12188: só "ninguém tentou" reprova — falha de fetch registrada e link fora do pool não.
  if (flags.has("require-scores") && blocking.length) process.exitCode = 1;
}
if (isMainModule(import.meta.url)) {
  try { main(); } catch (error) { console.error(String(error)); process.exitCode = 1; }
}
