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
 *
 * #15396: `--add URL --section lancamentos|radar|useMelhor` acrescenta sem
 * tirar nada (respeitando o teto da seção) e `--remove URL` tira e grava em
 * `excluded`; `dropStackCopyNote` limpa a nota órfã do `circle-stack-copy.json`.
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

/** #15396: seções em que o `--add` acrescenta (Destaques só mudam por `--swap`). */
export const CIRCLE_STACK_ADD_SECTIONS = ["lancamentos", "useMelhor", "radar"] as const;
export type CircleStackAddSection = (typeof CIRCLE_STACK_ADD_SECTIONS)[number];

export function isCircleStackAddSection(s: string): s is CircleStackAddSection {
  return (CIRCLE_STACK_ADD_SECTIONS as readonly string[]).includes(s);
}

/**
 * Pure (#15396): acrescenta `incoming` no FIM da seção, marcado `manual: true`.
 * Recusa (lança) URL já na seleção, URL descartada em `excluded` e seção já no
 * teto (`caps`, os mesmos `DEFAULT_CAPS` da seleção automática): seção cheia
 * troca por `--swap`. Avisa quando o item entra sem `stackNote`.
 */
export function addCircleStackItem<S extends CircleStackSelection>(
  sel: S,
  section: CircleStackAddSection,
  incoming: CircleStackItem,
  caps: Readonly<Record<CircleStackAddSection, number>>,
): { selection: S; added: CircleStackItem; warnings: string[] } {
  const already = findCircleStackItem(sel, incoming.url);
  if (already) {
    throw new Error(`--add (#15396): ${incoming.url} já está na seleção (${SECTION_LABEL[already.section]}) — URL não repete entre seções.`);
  }
  const inKey = normalizeUrl(incoming.url);
  if ((sel.excluded ?? []).some((e) => typeof e.url === "string" && normalizeUrl(e.url) === inKey)) {
    throw new Error(`--add (#15396): ${incoming.url} está no campo excluded da seleção (descartado pelo editor) — tire-o de lá antes de acrescentar.`);
  }
  const label = SECTION_LABEL[section];
  const current = sel[section] ?? [];
  if (current.length >= caps[section]) {
    throw new Error(
      `--add (#15396): ${label} já tem ${current.length} item(ns), o teto da seção (${caps[section]}) — use --swap URL_SAI --with URL_ENTRA.`,
    );
  }
  const added: CircleStackItem = { ...incoming, manual: true };
  const selection = { ...sel, [section]: [...current, added] } as S;
  const warnings = [`Item acrescentado em ${label}: "${added.title}" (#15396).`];
  if (!added.stackNote?.trim()) {
    warnings.push(
      `${label}: "${added.title}" entrou sem descrição (stackNote) — rode circle-stack-copy.ts --manifest e re-dispare o ` +
        "stack-writer, depois --apply (#15396).",
    );
  }
  return { selection, added, warnings };
}

/**
 * Pure (#15396): tira o item `url` da seção onde está e o grava em `excluded`
 * (com `url` e `title`, para sair também de "Outros destaques da semana", e o
 * motivo em `note`). Recusa URL fora da seleção. Avisa quando a abertura escrita
 * à mão cita o item (ou pode citar: destaque removido), como o `--swap`.
 */
export function removeCircleStackItem<S extends CircleStackSelection>(
  sel: S,
  url: string,
): { selection: S; section: CircleStackSwapSection; removed: CircleStackItem; warnings: string[] } {
  const where = findCircleStackItem(sel, url);
  if (!where) {
    throw new Error(`--remove (#15396): ${url} não está em nenhuma seção da seleção (Destaques, Lançamentos, Use melhor, Radar).`);
  }
  const { section, index } = where;
  const removed = sel[section][index];
  const excluded = [...(sel.excluded ?? []), { url: removed.url, title: removed.title, note: "removido com --remove (#15396)" }];
  const selection = { ...sel, [section]: sel[section].filter((_, i) => i !== index), excluded } as S;
  const label = SECTION_LABEL[section];
  const warnings = [`Item removido de ${label}: "${removed.title}" (gravado em excluded, #15396).`];
  const opening = typeof sel.opening === "string" ? sel.opening.trim() : "";
  if (opening && (section === "destaques" || openingMentionsItem(opening, removed))) {
    warnings.push(
      `A abertura (campo opening) foi escrita com "${removed.title}" na seleção — confira e, se ela cita o item removido, ` +
        "rode circle-stack-copy.ts --manifest e re-dispare o stack-writer (#15396).",
    );
  }
  return { selection, section, removed, warnings };
}

/**
 * Pure (#15396): tira de `circle-stack-copy.json` (texto do `stack-writer`) a
 * nota do item `url`, para o `--apply` não recusar a nota órfã. Devolve o JSON
 * novo, ou `null` quando não há nota desse item (nada a gravar). JSON ilegível
 * lança: a cópia não é reescrita às cegas.
 */
export function dropStackCopyNote(copyRaw: string, url: string): string | null {
  const parsed = JSON.parse(copyRaw) as { notes?: unknown };
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.notes)) return null;
  const key = normalizeUrl(url);
  const notes = parsed.notes.filter(
    (n: unknown) => !(n && typeof n === "object" && typeof (n as { url?: unknown }).url === "string" && normalizeUrl((n as { url: string }).url) === key),
  );
  if (notes.length === parsed.notes.length) return null;
  return JSON.stringify({ ...parsed, notes }, null, 2);
}
