/**
 * use-melhor-cover-title-pt.ts (#14720)
 *
 * Pedido do editor (03/12/2026, edição 261204): o título da capa do carrossel
 * do 4º post (USE MELHOR, `## um`) e a 1ª linha da legenda saem sempre em
 * português, mesmo quando a fonte é em inglês ("Getting started with your
 * dot"). Até aqui só o `cover_title` gravado à mão corrigia.
 *
 * `ensureUseMelhorCoverTitlePt` roda antes do render do carrossel (Stage 3,
 * `gen-carousel-cards.ts`, e a troca do item no gate, `swap-use-melhor-post.ts`):
 * quando o título automático da capa (`resolveUseMelhorAutoCoverTitle`) não
 * tem sinal de português, traduz pelo agente `stack-title-translator` (mesma
 * chamada sandboxed do post da Stack, #11005/#11134) e grava no item de
 * `_internal/use-melhor-post.json`:
 *   - `cover_title`: a tradução;
 *   - `cover_title_source: "auto-pt"`: não foi o editor;
 *   - `cover_title_from`: o título automático traduzido.
 * `resolveUseMelhorCoverTitle` (o mesmo para quem gera a capa, quem confere o
 * carimbo `stamp.cover_title` e quem monta a legenda) usa a tradução enquanto
 * o título automático não mudar. O `cover_title` manual nunca é tocado.
 *
 * Fail-soft: tradução que falha (CLI, timeout, resposta inválida) deixa o
 * título como está e devolve o motivo; o invariante `use-melhor-cover-title-en`
 * (Stage 4, warning) mostra ao editor a capa que ficou em inglês.
 */

import { resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  USE_MELHOR_COVER_TITLE_AUTO_PT,
  manualUseMelhorCoverTitle,
  readApprovedForUseMelhor,
  readUseMelhorPostState,
  resolveUseMelhorAutoCoverTitle,
  writeUseMelhorPostState,
  type UseMelhorCandidate,
} from "./use-melhor-post.ts";
import { hasPortugueseSignal } from "./circle-stack-select.ts";
import { USE_MELHOR_COVER_LAYOUT } from "./use-melhor-carousel.ts"; // #14777
import { measureFlatCardBody } from "./weekly-flat-card.ts"; // #14777
import { translateTitlesViaAgent, type TranslateStackTitlesOptions } from "./circle-stack-translate.ts";

/** Tradutor injetável: recebe o título em inglês e devolve o título em português (lança em falha). */
export type UseMelhorCoverTitleTranslator = (input: { url: string; title: string; body: string }) => string;

export type EnsureCoverTitlePtOutcome =
  | { status: "skipped"; reason: string }
  | { status: "manual"; title: string }
  | { status: "already-pt"; title: string }
  | { status: "cached"; title: string }
  | { status: "translated"; title: string; from: string }
  | { status: "failed"; title: string; reason: string };

/**
 * Pure (#14720): o título automático precisa de tradução? Mesmo critério do
 * post da Stack (#11005): sem nenhum sinal de português (acento ou palavra
 * funcional) vai ao tradutor. Nome de produto solto ("Claude Cowork") também
 * vai; o agente devolve o nome como está e acrescenta a frase em português.
 */
export function useMelhorCoverTitleNeedsPt(title: string): boolean {
  return title.trim() !== "" && !hasPortugueseSignal(title);
}

/**
 * #14777: teto de caracteres do título traduzido da capa. É o mesmo do prompt do
 * `stack-title-translator` ("até 90 caracteres"), mais apertado que o
 * `STACK_TITLE_MAX_CHARS` (120) que a validação do post da Stack aceita. Medido
 * na capa (`USE_MELHOR_COVER_LAYOUT`, 84px): 90 caracteres cabem com folga; a
 * partir de ~125 o texto já transborda.
 */
export const USE_MELHOR_COVER_TITLE_MAX_CHARS = 90;

/**
 * Pure (#14777): o título traduzido cabe na capa do 4º post? Exige os dois: o
 * teto de caracteres acima e a medição real do card (a mesma de
 * `findOverflowingUseMelhorSlides`), porque palavra longa quebra linha antes.
 */
export function useMelhorCoverTitleFits(title: string): boolean {
  const t = title.trim();
  if (t.length > USE_MELHOR_COVER_TITLE_MAX_CHARS) return false;
  return !measureFlatCardBody(t, USE_MELHOR_COVER_LAYOUT).overflows;
}

/**
 * Pure (#14720): o item com a tradução gravada. Preserva o resto do item.
 */
export function withAutoPtCoverTitle(item: UseMelhorCandidate, pt: string, from: string): UseMelhorCandidate {
  return { ...item, cover_title: pt, cover_title_source: USE_MELHOR_COVER_TITLE_AUTO_PT, cover_title_from: from };
}

/**
 * Garante a capa do 4º post em português (ver o cabeçalho). Nunca lança.
 */
export function ensureUseMelhorCoverTitlePt(
  editionDir: string,
  translate: UseMelhorCoverTitleTranslator,
): EnsureCoverTitlePtOutcome {
  try {
    const state = readUseMelhorPostState(editionDir);
    const item = state?.item;
    if (!state || !item) return { status: "skipped", reason: "sem item do 4º post em _internal/use-melhor-post.json" };
    const manual = manualUseMelhorCoverTitle(item);
    if (manual) return { status: "manual", title: manual };
    const reviewedPath = resolve(editionDir, "02-reviewed.md");
    const auto = resolveUseMelhorAutoCoverTitle(item, {
      reviewedMd: existsSync(reviewedPath) ? readFileSync(reviewedPath, "utf8") : null,
      approved: readApprovedForUseMelhor(editionDir),
    });
    if (!useMelhorCoverTitleNeedsPt(auto)) return { status: "already-pt", title: auto };
    if (item.cover_title_source === USE_MELHOR_COVER_TITLE_AUTO_PT && item.cover_title_from === auto && item.cover_title?.trim()) {
      return { status: "cached", title: item.cover_title.trim() };
    }
    let pt: string;
    try {
      pt = translate({ url: item.url, title: auto, body: item.summary ?? "" }).replace(/\s+/g, " ").trim();
    } catch (err) {
      return { status: "failed", title: auto, reason: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
    }
    if (!pt || !hasPortugueseSignal(pt)) {
      return { status: "failed", title: auto, reason: `tradução sem sinal de português: "${pt}"` };
    }
    // #14777: o tradutor é o do post da Stack, que aceita título de até 120
    // caracteres; a capa tem tamanho fixo e, se o título não cabe, o Stage 3
    // pula o carrossel inteiro (fail-soft). Tradução que não cabe não é gravada.
    if (!useMelhorCoverTitleFits(pt)) {
      return {
        status: "failed",
        title: auto,
        reason: `tradução não cabe na capa (${pt.length} caracteres; teto de referência ${USE_MELHOR_COVER_TITLE_MAX_CHARS}): "${pt}"`,
      };
    }
    writeUseMelhorPostState(editionDir, { ...state, item: withAutoPtCoverTitle(item, pt, auto) });
    return { status: "translated", title: pt, from: auto };
  } catch (err) {
    return { status: "skipped", reason: `erro inesperado: ${(err as Error).message}` };
  }
}

/**
 * Tradutor de produção: o agente `stack-title-translator` via `claude --print`
 * (assinatura claude.ai, nunca API, #5608), sandboxed (#11134).
 */
export function agentUseMelhorCoverTitleTranslator(opts: TranslateStackTitlesOptions): UseMelhorCoverTitleTranslator {
  return (input) => {
    const map = translateTitlesViaAgent([input], opts);
    const pt = map.get(input.url);
    if (!pt) throw new Error("tradutor não devolveu o título");
    return pt;
  };
}

/** Linha de log do resultado, pros CLIs que chamam `ensureUseMelhorCoverTitlePt`. */
export function describeEnsureCoverTitlePt(o: EnsureCoverTitlePtOutcome): string | null {
  switch (o.status) {
    case "translated":
      return `capa do 4º post traduzida (#14720): "${o.from}" → "${o.title}" — revisar no gate`;
    case "failed":
      return `capa do 4º post segue em inglês ("${o.title}"): tradução falhou (${o.reason}) — grave cover_title à mão em _internal/use-melhor-post.json (#14720)`;
    default:
      return null;
  }
}
