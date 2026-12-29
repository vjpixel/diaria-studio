import { recurringEventThemes } from "./lib/event-dedup.ts";
/**
 * Regera `data/past-editions.md` a partir de `data/past-editions-raw.json`.
 *
 * O raw JSON é a fonte canônica — o markdown é derivado. O orchestrator
 * (via subagente `refresh-dedup-runner`) alimenta este script com:
 *
 *   - modo `full`: substitui o raw JSON pelo input passado (usado no bootstrap).
 *   - modo `merge`: lê o raw JSON existente, une com o input (dedup por `id`),
 *     ordena por `published_at` desc, trunca ao `dedupEditionCount` de
 *     `platform.config.json`. (Usado nos refreshes incrementais do dia a dia.)
 *   - modo `regen-md-only` (#162): regenera apenas o MD a partir do raw
 *     existente, sem precisar de input. Usado quando o raw está atualizado
 *     mas o MD ficou stale (ex: `git pull` resetou o tracked file).
 *
 * Uso:
 *   npx tsx scripts/refresh-past-editions.ts <input.json>              # modo full
 *   npx tsx scripts/refresh-past-editions.ts <input.json> --merge      # modo incremental
 *   npx tsx scripts/refresh-past-editions.ts --regen-md-only           # só regen MD do raw
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEditionDir, enumerateEditionDirs } from "./lib/find-current-edition.ts"; // #3495: disk-aware, cobre flat+nested (mesmo fix do #3484); #3498: enumerateEditionDirs exposto pra cache de 1 varredura por populateAllFromApproved
import { writeVoiceExcerpt } from "./lib/past-editions-voice.ts"; // #9978
import { logEvent } from "./lib/run-log.ts"; // #3495: warn quando 01-approved.json falta numa edição que existe no disco
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { extractUrlsFromBuckets, restrictToRenderedUrls, usedUrlKey } from "./lib/approved-urls.ts"; // #1678, #9867
import { FOOTER_DOMAINS } from "./lib/canonical-urls.ts"; // #8298: filtro de boilerplate/rodapé JÁ EXISTENTE (usado por findMismatchedUrls pro mesmo propósito) — reuso, não duplico a lista de domínios aqui

import { decodeHtmlEntities } from "./lib/clean-summary.ts";
refuseDryRunEntrypoint(import.meta.url, "refresh-past-editions.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = resolve(ROOT, "platform.config.json");
const RAW_PATH = resolve(ROOT, "data/past-editions-raw.json");
const MD_PATH = resolve(ROOT, "data/past-editions.md");

export type Post = {
  id: string;
  title: string;
  slug?: string;
  web_url?: string;
  published_at: string; // ISO
  html?: string;
  markdown?: string;
  links?: string[];
  themes?: string[];
};

function loadConfig(): { dedupEditionCount: number } {
  if (!existsSync(CONFIG_PATH)) return { dedupEditionCount: 35 };
  let raw: string;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch (e) {
    throw new Error(`Não foi possível ler ${CONFIG_PATH}: ${(e as Error).message}`);
  }
  try {
    const cfg = JSON.parse(raw);
    return { dedupEditionCount: cfg?.beehiiv?.dedupEditionCount ?? 35 };
  } catch (e) {
    throw new Error(`${CONFIG_PATH} contém JSON inválido — verifique sintaxe (trailing commas, aspas, etc.): ${(e as Error).message}`);
  }
}

export function extractLinks(content: string): string[] {
  const urls = new Set<string>();
  const re = /https?:\/\/[^\s<>"')\]]+/gi;
  let dropped = 0;
  for (const m of content.matchAll(re)) {
    const url = m[0].replace(/[.,);]+$/, "");
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      if (host === "diaria.beehiiv.com") continue;
      if (host.endsWith("beehiiv.com")) continue;
      urls.add(url);
    } catch {
      dropped++;
    }
  }
  if (dropped > 0) {
    console.warn(`[extractLinks] descartou ${dropped} URL(s) malformada(s)`);
  }
  return [...urls];
}

// #8298: regex extrai QUALQUER URL http(s) de `content` — inclusive `src` de
// `<img>` (Beehiiv/Kit CDN quando não estiver sob um host já filtrado por
// `extractLinks`/`FOOTER_DOMAINS`), nunca um link de conteúdo/fonte.
const IMAGE_EXTENSION_RE = /\.(?:jpe?g|png|gif|webp|avif|svg)(?:[?#]|$)/i;

// #8302: assets estáticos de template (fonte, folha de estilo, script, ícone)
// — nunca conteúdo editorial. Deliberadamente NÃO inclui `pdf`/`mp4`: medição
// real contra `data/past-editions-raw.json` (janela de 14 edições) achou um
// headline PESQUISA legítimo cujo link oficial é um PDF
// (`pearson.com/.../BR-AI-Readiness-PTBR.pdf`, edição 260904) — excluir por
// extensão genérica apagaria conteúdo real, não só boilerplate.
const ASSET_EXTENSION_RE = /\.(?:woff2?|ttf|otf|eot|css|js|ico)(?:[?#]|$)/i;

// #8302: hosts que só aparecem em markup/infra do e-mail, nunca em conteúdo
// editorial — achados na mesma medição real:
//   - `w3.org`: namespace XML do template (`xmlns="http://www.w3.org/1999/xhtml"`).
//   - `fonts.gstatic.com`/`fonts.googleapis.com`: CDN de fonte do Google Fonts
//     usado pelo CSS do e-mail (Librefranklin) — mesma família de host, mesmo
//     motivo do `.woff2` acima, mas o host também aparece em `<link>` de
//     stylesheet sem extensão de arquivo capturável pelo regex.
//   - `beehiivstatus.com`: honeypot anti-spam do Beehiiv (`email.beehiivstatus.com/
//     {{omnivery_honeypot_hash}}/hclick`, 1px invisível, `clicktracking="off"`)
//     — subdomínio distinto de `beehiiv.com` (que `extractLinks` já filtra),
//     por isso passava batido.
const NON_CONTENT_HOSTS = new Set([
  "w3.org",
  "fonts.gstatic.com",
  "fonts.googleapis.com",
  "beehiivstatus.com",
]);

/**
 * #8302: true se `host` é (ou é subdomínio de) algum de `NON_CONTENT_HOSTS`.
 * Subdomínio, não substring — `beehiivstatus.com` não pode casar um domínio
 * de conteúdo real que só contenha a string no meio (ex: `not-beehiivstatus.com.br`).
 */
function isNonContentHost(host: string): boolean {
  return [...NON_CONTENT_HOSTS].some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * #8302: true se `parsed` (já um `new URL()`) é o link de afiliado Amazon com
 * a tag da diária (`tag=diaria-20`, gerado pelo SiteStripe nos boxes de
 * divulgação de livros). Checa a QUERY, não o domínio — `amazon.com.br` bare
 * fica de fora de `FOOTER_DOMAINS` de propósito (#3028: uma página de
 * produto Amazon pode ser link oficial de um LANÇAMENTO legítimo; excluir o
 * domínio inteiro suprimiria esse artigo). O parâmetro `tag=diaria-20` é
 * específico de afiliado e nunca aparece num link oficial de lançamento.
 *
 * Recebe o `URL` já parseado (não a string) — code-review da PR #8302: o
 * `isContentLink` chamador faz UM `new URL()` só e repassa pra todos os
 * checks de host/query, em vez de cada um reparsear a mesma string.
 */
function isAmazonAffiliateLink(parsed: URL, host: string): boolean {
  return host === "amazon.com.br" && parsed.searchParams.get("tag") === "diaria-20";
}

/**
 * #8302: true se `parsed` (já um `new URL()`) é uma página de perfil de
 * usuário do Flickr (`flickr.com/people/{id}`) — link de crédito de foto
 * embutido perto de uma imagem no HTML publicado (achado real: edição
 * 260914), nunca um artigo. Path-based (não domínio inteiro): uma página
 * `flickr.com/photos/...` poderia em tese ser citada como fonte de uma
 * notícia sobre a própria foto — o padrão `/people/` é especificamente a
 * página de perfil do fotógrafo, o que o Beehiiv usa pra créditar a imagem,
 * nunca conteúdo editorial.
 */
function isFlickrProfileLink(parsed: URL, host: string): boolean {
  return host === "flickr.com" && parsed.pathname.startsWith("/people/");
}

/**
 * #8298/#8302: true se `url` é um link de CONTEÚDO editorial (candidato a
 * "fonte usada nesta edição"), false se é boilerplate — CTA/rodapé fixo
 * (mesma lista `FOOTER_DOMAINS` que `findMismatchedUrls` em
 * `canonical-urls.ts` já usa pra distinguir link de conteúdo de link de
 * template), asset estático de markup (imagem/fonte/CSS/JS), namespace/CDN
 * de infraestrutura do e-mail, honeypot anti-spam, afiliado Amazon com tag
 * da diária, ou crédito de foto do Flickr.
 *
 * #8302: o default de `IMAGE_EXTENSION_RE`/`FOOTER_DOMAINS` sozinhos era
 * PERMISSIVO demais — medição real (`data/past-editions-raw.json`, 14
 * edições) achou até 75 URLs "divergentes" numa única edição antiga, quase
 * todas fonte `.woff2`/namespace `w3.org`. Os checks abaixo foram todos
 * ancorados em URL real observada nessa medição (comentários inline),
 * não em suposição — ver corpo da PR #8302 pra medição antes/depois completa.
 *
 * Usado só pro lado que vem de `extractLinks(html)` em `renderMarkdown` —
 * `p.links` (vindo do `01-approved.json`) já é só link de bucket editorial,
 * não precisa deste filtro.
 */
export function isContentLink(url: string): boolean {
  if (IMAGE_EXTENSION_RE.test(url)) return false;
  if (ASSET_EXTENSION_RE.test(url)) return false;
  if (FOOTER_DOMAINS.some((d) => url.includes(d))) return false;
  // #8302 code-review: um único `new URL()` compartilhado pelos 3 checks de
  // host/query abaixo, em vez de cada helper reparsear a mesma string.
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./, "");
    if (isNonContentHost(host)) return false;
    if (isAmazonAffiliateLink(parsed, host)) return false;
    if (isFlickrProfileLink(parsed, host)) return false;
  } catch {
    // URL malformada — deixa passar pro comportamento anterior (extractLinks
    // já descarta o que não parseia como URL antes de chegar aqui).
    return true;
  }
  return true;
}

/**
 * Extrai URLs de tracking do Beehiiv (`https://diaria.beehiiv.com/c/...`)
 * que `extractLinks` filtra silenciosamente. Usado pelo `--resolve-tracking`
 * pra resolver originais via HEAD antes de chamar extractLinks.
 *
 * Refs #234.
 */
export function extractBeehiivTrackingLinks(content: string): string[] {
  const urls = new Set<string>();
  const re = /https?:\/\/[^\s<>"')\]]+/gi;
  for (const m of content.matchAll(re)) {
    const url = m[0].replace(/[.,);]+$/, "");
    try {
      const host = new URL(url).hostname.replace(/^www\./, "");
      if (host === "diaria.beehiiv.com" || host.endsWith(".beehiiv.com")) {
        urls.add(url);
      }
    } catch {
      // ignore
    }
  }
  return [...urls];
}

/**
 * HEAD request com `redirect: 'manual'`, lê o header `Location` pra obter
 * a URL original que o Beehiiv wrappou como tracking. Tolerante a falhas:
 * retorna null em qualquer erro (timeout, 4xx, sem Location).
 *
 * Beehiiv geralmente responde 302 com Location → URL externa direta.
 * Algumas sources usam cadeia de redirects; um único HEAD com manual
 * pega só o primeiro hop, que é suficiente — o destino do primeiro hop
 * já é a URL externa de interesse pra dedup (não a página final).
 *
 * Refs #234.
 */
export async function resolveBeehiivTracking(
  trackingUrl: string,
  timeoutMs = 5000,
): Promise<string | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(trackingUrl, {
      method: "HEAD",
      redirect: "manual",
      signal: ctrl.signal,
    });
    const loc = res.headers.get("location");
    if (!loc) return null;
    try {
      const parsed = new URL(loc);
      // Defesa scheme (#249): rejeita javascript:, data:, ftp: etc. URLs
      // exotic parseiam como URL válida mas não são páginas de conteúdo —
      // dedup compara como string (sem RCE direta), mas downstream que
      // renderiza em <a href> pode virar XSS.
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return null;
      }
      const host = parsed.hostname.replace(/^www\./, "");
      // Defesa: se o Location aponta de volta pro beehiiv (cadeia interna),
      // ignorar. Vale a pena resolver se vai pra fora do domínio.
      if (host === "diaria.beehiiv.com" || host.endsWith(".beehiiv.com")) {
        return null;
      }
      return loc;
    } catch {
      return null;
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Para um post, popula `links[]` resolvendo URLs de tracking do Beehiiv
 * em paralelo com concurrency limit. Idempotente: se o post já tem
 * `links[]` não-vazio, retorna sem alterar (caller decide quando re-resolver).
 *
 * Refs #234.
 */
export async function populateLinksFromTracking(
  post: Post,
  concurrency = 5,
): Promise<{ resolved: number; skipped: number }> {
  if (post.links && post.links.length > 0) {
    return { resolved: 0, skipped: 0 };
  }
  const content = [post.html, post.markdown].filter(Boolean).join("\n");
  if (!content) return { resolved: 0, skipped: 0 };

  const trackingUrls = extractBeehiivTrackingLinks(content);
  if (trackingUrls.length === 0) {
    // Conteúdo sem tracking — fall-through pro extractLinks tradicional.
    post.links = extractLinks(content);
    return { resolved: 0, skipped: 0 };
  }

  const resolved = new Set<string>(extractLinks(content));
  let skipped = 0;
  for (let i = 0; i < trackingUrls.length; i += concurrency) {
    const batch = trackingUrls.slice(i, i + concurrency);
    const out = await Promise.all(batch.map((u) => resolveBeehiivTracking(u)));
    for (const u of out) {
      if (u) resolved.add(u);
      else skipped++;
    }
  }
  post.links = [...resolved];
  return { resolved: post.links.length, skipped };
}

/**
 * Converte ISO timestamp pra AAMMDD (formato usado em `data/editions/{N}/`).
 *
 * Usa timezone `America/Sao_Paulo` (UTC-3) — convenção do projeto: as pastas
 * de edição refletem a data brasileira, não UTC. Sem isso, edições publicadas
 * à noite BR (>=21h, em horário de verão >=22h) caem na pasta UTC do dia
 * seguinte e o lookup do `_internal/01-approved.json` falha silenciosamente.
 *
 * ISO date-only (`"2026-04-25"`) é tratado como BR-local midnight do mesmo dia
 * — sem isso, `new Date("2026-04-25")` interpreta como UTC midnight e a
 * conversão pra BR rola pro dia anterior (260424 quando o usuário esperaria 260425).
 */
export function aammddFromIso(iso: string): string {
  const trimmed = iso.trim();
  // Date-only: interpretar como dia BR sem rolar timezone (footgun).
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    // Validar ranges antes de retornar (#267) — previne "2026-13-99" → "261399" nonsense.
    const mm = parseInt(dateOnly[2], 10);
    const dd = parseInt(dateOnly[3], 10);
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return "";
    return `${dateOnly[1].slice(-2)}${dateOnly[2]}${dateOnly[3]}`;
  }
  const d = new Date(trimmed); // usa trimmed (consistência, #267)
  if (Number.isNaN(d.getTime())) return "";
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "2-digit",
    month: "2-digit",
    day: "2-digit",
  });
  const parts: Record<string, string> = {};
  for (const p of fmt.formatToParts(d)) {
    if (p.type !== "literal") parts[p.type] = p.value;
  }
  if (!parts.year || !parts.month || !parts.day) return "";
  return `${parts.year}${parts.month}${parts.day}`;
}

/**
 * Lê `data/editions/{AAMMDD}/_internal/01-approved.json` e extrai todas
 * as URLs cobertas pela edição (highlights + runners_up + buckets).
 *
 * `01-approved.json` é a source-of-truth pós-gate da edição — local,
 * confiável, sem dependência de Beehiiv API. Resolve o gap do #234
 * (`get_post_content` retorna URLs como tracking redirects).
 *
 * #3495: usa `resolveEditionDir()` (disk-aware, cobre os dois layouts —
 * flat legado `{AAMMDD}/` e nested novo `{AAMM}/{AAMMDD}/`, #2463/#3024;
 * mesmo fix do #3484) em vez de `editionDir()` — que sempre monta o path
 * nested sem checar o disco e causava `return []` silencioso para toda
 * edição ainda em layout flat, matando esta camada de URLs canônicas (#238)
 * sem aviso.
 *
 * Distingue "edição não existe no disco" (silencioso — esperado, ex: edição
 * produzida noutra máquina, ou ainda não criada) de "edição existe mas
 * `01-approved.json` não está lá" (sintoma real — emite warn no run-log,
 * `root` é repassado como `rootDir` do `logEvent`, isolando testes do
 * `data/run-log.jsonl` real da mesma forma que a resolução de path já é
 * isolada por `root`) de "edição existe, `01-approved.json` existe, mas o
 * conteúdo é JSON malformado" (#3498 — mesmo sintoma real do warn acima,
 * cenário concreto: write interrompido durante sync do junction do Google Drive
 * que é onde `data/` mora; sem o warn, a URL some da camada de dedup (#238)
 * sem nenhum sinal).
 *
 * `editionDirsCache` (opcional, #3498): quando fornecido (populado uma vez via
 * `enumerateEditionDirs()` por `populateAllFromApproved`), evita que cada
 * chamada refaça a varredura completa da árvore `data/editions` — o disco não
 * muda no meio de um Stage 0. Sem cache (chamada avulsa, testes, etc.), cai de
 * volta em `resolveEditionDir()` (1 varredura por chamada, como antes do
 * #3498).
 *
 * Refs #238.
 */
export function extractUrlsFromApproved(
  yymmdd: string,
  root: string = ROOT,
  editionDirsCache?: Map<string, string>,
): string[] {
  if (!yymmdd) return [];
  const editionsRootDir = resolve(root, "data", "editions");
  const editionDirPath = editionDirsCache
    ? (editionDirsCache.get(yymmdd) ?? resolve(editionsRootDir, yymmdd.slice(0, 4), yymmdd))
    : resolveEditionDir(editionsRootDir, yymmdd);
  const path = resolve(editionDirPath, "_internal/01-approved.json");
  if (!existsSync(path)) {
    if (existsSync(editionDirPath)) {
      logEvent(
        {
          edition: yymmdd,
          stage: null,
          agent: "refresh-past-editions",
          level: "warn",
          message:
            "01-approved.json não encontrado para edição existente no disco — camada de URLs canônicas (#238) inoperante para esta edição",
          details: { edition_dir: editionDirPath, expected_path: path },
        },
        root,
      );
    }
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    // #3498: antes engolia o erro em silêncio — JSON corrompido (ex: write
    // interrompido pelo sync do junction do Google Drive) tinha o mesmo sintoma do
    // "arquivo ausente" que o #3495 corrigiu, mas ficava de fora do warn.
    logEvent(
      {
        edition: yymmdd,
        stage: null,
        agent: "refresh-past-editions",
        level: "warn",
        message:
          "01-approved.json presente mas contém JSON inválido — camada de URLs canônicas (#238) inoperante para esta edição",
        details: { path, error: (e as Error).message },
      },
      root,
    );
    return [];
  }
  // #1678: bucket-walk delegado ao helper compartilhado (single-source — antes
  // duplicado aqui e em merge-local-pending; a divergência causou o #1659).
  const approvedUrls = extractUrlsFromBuckets(parsed as Parameters<typeof extractUrlsFromBuckets>[0]);
  // #9867: só o que a edição de fato renderizou — candidato que ficou no pool
  // não é "link usado". Sem `02-reviewed.md` local, mantém o approved inteiro.
  return restrictToRenderedUrls(approvedUrls, readReviewedMd(editionDirPath));
}

/** #9867: `02-reviewed.md` da edição, ou `null` se ausente/ilegível. */
function readReviewedMd(editionDirPath: string): string | null {
  const p = resolve(editionDirPath, "02-reviewed.md");
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/**
 * Para um post sem `links[]`, popula a partir do `_internal/01-approved.json`
 * local da edição correspondente. No-op se post já tem links ou se o
 * arquivo local não existe.
 *
 * `editionDirsCache` (opcional, #3498): repassado adiante pra
 * `extractUrlsFromApproved` — ver doc lá pra motivação.
 *
 * Refs #238.
 */
export function populateLinksFromApproved(
  post: Post,
  root: string = ROOT,
  editionDirsCache?: Map<string, string>,
): { populated: number } {
  if (post.links && post.links.length > 0) return { populated: 0 };
  const yymmdd = aammddFromIso(post.published_at);
  const urls = extractUrlsFromApproved(yymmdd, root, editionDirsCache);
  if (urls.length === 0) return { populated: 0 };
  post.links = urls;
  return { populated: urls.length };
}

/**
 * Para um array de posts, popula `links[]` a partir do approved.json local
 * de cada edição que não tem links ainda (#268 — extrai do block-scope inline
 * de main() pra ser testável diretamente).
 *
 * #3498: `enumerateEditionDirs()` (varredura de `data/editions` + cada
 * subpasta `{AAMM}`) é computado UMA VEZ aqui, antes do loop, e repassado
 * como cache pra cada `populateLinksFromApproved`/`extractUrlsFromApproved`.
 * Antes, cada post sem `links[]` disparava sua própria varredura completa da
 * árvore (via `resolveEditionDir()` sem cache) — custo que cresce conforme as
 * pastas mensais `{AAMM}` se acumulam, e que roda no Stage 0 de toda
 * `/diaria-1-pesquisa`/`/diaria-edicao`. O disco não muda no meio desta
 * função, então uma varredura basta.
 *
 * Retorna stats: { posts_touched, total_urls_populated }.
 */
export function populateAllFromApproved(
  posts: Post[],
  root: string = ROOT,
): { posts_touched: number; total_urls_populated: number } {
  let totalPopulated = 0;
  let postsTouched = 0;
  const editionsRootDir = resolve(root, "data", "editions");
  const editionDirsCache = enumerateEditionDirs(editionsRootDir);
  for (const post of posts) {
    if (post.links && post.links.length > 0) continue;
    const { populated } = populateLinksFromApproved(post, root, editionDirsCache);
    if (populated > 0) {
      totalPopulated += populated;
      postsTouched++;
    }
  }
  if (postsTouched > 0) {
    console.log(
      `Populated links[] from approved.json: ${postsTouched} post(s), ${totalPopulated} URLs`,
    );
  }
  return { posts_touched: postsTouched, total_urls_populated: totalPopulated };
}

/**
 * #1475: extrai entidades-chave dos highlights de uma edição para dedup temático.
 * Entidades = tokens capitalizados ≥4 chars, nomes de produto/programa/modelo.
 * Fonte: título da edição + títulos dos highlights em 01-approved.json.
 */
export function extractThemesFromApproved(
  yymmdd: string,
  editionTitle: string,
  root: string = ROOT,
): string[] {
  const entities = new Set<string>();
  const COMMON_WORDS = new Set([
    "para","como","desde","quando","onde","após","antes","entre","sobre","cada",
    "mais","menos","muito","todo","nova","novo","esse","esta","aqui","live",
    "updates","what","next","from","with","that","this","your","here","just",
    "also","into","plus","sent","read","view","open","free","best","only",
    "save","approved","senate","house","bill","draft","post","link","join",
    "learn","sign","share","click","send","chamber","deputies","federal",
    "government","nacional","brasil","global","world","first","last","real",
    "coming","inside","breaking","exclusive","report","analysis","launch",
    "launches","released","announces","introducing","presents","brings",
  ]);
  const addEntities = (text: string) => {
    const words = text.replace(/[^\p{L}\s\d.-]/gu, " ").split(/\s+/);
    for (const w of words) {
      if (w.length < 4) continue;
      if (COMMON_WORDS.has(w.toLowerCase())) continue;
      // camelCase (DeepSeek, SoberanIA, ChatGPT) — high signal
      if (/^[A-Z][a-z]+[A-Z]/.test(w)) { entities.add(w); continue; }
      // ALL-CAPS ≥3 (NVIDIA, GPT, LLM) — product/acronym
      if (/^[A-Z]{3,}$/.test(w)) { entities.add(w); continue; }
      // Capitalized word not in common list — keep if in edition title only
      if (/^[A-ZÀ-ÖØ-Þ]/.test(w)) entities.add(w);
    }
  };
  addEntities(editionTitle);
  for (const theme of recurringEventThemes(editionTitle)) entities.add(theme);
  const dir = resolveEditionDir(resolve(root, "data", "editions"), yymmdd);
  const reviewed = resolve(dir, "02-reviewed.md");
  // Usa os títulos efetivamente publicados, incluindo D2/D3, não candidatos.
  if (existsSync(reviewed)) {
    for (const block of readFileSync(reviewed, "utf8").split(/^---$/m)) {
      if (!/\*\*DESTAQUE\s+\d/m.test(block)) continue;
      const title = block.match(/\[([^\]]+)\]\(https?:/);
      if (title) for (const theme of recurringEventThemes(title[1])) entities.add(theme);
    }
  }
  return [...entities];
}

/**
 * #1475: popula themes[] em todos os posts a partir dos highlights locais.
 */
export function populateAllThemes(
  posts: Post[],
  root: string = ROOT,
): { posts_touched: number } {
  let touched = 0;
  for (const post of posts) {
    const yymmdd = aammddFromIso(post.published_at);
    const themes = extractThemesFromApproved(yymmdd, post.title, root);
    if (themes.length > 0) {
      post.themes = themes;
      touched++;
    }
  }
  if (touched > 0) {
    console.log(`Populated themes[] from approved.json: ${touched} post(s)`);
  }
  return { posts_touched: touched };
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}

function mergeById(existing: Post[], incoming: Post[]): Post[] {
  const byId = new Map<string, Post>();
  for (const p of existing) byId.set(p.id, p);
  for (const p of incoming) byId.set(p.id, p); // incoming wins on conflict (fresher data)
  return [...byId.values()];
}

/** #11511: títulos por URL; texto final vence o snapshot do Stage 1. */
function itemTitles(post: Post, root: string, editionDirs: Map<string, string>): Map<string, string> {
  const titles = new Map<string, string>();
  const put = (url: string, title: string) => {
    const clean = decodeHtmlEntities(title.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
    if (clean) titles.set(usedUrlKey(decodeHtmlEntities(url)), clean);
  };
  const aammdd = aammddFromIso(post.published_at);
  const dir = editionDirs.get(aammdd) ?? resolve(root, "data/editions", aammdd.slice(0, 4), aammdd);
  const approvedPath = resolve(dir, "_internal/01-approved.json");
  if (existsSync(approvedPath)) {
    try {
      const approved = JSON.parse(readFileSync(approvedPath, "utf8"));
      for (const bucket of ["highlights", "runners_up", "lancamento", "radar", "use_melhor", "video", "pesquisa", "noticias", "tutorial"]) {
        if (!Array.isArray(approved?.[bucket])) continue;
        for (const entry of approved[bucket]) {
          const article = entry?.article ?? entry;
          if (article?.url && typeof article.title === "string") put(article.url, article.title);
        }
      }
    } catch (error) {
      logEvent({ edition: aammdd, stage: null, agent: "refresh-past-editions", level: "warn",
        message: "Não foi possível carregar títulos de 01-approved.json (#11511)",
        details: { path: approvedPath, error: String(error) } }, root);
    }
  }
  for (const m of (post.html ?? "").matchAll(/<a\b[^>]*href=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    // Rótulos de navegação não substituem títulos conhecidos do approved.
    const label = m[2].replace(/<[^>]*>/g, "").trim();
    if (!/^(?:aprofunde|leia mais|fonte|saiba mais|https?:)/i.test(label)) put(m[1], label);
  }
  for (const md of [post.markdown ?? "", readReviewedMd(dir) ?? ""]) {
    for (const m of md.matchAll(/\*\*\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)\*\*/g)) put(m[2], m[1]);
  }
  return titles;
}

/** `root` isola leitura das edições locais e logs nos testes. */
export function renderMarkdown(posts: Post[], root: string = ROOT): string {
  const lines: string[] = [
    "# Últimas edições publicadas — para dedup",
    "",
    `**atualizado em:** ${new Date().toISOString().slice(0, 10)}`,
    `**edições carregadas:** ${posts.length}`,
    "",
    "Usado por `scripts/dedup.ts` para evitar repetir links ou temas das últimas edições.",
    "",
    "---",
    "",
  ];

  const editionDirs = enumerateEditionDirs(resolve(root, "data/editions"));
  for (const p of posts) {
    const date = p.published_at.slice(0, 10);
    // #8298: UNIÃO, não precedência — `p.links` (snapshot do gate da Etapa 1,
    // via `01-approved.json`) fica cego a troca/promoção editorial pós-gate;
    // o HTML publicado é a fonte de verdade sobre o que de fato saiu. O lado
    // que vem do HTML passa por `isContentLink` pra não inflar o arquivo com
    // boilerplate (rodapé social, hubs, amazon, wa.me, imagens — extractLinks
    // pega QUALQUER URL http(s) do conteúdo, sem noção de <a> vs <img>).
    const approvedLinks = p.links ?? [];
    const htmlContent = [p.html, p.markdown].filter(Boolean).join("\n");
    const htmlLinks = htmlContent
      ? extractLinks(htmlContent).filter(isContentLink)
      : [];
    const links = [...new Set([...approvedLinks, ...htmlLinks])];

    // Guard (#8298): quando já havia links[] do approved E o HTML publicado
    // contém link de conteúdo ausente dali, é sinal de troca/promoção
    // editorial pós-gate — loga warning explícito, nunca silêncio. Warning
    // (não invariante duro): este caminho roda regenerando past-editions.md
    // no Stage 0, e falhar duro aqui travaria a pipeline por causa de um dado
    // de proveniência, não de um erro editorial — a união já corrige o dado.
    // Só compara quando approvedLinks não é vazio: edição sem 01-approved.json
    // local (importada, ou de outra máquina) faria TODO htmlLink parecer
    // "divergente" por ausência de baseline, não por troca pós-gate — ruído,
    // não sinal. Checa `htmlContent` (não só `p.html`) — `htmlLinks` também
    // é derivado de `p.markdown` quando presente; gatear só em `p.html`
    // deixaria uma divergência vinda só de `markdown` passar em silêncio,
    // contradizendo o "nunca silêncio" acima (achado do code-review da PR #8299).
    if (approvedLinks.length > 0 && htmlContent) {
      const missingFromApproved = htmlLinks.filter((u) => !approvedLinks.includes(u));
      if (missingFromApproved.length > 0) {
        logEvent(
          {
            edition: aammddFromIso(p.published_at),
            stage: null,
            agent: "refresh-past-editions",
            level: "warn",
            message: `renderMarkdown: ${missingFromApproved.length} link(s) de conteúdo no HTML publicado ausentes de links[]/01-approved.json — provável troca/promoção editorial pós-gate (#8298)`,
            details: { post_id: p.id, title: p.title, missing: missingFromApproved },
          },
          root,
        );
      }
    }

    const titles = itemTitles(p, root, editionDirs);
    lines.push(
      `## ${date} — "${p.title}"`,
      p.web_url ? `URL: ${p.web_url}` : "",
      "",
      "Links usados:",
      ...links.map((u) => `- ${u}${titles.has(usedUrlKey(u)) ? ` — ${titles.get(usedUrlKey(u))}` : ""}`),
      ""
    );
    if (p.themes?.length) {
      lines.push("Temas cobertos:", ...p.themes.map((t) => `- ${t}`), "");
    }
    lines.push("---", "");
  }
  return lines.join("\n");
}

async function main(): Promise<number | void> {
  // #926: parser compartilhado.
  const { flags, positional } = parseCliArgs(process.argv.slice(2));

  // Modo regen-md-only (#162): regenera o MD a partir do raw existente.
  // Sem input file. Útil quando git resetou o tracked MD mas o raw
  // (gitignored) está atualizado.
  if (flags.has("regen-md-only")) {
    if (!existsSync(RAW_PATH)) {
      console.error(
        "past-editions-raw.json não existe — rode bootstrap (refresh-dedup-runner em modo full) antes",
      );
      return 1;
    }
    const posts = readJson<Post[]>(RAW_PATH);
    writeFileSync(MD_PATH, renderMarkdown(posts), "utf8");
    writeVoiceExcerpt(MD_PATH); // #9978
    console.log(
      `Regen MD-only: regenerated past-editions.md from raw (${posts.length} posts)`,
    );
    return;
  }

  const inputPath = positional[0];
  if (!inputPath) {
    console.error(
      "Usage: refresh-past-editions.ts <input.json> [--merge] [--resolve-tracking] | --regen-md-only",
    );
    return 1;
  }

  const isMerge = flags.has("merge");
  const resolveTracking = flags.has("resolve-tracking");
  const { dedupEditionCount } = loadConfig();

  const incoming = readJson<Post[]>(inputPath);

  let merged: Post[];
  if (isMerge && existsSync(RAW_PATH)) {
    const existing = readJson<Post[]>(RAW_PATH);
    merged = mergeById(existing, incoming);
    console.log(
      `Merge mode: ${existing.length} existing + ${incoming.length} incoming → ${merged.length} unique`
    );
  } else {
    merged = incoming;
    console.log(
      `Full mode: replacing raw store with ${incoming.length} posts` +
        (isMerge ? " (merge requested but no existing raw file — treating as full)" : "")
    );
  }

  merged.sort(
    (a, b) => new Date(b.published_at).getTime() - new Date(a.published_at).getTime()
  );
  const truncated = merged.slice(0, dedupEditionCount);

  // Popular links[] do _internal/01-approved.json local quando disponível
  // (#238). Source-of-truth completo pra cada edição produzida nesta máquina.
  // Sempre-on, sem flag — só lê arquivos locais, sem network. No-op pra posts
  // que já têm links (incluindo `--merge` com base existente populada).
  // #268: extraído de block-scope para função nomeada pra facilitar teste.
  populateAllFromApproved(truncated);

  // Resolução de tracking URLs do Beehiiv (#234). Opt-in via --resolve-tracking.
  // Cada post sem `links[]` populado tenta resolver via HEAD requests.
  if (resolveTracking) {
    let totalResolved = 0;
    let totalSkipped = 0;
    let postsTouched = 0;
    for (const post of truncated) {
      if (post.links && post.links.length > 0) continue;
      const { resolved, skipped } = await populateLinksFromTracking(post);
      totalResolved += resolved;
      totalSkipped += skipped;
      postsTouched++;
    }
    if (postsTouched > 0) {
      console.log(
        `Tracking resolution: ${postsTouched} post(s) sem links — ${totalResolved} URLs resolvidas, ${totalSkipped} HEAD failures`,
      );
    }
  }

  const rawTmp = RAW_PATH + ".tmp";
  writeFileSync(rawTmp, JSON.stringify(truncated, null, 2), "utf8");
  renameSync(rawTmp, RAW_PATH);

  const mdTmp = MD_PATH + ".tmp";
  writeFileSync(mdTmp, renderMarkdown(truncated), "utf8");
  renameSync(mdTmp, MD_PATH);
  writeVoiceExcerpt(MD_PATH); // #9978

  console.log(
    `Wrote ${truncated.length} editions (dedupEditionCount=${dedupEditionCount}) → ${MD_PATH}`
  );
}

// Guard contra import em tests — só rodar main() quando invocado como CLI.
if (isMainModule(import.meta.url)) {
  runCli(main);
}
