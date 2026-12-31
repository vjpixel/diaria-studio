/**
 * render-social-html.ts
 *
 * Renderiza 03-social.md como HTML mobile-friendly para preview no browser.
 * Output: HTML standalone com cards por plataforma e posts visualmente separados.
 *
 * Uso:
 *   npx tsx scripts/render-social-html.ts --md data/editions/260526/03-social.md --out data/editions/260526/_internal/social-preview.html --images data/editions/260526/06-public-images.json
 *
 * Flags:
 *   --md <path>       (obrigatório) markdown 03-social.md
 *   --out <path>      (obrigatório) HTML de saída
 *   --images <path>   06-public-images.json (na RAIZ da edição, não em _internal/)
 *   --require-images  exit≠0 se imagens não resolverem (default: warn-only)
 *
 * #1800: sem --images (ou path inválido), o preview saía SEM imagens
 * silenciosamente — o editor revisava o gate achando que o social estava sem
 * imagem. Agora: catch não é mais silencioso (warn loud no stderr) + check de
 * contagem de <img> vs posts de destaque pós-render.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { stripHtmlComments } from "./merge-social-md.ts";
import { basename, dirname, resolve } from "node:path";
import { resolveSocialImageUrl } from "./lib/social-image-url.ts";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { isCarouselSwipeIndicatorEnabled } from "./lib/carousel-swipe-indicator.ts"; // #15052
import { escHtml } from "./lib/html-escape.ts"; // #1990 follow-up
import { toSocialPostText } from "./lib/social-post-text.ts"; // #10441 preview = texto publicado, sem negrito
import {
  KNOWN_SOCIAL_CHANNELS,
  TEXTO_UNICO_CHANNELS,
  CURTO_CHANNELS,
  formatChannelLabels,
  channelPublishLines, // #10451: linhas que o publish acrescenta
  type SocialChannel,
} from "./lib/social-cta-lines.ts"; // #4091: fonte única de verdade dos canais
import { previewFormatNote, previewInstagramFormats, type PreviewFormat } from "./lib/carousel-rotation-edition.ts"; // #16644
import { readInstagramTestOverride } from "./lib/instagram-test-override.ts"; // #8681 preview override
import {
  USE_MELHOR_POST_ID,
  describeUseMelhorPostStatus,
  loadUseMelhorPostConfigState,
} from "./lib/use-melhor-post.ts"; // #9568
import { gatherUseMelhorStatusInput } from "./lib/use-melhor-status.ts"; // #9568
import { readInstagramCommentScopeGranted } from "./lib/instagram-comment-scope.ts"; // #11750
import {
  finalizeUseMelhorPostText,
  finalizeUseMelhorTextChannelPostText,
  applyUseMelhorUtmToText,
  planUseMelhorDispatch,
  prependUseMelhorCaptionTitle,
} from "./lib/use-melhor-dispatch.ts"; // #10087: preview = texto publicado do `## um`; #10451: título da legenda
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "render-social-html.ts"); // #17821

export interface ImageMap {
  [key: string]: {
    url: string;
    filename?: string;
    md5?: string;
    /** #1584: Cloudflare URL preservada quando upload-images-public roda em
     * múltiplos modes (newsletter primeiro CF, social depois Drive). */
    cloudflare_url?: string;
  };
}

export interface ImageLoadResult {
  map: ImageMap;
  warnings: string[];
}

/**
 * Carrega o mapa de imagens. #1800: nunca falha em silêncio — cada cenário de
 * "sem imagens" vira um warning explícito (não um catch vazio).
 */
export function loadImageMap(imagesPath: string | null): ImageLoadResult {
  const warnings: string[] = [];
  if (!imagesPath) {
    warnings.push(
      "--images ausente: preview renderizado SEM imagens dos destaques. " +
        "Passe --images data/editions/{AAMMDD}/06-public-images.json (na RAIZ da edição).",
    );
    return { map: {}, warnings };
  }
  if (!existsSync(imagesPath)) {
    warnings.push(`--images path não existe: ${imagesPath} — preview SEM imagens.`);
    return { map: {}, warnings };
  }
  try {
    const raw = JSON.parse(readFileSync(imagesPath, "utf8"));
    const map: ImageMap = raw.images ?? raw;
    if (!map || typeof map !== "object" || Object.keys(map).length === 0) {
      warnings.push(`--images vazio (${imagesPath}) — preview SEM imagens.`);
      return { map: {}, warnings };
    }
    return { map, warnings };
  } catch (e) {
    warnings.push(
      `--images inválido/não-JSON (${imagesPath}): ${(e as Error).message} — preview SEM imagens.`,
    );
    return { map: {}, warnings };
  }
}

export interface Post {
  destaque: string;
  main: string;
  commentDiaria?: string;
  commentPixel?: string;
  hashtags: string;
}

export interface Platform {
  name: string;
  posts: Post[];
  note?: string;
}

/**
 * #13428: remove comentários HTML (ex: `<!-- char_count: N -->` do social-writer)
 * antes de renderizar — o splice manual do gate (swap-destaque) não passa pelo
 * strip do merge-social-md, e o preview os mostraria escapados como texto.
 * Fail-soft: input mal-formado cai na regex lazy em vez de abortar o preview.
 */
function stripPreviewComments(text: string): string {
  try {
    return stripHtmlComments(text).stripped;
  } catch {
    return text.replace(/<!--[\s\S]*?-->/g, "");
  }
}

export function parsePlatforms(rawText: string): Platform[] {
  const text = stripPreviewComments(rawText);
  const platforms: Platform[] = [];
  const platformBlocks = text.split(/^# /m).filter(Boolean);

  for (const block of platformBlocks) {
    const lines = block.split("\n");
    const name = lines[0].trim();

    let note = "";
    const noteMatch = block.match(/^> .+$/m);
    if (noteMatch) note = noteMatch[0].replace(/^> /, "").replace(/\*\*/g, "");

    const postBlocks = block.split(/^## /m).slice(1);
    const posts: Post[] = [];

    for (const pb of postBlocks) {
      const pbLines = pb.split("\n");
      const destaque = pbLines[0].trim().toUpperCase();

      const commentDiariaIdx = pb.indexOf("### comment_diaria");
      const commentPixelIdx = pb.indexOf("### comment_pixel");

      let mainEnd = pb.length;
      if (commentDiariaIdx > 0) mainEnd = Math.min(mainEnd, commentDiariaIdx);
      if (commentPixelIdx > 0) mainEnd = Math.min(mainEnd, commentPixelIdx);

      const mainText = pb.slice(pbLines[0].length + 1, mainEnd).trim();

      let commentDiaria = "";
      if (commentDiariaIdx >= 0) {
        const cdEnd = commentPixelIdx > commentDiariaIdx ? commentPixelIdx : pb.length;
        commentDiaria = pb.slice(commentDiariaIdx + "### comment_diaria".length, cdEnd).trim();
      }

      let commentPixel = "";
      if (commentPixelIdx >= 0) {
        commentPixel = pb.slice(commentPixelIdx + "### comment_pixel".length).trim();
      }

      const hashtagMatch = mainText.match(/^#[A-Za-zÀ-ú].*$/m);
      const hashtags = hashtagMatch ? hashtagMatch[0] : "";
      const mainClean = mainText.replace(/^#[A-Za-zÀ-ú].*$/m, "").trim();

      posts.push({ destaque, main: mainClean, commentDiaria, commentPixel, hashtags });
    }

    platforms.push({ name, posts, note });
  }

  return platforms;
}

/** #1690: o post_pixel é o post standalone de D1 no perfil pessoal (vjpixel). */
export function isPostPixel(destaque: string): boolean {
  return /^post.?pixel/i.test(destaque.trim());
}

/**
 * (#9568) Slides do carrossel tipográfico do 4º post (`## um`): capa → p1..pN
 * → CTA, chaves `um_carousel_{slot}`. Tudo-ou-nada: sem capa, sem nenhum
 * parágrafo ou sem CTA → `undefined`. N é variável (decisão do editor).
 */
function buildUseMelhorCarouselImages(imageUrls: ImageMap): { label: string; url: string }[] | undefined {
  const key = (slot: string) => `${USE_MELHOR_POST_ID}_carousel_${slot}`;
  const slots = ["cover"];
  for (let i = 1; imageUrls[key(`p${i}`)]; i++) slots.push(`p${i}`);
  slots.push("cta");
  if (slots.length < 3 || slots.some((s) => !imageUrls[key(s)])) return undefined;
  const total = slots.length;
  const out = slots.map((slot, i) => ({
    label: `${i + 1}/${total}${slot === "cover" ? " · Capa" : slot === "cta" ? " · CTA" : ""}`,
    url: resolveSocialImageUrl(imageUrls[key(slot)], () => {}),
  }));
  return out.every((s) => s.url) ? out : undefined;
}

function getImageUrl(destaque: string, imageUrls: ImageMap, postPixelImageNum = "1"): string {
  // #9568: o 4º post não tem foto — a "imagem" é a capa tipográfica do carrossel.
  if (destaque.trim().toLowerCase() === USE_MELHOR_POST_ID) {
    const cover = imageUrls[`${USE_MELHOR_POST_ID}_carousel_cover`];
    return cover ? resolveSocialImageUrl(cover, () => {}) : "";
  }
  // #1690: post_pixel reusa a imagem do D1 por padrão; #2549: override per-edição
  // (quando o post pessoal cobre outro destaque, ex: D2) via marker.
  const dNum = isPostPixel(destaque) ? postPixelImageNum : destaque.replace(/\D/g, "");
  // Cadeia de fallback: card 4:5 (1080x1350, com o título na própria imagem)
  // tem precedência sobre o hero 2:1 quando a edição o gerou — é o que de
  // fato vai pro feed. Ausente → hero 2:1 (`cover` pra d1, `d{N}_2x1` pra
  // d2/d3). Ausente também → chave BASE `d{dNum}` (1:1 legado) — #7399
  // removeu essa chave do cache PÚBLICO/CLOUD (`06-public-images.json`), então
  // esse 3º fallback é inerte no caminho de publicação real; ele segue vivo
  // porque o preview LOCAL do Studio (`buildLocalSocialImageMap` em
  // studio-review.ts) monta seu próprio ImageMap a partir dos arquivos que a
  // Etapa 3 gera em disco: o card 4:5 (`d{N}_4x5`) e os slides do carrossel
  // quando existem, e o hero (`04-d{N}-2x1.jpg`; `-1x1.jpg` só em edições
  // anteriores ao #12226) sob essa chave base. Edição sem o card 4:5 depende
  // deste fallback: sem ele o preview local perde a imagem do destaque.
  // #1635: resolução delegada ao helper puro — prefere cloudflare_url, senão a
  // url real (Drive serve inline), nunca chuta uma key Cloudflare sem md5.
  const card = imageUrls[`d${dNum}_4x5`];
  if (card) return resolveSocialImageUrl(card, (m) => console.error(m));
  const heroKey = dNum === "1" ? "cover" : `d${dNum}_2x1`;
  const hero = imageUrls[heroKey];
  if (hero) return resolveSocialImageUrl(hero, (m) => console.error(m));
  return resolveSocialImageUrl(imageUrls[`d${dNum}`], (m) => console.error(m));
}

/**
 * #6005 Parte B / #6064: resolve os 5 slides do carrossel diário do
 * Instagram pra `key` (ex: "d1") — capa (`d{N}_4x5`) + 3 parágrafos + CTA
 * (`d{N}_carousel_{p1,p2,p3,cta}`). Tudo-ou-nada, mesma regra de
 * `resolveCarouselImageUrls` (daily-carousel-card.ts): se QUALQUER um dos 4
 * slides sem foto faltar em `imageUrls`, retorna `undefined` (preview cai pro
 * card único, igual ao que `publish-instagram.ts` faz na publicação real).
 *
 * #15052 item 5: com o indicador de deslize ligado (`swipeCover`, default o
 * flag de `platform.config.json`) a capa da prévia é a do carrossel,
 * `d{N}_carousel_cover`, a mesma que Instagram/Threads/LinkedIn documento/TikTok
 * publicam, com queda para `d{N}_4x5` (mesma regra de `resolveCarouselImageUrls`).
 */
export function buildCarouselImages(
  key: string,
  imageUrls: ImageMap,
  swipeCover: boolean = isCarouselSwipeIndicatorEnabled(),
): { label: string; url: string }[] | undefined {
  const dNum = key.replace(/\D/g, "");
  const cover = (swipeCover ? imageUrls[`d${dNum}_carousel_cover`] : undefined) ?? imageUrls[`d${dNum}_4x5`];
  const p1 = imageUrls[`d${dNum}_carousel_p1`];
  const p2 = imageUrls[`d${dNum}_carousel_p2`];
  const p3 = imageUrls[`d${dNum}_carousel_p3`];
  const cta = imageUrls[`d${dNum}_carousel_cta`];
  if (!cover || !p1 || !p2 || !p3 || !cta) return undefined;
  const resolve = (spec: ImageMap[string]) => resolveSocialImageUrl(spec, () => {});
  const slides = [
    { label: "1/5 · Capa", url: resolve(cover) },
    { label: "2/5", url: resolve(p1) },
    { label: "3/5", url: resolve(p2) },
    { label: "4/5", url: resolve(p3) },
    { label: "5/5 · CTA", url: resolve(cta) },
  ];
  return slides.every((s) => s.url) ? slides : undefined;
}

/** #1800: quantos posts esperam uma imagem (d1/d2/d3 + post_pixel que reusa d1, #1690). */
export function expectedImageCount(platforms: Platform[]): number {
  // O preview agrupa por destaque: cada imagem aparece 1× por GRUPO, não por
  // post. Contar por post (comportamento anterior) inflava o esperado — com
  // texto único + curto, o mesmo destaque contava 2×, e o guard `--require-images`
  // acusava imagem faltando num preview completo.
  const keys = new Set<string>();
  for (const p of platforms) {
    for (const post of p.posts) {
      if (/\d/.test(post.destaque) || isPostPixel(post.destaque)) {
        keys.add(post.destaque.toLowerCase().replace(/\s+/g, ""));
      }
    }
  }
  return keys.size;
}

/** #1800: conta `<img` no HTML renderizado (validação pós-render). */
export function countImgTags(html: string): number {
  return (html.match(/<img\b/g) ?? []).length;
}

/**
 * Canais de destino de cada seção do `03-social.md`. O preview existe pra o
 * editor conferir o que vai pra onde — sem isso, "# Social" e "# Curto" não
 * dizem nada sobre destino, e a mesma imagem se repetia em cada seção.
 *
 * #4091: os rótulos vêm de `KNOWN_SOCIAL_CHANNELS` (social-cta-lines.ts) —
 * fonte única de verdade compartilhada com o mecanismo de CTA de publish, em
 * vez de string literal duplicada aqui. Seção não reconhecida (nem
 * "social"/"curto", nem nome de canal legado) **lança** — canal novo (ex:
 * Bluesky) que apareça num `03-social.md` sem entry correspondente falha alto
 * em vez de cair num fallback silencioso que escondia o problema do editor.
 */
export function channelsForSection(sectionName: string): string {
  return formatChannelLabels(channelKeysForSection(sectionName));
}

/** Chaves de canal (`linkedin`, `facebook`, ...) cobertas por uma seção `# …`
 * do `03-social.md`. Mesma regra de `channelsForSection` (que só formata). */
export function channelKeysForSection(sectionName: string): readonly string[] {
  const n = sectionName.toLowerCase();
  if (n.includes("curto")) return CURTO_CHANNELS;
  if (n.includes("social")) return TEXTO_UNICO_CHANNELS;
  // Formato legado (pré-#3991): uma seção por rede.
  const legacy = KNOWN_SOCIAL_CHANNELS.find((k) => n.includes(k.channel));
  if (legacy) return [legacy.channel];
  throw new Error(
    `[channelsForSection] seção social não reconhecida: "${sectionName}". ` +
      `Canais conhecidos: ${KNOWN_SOCIAL_CHANNELS.map((k) => k.channel).join(", ")}. ` +
      `Se for um canal novo, adicione uma entry em KNOWN_SOCIAL_CHANNELS (scripts/lib/social-cta-lines.ts).`,
  );
}

export interface GroupedBlock {
  channels: string;
  post: Post;
  /** #10451: o que cada canal do bloco acrescenta no publish (CTA, linha de
   *  engajamento), fora do `03-social.md`. Só canais com alguma linha. */
  publishAdditions?: PublishAddition[];
  /** #11800: linhas por canal sob o rótulo (horário efetivo, imagem que a
   *  rede leva). Só o preview da Retrospectiva preenche. */
  details?: string[];
}

export interface PublishAddition {
  /** Rótulo do canal ("📷 Instagram"). */
  channel: string;
  lines: string[];
}

/** #11724: o permalink da edição ainda não existe no gate 4 (Stage 5 o resolve). */
export const PREVIEW_EDITION_URL_PLACEHOLDER = "{edition_url}";

/** #11750: o que o preview precisa saber do publish sem fazer rede. */
export interface PreviewPublishOptions {
  /**
   * O token que vai comentar no Instagram tem `instagram_manage_comments`?
   * Lido de `_internal/instagram-comment-scope.json`
   * (`readInstagramCommentScopeGranted`). Omitido/`false` = linha da bio no
   * 4º post, o mesmo fallback fail-closed do `publish-instagram.ts`.
   */
  instagramCommentScope?: boolean;
  /** #16644: formato de D1..D{n} no teste de formatos (`previewInstagramFormats`). Omitido = sem rótulo. */
  instagramFormats?: readonly PreviewFormat[];
}

/**
 * #10451: canais que recebem `injectChannelLine` no publish, por seção:
 * `# Social` (texto único) → LinkedIn/Facebook/Instagram; `# Facebook` legado
 * (pré-#3991) → Facebook (`publish-facebook.ts` injeta qualquer que seja a
 * seção); `# Instagram` legado e `# Curto` (X/Threads) → nenhum.
 */
function injectedChannelsForSection(sectionName: string): readonly SocialChannel[] {
  if (/social/i.test(sectionName)) return TEXTO_UNICO_CHANNELS;
  if (sectionName.trim().toLowerCase() === "facebook") return ["facebook"];
  return [];
}

/**
 * #10451: linhas que o publish acrescenta, por canal, a um post. Fonte:
 * `channelPublishLines`, a mesma do `injectChannelLine` dos publicadores. Só
 * d1/d2/d3 e o 4º post (`um`) — são os únicos que passam por
 * `injectChannelLine`.
 */
export function publishAdditionsFor(
  sectionName: string,
  destaqueKey: string,
  /** Subconjunto dos canais da seção (o `## um` pode virar 2 blocos, #10087). */
  channelKeys: readonly string[] = channelKeysForSection(sectionName),
  opts: PreviewPublishOptions = {},
): PublishAddition[] {
  const isUseMelhor = destaqueKey === USE_MELHOR_POST_ID;
  if (!isUseMelhor && !/^d\d+$/.test(destaqueKey)) return [];
  const injected = injectedChannelsForSection(sectionName);
  const out: PublishAddition[] = [];
  for (const key of channelKeys) {
    const channel = injected.find((c) => c === key);
    if (!channel) continue;
    // #11724: no 4º post o publish aponta o permalink da edição (resolvido só no
    // Stage 5, `05-edition-url.txt`) — o preview mostra o placeholder no lugar.
    // #11750: no Instagram o publish só aponta o comentário quando o token que
    // comenta tem o escopo; sem prova disso, a linha da bio (igual ao publish).
    const withEditionUrl = isUseMelhor && (channel !== "instagram" || opts.instagramCommentScope === true);
    const lines = channelPublishLines(channel, {
      useMelhor: isUseMelhor,
      ...(withEditionUrl && { editionUrl: PREVIEW_EDITION_URL_PLACEHOLDER }),
    });
    if (lines.length) out.push({ channel: formatChannelLabels([key]), lines });
  }
  return out;
}

/** #10451: título que o publish põe na 1ª linha da legenda do `## um`
 *  (`prependUseMelhorCaptionTitle`, #10201) — só nos canais do texto único
 *  (LinkedIn/Facebook/Instagram); X/Threads não levam título. A checagem de
 *  "já abre com o título" roda sobre o texto SEM markdown, como no publish
 *  (lá `toSocialPostText` vem antes do prepend); o `main` devolvido mantém o
 *  markdown, que `cardBoldSpans` ainda lê. */
function withUseMelhorCaptionTitle(sectionName: string, main: string, title: string | undefined): string {
  if (!/social/i.test(sectionName)) return main;
  const plain = toSocialPostText(main);
  const prepended = prependUseMelhorCaptionTitle(plain, title);
  if (prepended === plain) return main;
  const titleLine = prepended.slice(0, prepended.indexOf("\n\n"));
  return `${titleLine}\n\n${main.replace(/^\s+/, "")}`;
}

/** #9999: canais do texto único, onde o publish separa os itens do `## um`
 * por linha em branco (`finalizeUseMelhorTextChannelPostText`). Instagram
 * entrou no #11499 (antes publicava os itens em pares). */
const USE_MELHOR_TEXT_CHANNELS: ReadonlySet<string> = new Set(["linkedin", "facebook", "instagram"]);

/**
 * #10087: blocos do 4º post (`## um`) com o texto que CADA canal publica —
 * LinkedIn/Facebook/Instagram via `finalizeUseMelhorTextChannelPostText`
 * (itens separados por linha em branco, #9999; Instagram desde o #11499), o
 * `# Curto` via `finalizeUseMelhorPostText`. Os dois resolvem `{quebra}` e aplicam a UTM do
 * 4º post. Antes o preview mostrava o `## um` cru, num bloco único pros 3
 * canais, e o editor via os itens colados que nunca saem assim no
 * LinkedIn/Facebook. Quando os textos finais dos dois grupos coincidem (lista
 * sem itens a separar), fica um bloco só com o rótulo da seção inteira.
 */
export function useMelhorBlocksForSection(
  sectionName: string,
  post: Post,
  /** #10451: título da 1ª linha da legenda (`plan.captionTitle`); omitido = sem título. */
  captionTitle?: string,
  opts: PreviewPublishOptions = {}, // #11750
): GroupedBlock[] {
  const keys = channelKeysForSection(sectionName);
  const textKeys = keys.filter((k) => USE_MELHOR_TEXT_CHANNELS.has(k));
  const otherKeys = keys.filter((k) => !USE_MELHOR_TEXT_CHANNELS.has(k));
  const textMain = withUseMelhorCaptionTitle(sectionName, finalizeUseMelhorTextChannelPostText(post.main), captionTitle);
  const otherMain = withUseMelhorCaptionTitle(sectionName, finalizeUseMelhorPostText(post.main), captionTitle);
  const block = (blockKeys: readonly string[], main: string): GroupedBlock => {
    // O publish aplica a UTM do 4º post DEPOIS de injetar a linha do canal —
    // o link do CTA do Facebook sai com `utm_content` do USE MELHOR.
    const publishAdditions = publishAdditionsFor(sectionName, USE_MELHOR_POST_ID, blockKeys, opts).map((a) => ({
      ...a,
      lines: a.lines.map(applyUseMelhorUtmToText),
    }));
    return {
      channels: formatChannelLabels(blockKeys),
      post: { ...post, main },
      ...(publishAdditions.length && { publishAdditions }),
    };
  };
  if (textKeys.length === 0 || otherKeys.length === 0 || textMain === otherMain) {
    return [block(keys, textKeys.length > 0 ? textMain : otherMain)];
  }
  return [block(textKeys, textMain), block(otherKeys, otherMain)];
}

export interface DestaqueGroup {
  key: string;
  label: string;
  imageUrl: string;
  /** #6005 Parte B / #6064: os 5 slides do carrossel diário do Instagram
   * (capa + 3 parágrafos + CTA), quando os 4 slides sem foto existem no
   * `06-public-images.json` (tudo-ou-nada, mesma regra de
   * `resolveCarouselImageUrls`) — só destaques numerados (d1/d2/d3) têm
   * carrossel, nunca É IA?/post_pixel. */
  carouselImages?: { label: string; url: string }[];
  blocks: GroupedBlock[];
  /** #10451: negrito dos cards fixado ANTES de o override de teste mexer nos
   *  blocos — os cards leem o `03-social.md`, nunca a legenda de teste. */
  cardBold?: string[];
  /** #12094: texto dos cards do carrossel (`## d{N}-cards`), separado da
   *  legenda. Ausente em edição anterior ao #12094 (os cards usam a legenda). */
  cardsPost?: Post;
  /** #16644: formato do dia no Instagram (teste de formatos, #16273). */
  instagramFormat?: PreviewFormat;
}

/** #12094: `d1-cards` → `d1`; `null` para qualquer outra chave. */
export function cardsKeyDestaque(key: string): string | null {
  const m = key.match(/^(d\d+)-cards$/);
  return m ? m[1] : null;
}

/**
 * Reagrupa os posts POR DESTAQUE (não por seção): cada imagem aparece 1×, com
 * todos os textos que a acompanham logo abaixo, cada um rotulado com as redes
 * de destino. Ordem: destaques numerados, depois post_pixel.
 *
 * #7678: a seção `## eia` (post do "É IA?") não é mais gerada em
 * `03-social.md` pelo `merge-social-md.ts` — e desde #10766 o "É IA?" não
 * sai nas redes por caminho nenhum (só na newsletter). groupByDestaque
 * ignora posts cujo destaque seja "eia" (não há mais como gerar um grupo
 * dele a partir de `03-social.md`): se um `## eia` sobrar em um
 * `03-social.md` legado (edições antigas, ou reestrutura manual), o bloco
 * simplesmente não vira grupo — não quebra o preview, e o lint de
 * `## dN`/`## post_pixel` continua sem ver o `## eia` no caminho.
 */
export function groupByDestaque(
  platforms: Platform[],
  imageUrls: ImageMap,
  postPixelImageNum = "1",
  /** #10451: título da 1ª linha da legenda do `## um` (`plan.captionTitle`). */
  useMelhorCaptionTitle?: string,
  opts: PreviewPublishOptions = {}, // #11750
): DestaqueGroup[] {
  const groups = new Map<string, DestaqueGroup>();
  for (const platform of platforms) {
    const channels = channelsForSection(platform.name);
    for (let post of platform.posts) {
      let key = post.destaque.toLowerCase().replace(/\s+/g, "");
      // #7678: "eia" não é mais um destaque gerado em 03-social.md.
      if (key === "eia") continue;
      // #12094: `## d{N}-cards` é o texto dos cards do carrossel, não um post —
      // entra no grupo do próprio destaque, mostrado à parte da legenda.
      const cardsOf = cardsKeyDestaque(key);
      if (cardsOf) {
        key = cardsOf;
        post = { ...post, destaque: cardsOf.toUpperCase() };
      }
      if (!groups.has(key)) {
        const isUseMelhor = key === USE_MELHOR_POST_ID; // #9568
        const label = isPostPixel(post.destaque)
          ? `POST PESSOAL — vjpixel (imagem do D${postPixelImageNum})`
          : isUseMelhor
            ? "4º POST — USE MELHOR"
            : post.destaque;
        const isNumberedDestaque = /^d\d+$/.test(key);
        groups.set(key, {
          key,
          label,
          imageUrl: getImageUrl(post.destaque, imageUrls, postPixelImageNum),
          carouselImages: isNumberedDestaque
            ? buildCarouselImages(key, imageUrls)
            : isUseMelhor
              ? buildUseMelhorCarouselImages(imageUrls)
              : undefined,
          blocks: [],
          ...(isNumberedDestaque && { instagramFormat: opts.instagramFormats?.[Number(key.slice(1)) - 1] }),
        });
      }
      if (cardsOf) {
        groups.get(key)!.cardsPost = post;
        continue;
      }
      if (key === USE_MELHOR_POST_ID) {
        groups.get(key)!.blocks.push(...useMelhorBlocksForSection(platform.name, post, useMelhorCaptionTitle, opts)); // #10087
      } else {
        const publishAdditions = publishAdditionsFor(platform.name, key); // #10451
        groups.get(key)!.blocks.push({ channels, post, ...(publishAdditions.length && { publishAdditions }) });
      }
    }
  }
  const order = (k: string): number => {
    if (/^d\d+$/.test(k)) return Number(k.slice(1));
    if (k === USE_MELHOR_POST_ID) return 50; // #9568: 4º post depois dos destaques
    return 99; // post_pixel por último
  };
  return [...groups.values()].sort((a, b) => order(a.key) - order(b.key));
}

function renderGroupedBlock(block: GroupedBlock, color: string): string {
  // #10441 (revisa #6871): o preview mostra o texto EXATAMENTE como sai
  // publicado — sem negrito. O `**` existe só pros cards do carrossel (#6086
  // item c), que desde o #12094 leem `## dN-cards` (fallback `## dN` em edição
  // sem a seção, `extractCarouselCardsBlock`); um `**` que sobre na legenda
  // `## dN` sai limpo aqui; nenhuma plataforma renderiza negrito no texto do
  // post, e o <strong> que o #6871 punha aqui fazia o editor achar que o post
  // ia ao ar em negrito (pedido do editor no gate 4 da 261019). Mesmo ponto
  // único dos publicadores: `toSocialPostText` (`lib/social-post-text.ts`).
  // O negrito dos cards aparece à parte, na galeria do carrossel ou na linha
  // "Negrito nos cards" (`renderCardBoldNote`).
  const postText = toSocialPostText(block.post.main);
  const mainParas = postText
    .split(/\n\n+/)
    .filter(Boolean)
    .map(p =>
      `<p>${escHtml(p)
        .replace(/\n/g, "<br>")
        .replace(/\{edition_url\}/g, "<em>[link da edição]</em>")}</p>`,
    )
    .join("\n");
  const hashtags = block.post.hashtags
    ? `<div class="hashtags">${escHtml(block.post.hashtags).replace(/#(\w+)/g, `<span style="color:${color}">#$1</span>`)}</div>`
    : "";
  const chars = postText.replace(/\s+/g, " ").trim().length;
  return `
      <div class="channel-block">
        <div class="channel-label">${escHtml(block.channels)} <span class="char-count">${chars} chars</span></div>
        ${block.details?.length ? `<div class="channel-details">${block.details.map((d) => `<div>${escHtml(d)}</div>`).join("")}</div>` : ""}
        <div class="post-body">
          ${mainParas}
          ${hashtags}
        </div>
        ${renderPublishAdditions(block.publishAdditions, postText, block.post.hashtags)}
      </div>`;
}

/** Limite da legenda do Instagram — `truncateCaption` (`publish-instagram.ts`) corta acima disto. */
const INSTAGRAM_CAPTION_MAX = 2200;

/** #10451: o que o publish acrescenta por canal, à parte do texto editável —
 *  no post publicado essas linhas entram entre o corpo e as hashtags. Cada
 *  canal mostra o total de caracteres do post final (corpo + acréscimos +
 *  hashtags); no Instagram, acima de 2200 o publish corta o corpo. */
function renderPublishAdditions(additions: PublishAddition[] | undefined, postText: string, hashtags: string): string {
  if (!additions?.length) return "";
  return `<div class="publish-additions">
          <div class="publish-additions-title">Acrescentado na publicação, entre o texto e as hashtags (não vem do 03-social.md):</div>
          ${additions
            .map((a) => {
              const total = [postText, ...a.lines, hashtags].filter(Boolean).join("\n\n").length;
              const cut = /instagram/i.test(a.channel) && total > INSTAGRAM_CAPTION_MAX;
              const count = `<span class="publish-addition-total${cut ? " over" : ""}">${total} chars no total${
                cut ? ` — acima de ${INSTAGRAM_CAPTION_MAX}, o publish corta o texto` : ""
              }</span>`;
              return `<div class="publish-addition"><span class="publish-addition-channel">${escHtml(a.channel)}</span> ${a.lines
                .map((l) => `<span class="publish-addition-line">${escHtml(l)}</span>`)
                .join(" ")} ${count}</div>`;
            })
            .join("\n          ")}
        </div>`;
}

/** #6005 Parte B / #6064: galeria de rolagem horizontal com os 5 slides do
 * carrossel diário do Instagram, ocupando o MESMO espaço que a imagem única
 * ocuparia (feedback do editor, 260824 — a tira de miniaturas ficava pequena
 * demais pra conferir o texto rasterizado). O slide 1 é a MESMA capa
 * (`d{N}_4x5`) publicada sozinha nos canais sem carrossel (LinkedIn/Facebook)
 * — não é um asset duplicado, é o mesmo arquivo reaproveitado, então mostrar
 * os 5 juntos aqui não introduz inconsistência com o que sai nos outros
 * canais. Rolagem com scroll-snap (1 slide quase cheio por vez, como o feed
 * nativo do Instagram) substitui o slot de imagem única — não some do post,
 * só troca de forma quando o carrossel existe. */
function renderCarouselGallery(group: DestaqueGroup): string {
  if (!group.carouselImages?.length) return "";
  return `
    <div class="post-image carousel-gallery">
      <div class="carousel-gallery-scroll">${group.carouselImages
        .map(img => `<figure class="carousel-slide"><img src="${escHtml(img.url)}" alt="${escHtml(`${group.label} — slide ${img.label}`)}" /><figcaption>${escHtml(img.label)}</figcaption></figure>`)
        .join("")}</div>
    </div>`;
}

/** #10441: trechos marcados com `**...**` no texto-fonte dos cards — o bloco
 *  que vai pro Instagram (`# Social`, ou `# Instagram` legado), que é de onde
 *  o carrossel lê. O `# Curto` (X/Threads) não tem card. É o que sai em
 *  negrito nos cards (e só neles). Únicos, na ordem. */
export function cardBoldSpans(group: DestaqueGroup): string[] {
  const spans: string[] = [];
  // #12094: com `## d{N}-cards`, o negrito que vai aos cards é o dessa seção.
  const sources = group.cardsPost
    ? [group.cardsPost.main]
    : group.blocks.filter((b) => /instagram/i.test(b.channels)).map((b) => b.post.main);
  for (const main of sources) {
    for (const m of main.matchAll(/\*\*(\S(?:[\s\S]*?\S)??)\*\*/g)) {
      const t = m[1].replace(/\s+/g, " ").trim();
      if (t && !spans.includes(t)) spans.push(t);
    }
  }
  return spans;
}

/** #10441: o negrito dos cards, SEPARADO do texto do post. Com a galeria do
 *  carrossel, os próprios cards mostram o negrito — só uma legenda avisa que o
 *  texto do post sai sem ele. Sem galeria (cards ainda não gerados), lista os
 *  trechos que vão em negrito nos cards. */
function renderCardBoldNote(group: DestaqueGroup): string {
  const spans = group.cardBold ?? cardBoldSpans(group);
  if (!spans.length) return "";
  if (group.carouselImages?.length) {
    return `<div class="card-bold-note">Negrito só nos cards acima — o texto do post sai sem negrito.</div>`;
  }
  return `<div class="card-bold-note">Negrito nos cards do carrossel (o texto do post sai sem negrito): ${spans
    .map(t => `<strong>${escHtml(t)}</strong>`)
    .join(" · ")}</div>`;
}

/* #13422: o bloco "Texto dos cards do carrossel" (#12094, `renderCardsText`)
 * saiu do preview a pedido do editor: repetia em texto o que os slides do
 * carrossel já mostram. `## d{N}-cards` segue em 03-social.md (fonte dos
 * slides e dos invariantes `carousel-text-overflow`/`carousel-cards-stale`)
 * e ainda alimenta o negrito de `renderCardBoldNote` via `cardsPost`. */

export function renderDestaqueGroup(group: DestaqueGroup, color: string): string {
  // #7678: o ramo `extraImages` (par A/B do "É IA?") saiu junto com a seção
  // `## eia` — nada mais popula esse campo a partir de 03-social.md, então
  // era uma condição que nunca podia ser verdadeira. O par A/B continua
  // existindo só na newsletter — o "É IA?" não sai nas redes (#10766).
  const imgHtml = group.carouselImages?.length
    ? renderCarouselGallery(group)
    : group.imageUrl
      ? `<div class="post-image"><img src="${escHtml(group.imageUrl)}" alt="${escHtml(group.label)}" /></div>`
      : "";
  return `
  <div class="post">
    <div class="post-header" style="border-left: 3px solid ${color}">${escHtml(group.label)}</div>
    ${group.instagramFormat ? `<div class="instagram-format">${escHtml(previewFormatNote(group.instagramFormat))}</div>` : ""}
    ${imgHtml}
    ${renderCardBoldNote(group)}
    ${group.blocks.map(b => renderGroupedBlock(b, color)).join("\n")}
  </div>`;
}

/** CSS do preview — compartilhado pelo preview da diária e o da Retrospectiva (#11800). */
const SOCIAL_PREVIEW_CSS = `  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: #f0f2f5;
    color: #1a1a1a;
    padding: 12px;
    line-height: 1.6;
    font-size: 16px;
  }
  /* #3371: sem isso o card estica full-bleed na tela — limita à largura
     aproximada de um card de feed (LinkedIn/Facebook), pra revisar o post
     perto de como ele aparece de verdade. */
  .container {
    max-width: 560px;
    margin: 0 auto;
  }
  h1 {
    text-align: center;
    font-size: 18px;
    color: #666;
    margin-bottom: 16px;
    font-weight: 500;
  }
  .platform {
    margin-bottom: 24px;
  }
  .platform-header {
    font-size: 15px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 1px;
    padding: 10px 16px;
    border-radius: 10px 10px 0 0;
    color: #fff;
  }
  .platform-header.linkedin { background: #0a66c2; }
  .platform-header.facebook { background: #1877f2; }
  .platform-note {
    font-size: 12px;
    color: #888;
    padding: 8px 16px;
    background: #fff;
    border-bottom: 1px solid #e5e5e5;
    font-style: italic;
  }
  .post {
    background: #fff;
    padding: 0;
    margin-bottom: 2px;
  }
  .post:last-child {
    border-radius: 0 0 10px 10px;
    margin-bottom: 0;
  }
  .post-image { padding: 0; }
  .post-image img { width: 100%; height: auto; display: block; }
  .post-header {
    font-size: 16px;
    font-weight: 700;
    color: #666;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    padding: 14px 16px 0 16px;
    margin-left: 0;
    padding-left: 13px;
  }
  .post-body {
    padding: 8px 16px 14px;
  }
  .post-body p {
    margin-bottom: 12px;
    font-size: 15px;
    line-height: 1.55;
  }
  .post-body p:last-child { margin-bottom: 0; }
  .hashtags {
    font-size: 14px;
    margin-top: 10px;
    word-spacing: 4px;
  }
  .carousel-gallery-scroll {
    display: flex;
    gap: 10px;
    overflow-x: auto;
    scroll-snap-type: x mandatory;
    -webkit-overflow-scrolling: touch;
    padding: 10px;
  }
  .carousel-slide { flex: 0 0 82%; scroll-snap-align: center; margin: 0; }
  .carousel-slide img { width: 100%; height: auto; display: block; border-radius: 10px; }
  .instagram-format { font-size: 13px; font-weight: 600; color: #555; padding: 8px 16px; background: #fff4d6; }
  .card-bold-note { font-size: 13px; color: #555; padding: 8px 16px; background: #f6f6f6; }
  .carousel-slide figcaption { font-size: 12px; color: #666; text-align: center; padding-top: 6px; }
  .channel-block {
    border-top: 1px solid #f0f0f0;
  }
  .publish-additions {
    margin: 0 16px 14px;
    padding: 8px 10px;
    background: #f6f6f6;
    border-left: 3px solid #ccc;
    font-size: 13px;
    color: #555;
  }
  .publish-additions-title { font-size: 12px; color: #888; margin-bottom: 4px; }
  .publish-addition { margin-top: 4px; }
  .publish-addition-channel { font-weight: 600; margin-right: 4px; }
  .publish-addition-total { color: #999; margin-left: 4px; }
  .publish-addition-total.over { color: #b00020; font-weight: 600; }
  .channel-label {
    padding: 10px 16px 0;
    font-size: 16px;
    font-weight: 600;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: #0a66c2;
  }
  .channel-details { padding: 4px 16px 0; font-size: 13px; color: #555; }
  .char-count {
    float: right;
    font-weight: 400;
    letter-spacing: 0;
    text-transform: none;
    color: #999;
  }
  .comment {
    border-top: 1px solid #f0f0f0;
    padding: 0;
  }
  .comment summary {
    padding: 10px 16px;
    font-size: 13px;
    color: #666;
    cursor: pointer;
    user-select: none;
  }
  .comment summary:hover { background: #fafafa; }
  .comment p {
    padding: 0 16px 14px;
    font-size: 14px;
    color: #555;
    line-height: 1.5;
  }
`;

export function buildSocialHtml(
  platforms: Platform[],
  imageUrls: ImageMap,
  postPixelImageNum = "1",
  editionDir?: string,
  /** #9568: linha(s) de status do 4º post (USE MELHOR) — aviso no topo do preview. Omitido = nada. */
  useMelhorNotice?: string[],
  /** #10451: título da 1ª linha da legenda do `## um` — `resolveUseMelhorCaptionTitle`. Omitido = sem título. */
  useMelhorCaptionTitle?: string,
  opts: PreviewPublishOptions = {}, // #11750
): string {
  // #8681/#8809: legenda de TESTE do Instagram (`_internal/instagram-test.json`).
  // Desde #3991 o `03-social.md` real tem uma seção `# Social` ÚNICA
  // compartilhada por LinkedIn/Facebook/Instagram — sobrescrever `post.main`
  // do jeito que o #8774/#8781 faziam (procurando `p.name.includes("instagram")`)
  // nunca casava com `# Social` (fix inerte, #8809) E, se casasse, teria
  // trocado o texto de LinkedIn/Facebook também, já que os 3 canais
  // compartilham o MESMO Post object dentro do grupo `# Social`.
  //
  // Duas seções possíveis, dois comportamentos:
  //   - `# Instagram` própria (legado pré-#3991, exclusiva do canal): seguro
  //     mutar `post.main` direto — não há LinkedIn/Facebook nesse bloco pra
  //     colidir.
  //   - `# Social` (formato atual, texto único): a legenda de override vira
  //     um BLOCO SEPARADO ("Instagram (override de teste)") dentro do grupo
  //     do destaque, injetado logo abaixo, depois de `groupByDestaque` — o
  //     bloco original de `# Social` continua intacto pra LinkedIn/Facebook.
  let instagramOverrideCaption: string | null = null;
  let hasDedicatedInstagramSection = false;
  if (editionDir) {
    try {
      const override = readInstagramTestOverride(editionDir);
      if (override?.caption) {
        instagramOverrideCaption = override.caption;
        for (const p of platforms) {
          if (p.name.trim().toLowerCase() === "instagram") {
            hasDedicatedInstagramSection = true;
            for (const post of p.posts) post.main = instagramOverrideCaption;
          }
        }
      }
    } catch (e) {
      // #8809: catch vazio engolia override malformado em silêncio — logar
      // (fail-soft continua: preview sem override é aceitável, mas o editor
      // vê o motivo no terminal/log do Studio em vez de um mistério).
      console.error(
        `[render-social-html] #8809: _internal/instagram-test.json inválido — ignorando override no preview: ${(e as Error).message}`,
      );
    }
  }
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Social Preview</title>
<style>
${SOCIAL_PREVIEW_CSS}</style>
</head>
<body>
<div class="container">
<h1>Social Preview</h1>
${useMelhorNotice?.length ? `<div class="platform-note use-melhor-notice">${useMelhorNotice.map((l) => escHtml(l)).join("<br>")}</div>` : ""}
${(() => {
  const groups = groupByDestaque(platforms, imageUrls, postPixelImageNum, useMelhorCaptionTitle, opts);
  // #8681/#8809: injeta a legenda de override como bloco SEPARADO em todo
  // destaque numerado (d1/d2/d3) — mesma semântica de `publish-instagram.ts`
  // (`testOverride?.caption` aplicado a "todos os destaques"). Só quando NÃO
  // há seção `# Instagram` dedicada (formato atual, `# Social`) — o caso
  // dedicado já foi resolvido por mutação direta acima, sem colisão com
  // LinkedIn/Facebook.
  if (instagramOverrideCaption && !hasDedicatedInstagramSection) {
    // #10451: com override, o publish usa o caption de teste em TODO id,
    // inclusive o `um` — sem CTA, engajamento nem título. Tira os acréscimos
    // do Instagram dos blocos e o bloco só-Instagram do `um` (que mostraria
    // título + texto que não vão ao ar).
    // O rótulo dos blocos combinados também perde o Instagram ("LinkedIn ·
    // Facebook"), e o negrito dos cards é fixado antes (`cardBold`).
    const igLabel = formatChannelLabels(["instagram"]);
    const withoutIg = (label: string): string => label.split(" · ").filter((c) => c !== igLabel).join(" · ");
    for (const g of groups) {
      if (!/^d\d+$/.test(g.key) && g.key !== USE_MELHOR_POST_ID) continue;
      g.cardBold = cardBoldSpans(g);
      g.blocks = g.blocks
        .filter((b) => b.channels !== igLabel)
        .map((b) => {
          const rest = b.publishAdditions?.filter((a) => a.channel !== igLabel);
          return { ...b, channels: withoutIg(b.channels), publishAdditions: rest?.length ? rest : undefined };
        });
    }
    for (const g of groups) {
      // `um` só quando o 4º post sai no Instagram: sem título resolvido o plano
      // não está pronto e o publish nem despacha o `um`.
      if (/^d\d+$/.test(g.key) || (g.key === USE_MELHOR_POST_ID && useMelhorCaptionTitle)) {
        g.blocks.push({
          channels: "Instagram (override de teste)",
          post: { destaque: g.key, main: instagramOverrideCaption, hashtags: "" },
        });
      }
    }
  }
  const note = platforms.find(p => p.note)?.note ?? "";
  return `
  <div class="platform">
    ${note ? `<div class="platform-note">${escHtml(note)}</div>` : ""}
    ${groups.map(g => renderDestaqueGroup(g, "#0a66c2")).join("\n")}
  </div>`;
})()}
</div>
</body>
</html>`;
}

// ── Modo Retrospectiva (#11800) ─────────────────────────────────────────
//
// O gate do `/diaria-mensal-apoiadores` (Passo 2) mostra os posts públicos no
// MESMO artefato das edições diárias. A entrada não é um `03-social.md`: é o
// resultado do `publish-retrospectiva-social.ts --dry-run` (texto final, horário
// do planner e imagens de cada rede). Por isso o modo não mostra o aviso do 4º
// post (USE MELHOR) nem as linhas de `publishAdditionsFor` — o
// `publish-retrospectiva-social.ts` não chama `injectChannelLine`, o texto que
// ele devolve já é o publicado.

/** Um post de uma rede, como o dry-run o despacharia. */
export interface RetrospectivaPreviewChannelPost {
  /** Rótulo da rede ("💼 LinkedIn página", "📘 Facebook (diaria)"). */
  channel: string;
  /** Horário efetivo (ISO) vindo do planner; `null` = não resolvido. */
  scheduledAt: string | null;
  /** Que imagem a rede leva ("capa 4:5", "carrossel de 5 ..."). */
  image: string;
  text: string;
}

export interface RetrospectivaPreviewHistoria {
  /** "d1" | "d2" | "d3". */
  key: string;
  title: string;
  /** Capa + slides (data URI ou URL); vazio = sem galeria. */
  slides: { label: string; url: string }[];
  posts: RetrospectivaPreviewChannelPost[];
}

export interface RetrospectivaPreviewInput {
  /** Título da página (ex.: "Retrospectiva de Outubro — posts públicos"). */
  heading: string;
  /** Avisos no topo (posts pulados/falhos, warnings do pré-voo). */
  notices: string[];
  historias: RetrospectivaPreviewHistoria[];
  /** Post MANUAL do perfil LinkedIn (`divulgacao/linkedin-perfil.md`). */
  linkedinPerfil?: { text: string; scheduledAt: string | null } | null;
}

/** Horário em BRT legível no gate ("sáb 08/11 09:45 BRT"); ISO inválido volta cru. */
export function formatPreviewScheduledAt(iso: string | null): string {
  if (!iso) return "horário não resolvido";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: "America/Sao_Paulo",
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const weekday = String(parts.weekday ?? "").replace(/\.$/, "");
  return `${weekday} ${parts.day}/${parts.month} ${parts.hour}:${parts.minute} BRT`;
}

/**
 * Pura: grupos do preview da Retrospectiva — um por história (galeria do
 * carrossel + um bloco por TEXTO distinto, com as redes que o publicam e,
 * por rede, horário e imagem) e, por último, o post manual do perfil.
 */
export function groupRetrospectivaPreview(input: RetrospectivaPreviewInput): DestaqueGroup[] {
  const groups: DestaqueGroup[] = [];
  for (const h of input.historias) {
    const byText = new Map<string, RetrospectivaPreviewChannelPost[]>();
    for (const p of h.posts) {
      const list = byText.get(p.text) ?? [];
      list.push(p);
      byText.set(p.text, list);
    }
    const blocks: GroupedBlock[] = [...byText.entries()].map(([text, posts]) => ({
      channels: posts.map((p) => p.channel).join(" · "),
      post: { destaque: h.key, main: text, hashtags: "" },
      details: posts.map((p) => `${p.channel}: ${formatPreviewScheduledAt(p.scheduledAt)} · imagem: ${p.image}`),
    }));
    groups.push({
      key: h.key,
      label: `História ${h.key.replace(/\D/g, "")} — ${h.title}`,
      imageUrl: "",
      ...(h.slides.length && { carouselImages: h.slides }),
      blocks,
    });
  }
  if (input.linkedinPerfil) {
    const label = formatChannelLabels(["linkedin"]) + " perfil (MANUAL, colar à mão)";
    groups.push({
      key: "linkedin-perfil",
      label: "Post manual — perfil LinkedIn (vjpixel)",
      imageUrl: "",
      blocks: [
        {
          channels: label,
          post: { destaque: "linkedin-perfil", main: input.linkedinPerfil.text, hashtags: "" },
          details: [`${label}: ${formatPreviewScheduledAt(input.linkedinPerfil.scheduledAt)} · imagem: nenhuma (só texto)`],
        },
      ],
    });
  }
  return groups;
}

/** #11800: HTML standalone do preview da Retrospectiva, mesmo visual do Social Preview da diária. */
export function buildRetrospectivaSocialHtml(input: RetrospectivaPreviewInput): string {
  const groups = groupRetrospectivaPreview(input);
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Social Preview</title>
<style>
${SOCIAL_PREVIEW_CSS}</style>
</head>
<body>
<div class="container">
<h1>${escHtml(input.heading)}</h1>
${input.notices.length ? `<div class="platform-note retrospectiva-notice">${input.notices.map((l) => escHtml(l)).join("<br>")}</div>` : ""}
  <div class="platform">
    ${groups.map((g) => renderDestaqueGroup(g, "#0a66c2")).join("\n")}
  </div>
</div>
</body>
</html>`;
}

/**
 * #10451: título que os publicadores põem na 1ª linha da legenda do `## um`
 * (`plan.captionTitle`, #10201/#10276) — o MESMO plano do Stage 5
 * (`planUseMelhorDispatch`). Fail-soft: plano não-pronto, config ilegível ou
 * erro → `undefined` (preview sem título, motivo no stderr quando é erro).
 */
export function resolveUseMelhorCaptionTitle(editionDir: string, rootDir: string): string | undefined {
  try {
    const config = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8"));
    const plan = planUseMelhorDispatch(editionDir, config);
    if (plan.status === "ready") return plan.captionTitle;
    // `planUseMelhorDispatch` já captura o próprio erro e devolve `skip` —
    // esse caso precisa sair no stderr (os demais skips são estado normal,
    // já explicados no aviso do 4º post no topo do preview).
    if (plan.status === "skip" && plan.reason.startsWith("erro")) {
      console.error(`[render-social-html] #10451: título do 4º post indisponível: ${plan.reason}`);
    }
    return undefined;
  } catch (e) {
    console.error(`[render-social-html] #10451: título do 4º post indisponível: ${(e as Error).message}`);
    return undefined;
  }
}

function main(): void {
  const args = process.argv.slice(2);
  const mdIdx = args.indexOf("--md");
  const outIdx = args.indexOf("--out");
  const imagesIdx = args.indexOf("--images");
  const requireImages = args.includes("--require-images");
  if (mdIdx < 0 || outIdx < 0) {
    console.error("Usage: --md <path> --out <path> [--images <06-public-images.json>] [--require-images]");
    process.exit(2);
  }
  const mdPath = args[mdIdx + 1];
  const outPath = args[outIdx + 1];
  const imagesPath = imagesIdx >= 0 ? args[imagesIdx + 1] : null;

  const md = readFileSync(mdPath, "utf8");
  const { map: imageUrls, warnings } = loadImageMap(imagesPath);

  // #2549: override per-edição da imagem/label do post_pixel (default "1" = D1,
  // #1690). Marker `_internal/post-pixel-image.txt` contém o destaque (ex: "d2")
  // quando o post pessoal cobre outro destaque que não o D1.
  let postPixelImageNum = "1";
  const ppMarker = resolve(dirname(mdPath), "_internal/post-pixel-image.txt");
  if (existsSync(ppMarker)) {
    const v = readFileSync(ppMarker, "utf8").trim().replace(/\D/g, "");
    if (v) postPixelImageNum = v;
  }

  const platforms = parsePlatforms(md);
  // #9568: status do 4º post no topo do preview ("desligado" enquanto
  // use_melhor_time não estiver definido). Fail-soft: erro aqui nunca derruba o render.
  let useMelhorNotice: string[] | undefined;
  try {
    const editionDir = dirname(mdPath);
    useMelhorNotice = describeUseMelhorPostStatus(
      gatherUseMelhorStatusInput(
        editionDir,
        // #10305: com a edição, o horário exibido é o da rotação do dia (o que o Stage 5 agenda).
        loadUseMelhorPostConfigState(resolve(import.meta.dirname, ".."), basename(resolve(editionDir))),
      ),
    ).lines;
  } catch (e) {
    console.error(`[render-social-html] #9568: status do 4º post indisponível: ${(e as Error).message}`);
  }
  const html = buildSocialHtml(
    platforms,
    imageUrls,
    postPixelImageNum,
    dirname(mdPath), // #16670: override `_internal/instagram-test.json`, como no Studio
    useMelhorNotice,
    resolveUseMelhorCaptionTitle(dirname(mdPath), resolve(import.meta.dirname, "..")),
    // #11750: escopo de comentário do Instagram gravado pela sonda (sem rede aqui).
    {
      instagramCommentScope: readInstagramCommentScopeGranted(dirname(mdPath)),
      instagramFormats: previewInstagramFormats(dirname(mdPath), resolve(import.meta.dirname, "..")), // #16644
    },
  );
  writeFileSync(outPath, html);

  // #1800: validação pós-render — preview com menos <img> que posts de destaque
  // significa imagem faltando. Surfaçar loud em vez de enganar o editor no gate.
  const expected = expectedImageCount(platforms);
  const actual = countImgTags(html);
  if (expected > 0 && actual < expected) {
    warnings.push(
      `preview com ${actual}/${expected} imagens de destaque — ${expected - actual} faltando. ` +
        `Confira o --images e os 06-public-images.json (chaves d1/d2/d3).`,
    );
  }

  for (const w of warnings) console.error(`[render-social-html] ⚠️ ${w}`);

  const postCount = platforms.reduce((s, p) => s + p.posts.length, 0);
  console.log(
    JSON.stringify({
      out: outPath,
      platforms: platforms.length,
      posts: postCount,
      images_expected: expected,
      images_rendered: actual,
      warnings,
      bytes: Buffer.byteLength(html),
    }),
  );

  // #1800: com --require-images, qualquer imagem faltando falha o pipeline.
  if (requireImages && warnings.length > 0) {
    console.error("[render-social-html] --require-images: imagens faltando, exit 1.");
    process.exit(1);
  }
}

// CLI guard portável (Windows + Unix) — só roda main() em execução direta.
if (isMainModule(import.meta.url)) {
  main();
}
