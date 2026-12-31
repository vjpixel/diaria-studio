#!/usr/bin/env npx tsx
/**
 * swap-pool-link.ts (#17580)
 *
 * Troca o LINK de um item de pool (LANÇAMENTOS, RADAR, USE MELHOR, VÍDEOS)
 * cuja página não pôde ser lida. Item enviado pelo editor: os outros links que
 * ele mandou sobre a mesma história são tentados PRIMEIRO; o `--replacement`
 * (fonte de fora) só vale se nenhum deles for legível.
 *
 * Grava `01-approved.json` e `01-approved-capped.json` (e o link em
 * `02-reviewed.md`/`02-draft.md`, se já existirem) e registra a troca em
 * `_internal/editor-link-swaps.json`. Destaque: usar `swap-destaque-link.ts`.
 * O motivo gravado aparece no gate (`editor-link-fate`): na troca manual vem de
 * `--reason-file`; "página não lida" é exclusivo do `--auto`.
 * Item do 4º post (`## um`): o post não é reescrito, o comando sai em `next_steps`.
 *
 * Uso:
 *   --edition-dir DIR --auto          todo item de pool do editor com download falho (Etapa 2)
 *   --edition-dir DIR --url-file F [--replacement-file F] [--title-file F] [--summary-file F] [--reason-file F]
 *
 * Exit: 0 ok (com `--auto`, também sem nada a trocar); 1 sem substituto legível;
 * 2 uso errado ou edição ilegível.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expandFileArgs, isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { writeFilesVerified, type VerifiedWrite } from "./lib/write-files-verified.ts";
import { fetchSourceText } from "./fetch-source-text.ts";
import { urlKey } from "./lib/fact-check-extra-sources.ts";
import { titleFromSubmittedSubject } from "./enrich-inbox-articles.ts";
import { isOfficialLancamentoUrl } from "./lib/launch-heuristics.ts";
import { POOL_BUCKETS, prefetchPoolSources, readPoolSourcesManifest, type PoolBucket } from "./lib/diaria/pool-sources.ts";
import { SOURCE_TEXT_MIN_WORDS } from "./lib/diaria/source-readability.ts";
import {
  EDITOR_LINK_SWAPS_FILE,
  readEditorLinkSwaps,
  readEditorLinks,
  readStoryGroups,
  type EditorLink,
} from "./lib/diaria/editor-links.ts";
import { readUseMelhorPostState } from "./lib/use-melhor-post.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "swap-pool-link.ts"); // #17821

type Rec = Record<string, unknown>;

export interface SwapRequest {
  url: string;
  replacement?: string;
  title?: string;
  summary?: string;
  /** Motivo da troca manual, como o gate vai mostrar. Ignorado com `unread`. */
  reason?: string;
  /** Troca disparada por download falho (`--auto`). */
  unread?: boolean;
}

export interface SwapOutcome {
  url: string;
  swapped: boolean;
  to?: string;
  origin?: "editor_link" | "replacement";
  notes: string[];
  next_steps?: string[];
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/** Campos que descrevem a página antiga e não valem para a nova. */
const STALE_FIELDS = [
  "verify_verdict",
  "verify_note",
  "source_readable",
  "source_unreadable_reason",
  "date",
  "published_at",
  "date_unverified",
  "title_raw",
];

const itemUrl = (item: unknown): string => {
  const o = (item ?? {}) as { url?: unknown; article?: { url?: unknown } };
  const u = o.article?.url ?? o.url;
  return typeof u === "string" ? u : "";
};

function findPoolItem(approved: Rec, url: string): { bucket: PoolBucket; index: number; item: Rec } | null {
  for (const bucket of POOL_BUCKETS) {
    const arr = approved[bucket];
    if (!Array.isArray(arr)) continue;
    const index = arr.findIndex((i) => urlKey(itemUrl(i)) === urlKey(url));
    if (index >= 0) return { bucket, index, item: arr[index] as Rec };
  }
  return null;
}

/** Troca o link (e título/descrição) do bloco do item; `null` se a URL não está no MD. @pure */
export function swapInMarkdown(md: string, oldUrl: string, next: { url: string; title: string; summary: string }): string | null {
  const eol = md.includes("\r\n") ? "\r\n" : "\n";
  const lines = md.split(/\r?\n/);
  const at = lines.findIndex((l) => l.includes(`](${oldUrl})`));
  if (at < 0) return null;
  const title = next.title.replace(/[[\]]/g, "").replace(/\s+/g, " ").trim();
  lines[at] = lines[at].replace(
    /\[[^\]]*\]\([^\s]*\)/,
    () => `[${title}](${next.url})`,
  );
  // Descrição = linha colada ao título; a antiga descreve a outra página.
  const desc = lines[at + 1];
  if (next.summary && desc && desc.trim() && !/\]\(https?:|^\*\*/.test(desc.trim())) {
    lines[at + 1] = next.summary.replace(/\s+/g, " ").trim();
  }
  return lines.join(eol);
}

async function readable(url: string, fetchImpl: typeof fetch | undefined): Promise<string | null> {
  const r = await fetchSourceText(url, fetchImpl);
  if (!r.ok) return r.message;
  if (r.paywall.completeness === "preview") return "só a prévia do paywall";
  if (r.paywall.words < SOURCE_TEXT_MIN_WORDS) return `texto curto (${r.paywall.words} palavras)`;
  return null;
}

export async function swapPoolLink(
  editionDir: string,
  req: SwapRequest,
  opts: { fetchImpl?: typeof fetch; now?: () => Date } = {},
): Promise<SwapOutcome> {
  // Sem padrão próprio: `fetchSourceText` baixa pelo safeFetch (#16379).
  const { fetchImpl } = opts;
  const internalDir = join(editionDir, "_internal");
  const paths = ["01-approved.json", "01-approved-capped.json"].map((f) => join(internalDir, f));
  const datas = paths.map((p) => (existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Rec) : null));
  const [approved, capped] = datas;
  if (!approved) throw new Error(`ausente: ${paths[0]}`);
  const outcome: SwapOutcome = { url: req.url, swapped: false, notes: [] };

  for (const data of datas) {
    const highlights = Array.isArray(data?.highlights) ? (data!.highlights as unknown[]) : [];
    if (highlights.some((h) => urlKey(itemUrl(h)) === urlKey(req.url))) {
      throw new Error(`${req.url} é destaque: usar swap-destaque-link.ts`);
    }
  }
  const found = (capped && findPoolItem(capped, req.url)) || findPoolItem(approved, req.url);
  if (!found) throw new Error(`${req.url} não está nas seções de 01-approved(-capped).json`);

  const links = readEditorLinks(internalDir);
  const isEditor = found.item.flag === "editor_submitted" || links.some((l) => urlKey(l.url) === urlKey(req.url));
  const group = readStoryGroups(internalDir).get(urlKey(req.url)) ?? new Set<string>();
  // Já na edição = destaque ou seção do capped. Sobra só no approved (cortado pelo teto) pode entrar.
  const inUse = new Set(
    [
      ...datas.flatMap((d) => (Array.isArray(d?.highlights) ? (d!.highlights as unknown[]) : [])),
      ...POOL_BUCKETS.flatMap((b) => (Array.isArray(capped?.[b]) ? (capped![b] as unknown[]) : [])),
    ].map((i) => urlKey(itemUrl(i))),
  );
  const officialOnly = found.bucket === "lancamento";

  const candidates: Array<{ link: EditorLink; origin: "editor_link" | "replacement" }> = (isEditor ? links : [])
    .filter((l) => urlKey(l.url) !== urlKey(req.url) && group.has(urlKey(l.url)) && !inUse.has(urlKey(l.url)))
    .sort((a, b) => Number(b.verify_verdict === "accessible") - Number(a.verify_verdict === "accessible"))
    .map((link) => ({ link, origin: "editor_link" }));
  if (req.replacement) {
    candidates.push({
      link: { url: req.replacement, title: req.title ?? "", summary: req.summary ?? "" },
      origin: "replacement",
    });
  }

  let chosen: (typeof candidates)[number] | undefined;
  for (const c of candidates) {
    if (inUse.has(urlKey(c.link.url))) {
      outcome.notes.push(`${c.link.url}: já está na edição`);
      continue;
    }
    if (officialOnly && !isOfficialLancamentoUrl(c.link.url)) {
      outcome.notes.push(`${c.link.url}: LANÇAMENTOS só aceita link oficial`);
      continue;
    }
    const problem = await readable(c.link.url, fetchImpl);
    if (problem) {
      outcome.notes.push(`${c.link.url}: ${problem}`);
      continue;
    }
    chosen = c;
    break;
  }
  if (!chosen) {
    if (candidates.length === 0) outcome.notes.push("nenhum outro link do editor sobre a mesma história");
    return outcome;
  }

  // --title/--summary (em português, no gate) valem também para o link do editor.
  // Sem título de página, `readEditorLinks` devolve o assunto cru do e-mail (#17671).
  const { url: linkUrl, title: linkTitle, submitted_subject: subject } = chosen.link;
  const pageTitle =
    subject && linkTitle === subject
      ? (titleFromSubmittedSubject({ url: linkUrl, flag: "editor_submitted", submitted_subject: subject }) ?? "")
      : linkTitle;
  const title = (req.title || pageTitle).trim();
  const summary = (req.summary || chosen.link.summary).trim();
  if (!title || title === chosen.link.url) throw new Error(`sem título para ${chosen.link.url}: passar --title-file`);

  const next: Rec = { ...found.item };
  delete next.article;
  Object.assign(next, (found.item.article as Rec | undefined) ?? {});
  for (const f of STALE_FIELDS) delete next[f];
  Object.assign(next, { url: chosen.link.url, title, summary });
  if (chosen.link.verify_verdict) next.verify_verdict = chosen.link.verify_verdict;
  if (Array.isArray(next.editor_alternates)) {
    next.editor_alternates = (next.editor_alternates as Rec[]).filter((a) => urlKey(String(a.url)) !== urlKey(chosen!.link.url));
  }

  // Lido antes das escritas: o 4º post (`## um`) continua no link antigo.
  const umUrl = readUseMelhorPostState(editionDir)?.item?.url;
  const isUmItem = !!umUrl && urlKey(umUrl) === urlKey(req.url);
  let reviewedSwapped = false;

  const writes: VerifiedWrite[] = [];
  datas.forEach((data, i) => {
    if (!data) return;
    // Sem duplicata: a entrada antiga da URL nova sai antes da troca.
    for (const b of POOL_BUCKETS) {
      if (Array.isArray(data[b])) data[b] = (data[b] as unknown[]).filter((x) => urlKey(itemUrl(x)) !== urlKey(chosen!.link.url));
    }
    const at = findPoolItem(data, req.url);
    if (at) (data[at.bucket] as unknown[])[at.index] = next;
    // O approved é o registro completo: item que só o capped tinha passa a existir nos dois.
    else if (i === 0) data[found.bucket] = [...(Array.isArray(data[found.bucket]) ? (data[found.bucket] as unknown[]) : []), next];
    else return;
    writes.push({ path: paths[i], content: JSON.stringify(data, null, 2) + "\n" });
  });
  for (const name of ["02-reviewed.md", join("_internal", "02-draft.md")]) {
    const path = join(editionDir, name);
    if (!existsSync(path)) continue;
    const swapped = swapInMarkdown(readFileSync(path, "utf8"), req.url, { url: chosen.link.url, title, summary });
    if (swapped === null) continue;
    writes.push({ path, content: swapped });
    if (name === "02-reviewed.md") reviewedSwapped = true;
  }
  const entry = {
    from: req.url,
    to: chosen.link.url,
    // Uma linha só: o gate lista um link por linha.
    reason: req.unread
      ? "página não lida; outro link enviado pelo editor"
      : ["troca manual", req.reason?.replace(/\s+/g, " ").trim()].filter(Boolean).join(": "),
    at: (opts.now ?? (() => new Date()))().toISOString(),
  };
  writes.push({
    path: join(internalDir, EDITOR_LINK_SWAPS_FILE),
    content: JSON.stringify({ swaps: [...readEditorLinkSwaps(internalDir), entry] }, null, 2) + "\n",
  });
  writeFilesVerified(writes, "swap-pool-link");
  // Baixa o texto da URL nova para o writer-pool e o source-not-read.
  await prefetchPoolSources(capped ?? approved, internalDir, { fetchImpl });

  const next_steps: string[] = [];
  if (isUmItem) {
    // `--url` mantém o item no 4º post, mas só vale se o link novo está no 02-reviewed.md.
    const pick = reviewedSwapped ? ` --url ${shellQuote(chosen.link.url)}` : "";
    next_steps.push(
      `O item trocado é o do 4º post social (## um), que segue com o link antigo: ` +
        `npx tsx scripts/refresh-use-melhor-post.ts --edition-dir ${shellQuote(editionDir)}${pick} ` +
        `e seguir o plano que ele imprimir.`,
    );
  }

  return { ...outcome, swapped: true, to: chosen.link.url, origin: chosen.origin, next_steps };
}

/** Todo item de pool do editor cujo download falhou (manifest de `pool-sources/`). */
export async function swapUnreadEditorLinks(
  editionDir: string,
  opts: { fetchImpl?: typeof fetch; now?: () => Date } = {},
): Promise<SwapOutcome[]> {
  const internalDir = join(editionDir, "_internal");
  const cappedPath = join(internalDir, "01-approved-capped.json");
  if (!existsSync(cappedPath)) throw new Error(`ausente: ${cappedPath}`);
  const capped = JSON.parse(readFileSync(cappedPath, "utf8")) as Rec;
  const editor = new Set(readEditorLinks(internalDir).map((l) => urlKey(l.url)));
  const unread = readPoolSourcesManifest(internalDir).filter(
    (e) =>
      e.status === "blocked" ||
      e.status === "error" ||
      (e.status === "ok" && (e.completeness === "preview" || (e.words ?? SOURCE_TEXT_MIN_WORDS) < SOURCE_TEXT_MIN_WORDS)),
  );
  const out: SwapOutcome[] = [];
  for (const e of unread) {
    const found = findPoolItem(capped, e.url);
    if (!found || !(found.item.flag === "editor_submitted" || editor.has(urlKey(e.url)))) continue;
    try {
      out.push(await swapPoolLink(editionDir, { url: e.url, unread: true }, opts));
    } catch (err) {
      // Um item sem título ou inconsistente não impede a troca dos demais.
      out.push({ url: e.url, swapped: false, notes: [(err as Error).message] });
    }
  }
  return out;
}

export async function main(argv: string[], opts: { fetchImpl?: typeof fetch } = {}): Promise<number> {
  const args = parseArgs(expandFileArgs(argv, ["url", "replacement", "title", "summary", "reason"]));
  const dir = args.values["edition-dir"];
  const url = args.values.url;
  const auto = args.flags.has("auto");
  if (!dir || (!auto && !url)) {
    console.error("Uso: swap-pool-link.ts --edition-dir DIR (--auto | --url-file F [--replacement-file F] [--title-file F] [--summary-file F] [--reason-file F])");
    return 2;
  }
  if (auto && args.values.reason !== undefined) {
    console.error("swap-pool-link: --reason-file vale só na troca manual (--auto grava \"página não lida\")");
    return 2;
  }
  try {
    const editionDir = resolve(dir);
    const results = auto
      ? await swapUnreadEditorLinks(editionDir, opts)
      : [
          await swapPoolLink(
            editionDir,
            {
              url: url!,
              replacement: args.values.replacement,
              title: args.values.title,
              summary: args.values.summary,
              reason: args.values.reason,
            },
            opts,
          ),
        ];
    console.log(JSON.stringify({ changed: results.some((r) => r.swapped), results }, null, 2));
    return !auto && !results[0].swapped ? 1 : 0;
  } catch (e) {
    console.error(`swap-pool-link: ${(e as Error).message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
