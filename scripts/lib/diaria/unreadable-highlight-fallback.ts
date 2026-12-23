/**
 * unreadable-highlight-fallback.ts (#15131)
 *
 * Destaque cuja página não pôde ser lida não segue sozinho para o writer.
 *
 * Caso real (edição 261209): o D3 (tecnoblog) passou no `verify-accessibility`
 * do Stage 1 pelo fallback de navegador (`accessible (browser fallback)`), mas
 * o download do texto no passo 0 da Etapa 2 (`refresh-destaque-sources.ts`)
 * levou 403. Os três parágrafos saíram só do título e do resumo, o fact-check
 * ficou sem fonte e o invariante `source-not-read` só avisou (destaque é
 * warning, #12258). O Stage 1 não tinha como ver o 403: quem o vê é o download
 * da Etapa 2, por isso a regra roda ali, logo depois dele.
 *
 * Regra, por destaque com download falho (`status` != ok, ou texto abaixo de
 * `SOURCE_TEXT_MIN_WORDS`):
 *   1. **Fonte equivalente:** uma fonte adicional da MESMA história (cluster
 *      do dedup ou Aprofunde, `fact-check-extra-sources.ts`) baixada com
 *      texto inteiro vira o texto do writer. O link do destaque não muda.
 *   2. **Enviado pelo editor** (`editor_submitted`): fica onde está, com aviso
 *      no gate. Nunca descartado.
 *   3. **Próximo candidato:** o destaque sai e o primeiro candidato legível
 *      entra na mesma posição: `runners_up` na ordem do scorer, depois
 *      LANÇAMENTOS/RADAR por score. Candidato do mesmo domínio de uma fonte
 *      que falhou é pulado (no 261209 um item de pool do mesmo domínio também
 *      deu 403), assim como o de domínio que já tem 2 URLs na edição (#5735).
 *      Se o destaque que sai era o único de impacto negativo, o
 *      substituto precisa ser negativo (#3916).
 *   4. **Sem candidato:** fica, com aviso no gate.
 *
 * Mesmo assunto (#16253): candidato que trata do assunto de um destaque que
 * fica (`sameStorySignal`) é preterido pelo próximo legível; sem alternativa,
 * entra e o gate mostra o par. No caso 261223 só o TEXTO do candidato citava o
 * assunto (Voyager), por isso o planner aceita os textos já baixados.
 *
 * Paywall com só a prévia baixada (`completeness: "preview"`) fica FORA desta
 * regra: o paywall tem invariante e decisão próprios (`paywall.ts`).
 *
 * Este módulo é puro: decide. Quem aplica a troca nos dois approved e
 * re-baixa as fontes é `scripts/replace-unreadable-highlights.ts`; quem
 * mostra o aviso no gate 4 é `checkSourceNotRead` (`source-readability.ts`),
 * lendo o log `UNREADABLE_HIGHLIGHTS_LOG`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extraSourceFileName, urlKey, type ExtraSourceEntry } from "../fact-check-extra-sources.ts";
import { DEFAULT_MAX_PER_DOMAIN, editorialDomain } from "../domain-diversity.ts";
import { COMPANY_STOPWORDS_INTRA } from "../product-version-story.ts";
import { titleNamesInText } from "../story-anchor-overlap.ts";
import { findStoryTwice, type StoryItem } from "../story-twice-in-edition.ts";
import type { InvariantViolation } from "../invariant-checks/types.ts";
import { readSourceReadability, SOURCE_TEXT_MIN_WORDS } from "./source-readability.ts";

/** Log em `_internal/` com o que a regra fez em cada rodada da Etapa 2. */
export const UNREADABLE_HIGHLIGHTS_LOG = "02-unreadable-highlights.json";

/** Buckets de pool consultados depois dos `runners_up`, nesta ordem. */
export const FALLBACK_POOL_BUCKETS = ["lancamento", "radar"] as const;

/** Entrada mínima do `fact-check-sources/manifest.json` que a regra lê. */
export interface PrimarySourceStatus {
  destaque: number;
  url: string;
  status: string;
  erro?: string | null;
  completeness?: string;
  words?: number;
}

export type UnreadableAction =
  | { action: "equivalent_source"; destaque: number; url: string; reason: string; equivalent_url: string; equivalent_path: string }
  | { action: "editor_submitted_kept"; destaque: number; url: string; reason: string }
  | {
      action: "replaced";
      destaque: number;
      url: string;
      title: string;
      reason: string;
      replacement: { bucket: string; url: string; title: string; negative_required: boolean };
      /** (#16253) Sem alternativa: o substituto trata do assunto deste destaque. */
      same_story?: SameStory;
    }
  | { action: "no_candidate"; destaque: number; url: string; reason: string; negative_required: boolean };

export interface SameStory {
  destaque: number;
  url: string;
  title: string;
  signal: string;
}

type Rec = Record<string, unknown>;

function articleOf(item: unknown): Rec {
  if (!item || typeof item !== "object") return {};
  const a = (item as { article?: unknown }).article;
  return (a && typeof a === "object" ? a : item) as Rec;
}

/** URL de um item de highlight/pool (flat ou com `article`). @pure */
export function itemUrl(item: unknown): string {
  if (!item || typeof item !== "object") return "";
  const top = (item as { url?: unknown }).url;
  if (typeof top === "string" && top) return top;
  const u = articleOf(item).url;
  return typeof u === "string" ? u : "";
}

function itemTitle(item: unknown): string {
  const t = articleOf(item).title ?? (item as { title?: unknown } | null)?.title;
  return typeof t === "string" && t.trim() ? t.trim() : itemUrl(item);
}

function flagOn(item: unknown, key: string): unknown {
  if (!item || typeof item !== "object") return undefined;
  return (item as Rec)[key] ?? articleOf(item)[key];
}

/** Enviado pelo editor (inbox): `editor_submitted: true` ou `flag: "editor_submitted"`. @pure */
export function isEditorSubmitted(item: unknown): boolean {
  return flagOn(item, "editor_submitted") === true || flagOn(item, "flag") === "editor_submitted";
}

function isNegative(item: unknown): boolean {
  return flagOn(item, "negative_impact") === true;
}

/** Item rebaixado por outra regra do Stage 1 (`same_fact_demoted`, `stale_date_demoted`...). */
function isDemotedElsewhere(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const keys = [...Object.keys(item as Rec), ...Object.keys(articleOf(item))];
  return keys.some((k) => /_demoted$|^negative_promotion_excluded$/.test(k) && !!flagOn(item, k));
}

/** Host sem `www.` (comparação de domínio para pular candidato do mesmo site). @pure */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function score(item: unknown): number {
  const s = (item as { score?: unknown } | null)?.score ?? articleOf(item).score;
  return typeof s === "number" ? s : -Infinity;
}

function storyItem(item: unknown, label: string): StoryItem {
  const summary = articleOf(item).summary ?? (item as { summary?: unknown } | null)?.summary;
  return { label, url: itemUrl(item), title: itemTitle(item), ...(typeof summary === "string" ? { summary } : {}) };
}

/** Empresas (`COMPANY_STOPWORDS_INTRA`) citadas no título ou na URL. */
function companiesOf(item: StoryItem): Set<string> {
  const tokens = `${item.title} ${item.url}`.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").split(/[^a-z0-9]+/);
  return new Set(tokens.filter((t) => COMPANY_STOPWORDS_INTRA.has(t)));
}

/**
 * O candidato trata do mesmo assunto do destaque? Devolve o sinal, ou `null`.
 * (1) os sinais de mesma história da edição (`findStoryTwice`: título, resumo e
 * slug); (2) com o texto do candidato, um nome próprio do título do destaque
 * citado nele (`titleNamesInText`), exigindo também uma empresa em comum — sem
 * isso, palavra capitalizada de título ("Pro", "Finance", "API") casava
 * histórias de empresas diferentes. @pure
 */
export function sameStorySignal(highlight: unknown, candidate: unknown, candidateText?: string): string | null {
  const a = storyItem(highlight, "destaque");
  const b = storyItem(candidate, "candidato");
  const warning = findStoryTwice([a, b], []).find((w) => w.item_url === b.url);
  if (warning) return warning.signal;
  if (!candidateText) return null;
  const companies = companiesOf(b);
  if (![...companiesOf(a)].some((c) => companies.has(c))) return null;
  const names = titleNamesInText(a, candidateText);
  return names.length > 0 ? `texto cita: ${names.join(", ")}` : null;
}

/**
 * Motivo de "texto não lido" para a entrada do manifest principal, ou `null`
 * quando o texto foi lido (ou é só a prévia do paywall, fora desta regra). @pure
 */
export function unreadDownloadReason(e: PrimarySourceStatus | undefined): string | null {
  if (!e) return null;
  if (e.status !== "ok") return `download da página falhou: ${e.erro ?? e.status}`;
  if (e.completeness === "preview") return null;
  if (typeof e.words === "number" && e.words < SOURCE_TEXT_MIN_WORDS) {
    return `página baixada com ${e.words} palavras (mínimo ${SOURCE_TEXT_MIN_WORDS})`;
  }
  return null;
}

/** Fonte adicional da mesma história com texto inteiro para o destaque N. @pure */
export function findEquivalentSource(
  extras: readonly ExtraSourceEntry[],
  destaque: number,
  primaryUrl: string,
  sourcesDir: string,
): { url: string; path: string } | null {
  for (const e of extras) {
    if (e.destaque !== destaque || urlKey(e.primary_url) !== urlKey(primaryUrl)) continue;
    if (e.status !== "ok" || e.completeness === "preview") continue;
    if (typeof e.words === "number" && e.words < SOURCE_TEXT_MIN_WORDS) continue;
    return { url: e.url, path: join(sourcesDir, extraSourceFileName(e.destaque, e.k)) };
  }
  return null;
}

export interface FallbackInput {
  /** `01-approved-capped.json` (o que o writer usa): `highlights[]` e `runners_up[]`. */
  capped: unknown;
  /** `01-approved.json`: buckets de pool completos (o capped corta). */
  approved: unknown;
  manifest: readonly PrimarySourceStatus[];
  extras: readonly ExtraSourceEntry[];
  /** `_internal/fact-check-sources/`, para montar o path da fonte equivalente. */
  sourcesDir: string;
  /** URLs que já falharam nesta execução (destaques trocados em rodada anterior). */
  failedUrls?: ReadonlySet<string>;
  /** (#16253) Texto baixado dos candidatos, por `urlKey`. Sem entrada: só título, resumo e slug. */
  candidateTexts?: ReadonlyMap<string, string>;
  /** Substitutos cuja troca falhou (`candidateKey`), pulados sem marcar o domínio como falho (#15248). */
  failedSwaps?: ReadonlySet<string>;
}

/** Chave de um candidato: o bucket entra porque a mesma URL pode servir a partir de outro. @pure */
export function candidateKey(bucket: string, url: string): string {
  return `${bucket}|${urlKey(url)}`;
}

/** Buckets do capped que saem na edição (contam no limite por domínio, #5735). */
const PUBLISHED_BUCKETS = ["lancamento", "radar", "use_melhor", "video"] as const;

/**
 * Promover `url` ao slot `pos` passaria do máximo de URLs do mesmo domínio na
 * edição (#5735)? Não conta o destaque que sai nem a própria candidata. @pure
 */
function exceedsDomainCap(url: string, capped: unknown, slots: readonly unknown[], pos: number, removedUrl: string): boolean {
  const domain = editorialDomain(url);
  if (!domain) return false;
  const items = slots.filter((_, j) => j !== pos);
  for (const b of PUBLISHED_BUCKETS) items.push(...(((capped as Rec | null)?.[b] ?? []) as unknown[]));
  const skip = new Set([urlKey(url), urlKey(removedUrl)]);
  const same = new Set<string>();
  for (const it of items) {
    const u = itemUrl(it);
    if (u && !skip.has(urlKey(u)) && editorialDomain(u) === domain) same.add(urlKey(u));
  }
  return same.size >= DEFAULT_MAX_PER_DOMAIN;
}

/**
 * Decide o que fazer com cada destaque de texto não lido. Não muta nada. @pure
 */
export function planUnreadableHighlightFallback(input: FallbackInput): UnreadableAction[] {
  const highlights = (((input.capped as { highlights?: unknown[] } | null)?.highlights ?? []) as unknown[]).slice(0, 3);
  const currentUrls = highlights.map(itemUrl);
  const failedKeys = new Set([...(input.failedUrls ?? [])].map(urlKey));
  const failedHosts = new Set([...(input.failedUrls ?? [])].map(hostOf).filter(Boolean));

  const unread: Array<{ pos: number; reason: string }> = [];
  highlights.forEach((h, i) => {
    const url = currentUrls[i];
    if (!url) return;
    const entry = input.manifest.find((m) => m.destaque === i + 1 && urlKey(m.url) === urlKey(url));
    const reason = unreadDownloadReason(entry);
    if (reason) {
      unread.push({ pos: i, reason });
      failedKeys.add(urlKey(url));
      const host = hostOf(url);
      if (host) failedHosts.add(host);
    }
  });
  if (unread.length === 0) return [];

  const candidates: Array<{ bucket: string; item: unknown }> = [];
  for (const it of ((input.capped as { runners_up?: unknown[] } | null)?.runners_up ?? []) as unknown[]) {
    candidates.push({ bucket: "runners_up", item: it });
  }
  const pool: Array<{ bucket: string; item: unknown }> = [];
  for (const b of FALLBACK_POOL_BUCKETS) {
    for (const it of (((input.approved as Rec | null)?.[b] ?? []) as unknown[])) pool.push({ bucket: b, item: it });
  }
  pool.sort((a, b) => score(b.item) - score(a.item));
  candidates.push(...pool);

  // Uma passada do plano. `staying`: posições que ficam por falta de candidato.
  const planPass = (staying: ReadonlySet<number>): UnreadableAction[] => {
    const used = new Set(currentUrls.filter(Boolean).map(urlKey));
    const finalSlots: unknown[] = [...highlights];
    const out: UnreadableAction[] = [];

    // Posições que ainda vão sair: não servem de comparação de assunto (#16253).
    const leaving = new Set(
      unread
        .filter(({ pos }) => !isEditorSubmitted(highlights[pos]) && !findEquivalentSource(input.extras, pos + 1, currentUrls[pos], input.sourcesDir))
        .map((u) => u.pos)
        .filter((pos) => !staying.has(pos)),
    );
    const sameStoryOf = (item: unknown, pos: number): SameStory | undefined => {
      const text = input.candidateTexts?.get(urlKey(itemUrl(item)));
      for (const [j, other] of finalSlots.entries()) {
        if (j === pos || leaving.has(j) || !itemUrl(other)) continue;
        const signal = sameStorySignal(other, item, text);
        if (signal) return { destaque: j + 1, url: itemUrl(other), title: itemTitle(other), signal };
      }
      return undefined;
    };

    for (const { pos, reason } of unread) {
      const h = highlights[pos];
      const url = currentUrls[pos];
      const destaque = pos + 1;
      const eq = findEquivalentSource(input.extras, destaque, url, input.sourcesDir);
      if (eq) {
        out.push({ action: "equivalent_source", destaque, url, reason, equivalent_url: eq.url, equivalent_path: eq.path });
        continue;
      }
      if (isEditorSubmitted(h)) {
        out.push({ action: "editor_submitted_kept", destaque, url, reason });
        continue;
      }
      const negativeRequired = isNegative(h) && !finalSlots.some((x, j) => j !== pos && isNegative(x));
      const eligible = candidates.filter(({ bucket, item }) => {
        const u = itemUrl(item);
        if (input.failedSwaps?.has(candidateKey(bucket, u))) return false;
        if (!u || used.has(urlKey(u)) || failedKeys.has(urlKey(u))) return false;
        if (failedHosts.has(hostOf(u))) return false;
        if (isDemotedElsewhere(item)) return false;
        if (exceedsDomainCap(u, input.capped, finalSlots, pos, url)) return false;
        if (!readSourceReadability(item).readable) return false;
        if (negativeRequired && !isNegative(item)) return false;
        return true;
      });
      // #16253: o que repete o assunto de outro destaque só entra sem alternativa.
      const fresh = eligible.find(({ item }) => !sameStoryOf(item, pos));
      const pick = fresh ?? eligible[0];
      if (!pick) {
        out.push({ action: "no_candidate", destaque, url, reason, negative_required: negativeRequired });
        continue;
      }
      const sameStory = fresh ? undefined : sameStoryOf(pick.item, pos);
      leaving.delete(pos); // o substituto conta na comparação dos próximos slots
      const pickUrl = itemUrl(pick.item);
      used.add(urlKey(pickUrl));
      finalSlots[pos] = pick.item;
      out.push({
        action: "replaced",
        destaque,
        url,
        title: itemTitle(h),
        reason,
        replacement: { bucket: pick.bucket, url: pickUrl, title: itemTitle(pick.item), negative_required: negativeRequired },
        ...(sameStory ? { same_story: sameStory } : {}),
      });
    }
    return out;
  };

  // #16402: quem termina sem candidato FICA na edição e precisa valer na
  // comparação de assunto, inclusive dos slots decididos antes dele. Refaz o
  // plano até não surgir posição nova (o conjunto só cresce: no máximo 3 voltas).
  const staying = new Set<number>();
  for (;;) {
    const out = planPass(staying);
    const added = out.filter((a) => a.action === "no_candidate" && !staying.has(a.destaque - 1));
    if (added.length === 0) return out;
    for (const a of added) staying.add(a.destaque - 1);
  }
}

/** Evento gravado no log (a ação + quando). */
export type UnreadableLogEvent = UnreadableAction & { at: string };

/** Chave de dedup de evento entre execuções da Etapa 2. @pure */
export function logEventKey(e: UnreadableAction): string {
  return `${e.action}|${e.destaque}|${urlKey(e.url)}`;
}

/** Lê o log; `[]` se ausente ou ilegível. */
export function readUnreadableHighlightsLog(internalDir: string): UnreadableLogEvent[] {
  const p = join(internalDir, UNREADABLE_HIGHLIGHTS_LOG);
  if (!existsSync(p)) return [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as { events?: unknown };
    return Array.isArray(raw?.events) ? (raw.events as UnreadableLogEvent[]) : [];
  } catch {
    return [];
  }
}

/** Aviso do par com mesmo assunto (#16253). @pure */
export function sameStoryNote(destaque: number, s: SameStory): string {
  return `ATENÇÃO: D${destaque} e D${s.destaque} ("${s.title}") tratam do mesmo assunto (${s.signal}) e não havia outro candidato legível`;
}

/**
 * Linhas do aviso no gate 4, só para eventos que ainda descrevem a edição:
 * troca cujo substituto segue na mesma posição; equivalente/mantido cujo
 * destaque segue com a mesma URL (troca posterior no gate 4 apaga o aviso). @pure
 */
export function unreadableHighlightGateLines(
  events: readonly UnreadableLogEvent[],
  highlightUrls: ReadonlyArray<string | undefined>,
): string[] {
  const at = (n: number) => highlightUrls[n - 1];
  const same = (a: string | undefined, b: string) => !!a && urlKey(a) === urlKey(b);
  const lines: string[] = [];
  for (const e of events) {
    if (e.action === "replaced") {
      if (!same(at(e.destaque), e.replacement.url)) continue;
      // Troca em cadeia: volta até o destaque original (a escolha do Stage 1).
      let first = e;
      const tried: string[] = [];
      const visited = new Set<UnreadableLogEvent>([e]);
      for (;;) {
        const prev = events.find(
          (p): p is Extract<UnreadableLogEvent, { action: "replaced" }> =>
            p.action === "replaced" && !visited.has(p) && p.destaque === first.destaque && same(p.replacement.url, first.url),
        );
        if (!prev) break;
        visited.add(prev);
        tried.unshift(first.url);
        first = prev;
      }
      lines.push(
        `D${e.destaque} trocado na Etapa 2: "${first.title}" (${first.reason}) ${first.url} saiu` +
          (tried.length ? ` (também sem página lida: ${tried.join(", ")})` : "") +
          ` e "${e.replacement.title}" ` +
          `(${e.replacement.bucket}${e.replacement.negative_required ? ", impacto negativo exigido" : ""}) entrou — ` +
          `para desfazer, swap-destaque.ts` +
          // Só enquanto o par existir (um swap no gate 4 apaga o aviso).
          (e.same_story && highlightUrls.some((u) => same(u, e.same_story!.url)) ? `. ${sameStoryNote(e.destaque, e.same_story)}` : ""),
      );
    } else if (e.action === "equivalent_source") {
      if (!same(at(e.destaque), e.url)) continue;
      lines.push(`D${e.destaque} escrito com fonte equivalente ${e.equivalent_url}: a página do link ${e.url} não foi lida (${e.reason})`);
    } else if (e.action === "editor_submitted_kept") {
      if (!same(at(e.destaque), e.url)) continue;
      lines.push(`D${e.destaque} enviado pelo editor mantido sem a página lida (${e.reason}) ${e.url}`);
    } else if (e.action === "no_candidate") {
      if (!same(at(e.destaque), e.url)) continue;
      lines.push(
        `D${e.destaque} sem a página lida (${e.reason}) ${e.url} e sem candidato legível para substituir` +
          (e.negative_required ? " (era o único destaque de impacto negativo)" : ""),
      );
    }
  }
  return lines;
}

/**
 * Parte do invariante Stage 4 `source-not-read` (#15131): warning no gate com
 * o que a Etapa 2 fez com destaque de página não lida (troca, fonte
 * equivalente, mantido). Sem log ou sem evento vigente: nada.
 */
export function checkUnreadableHighlightFallback(editionDir: string): InvariantViolation[] {
  const internalDir = join(editionDir, "_internal");
  const events = readUnreadableHighlightsLog(internalDir);
  if (events.length === 0) return [];
  let approved: unknown;
  try {
    approved = JSON.parse(readFileSync(join(internalDir, "01-approved.json"), "utf8"));
  } catch {
    return [];
  }
  const urls = (((approved as { highlights?: unknown[] } | null)?.highlights ?? []) as unknown[]).slice(0, 3).map(itemUrl);
  const lines = unreadableHighlightGateLines(events, urls);
  if (lines.length === 0) return [];
  return [
    {
      rule: "source-not-read",
      message: `destaque com página não lida na Etapa 2 (#15131): ${lines.join("; ")}. Conferir antes de aprovar.`,
      source_issue: "#15131",
      severity: "warning",
      file: join(internalDir, UNREADABLE_HIGHLIGHTS_LOG),
    },
  ];
}
