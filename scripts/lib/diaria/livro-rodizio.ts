/**
 * scripts/lib/diaria/livro-rodizio.ts (#16243)
 *
 * Rodízio de livros no slot 2 da diária: um box por livro da curadoria
 * (`seed/books/livros-ia.json`), e o slot recebe o livro que está há mais
 * tempo sem sair. Aqui vivem o inventário dos boxes (quem vale, quem está
 * quebrado, que livro não tem box), o histórico lido dos
 * `_internal/box-selection.json` das edições e a escolha. A precedência no
 * slot (pins, Retrospectiva) é de `scripts/select-boxes-by-clicks.ts`.
 *
 * O box se liga ao livro pelo campo `livro_id:` do header (o `id` da
 * curadoria). A chave não é `livro:` porque as notas dos boxes já escrevem
 * `Livro: "Título", de Autor` no começo de linha, e o parser de header leria
 * a nota como campo. Spec: `context/snippets/README.md`.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { enumerateEditionDirs } from "../find-current-edition.ts";
import { isValidEditionDir } from "../edition-utils.ts";
import {
  hasMisplacedHeaderComment,
  parseBoxHeaderField,
  readBoxTituloFlag,
  readSnippetExpiry,
  resolveSnippetAudience,
  stripHeaderBlock,
  DEFAULT_SNIPPET_AUDIENCE,
} from "../shared/snippet-header.ts";
import { findRawHtmlTag, findTemplatePlaceholder, isNonBoxSnippetFileName } from "../shared/non-box-snippets.ts";
import { findPrivateClaudeLink } from "../shared/private-claude-link.ts";

export const LIVRO_BOX_HEADER_KEY = "livro_id";
export const LIVRO_BOX_CATEGORY = "Recomendação de Leitura";

export interface CuratedBook {
  id: string;
  title: string;
  link: string;
}

/** Lê a curadoria. LANÇA se o arquivo falta, não parseia ou não tem livros —
 * o caller decide o que fazer (nunca tratar como "zero livros"). */
export function loadCuratedBooks(path: string): CuratedBook[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { books?: unknown };
  const books = (Array.isArray(raw.books) ? raw.books : []).filter(
    (b): b is CuratedBook =>
      !!b && typeof b.id === "string" && typeof b.title === "string" && typeof b.link === "string",
  );
  if (books.length === 0) throw new Error(`${path}: nenhum livro em "books"`);
  return books;
}

/**
 * `boxes_divulgacao_auto.rodizio_livros` cru → config. `null` = desligado
 * (ausente ou `enabled: false`); `"invalid"` = presente sem `min_boxes`
 * inteiro > 0 (o caller avisa e trata como desligado).
 */
export function parseRodizioLivrosConfig(raw: unknown): { minBoxes: number } | "invalid" | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as { enabled?: unknown; min_boxes?: unknown };
  if (o.enabled === false) return null;
  return Number.isInteger(o.min_boxes) && (o.min_boxes as number) > 0 ? { minBoxes: o.min_boxes as number } : "invalid";
}

const asinOf = (url: string): string | null => /\/dp\/([A-Z0-9]{10})(?:[/?]|$)/.exec(url)?.[1] ?? null;

/** 1º parágrafo do box: `[**Título**](url), de Autor.` */
const TITLE_RE = /^\[\*\*([^*\n]+)\*\*\]\((https?:\/\/[^)\s]+)\)(.*)$/;

/**
 * Motivos pelos quais o box de `book` não entra no rodízio (`[]` = válido).
 * O formato é o do box de recomendação de leitura: `categoria:`/`titulo:
 * false` no header; no corpo, título em negrito com link de produto e autor,
 * um parágrafo sobre quem escreveu e um sobre o livro.
 */
export function livroBoxProblems(content: string, book: CuratedBook, editionIsoDate: string | null): string[] {
  const problems: string[] = [];
  if (hasMisplacedHeaderComment(content)) return ["header fora da 1ª linha"];
  if (parseBoxHeaderField(content, "categoria")?.toLowerCase() !== LIVRO_BOX_CATEGORY.toLowerCase()) {
    problems.push(`header sem "categoria: ${LIVRO_BOX_CATEGORY}"`);
  }
  if (readBoxTituloFlag(content) !== false) problems.push('header sem "titulo: false"');
  if (parseBoxHeaderField(content, "runtime")?.toLowerCase() === "false") problems.push("runtime: false");
  if (editionIsoDate && readSnippetExpiry(content, editionIsoDate).status === "expired") problems.push("expirado");

  const body = stripHeaderBlock(content).replace(/<!--[\s\S]*?-->/g, "").replace(/\r\n/g, "\n").trim();
  const urls = body.match(/https?:\/\/[^)\s]+/g) ?? [];
  if (resolveSnippetAudience(content, urls).audience !== DEFAULT_SNIPPET_AUDIENCE) problems.push("audiência diferente da diária");
  if (findRawHtmlTag(body)) problems.push("HTML cru no corpo");
  if (findTemplatePlaceholder(body)) problems.push("marcador de template no corpo");
  if (findPrivateClaudeLink(body)) problems.push("link privado do claude.ai");

  const paragraphs = body.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.some((p) => p.replace(/\*/g, "").trim().toLowerCase() === LIVRO_BOX_CATEGORY.toLowerCase())) {
    problems.push("formato antigo: rótulo de recomendação dentro do corpo");
  }
  const title = TITLE_RE.exec(paragraphs.find((p) => p.startsWith("[")) ?? "");
  if (!title || paragraphs[0] !== title[0]) {
    problems.push("1º parágrafo não é título em negrito com link, seguido do autor");
  } else {
    const [, , url, rest] = title;
    const bookAsin = asinOf(book.link);
    if (!/^https:\/\/www\.amazon\.com\.br\/dp\//.test(url) || !/[?&]tag=diaria-20(&|$)/.test(url)) {
      problems.push("link não é o longo da Amazon com tag=diaria-20");
    } else if (bookAsin && asinOf(url) !== bookAsin) {
      problems.push(`link aponta para outro produto (curadoria: ${bookAsin})`);
    }
    if (!/[\p{L}]/u.test(rest)) problems.push("título sem autor");
  }
  if (paragraphs.length < 3) problems.push("faltam os parágrafos sobre o autor e sobre o livro");
  return problems;
}

export interface LivroBoxInventory {
  books: CuratedBook[];
  /** id do livro → arquivo do box válido (o 1º em ordem alfabética). */
  validByBook: Map<string, string>;
  /** Todo arquivo com `livro_id:` de um livro da curadoria, válido ou não —
   * o histórico e o filtro do ranking usam este. */
  bookIdByFile: Map<string, string>;
  broken: { file: string; reasons: string[] }[];
  /** Livros sem nenhum box válido, na ordem da curadoria. */
  missing: CuratedBook[];
}

export function scanLivroBoxes(opts: {
  snippetsDir: string;
  books: CuratedBook[];
  editionIsoDate: string | null;
}): LivroBoxInventory {
  const byId = new Map(opts.books.map((b) => [b.id, b]));
  const validByBook = new Map<string, string>();
  const bookIdByFile = new Map<string, string>();
  const broken: LivroBoxInventory["broken"] = [];
  const files = existsSync(opts.snippetsDir)
    ? readdirSync(opts.snippetsDir).filter((f) => f.endsWith(".md") && f !== "README.md" && !isNonBoxSnippetFileName(f))
    : [];
  for (const file of files.sort()) {
    let content: string;
    try {
      content = readFileSync(join(opts.snippetsDir, file), "utf8");
    } catch (e) {
      broken.push({ file, reasons: [`ilegível: ${(e as Error).message}`] });
      continue;
    }
    const id = parseBoxHeaderField(content, LIVRO_BOX_HEADER_KEY);
    if (id === null) continue;
    const book = byId.get(id);
    if (!book) {
      broken.push({ file, reasons: [`${LIVRO_BOX_HEADER_KEY} "${id}" não existe na curadoria`] });
      continue;
    }
    bookIdByFile.set(file, id);
    const reasons = livroBoxProblems(content, book, opts.editionIsoDate);
    if (reasons.length > 0) broken.push({ file, reasons });
    else if (!validByBook.has(id)) validByBook.set(id, file);
  }
  return { books: opts.books, validByBook, bookIdByFile, broken, missing: opts.books.filter((b) => !validByBook.has(b.id)) };
}

/**
 * Última edição (AAMMDD) em que cada livro saiu, lida dos
 * `_internal/box-selection.json` das edições ANTERIORES à corrente — a
 * própria edição fica de fora para o re-stitch dar o mesmo resultado. Entra
 * qualquer slot, em qualquer modo (inclusive troca manual por
 * `apply-box-slot.ts`). Arquivo ausente = edição sem registro; arquivo
 * ilegível vai em `unreadable`.
 */
export function readLivroHistory(opts: {
  editionsDir: string;
  currentAammdd: string;
  bookIdByFile: ReadonlyMap<string, string>;
}): { lastSeen: Map<string, string>; unreadable: string[] } {
  const lastSeen = new Map<string, string>();
  const unreadable: string[] = [];
  const earlier = [...enumerateEditionDirs(opts.editionsDir)]
    .filter(([aammdd]) => isValidEditionDir(aammdd) && aammdd < opts.currentAammdd)
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [aammdd, dir] of earlier) {
    const path = join(dir, "_internal", "box-selection.json");
    if (!existsSync(path)) continue;
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(path, "utf8"));
    } catch {
      unreadable.push(aammdd);
      continue;
    }
    if (!Array.isArray(entries)) {
      unreadable.push(aammdd);
      continue;
    }
    for (const e of entries as { file?: unknown }[]) {
      const id = typeof e?.file === "string" ? opts.bookIdByFile.get(e.file) : undefined;
      if (id) lastSeen.set(id, aammdd);
    }
  }
  return { lastSeen, unreadable };
}

/**
 * O livro há mais tempo sem sair: quem nunca saiu vem antes; depois, a última
 * saída mais antiga. Empate segue a ordem da curadoria. Como o escolhido vai
 * para o fim da fila, nenhum livro repete antes de todos os outros saírem.
 */
export function pickRodizioBook(opts: {
  inventory: LivroBoxInventory;
  lastSeen: ReadonlyMap<string, string>;
  isEligible?: (file: string) => boolean;
}): { book: CuratedBook; file: string } | null {
  let best: { book: CuratedBook; file: string; seen: string } | null = null;
  for (const book of opts.inventory.books) {
    const file = opts.inventory.validByBook.get(book.id);
    if (!file || (opts.isEligible && !opts.isEligible(file))) continue;
    const seen = opts.lastSeen.get(book.id) ?? "";
    if (!best || seen < best.seen) best = { book, file, seen };
  }
  return best ? { book: best.book, file: best.file } : null;
}

/** Avisos do inventário (vazio = todos os livros têm box válido e o rodízio está ativo). */
export function formatLivroBoxWarnings(inv: LivroBoxInventory, minBoxes: number): string[] {
  const total = inv.books.length;
  const valid = inv.validByBook.size;
  const lines: string[] = [];
  if (valid < minBoxes) {
    lines.push(
      `rodízio de livros no slot 2 INATIVO: ${valid} de ${total} livros com box válido, mínimo ${minBoxes} ` +
        `(faltam ${minBoxes - valid} para ativar); o slot 2 segue como antes.`,
    );
  }
  if (inv.missing.length > 0) {
    lines.push(`${inv.missing.length} livro(s) da curadoria sem box válido: ${inv.missing.map((b) => b.id).join(", ")}.`);
  }
  const rascunhos = inv.broken.filter((b) => b.reasons.length === 1 && b.reasons[0] === "runtime: false");
  if (rascunhos.length > 0) {
    lines.push(`${rascunhos.length} box(es) de livro em rascunho, aguardando aprovação (runtime: false).`);
  }
  for (const b of inv.broken) {
    if (!rascunhos.includes(b)) lines.push(`box fora do rodízio: ${b.file} (${b.reasons.join("; ")}).`);
  }
  return lines;
}
