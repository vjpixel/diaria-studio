#!/usr/bin/env tsx
/**
 * select-boxes-by-clicks.ts (#4626)
 *
 * Seleção AUTOMÁTICA de qual box de divulgação (`data/snippets/*.md`)
 * ocupa cada slot de rotação (1, 2, 3 — gaps D1/D2, D2/D3 e pós-último-
 * destaque) de uma edição, substituindo a escolha estática manual em
 * `platform.config.json` → `boxes_divulgacao` quando `boxes_divulgacao_auto.enabled`
 * é `true`. Decisão do editor (#4626, comentários 260805b/260806): seleção
 * 100% automática, SEM gate — a troca de box é CTA de divulgação, não
 * conteúdo editorial, mesmo racional do Stage 5 (#1326/#1694). O override do
 * editor, quando ele discordar, acontece no gate do Stage 4 editando
 * `02-reviewed.md` diretamente (mesmo mecanismo já usado pra qualquer outra
 * correção pontual do gate) — não uma tela de confirmação nova.
 *
 * **Reuso, não duplicação:** toda a lógica de MATCH (qual snippet corresponde
 * a qual box, por URL) e de SOMA de cliques (`sumClicksForUrl`) vem de
 * `box-click-report.ts` (#4354) — importada aqui, não reimplementada. Este
 * módulo adiciona só o que `box-click-report.ts` deliberadamente NÃO
 * mantém: granularidade POR EDIÇÃO (`buildSnippetHistory`, necessária pra
 * calcular tendência) e a lógica de SELEÇÃO em si (ranking + tendência +
 * anti-repetição + resolução por slot).
 *
 * **Escopo: só os slots 1/2/3 (rotação D1/D2, D2/D3, pós-último-destaque).**
 * Slot 0 (introdução) fica de fora por decisão editorial preexistente e
 * distinta (#4274: "5 slots preenchidos seria demais numa edição de leitura
 * de 5 minutos" — default `null`/opt-in raro, não um slot de rotação) — não
 * é a mesma coisa que a exceção do bloco WhatsApp (que nem é um snippet de
 * `data/snippets/`, então estruturalmente nunca poderia entrar neste
 * ranking de qualquer forma).
 *
 * **Precedência config vs. automação (decisão desta unidade, documentada no
 * PR #4626):**
 *   - `boxes_divulgacao_auto.enabled !== true` (ausente ou `false`) — a
 *     automação fica DESLIGADA por completo; `boxes_divulgacao.slot{1,2,3}`
 *     valem exatamente como hoje (comportamento 100% pré-#4626, nenhuma
 *     mudança). Este é o default quando a chave não existe — back-compat
 *     total com qualquer config/teste que não conhece esta feature.
 *   - `enabled: true` e o slot está listado em `pinned_slots` — MANUAL: o
 *     editor pinou esse slot explicitamente; o valor de
 *     `boxes_divulgacao.slot{N}` é usado tal como está, sem entrar no
 *     ranking. Desde o #16293 o pin NÃO escapa da anti-repetição: caixa que
 *     saiu na edição anterior não sai, e o slot vai para a seleção automática.
 *   - `enabled: true` e o slot NÃO está em `pinned_slots` — AUTOMÁTICO: a
 *     seleção roda (#16310: nota por retorno esperado, tempo desde a última
 *     aparição, caixa nova e prazo, ver `lib/diaria/box-score.ts`; nunca
 *     repete a box da edição imediatamente anterior) e o resultado SUBSTITUI, só em memória (nunca
 *     grava em `platform.config.json`), o valor efetivo daquele slot pra
 *     esta stitch. O painel "Caixas" do Studio continua mostrando o valor
 *     PINADO/fallback do config — o valor de fato aplicado na edição do dia
 *     fica registrado em `_internal/box-selection.json` (consumido pelo
 *     resumo do Stage 4, §4c.7 de `orchestrator-stage-4.md`).
 *   - Sem candidato elegível pro slot (dado histórico insuficiente — edição
 *     muito nova / poucas edições no histórico —, ou todos os candidatos
 *     excluídos pela anti-repetição): CEDE pro valor JÁ CONFIGURADO em
 *     `boxes_divulgacao.slot{N}` (idêntico ao comportamento pré-#4626) —
 *     nunca quebra a stitch por falta de dado. O slot sai VAZIO quando o
 *     próprio fallback é reprovado (#9155: outra audiência, mesmo evento ou
 *     mesmo arquivo de outro slot; #16293: saiu na edição anterior) —
 *     `mode: "fallback-ineligible"`, ver `checkFallbackEligibility`.
 *
 * **Regra do editor (#16293, 22/12/2026; substitui o #9217):** caixa que saiu
 * numa edição não sai em nenhum slot da seguinte, seja qual for o modo
 * (automática, fixada, agendada, fallback ou automação desligada). Vale o que
 * está no `02-reviewed.md` da edição anterior, não o `box-selection.json`
 * (`readPreviousEditionBoxes`). `boxes_fixos` não ocupam slot e ficam de fora.
 *
 * Uso standalone (debug/inspeção — a integração real acontece via import de
 * `resolveBoxesForEdition` por `scripts/stitch-newsletter.ts`):
 *   npx tsx scripts/select-boxes-by-clicks.ts --edition AAMMDD [--last N] [--destaques 2|3]
 * (#9196: sem `--destaques`, o nº de destaques vem de
 * `_internal/01-approved-capped.json` da edição — mesmo valor do stitch.)
 *
 * Exit codes: 0 = sucesso (mesmo com 0 candidatos elegíveis — informativo,
 * nunca bloqueia), 1 = `data/editions` ausente, 2 = args inválidos.
 *
 * **Origem Beehiiv/Kit (#6185):** o cache de cliques por post vem de
 * `loadUnifiedPostsCache` (`box-click-report.ts`, que por sua vez usa
 * `scripts/lib/shared/edition-cache-reader.ts`) — lê os dois backends,
 * fail-soft nos dois lados. Sem candidato Kit hoje na prática (nenhum
 * escritor de cache Kit existe ainda, ver docstring de
 * `edition-cache-reader.ts`), mas o caminho já está pronto pra quando
 * existir, sem exigir mudança neste módulo.
 */

import { descontarJanela, type CargaDesconto } from "./lib/desconto-cliques-automaticos.ts";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/cli-args.ts";
import { listEditions } from "./lib/edition-utils.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import {
  DEFAULT_LAST_N,
  extractEditionBoxUsages,
  findPostForEdition,
  formatAllZeroClicksWarning, // #16309
  readEditionBroadcastRef, // #16309
  isPostNeverEnriched, // #5153
  loadSnippets,
  loadUnifiedPostsCache, // #6185 — cache Beehiiv + Kit, fail-soft nos dois lados
  sumClicksForUrl,
  type BoxSlot,
  type PostCacheLike,
  type SnippetInfo,
} from "./box-click-report.ts";
import { DEFAULT_KIT_BROADCASTS_DIR } from "./lib/shared/edition-cache-reader.ts";
import { DEFAULT_SNIPPET_AUDIENCE, aammddToIsoDate, evaluateSnippetExpiry } from "./lib/shared/snippet-header.ts";
import { isRetrospectivaBoxBlockedForEdition, RETROSPECTIVA_BOX_FILENAME } from "./lib/shared/retrospectiva-box-window.ts"; // #16106
import {
  formatLivroBoxWarnings,
  loadCuratedBooks,
  parseRodizioLivrosConfig,
  pickRodizioBook,
  readLivroHistory,
  scanLivroBoxes,
  type LivroBoxInventory,
} from "./lib/diaria/livro-rodizio.ts"; // #16243
import {
  AUTO_CANDIDATE_CATEGORIES,
  loadBoxValueTable,
  matchThemeTerms,
  scoreCandidates,
  type BoxFactors,
  type BoxValueRow,
  type ScoreCandidate,
} from "./lib/diaria/box-score.ts"; // #16310
import { parseBoxHeaderField } from "./lib/shared/snippet-header.ts";
import { NON_BOX_SNIPPET_FILES, isNonBoxSnippet } from "./lib/shared/non-box-snippets.ts"; // #10832, #12202
import { isSnippetEligibleForDiaria, readPreviousEditionBoxes, reviewedMdReader } from "./lib/box-usage.ts"; // #16293
export {
  isSnippetEligibleForDiaria,
  ALL_BOX_SLOTS,
  readPreviousEditionBoxes,
  findPreviousEditionSnippets,
  reviewedMdReader,
  type PreviousEditionBoxes,
} from "./lib/box-usage.ts"; // #16293: movidos para lib/
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EDITIONS_DIR = resolve(ROOT, "data/editions");
const POSTS_DIR = resolve(ROOT, "data/beehiiv-cache/posts");
const SNIPPETS_DIR = resolve(ROOT, "data/snippets"); // #5227: migrado de context/snippets/
const CONFIG_PATH = resolve(ROOT, "platform.config.json");
const BOOKS_PATH = resolve(ROOT, "seed/books/livros-ia.json");
export const BOX_VALUES_PATH = resolve(ROOT, "seed/boxes/valor-por-clique.json"); // #16310

/** #4626: só slot 1/2 entram na rotação automática — ver docstring do módulo
 * pro porquê do slot 0 ficar de fora. **#6748: slot 3 removido da rotação**
 * (era `[1, 2, 3]`) — a edição sai com no máximo 2 caixas de divulgação
 * (slot1 + slot2); o slot 3 nunca mais é ranqueado, escolhido nem entra no
 * histórico/anti-repetição (`buildSnippetHistory`/`findPreviousEditionSnippets`
 * usam este mesmo conjunto por default). */
export const ROTATION_SLOTS: ReadonlySet<BoxSlot> = new Set<BoxSlot>([1, 2]);

function avg(nums: number[]): number {
  return nums.length === 0 ? 0 : nums.reduce((a, b) => a + b, 0) / nums.length;
}

// ── Audiência (#9104) ───────────────────────────────────────────────────────

/**
 * #10832: snippets em `data/snippets/` que NUNCA saem como box de divulgação,
 * em nenhum slot nem modo (pin, ranking, fallback, auto desligado). O box
 * rotativo de hubs (#5263) foi tirado da newsletter por decisão do editor
 * (revisão da 261022: "não deveria ser um box"); o arquivo pode continuar em
 * disco (gerado à mão pelo CLI `build-hub-divulgacao-box.ts`, ou sobra de
 * edição antiga) e sem este filtro voltaria a competir no ranking.
 *
 * #12202: a lista exata é só um dos sinais — `isNonBoxSnippet`
 * (`lib/shared/non-box-snippets.ts`) também recusa por padrão de nome
 * (`onboarding-N.md`, `brevo-*-intro.md`), corpo com HTML cru e
 * `runtime: false`. Re-exportada daqui por compatibilidade.
 */
export { NON_BOX_SNIPPET_FILES };

// ── Histórico por edição (pure, dado I/O injetado) ─────────────────────────

export interface SnippetEditionClicks {
  aammdd: string;
  unique_verified_clicks: number;
  verified_clicks: number;
}

export interface SnippetHistory {
  file: string;
  nome: string;
  /** Ordenado do mais ANTIGO pro mais NOVO — convenção que `computeTrend`
   * espera (janela "recente" = final do array). */
  appearances: SnippetEditionClicks[];
}

export interface BuildHistoryOpts {
  /** AAMMDD mais recentes primeiro (mesma convenção de `listEditions`). */
  aammddList: string[];
  readReviewedMd: (aammdd: string) => string | null;
  snippets: SnippetInfo[];
  findPost: (aammdd: string) => PostCacheLike | null;
  rotationSlots?: ReadonlySet<BoxSlot>;
}

/**
 * Constrói, por snippet, a série cronológica de cliques nas edições em que
 * ele de fato apareceu num slot de rotação (1/2/3). Diferente de
 * `buildBoxClickReport` (box-click-report.ts), que agrega tudo numa média —
 * aqui a granularidade por edição é preservada porque `computeTrend` precisa
 * dela.
 *
 * Uma edição SEM post Beehiiv cacheado (`findPost` retorna `null`) é
 * OMITIDA da série do snippet usado naquela edição — nunca vira uma
 * aparição com 0 cliques. Fabricar um zero aqui pareceria uma queda de
 * performance real quando na verdade é só ausência de dado (cache
 * incompleto / edição ainda não sincronizada) — mesmo tratamento
 * conservador que `buildBoxClickReport` já dá a esse caso (loga como
 * `unmatchedBoxes`, não conta como 0).
 *
 * **#5153: o mesmo vale pra post `never_enriched`** (fora da janela de 7
 * dias — `MIN_AGE_DAYS_FOR_CLICKS`, `scripts/lib/shared/ctr-config.ts` —,
 * enrichment ainda não rodou). `stats.clicks` vem `[]` nesse caso, mas isso
 * é dado AUSENTE, não zero medido — sem este guard, as edições mais RECENTES
 * (as que mais pesam na janela "recente" de `computeTrend`) entrariam como
 * aparições fabricadas de 0 cliques, derrubando artificialmente o score de
 * QUALQUER box que caísse nelas — achado ao vivo #5153, 260812.
 */
export function buildSnippetHistory(opts: BuildHistoryOpts): Map<string, SnippetHistory> {
  const rotationSlots = opts.rotationSlots ?? ROTATION_SLOTS;
  const acc = new Map<string, SnippetHistory>();
  // aammddList vem mais-recente-primeiro; percorrer invertido já popula
  // `appearances` da mais antiga pra mais nova (ordem que computeTrend espera).
  const chronological = [...opts.aammddList].reverse();
  for (const aammdd of chronological) {
    const md = opts.readReviewedMd(aammdd);
    if (!md) continue;
    const usages = extractEditionBoxUsages(md, opts.snippets).filter((u) => rotationSlots.has(u.slot));
    if (usages.length === 0) continue;
    const post = opts.findPost(aammdd);
    if (!post) continue; // sem dado de clique pra esta edição — não conta como aparição mensurável
    if (isPostNeverEnriched(post)) continue; // #5153: fora da janela de 7 dias — idem, não conta como aparição mensurável
    for (const usage of usages) {
      if (!usage.url || !usage.snippet) continue;
      const clicks = sumClicksForUrl(usage.url, post.stats?.clicks ?? []);
      const key = usage.snippet.file;
      const entry = acc.get(key) ?? { file: key, nome: usage.snippet.nome, appearances: [] as SnippetEditionClicks[] };
      entry.appearances.push({
        aammdd,
        unique_verified_clicks: clicks.unique_verified_clicks,
        verified_clicks: clicks.verified_clicks,
      });
      acc.set(key, entry);
    }
  }
  return acc;
}

// ── Tendência (critério 2) ─────────────────────────────────────────────────

export interface TrendResult {
  recentAvg: number;
  priorAvg: number;
  delta: number;
  declining: boolean;
  recentSampleSize: number;
  priorSampleSize: number;
}

/**
 * #4626 critério 2: tendência por janela comparativa — últimas `recentWindow`
 * APARIÇÕES da box (não edições no calendário, já que a box só existe nas
 * edições em que foi de fato escolhida) vs. as `priorWindow` aparições
 * imediatamente anteriores a essas. `null` quando não há aparições
 * suficientes em AMBAS as janelas pra julgar tendência (box nova, ou usada
 * só 1-2 vezes no histórico varrido) — `scoreBox` cai pro critério 1 (média
 * histórica simples) nesse caso, sem penalidade.
 */
export function computeTrend(
  appearancesOldestFirst: SnippetEditionClicks[],
  recentWindow = 3,
  priorWindow = 3,
): TrendResult | null {
  const n = appearancesOldestFirst.length;
  const recent = appearancesOldestFirst.slice(Math.max(0, n - recentWindow));
  const priorEnd = n - recentWindow;
  const prior = priorEnd > 0 ? appearancesOldestFirst.slice(Math.max(0, priorEnd - priorWindow), priorEnd) : [];
  if (recent.length === 0 || prior.length === 0) return null;
  const recentAvg = avg(recent.map((a) => a.unique_verified_clicks));
  const priorAvg = avg(prior.map((a) => a.unique_verified_clicks));
  return {
    recentAvg,
    priorAvg,
    delta: recentAvg - priorAvg,
    declining: recentAvg < priorAvg,
    recentSampleSize: recent.length,
    priorSampleSize: prior.length,
  };
}

// ── Ranking (critério 1 + 2 combinados) ────────────────────────────────────

export interface RankedBox {
  file: string;
  nome: string;
  editionsAppeared: number;
  /** Aparições com cliques lidos (base da média), no ranking por nota. */
  editionsMeasured?: number;
  avgUniqueVerifiedClicks: number;
  trend: TrendResult | null;
  /** Score final usado pra ordenar candidatos — igual à média histórica na
   * maioria dos casos; quando `trend.declining` é `true`, cai pra
   * `trend.recentAvg` (mais baixa) em vez da média histórica inflada. */
  score: number;
  /** #16310 — como a nota foi montada (ausente no ranking só por cliques). */
  factors?: BoxFactors;
}

/**
 * #4626 critério 1+2: combina o ranking por cliques (média histórica) com a
 * penalidade de tendência de queda. Uma box com média histórica alta mas em
 * queda recente tem seu score REBAIXADO pra refletir a média RECENTE (mais
 * baixa) em vez da histórica — "cede espaço" a boxes estáveis ou em alta
 * mesmo com average nominal maior, satisfazendo o critério 2 da issue
 * literalmente.
 */
export function scoreBox(history: SnippetHistory, recentWindow = 3, priorWindow = 3): RankedBox {
  const clicks = history.appearances.map((a) => a.unique_verified_clicks);
  const avgAll = avg(clicks);
  const trend = computeTrend(history.appearances, recentWindow, priorWindow);
  const score = trend && trend.declining ? trend.recentAvg : avgAll;
  return {
    file: history.file,
    nome: history.nome,
    editionsAppeared: clicks.length,
    avgUniqueVerifiedClicks: avgAll,
    trend,
    score,
  };
}

// ── Seleção por slot ────────────────────────────────────────────────────────

export type SlotNumber = 1 | 2 | 3;

export interface SlotPick {
  slot: SlotNumber;
  file: string | null;
  nome: string | null;
  score: number | null;
  trend: TrendResult | null;
  editionsAppeared: number | null;
  factors?: BoxFactors;
}

export interface SelectSlotsOpts {
  /** Pool de candidatos — qualquer ordem, `selectBoxesForSlots` ordena
   * internamente por `score` desc (tiebreak alfabético por `file`, pra
   * determinismo em teste). */
  ranked: RankedBox[];
  slotsToFill: SlotNumber[];
  /** Arquivos banidos desta edição por anti-repetição (critério 3). */
  excludeFiles: ReadonlySet<string>;
  /** Arquivos já ocupados por slots PINADOS/fixos nesta mesma edição — nunca
   * escolhidos de novo pra outro slot (duplicaria a mesma divulgação 2x). */
  alreadyAssignedFiles?: ReadonlySet<string>;
  /** #9104: chaves de evento/campanha por arquivo (`SnippetInfo.eventKeys`).
   * Um candidato que compartilha chave com um arquivo de
   * `alreadyAssignedFiles` ou com um pick anterior desta mesma chamada é
   * pulado — nunca duas caixas do mesmo evento na mesma edição (achado
   * 260930: imersão no slot 1 e a mesma imersão, outra versão, no slot 2).
   * Ausente = sem dedup por evento (comportamento pré-#9104). */
  eventKeysByFile?: ReadonlyMap<string, readonly string[]>;
  /** #9131: chaves de evento banidas desta edição por anti-repetição ENTRE
   * edições — os `eventKeys` das caixas da edição anterior. Um candidato com
   * qualquer uma delas é pulado, mesmo sendo outro ARQUIVO (ontem
   * `diaria-imersao1010.md`, hoje o workshop do mesmo evento). Ausente = só
   * o arquivo é banido (comportamento pré-#9131). */
  excludeEventKeys?: ReadonlySet<string>;
}

/**
 * Escolhe, por slot, o candidato de maior score ainda disponível — greedy
 * por ordem de `slotsToFill` (slot 1 escolhe primeiro, depois 2, depois 3;
 * caller decide a ordem, tipicamente 1→2→3 espelhando a prioridade de
 * `assignDivulgacaoGaps`). Sem candidato disponível pro slot (pool
 * esgotado ou vazio) → `file: null` (caller decide o fallback — ver
 * `resolveBoxesForEdition`).
 */
export function selectBoxesForSlots(opts: SelectSlotsOpts): SlotPick[] {
  const excluded = new Set<string>([...opts.excludeFiles, ...(opts.alreadyAssignedFiles ?? [])]);
  const pool = opts.ranked
    .filter((r) => !excluded.has(r.file))
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  const used = new Set<string>();
  const eventKeysOf = (file: string): readonly string[] => opts.eventKeysByFile?.get(file) ?? [];
  const blockedEvents = new Set<string>(opts.excludeEventKeys ?? []);
  for (const f of opts.alreadyAssignedFiles ?? []) for (const k of eventKeysOf(f)) blockedEvents.add(k);
  const picks: SlotPick[] = [];
  for (const slot of opts.slotsToFill) {
    const candidate = pool.find((r) => !used.has(r.file) && !eventKeysOf(r.file).some((k) => blockedEvents.has(k)));
    if (!candidate) {
      picks.push({ slot, file: null, nome: null, score: null, trend: null, editionsAppeared: null });
      continue;
    }
    used.add(candidate.file);
    for (const k of eventKeysOf(candidate.file)) blockedEvents.add(k);
    picks.push({
      slot,
      file: candidate.file,
      nome: candidate.nome,
      score: candidate.score,
      trend: candidate.trend,
      editionsAppeared: candidate.editionsAppeared,
      factors: candidate.factors,
    });
  }
  return picks;
}

// ── Config (boxes_divulgacao_auto) ──────────────────────────────────────────

/**
 * #14334: pin com JANELA DE DATAS — `boxes_divulgacao_auto.scheduled_pins`.
 * Ocupa o `slot` com `file` só nas edições cuja data (AAAA-MM-DD, da edição,
 * nunca do relógio) cai em `[from, until]`, inclusive. Fora da janela a
 * entrada não existe para o resolver: `boxes_divulgacao.slotN` e
 * `pinned_slots` seguem valendo como estão, sem reverter nada no config
 * depois (a armadilha do #10303/#11202: pin comum fica preso até alguém
 * despinar à mão, e entra já nas edições produzidas ANTES do dia certo).
 * `exclude_files`: caixas que não podem sair em NENHUM outro slot nas mesmas
 * edições (oferta concorrente, ex.: `clarice-divulgacao.md` com NEWS25/NEWS65
 * junto do Black Friday NEWS65).
 *
 * #15184: `slot: 0` ocupa a caixa da introdução (antes do D1), que fica fora
 * da seleção automática (#4274) — o pin com janela é o único jeito de agendar
 * o slot 0 por data sem editar `boxes_divulgacao.slot0` à mão. `files` (no
 * lugar de `file`) faz RODÍZIO diário: na edição `d`, o arquivo é
 * `files[(dias de from até d) % files.length]` — o `activeScheduledPins`
 * devolve o pin com `file` já resolvido para a data.
 */
export interface ScheduledBoxPin {
  slot: 0 | 1 | 2;
  file: string;
  /** #15184: rodízio diário (≥2 arquivos); ausente = sempre `file`. */
  rotate?: readonly string[];
  from: string;
  until: string;
  excludeFiles: readonly string[];
}

export interface BoxesDivulgacaoAutoConfig {
  enabled: boolean;
  pinnedSlots: ReadonlySet<SlotNumber>;
  recentWindow: number;
  priorWindow: number;
  lastN: number;
  /** #14334 — ausente = nenhum pin com janela. */
  scheduledPins?: readonly ScheduledBoxPin[];
  /** #16243 — rodízio de livros: decide QUAL livro concorre (#16310);
   * ausente = desligado (cada box de livro concorre sozinho). Só vale com
   * pelo menos `minBoxes` livros da curadoria com box válido. */
  rodizioLivros?: { minBoxes: number };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * #14334: valida `scheduled_pins` cru do config. Entrada malformada (slot fora
 * de 0/1/2, arquivo vazio, data fora de AAAA-MM-DD, `from` > `until`) é
 * descartada com warn — nunca lança, nunca pina por engano. #15184: `files`
 * (lista não vazia de nomes) vence `file`; com 1 arquivo só vira `file` comum.
 */
export function parseScheduledPins(raw: unknown): ScheduledBoxPin[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduledBoxPin[] = [];
  for (const e of raw) {
    const o = (e ?? {}) as Record<string, unknown>;
    const slot = o.slot;
    const files = Array.isArray(o.files)
      ? o.files.filter((f): f is string => typeof f === "string").map((f) => f.trim())
      : null;
    const filesValid = files === null || (files.length > 0 && files.every((f) => f.length > 0));
    const file = files && files.length > 0 ? files[0] : typeof o.file === "string" ? o.file.trim() : "";
    const from = typeof o.from === "string" ? o.from : "";
    const until = typeof o.until === "string" ? o.until : "";
    if ((slot !== 0 && slot !== 1 && slot !== 2) || !filesValid || !file || !ISO_DATE_RE.test(from) || !ISO_DATE_RE.test(until) || from > until) {
      process.stderr.write(`[select-boxes-by-clicks] warn — scheduled_pins: entrada inválida ignorada: ${JSON.stringify(e)} (#14334)\n`);
      continue;
    }
    const own = new Set(files ?? [file]);
    const excludeFiles = Array.isArray(o.exclude_files)
      ? o.exclude_files.filter((f): f is string => typeof f === "string" && f.length > 0 && !own.has(f))
      : [];
    const rotate = files && new Set(files).size > 1 ? files : null;
    out.push(rotate ? { slot, file, rotate, from, until, excludeFiles } : { slot, file, from, until, excludeFiles });
  }
  return out;
}

/** #15184: dias inteiros de `fromIso` até `toIso` (AAAA-MM-DD, UTC). */
function daysBetweenIso(fromIso: string, toIso: string): number {
  const [fy, fm, fd] = fromIso.split("-").map(Number);
  const [ty, tm, td] = toIso.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

/**
 * #14334: pins com janela que valem na edição `editionIsoDate`. Sem data de
 * edição → nenhum (sem data não há como provar que está na janela). Dois pins
 * no mesmo slot na mesma data → vence o primeiro da lista, com warn.
 * #15184: pin com `rotate` sai com `file` resolvido para a data da edição.
 */
export function activeScheduledPins(
  pins: readonly ScheduledBoxPin[] | undefined,
  editionIsoDate: string | null,
): Map<0 | 1 | 2, ScheduledBoxPin> {
  const active = new Map<0 | 1 | 2, ScheduledBoxPin>();
  if (!pins || !editionIsoDate) return active;
  for (const p of pins) {
    if (editionIsoDate < p.from || editionIsoDate > p.until) continue;
    if (active.has(p.slot)) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — scheduled_pins: slot ${p.slot} já tem pin ativo em ${editionIsoDate}; \`${p.file}\` ignorado (#14334)\n`,
      );
      continue;
    }
    const rotate = p.rotate;
    active.set(
      p.slot,
      rotate && rotate.length > 0 ? { ...p, file: rotate[daysBetweenIso(p.from, editionIsoDate) % rotate.length] } : p,
    );
  }
  return active;
}

const DEFAULT_AUTO_CONFIG: BoxesDivulgacaoAutoConfig = {
  enabled: false,
  pinnedSlots: new Set(),
  recentWindow: 3,
  priorWindow: 3,
  lastN: DEFAULT_LAST_N,
};

/**
 * Lê `platform.config.json` → `boxes_divulgacao_auto`. Ausente/corrompido/
 * malformado → `enabled: false` (automação DESLIGADA) — back-compat total,
 * nunca lança. `pinned_slots` filtra qualquer valor fora de 1/2/3 (defensivo
 * — slot 0 nunca é pinável aqui, não faz parte desta feature).
 */
export function loadBoxesDivulgacaoAutoConfig(configPath: string = CONFIG_PATH): BoxesDivulgacaoAutoConfig {
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const cfg = raw?.boxes_divulgacao_auto;
    if (!cfg || typeof cfg !== "object") return DEFAULT_AUTO_CONFIG;
    const pinnedRaw = Array.isArray(cfg.pinned_slots) ? cfg.pinned_slots : [];
    const pinnedSlots = new Set<SlotNumber>(
      pinnedRaw.filter((n: unknown): n is SlotNumber => n === 1 || n === 2 || n === 3),
    );
    const recentWindow = Number.isFinite(cfg.recent_window) && cfg.recent_window > 0 ? cfg.recent_window : 3;
    const priorWindow = Number.isFinite(cfg.prior_window) && cfg.prior_window > 0 ? cfg.prior_window : 3;
    const lastN = Number.isFinite(cfg.last_n) && cfg.last_n > 0 ? cfg.last_n : DEFAULT_LAST_N;
    const scheduledPins = parseScheduledPins(cfg.scheduled_pins);
    const rodizio = parseRodizioLivrosConfig(cfg.rodizio_livros);
    if (rodizio === "invalid") {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — rodizio_livros sem min_boxes inteiro > 0; rodízio de livros desligado (#16243)\n`,
      );
    }
    const rodizioLivros = rodizio === "invalid" || rodizio === null ? undefined : rodizio;
    return { enabled: cfg.enabled === true, pinnedSlots, recentWindow, priorWindow, lastN, scheduledPins, rodizioLivros };
  } catch {
    return DEFAULT_AUTO_CONFIG;
  }
}

// ── Resolução end-to-end pra uma edição (impuro — disco) ────────────────────

/** Shape mínimo compatível com `BoxesDivulgacaoConfig` de stitch-newsletter.ts
 * — declarado localmente (em vez de importado) pra não criar dependência
 * circular entre os dois módulos (stitch-newsletter.ts importa deste
 * arquivo). Estruturalmente idêntico, TS aceita um no lugar do outro. */
export interface BoxesDivulgacaoConfigLike {
  slot0?: string | null;
  slot1: string | null;
  slot2: string | null;
  slot3?: string | null;
}

export interface ResolvedBoxes {
  slot0: string | null;
  slot1: string | null;
  slot2: string | null;
  slot3: string | null;
}

export interface SlotSelectionRecord {
  slot: SlotNumber;
  /** `manual`: trocado pós-stitch por `scripts/apply-box-slot.ts` (#8990).
   * `scheduled-pin` (#14334): ocupado por um pin com janela de datas
   * (`boxes_divulgacao_auto.scheduled_pins`) — o arquivo NÃO vem de
   * `boxes_divulgacao.slotN`, então não é drift de config. */
  mode:
    | "disabled"
    | "pinned"
    | "auto"
    | "fallback-no-candidates"
    | "fallback-ineligible"
    | "manual"
    | "scheduled-pin"
    /** Modos do #16243 antes do #16310 (só em `box-selection.json` antigo). */
    | "rodizio-livros"
    | "retrospectiva-slot1";
  file: string | null;
  /** #9155: só em `mode: "fallback-ineligible"` — o arquivo de
   * `boxes_divulgacao.slotN` que seria usado como fallback e foi recusado
   * (o slot sai VAZIO, `file: null`), e o motivo da recusa. #10174: também
   * em `auto` (pin vencido ou repetido substituído pela seleção automática) e
   * em `disabled` (automação desligada → slot vazio), com `rejectReason`
   * `"expirado"` ou `"repetida"` (#16293). */
  rejectedFile?: string;
  rejectReason?: FallbackRejectReason;
  nome: string | null;
  score: number | null;
  trend: TrendResult | null;
  editionsAppeared: number | null;
  /** #6031: indica se o snippet selecionado é sazonal (oferta de alta pull). */
  seasonal: boolean | null;
  /** #16310: fatores da nota e próximas da fila (slot automático). */
  factors?: BoxFactors;
  queue?: { file: string; score: number }[];
  /** #16293: pins que saíram desta edição por repetirem a anterior (resumo do
   * gate 4). O do slot 0, que não tem registro próprio, vai no 1º registro. */
  replacedPins?: ReplacedPin[];
}

export interface ReplacedPin {
  slot: 0 | 1 | 2;
  file: string;
  kind: "fixo" | "agendado";
  reason: "repetida";
}

/** #9155: por que o arquivo de fallback de um slot foi recusado. #10174:
 * `expirado` — `expires:` do header anterior à data da edição. #16293:
 * `repetida` — a caixa (ou o evento dela) saiu na edição anterior. */
export type FallbackRejectReason = "audiencia" | "duplicado" | "evento" | "expirado" | "repetida";

/**
 * #10174: `true` se o snippet `file` declara `expires:` anterior à data da
 * edição (`editionIsoDate`, `AAAA-MM-DD`). Sem data de edição, arquivo fora
 * de `snippets`, sem `expires:` ou `expires:` malformado → `false` (o
 * invariante `box-divulgacao-expiry` do Stage 2/4 avisa do malformado; aqui
 * a caixa nunca some por erro de digitação).
 */
export function isSnippetExpiredForEdition(
  file: string | null | undefined,
  snippetByFile: ReadonlyMap<string, SnippetInfo>,
  editionIsoDate: string | null,
): boolean {
  if (!file || !editionIsoDate) return false;
  // #16106: a caixa da Retrospectiva nunca sai depois do dia 15, com ou sem
  // pin e qualquer que seja o `expires:` do header.
  if (isRetrospectivaBoxBlockedForEdition(file, editionIsoDate)) return true;
  return evaluateSnippetExpiry(snippetByFile.get(file)?.expires, editionIsoDate).status === "expired";
}

/**
 * #9155: aplica ao arquivo de FALLBACK de um slot (o `boxes_divulgacao.slotN`
 * do config, usado quando não sobra candidato auto) os MESMOS filtros que o
 * #9104 aplica aos candidatos do ranking — antes o fallback passava direto e
 * reintroduzia exatamente o que o #9104 impede (caixa `utm_source=clarice`,
 * ou duas caixas do mesmo evento na mesma edição). `null` = elegível.
 *
 * - `audiencia`: snippet conhecido de outra audiência (`isSnippetEligibleForDiaria`).
 * - `duplicado`: o mesmo arquivo já ocupa outro slot desta edição.
 * - `evento`: compartilha chave de evento com um arquivo já atribuído.
 * - `expirado` (#10174): `expires:` anterior à data da edição (`editionIsoDate`).
 * - `repetida` (#16293): o arquivo saiu na edição anterior, ou compartilha
 *   chave de evento com uma caixa que saiu nela.
 *
 * Arquivo que não existe em `snippets` (config apontando pra nome ausente,
 * fixture) não é julgado por audiência/evento — sem dado pra decidir, segue
 * o comportamento de sempre (o stitch já trata arquivo ausente à parte).
 */
export function checkFallbackEligibility(opts: {
  file: string;
  snippetByFile: ReadonlyMap<string, SnippetInfo>;
  assignedFiles: ReadonlySet<string>;
  /** #10174: data da edição (`AAAA-MM-DD`); ausente = sem checagem de validade. */
  editionIsoDate?: string | null;
  /** #16293: caixas que saíram na edição anterior. */
  previousFiles?: ReadonlySet<string>;
  previousEventKeys?: ReadonlySet<string>;
}): FallbackRejectReason | null {
  const snippet = opts.snippetByFile.get(opts.file);
  if (isSnippetExpiredForEdition(opts.file, opts.snippetByFile, opts.editionIsoDate ?? null)) return "expirado";
  if (snippet && !isSnippetEligibleForDiaria(snippet)) return "audiencia";
  const keys = snippet?.eventKeys ?? [];
  if (opts.previousFiles?.has(opts.file) || keys.some((k) => opts.previousEventKeys?.has(k))) return "repetida";
  if (opts.assignedFiles.has(opts.file)) return "duplicado";
  if (keys.length > 0) {
    for (const other of opts.assignedFiles) {
      const otherKeys = opts.snippetByFile.get(other)?.eventKeys ?? [];
      if (otherKeys.some((k) => keys.includes(k))) return "evento";
    }
  }
  return null;
}

export interface ResolveBoxesOpts {
  aammdd: string;
  boxesCfg: BoxesDivulgacaoConfigLike;
  autoCfg?: BoxesDivulgacaoAutoConfig;
  editionsDir?: string;
  postsDir?: string;
  /** #6185 — dir do cache Kit (`data/kit-cache/broadcasts/`), fail-soft
   * (ausente vira `[]`). Só usado quando a automação está `enabled`. */
  kitBroadcastsDir?: string;
  snippetsDir?: string;
  /** #16243 — curadoria de livros (default `seed/books/livros-ia.json`). */
  booksPath?: string;
  /** #16310 — tabela de valor por clique (default `BOX_VALUES_PATH`). */
  valuesPath?: string;
  /** #16310 — arquivos que nunca concorrem (caixas fixas, do Núcleo e da
   * mensal); default lido de `platform.config.json`. */
  reservedFiles?: ReadonlySet<string>;
  /**
   * #9175 — nº de destaques da edição (2 ou 3). O slot 2 só é renderizado
   * com D3 (`stitchNewsletter`), então numa edição de 2 destaques ele é
   * INATIVO: sai como `disabled`/vazio, não entra no ranking, não bloqueia o
   * fallback do slot 1 (`duplicado`/`evento`) e não emite warn. Qualquer
   * valor ≠ 3 desativa o slot 2 (espelha o `d3Path` do stitch). Omitido =
   * 3 (comportamento de sempre).
   */
  destaqueCount?: number;
  /** #17332: teste injeta; default = artefato em `data/`. */
  desconto?: CargaDesconto;
}

export interface ResolveBoxesResult {
  effective: ResolvedBoxes;
  selection: SlotSelectionRecord[];
}

const SLOT_KEY: Record<SlotNumber, "slot1" | "slot2" | "slot3"> = { 1: "slot1", 2: "slot2", 3: "slot3" };

/** #16310: caixas reservadas a outro lugar (fixas, do Núcleo, da mensal). */
export function readReservedBoxFiles(configPath: string = CONFIG_PATH): Set<string> {
  const out = new Set<string>();
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const values = [
      ...Object.values(raw.boxes_fixos ?? {}),
      ...Object.values(raw.boxes_divulgacao_patronos ?? {}),
      raw.monthly_produto_box?.snippet,
      raw.monthly_segundo_box?.snippet,
      raw.monthly_segundo_box?.fallback,
    ];
    for (const v of values) if (typeof v === "string" && v.endsWith(".md")) out.add(v);
  } catch (e) {
    process.stderr.write(`[select-boxes-by-clicks] warn — caixas reservadas não lidas: ${(e as Error).message} (#16310)\n`);
  }
  return out;
}

const header = (snippetsDir: string, file: string, key: string): string | null => {
  try {
    return parseBoxHeaderField(readFileSync(join(snippetsDir, file), "utf8"), key);
  } catch {
    return null;
  }
};

/**
 * #16310: ranking da edição. Candidatas: caixas da diária com histórico ou
 * com categoria de divulgação no header. Caixas de um mesmo
 * grupo (os livros, sob o rodízio #16243; as caixas `evento: apoio-niveis`,
 * #16281) entram
 * como UMA candidata: histórico somado, e só o membro da vez concorre.
 */
export function rankBoxesForEdition(opts: {
  aammdd: string;
  snippets: SnippetInfo[];
  snippetsDir: string;
  /** TODAS as edições anteriores, da mais recente para a mais antiga. */
  previousEditions: string[];
  /** Quantas das mais recentes entram na leitura de cliques (`last_n`). */
  clickWindow: number;
  readReviewedMd: (aammdd: string) => string | null;
  findPost: (aammdd: string) => PostCacheLike | null;
  values: readonly BoxValueRow[];
  /** Box de livro da vez (`null` = nenhum elegível); `undefined` = rodízio inativo. */
  rodizio?: { file: string | null; members: ReadonlySet<string> };
  isEligible: (file: string) => boolean;
  recentWindow: number;
  priorWindow: number;
  /** #16310 — títulos dos destaques da edição (fator tema). */
  highlightTitles?: readonly string[];
}): RankedBox[] {
  const usedIn = opts.previousEditions.map((ed) => {
    const md = opts.readReviewedMd(ed);
    return new Set(md ? extractEditionBoxUsages(md, opts.snippets).map((u) => u.snippet?.file ?? "") : []);
  });
  // `last_n` limita só os cliques: tempo e novidade olham o histórico inteiro,
  // senão caixa parada há mais que a janela pareceria nunca usada.
  const clickEditions = opts.previousEditions.slice(0, opts.clickWindow);
  const history = buildSnippetHistory({
    aammddList: clickEditions,
    readReviewedMd: opts.readReviewedMd,
    snippets: opts.snippets,
    findPost: opts.findPost,
  });
  // Destinatários por edição; sem o dado, a mediana das que têm (ou 1000).
  const recipientsOf = new Map<string, number>();
  for (const ed of clickEditions) {
    const n = opts.findPost(ed)?.stats?.email?.recipients;
    if (n && n > 0) recipientsOf.set(ed, n);
  }
  const sorted = [...recipientsOf.values()].sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)] ?? 1000;

  const lastSeenGap = (files: ReadonlySet<string>): number | null => {
    const i = usedIn.findIndex((set) => [...files].some((f) => set.has(f)));
    return i === -1 ? null : i + 1;
  };

  const groups = new Map<string, SnippetInfo[]>();
  for (const s of opts.snippets) {
    const known =
      usedIn.some((set) => set.has(s.file)) ||
      AUTO_CANDIDATE_CATEGORIES.has(header(opts.snippetsDir, s.file, "categoria")?.toLowerCase() ?? "");
    if (!known) continue;
    const key = opts.rodizio?.members.has(s.file)
      ? "grupo:livros"
      : s.eventKeys?.includes("apoio-niveis")
        ? "grupo:apoio-niveis"
        : s.file;
    (groups.get(key) ?? groups.set(key, []).get(key)!).push(s);
  }

  const candidates: (ScoreCandidate & { nome: string; editions: SnippetEditionClicks[] })[] = [];
  for (const [key, members] of groups) {
    const files = new Set(members.map((m) => m.file));
    const eligible = members.filter((m) => opts.isEligible(m.file));
    const pick =
      key === "grupo:livros"
        ? eligible.find((m) => m.file === opts.rodizio?.file)
        : [...eligible].sort(
            (a, b) =>
              (lastSeenGap(new Set([b.file])) ?? Infinity) - (lastSeenGap(new Set([a.file])) ?? Infinity) ||
              a.file.localeCompare(b.file),
          )[0];
    if (!pick) continue;
    const editions = members
      .flatMap((m) => history.get(m.file)?.appearances ?? [])
      .sort((a, b) => a.aammdd.localeCompare(b.aammdd));
    const days = pick.expires && /^\d{4}-\d{2}-\d{2}$/.test(pick.expires) && aammddToIsoDate(opts.aammdd)
      ? Math.round((Date.parse(pick.expires) - Date.parse(aammddToIsoDate(opts.aammdd)!)) / 86_400_000)
      : null;
    candidates.push({
      file: pick.file,
      nome: pick.nome,
      editions,
      perMille: editions.map((a) => (a.unique_verified_clicks * 1000) / (recipientsOf.get(a.aammdd) ?? typical)),
      appearances: usedIn.filter((set) => [...files].some((f) => set.has(f))).length,
      editionsSinceLast: lastSeenGap(files),
      daysToExpiry: days,
      themeTerms: matchThemeTerms(header(opts.snippetsDir, pick.file, "tema"), opts.highlightTitles ?? []),
      recentWindow: opts.recentWindow,
      priorWindow: opts.priorWindow,
    });
  }

  const scored = new Map(scoreCandidates(candidates, opts.values).map((c) => [c.file, c]));
  return candidates.map((c) => ({
    file: c.file,
    nome: c.nome,
    editionsAppeared: c.appearances,
    editionsMeasured: c.editions.length,
    avgUniqueVerifiedClicks: avg(c.editions.map((a) => a.unique_verified_clicks)),
    trend: computeTrend(c.editions, opts.recentWindow, opts.priorWindow),
    score: scored.get(c.file)!.score,
    factors: scored.get(c.file)!.factors,
  }));
}

/**
 * Ponto de entrada usado por `scripts/stitch-newsletter.ts` (Stage 2) —
 * resolve, pra uma edição específica, o mapeamento efetivo slot→snippet
 * (aplicando a precedência documentada no topo do módulo) e o registro de
 * seleção pra visibilidade no Stage 4. NUNCA escreve em
 * `platform.config.json` — a mudança é só em memória pra esta stitch;
 * `boxes_divulgacao` no disco permanece o valor pinado/fallback.
 *
 * Fail-soft por construção: qualquer slot sem candidato elegível (dado
 * histórico ausente/insuficiente, ou anti-repetição esgotando o pool) cai no
 * valor já configurado — o pior caso é idêntico ao comportamento pré-#4626,
 * nunca uma stitch quebrada ou um slot vazio por falta de dado. #9155: o
 * slot só sai vazio quando o próprio fallback é inelegível (audiência /
 * evento / duplicado / repetida). #16293: caixa da edição anterior não sai em
 * nenhum modo; o evento repetido barra candidato automático (#9131) e
 * fallback, nunca um pin (o rodízio #15184 alternava duas caixas do mesmo
 * evento por `scheduled_pins`).
 */
export function resolveBoxesForEdition(opts: ResolveBoxesOpts): ResolveBoxesResult {
  const autoCfg = opts.autoCfg ?? loadBoxesDivulgacaoAutoConfig();
  const effective: ResolvedBoxes = {
    slot0: opts.boxesCfg.slot0 ?? null,
    slot1: opts.boxesCfg.slot1 ?? null,
    slot2: opts.boxesCfg.slot2 ?? null,
    // #6748: slot 3 eliminado — nunca efetivo, independente de
    // `opts.boxesCfg.slot3` (o campo continua existindo no schema por
    // back-compat/reversibilidade, mas é ignorado aqui).
    slot3: null,
  };
  // #9175: o slot 2 só é renderizado com D3 (mesma condição do `d3Path` em
  // `stitch-newsletter.ts`: `destaqueCount === 3`). Sem D3 ele é inativo —
  // nunca efetivo, fora do ranking/pin/fallback, sem warn.
  const hasSlot2 = opts.destaqueCount === undefined || opts.destaqueCount === 3;
  const activeSlots: readonly (1 | 2)[] = hasSlot2 ? [1, 2] : [1];
  if (!hasSlot2) effective.slot2 = null;
  const inactiveSlotRecords: SlotSelectionRecord[] = hasSlot2
    ? []
    : [{ slot: 2, mode: "disabled", file: null, nome: null, score: null, trend: null, editionsAppeared: null, seasonal: null }];

  const snippets = loadSnippets(opts.snippetsDir ?? SNIPPETS_DIR);
  const snippetByFile = new Map(snippets.map((s) => [s.file, s]));

  // #10174: caixa com `expires:` vencido nunca entra na edição — nem pinada,
  // nem fallback, nem candidata do ranking. Referência = data da EDIÇÃO
  // (`opts.aammdd`), não o relógio. `aammdd` fora do formato → sem checagem.
  const editionIsoDate = aammddToIsoDate(opts.aammdd);
  const isExpired = (file: string | null | undefined): boolean =>
    isSnippetExpiredForEdition(file, snippetByFile, editionIsoDate);
  const warnExpired = (where: string, file: string, then: string): void => {
    if (isRetrospectivaBoxBlockedForEdition(file, editionIsoDate)) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — ${where}: \`${file}\` fora da janela (a Retrospectiva só sai até o dia 15, edição ${editionIsoDate}); ${then} (#16106)\n`,
      );
      return;
    }
    const exp = snippetByFile.get(file)?.expires ?? "?";
    process.stderr.write(
      `[select-boxes-by-clicks] warn — ${where}: \`${file}\` expirou (expires: ${exp}, edição ${editionIsoDate}); ${then} (#10174)\n`,
    );
  };
  // #16293: caixas que saíram na edição anterior — nenhum modo as repete.
  const editionsDir = opts.editionsDir ?? EDITIONS_DIR;
  const dirsByAammdd = enumerateEditionDirs(editionsDir);
  const readReviewedMd = reviewedMdReader(dirsByAammdd);
  const previous = readPreviousEditionBoxes(opts.aammdd, [...dirsByAammdd.keys()], readReviewedMd, snippets);
  const previousFiles = previous.files;
  if (previous.aammdd || previous.skipped.length > 0) {
    const skipped = previous.skipped.length > 0 ? `; puladas por falta de 02-reviewed.md: ${previous.skipped.join(", ")}` : "";
    process.stderr.write(
      `[select-boxes-by-clicks] ${skipped ? "warn" : "info"} — anti-repetição comparada com a edição ${previous.aammdd ?? "(nenhuma)"}${skipped} (#16293)\n`,
    );
  }
  if (previous.unmatchedSlots.length > 0) {
    process.stderr.write(
      `[select-boxes-by-clicks] warn — edição anterior (${previous.aammdd}): box do slot ${previous.unmatchedSlots.join(", ")} não corresponde a nenhum snippet; a anti-repetição não o alcança (#16293)\n`,
    );
  }
  const eventKeysByFile = new Map(snippets.map((sn) => [sn.file, sn.eventKeys ?? []]));
  // #9131: anti-repetição entre edições também por EVENTO, não só por arquivo.
  const previousEventKeys = new Set<string>();
  for (const f of previousFiles) for (const k of eventKeysByFile.get(f) ?? []) previousEventKeys.add(k);
  const isRepeated = (file: string | null | undefined): boolean => !!file && previousFiles.has(file);
  /** Vencida ou repetida: não sai em nenhum slot desta edição. */
  const isBlocked = (file: string | null | undefined): boolean => isExpired(file) || isRepeated(file);
  const warnBlocked = (where: string, file: string, then: string): void => {
    if (isExpired(file)) return warnExpired(where, file, then);
    process.stderr.write(
      `[select-boxes-by-clicks] warn — ${where}: \`${file}\` saiu na edição anterior (${previous.aammdd}); ${then} (#16293)\n`,
    );
  };
  const rejectReasonOf = (file: string): "expirado" | "repetida" => (isExpired(file) ? "expirado" : "repetida");

  // #14334: pins com janela de datas. Na janela, o slot recebe o arquivo do
  // pin (só em memória, como todo o resolver) e passa a ser tratado como
  // pinado; `exclude_files` some dos outros slots. Fora da janela, nada muda.
  // Slot inativo (slot 2 sem D3, #9175) não tem onde pôr a caixa: só avisa.
  const scheduledAll = activeScheduledPins(autoCfg.scheduledPins, editionIsoDate);
  // #15184: o slot 0 é tratado à parte (abaixo) — fora da seleção automática.
  let slot0Pin = scheduledAll.get(0) ?? null;
  const scheduledBySlot = new Map<1 | 2, ScheduledBoxPin>();
  for (const [s, p] of scheduledAll) if (s !== 0) scheduledBySlot.set(s, p);
  // #16312: `exclude_files` vale em toda a janela, mesmo quando a caixa do pin
  // não sai (vencida, repetida ou slot inativo).
  const scheduledExclude = new Set<string>([...scheduledAll.values()].flatMap((p) => p.excludeFiles));
  for (const [slot, pin] of [...scheduledBySlot]) {
    if (!activeSlots.includes(slot)) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — scheduled_pins: slot ${slot} inativo nesta edição (sem D3); \`${pin.file}\` não sai (#14334); o exclude_files dele segue valendo (#16312)\n`,
      );
      scheduledBySlot.delete(slot);
      continue;
    }
    if (isBlocked(pin.file)) {
      // Janela do config mais longa que o `expires:` da caixa (#10174), ou
      // dias seguidos para a mesma caixa (#16293): o slot segue o caminho normal.
      warnBlocked(`slot ${slot} (scheduled_pins)`, pin.file, "pin com janela ignorado nesta edição");
      scheduledBySlot.delete(slot);
      continue;
    }
    effective[SLOT_KEY[slot]] = pin.file;
  }
  // #16243: inventário do rodízio de livros. Abaixo do mínimo (ou sem config)
  // cada box de livro concorre sozinho — só o aviso.
  let livros: LivroBoxInventory | null = null;
  const rodizioCfg = autoCfg.enabled ? autoCfg.rodizioLivros : undefined;
  if (rodizioCfg) {
    try {
      const inventory = scanLivroBoxes({
        snippetsDir: opts.snippetsDir ?? SNIPPETS_DIR,
        books: loadCuratedBooks(opts.booksPath ?? BOOKS_PATH),
        editionIsoDate,
      });
      for (const line of formatLivroBoxWarnings(inventory, rodizioCfg.minBoxes)) {
        process.stderr.write(`[select-boxes-by-clicks] warn — ${line} (#16243)\n`);
      }
      if (inventory.validByBook.size >= rodizioCfg.minBoxes) livros = inventory;
    } catch (e) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — curadoria de livros ilegível, rodízio inativo: ${(e as Error).message} (#16243)\n`,
      );
    }
  }

  // #15184: pin com janela no slot 0. Cede (slot 0 fica como no config) quando
  // a caixa venceu ou quando a MESMA caixa já ocupa um slot fixo desta edição
  // (pin com janela, `pinned_slots`, ou qualquer slot com a auto-seleção
  // desligada) — nunca a mesma caixa duas vezes na edição. Slots 1/2 da
  // seleção automática e do fallback enxergam o slot 0 em `alreadyAssignedFiles`
  // / `assignedForFallback` (arquivo E evento), então não repetem a caixa.
  if (slot0Pin) {
    const fixedFiles = new Set<string>();
    for (const s of activeSlots) {
      const f = effective[SLOT_KEY[s]];
      const pinned = autoCfg.pinnedSlots.has(s);
      if (f && (scheduledBySlot.has(s) || !autoCfg.enabled || pinned)) fixedFiles.add(f);
    }
    if (isBlocked(slot0Pin.file)) {
      warnBlocked("slot 0 (scheduled_pins)", slot0Pin.file, "pin com janela ignorado nesta edição");
      slot0Pin = null;
    } else if (fixedFiles.has(slot0Pin.file)) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — scheduled_pins: slot 0 \`${slot0Pin.file}\` já ocupa outro slot fixo desta edição; pin do slot 0 ignorado (#15184)\n`,
      );
      slot0Pin = null;
    } else {
      effective.slot0 = slot0Pin.file;
      process.stderr.write(`[select-boxes-by-clicks] info — slot 0: \`${slot0Pin.file}\` por scheduled_pins (#15184)\n`);
    }
  }

  const isScheduled = (s: 1 | 2): boolean => scheduledBySlot.has(s);
  const scheduledRecord = (slot: 1 | 2): SlotSelectionRecord => ({
    slot,
    mode: "scheduled-pin",
    file: effective[SLOT_KEY[slot]],
    nome: null,
    score: null,
    trend: null,
    editionsAppeared: null,
    seasonal: snippetByFile.get(effective[SLOT_KEY[slot]] ?? "")?.seasonal ?? null,
  });

  // Slot 0 fica fora da rotação (#4274), mas uma caixa vencida ali anunciaria
  // o mesmo evento passado — sai vazio.
  if (isBlocked(effective.slot0)) {
    warnBlocked("slot 0", effective.slot0!, "slot fica vazio nesta edição");
    effective.slot0 = null;
  }
  if (effective.slot0 && scheduledExclude.has(effective.slot0)) {
    process.stderr.write(`[select-boxes-by-clicks] warn — slot 0: \`${effective.slot0}\` excluído por scheduled_pins; slot fica vazio (#14334)\n`);
    effective.slot0 = null;
  }

  // #10832: arquivo que nunca é box (ex.: hub rotativo) sai de qualquer slot
  // configurado, inclusive com a auto-seleção desligada. #12202: mesmo
  // critério do ranking (nome, HTML cru no corpo, `runtime: false`).
  for (const key of ["slot0", "slot1", "slot2"] as const) {
    const f = effective[key];
    if (f && isNonBoxSnippet(f, snippetByFile.get(f))) {
      process.stderr.write(`[select-boxes-by-clicks] warn — ${key}: \`${f}\` não sai como box (#10832, #12202); slot fica vazio\n`);
      effective[key] = null;
    }
  }

  // #6748: registro do slot 3 é sempre "disabled"/vazio — nunca participa do
  // ranking, pin nem fallback, em NENHUM modo (auto ligado ou desligado).
  const slot3Disabled: SlotSelectionRecord = {
    slot: 3,
    mode: "disabled",
    file: null,
    nome: null,
    score: null,
    trend: null,
    editionsAppeared: null,
    seasonal: null,
  };

  // #16293: pins trocados por repetição, para o resumo do gate 4. Vencida é
  // outro motivo e não entra.
  const replacedPins: ReplacedPin[] = [];
  for (const slot of [0, ...activeSlots] as const) {
    const scheduled = scheduledAll.get(slot)?.file;
    const configured = slot === 0 ? opts.boxesCfg.slot0 : opts.boxesCfg[SLOT_KEY[slot]];
    // Slot fixo: o 0, um pinado, ou qualquer um sem automação.
    const isFixed = slot === 0 || !autoCfg.enabled || autoCfg.pinnedSlots.has(slot);
    const check = (file: string | null | undefined, kind: ReplacedPin["kind"]) => {
      if (file && isRepeated(file) && !isExpired(file)) replacedPins.push({ slot, file, kind, reason: "repetida" });
    };
    check(scheduled, "agendado");
    // Pin agendado válido já ocupa o slot: o fixo não saiu por repetição.
    if (isFixed && (!scheduled || isBlocked(scheduled))) check(configured, "fixo");
  }
  const withReplacedPins = (records: SlotSelectionRecord[]): SlotSelectionRecord[] => {
    for (const pin of replacedPins) {
      const record = records.find((r) => r.slot === pin.slot) ?? records[0];
      (record.replacedPins ??= []).push(pin);
    }
    return records;
  };

  if (!autoCfg.enabled) {
    const selection: SlotSelectionRecord[] = activeSlots.map((slot) => {
      if (isScheduled(slot)) return scheduledRecord(slot);
      const configured = effective[SLOT_KEY[slot]];
      if (configured && scheduledExclude.has(configured)) {
        // #14334: oferta concorrente do pin com janela — slot vazio (sem
        // automação não há candidato pra cobrir).
        process.stderr.write(
          `[select-boxes-by-clicks] warn — slot ${slot}: \`${configured}\` excluído por scheduled_pins; slot fica vazio (#14334)\n`,
        );
        effective[SLOT_KEY[slot]] = null;
        return {
          slot,
          mode: "disabled" as const,
          file: null,
          rejectedFile: configured,
          rejectReason: "evento" as const,
          nome: null,
          score: null,
          trend: null,
          editionsAppeared: null,
          seasonal: null,
        };
      }
      if (isBlocked(configured)) {
        // #10174/#16293: sem automação não há candidato pra cobrir — slot vazio.
        warnBlocked(`slot ${slot}`, configured!, "slot fica vazio nesta edição (auto-seleção desligada)");
        effective[SLOT_KEY[slot]] = null;
        return {
          slot,
          mode: "disabled" as const,
          file: null,
          rejectedFile: configured!,
          rejectReason: rejectReasonOf(configured!),
          nome: null,
          score: null,
          trend: null,
          editionsAppeared: null,
          seasonal: null,
        };
      }
      const snippet = snippetByFile.get(effective[SLOT_KEY[slot]] ?? "");
      return {
        slot,
        mode: "disabled" as const,
        file: effective[SLOT_KEY[slot]],
        nome: null,
        score: null,
        trend: null,
        editionsAppeared: null,
        seasonal: snippet?.seasonal ?? null,
      };
    });
    selection.push(...inactiveSlotRecords, slot3Disabled);
    return { effective, selection: withReplacedPins(selection) };
  }

  const postsDir = opts.postsDir ?? POSTS_DIR;
  const kitDir = opts.kitBroadcastsDir ?? DEFAULT_KIT_BROADCASTS_DIR;
  const posts = loadUnifiedPostsCache(postsDir, kitDir);
  // #16310: só o passado conta (re-stitch dá o mesmo resultado).
  const aammddList = listEditions(editionsDir).filter((e) => e < opts.aammdd);

  // #9104: só caixas da diária entram no ranking. Filtrar ANTES do match de
  // histórico (e não só no ranking) também corrige a atribuição ENTRE
  // AUDIÊNCIAS: versões da mesma caixa compartilham a base-URL (o UTM é
  // descartado por `toBaseUrl`), e `matchSnippetForBox` pega a 1ª em ordem
  // alfabética — `clarice-imersao1010.md` "roubava" os cliques do box
  // `diaria-imersao1010.md` usado de fato na diária. A colisão entre duas
  // caixas DA DIÁRIA com a mesma base-URL é desempatada pela URL completa /
  // `utm_content` dentro de `matchSnippetForBox` (#9131).
  const reserved = opts.reservedFiles ?? readReservedBoxFiles();
  const diariaSnippets = snippets.filter((sn) => isSnippetEligibleForDiaria(sn) && !reserved.has(sn.file));
  // #10174: caixa vencida não concorre; idem excluída por pin com janela.
  const isCandidate = (file: string): boolean =>
    !isExpired(file) &&
    !scheduledExclude.has(file) &&
    !previousFiles.has(file) &&
    !(eventKeysByFile.get(file) ?? []).some((k) => previousEventKeys.has(k));

  let rodizio: { file: string | null; members: ReadonlySet<string> } | undefined;
  if (livros) {
    const { lastSeen, unreadable } = readLivroHistory({
      editionsDir,
      currentAammdd: opts.aammdd,
      bookIdByFile: livros.bookIdByFile,
    });
    if (unreadable.length > 0) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — box-selection.json ilegível em ${unreadable.join(", ")}; histórico do rodízio incompleto (#16243)\n`,
      );
    }
    const chosen = pickRodizioBook({ inventory: livros, lastSeen, isEligible: isCandidate });
    rodizio = { file: chosen?.file ?? null, members: new Set(livros.bookIdByFile.keys()) };
  }

  let values: BoxValueRow[] = [];
  try {
    values = loadBoxValueTable(opts.valuesPath ?? BOX_VALUES_PATH);
  } catch (e) {
    process.stderr.write(
      `[select-boxes-by-clicks] warn — tabela de valor por clique ilegível; a nota usa valor neutro (R$ 1) para todas: ${(e as Error).message} (#16310)\n`,
    );
  }
  // #17332: desconto só se a janela de cliques inteira estiver medida.
  const janela = descontarJanela(
    new Map(aammddList.slice(0, autoCfg.lastN).flatMap((a) => {
      const post = findPostForEdition(a, posts, readEditionBroadcastRef(dirsByAammdd.get(a)));
      return post ? [[a, post] as const] : [];
    })),
    opts.desconto,
  );
  const ranked = rankBoxesForEdition({
    aammdd: opts.aammdd,
    snippets: diariaSnippets,
    snippetsDir: opts.snippetsDir ?? SNIPPETS_DIR,
    previousEditions: aammddList,
    clickWindow: autoCfg.lastN,
    readReviewedMd,
    findPost: (aammdd) => janela.get(aammdd) ?? null,
    values,
    rodizio,
    isEligible: isCandidate,
    recentWindow: autoCfg.recentWindow,
    priorWindow: autoCfg.priorWindow,
    highlightTitles: readHighlightTitles(dirsByAammdd.get(opts.aammdd)),
  });
  const zeroWarning = formatAllZeroClicksWarning(
    ranked.filter((r) => (r.editionsMeasured ?? 0) > 0).map((r) => r.avgUniqueVerifiedClicks),
  );
  if (zeroWarning) process.stderr.write(`[select-boxes-by-clicks] warn — ${zeroWarning}\n`);
  for (const r of ranked) {
    if (values.length > 0 && r.factors?.valor_pela_mediana) {
      process.stderr.write(
        `[select-boxes-by-clicks] warn — \`${r.file}\` sem linha em seed/boxes/valor-por-clique.json; usou a mediana (#16310)\n`,
      );
    }
  }

  // #6748: slot 3 fora de `activeSlots` em TODOS os arrays abaixo — nunca
  // entra em `slotsToAuto` (não é ranqueado/escolhido), nunca é elegível a
  // pin, e o loop de seleção final abaixo cobre só `activeSlots` + os
  // registros fixos `inactiveSlotRecords`/`slot3Disabled` (adicionados no
  // fim). #9175: `activeSlots` é [1, 2], ou só [1] em edição sem D3.
  //
  // #10174/#16293: slot pinado cuja caixa VENCEU ou SAIU na edição anterior
  // deixa de ser pinado nesta edição —
  // entra na seleção automática como qualquer slot não pinado (e, sem
  // candidato, cai no fallback, que é o próprio arquivo vencido e por isso
  // recusado → slot vazio). Premissa conservadora registrada no PR: nunca
  // publicar a caixa vencida; não mexer no `platform.config.json`.
  // #14334: slot com pin de janela ativo conta como pinado (o arquivo já foi
  // validado contra `expires:` acima).
  const isPinnedActive = (s: 1 | 2): boolean =>
    isScheduled(s) || (autoCfg.pinnedSlots.has(s) && !isBlocked(effective[SLOT_KEY[s]]));
  const droppedPins = new Map<1 | 2, string>();
  for (const s of activeSlots) {
    if (!isScheduled(s) && autoCfg.pinnedSlots.has(s) && isBlocked(effective[SLOT_KEY[s]])) {
      droppedPins.set(s, effective[SLOT_KEY[s]]!);
    }
  }
  const slotsToAuto = activeSlots.filter((s) => !isPinnedActive(s));
  const alreadyAssignedFiles = new Set<string>();
  for (const s of activeSlots) {
    if (isPinnedActive(s) && effective[SLOT_KEY[s]]) {
      alreadyAssignedFiles.add(effective[SLOT_KEY[s]]!);
    }
  }
  if (effective.slot0) alreadyAssignedFiles.add(effective.slot0);

  const picks = selectBoxesForSlots({
    ranked,
    slotsToFill: slotsToAuto,
    excludeFiles: new Set([...previousFiles, ...scheduledExclude]),
    alreadyAssignedFiles,
    eventKeysByFile,
    excludeEventKeys: previousEventKeys,
  });
  const pickBySlot = new Map(picks.map((p) => [p.slot, p]));

  // #9155: arquivos já atribuídos nesta edição ANTES de julgar os fallbacks —
  // slot0, slots pinados (pin manual sempre vence) e picks auto. Fallback
  // aceito entra no conjunto, então o slot 2 enxerga o fallback do slot 1.
  const assignedForFallback = new Set<string>(alreadyAssignedFiles);
  for (const p of picks) if (p.file) assignedForFallback.add(p.file);

  const selection: SlotSelectionRecord[] = [];
  for (const slot of activeSlots) {
    if (isScheduled(slot)) {
      selection.push(scheduledRecord(slot));
      continue;
    }
    if (isPinnedActive(slot)) {
      const snippet = snippetByFile.get(effective[SLOT_KEY[slot]] ?? "");
      selection.push({
        slot,
        mode: "pinned",
        file: effective[SLOT_KEY[slot]],
        nome: null,
        score: null,
        trend: null,
        editionsAppeared: null,
        seasonal: snippet?.seasonal ?? null,
      });
      continue;
    }
    const pick = pickBySlot.get(slot);
    const droppedPin = droppedPins.get(slot);
    if (pick && pick.file) {
      if (droppedPin) warnBlocked(`slot ${slot} (pinado)`, droppedPin, `substituída pela seleção automática (\`${pick.file}\`)`);
      effective[SLOT_KEY[slot]] = pick.file;
      const snippet = snippetByFile.get(pick.file);
      selection.push({
        slot,
        mode: "auto",
        file: pick.file,
        ...(droppedPin ? { rejectedFile: droppedPin, rejectReason: rejectReasonOf(droppedPin) } : {}),
        nome: pick.nome,
        score: pick.score,
        trend: pick.trend,
        editionsAppeared: pick.editionsAppeared,
        seasonal: snippet?.seasonal ?? null,
        factors: pick.factors,
        queue: [...ranked]
          .filter((r) => !picks.some((p) => p.file === r.file) && !alreadyAssignedFiles.has(r.file))
          .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file))
          .slice(0, 3)
          .map((r) => ({ file: r.file, score: r.score })),
      });
    } else {
      const fallbackFile = effective[SLOT_KEY[slot]];
      // #14334: oferta concorrente do pin com janela também não entra como
      // fallback (mesma família do `evento` do #9104).
      const rejectReason = fallbackFile
        ? scheduledExclude.has(fallbackFile)
          ? ("evento" as const)
          : checkFallbackEligibility({
              file: fallbackFile, snippetByFile, assignedFiles: assignedForFallback, editionIsoDate, previousFiles, previousEventKeys,
            })
        : null;
      if (fallbackFile && rejectReason) {
        // #9155: slot sai VAZIO em vez de usar um fallback que o #9104 barraria.
        effective[SLOT_KEY[slot]] = null;
        if (rejectReason === "expirado") {
          warnExpired(`slot ${slot}${droppedPin ? " (pinado)" : ""}`, fallbackFile, "sem candidato automático, slot fica vazio nesta edição");
        } else {
          process.stderr.write(
            `[select-boxes-by-clicks] warn — slot ${slot}: fallback \`${fallbackFile}\` recusado (${rejectReason}); slot fica vazio nesta edição (#9155)\n`,
          );
        }
        selection.push({
          slot,
          mode: "fallback-ineligible",
          file: null,
          rejectedFile: fallbackFile,
          rejectReason,
          nome: null,
          score: null,
          trend: null,
          editionsAppeared: null,
          seasonal: null,
        });
        continue;
      }
      if (fallbackFile) assignedForFallback.add(fallbackFile);
      const snippet = snippetByFile.get(fallbackFile ?? "");
      selection.push({
        slot,
        mode: "fallback-no-candidates",
        file: effective[SLOT_KEY[slot]],
        nome: null,
        score: null,
        trend: null,
        editionsAppeared: null,
        seasonal: snippet?.seasonal ?? null,
      });
    }
  }

  selection.push(...inactiveSlotRecords, slot3Disabled);
  return { effective, selection: withReplacedPins(selection) };
}

// ── CLI (debug/inspeção standalone) ─────────────────────────────────────────

/**
 * #9196: nº de destaques de uma edição, lido do mesmo arquivo que o stitch
 * real usa (`_internal/01-approved-capped.json` → `highlights.length`), pra
 * que a inspeção via CLI reproduza o `destaqueCount` que `stitch-newsletter.ts`
 * passa a `resolveBoxesForEdition` (#9175). Fail-soft: edição ausente,
 * arquivo ausente/corrompido ou sem `highlights` → `undefined` (o resolver
 * trata como 3, o default de sempre). Diferente do stitch, nunca lança — é
 * ferramenta de inspeção.
 */
export function readEditionDestaqueCount(aammdd: string, editionsDir: string = EDITIONS_DIR): number | undefined {
  const dir = enumerateEditionDirs(editionsDir).get(aammdd);
  if (!dir) return undefined;
  const path = join(dir, "_internal", "01-approved-capped.json");
  if (!existsSync(path)) return undefined;
  const warn = (why: string, stitch: string) =>
    process.stderr.write(
      `[select-boxes-by-clicks] warn — ${path}: ${why}; assumindo 3 destaques (o stitch real ${stitch}). Passe --destaques 2|3 pra forçar.\n`,
    );
  try {
    const approved = JSON.parse(readFileSync(path, "utf8")) as { highlights?: unknown };
    if (Array.isArray(approved.highlights)) return approved.highlights.length;
    warn("sem `highlights`", "também assume 3");
    return undefined;
  } catch (e) {
    warn(`JSON corrompido (${(e as Error).message})`, "abortaria");
    return undefined;
  }
}

/**
 * #16310: títulos dos destaques da edição, do `01-approved-capped.json`. Sem
 * edição ou sem arquivo → `[]` (tema neutro); JSON ilegível → `[]` com warn.
 */
export function readHighlightTitles(editionDir: string | undefined): string[] {
  if (!editionDir) return [];
  const path = join(editionDir, "_internal", "01-approved-capped.json");
  if (!existsSync(path)) return [];
  try {
    const approved = JSON.parse(readFileSync(path, "utf8")) as {
      highlights?: { title?: unknown; article?: { title?: unknown } }[];
    };
    return (approved.highlights ?? [])
      .map((h) => h?.article?.title ?? h?.title)
      .filter((t): t is string => typeof t === "string");
  } catch (e) {
    process.stderr.write(
      `[select-boxes-by-clicks] warn — ${path} ilegível; fator tema neutro: ${(e as Error).message} (#16310)\n`,
    );
    return [];
  }
}

/** #9196: valor de `--destaques N`. `undefined` = flag ausente; `null` =
 * valor inválido (edição tem sempre 2 ou 3 destaques, #3369). */
export function parseDestaquesArg(argv: readonly string[]): 2 | 3 | null | undefined {
  const idx = argv.indexOf("--destaques");
  if (idx === -1) return undefined;
  const n = Number(argv[idx + 1]);
  return n === 2 || n === 3 ? n : null;
}

/**
 * #9196: `destaqueCount` efetivo do CLI — `--destaques N` explícito (já
 * validado por `parseDestaquesArg`) vence; senão, o valor lido da edição
 * (`readEditionDestaqueCount`). `undefined` = default 3 no resolver.
 */
export function resolveCliDestaqueCount(
  explicit: number | undefined,
  aammdd: string,
  editionsDir: string = EDITIONS_DIR,
): number | undefined {
  return explicit ?? readEditionDestaqueCount(aammdd, editionsDir);
}

function main(): void {
  const argv = process.argv.slice(2);
  const editionIdx = argv.indexOf("--edition");
  const edition = editionIdx !== -1 ? argv[editionIdx + 1] : undefined;
  const lastIdx = argv.indexOf("--last");
  const lastN = lastIdx !== -1 && argv[lastIdx + 1] ? Number(argv[lastIdx + 1]) : undefined;

  if (!edition || !/^\d{6}$/.test(edition)) {
    console.error("uso: select-boxes-by-clicks.ts --edition AAMMDD [--last N] [--destaques 2|3]");
    process.exit(2);
  }
  const destaquesArg = parseDestaquesArg(argv);
  if (destaquesArg === null) {
    console.error("uso: select-boxes-by-clicks.ts --edition AAMMDD [--last N] [--destaques 2|3]");
    process.exit(2);
  }

  if (!existsSync(EDITIONS_DIR)) {
    console.error(
      `[select-boxes-by-clicks] ${EDITIONS_DIR} não encontrado — data/ ausente (link data/ não criado nesta máquina?)`,
    );
    process.exit(1);
  }

  let boxesCfg: BoxesDivulgacaoConfigLike = { slot0: null, slot1: null, slot2: null, slot3: null };
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    if (raw.boxes_divulgacao && typeof raw.boxes_divulgacao === "object") {
      boxesCfg = {
        slot0: raw.boxes_divulgacao.slot0 ?? null,
        slot1: raw.boxes_divulgacao.slot1 ?? null,
        slot2: raw.boxes_divulgacao.slot2 ?? null,
        slot3: raw.boxes_divulgacao.slot3 ?? null,
      };
    }
  } catch {
    // graceful — segue com boxesCfg vazio
  }

  const autoCfg = loadBoxesDivulgacaoAutoConfig();
  const result = resolveBoxesForEdition({
    aammdd: edition,
    boxesCfg,
    autoCfg: lastN && lastN > 0 ? { ...autoCfg, lastN } : autoCfg,
    destaqueCount: resolveCliDestaqueCount(destaquesArg, edition),
  });

  console.log(JSON.stringify(result, null, 2));
}

if (isMainModule(import.meta.url)) {
  main();
}
