/**
 * prep-twitter-posts.ts (#3994, substitui publish-twitter.ts/twitter-oauth1.ts;
 * #4103 — dueAt via schedule compartilhado, mode customScheduled;
 * #4285/#4264 adendo do editor — gate de char limit pondera URL como 23 chars)
 *
 * Publicação no X mudou de "API direta da X" (OAuth 1.0a, pay-per-usage desde
 * que o free tier acabou — ~$0.20/post com link) para "via Buffer" (MCP
 * `claude_ai_Buffer`, plano Free, $0 — Buffer absorve o custo do lado dela).
 * A API da Buffer só é alcançável de dentro de uma sessão de agente (MCP), não
 * de um script Node puro rodado via Bash — por isso a publicação em si não é
 * mais um script: o orchestrator (Stage 5, `orchestrator-stage-5.md`) chama
 * `mcp__claude_ai_Buffer__create_post` diretamente, um destaque por vez.
 *
 * Este script faz só a parte determinística de antes (extração de texto +
 * gate de config + skip-existing) e devolve ao orchestrator, em JSON, a lista
 * exata de destaques que precisam ser postados. Depois de cada `create_post`,
 * o orchestrator chama `append-twitter-published.ts` pra gravar o resultado.
 *
 * Fonte do texto (#3992): SÓ a seção `# Curto` de 03-social.md (texto único
 * compartilhado com Threads, ≤280 chars, escrito por `social-curto`).
 * **Sem fallback** — ausência da seção/destaque é tratada como "sem conteúdo
 * pronto pro X nesta edição", nunca improvisando texto (decisão da issue #3994).
 *
 * **CTA aponta pra edição, não pra home (#4285/#4264 adendo do editor):**
 * `social-curto.md` escreve o placeholder literal `{edition_url}` no CTA
 * (mesmo padrão do `## post_pixel`) em vez de `"Mais em diar.ia.br"`
 * hardcoded. `resolve-edition-url.ts` já substitui `{edition_url}` no
 * `03-social.md` inteiro (incluindo `# Curto`) ANTES deste script rodar
 * (5c-2 roda antes de 5c-3b) — este script sempre lê o texto já com a URL
 * real. Ver `computeTwitterWeightedLength` abaixo pro porquê o gate de
 * limite não usa `text.length` cru contra essa URL.
 *
 * **Imagem (#4264):** cada post ganha `imageUrl`/`altText` resolvidos de
 * `06-public-images.json` (gerado por `upload-images-public.ts` no 5c-pre),
 * MESMO critério de precedência já usado por `publish-instagram.ts`
 * (~L488): `images.d{N}_4x5.url` (card com título, preferencial) com
 * fallback pro hero 2:1 (`images.cover.url` pra d1, `images.d{N}_2x1.url`
 * pra d2/d3 — #7399: a chave base 1:1 deixou de ser uploadada, sem consumidor
 * real; o hero 2:1 é sempre presente, é o mesmo usado pelo email). **Sem
 * fallback silencioso pro destaque inteiro** — se o cache não existe ou não tem a
 * entry, o post continua saindo (só texto, `imageUrl: null`) e o motivo vai
 * pra `skipped_image` (visível no resumo da edição) — X sem imagem é pior
 * que X nenhum, então isso nunca vira um `skipped` de verdade.
 *
 * **Multi-imagem (#8056, 260912):** o X não tem carrossel-swipe (diferente
 * do Instagram) — o equivalente nativo é um tweet com várias imagens
 * anexadas, exibidas em grade. Cada post agora também ganha `images`
 * (`resolveTwitterImages`, `TWITTER_IMAGE_LIMIT` = 4): quando o carrossel de
 * 5 slides do destaque está completo em `06-public-images.json` (capa + 3
 * parágrafos + CTA, `gen-carousel-cards.ts` no Stage 3), usa a CAPA + os 3
 * slides de PARÁGRAFO, nessa ordem (a mesma do Instagram) — descarta só o CTA.
 * São 4 imagens, exatamente `TWITTER_IMAGE_LIMIT`. O #8056 descartava também
 * a capa; o editor pediu a capa de volta no #8202 (reverter é trocar o slice
 * em `resolveTwitterImages`). Sem carrossel completo (edição antiga, upload
 * parcial), cai pro fallback de sempre — 1 imagem só, via
 * `resolveTwitterImage`. `imageUrl`/`altText` (singular) continuam
 * preenchidos com a 1ª entry de `images` — mantidos só por compatibilidade
 * de quem já lia esses 2 campos; o dispatch novo deve preferir `images`.
 *
 * **dueAt (#4103):** cada post ganha um `dueAt` calculado por
 * `computeScheduledAt` de `compute-social-schedule.ts` — o MESMO helper usado
 * por `publish-facebook.ts`/`publish-linkedin.ts`/`publish-instagram.ts`/
 * `publish-threads.ts` (fallback_schedule/timezone de `platform.config.json`).
 * Antes do #4103, o dispatch usava `mode: "addToQueue"` (fila própria da
 * Buffer) — os slots do canal na Buffer não têm relação com os horários
 * editoriais dos demais canais, e dessincronizavam (ex: X saindo às 08:55
 * enquanto Facebook/LinkedIn/Instagram/Threads saíam às 10:00, caso real
 * 260727). O orchestrator agora usa esse `dueAt` com `mode: "customScheduled"`
 * — um só dono do cronograma editorial (o `fallback_schedule` compartilhado).
 *
 * Uso:
 *   npx tsx scripts/prep-twitter-posts.ts \
 *     --edition-dir data/editions/260624/ \
 *     [--skip-existing]     # pula destaques já em 06-social-published.json (default: true)
 *     [--no-skip-existing]  # força re-inclusão
 *
 * Output (stdout, JSON): { enabled, published_path, posts: [{destaque, text, dueAt, imageUrl, altText, images}], skipped: [...], to_check: [{destaque, dueAt, channelId, manual?}], skipped_image: [...] }
 * `posts` é a lista que o orchestrator deve efetivamente postar via Buffer MCP
 * (`mode: "customScheduled"`, `dueAt` = `post.dueAt`; quando `images` não é
 * vazio, subir cada `url` com `upload_asset` (antes do `create_post`, #15539) e passar `assets: post.images.map(({altText}, i) => ({ image: { id: assetIds[i], metadata: { altText } } }))`
 * — **1 ou várias entries, nunca só a 1ª**. A ferramenta é
 * `mcp__claude_ai_Buffer__create_post`, que no conector atual tipa `assets`
 * como array (#11564, edição 261029). O `execute_mutation` do #8056 (260912)
 * só serve de fallback num conector que ainda o exponha — o atual não expõe
 * (ver `orchestrator-stage-5.md` §5c-3b).
 */

import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { appendSocialPosts, isHandedToEditor, readSocialPublished, RESUME_SKIP_STATUSES } from "./lib/social-published-store.ts";
import { parseDestaqueHeaders } from "./lint-social-md.ts";
import { extractSection, extractDestaqueBlock, assertNoScaffolding } from "./lib/extract-section.ts"; // #4309 — extração do `## dN` + guard de scaffolding
import { toSocialPostText } from "./lib/social-post-text.ts"; // #10441 — X não renderiza markdown
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { computeScheduledAt } from "./compute-social-schedule.ts";
import { isNoVideoEdition } from "./lib/diaria/d1-no-video.ts"; // #15025: sem vídeo, sem desvio do vertical
import { tagEditionUrlInText } from "./lib/edition-url.ts"; // #4295 — UTM per-channel na URL já resolvida
import { TWITTER_EDITION_UTM } from "./lib/shared/utm-registry.ts"; // #4295
import {
  finalizeUseMelhorPostText,
  findExistingUseMelhorEntry,
  summarizeUseMelhor,
  type UseMelhorDispatchSummary,
  planUseMelhorDispatch,
  reportUseMelhorPlan,
  reportUseMelhorSkip,
  resolveUseMelhorImages,
  type UseMelhorDispatchPlan,
} from "./lib/use-melhor-dispatch.ts"; // #9568 — 4º post (USE MELHOR)
import { resolveNarrativeVideo, resolveSocialCarousel, type SocialCarouselFormat } from "./lib/narrative-carousel.ts"; // #16582
import { resolveCarouselImageUrls } from "./lib/daily-carousel-card.ts"; // #8056 — multi-imagem
import { TWITTER_CHAR_LIMIT, TWITTER_URL_WEIGHT, computeTwitterWeightedLength } from "./lib/twitter-weight.ts"; // #10180
import { buildTwitterVideoReplyText, injectVideoLinkWithinLimit, textHasVideoLink } from "./lib/diaria/d1-video-link.ts"; // #10772, #12762
import { readD1VideoUrlForPosts as readD1VideoUrl } from "./lib/diaria/d1-video-link-file.ts"; // #10772; no-video.json vence a URL (#12588)
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "prep-twitter-posts.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// #10180: limite/peso do X vivem em lib/twitter-weight.ts (folha), compartilhado
// com o lint `curto-x-weight` do Stage 2/4. Reexportados aqui pra compat.
export { TWITTER_CHAR_LIMIT, TWITTER_URL_WEIGHT, computeTwitterWeightedLength };

/**
 * Extrai a lista de destaques da seção `# Curto` do 03-social.md.
 * Sem fallback (#3994): se a seção não existe, retorna `[]`.
 */
export function extractDestaquesFromCurto(socialMd: string): string[] {
  const section = extractSection(socialMd, "Curto");
  if (section === null) return [];
  return parseDestaqueHeaders(section);
}

/**
 * Extrai o texto do post `# Curto` para um destaque específico.
 * Retorna `null` se a seção `# Curto` ou o destaque dentro dela não existir
 * — nunca lança nem cai pra outra seção (#3994: sem fallback).
 */
export function extractCurtoText(
  socialMd: string,
  destaque: string,
  editionUrl: string | null = null,
): string | null {
  const normalized = socialMd.replace(/\r\n/g, "\n");
  const section = extractSection(normalized, "Curto");
  if (section === null) return null;

  // #4309: terminador corrigido via helper compartilhado (era `\n## d\d+\b`,
  // vazaria seções irmãs não-`## dN` — latente aqui hoje, mas mesma classe do
  // bug ativado em publish-instagram.ts/publish-facebook.ts).
  const dText = extractDestaqueBlock(section, destaque);
  if (dText === null) return null;
  // #8758: mesmo caso de publish-threads.ts — `{edition_url}` literal é o estado
  // esperado quando `resolve-edition-url.ts --validate-social` não reescreveu o
  // 03-social.md; resolver antes do guard. Sem editionUrl, segue recusado.
  const text = editionUrl ? dText.trim().replaceAll("{edition_url}", editionUrl) : dText.trim();
  assertNoScaffolding(text, `destaque '${destaque}' (twitter/curto)`);
  // #10441: X não renderiza markdown — mesmo ponto único dos outros canais
  // (antes deste fix era o único publicador que não removia `**`).
  return toSocialPostText(text);
}

export interface PrepResult {
  enabled: boolean;
  published_path: string | null;
  posts: Array<{
    destaque: string;
    text: string;
    dueAt: string;
    imageUrl: string | null;
    altText: string | null;
    /** #8056: até `TWITTER_IMAGE_LIMIT` imagens — preferir isto a `imageUrl`/`altText` no dispatch. */
    images: Array<{ url: string; altText: string }>;
    /**
     * #12762: resposta com o link do vídeo do dia, só no D1 e só quando o link
     * não coube no texto (nem sem as hashtags, #11402). No dispatch (Stage 5,
     * passo 5c-3b) vira o 2º item de `metadata.twitter.thread` do MESMO
     * `create_post` do D1: 1º item = `text` (+ imagens), 2º = `videoReply.text`.
     * `null`/ausente = post simples, sem thread.
     */
    videoReply?: { text: string } | null;
  }>;
  skipped: Array<{ destaque: string; reason: string }>;
  /**
   * #16735: entries do X em `send_unknown`, a conferir com `list_posts` antes
   * de qualquer novo `create_post` (`docs/x-send-unknown.md`). Vem do store,
   * então aparece mesmo com `posts` vazio. Vazio com `--no-skip-existing`.
   * `manual`: entregue ao editor; `list_posts` não o enxerga e não decide nada.
   */
  to_check: Array<{ destaque: string; dueAt: string | null; channelId: string | null; manual?: true }>;
  /** #4264: destaques com post normal mas sem imagem resolvida — motivo aqui, nunca em `skipped`. */
  skipped_image: Array<{ destaque: string; reason: string }>;
  /**
   * #9568: estado do 4º post (USE MELHOR) nesta rodada — `off`/`skip` com
   * motivo aparecem AQUI mesmo quando o item nunca chega a `skipped`
   * (plano desligado/pulado antes de olhar o texto).
   */
  use_melhor?: UseMelhorDispatchSummary;
}

/**
 * Resolve a URL pública + alt text de um destaque a partir de
 * `06-public-images.json` (#4264). MESMO critério de precedência de
 * `publish-instagram.ts` (~L488): card 4:5 (com título) > 1:1 (sempre
 * presente, sem título). Retorna `{ imageUrl: null, reason }` quando o
 * cache não existe ou não tem entry pro destaque — nunca lança.
 */
export function resolveTwitterImage(
  editionDir: string,
  destaque: string,
  editionDate: string,
): { imageUrl: string | null; altText: string | null; reason: string | null } {
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  if (!existsSync(publicImagesPath)) {
    return {
      imageUrl: null,
      altText: null,
      reason: "06-public-images.json ausente — rode upload-images-public.ts",
    };
  }

  let images: Record<string, { url?: string }> | undefined;
  try {
    const parsed = JSON.parse(readFileSync(publicImagesPath, "utf8")) as {
      images?: Record<string, { url?: string }>;
    };
    images = parsed.images;
  } catch (e: any) {
    return {
      imageUrl: null,
      altText: null,
      reason: `06-public-images.json inválido — ${e.message}`,
    };
  }

  // #7399: chave base 1:1 removida — fallback vai direto pro hero 2:1
  // (`cover` pra d1, `{destaque}_2x1` pra d2/d3).
  const heroKey = destaque === "d1" ? "cover" : `${destaque}_2x1`;
  const imageUrl = images?.[`${destaque}_4x5`]?.url ?? images?.[heroKey]?.url ?? null;
  if (!imageUrl) {
    return {
      imageUrl: null,
      altText: null,
      reason: `public URL para ${destaque} ausente em 06-public-images.json`,
    };
  }

  const altText = `Imagem do destaque ${destaque.toUpperCase()} da edição diar.ia.br de ${editionDate}`;
  return { imageUrl, altText, reason: null };
}

/**
 * #8056: máximo de imagens anexadas a um tweet — limite do produto X (grade
 * de até 4 imagens), não uma escolha nossa.
 */
export const TWITTER_IMAGE_LIMIT = 4;

/**
 * Resolve até `TWITTER_IMAGE_LIMIT` imagens pro tweet de um destaque (#8056).
 * Prefere o carrossel de 5 slides (capa + 3 parágrafos + CTA) já gerado pro
 * Instagram/Facebook/Threads — via `resolveCarouselImageUrls`, tudo-ou-nada,
 * `null` se QUALQUER slide faltar — descartando só o CTA (último): capa +
 * 3 slides de PARÁGRAFO viram imagem no X, nessa ordem (#8202, ver docstring
 * do arquivo).
 * Sem carrossel completo, cai pro fallback de sempre: 1 imagem só
 * (`resolveTwitterImage`, hero 4x5/2x1). Nunca lança — JSON corrompido cai
 * no mesmo fallback de 1 imagem que `resolveTwitterImage` já trata.
 */
export function resolveTwitterImages(
  editionDir: string,
  destaque: string,
  editionDate: string,
): {
  images: Array<{ url: string; altText: string }>;
  reason: string | null;
  carouselFormat?: SocialCarouselFormat;
  /** #16582: vídeo único aprovado; `images` é a reserva parada. */
  video?: { url: string; cover: string };
} {
  // #16735/#16582: capa + 3 slides, sem o convite (último).
  const slidesOf = (urls: string[]) =>
    urls.slice(0, -1).slice(0, TWITTER_IMAGE_LIMIT).map((url, i) => ({
      url,
      altText:
        i === 0
          ? `Capa do destaque ${destaque.toUpperCase()} da edição diar.ia.br de ${editionDate}`
          : `Slide ${i} do destaque ${destaque.toUpperCase()} da edição diar.ia.br de ${editionDate}`,
    }));
  const video = resolveNarrativeVideo(editionDir, destaque);
  if (video) {
    return { images: slidesOf(video.stills), reason: null, carouselFormat: "video", video: { url: video.url, cover: video.cover } };
  }
  const illustrated = resolveSocialCarousel(editionDir, destaque, null);
  if (illustrated.urls) return { images: slidesOf(illustrated.urls), reason: null, carouselFormat: "desenho" };
  const publicImagesPath = resolve(editionDir, "06-public-images.json");
  if (existsSync(publicImagesPath)) {
    try {
      const parsed = JSON.parse(readFileSync(publicImagesPath, "utf8")) as {
        images?: Record<string, { url?: string }>;
      };
      const carousel = resolveCarouselImageUrls(parsed.images, destaque);
      // #8202: capa + 3 parágrafos, descarta o CTA (último).
      if (carousel) return { images: slidesOf(carousel), reason: null, carouselFormat: "atual" };
    } catch {
      // JSON corrompido — cai pro fallback de 1 imagem abaixo, mesmo comportamento de resolveTwitterImage.
    }
  }
  const single = resolveTwitterImage(editionDir, destaque, editionDate);
  if (!single.imageUrl) return { images: [], reason: single.reason };
  return { images: [{ url: single.imageUrl, altText: single.altText! }], reason: null };
}

/**
 * #9568: imagens do tweet do 4º post — mesmo critério dos destaques (#8202):
 * carrossel tipográfico completo → capa + slides de PARÁGRAFO (sem o CTA), até
 * `TWITTER_IMAGE_LIMIT`; senão só a capa; sem capa → `[]` (post só texto).
 */
export function resolveUseMelhorTwitterImages(
  images: Record<string, { url?: string }> | undefined,
  plan: UseMelhorDispatchPlan,
  editionDate: string,
): Array<{ url: string; altText: string }> {
  const { carouselUrls, coverUrl } = resolveUseMelhorImages(images, plan);
  const urls = carouselUrls ? carouselUrls.slice(0, -1).slice(0, TWITTER_IMAGE_LIMIT) : coverUrl ? [coverUrl] : [];
  return urls.map((url, i) => ({
    url,
    altText:
      i === 0
        ? `Capa do Use Melhor da edição diar.ia.br de ${editionDate}`
        : `Slide ${i} do Use Melhor da edição diar.ia.br de ${editionDate}`,
  }));
}

/**
 * Deriva `editionDate` (AAMMDD) a partir do último segmento de `editionDir` —
 * mesmo padrão usado por `publish-facebook.ts`/`publish-linkedin.ts` (#270).
 */
function deriveEditionDate(editionDir: string): string {
  return editionDir.replace(/[/\\]+$/, "").split(/[/\\]/).pop() ?? "";
}

export function prepTwitterPosts(
  editionDir: string,
  opts: {
    skipExisting?: boolean;
    editionDate?: string;
    now?: number;
    /** Só pra teste (#9568): config parseado no lugar de `platform.config.json` do repo. */
    config?: unknown;
    /** Só pra teste (#9568, mesmo motivo do #3311): raiz do `data/run-log.jsonl` dos warns do 4º post. */
    logRootDir?: string;
  } = {},
): PrepResult {
  const skipExisting = opts.skipExisting ?? true;
  const editionDate = opts.editionDate ?? deriveEditionDate(editionDir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const gateConfig: any = opts.config ?? JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
  // #15025: edição sem vídeo não tem vertical, então nada desvia dele.
  const noVideo = isNoVideoEdition(editionDir);
  const twitterGateConfig = gateConfig?.publishing?.social?.twitter;
  if (twitterGateConfig?.enabled === false) {
    return { enabled: false, published_path: null, posts: [], skipped: [], to_check: [], skipped_image: [] };
  }

  const socialMdPath = resolve(editionDir, "03-social.md");
  if (!existsSync(socialMdPath)) {
    throw new Error("03-social.md não encontrado. Rode Stage 2 primeiro.");
  }
  const socialMd = readFileSync(socialMdPath, "utf8");

  const internalPath = resolve(editionDir, "_internal", "06-social-published.json");
  const rootPath = resolve(editionDir, "06-social-published.json");
  let publishedPath: string;
  if (existsSync(internalPath)) {
    publishedPath = internalPath;
  } else if (existsSync(rootPath)) {
    publishedPath = rootPath;
  } else {
    mkdirSync(resolve(editionDir, "_internal"), { recursive: true });
    publishedPath = internalPath;
  }

  const destaques = extractDestaquesFromCurto(socialMd);
  const posts: PrepResult["posts"] = [];
  const skipped: PrepResult["skipped"] = [];
  const skippedImage: PrepResult["skipped_image"] = [];

  const channelId: string | null = twitterGateConfig?.buffer_channel_id ?? null;
  const toCheck: PrepResult["to_check"] = skipExisting
    ? readSocialPublished(publishedPath)
        .posts.filter((p) => p.platform === "twitter" && p.status === "send_unknown")
        .map((p) => ({
          destaque: p.destaque,
          dueAt: p.scheduled_at ?? null,
          channelId,
          ...(isHandedToEditor(p) ? { manual: true as const } : {}),
        }))
    : [];

  if (destaques.length === 0) {
    return { enabled: true, published_path: publishedPath, posts, skipped, to_check: toCheck, skipped_image: skippedImage };
  }

  // #4295: URL da edição já resolvida (SEM UTM — resolve-edition-url.ts grava
  // só a URL base em 03-social.md, compartilhada por X/Threads/post_pixel).
  // Lida uma vez fora do loop; tag aplicada por destaque logo abaixo, DEPOIS
  // da extração/guard de scaffolding (nunca antes).
  const editionUrlFile = resolve(editionDir, "_internal", "05-edition-url.txt");
  const editionUrl = existsSync(editionUrlFile) ? readFileSync(editionUrlFile, "utf8").trim() : null;

  // #10772: link do vídeo do dia no D1, como 1º link do texto (o X monta o
  // card com o primeiro link). Ausente = caso normal; inválido = só aviso.
  const d1Video = readD1VideoUrl(editionDir);
  if (d1Video.warning) console.warn(`AVISO twitter/d1: ${d1Video.warning}`);

  const published = readSocialPublished(publishedPath);

  for (const d of destaques) {
    if (skipExisting) {
      // #16735: inclui `send_unknown` (o post pode existir na Buffer).
      const existing = published.posts.find(
        (p) => p.platform === "twitter" && p.destaque === d && RESUME_SKIP_STATUSES.has(p.status),
      );
      if (existing) {
        skipped.push({ destaque: d, reason: `already ${existing.status}` });
        continue;
      }
    }

    // #4309 finding 1 (self-review #2038): extractCurtoText pode lançar via
    // assertNoScaffolding (guard de scaffolding vazado/placeholder não
    // resolvido) — try/catch por destaque evita que 1 destaque ruim derrube
    // o prepTwitterPosts() inteiro da edição, mesmo padrão gracioso já usado
    // em publish-facebook.ts/publish-instagram.ts.
    let text: string | null;
    try {
      text = extractCurtoText(socialMd, d, editionUrl);
    } catch (e: any) {
      skipped.push({ destaque: d, reason: `erro extraindo texto: ${e.message}` });
      continue;
    }
    if (!text) {
      skipped.push({ destaque: d, reason: "destaque ausente na seção '# Curto'" });
      continue;
    }

    // #4295: tag UTM per-channel (utm_source=twitter) na URL da edição já
    // resolvida no texto — nunca muda o char count ponderado (a URL, com ou
    // sem query string, sempre conta TWITTER_URL_WEIGHT via t.co, ver abaixo).
    if (editionUrl) text = tagEditionUrlInText(text, editionUrl, TWITTER_EDITION_UTM);

    // #10772: só se couber no peso do X — estourar mantém o texto original
    // (o link vai como resposta, #12762), nunca derruba o post do D1. #11402:
    // antes de desistir, tenta sem as hashtags do fim.
    let videoReply: { text: string } | null = null;
    if (d === "d1" && d1Video.url) {
      const inj = injectVideoLinkWithinLimit(text, d1Video.url, TWITTER_CHAR_LIMIT, computeTwitterWeightedLength);
      if (inj.injected) {
        text = inj.text;
        if (inj.droppedHashtags) console.warn("AVISO twitter/d1: hashtags removidas para o link do vídeo caber em 280 (#11402)");
      } else if (!textHasVideoLink(text, d1Video.url)) {
        // #12762: o "para depois" ganha dono — a resposta sai na thread do
        // mesmo post da Buffer (passo 5c-3b do Stage 5), nunca fica sem passo.
        videoReply = { text: buildTwitterVideoReplyText(d1Video.url) };
        console.warn(
          `AVISO twitter/d1: link do vídeo não entrou no texto — ${inj.reason}; vai como resposta (2º item da thread do D1, #12762)`,
        );
      }
    }

    // #4285/#4264 adendo do editor: conta URL como TWITTER_URL_WEIGHT (peso
    // real do X via t.co), não o comprimento literal — {edition_url} resolvido
    // pode ter 40-80 chars literais sem de fato estourar o limite no X.
    const weightedLength = computeTwitterWeightedLength(text);
    if (weightedLength > TWITTER_CHAR_LIMIT) {
      skipped.push({
        destaque: d,
        reason: `texto com ${weightedLength} chars (peso X, URL=${TWITTER_URL_WEIGHT}; ${text.length} chars literais) excede ${TWITTER_CHAR_LIMIT} — sem truncagem silenciosa`,
      });
      continue;
    }

    // #4103: dueAt calculado pelo MESMO helper compartilhado com
    // Facebook/LinkedIn/Instagram/Threads — nunca uma fila própria da Buffer.
    const dueAt = computeScheduledAt({
      config: gateConfig,
      editionDate,
      destaque: d as "d1" | "d2" | "d3",
      platform: "twitter",
      now: opts.now,
      noVideo, // #15025
    });

    const { images, reason: imageReason, carouselFormat, video } = resolveTwitterImages(editionDir, d, editionDate);
    if (imageReason) {
      skippedImage.push({ destaque: d, reason: imageReason });
    }
    // imageUrl/altText (singular) mantidos por compatibilidade — sempre a
    // 1ª entry de `images` (ou null quando `images` está vazio).
    const imageUrl = images[0]?.url ?? null;
    const altText = images[0]?.altText ?? null;

    posts.push({ destaque: d, text, dueAt, imageUrl, altText, images, videoReply, ...(carouselFormat && { carouselFormat }), ...(video && { video }) });
  }

  // ── 4º post (USE MELHOR, #9568) — `## um` de `# Curto`, slot use_melhor_time.
  // Fail-soft: plano não-pronto ou texto faltando/estourando = só entra em
  // `skipped` (motivo), nunca afeta os destaques acima.
  const umPlan = planUseMelhorDispatch(editionDir, gateConfig);
  const umLogRoot = opts.logRootDir ?? ROOT;
  reportUseMelhorPlan("twitter", umPlan, { editionId: editionDate, rootDir: umLogRoot });
  let useMelhor: UseMelhorDispatchSummary = summarizeUseMelhor(umPlan, null);
  if (umPlan.status === "ready") {
    const existing = skipExisting ? findExistingUseMelhorEntry(published.posts, "twitter") : undefined;
    let umText: string | null = null;
    let umReason: string | null = existing ? `already ${existing.status}` : null;
    if (!umReason) {
      try {
        umText = extractCurtoText(socialMd, "um", editionUrl);
        if (!umText) umReason = "'## um' ausente na seção '# Curto'";
      } catch (e: any) {
        umReason = `erro extraindo texto: ${e.message}`;
      }
    }
    if (umText) {
      if (editionUrl) umText = tagEditionUrlInText(umText, editionUrl, TWITTER_EDITION_UTM);
      umText = finalizeUseMelhorPostText(umText);
      const weighted = computeTwitterWeightedLength(umText);
      if (weighted > TWITTER_CHAR_LIMIT) {
        umReason = `texto com ${weighted} chars (peso X) excede ${TWITTER_CHAR_LIMIT} — sem truncagem silenciosa`;
      }
    }
    if (umReason) {
      skipped.push({ destaque: "um", reason: umReason });
      if (!existing) {
        reportUseMelhorSkip("twitter", umReason, { editionId: editionDate, rootDir: umLogRoot });
        useMelhor = { status: "skip", reason: umReason };
      }
    } else if (umText) {
      let dueAt: string | null = null;
      try {
        dueAt = computeScheduledAt({ config: gateConfig, editionDate, destaque: "um", platform: "twitter", now: opts.now, noVideo });
      } catch (e: any) {
        // Erro de agendamento = falha real (mesmo peso dos destaques): grava
        // `failed` no store em vez de só pular — vira sinal do invariante pós-dispatch.
        const reason = `schedule_error: ${e.message}`;
        skipped.push({ destaque: "um", reason });
        appendSocialPosts(publishedPath, [
          { platform: "twitter", destaque: "um", url: null, status: "failed", scheduled_at: null, reason },
        ]);
        useMelhor = { status: "skip", reason };
      }
      if (dueAt) {
        let publicImages: Record<string, { url?: string }> | undefined;
        try {
          publicImages = (
            JSON.parse(readFileSync(resolve(editionDir, "06-public-images.json"), "utf8")) as {
              images?: Record<string, { url?: string }>;
            }
          ).images;
        } catch {
          publicImages = undefined;
        }
        const images = resolveUseMelhorTwitterImages(publicImages, umPlan, editionDate);
        if (images.length === 0) {
          skippedImage.push({
            destaque: "um",
            reason: umPlan.imageWarning ?? "capa do 4º post ausente em 06-public-images.json — post só texto",
          });
        }
        posts.push({
          destaque: "um",
          text: umText,
          dueAt,
          imageUrl: images[0]?.url ?? null,
          altText: images[0]?.altText ?? null,
          images,
        });
      }
    }
  }

  return { enabled: true, published_path: publishedPath, posts, skipped, to_check: toCheck, skipped_image: skippedImage, use_melhor: useMelhor };
}

async function main() {
  const { values } = parseArgs(process.argv.slice(2));
  const editionDirArg = values["edition-dir"];
  if (!editionDirArg) {
    console.error("ERRO: --edition-dir é obrigatório.");
    process.exit(1);
  }
  const editionDir = resolve(ROOT, editionDirArg);
  const noSkipExisting = process.argv.includes("--no-skip-existing");

  try {
    const result = prepTwitterPosts(editionDir, { skipExisting: !noSkipExisting });
    console.log(JSON.stringify(result, null, 2));
  } catch (e: any) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
