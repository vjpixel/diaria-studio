/**
 * circle-stack-swap.ts (#14851)
 *
 * Troca de UM item da seleção do post semanal da Stack
 * (`circle-stack-selection.json`) por outro candidato da mesma semana, sem
 * editar o JSON à mão. Usado por `publish-circle-stack.ts --swap URL_SAI
 * --with URL_ENTRA`.
 *
 * - A seção é inferida do item que sai (Destaques, Lançamentos, Use melhor ou
 *   Radar) e o item novo ocupa a MESMA posição.
 * - O item novo chega montado pelo mesmo `toItem` da seleção automática e
 *   marcado `manual: true`.
 * - Avisos: a abertura escrita à mão (`opening`) que cita o item que saiu, ou
 *   que pode citá-lo (destaque trocado), e o item novo de Lançamentos/Use
 *   melhor/Radar sem `stackNote`. Os dois apontam o `circle-stack-copy.ts
 *   --manifest` para o `stack-writer` reescrever.
 *
 * Pure: nada de I/O. Recusa (lança `Error`) URL que sai ausente da seleção,
 * URL que entra já presente nela ou descartada no campo `excluded`.
 */

import { normalizeUrl } from "./weekly-linkedin-clicks.ts";
import type { CircleStackItem, CircleStackSelection } from "./circle-stack-render.ts";

export const CIRCLE_STACK_SWAP_SECTIONS = ["destaques", "lancamentos", "useMelhor", "radar"] as const;
export type CircleStackSwapSection = (typeof CIRCLE_STACK_SWAP_SECTIONS)[number];

const SECTION_LABEL: Record<CircleStackSwapSection, string> = {
  destaques: "Destaques",
  lancamentos: "Lançamentos",
  useMelhor: "Use melhor",
  radar: "Radar",
};

export interface CircleStackSwapResult<S extends CircleStackSelection> {
  selection: S;
  section: CircleStackSwapSection;
  index: number;
  removed: CircleStackItem;
  added: CircleStackItem;
  warnings: string[];
}

/** Pure: em que seção (e posição) está a URL, comparada normalizada. */
export function findCircleStackItem(
  sel: Pick<CircleStackSelection, CircleStackSwapSection>,
  url: string,
): { section: CircleStackSwapSection; index: number } | null {
  const key = normalizeUrl(url);
  for (const section of CIRCLE_STACK_SWAP_SECTIONS) {
    const index = sel[section].findIndex((it) => normalizeUrl(it.url) === key);
    if (index >= 0) return { section, index };
  }
  return null;
}

const squash = (s: string): string => s.toLocaleLowerCase("pt-BR").replace(/\s+/g, " ").trim();

/**
 * Pure: a abertura cita o item? Casa o título (ou o original) inteiro, sem
 * caixa e sem espaço repetido. Paráfrase não casa — por isso o destaque
 * trocado sempre avisa (a abertura fala dos destaques).
 */
export function openingMentionsItem(opening: string, it: Pick<CircleStackItem, "title" | "titleOriginal">): boolean {
  const o = squash(opening);
  return [it.title, it.titleOriginal].some((t) => typeof t === "string" && squash(t).length > 0 && o.includes(squash(t)));
}

/** Pure: troca o item `outUrl` pelo `incoming` na mesma seção e posição. */
export function swapCircleStackItem<S extends CircleStackSelection>(
  sel: S,
  outUrl: string,
  incoming: CircleStackItem,
): CircleStackSwapResult<S> {
  const where = findCircleStackItem(sel, outUrl);
  if (!where) {
    throw new Error(`--swap (#14851): ${outUrl} não está em nenhuma seção da seleção (Destaques, Lançamentos, Use melhor, Radar).`);
  }
  const already = findCircleStackItem(sel, incoming.url);
  if (already) {
    throw new Error(
      `--with (#14851): ${incoming.url} já está na seleção (${SECTION_LABEL[already.section]}) — URL não repete entre seções.`,
    );
  }
  const inKey = normalizeUrl(incoming.url);
  const excluded = (sel.excluded ?? []).find((e) => typeof e.url === "string" && normalizeUrl(e.url) === inKey);
  if (excluded) {
    throw new Error(
      `--with (#14851): ${incoming.url} está no campo excluded da seleção (descartado pelo editor) — tire-o de lá antes de trocar.`,
    );
  }

  const { section, index } = where;
  const removed = sel[section][index];
  const added: CircleStackItem = { ...incoming, manual: true };
  const nextSection = sel[section].map((it, i) => (i === index ? added : it));
  const selection = { ...sel, [section]: nextSection } as S;

  const warnings: string[] = [];
  const label = SECTION_LABEL[section];
  warnings.push(`Troca manual em ${label}: "${removed.title}" saiu, "${added.title}" entrou (#14851).`);
  const opening = typeof sel.opening === "string" ? sel.opening.trim() : "";
  if (opening && (section === "destaques" || openingMentionsItem(opening, removed))) {
    warnings.push(
      `A abertura (campo opening) foi escrita com "${removed.title}" na seleção — confira e, se ela cita o item que saiu, ` +
        "rode circle-stack-copy.ts --manifest e re-dispare o stack-writer (#14851).",
    );
  }
  if (section !== "destaques" && !added.stackNote?.trim()) {
    warnings.push(
      `${label}: "${added.title}" entrou sem descrição (stackNote) — rode circle-stack-copy.ts --manifest e re-dispare o ` +
        "stack-writer, depois --apply (#14851).",
    );
  }
  return { selection, section, index, removed, added, warnings };
}
