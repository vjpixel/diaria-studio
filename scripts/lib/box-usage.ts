/**
 * scripts/lib/box-usage.ts (#16293)
 *
 * Quais snippets de `data/snippets/` estão nos boxes de um `02-reviewed.md`:
 * carga dos snippets, casamento por URL e leitura das caixas da edição
 * anterior. Movido de `box-click-report.ts` e `select-boxes-by-clicks.ts`
 * (que reexportam) para o invariante do Stage 4 poder usar sem que `lib/`
 * importe CLI de topo (#14001).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractBoxDivulgacao0,
  extractBoxDivulgacao1,
  extractBoxDivulgacao2,
  extractBoxDivulgacao3,
} from "./newsletter-parse.ts";
import {
  parseBoxHeaderField,
  stripHeaderBlock,
  readSeasonalFlag,
  resolveSnippetAudience, // #9104
  extractSnippetEventKeys, // #9104
  isRuntimeExcluded, // #12202
  DEFAULT_SNIPPET_AUDIENCE,
  type SnippetAudienceSource,
} from "./shared/snippet-header.ts";
import { findRawHtmlTag, findTemplatePlaceholder, isNonBoxSnippet } from "./shared/non-box-snippets.ts"; // #12202, #13252
import { URL_WITH_BALANCED_PARENS_RE_PART } from "./lint-checks/section-item-format.ts";

const SNIPPETS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../data/snippets"); // #5227

/** Extrai todas as URLs `https?://...` de um texto (balanceando parênteses,
 * mesmo padrão de `URL_WITH_BALANCED_PARENS_RE_PART` — cobre tanto URL nua
 * quanto `[texto](URL)` markdown). */
export function extractUrls(text: string): string[] {
  const re = new RegExp(URL_WITH_BALANCED_PARENS_RE_PART, "g");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[0]);
  return out;
}

/** Remove query string + hash + trailing slash de uma URL — mesma convenção
 * de `baseUrl()`/`matchClick()` em `build-link-ctr.ts`: um clique com
 * variante de query (subscriber id, utm, `?via=diaria`) precisa colapsar pra
 * identidade do link de destino, não pra rows distintas. Entrada inválida
 * (não parseável como URL) devolve como está — defensivo, nunca lança. */
export function toBaseUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.search = "";
    u.hash = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw;
  }
}

/** #9131: identidade COMPLETA de uma URL — mantém a query (ao contrário de
 * `toBaseUrl`), mas normaliza o que não muda o destino: hash descartado,
 * parâmetros ordenados, 1 trailing slash do path removida (mesma regra de
 * `toBaseUrl`). Serve só de
 * DESEMPATE quando duas caixas compartilham a mesma base-URL (versões de uma
 * caixa que diferem por `utm_*`). Entrada inválida devolve como está. */
export function toFullUrlKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    u.searchParams.sort();
    u.pathname = u.pathname.replace(/\/$/, "") || "/";
    return u.toString();
  } catch {
    return raw;
  }
}

export interface SnippetInfo {
  /** Nome do arquivo (ex: `clarice-divulgacao.md`) — chave estável de
   * agregação (o link é mais confiável que o texto, mas o arquivo é mais
   * estável ainda — sobrevive a edição de link também, desde que o editor
   * não troque de arquivo). */
  file: string;
  /** `nome:` do header — rótulo humano pro ranking. */
  nome: string;
  /** URLs (já em base-url) encontradas no CORPO do snippet (header
   * de comentário excluído — `stripHeaderBlock`). */
  urls: string[];
  /** #9131: URLs COMPLETAS do corpo (query preservada, via `toFullUrlKey`)
   * — desempate de `matchSnippetForBox` quando >1 snippet compartilha a
   * base-URL. Opcional por back-compat de fixtures literais; ausente = sem
   * desempate (1º snippet com a base-URL, comportamento pré-#9131). */
  fullUrls?: string[];
  /** `seasonal:` do header — `true` para ofertas pontuais/sazonais
   * (alta pull) vs `false`/null para boxes permanentes (#6031). */
  seasonal: boolean | null;
  /** #9104: audiência da caixa (`audiencia:` do header, ou inferida por
   * `utm_source` dos links, ou default `"diaria"` — ver
   * `resolveSnippetAudience`). Opcional só por back-compat de fixtures
   * literais; ausente = `"diaria"`. */
  audience?: string;
  audienceSource?: SnippetAudienceSource;
  /** #9104: chaves de evento/campanha (`evento:` do header, ou
   * `utm_campaign` dos links) — ver `extractSnippetEventKeys`. Ausente = `[]`. */
  eventKeys?: string[];
  /** #10174: valor CRU de `expires:` do header (`AAAA-MM-DD`, último dia em
   * que a caixa pode sair), ou `null`. Julgado contra a data da edição por
   * `evaluateSnippetExpiry` em `resolveBoxesForEdition`. Ausente = sem validade. */
  expires?: string | null;
  /** #12202: `runtime: false` no header (documentação/referência). Ausente = `false`. */
  runtimeExcluded?: boolean;
  /** #12202: corpo com tag HTML crua (`findRawHtmlTag`) — o render de box
   * escaparia e o leitor veria as tags como texto. Ausente = `false`. */
  rawHtmlBody?: boolean;
  /** #13252: corpo com marcador de template do projeto (`{{OPENING}}`…,
   * `findTemplatePlaceholder`) — o caminho do box não substitui marcador e o
   * leitor o veria cru. Ausente = `false`. */
  templatePlaceholderBody?: boolean;
  /** #16309: corpo sem o header — desempate entre snippets com a mesma URL
   * completa. Opcional por back-compat de fixtures literais. */
  body?: string;
}

export function parseSnippetContent(file: string, content: string): SnippetInfo {
  const nome = parseBoxHeaderField(content, "nome") ?? file.replace(/\.md$/, "");
  const body = stripHeaderBlock(content);
  const rawUrls = extractUrls(body);
  const urls = [...new Set(rawUrls.map(toBaseUrl))];
  const fullUrls = [...new Set(rawUrls.map(toFullUrlKey))];
  const seasonal = readSeasonalFlag(content);
  const { audience, source: audienceSource } = resolveSnippetAudience(content, rawUrls);
  const eventKeys = extractSnippetEventKeys(content, rawUrls);
  const expires = parseBoxHeaderField(content, "expires");
  const runtimeExcluded = isRuntimeExcluded(content);
  const rawHtmlBody = findRawHtmlTag(body) !== null;
  const templatePlaceholderBody = findTemplatePlaceholder(body) !== null;
  return {
    file,
    nome,
    urls,
    fullUrls,
    seasonal,
    audience,
    audienceSource,
    eventKeys,
    expires,
    runtimeExcluded,
    rawHtmlBody,
    templatePlaceholderBody,
    body,
  };
}

/** Carrega + parseia todos os snippets de `data/snippets/*.md` (#5227,
 * migrado de `context/snippets/`; exclui `README.md` e a subpasta
 * `_arquivo/`). Diretório ausente (sessão cloud, clone fresco sem `data/`) ->
 * `[]`, nunca lança — arquivo ilegível é pulado silenciosamente (não deveria
 * ocorrer em produção). */
export function loadSnippets(snippetsDir: string = SNIPPETS_DIR): SnippetInfo[] {
  if (!existsSync(snippetsDir)) return [];
  return readdirSync(snippetsDir)
    .filter((f) => f.endsWith(".md") && f !== "README.md")
    .map((f) => {
      try {
        return parseSnippetContent(f, readFileSync(join(snippetsDir, f), "utf8"));
      } catch {
        return null;
      }
    })
    .filter((s): s is SnippetInfo => s !== null);
}

export interface SnippetMatch {
  snippet: SnippetInfo;
  /** A URL (bruta, não normalizada) do BOX que efetivamente bateu com o
   * snippet — não necessariamente a 1ª URL do box (#4354 self-review finding
   * 1: um box com >1 link pode ter o link de afiliado/tracked em 2º lugar;
   * usar cegamente `urls[0]` faria o lookup de clique mirar na URL errada,
   * mesmo com o snippet corretamente identificado). Caller usa ESTA URL, não
   * `extractUrls(boxText)[0]`, pro lookup de clique. */
  url: string;
}

/** Dado o texto de um box já extraído (`extractBoxDivulgacaoN`), acha qual
 * snippet cadastrado corresponde E qual URL do box foi a que bateu — por
 * base-URL, testando cada URL do box em ordem até achar uma que exista em
 * algum snippet cadastrado. `null` quando o box não tem URL, ou nenhuma URL
 * do box corresponde a nenhum snippet (ex: box escrito manualmente, sem vir
 * de um snippet reaproveitável).
 *
 * #9131: quando >1 snippet compartilha a base-URL (versões da mesma caixa que
 * diferem só por `utm_*` — ex. `diaria-imersao1010.md` e
 * `workshop-agente-ia-outubro.md`, ambos em `/evento/agente-ia`), desempata
 * pelo nº de parâmetros de query idênticos (`key=value`) entre a URL do box e
 * a URL do snippet — URL completa idêntica (`toFullUrlKey`) sempre vence, e
 * `utm_source` diferente perde para `utm_source` igual mesmo com
 * `utm_content` compartilhado (diária × Clarice). Empate → prefere o arquivo
 * que não é cópia (`-copia.md`, ver `isSnippetCopyFile`) → 1º na ordem dada.
 * Sem desempate possível numa URL, as URLs seguintes do box ainda são
 * testadas; só no fim cai no 1º candidato da 1ª URL que bateu por base —
 * comportamento pré-#9131. */
export function matchSnippetForBox(
  boxText: string,
  snippets: SnippetInfo[],
): SnippetMatch | null {
  let fallback: SnippetMatch | null = null;
  for (const rawUrl of extractUrls(boxText)) {
    const baseUrl = toBaseUrl(rawUrl);
    const candidates = snippets.filter((s) => s.urls.includes(baseUrl));
    if (candidates.length === 0) continue;
    if (candidates.length === 1) return { snippet: candidates[0], url: rawUrl };
    const best = pickBestCandidate(boxText, rawUrl, baseUrl, candidates);
    if (best) return { snippet: best, url: rawUrl };
    fallback ??= { snippet: candidates[0], url: rawUrl };
  }
  return fallback;
}

/** #9131: `true` para arquivo de cópia solta (`x-copia.md`, `x-cópia-2.md`,
 * `x-copy.md`) — perde o desempate para o original com a mesma URL. */
export function isSnippetCopyFile(file: string): boolean {
  return /[-_ ](copia|cópia|copy)(-\d+)?\.md$/i.test(file);
}

function queryPairs(raw: string): Set<string> {
  try {
    return new Set([...new URL(raw).searchParams].map(([k, v]) => `${k}=${v}`));
  } catch {
    return new Set();
  }
}

/** Desempate de `matchSnippetForBox` entre candidatos com a mesma base-URL.
 * `null` = nenhum sinal (box sem query compartilhada com nenhum candidato). */
function pickBestCandidate(
  boxText: string,
  rawUrl: string,
  baseUrl: string,
  candidates: SnippetInfo[],
): SnippetInfo | null {
  const fullKey = toFullUrlKey(rawUrl);
  const boxPairs = queryPairs(rawUrl);
  const scoreOf = (s: SnippetInfo): number => {
    let best = 0;
    for (const u of s.fullUrls ?? []) {
      if (toBaseUrl(u) !== baseUrl) continue;
      if (u === fullKey) return Number.POSITIVE_INFINITY;
      let n = 0;
      for (const pair of queryPairs(u)) if (boxPairs.has(pair)) n++;
      best = Math.max(best, n);
    }
    return best;
  };
  const scored = candidates.map((s) => ({ s, score: scoreOf(s) }));
  const top = Math.max(...scored.map((x) => x.score));
  if (top <= 0) return null;
  const tied = scored.filter((x) => x.score === top).map((x) => x.s);
  const originals = tied.filter((s) => !isSnippetCopyFile(s.file));
  // #16309: mesma URL completa (caixa permanente e a sazonal da mesma oferta):
  // decide o texto do box. `sort` estável: empate mantém a ordem dada.
  const boxWords = wordsOf(boxText);
  const overlap = (s: SnippetInfo): number => {
    const words = wordsOf(s.body ?? "");
    const shared = [...words].filter((w) => boxWords.has(w)).length;
    return shared / (words.size + boxWords.size - shared || 1);
  };
  return (originals.length > 0 ? originals : tied).sort((a, b) => overlap(b) - overlap(a))[0];
}

function wordsOf(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? []);
}

/** #16293: páginas que caixas DIFERENTES compartilham (comparadas sem query e
 * sem `www.`) — não identificam uma caixa. */
const GENERIC_DESTINATIONS = new Set([
  "https://diar.ia.br",
  "https://apoia.se/diaria",
  // `via` só para o guard de links da Clarice (#1910); a comparação descarta a query
  "https://clarice.ai/precos-planos?via=diaria",
  // destino definido pela query
  "https://amazon.com.br/s",
  "https://youtube.com/watch",
  "https://wa.me",
].map(toBaseUrl));

/** #16293: identidade de uma caixa pelo destino — o conjunto das URLs sem
 * query, fora as genéricas. Conjunto inteiro, não interseção: um link
 * secundário em comum não faz duas caixas iguais. `null` = sem destino próprio. */
export function boxDestinationKey(urls: readonly string[]): string | null {
  const own = urls
    .map((u) => toBaseUrl(u).replace("://www.", "://"))
    .filter((u) => !GENERIC_DESTINATIONS.has(u));
  return own.length > 0 ? [...new Set(own)].sort().join(" ") : null;
}

/** #16293: snippet de um box, o mesmo casamento para a edição anterior e a
 * atual. Caixas da diária primeiro: versões de outra audiência compartilham a
 * base-URL (#9104). Sem match entre elas, tenta todas (pin de outra audiência). */
export function matchBoxSnippet(boxText: string, snippets: SnippetInfo[]): SnippetInfo | null {
  const diaria = snippets.filter(isSnippetEligibleForDiaria);
  const boxSnippets = snippets.filter((s) => !isNonBoxSnippet(s.file, s));
  return (matchSnippetForBox(boxText, diaria) ?? matchSnippetForBox(boxText, boxSnippets))?.snippet ?? null;
}

export type BoxSlot = 0 | 1 | 2 | 3;

const SLOT_EXTRACTORS: Array<[BoxSlot, (text: string) => string | null]> = [
  [0, extractBoxDivulgacao0],
  [1, extractBoxDivulgacao1],
  [2, extractBoxDivulgacao2],
  [3, extractBoxDivulgacao3],
];

export interface BoxUsage {
  slot: BoxSlot;
  boxText: string;
  snippet: SnippetInfo | null;
  url: string | null;
}

/** Varre os 4 slots de um `02-reviewed.md` já publicado e devolve, por slot
 * presente, o box de texto + snippet correspondente (se achado) + a URL
 * usada pro lookup de clique.
 *
 * #4354 self-review finding 1: quando um snippet É identificado, `url` é a
 * URL que de fato bateu com o snippet (`SnippetMatch.url`), NUNCA
 * `extractUrls(boxText)[0]` cego — um box com >1 link poderia ter o link
 * rastreado/afiliado em 2º lugar, e usar a 1ª URL indiscriminadamente faria o
 * lookup de clique mirar na URL errada mesmo com o snippet certo. Quando
 * NENHUM snippet bate, cai no fallback `urls[0] ?? null` só pra fins de
 * diagnóstico (`buildBoxClickReport` já ignora clique nesse caso — snippet
 * `null` nunca soma clique). */
export function extractEditionBoxUsages(reviewedMd: string, snippets: SnippetInfo[]): BoxUsage[] {
  const out: BoxUsage[] = [];
  // #16309: o que não é caixa (onboarding, "Para encerrar") tem os mesmos
  // links e ficava com o histórico da caixa de verdade.
  const boxSnippets = snippets.filter((s) => !isNonBoxSnippet(s.file, s));
  for (const [slot, extractor] of SLOT_EXTRACTORS) {
    const boxText = extractor(reviewedMd);
    if (!boxText) continue;
    const match = matchSnippetForBox(boxText, boxSnippets);
    if (match) {
      out.push({ slot, boxText, snippet: match.snippet, url: match.url });
    } else {
      const urls = extractUrls(boxText);
      out.push({ slot, boxText, snippet: null, url: urls[0] ?? null });
    }
  }
  return out;
}

/**
 * #9104: `true` quando o snippet é caixa da DIÁRIA — só essas entram no
 * ranking/seleção automática. Caixa de outra audiência (Clarice, Brevo…)
 * carrega UTM próprio de atribuição de vendas por canal; escolhê-la pra
 * diária quebra essa atribuição (achado 260930: `clarice-imersao1010.md`,
 * `utm_source=clarice`, escolhida pro slot 2). Audiência ausente (fixture
 * literal antiga) = diária, mesmo default de `resolveSnippetAudience`.
 */
export function isSnippetEligibleForDiaria(snippet: SnippetInfo): boolean {
  if (isNonBoxSnippet(snippet.file, snippet)) return false;
  return (snippet.audience ?? DEFAULT_SNIPPET_AUDIENCE) === DEFAULT_SNIPPET_AUDIENCE;
}

/** #16293: a regra vale para TODO slot, inclusive o 0 (introdução). */
export const ALL_BOX_SLOTS: ReadonlySet<BoxSlot> = new Set<BoxSlot>([0, 1, 2, 3]);

export interface PreviousEditionBoxes {
  /** Edição anterior lida (a mais recente com `02-reviewed.md`), ou `null`. */
  aammdd: string | null;
  /** Arquivos de snippet que saíram nela, em qualquer slot, mais as outras
   * versões com o mesmo destino (`boxDestinationKey`). */
  files: Set<string>;
  /** Edições mais recentes que `aammdd` puladas por falta de `02-reviewed.md`. */
  skipped: string[];
  /** Slots com box que não casou com nenhum snippet (a regra não os alcança). */
  unmatchedSlots: BoxSlot[];
}

/**
 * #4626 critério 3 / #16293: as caixas que saíram na edição anterior. "Anterior"
 * = a edição mais recente ANTES de `currentAammdd` (nunca uma posterior já
 * produzida) com `02-reviewed.md` legível — sexta conta para segunda. Lê o
 * markdown, não o `box-selection.json`: o registro guarda a escolha do stitch,
 * e o editor troca ou remove box depois dele (261106: registrou a caixa do
 * YouTube no slot 1 e saiu sem ela).
 */
export function readPreviousEditionBoxes(
  currentAammdd: string,
  aammddList: readonly string[],
  readReviewedMd: (aammdd: string) => string | null,
  snippets: SnippetInfo[],
  slots: ReadonlySet<BoxSlot> = ALL_BOX_SLOTS,
): PreviousEditionBoxes {
  const earlier = aammddList.filter((a) => a < currentAammdd).sort((a, b) => b.localeCompare(a));
  const skipped: string[] = [];
  for (const aammdd of earlier) {
    const md = readReviewedMd(aammdd);
    if (!md) {
      skipped.push(aammdd);
      continue;
    }
    const files = new Set<string>();
    const unmatchedSlots: BoxSlot[] = [];
    const destinations = new Set<string>();
    for (const u of extractEditionBoxUsages(md, snippets)) {
      if (!slots.has(u.slot)) continue;
      const key = boxDestinationKey(extractUrls(u.boxText));
      if (key) destinations.add(key);
      const match = matchBoxSnippet(u.boxText, snippets);
      if (match) files.add(match.file);
      else unmatchedSlots.push(u.slot);
    }
    for (const s of snippets) {
      const key = boxDestinationKey(s.urls);
      if (key && destinations.has(key)) files.add(s.file);
    }
    return { aammdd, files, unmatchedSlots, skipped };
  }
  return { aammdd: null, files: new Set(), unmatchedSlots: [], skipped };
}

/** Só os arquivos de `readPreviousEditionBoxes`. */
export function findPreviousEditionSnippets(
  currentAammdd: string,
  aammddList: readonly string[],
  readReviewedMd: (aammdd: string) => string | null,
  snippets: SnippetInfo[],
  slots: ReadonlySet<BoxSlot> = ALL_BOX_SLOTS,
): Set<string> {
  return readPreviousEditionBoxes(currentAammdd, aammddList, readReviewedMd, snippets, slots).files;
}

/** `02-reviewed.md` de uma edição do mapa de `enumerateEditionDirs`. Ausente →
 * `null`; ilegível → `null` com warn (a anti-repetição pularia a edição). */
export function reviewedMdReader(dirsByAammdd: ReadonlyMap<string, string>): (aammdd: string) => string | null {
  return (aammdd) => {
    const dir = dirsByAammdd.get(aammdd);
    if (!dir) return null;
    const path = join(dir, "02-reviewed.md");
    if (!existsSync(path)) return null;
    try {
      return readFileSync(path, "utf8");
    } catch (e) {
      process.stderr.write(`[select-boxes-by-clicks] warn — ${path} ilegível: ${(e as Error).message}\n`);
      return null;
    }
  };
}
