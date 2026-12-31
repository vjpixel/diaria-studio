/**
 * generate-arquivo-titles.ts (#4265 item 1)
 *
 * Gera `scripts/lib/shared/titles-cache.json` — um mapa `slug → {title,
 * publishDate}` construído a partir de `data/beehiiv-cache/posts/*.json`
 * (populado por `scripts/beehiiv-sync.ts`). Resolve o problema descrito em
 * #4265: `displayTextFromLoc` (`workers/arquivo/src/render-archive.ts`)
 * deriva o título só do slug da URL, e o Beehiiv remove acentos deixando o
 * caractere vazio — produzindo palavras quebradas ("Anthropic lan a o claude
 * opus 5" em vez de "Anthropic lança o Claude Opus 5").
 *
 * **Match por SLUG, nunca por URL completa** (decisão do #4265): o `web_url`
 * do cache aponta pro domínio antigo (`diaria.beehiiv.com/p/...`), o sitemap
 * público aponta pro domínio de marca (`diar.ia.br/p/...`) — só o último
 * segmento do path (o slug) é idêntico nos dois lados.
 *
 * O JSON gerado é COMMITADO dentro de `workers/arquivo/` — o Worker
 * (`render-archive.ts`) importa estaticamente em build-time (bundlado pelo
 * esbuild do Wrangler), nunca faz fetch de `data/` em runtime (o Worker
 * roda no edge, sem acesso a `data/`). Um slug ausente do cache cai no
 * fallback `displayTextFromLoc` já existente — nunca quebra o `<a href>`.
 *
 * **Execução:** precisa do junction `data/` (Google Drive) populado por
 * `beehiiv-sync.ts` — não roda em sessão cloud sem esse acesso (ver
 * `scripts/lib/exec-mode.ts`). Rodar numa sessão local após qualquer sync
 * novo de posts e commitar o JSON resultante.
 *
 * **#5131 (12/ago/2026): ganhou `coverImageUrl` opcional por entrada.**
 * Mesmo script, mesmo dataset (`data/beehiiv-cache/posts/*.json`) — só
 * passou a ler `thumbnail_url` de cada post pra alimentar `og:image`/
 * `twitter:image` do arquivo e dos hubs (`render-archive.ts`/`hub-page.ts`
 * via `scripts/build-hub-page.ts`). Ver docstring de `RawCachedPost.thumbnail_url`
 * pra origem/rationale. **Esta sessão (overnight, cloud) não teve acesso a
 * `data/` pra rodar o gerador de verdade** — o campo é código correto e
 * testado (`buildTitlesCache`), mas `titles-cache.json` committado ainda
 * NÃO tem `coverImageUrl` em nenhuma entrada até uma sessão local rodar
 * este script de novo e commitar o resultado (mesma disciplina que o
 * `title`/`publishDate` originais já seguiam desde #4265 — regenerar
 * localmente é sempre o próximo passo depois de mudar este script).
 *
 * Uso:
 *   npx tsx scripts/generate-arquivo-titles.ts
 *   npx tsx scripts/generate-arquivo-titles.ts --out scripts/lib/shared/titles-cache.json
 *   npx tsx scripts/generate-arquivo-titles.ts --check   # só reporta, não escreve
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "./lib/atomic-write.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import {
  loadPublishDateOverrides,
  resolvePublishDate,
  unixSecondsToBrtDate,
  type PublishDateOverridesResult,
} from "./lib/beehiiv-publish-date.ts";
import { deriveDek } from "./lib/site-archive-pages.ts";
import { correctPublishedPost } from "./lib/shared/edition-cache-reader.ts";
// #14001: o shape do post cru vive em lib (também lido por `lib/hub-sources.ts`
// e pelos checks de staleness) — reexportado aqui para os importadores de sempre.
import type { RawCachedPost } from "./lib/raw-cached-post.ts";
refuseDryRunEntrypoint(import.meta.url, "generate-arquivo-titles.ts"); // #17821
export type { RawCachedPost } from "./lib/raw-cached-post.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const POSTS_DIR = resolve(ROOT, "data/beehiiv-cache/posts");
const DEFAULT_OUT = resolve(ROOT, "scripts/lib/shared/titles-cache.json");

export interface ArquivoTitleEntry {
  title: string;
  /** `YYYY-MM-DD` — via `resolvePublishDate` (`lib/beehiiv-publish-date.ts`,
   * #4796): override por slug primeiro, senão `publish_date` (Unix seconds)
   * ajustado pra BRT (UTC-3), mesmo padrão de `monthly-relink-to-diaria.ts`
   * — pra não cruzar o dia errado perto da meia-noite UTC. */
  publishDate: string;
  /** URL da capa da edição (#5131), pra `og:image`/`twitter:image` do
   * arquivo/hubs — ver nota de `RawCachedPost.thumbnail_url` acima sobre a
   * origem. Sempre `1600×800` (dimensão fixa do D1 2x1 gerado pelo
   * pipeline — ver `scripts/image-generate.ts` — que é a imagem uploadada
   * como thumbnail via #2341; nenhum campo de dimensão vem do Beehiiv em
   * si, então o Worker que consome isto assume esse valor fixo em vez de o
   * cache carregar `width`/`height` redundantes). Ausente quando o post não
   * tinha thumbnail no momento do sync (nunca bloqueia — og:image vira
   * opcional no Worker consumidor). */
  coverImageUrl?: string;
  /** "Linha fina" da edição — D2|D3, nunca o D1 (#8345). Mesmo valor que
   * `deriveDek` (`lib/site-archive-pages.ts`) produz pro `<meta name="dek">`
   * das páginas `/p/*` — reusado aqui (import direto, não duplicado) pra
   * alimentar a listagem do arquivo com o MESMO texto. Ausente quando a
   * edição não tem `subtitle` nem `preview_text` (raro — 5/269 no dataset
   * medido em 260918); o Worker consumidor trata como "sem dek", nunca
   * renderiza `undefined`. */
  dek?: string;
}

export type TitlesCache = Record<string, ArquivoTitleEntry>;

/** Extrai o último segmento não-vazio do path de uma URL — mesma lógica de
 * `slugOf`/`displayTextFromLoc` em `render-archive.ts` (mantida em paralelo,
 * não importada, porque este script roda em Node puro e o Worker é bundle
 * separado — ver nota de fronteira em `workers/arquivo/src/render-archive.ts`). */
function slugFromUrl(url: string): string | null {
  try {
    const path = new URL(url).pathname;
    const parts = path.split("/").filter(Boolean);
    return parts[parts.length - 1] ?? null;
  } catch {
    return null;
  }
}

/** Converte `publish_date` (Unix seconds) num rótulo `YYYY-MM-DD` ajustado
 * pra BRT (UTC-3). Alias de `unixSecondsToBrtDate` (`lib/beehiiv-publish-date.ts`,
 * #4796) mantido aqui pra não quebrar imports/testes existentes deste
 * módulo — a lógica de fato vive só no helper compartilhado. */
export const publishDateLabel = unixSecondsToBrtDate;

/**
 * Pure: constrói o mapa slug → {title, publishDate} a partir dos posts crus
 * do cache. Ignora (com warning no `warnings` retornado, nunca lança) posts
 * sem slug resolvível, sem título (nem `title` nem `subject`) ou sem
 * `publish_date` — todos os 3 campos são necessários pro Worker usar a
 * entrada (item 1 exige título real + data de publicação juntos).
 *
 * @param overridesResult   Injetável pra testes (confirma que a função
 *                           propaga um override presente/erro/descarte real
 *                           — #4803); default é `loadPublishDateOverrides()`,
 *                           o arquivo committado.
 */
export function buildTitlesCache(
  posts: RawCachedPost[],
  overridesResult: PublishDateOverridesResult = loadPublishDateOverrides(),
): { cache: TitlesCache; warnings: string[] } {
  const cache: TitlesCache = {};
  const warnings: string[] = [];

  // #4803: falha ao ler/validar o override NÃO pode ficar só em stderr — um
  // erro de sintaxe do editor reverteria silenciosamente pro `publish_date`
  // bruto que a #4796 existe pra corrigir.
  if (overridesResult.error) {
    warnings.push(
      `beehiiv-publish-date-overrides.json malformado (${overridesResult.error}) — seguindo SEM nenhum override; slugs afetados voltam pro publish_date bruto (comportamento pré-#4796)`,
    );
  }
  for (const w of overridesResult.discarded) warnings.push(`beehiiv-publish-date-overrides.json: ${w}`);

  for (const post of posts) {
    const slug = post.slug ?? (post.web_url ? slugFromUrl(post.web_url) : null);
    // #5101 item 3a: normaliza pra NFC — o título vem direto do cache da API
    // da Beehiiv (`post.title`/`post.subject`) e pode chegar em NFD (mesma
    // causa-raiz do item 3a: acento como base+diacrítico separado em vez de
    // codepoint composto). Não conserta o SLUG (já baked, imutável sem quebrar
    // link publicado — fora de escopo), mas garante que o TÍTULO exibido pelo
    // Worker `arquivo` (`render-archive.ts`, via este cache) renderize com
    // acentos corretos em vez de potencialmente depender de normalização
    // implícita do runtime. Idempotente — string já NFC passa inalterada.
    const rawTitle = post.title ?? post.subject;
    const title = rawTitle?.normalize("NFC");

    if (!slug) {
      warnings.push(`post sem slug resolvível (web_url=${post.web_url ?? "ausente"})`);
      continue;
    }
    if (!title) {
      warnings.push(`slug "${slug}" sem title/subject — pulado`);
      continue;
    }

    // #4796: override por slug primeiro, cai no publish_date bruto pra todo o resto.
    const publishDate = resolvePublishDate(slug, post.publish_date, overridesResult.overrides);
    if (!publishDate) {
      warnings.push(`slug "${slug}" sem publish_date — pulado`);
      continue;
    }

    // #5131: só string não-vazia vira coverImageUrl — um `thumbnail_url`
    // ausente/vazio no post cru não deve virar `""` no cache (o Worker
    // consumidor checa truthiness, mas manter a invariante "presente =
    // não-vazia" evita um `<meta property="og:image" content="">` morto se
    // algum consumidor futuro checar só `!== undefined`).
    const coverImageUrl = post.thumbnail_url ? post.thumbnail_url : undefined;

    // #8345: mesma derivação que alimenta <meta name="dek"> nas páginas
    // /p/* (deriveDek — subtitle, senão preview_text, senão ausente).
    const dek = deriveDek({ subtitle: post.subtitle, preview_text: post.preview_text });

    cache[slug] = {
      title,
      publishDate,
      ...(coverImageUrl ? { coverImageUrl } : {}),
      ...(dek ? { dek } : {}),
    };
  }

  return { cache, warnings };
}

/** Lê `data/beehiiv-cache/posts/*.json` (exclui `index.json`, que tem outro
 * shape). Lança se o diretório não existir — caller (main) trata com
 * mensagem explícita (sessão cloud sem junction `data/`, ver nota do módulo). */
function loadRawPosts(): RawCachedPost[] {
  if (!existsSync(POSTS_DIR)) {
    throw new Error(
      `diretório não encontrado: ${POSTS_DIR} — precisa do junction data/ (Google Drive) ` +
        `populado por beehiiv-sync.ts. Rodar numa sessão local (ver CLAUDE.md, junction data/).`,
    );
  }
  const files = readdirSync(POSTS_DIR).filter(
    (f) => f.endsWith(".json") && f !== "index.json",
  );
  const posts: RawCachedPost[] = [];
  for (const f of files) {
    try {
      // #18126: o cache guarda o texto como foi enviado; o dek precisa da correção.
      posts.push(correctPublishedPost(JSON.parse(readFileSync(resolve(POSTS_DIR, f), "utf8"))));
    } catch (e) {
      process.stderr.write(
        `[generate-arquivo-titles] ⚠ falha ao parsear ${f}: ${e instanceof Error ? e.message : e}\n`,
      );
    }
  }
  return posts;
}

function main(): void {
  const argv = process.argv.slice(2);
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx >= 0 ? resolve(argv[outIdx + 1]) : DEFAULT_OUT;

  let posts: RawCachedPost[];
  try {
    posts = loadRawPosts();
  } catch (e) {
    console.error(`[generate-arquivo-titles] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }

  const { cache, warnings } = buildTitlesCache(posts);
  for (const w of warnings) process.stderr.write(`[generate-arquivo-titles] ⚠ ${w}\n`);

  const entryCount = Object.keys(cache).length;
  process.stderr.write(
    `[generate-arquivo-titles] ${entryCount}/${posts.length} posts com título+data resolvidos.\n`,
  );

  if (check) {
    process.stderr.write("[generate-arquivo-titles] --check: não escreve.\n");
    return;
  }

  writeFileAtomic(outPath, `${JSON.stringify(cache, null, 2)}\n`);
  console.log(outPath);
}

if (isMainModule(import.meta.url)) {
  main();
}
