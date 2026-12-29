/**
 * editor-links.ts (#17580)
 *
 * Destino de cada link que o editor mandou para o inbox, a partir dos
 * artefatos da edição (só leitura, sem rede): entrou, trocado por outro, ou
 * cortado e por quê.
 *
 * A lista de links enviados vem de `_internal/tmp-articles-raw.json` (antes de
 * qualquer filtro). "Mesma história" = o que o pipeline já agrupou:
 * `clusters[]` do topic-cluster, `editor_alternates`, `cluster_sources` e as
 * trocas de `editor-link-swaps.json`. O `filter-date-window` descarta o campo
 * `clusters`, por isso ele é lido de `tmp-clustered.json`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { urlKey } from "../fact-check-extra-sources.ts";
import { isNonDescriptiveTitle } from "../placeholder-title-guard.ts";
import type { InvariantViolation } from "../invariant-checks/types.ts";

export const EDITOR_LINK_SWAPS_FILE = "editor-link-swaps.json";

export interface EditorLink {
  url: string;
  title: string;
  summary: string;
  submitted_at?: string;
  submitted_subject?: string;
  verify_verdict?: string;
}

export interface EditorLinkSwap {
  from: string;
  to: string;
  reason: string;
  at: string;
}

export interface EditorLinkFate extends EditorLink {
  status: "entrou" | "trocado" | "cortado";
  /** Seção ou destaque onde o link (ou o substituto) está. */
  where?: string;
  replaced_by?: string;
  reason?: string;
}

type Rec = Record<string, unknown>;

const BUCKET_LABEL: Record<string, string> = {
  lancamento: "LANÇAMENTOS",
  radar: "RADAR",
  use_melhor: "USE MELHOR",
  video: "VÍDEOS",
};
const BUCKETS = Object.keys(BUCKET_LABEL);

/** Ordem em que o item passa pelos artefatos; o último que o tem diz onde sumiu. */
const STAGE_FILES = [
  "tmp-articles-raw.json",
  "tmp-articles-expanded.json",
  "tmp-dedup-output.json",
  "tmp-categorized.json",
  "tmp-clustered.json",
  "tmp-filtered.json",
  "tmp-dates-reviewed.json",
  "tmp-finalized.json",
  "01-categorized.json",
  "01-approved.json",
  "01-approved-capped.json",
];

function readJson(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const list = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter((x): x is Rec => !!x && typeof x === "object") : []);
const flat = (item: Rec): Rec =>
  item.article && typeof item.article === "object" ? { ...item, ...(item.article as Rec) } : item;

/** Todo objeto com `url` que é um ITEM (ignora `removed`, `clusters` e fontes anexadas). */
function collectItems(node: unknown, out: Rec[] = []): Rec[] {
  if (Array.isArray(node)) for (const n of node) collectItems(n, out);
  else if (node && typeof node === "object") {
    const obj = node as Rec;
    if (typeof obj.url === "string") {
      out.push(flat(obj));
      return out;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "removed" || k === "removals" || k === "clusters" || k === "editorSubmittedLost") continue;
      collectItems(v, out);
    }
  }
  return out;
}

/** Links do inbox do editor, na ordem do pool bruto. Título/veredito: o melhor visto depois. */
export function readEditorLinks(internalDir: string): EditorLink[] {
  const out = new Map<string, EditorLink>();
  for (const file of ["tmp-articles-raw.json", "01-approved.json"]) {
    // O approved só entra sem o pool bruto (edição antiga ou retomada).
    if (file === "01-approved.json" && out.size > 0) break;
    for (const a of collectItems(readJson(join(internalDir, file)))) {
      if (a.flag !== "editor_submitted") continue;
      const key = urlKey(str(a.url));
      if (out.has(key)) continue;
      out.set(key, {
        url: str(a.url),
        title: "",
        summary: "",
        submitted_at: str(a.submitted_at) || undefined,
        submitted_subject: str(a.submitted_subject) || undefined,
      });
    }
  }
  for (const file of STAGE_FILES) {
    for (const a of collectItems(readJson(join(internalDir, file)))) {
      const link = out.get(urlKey(str(a.url)));
      if (!link) continue;
      const title = str(a.title);
      if (title && !isNonDescriptiveTitle(title) && !/^\(inbox/i.test(title)) link.title = title;
      if (str(a.summary)) link.summary = str(a.summary);
      if (str(a.verify_verdict)) link.verify_verdict = str(a.verify_verdict);
    }
  }
  return [...out.values()].map((l) => ({ ...l, title: l.title || l.submitted_subject || l.url }));
}

export function readEditorLinkSwaps(internalDir: string): EditorLinkSwap[] {
  const raw = readJson(join(internalDir, EDITOR_LINK_SWAPS_FILE)) as { swaps?: unknown } | undefined;
  return list(raw?.swaps) as unknown as EditorLinkSwap[];
}

/** Grupos de URLs (chave normalizada) da mesma história, já com fusão transitiva. */
export function readStoryGroups(internalDir: string): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  const join_ = (urls: string[]): void => {
    const keys = urls.filter(Boolean).map(urlKey);
    if (keys.length < 2) return;
    const merged = new Set(keys.flatMap((k) => [k, ...(groups.get(k) ?? [])]));
    for (const k of merged) groups.set(k, merged);
  };
  const clustered = readJson(join(internalDir, "tmp-clustered.json")) as Rec | undefined;
  for (const c of list(clustered?.clusters)) {
    join_(Array.isArray(c.member_urls) ? (c.member_urls as unknown[]).map(str) : []);
  }
  for (const file of ["01-approved.json", "01-approved-capped.json"]) {
    for (const a of collectItems(readJson(join(internalDir, file)))) {
      const mates = [...list(a.editor_alternates), ...list(a.cluster_sources)].map((m) => str(m.url));
      join_([str(a.url), str(a.editor_submitted_url), ...mates]);
    }
  }
  for (const s of readEditorLinkSwaps(internalDir)) join_([s.from, s.to]);
  return groups;
}

interface Placed {
  url: string;
  where: string;
  item: Rec;
}

/** Itens do approved (capped primeiro) com a seção de cada um. */
function placedItems(approved: unknown): Placed[] {
  const a = (approved ?? {}) as Rec;
  const out: Placed[] = [];
  list(a.highlights).forEach((h, i) => {
    const item = flat(h);
    out.push({ url: str(item.url), where: `DESTAQUE ${i + 1}`, item });
  });
  for (const b of BUCKETS) {
    for (const h of list(a[b])) out.push({ url: str(flat(h).url), where: BUCKET_LABEL[b], item: flat(h) });
  }
  return out;
}

function mdUrlKeys(md: string): Set<string> {
  return new Set([...md.matchAll(/https?:\/\/[^\s)\]<>"]+(?:\([^\s)]*\)[^\s)\]<>"]*)*/g)].map((m) => urlKey(m[0])));
}

interface CutContext {
  internalDir: string;
  inApproved: Set<string>;
  inCapped: Set<string>;
}

/** Remoção de `url` gravada por um passo que corta item (arquivo de `_internal/`). */
function removalRecords(internalDir: string, url: string): { notRead?: string; cap?: string; lancamento?: string } {
  const key = urlKey(url);
  const match = (e: Rec): boolean => urlKey(str(e.url)) === key;
  const file = (name: string): Rec => (readJson(join(internalDir, name)) ?? {}) as Rec;
  const dropped = list(file("source-not-read-dropped.json").dropped).find(match);
  const cap = list(file("02-caps-removed.json").removed).find(match);
  return {
    notRead: dropped && `página não lida, descartado pela rodada --no-gates (${str(dropped.reason)})`,
    cap: cap && `teto da seção (${str(cap.reason)})`,
    lancamento: Object.values(file("02-lancamentos-removed.json")).some((v) => list(v).some(match))
      ? "recusado em LANÇAMENTOS (validate-lancamentos)"
      : undefined,
  };
}

/**
 * Link trocado cujo substituto saiu do texto depois. A causa do corte só entra
 * se algum arquivo a registrou: o motivo da troca não explica o corte.
 */
function swappedThenCutReason(swap: EditorLinkSwap, swaps: EditorLinkSwap[], ctx: CutContext): string {
  let to = swap.to;
  const seen = new Set([urlKey(swap.from)]);
  while (!seen.has(urlKey(to))) {
    seen.add(urlKey(to));
    to = swaps.filter((s) => urlKey(s.from) === urlKey(to)).at(-1)?.to ?? to;
  }
  const r = removalRecords(ctx.internalDir, to);
  // Item ainda no capped: registro de teto/LANÇAMENTOS é anterior à troca.
  const cause = r.notRead ?? (ctx.inCapped.has(urlKey(to)) ? undefined : (r.cap ?? r.lancamento));
  const base = `trocado por ${to} (${swap.reason}), e o substituto foi depois cortado do texto`;
  return cause ? `${base}: ${cause}` : base;
}

/** Motivo registrado pelo pipeline para o link não estar no texto. */
function cutReason(link: EditorLink, ctx: CutContext): string {
  const key = urlKey(link.url);
  const match = (e: Rec): boolean => urlKey(str(e.url)) === key;
  const file = (name: string): Rec => (readJson(join(ctx.internalDir, name)) ?? {}) as Rec;

  const records = removalRecords(ctx.internalDir, link.url);
  if (records.notRead) return records.notRead;
  if (ctx.inCapped.has(key)) return "retirado do texto depois da aprovação (corte no gate ou na escrita)";
  if (records.cap) return records.cap;
  if (ctx.inApproved.has(key)) return "está no 01-approved.json e não no 01-approved-capped.json (teto da seção ou retirado depois)";

  if (records.lancamento) return records.lancamento;

  const windowDrop =
    list(file("tmp-filtered.json").removed).find(match) ??
    list((file("tmp-dates-reviewed.json").stats as Rec | undefined)?.removals).find(match);
  if (windowDrop) return `fora da janela de data (${str(windowDrop.detail)})`;

  for (const c of list(file("tmp-clustered.json").clusters)) {
    const members = Array.isArray(c.member_urls) ? (c.member_urls as unknown[]).map(str) : [];
    if (urlKey(str(c.top_url)) !== key && members.some((u) => urlKey(u) === key)) {
      return `agrupado como a mesma história de ${str(c.top_url)} (topic-cluster), que também não está no texto`;
    }
  }

  const dedup = list(file("tmp-dedup-output.json").removed).find(match);
  if (dedup) return `dedup (${str(dedup.dedup_note) || "sem nota"})`;

  let last = "";
  for (const name of STAGE_FILES) {
    if (collectItems(file(name)).some(match)) last = name;
  }
  const verdict = link.verify_verdict && link.verify_verdict !== "accessible" ? `; verificação de acesso: ${link.verify_verdict}` : "";
  return (last ? `motivo não registrado, último artefato com o link: ${last}` : "motivo não registrado") + verdict;
}

export function resolveEditorLinkFates(editionDir: string): EditorLinkFate[] {
  const internalDir = join(editionDir, "_internal");
  const links = readEditorLinks(internalDir);
  if (links.length === 0) return [];
  const mdPath = join(editionDir, "02-reviewed.md");
  const md = existsSync(mdPath) ? mdUrlKeys(readFileSync(mdPath, "utf8")) : new Set<string>();
  const approved = placedItems(readJson(join(internalDir, "01-approved.json")));
  const capped = placedItems(readJson(join(internalDir, "01-approved-capped.json")));
  const placed = [...capped, ...approved];
  const groups = readStoryGroups(internalDir);
  const swaps = readEditorLinkSwaps(internalDir);
  const editorKeys = new Set(links.map((l) => urlKey(l.url)));
  const whereOf = (key: string): string | undefined => placed.find((p) => urlKey(p.url) === key)?.where;
  const ctx: CutContext = {
    internalDir,
    inApproved: new Set(approved.map((p) => urlKey(p.url))),
    inCapped: new Set(capped.map((p) => urlKey(p.url))),
  };

  return links.map((link): EditorLinkFate => {
    const key = urlKey(link.url);
    if (md.has(key)) return { ...link, status: "entrou", where: whereOf(key) };
    const swap = swaps.filter((s) => urlKey(s.from) === key).at(-1);
    const mates = [...(groups.get(key) ?? [])].filter((k) => k !== key);
    const replacement =
      (swap && md.has(urlKey(swap.to)) ? swap.to : undefined) ??
      placed.find((p) => mates.includes(urlKey(p.url)) && md.has(urlKey(p.url)))?.url ??
      // Troca feita à mão: o item copiado carrega o assunto do e-mail do original.
      placed.find(
        (p) =>
          !!link.submitted_subject &&
          str(p.item.submitted_subject) === link.submitted_subject &&
          !editorKeys.has(urlKey(p.url)) &&
          md.has(urlKey(p.url)),
      )?.url;
    if (!replacement) {
      // Sem 02-reviewed.md nada foi cortado do texto ainda.
      const reason = !swap ? cutReason(link, ctx) : md.size > 0 ? swappedThenCutReason(swap, swaps, ctx) : swap.reason;
      return { ...link, status: "cortado", reason };
    }
    const reason = swap?.reason ?? cutReason(link, ctx);
    return { ...link, status: "trocado", replaced_by: replacement, where: whereOf(urlKey(replacement)), reason };
  });
}

/** Uma linha por link, para o resumo do gate. @pure */
export function formatEditorLinkFates(fates: EditorLinkFate[]): string[] {
  return fates.map((f) => {
    const head = `"${f.title}" ${f.url}`;
    const where = f.where ? ` (${f.where})` : "";
    if (f.status === "entrou") return `entrou${where}: ${head}`;
    if (f.status === "trocado") return `trocado por ${f.replaced_by}${where}: ${head}. Motivo: ${f.reason}`;
    return `cortado: ${head}. Motivo: ${f.reason}`;
  });
}

/** Invariante Stage 4 `editor-link-fate` (warning): o gate sempre mostra o destino de cada envio. */
export function checkEditorLinkFate(editionDir: string): InvariantViolation[] {
  const fates = resolveEditorLinkFates(editionDir);
  if (fates.length === 0) return [];
  return [
    {
      rule: "editor-link-fate",
      message:
        `links enviados pelo editor (${fates.length}), mostrar um por linha no resumo do gate:\n` +
        formatEditorLinkFates(fates).map((l) => `- ${l}`).join("\n"),
      source_issue: "#17580",
      severity: "warning",
      file: join(editionDir, "02-reviewed.md"),
    },
  ];
}
