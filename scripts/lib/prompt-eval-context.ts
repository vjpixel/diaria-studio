/**
 * scripts/lib/prompt-eval-context.ts (#17360)
 *
 * Coloca no diretório do replay o que o agent recebe em produção e o fixture
 * não copia: o texto-fonte dos destaques e os arquivos de `REQUIRED_READS`
 * (a lista vem do hook, sem cópia). Tudo o que faltar volta em `missing`, e a
 * edição sai como não comparável no relatório.
 *
 * A edição de referência é só LIDA; a escrita vai toda para `testDir`.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { REQUIRED_READS } from "../../.claude/hooks/require-writer-context-reads.mjs";
import { readExtrasManifest, extraSourceFileName, urlKey } from "./fact-check-extra-sources.ts";
import { readExistingManifest } from "./fact-check-manifest.ts";
import { readUnreadableHighlightsLog } from "./diaria/unreadable-highlight-fallback.ts";
import { SOURCE_TEXT_MIN_WORDS } from "./diaria/source-readability.ts";
import { buildVoiceExcerpt, VOICE_EDITION_COUNT, VOICE_FILE_NAME } from "./past-editions-voice.ts";
import { resolveRepoRoot } from "./session-registry.ts";
import { urlsMatch } from "./url-utils.ts";
import { classifySourceText, readWriterInputsRecord, type WriterInputsRecording } from "./writer-inputs-record.ts";

export interface MissingItem {
  /** `error`: o material da edição não pôde ser montado. */
  kind: "source" | "context" | "leak" | "error";
  /** `d1`..`d3`/`um` para fonte; caminho do arquivo para contexto e vazamento. */
  what: string;
  reason: string;
}

export type SourceLookup = { ok: true; text: Buffer; notes: string[] } | { ok: false; reason: string };

/**
 * Texto-fonte de um destaque, casado pela URL, nunca pela posição: o destaque
 * pode ter sido trocado ou reordenado depois da escrita. 1º o registro do que o
 * writer recebeu (`02-writer-inputs.json`, gravação atual e depois o
 * histórico), depois `fact-check-sources/`. Texto abaixo do mínimo (teaser,
 * cookie wall) não conta.
 */
export function findSourceText(editionDir: string, url: string): SourceLookup {
  const rejected: string[] = [];
  const read = (path: string): Buffer | null => {
    let text: Buffer;
    try {
      text = readFileSync(path);
    } catch (e) {
      rejected.push(`${path} ilegível (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      return null;
    }
    if (classifySourceText(text.length) !== "ok") {
      rejected.push(`${path} curto demais (${text.length} bytes)`);
      return null;
    }
    return text;
  };

  const equivalent = equivalentSource(editionDir, url);
  if (equivalent) {
    const text = equivalent.path ? read(equivalent.path) : null;
    if (text) return { ok: true, text, notes: [`fonte equivalente ${equivalent.url} (#15207): a página do destaque não foi lida`] };
    // O registro e o manifest abaixo guardam a casca da página: entregá-la mediria outra coisa.
    const why = rejected.length > 0 ? rejected.join("; ") : "fora do manifest das fontes extras";
    return { ok: false, reason: `a produção usou a fonte equivalente ${equivalent.url} e ela não está utilizável (${why})` };
  }

  const inputs = readWriterInputsRecord(editionDir);
  if (inputs.kind === "ok") {
    const recordings: WriterInputsRecording[] = [inputs.record, ...[...(inputs.record.history ?? [])].reverse()];
    for (const recording of recordings) {
      for (const d of recording.destaques) {
        if (!urlsMatch(d.url, url)) continue;
        if (d.status !== "ok" || !d.snapshot_path) {
          rejected.push(`02-writer-inputs.json marca ${d.status}`);
          continue;
        }
        const text = read(isAbsolute(d.snapshot_path) ? d.snapshot_path : join(editionDir, d.snapshot_path));
        if (text) return { ok: true, text, notes: [] };
      }
    }
  } else if (inputs.kind === "corrupt") {
    rejected.push(`02-writer-inputs.json corrompido (${inputs.error})`);
  }

  const sourcesDir = join(editionDir, "_internal", "fact-check-sources");
  const manifest = readExistingManifest(sourcesDir);
  if (!manifest && existsSync(join(sourcesDir, "manifest.json"))) rejected.push("fact-check-sources/manifest.json corrompido");
  for (const entry of manifest ?? []) {
    if (!entry || !urlsMatch(entry.url, url)) continue;
    if (entry.status !== "ok") {
      rejected.push(`fact-check-sources marca ${entry.status}${entry.erro ? ` (${entry.erro})` : ""}`);
      continue;
    }
    const text = read(join(sourcesDir, `d${entry.destaque}.txt`));
    if (!text) continue;
    const notes = ["fonte veio de fact-check-sources, não do registro do que o writer recebeu"];
    if (entry.completeness === "preview") notes.push("a fonte é só a prévia do paywall");
    return { ok: true, text, notes };
  }

  const detail = rejected.length > 0 ? `: ${rejected.join("; ")}` : "";
  return { ok: false, reason: `sem texto utilizável para ${url} em 02-writer-inputs.json nem em fact-check-sources/${detail}` };
}

/**
 * Fonte que o `stage-2-run.ts` pôs no lugar da página do destaque (log de
 * `replace-unreadable-highlights.ts`). Evento antigo não vale se o manifest
 * atual mostra a página lida por inteiro. `path` sai do manifest das extras,
 * não do log, que guarda o caminho da máquina onde rodou.
 */
function equivalentSource(editionDir: string, url: string): { url: string; path: string | null } | null {
  const internalDir = join(editionDir, "_internal");
  const event = readUnreadableHighlightsLog(internalDir)
    .filter((e) => e.action === "equivalent_source" && urlsMatch(e.url, url))
    .at(-1);
  if (event?.action !== "equivalent_source") return null;
  const sourcesDir = join(internalDir, "fact-check-sources");
  const readFine = (readExistingManifest(sourcesDir) ?? []).some(
    (m) => m && urlsMatch(m.url, url) && m.status === "ok" && m.completeness !== "preview" && (m.words ?? 0) >= SOURCE_TEXT_MIN_WORDS,
  );
  if (readFine) return null;
  const extra = readExtrasManifest(sourcesDir).find(
    (x) => urlKey(x.primary_url) === urlKey(event.url) && urlKey(x.url) === urlKey(event.equivalent_url) && x.status === "ok",
  );
  return { url: event.equivalent_url, path: extra ? join(sourcesDir, extraSourceFileName(extra.destaque, extra.k)) : null };
}

/**
 * Copia a fonte de cada slot pedido para `testDir`, no mesmo caminho relativo
 * da produção. `slots` é `[N, url]` pela posição ATUAL no approved.
 */
export function materializeSources(
  editionDir: string,
  testDir: string,
  slots: ReadonlyArray<readonly [number, string]>,
): { paths: Record<string, string>; missing: MissingItem[]; notes: string[] } {
  const paths: Record<string, string> = {};
  const missing: MissingItem[] = [];
  const notes: string[] = [];
  for (const [n, url] of slots) {
    const found = findSourceText(editionDir, url);
    if (!found.ok) {
      missing.push({ kind: "source", what: `d${n}`, reason: found.reason });
      continue;
    }
    const rel = `_internal/fact-check-sources/d${n}.txt`;
    mkdirSync(dirname(join(testDir, rel)), { recursive: true });
    writeFileSync(join(testDir, rel), found.text);
    paths[`d${n}`] = rel;
    notes.push(...found.notes.map((note) => `d${n}: ${note}`));
  }
  return { paths, missing, notes };
}

const RECENT_EDITIONS_REL = `data/${VOICE_FILE_NAME}`;

/** `AAMMDD` → `20AA-MM-DD`, o formato dos cabeçalhos de `past-editions.md`. */
export function editionIsoDate(aammdd: string): string {
  return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
}

/**
 * Grava em `testDir` os arquivos obrigatórios do agent. Cada um sai de
 * `rootDir` e, na falta, do checkout principal (worktree não tem `data/`).
 * `past-editions-recent.md` nunca é copiado: o de hoje contém a edição refeita,
 * então é derivado de `past-editions.md` só com edições anteriores a ela.
 */
export function materializeContext(params: {
  agent: string;
  rootDir: string;
  testDir: string;
  edition: string;
  resolveMainRoot?: (cwd: string) => string;
}): { missing: MissingItem[]; notes: string[] } {
  const required = REQUIRED_READS[params.agent];
  if (!required) throw new Error(`prompt-eval-context: agent "${params.agent}" sem REQUIRED_READS no hook`);

  const roots = [params.rootDir];
  try {
    const main = (params.resolveMainRoot ?? resolveRepoRoot)(params.rootDir);
    if (main !== params.rootDir) roots.push(main);
  } catch {
    // fora de um repo git: só rootDir
  }
  const locate = (rel: string): string | null =>
    roots.map((r) => join(r, rel)).find((p) => existsSync(p) && statSync(p).size > 0) ?? null;

  const missing: MissingItem[] = [];
  const notes: string[] = [];
  for (const rel of required) {
    const derived = rel === RECENT_EDITIONS_REL;
    const sourceRel = derived ? "data/past-editions.md" : rel;
    const source = locate(sourceRel);
    if (!source) {
      missing.push({ kind: "context", what: rel, reason: `${sourceRel} ausente ou vazio` });
      continue;
    }
    const target = join(params.testDir, rel);
    mkdirSync(dirname(target), { recursive: true });
    if (!derived) {
      copyFileSync(source, target);
      continue;
    }
    const iso = editionIsoDate(params.edition);
    const excerpt = buildVoiceExcerpt(readFileSync(source, "utf8"), VOICE_EDITION_COUNT, iso);
    const count = excerpt.match(/^## \d{4}-\d{2}-\d{2}/gm)?.length ?? 0;
    if (count === 0) {
      missing.push({ kind: "context", what: rel, reason: `nenhuma edição anterior a ${iso} em ${sourceRel}` });
      continue;
    }
    if (count < VOICE_EDITION_COUNT) {
      notes.push(`${rel}: só ${count} edição(ões) anteriores a ${iso} (produção usa ${VOICE_EDITION_COUNT})`);
    }
    const newest = excerpt.match(/^## (\d{4}-\d{2}-\d{2})/m)?.[1];
    // 5 dias cobre fim de semana com feriado; acima disso o arquivo está defasado.
    if (newest && Date.parse(iso) - Date.parse(newest) > 5 * 86_400_000) {
      notes.push(`${rel}: a edição mais recente antes de ${iso} é de ${newest}; ${sourceRel} pode estar defasado`);
    }
    writeFileSync(target, excerpt, "utf8");
  }
  return { missing, notes };
}

export interface PublishedDestaque {
  label: string;
  title: string;
  url: string;
}

/**
 * Destaques publicados, lidos do 1º `02-reviewed.md` que existir em
 * `editionDirs`. Só o harness lê este arquivo: nada dele, além do rótulo, pode
 * chegar ao diretório do replay ou ao prompt.
 */
export function readPublishedDestaques(editionDirs: ReadonlyArray<string>): PublishedDestaque[] | null {
  const path = editionDirs.map((d) => join(d, "02-reviewed.md")).find((p) => existsSync(p));
  if (!path) return null;
  const out: PublishedDestaque[] = [];
  let label: string | null = null;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const header = line.match(/^\*\*DESTAQUE\s+\d\s*\|\s*(.+?)\*\*\s*$/);
    if (header) {
      label = header[1].replace(/^[^\p{L}\p{N}]+/u, "").trim();
      continue;
    }
    if (label === null || !line.trim()) continue;
    const link = line.match(/^\*\*\[(.+?)\]\((https?:\/\/.+)\)\*\*\s*$/);
    if (link) out.push({ label, title: link[1], url: link[2] });
    else label = null; // acabaram as linhas de título do bloco
  }
  return out;
}

/**
 * Sem acento, aspas nem pontuação: variação tipográfica não esconde o título.
 * O separador decimal fica preso ao número ("GPT-5" não casa com "GPT-5.5").
 */
function normalizeTitle(t: string): string {
  return t
    .replace(/\\[nrt]/g, " ") // quebra escapada de material JSON
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/(\d)[.,](?=\d)/g, "$1\u0001")
    .replace(/[^\p{L}\p{N}\u0001]+/gu, " ")
    .trim();
}

/** Título inteiro, em fronteira de palavra; os dois lados já normalizados. */
function containsTitle(text: string, needle: string): boolean {
  return ` ${text} `.includes(` ${needle} `);
}

interface TitledNode {
  url: string;
  title?: string;
  options: string[];
}

function titledNodes(node: unknown, inheritedUrl = "", out: TitledNode[] = []): TitledNode[] {
  if (Array.isArray(node)) {
    for (const item of node) titledNodes(item, inheritedUrl, out);
  } else if (node && typeof node === "object") {
    const o = node as { url?: unknown; title?: unknown; title_options?: unknown; article?: { url?: unknown } | null };
    const own = typeof o.url === "string" ? o.url : typeof o.article?.url === "string" ? o.article.url : "";
    const url = own || inheritedUrl;
    const title = typeof o.title === "string" ? o.title : undefined;
    const options = Array.isArray(o.title_options) ? o.title_options.filter((t): t is string => typeof t === "string") : [];
    if (title !== undefined || options.length > 0) out.push({ url, title, options });
    for (const value of Object.values(o)) titledNodes(value, url, out);
  }
  return out;
}

/**
 * Título publicado no approved que o replay recebe (payload e arquivo).
 * `title_options` com ele sempre conta; `title` só conta se o artigo já tem
 * `title_options` ou se o título mudou desde o gate 1: a manchete original que
 * o editor manteve não é vazamento.
 */
export function findApprovedTitleLeaks(
  titles: ReadonlyArray<string>,
  what: string,
  approved: unknown,
  gate1: unknown | null,
): { missing: MissingItem[]; notes: string[] } {
  const nodes = titledNodes(approved);
  const before = gate1 === null ? [] : titledNodes(gate1);
  const missing: MissingItem[] = [];
  const notes: string[] = [];
  for (const title of new Set(titles)) {
    const needle = normalizeTitle(title);
    if (!needle) continue;
    const has = (t: string | undefined): boolean => t !== undefined && containsTitle(normalizeTitle(t), needle);
    const leak = (field: string): void => {
      missing.push({ kind: "leak", what, reason: `${field} contém o título publicado "${title}"` });
    };
    for (const node of nodes) {
      if (node.options.some(has)) leak("title_options");
      if (!has(node.title)) continue;
      // Sem URL, só o próprio nó: itens sem URL não são o mesmo artigo.
      if (node.options.length > 0 || (node.url && nodes.some((n) => n.url === node.url && n.options.length > 0))) {
        leak("title");
        continue;
      }
      const original = before.filter((n) => urlsMatch(n.url, node.url) && n.title !== undefined);
      if (original.length > 0 && !original.some((n) => has(n.title))) leak("title (mudou desde o gate 1)");
      else if (original.length === 0) {
        const why = gate1 === null ? "sem 01-approved.gate1.json" : "URL do destaque fora do 01-approved.gate1.json";
        notes.push(`${why}: "${title}" tratado como manchete original`);
      }
    }
  }
  return { missing, notes: [...new Set(notes)] };
}

/** Título publicado dentro do material que o agent lê: a edição deixa de medir a escrita. */
export function findTitleLeaks(
  titles: ReadonlyArray<string>,
  materials: ReadonlyArray<{ what: string; text: string }>,
): MissingItem[] {
  const out: MissingItem[] = [];
  for (const m of materials) {
    const text = normalizeTitle(m.text);
    for (const title of new Set(titles)) {
      const needle = normalizeTitle(title);
      if (needle && containsTitle(text, needle)) out.push({ kind: "leak", what: m.what, reason: `contém o título publicado "${title}"` });
    }
  }
  return out;
}

const YOUTUBE_REL = "_internal/youtube-title-research.json";
const USE_MELHOR_REL = "_internal/use-melhor-post.json";

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/** Mesma condição da produção: `status: "ok"`, e o `d1.url` do arquivo tem de ser o do destaque. */
export function materializeYoutubeResearch(editionDir: string, testDir: string, url: string): { path?: string; note?: string } {
  // O preset do fixture pode trazer o arquivo; só fica se a produção o passaria.
  rmSync(join(testDir, YOUTUBE_REL), { force: true });
  const source = join(editionDir, YOUTUBE_REL);
  const research = readJson<{ status?: string; d1?: { url?: string } }>(source);
  const why = !existsSync(source)
    ? "arquivo ausente"
    : !research
      ? "arquivo ilegível"
      : research.status !== "ok"
        ? `status ${research.status}`
        : !research.d1?.url || !urlsMatch(research.d1.url, url)
          ? "d1.url não casa com o destaque"
          : null;
  if (why) return { note: `payload: youtube_title_research_path omitido (${why})` };
  mkdirSync(dirname(join(testDir, YOUTUBE_REL)), { recursive: true });
  copyFileSync(source, join(testDir, YOUTUBE_REL));
  return { path: YOUTUBE_REL };
}

/** `use_melhor_post_path` e a fonte `um`, com a condição do `stage-2-run.ts` (`enabled` e item). */
export function materializeUseMelhor(
  editionDir: string,
  testDir: string,
): { postPath?: string; sourcePath?: string; missing?: MissingItem; note?: string } {
  const source = join(editionDir, USE_MELHOR_REL);
  const state = readJson<{ enabled?: boolean; item?: { source_text_path?: string } | null }>(source);
  if (!state?.enabled || !state.item) {
    const why = !existsSync(source) ? "arquivo ausente" : !state ? "arquivo ilegível" : "4º post desligado ou sem item";
    return { note: `payload: use_melhor_post_path omitido (${why})` };
  }
  mkdirSync(dirname(join(testDir, USE_MELHOR_REL)), { recursive: true });
  copyFileSync(source, join(testDir, USE_MELHOR_REL));
  const rel = state.item.source_text_path;
  if (!rel) return { postPath: USE_MELHOR_REL, note: "payload: source_text_paths.um omitido (item sem source_text_path)" };
  if (isAbsolute(rel) || rel.split(/[\\/]/).includes("..") || !existsSync(join(editionDir, rel))) {
    return { postPath: USE_MELHOR_REL, missing: { kind: "source", what: "um", reason: `${rel} ausente ou fora da edição` } };
  }
  mkdirSync(dirname(join(testDir, rel)), { recursive: true });
  copyFileSync(join(editionDir, rel), join(testDir, rel));
  return { postPath: USE_MELHOR_REL, sourcePath: rel };
}
