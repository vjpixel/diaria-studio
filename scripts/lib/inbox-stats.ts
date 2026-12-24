/**
 * inbox-stats.ts (#592, #609)
 *
 * Conta submissões do editor no archive da edição. Usado pela linha de
 * cobertura do `01-categorized.md` e do `02-reviewed.md`:
 *
 *   "Para esta edição, eu (o editor) enviei {X} submissões e a diar.ia.br
 *    encontrou outros {Y} artigos. Selecionamos os {Z} mais relevantes
 *    para as pessoas que assinam a newsletter."
 *
 * #11093: X conta remetentes distintos de newsletters + e-mails distintos
 * do editor; forwards com From original entram no conjunto de remetentes.
 * Total analisado = X + Y. Y permanece a contagem de links automáticos.
 */

import { existsSync, readFileSync } from "node:fs";
import { canonicalizeGmail, extractEmail } from "./canonicalize-gmail.ts";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { classifySender, parseSenderRegistry } from "./newsletter-senders.ts"; // #12188
import { CLARICE_SEED_EMAIL } from "./clarice-seed.ts";
import { pluralPtBr, coverageSelPhrase } from "./coverage-words.ts";
import { apoiaSeUrlForCampaign, APOIO_UTM_CAMPAIGN_INTRO } from "./canonical-urls.ts"; // #15715

/**
 * #2697 item 2 (self-review #2696) — antes este módulo duplicava o literal
 * `"vjpixel@gmail.com"` como constante própria (`DEFAULT_EDITOR_EMAIL`), separada
 * de `CLARICE_SEED_EMAIL` em `clarice-seed.ts`. Mesmo endereço, mesmo conceito
 * ("email pessoal do editor"), duas fontes de verdade — deriva de
 * `CLARICE_SEED_EMAIL` em vez de redeclarar o literal.
 */
const DEFAULT_EDITOR_EMAIL = CLARICE_SEED_EMAIL;

/**
 * #1864: número de LINKS que entraram pelo canal do editor (forwards diretos +
 * newsletters) — `total_editor_urls + total_newsletter_urls` do marker
 * `.marker-inject-inbox-urls.json` (escrito pelo inject-inbox-urls).
 *
 * Usado pra calcular Y ("a diar.ia.br encontrou outros Y artigos") como
 * `total_pool_links − inbox_links`. O bug do #1864: Y subtraía a contagem de
 * EMAILS (X) da contagem de LINKS (pool), misturando unidades → "diar.ia.br
 * encontrou" inflado. X conta e-mails (submissões), Y conta links — os links do
 * editor (inbox) são subtraídos do pool pra sobrar só o que a diar.ia.br descobriu.
 *
 * Retorna null se o marker ausente/sem os campos (caller faz fallback).
 */
interface InjectMarkerFields {
  total_editor_urls?: number;
  total_newsletter_urls?: number;
  total_pool_size?: number;
  newsletter_source?: string;
  captured_newsletter_count?: number;
  distinct_newsletter_senders?: number;
  editor_blocks?: number;
  newsletter_blocks?: number;
  capture_failed?: boolean;
  capture_error?: string;
}

function readInjectMarker(internalDir: string): InjectMarkerFields | null {
  const markerPath = join(internalDir, ".marker-inject-inbox-urls.json");
  if (!existsSync(markerPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(markerPath, "utf8")) as InjectMarkerFields & {
      details?: InjectMarkerFields;
    };
    return raw.details ?? raw;
  } catch {
    return null;
  }
}

export function readInboxLinkCountFromMarker(internalDir: string): number | null {
  const data = readInjectMarker(internalDir);
  if (!data) return null;
  const e = typeof data.total_editor_urls === "number" ? data.total_editor_urls : null;
  const n = typeof data.total_newsletter_urls === "number" ? data.total_newsletter_urls : null;
  if (e === null && n === null) return null;
  return (e ?? 0) + (n ?? 0);
}

/**
 * #1864: tamanho do pool BRUTO (pré-dedup/filtro) = `total_pool_size` do mesmo
 * marker. Pareado com `readInboxLinkCountFromMarker` (também pré-filtro) pra
 * computar Y = pool_bruto − inbox_links de forma STAGE-CONSISTENTE — subtrair os
 * links do editor (pré-filtro) de um total pós-filtro (totalConsidered) zerava o
 * Y (review #1882: 138 categorizados − 157 injetados = max(0,−19)=0).
 *
 * Retorna null se ausente (caller faz fallback).
 */
export function readInjectPoolSizeFromMarker(internalDir: string): number | null {
  const data = readInjectMarker(internalDir);
  if (!data || typeof data.total_pool_size !== "number") return null;
  return data.total_pool_size;
}

/**
 * Pure (#1864): Y da linha de cobertura ("a diar.ia.br encontrou outros Y artigos")
 * = nº de LINKS descobertos pela diar.ia.br (fora do canal do editor).
 *
 * Caminho preferido (STAGE-CONSISTENTE): `rawPoolSize − inboxLinks`, ambos
 * pré-filtro do marker do inject. Fallback (marker ausente): `totalConsidered −
 * editorSubmissions` (comportamento legado — mistura unidades, mas é o melhor
 * disponível sem o marker). `null` quando nenhum total é conhecido.
 */
export function computeDiariaDiscovered(opts: {
  rawPoolSize: number | null;
  inboxLinks: number | null;
  totalConsidered: number | null;
  editorSubmissions: number;
}): number | null {
  if (opts.rawPoolSize !== null && opts.inboxLinks !== null) {
    return Math.max(0, opts.rawPoolSize - opts.inboxLinks);
  }
  if (opts.totalConsidered !== null) {
    return Math.max(0, opts.totalConsidered - opts.editorSubmissions);
  }
  return null;
}

export interface CapturedNewsletterEntry { sender?: string; thread_id?: string; capture_error?: string }

/**
 * #12188: a linha de cobertura publicada só conta newsletter de IA cujo corpo
 * foi lido. Sai do conjunto: thread com `capture_error` (corpo não lido) e,
 * com `isApprovedSender`, remetente que não está aprovado no
 * `seed/newsletter-senders.json` (ex.: sender só do config, ainda pendente).
 * Entrada legada sem `sender` não é classificável e continua contando.
 */
export function countableCapturedNewsletters<T extends CapturedNewsletterEntry>(
  captured: T[],
  isApprovedSender?: (sender: string) => boolean,
): T[] {
  return captured.filter((e) => !e.capture_error && (!isApprovedSender || !e.sender || isApprovedSender(e.sender)));
}

/**
 * Predicado de aprovação a partir do registro versionado; ausente/inválido → null (sem filtro).
 * `DIARIA_NEWSLETTER_SENDERS_PATH` sobrepõe o path (fixtures de teste com remetentes fictícios).
 */
export function loadApprovedSenderPredicate(
  registryPath = process.env.DIARIA_NEWSLETTER_SENDERS_PATH
    ?? resolve(dirname(fileURLToPath(import.meta.url)), "../../seed/newsletter-senders.json"),
): ((sender: string) => boolean) | null {
  try {
    const registry = parseSenderRegistry(readFileSync(registryPath, "utf8"));
    return (sender) => classifySender(sender, registry).classificacao === "IA";
  } catch { return null; }
}

/** #11093: newsletters contam por endereço; e-mails do editor por identidade. */
export function countSubmissionSources(
  blocks: Array<{ from: string; iso: string; subject: string }>,
  captured: CapturedNewsletterEntry[] = [],
  editorEmail = DEFAULT_EDITOR_EMAIL,
): { editorEmails: number; newsletterSenders: number } {
  const senders = new Set<string>();
  const emails = new Set<string>();
  // #12188: thread com corpo não lido nunca conta como submissão.
  for (const [i, entry] of captured.filter((e) => !e.capture_error).entries()) {
    senders.add(entry.sender ? extractEmail(entry.sender).toLowerCase() : `legacy:${entry.thread_id ?? i}`);
  }
  for (const block of blocks) {
    if (!block.from || canonicalizeGmail(extractEmail(block.from)) === canonicalizeGmail(editorEmail)) {
      emails.add(`${block.iso}\n${block.subject}`);
    } else {
      // Forward com From original preservado participa do mesmo conjunto da captura.
      senders.add(extractEmail(block.from).toLowerCase());
    }
  }
  return { editorEmails: emails.size, newsletterSenders: senders.size };
}

function readSubmissionBlocks(path: string | readonly string[]): Array<{ from: string; iso: string; subject: string }> {
  // #16428: várias partes do arquivamento do mesmo dia contam juntas.
  if (typeof path !== "string") return path.flatMap((p) => readSubmissionBlocks(p));
  try {
    return readFileSync(path, "utf8").split(/^## /m).slice(1).map((segment) => ({
      iso: segment.split("\n")[0].trim(),
      from: segment.match(/^-\s*\*\*from:\*\*\s*(.+)$/m)?.[1].trim() ?? "",
      subject: segment.match(/^-\s*\*\*subject:\*\*\s*(.+)$/m)?.[1].trim() ?? "",
    }));
  } catch { return []; }
}

export function countEditorSubmissions(inboxArchivePath: string | readonly string[], editorEmail?: string): number {
  const counts = countSubmissionSources(readSubmissionBlocks(inboxArchivePath), [], editorEmail);
  return counts.editorEmails + counts.newsletterSenders;
}

function readCapturedNewsletters(internalDir: string): CapturedNewsletterEntry[] | null {
  try {
    const data = JSON.parse(readFileSync(join(internalDir, "captured-newsletters.json"), "utf8"));
    // #12188: só newsletter de IA (remetente aprovado) com corpo lido.
    return Array.isArray(data) ? countableCapturedNewsletters(data, loadApprovedSenderPredicate() ?? undefined) : null;
  } catch { return null; }
}

/** Shared by Stage 1 and Stage 4. Old markers use sender data when available. */
export function readSubmissionCountFromMarker(internalDir: string): number | null {
  const marker = readInjectMarker(internalDir);
  if (!marker || typeof marker.editor_blocks !== "number") return null;
  const captured = readCapturedNewsletters(internalDir);
  const newsletters = marker.distinct_newsletter_senders ?? (
    marker.newsletter_source === "captured-articles"
      ? (captured !== null
        ? countSubmissionSources([], captured).newsletterSenders
        : marker.captured_newsletter_count ?? 0)
      : marker.newsletter_blocks ?? 0
  );
  return marker.editor_blocks + (typeof newsletters === "number" ? newsletters : 0);
}

export function getTotalEditorSubmissions(
  inboxArchivePath: string | readonly string[],
  internalDir: string,
  editorEmail?: string,
): number {
  const marker = readInjectMarker(internalDir);
  if (typeof marker?.distinct_newsletter_senders === "number") {
    const count = readSubmissionCountFromMarker(internalDir);
    if (count !== null) return count;
  }
  const captured = readCapturedNewsletters(internalDir);
  if (captured !== null) {
    const counts = countSubmissionSources(readSubmissionBlocks(inboxArchivePath), captured, editorEmail);
    return counts.editorEmails + counts.newsletterSenders;
  }
  return countEditorSubmissions(inboxArchivePath, editorEmail) + (
    marker?.newsletter_source === "captured-articles" ? marker.captured_newsletter_count ?? 0 : 0
  );
}

/**
 * #3709: mesmo guard que `sync-coverage-line.ts:readCaptureFailedFromMarker`
 * (#2878) já aplica no Stage 2, agora também no Stage 1 (`apply-gate-edits.ts`,
 * ponto de chamada mais cedo no pipeline). Quando `fetch-newsletter-threads.ts`
 * (Stage 0 §0b-bis) falha por auth/rede, `newsletter_source` pode resolver pra
 * `"captured-articles"` com `captured_newsletter_count: 0` (ou cair pra
 * `"inbox-md"`), e `getTotalEditorSubmissions` compõe silenciosamente um X
 * plausível mas errado — mesmo failure mode que #2878 corrigiu no Stage 2, um
 * stage antes.
 *
 * Duplica (não importa) a lógica equivalente de `scripts/sync-coverage-line.ts`
 * pelo mesmo motivo de `readCapturedNewsletterCountFile` acima: este módulo é
 * lib, aquele é script top-level — evita import script→script.
 *
 * Retorna `{ failed: false }` quando o marker está ausente, corrompido, ou não
 * sinaliza falha — nunca inventa `failed: true` por ausência de dado.
 */
export function readCaptureFailedFromMarker(
  internalDir: string,
): { failed: boolean; error?: string } {
  const data = readInjectMarker(internalDir);
  if (!data) return { failed: false };
  if (data.capture_failed === true) {
    return { failed: true, error: data.capture_error ?? "motivo desconhecido" };
  }
  return { failed: false };
}

/**
 * #3709: mesmo texto de aviso que `sync-coverage-line.ts:renderCaptureFailedLine`
 * (#2878) — trocado por `formatCoverageLine` quando `readCaptureFailedFromMarker`
 * sinaliza falha, pra não afirmar um X que não pode confiar já no
 * `01-approved.json` (`apply-gate-edits.ts`, Stage 1).
 */
export function renderCaptureFailedLine(reason: string): string {
  return `⚠️ contagem de submissões indisponível (captura de newsletters falhou: ${reason}) — recompute após reautenticar.`;
}

// (resolveInboxArchivePath removida em #1008 — dead code, knip findings)

/**
 * Lê o email do editor (linha "from") de platform.config.json se houver
 * configuração, senão retorna o default `vjpixel@gmail.com`.
 *
 * Lê `inbox.editor_personal_email` (campo novo) — distinto de
 * `inbox.address` (que é o destino diariaeditor@gmail.com, não o sender).
 */
export function resolveEditorEmail(platformConfigPath: string): string {
  if (!existsSync(platformConfigPath)) return DEFAULT_EDITOR_EMAIL;
  try {
    const cfg = JSON.parse(readFileSync(platformConfigPath, "utf8")) as {
      inbox?: { editor_personal_email?: string };
    };
    return cfg.inbox?.editor_personal_email ?? DEFAULT_EDITOR_EMAIL;
  } catch {
    return DEFAULT_EDITOR_EMAIL;
  }
}

/**
 * Formata o bloco de boas-vindas/cobertura no formato canônico (#3461,
 * substitui o formato legado #592/#609 a partir da edição 260715 — pedido
 * explícito do editor: "salve como padrão: todas as edições devem começar
 * com esse texto").
 *
 * 4 parágrafos (separados por `\n\n`), SEM negrito — texto corrido no topo
 * da edição, não um box com borda. `[Pixel](...)` e `[considere apoiar o
 * projeto](...)` são links markdown que `processInlineLinks` converte em
 * `<a>` no render (ver `renderCoverage`, que precisa processar links, não
 * escapar texto puro).
 *
 * #701: pluralização condicional pra concordância numérica em PT-BR — antes
 * "1 artigos"/"o(s) N mais relevante(s)" caía no leitor. Caller é livre pra
 * passar `selected = 0` (caso degenerado), mas a frase fica esquisita.
 *
 * Regex em `lib/lint-checks/coverage-line-format.ts` (`COVERAGE_LINE_RE`)
 * precisa reconhecer este formato pra `checkCoverageLine`/`sync-coverage-line.ts`
 * não acusarem falso-positivo de "linha de cobertura ausente".
 */
export function formatCoverageLine(args: {
  editorSubmissions: number;
  diariaDiscovered: number;
  selected: number;
}): string {
  const total = args.editorSubmissions + args.diariaDiscovered;
  // #3731: pluralização condicional também pra "conteúdos"/"enviados"/"encontrados"
  // — o comentário #701 acima só cobria `selPhrase`; "1 conteúdos"/"1 enviados"/
  // "1 encontrados" ainda caíam no leitor quando total/editorSubmissions/
  // diariaDiscovered valiam 1.
  // 260814 (#5314): "conteúdos" no lugar de "artigos" — o total passou a
  // incluir newsletters capturadas (#1541/#3696), não só links, então
  // "artigos" era impreciso; `coverageSelPhrase` aplica a mesma troca no
  // singular pra não misturar "conteúdos"/"artigo" na mesma frase. Words
  // extraídos pra `coverage-words.ts` — este é o 3º produtor independente do
  // mesmo padrão de pluralização (#3696, #3731, #5314), ver docstring lá.
  const selPhrase = coverageSelPhrase(args.selected);
  const totalWord = pluralPtBr(total, "conteúdo", "conteúdos");
  const enviadosWord = pluralPtBr(args.editorSubmissions, "enviado", "enviados");
  const encontradosWord = pluralPtBr(args.diariaDiscovered, "encontrado", "encontrados");
  return [
    "Olá! Eu sou o [Pixel](https://www.linkedin.com/in/vjpixel/), editor desta newsletter.",
    "Todos os dias, junto com a IA da diar.ia.br, seleciono e resumo as notícias mais importantes para economizar o seu tempo.",
    `Nesta edição, a IA analisou ${total} ${totalWord} (${args.editorSubmissions} ${enviadosWord} por mim e ${args.diariaDiscovered} ${encontradosWord} automaticamente) e ${selPhrase}.`,
    `Se este trabalho faz diferença para você, [considere apoiar o projeto](${apoiaSeUrlForCampaign(APOIO_UTM_CAMPAIGN_INTRO)}).`,
  ].join("\n\n");
}
