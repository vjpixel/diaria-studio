/**
 * scripts/lib/public-images-upload.ts — lógica de `upload-images-public.ts`
 *
 * Movida do CLI `scripts/upload-images-public.ts` em #14001, sem mudança de
 * comportamento: tipos, specs de imagem por modo, cache
 * `06-public-images.json`, chave KV, decisão R2 e a checagem de completude do
 * cache, e a orquestração `uploadPublicImages`. Esta última veio num 2º passo
 * (#14001, resíduo): o default dela regera o carrossel do 4º post por import
 * dinâmico, que antes apontava para `gen-carousel-cards.ts` (CLI de topo) e
 * agora aponta para `lib/use-melhor-carousel-gen.ts`. O CLI ficou só com o
 * `main()` e reexporta este módulo. Sem efeito de topo: o `.env` é carregado
 * pelo CLI (#1157); `uploadPublicImages` lê `process.env` só na chamada.
 *
 * Doc do fluxo completo (destinos, cache, credenciais, R2): cabeçalho de
 * `scripts/upload-images-public.ts`.
 */

import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { uploadImageToWorkerKV } from "./cloudflare-kv-upload.ts"; // #1119
import {
  publicImagesR2InertMessage,
  r2KeyForImageKey,
  readPublicImagesR2Settings,
  resolveR2ImageUploader,
  summarizePublicImagesR2Coverage,
  type PublicImagesR2Coverage,
  type R2ImageUploader,
} from "./public-images-r2.ts"; // #11412, #12194
import { logEvent, type RunLogEvent } from "./run-log.ts"; // #12194
import { DIARIA_EIA_URL } from "./canonical-urls.ts"; // #3904
import { D1_NO_VIDEO_MARKER_FILE, isNoVideoEdition } from "./diaria/d1-no-video.ts"; // #11125
import { readDestaqueCount } from "./invariant-checks/stage-3.ts"; // #2352
import { md5OfFile } from "./shared/file-md5.ts"; // #6068 (era local, #1418)
import { cloudflareKvKey } from "./cloudflare-kv-key.ts"; // #13997 (era local)
import { hero2x1KeyFor, isDestaqueImagePresent } from "./shared/public-image-keys.ts"; // #7596 — extraído pra módulo puro
import {
  staleUseMelhorImageKeys,
  useMelhorSlideFilename,
  useMelhorSlideImageKey,
  type UseMelhorCarouselRefresh,
} from "./use-melhor-slide-files.ts"; // #9568 — slides do 4º post (módulo folha: use-melhor-carousel.ts fecharia ciclo via weekly-flat-card.ts)
import { D1_PLAY_HERO_FILE, D1_PLAY_IMAGE_KEY, D1_PLAY_STAMP_FILE } from "./diaria/d1-video-hero.ts"; // #10784
import type { D1PlayImageResult } from "./diaria/d1-play-image.ts"; // #10784 (sharp só carrega via import dinâmico)
import { isCarouselSwipeIndicatorEnabled } from "./carousel-swipe-indicator.ts"; // #15052 (módulo folha)
import { readCascadeStatus, type CascadeState } from "./stage4-cascade-status.ts"; // #15570 (só fs/path)

export interface PublicImage {
  /** Cloudflare KV key (target=cloudflare). Entries legadas `target=drive` guardam o file_id do Drive. #1119 */
  file_id: string;
  url: string;
  mime_type: string;
  filename: string;
  /**
   * Target onde a imagem está hospedada (#1119). "cloudflare" = KV `POLL`;
   * "r2" = bucket R2 de mídia (#11412, atrás de `public_images_r2.enabled`);
   * "drive" só aparece em caches de edições antigas (o upload pro Drive foi
   * removido no #11414) e ausente = entry muito antiga (tratada como drive).
   * Entry com target diferente do que este upload usaria é re-uploadada (ver
   * `shouldReuseCachedUpload`) — ligar/desligar a flag migra o cache sozinho.
   */
  target?: "drive" | "cloudflare" | "r2";
  /** #1418: md5 dos bytes locais no momento do upload — pra detectar drift
   * em re-runs (imagem regerada local com bytes novos mas cache aponta pro
   * upload antigo). Ausente em entries pre-#1418 → assume drift e re-uploadar. */
  md5?: string;
  /** #1584: Cloudflare URL persistente, separada de `url`. Quando uma key
   * (ex: `d1`) é uploadada primeiro pra Cloudflare (mode=newsletter) e depois
   * pra Drive (mode=social), a Cloudflare URL antes era perdida ao overwrite.
   * Agora preservada aqui pro renderer do social preview continuar resolvendo. */
  cloudflare_url?: string;
}

/**
 * Target de hospedagem das imagens (#1119). Só "cloudflare" desde #11414 —
 * o escape hatch `--target drive` foi removido junto com o ramo Drive.
 */
export type UploadTarget = "cloudflare";

/** Onde uma imagem de fato fica: o target do CLI ou o R2 (#11412). */
export type HostTarget = UploadTarget | "r2";

/**
 * Default de target por modo (#1119, unificado em #2147):
 * todos os modes → cloudflare (KV). Parâmetro `mode` mantido por compat de
 * assinatura; ignorado — o retorno é sempre "cloudflare".
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function defaultTargetFor(_mode: UploadMode): UploadTarget {
  return "cloudflare";
}

export interface PublicImagesOutput {
  out_path: string;
  images: Record<string, PublicImage>;
  /**
   * #5085: specs `optional` cujo arquivo local está ausente MAS há uma entry
   * cacheada pré-existente pra essa key — o cache antigo é mantido (mesmo
   * comportamento de sempre), mas agora de forma AUDITÁVEL em vez de
   * silenciosa. Vazio na maioria das rodadas.
   */
  warnings: string[];
  /**
   * #12194: quantas imagens elegíveis da edição estão no R2 contra no KV, e se
   * a migração ficou inerte (flag ligada, 0 no R2). Sempre presente.
   */
  r2_coverage: PublicImagesR2Coverage;
  /**
   * #10834: conferência do carrossel do 4º post antes do upload (modo
   * social/all). Ausente no modo newsletter.
   */
  use_melhor_carousel?: UseMelhorCarouselRefresh;
}

/** Detecta mime type básico por extensão. */
export function mimeTypeFor(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  return "application/octet-stream";
}

/**
 * Mapeamento de imagens por modo:
 * - social: cards 4:5 + heros 2:1 + carrossel — pra LinkedIn/Instagram.
 * - newsletter: cover 2x1 (= D1 inline), D2, D3, É IA? real + IA —
 *   pra Custom HTML block do Beehiiv (#74).
 * - all: union dos dois.
 *
 * Chaves usadas como `images[key].url` downstream.
 */
export type UploadMode = "social" | "newsletter" | "all";

export interface ImageSpec {
  key: string;
  filename: string;
  /**
   * #1704: quando true, a KV key NÃO recebe o sufixo md5 de cache-bust (#1584).
   * Usado pelas imagens do É IA? (A/B): o Worker `poll` monta a URL do /vote
   * com convenção FIXA `/img/img-{AAMMDD}-01-eia-{A|B}.jpg` (sem hash). Com o
   * sufixo md5 a key gravada não bate com essa URL → /vote dá 404 em TODA edição.
   *
   * Trade-off (honesto): sem o sufixo, regenerar a imagem no MESMO edition
   * reescreve a mesma key (sem cache-bust). Isso é aceitável porque (a) o /vote
   * 404 é certo e recorrente, enquanto regen-após-envio é raro; e (b) o É IA?
   * já era servido por convenção fixa de key antes do #1584 (design #1242). NÃO
   * conte com o TTL 1h do edge pra invalidar cache do Gmail Image Proxy (que
   * cacheia por URL e ignora max-age) — a real justificativa é a convenção fixa
   * do /vote, não o TTL. cover/d1 vão pro email e MANTÊM o cache-bust por hash.
   */
  noCacheBust?: boolean;
  /**
   * #1701: spec best-effort — se o arquivo não existir, PULA (não lança). Usado
   * pra d2/d3 no newsletter mode: eles sobem ao Cloudflare KV só pro social
   * preview (o EMAIL não os usa), então não devem bloquear o newsletter-mode
   * upload (que roda standalone na publicação manual/email — caso 260602 review).
   */
  optional?: boolean;
}

/**
 * #9568: specs dos slides do carrossel do 4º post (`04-um-carousel-{slot}-4x5.jpg`
 * → chave `um_carousel_{slot}`), na ordem dos `slots` recebidos. Pure — quem
 * decide QUAIS slots valem (só os de carimbo em dia com o texto, nunca arte de
 * carimbo defasado) é `freshUseMelhorCarouselSlots` em `use-melhor-dispatch.ts`,
 * chamado por `uploadPublicImages` via import dinâmico (import estático fecharia
 * o ciclo weekly-flat-card → upload-images-public → use-melhor-carousel).
 */
export function useMelhorSlideSpecs(slots: readonly string[]): ImageSpec[] {
  return slots.map((slot) => ({
    key: useMelhorSlideImageKey(slot),
    filename: useMelhorSlideFilename(slot),
    optional: true,
  }));
}

/**
 * #15052 item 2: chave da capa do carrossel DIÁRIO com o indicador de deslize
 * (`d{N}_carousel_cover`, #14893). Não casa a capa do 4º post
 * (`um_carousel_cover`), que tem regra própria de slots (#9795).
 */
export function isDailySwipeCoverKey(key: string): boolean {
  return /^d\d+_carousel_cover$/.test(key);
}

/**
 * Especifica quais imagens fazer upload por modo. Quando `editionDir` é
 * passado e o modo inclui newsletter, detecta o naming É IA? em disco:
 * novas edições usam `01-eia-A.jpg`/`01-eia-B.jpg` (#192, random); edições
 * antigas usam `01-eia-real.jpg`/`01-eia-ia.jpg`. Sem `editionDir`, default
 * pra naming novo (A/B).
 *
 * #2352: quando `editionDir` é passado, lê destaque_count de
 * `_internal/01-approved-capped.json`. Se count==2, omite as specs do D3
 * (não requer nem espera imagens d3 nessa edição). Default 3 preserva o
 * comportamento anterior para edições 3-destaque e chamadas sem editionDir.
 */
export function imageSpecsFor(
  mode: UploadMode,
  editionDir?: string,
  /** #9568: slots EM DIA do carrossel do 4º post (default: nenhum). */
  opts: { useMelhorSlots?: readonly string[] } = {},
): ImageSpec[] {
  // #2352: determine destaque count to conditionally include d3 specs.
  const destaqueCount: 2 | 3 = editionDir ? readDestaqueCount(editionDir) : 3;

  const social: ImageSpec[] = [
    // #7399: chave BASE (1:1) removida do upload — sem consumidor real (o
    // fallback do 4:5 nunca disparava porque gen-social-card-4x5.ts é
    // bloqueante, #4090). Desde o #12226 o arquivo local `04-d{N}-1x1.jpg`
    // também deixou de ser gerado. Publishers agora caem no hero 2:1
    // (`cover`/`d{N}_2x1`, sempre presente) quando o 4:5 falta.
    //
    // Card 4:5 (1080x1350, título embutido) gerado por gen-social-card-4x5.ts.
    // optional: edições sem card seguem publicando via fallback 2:1.
    { key: "d1_4x5", filename: "04-d1-4x5.jpg", optional: true },
    { key: "d2_4x5", filename: "04-d2-4x5.jpg", optional: true },
    ...(destaqueCount === 3
      ? [{ key: "d3_4x5", filename: "04-d3-4x5.jpg", optional: true }]
      : []),
    // #6005 Parte B: 4 slides sem foto do carrossel diário (3 parágrafos +
    // CTA) por destaque, gerados por `gen-carousel-cards.ts` no Stage 3.
    // optional: `resolveCarouselImageUrls` (daily-carousel-card.ts) já cai
    // pro post single-image se QUALQUER um destes faltar — não bloquear o
    // upload do resto por um carrossel parcial/ausente (edição legada, ou
    // geração pulada nesta rodada).
    ...["d1", "d2", ...(destaqueCount === 3 ? ["d3"] : [])].flatMap((d) =>
      ["p1", "p2", "p3", "cta"].map((slot) => ({
        key: `${d}_carousel_${slot}`,
        filename: `04-${d}-carousel-${slot}-4x5.jpg`,
        optional: true,
      })),
    ),
    // #14893: capa PRÓPRIA do carrossel, com o indicador de deslize
    // (`gen-social-card-4x5.ts`, só com o flag ligado). optional: ausente, os
    // canais em carrossel caem no `d{N}_4x5` (`resolveCarouselImageUrls`).
    ...["d1", "d2", ...(destaqueCount === 3 ? ["d3"] : [])].map((d) => ({
      key: `${d}_carousel_cover`,
      filename: `04-${d}-carousel-cover-4x5.jpg`,
      optional: true,
    })),
    // #9568: carrossel tipográfico do 4º post (USE MELHOR) — N slides
    // variável (capa → p1..pN → cta), só os slots de carimbo em dia
    // (`opts.useMelhorSlots`). optional: o 4º post é fail-soft
    // (tudo-ou-nada em `resolveUseMelhorCarouselImageUrls`) e nunca pode
    // bloquear o upload dos destaques.
    ...useMelhorSlideSpecs(opts.useMelhorSlots ?? []),
    // #14859: slide de CTA do carrossel no TikTok ("Assine em diar.ia.br"), um
    // por edição. Nomes literais porque `daily-carousel-card.ts` fecharia o
    // ciclo via weekly-flat-card.ts; `test/tiktok-carousel-followups-14859.test.ts`
    // trava a igualdade com `TIKTOK_CAROUSEL_CTA_IMAGE_KEY`/`_FILENAME`.
    // optional: sem ele, só o TikTok é pulado.
    { key: TIKTOK_CTA_KEY, filename: "04-carousel-cta-tiktok-4x5.jpg", optional: true },
    // #16031: slides de CTA do LinkedIn e do Facebook, um por edição e rede
    // (literais pelo mesmo ciclo de módulos; o teste trava a igualdade com
    // `CAROUSEL_CTA_VARIANTS`). optional: sem eles a rede cai no `{d}_carousel_cta`.
    { key: LINKEDIN_CTA_KEY, filename: "04-carousel-cta-linkedin-4x5.jpg", optional: true },
    { key: FACEBOOK_CTA_KEY, filename: "04-carousel-cta-facebook-4x5.jpg", optional: true },
  ];

  const eaiSpecs = (() => {
    const newA = editionDir ? resolve(editionDir, "01-eia-A.jpg") : null;
    const newB = editionDir ? resolve(editionDir, "01-eia-B.jpg") : null;
    if (newA && newB && existsSync(newA) && existsSync(newB)) {
      return [
        { key: "eia_a", filename: "01-eia-A.jpg", noCacheBust: true },
        { key: "eia_b", filename: "01-eia-B.jpg", noCacheBust: true },
      ];
    }
    if (editionDir) {
      const oldReal = resolve(editionDir, "01-eia-real.jpg");
      if (existsSync(oldReal)) {
        return [
          { key: "eia_real", filename: "01-eia-real.jpg", noCacheBust: true },
          { key: "eia_ia", filename: "01-eia-ia.jpg", noCacheBust: true },
        ];
      }
    }
    // Default sem disco: assume novo naming (caso de teste / dry-run).
    return [
      { key: "eia_a", filename: "01-eia-A.jpg", noCacheBust: true },
      { key: "eia_b", filename: "01-eia-B.jpg", noCacheBust: true },
    ];
  })();

  // #1121: newsletter mode upload-a o que o renderer substitui via `{{IMG:...}}`:
  // cover D1 (2x1), D2 hero (2x1), D3 hero (2x1), É IA? A/B.
  //
  // #2133/#2141: D2 e D3 passaram a ter hero inline 2:1 no email. Os arquivos
  // `04-d2-2x1.jpg` e `04-d3-2x1.jpg` são gerados pelo Stage 3 e substituem os
  // placeholders `{{IMG:04-d2-2x1.jpg}}` / `{{IMG:04-d3-2x1.jpg}}`.
  //
  // #7399: chaves BASE (1:1) de d1/d2/d3 removidas — sem consumidor real do
  // upload (arquivo local continua gerado, só o KV upload foi cortado). O
  // hero 2:1 (`cover` = d1, `d2_2x1`/`d3_2x1`) agora é o fallback direto dos
  // publishers sociais quando o card 4:5 falta — ver resolvePublicCardImageUrl
  // em publish-linkedin.ts e os fallbacks equivalentes em publish-instagram.ts
  // /prep-twitter-posts.ts.
  const newsletter: ImageSpec[] = [
    { key: "cover", filename: "04-d1-2x1.jpg" },
    // #10784: cópia do hero do D1 com o convite escrito, gerada por
    // `ensureD1PlayImage` logo antes do upload. optional: falha ao gerar cai
    // no hero sem convite e sem link (o render só usa a cópia quando ela existe).
    { key: D1_PLAY_IMAGE_KEY, filename: D1_PLAY_HERO_FILE, optional: true },
    // #2133/#2141: d2/d3 hero 2x1 entram no email como {{IMG:04-d{N}-2x1.jpg}}.
    // optional=true: não bloqueiam o upload se ausentes (ex: re-run de edição
    // pré-#2133, ou regeneração manual falhou parcialmente). Desde #7399, este
    // é também o fallback direto dos publishers sociais (não passa mais pelo
    // 1:1 legado) — ver comentário acima.
    { key: "d2_2x1", filename: "04-d2-2x1.jpg", optional: true },
    // #2352: d3_2x1 only expected when destaque_count == 3.
    ...(destaqueCount === 3 ? [{ key: "d3_2x1", filename: "04-d3-2x1.jpg", optional: true }] : []),
    // #1808: box promo de livros (entre D1 e D2 no email, renderMidCallout).
    // optional — nem toda edição tem o box. Mantém o md5 cache-bust (#1584): a
    // URL é per-edição (`img-{AAMMDD}-04-livros-promo.jpg`) e o sufixo md5 evita
    // que o proxy de imagem do Gmail sirva uma promo stale se o arquivo for
    // regerado. readMidCalloutImage lê a entry `livros_promo`; sem este produtor
    // o box degradava pra só-texto silenciosamente (achado #1 da review do #1807).
    { key: "livros_promo", filename: "04-livros-promo.jpg", optional: true },
    // Imagem ARBITRÁRIA por slot de box de divulgação (capa de livro, header de
    // artigo, etc). Diferente de `livros_promo`, que só é associada ao box de
    // livros (`isBoxDivulgacaoLivros`, #2136), estas valem pra qualquer snippet
    // que caia no slot — a associação é posicional, não por link de destino.
    // optional: a maioria das edições não tem nenhuma.
    { key: "box_slot0_image", filename: "04-box-slot0.jpg", optional: true }, // #4274
    { key: "box_slot1_image", filename: "04-box-slot1.jpg", optional: true },
    { key: "box_slot2_image", filename: "04-box-slot2.jpg", optional: true },
    { key: "box_slot3_image", filename: "04-box-slot3.jpg", optional: true },
    ...eaiSpecs,
  ];
  if (mode === "social") return social;
  if (mode === "newsletter") return newsletter;
  // all — dedup por key (eaiSpecs em newsletter, d1/d2/d3 em social)
  const seen = new Set<string>();
  const out: ImageSpec[] = [];
  for (const s of [...social, ...newsletter]) {
    if (seen.has(s.key)) continue;
    seen.add(s.key);
    out.push(s);
  }
  return out;
}

function loadCache(cachePath: string): Record<string, PublicImage> {
  if (!existsSync(cachePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    return (parsed.images ?? {}) as Record<string, PublicImage>;
  } catch {
    return {};
  }
}

/**
 * #1865: base do merge cross-mode do `06-public-images.json` — SEMPRE o arquivo
 * existente, independente de `--no-cache`. Os modos `newsletter` (cover/eia_*) e
 * `social` (d1/d2/d3) gravam no MESMO arquivo; o modo que roda por último faz
 * spread por cima desta base, preservando as chaves do outro modo.
 *
 * `--no-cache` (skipExisting=false) afeta SÓ a decisão de re-upload (reuse), NÃO
 * a base do merge. Antes, `--no-cache` zerava a base (`{}`) e o social mode
 * apagava cover/eia do newsletter (260605, quase publicou sem capa).
 */
export function mergeBaseFromCache(cachePath: string): Record<string, PublicImage> {
  return { ...loadCache(cachePath) };
}

// #1418, movido pra `lib/shared/file-md5.ts` no #6068 (invariantes de Stage 4
// precisam do md5 sem carregar .env/googleapis) — re-exportado aqui pros
// callers e testes que já importavam daqui.
export { md5OfFile };

/**
 * #1418: decide se um cached entry pode ser reused pra um source path local.
 * Reuse OK quando:
 *   1. cache tem file_id válido (upload anterior teve sucesso), E
 *   2. target bate (entry legada `drive`, ou sem target, nunca é reusada), E
 *   3. md5 do cache bate com md5 atual do arquivo local
 *      (ausência de md5 no cache = entry pre-#1418 → assume drift, re-upload).
 */
export function shouldReuseCachedUpload(
  cached: PublicImage | undefined,
  imagePath: string,
  target: HostTarget,
  localMd5?: string,
): boolean {
  if (!cached?.file_id) return false;
  if ((cached.target ?? "drive") !== target) return false;
  if (!cached.md5) return false;
  return cached.md5 === (localMd5 ?? md5OfFile(imagePath));
}

/**
 * #1704: constrói a KV key Cloudflare pra um spec, omitindo o sufixo md5 de
 * cache-bust (#1584) quando `spec.noCacheBust` (imagens do É IA?, que precisam
 * casar com a convenção fixa do Worker /vote). Single source of truth — usado
 * tanto pra decidir reuse (self-heal de keys legacy) quanto pro upload.
 */
export function kvKeyForSpec(
  editionDir: string,
  spec: ImageSpec,
  localMd5: string,
): string {
  return cloudflareKvKey(editionDir, spec.filename, spec.noCacheBust ? undefined : localMd5);
}

export interface UploadOptions {
  editionDir: string;
  /** Modo de seleção de imagens (social | newsletter | all). Default: social. */
  mode?: UploadMode;
  skipExisting?: boolean;
  /** Target de hospedagem (#1119). Default deriva do mode via `defaultTargetFor`. */
  target?: UploadTarget;
  /** #1418: ignora cache md5/target e força re-upload. Útil pra recovery. */
  forceReupload?: boolean;
  /**
   * #1865: seam de injeção pro upload de rede (Cloudflare KV). Default usa a
   * implementação real; testes injetam stubs pra exercitar o merge cross-mode
   * sem rede.
   */
  uploaders?: UploadDeps;
  /**
   * #10834: seam da regeração do carrossel do 4º post defasado. Default:
   * `refreshStaleUseMelhorCarousel` de `lib/use-melhor-carousel-gen.ts`
   * (import dinâmico — sharp + fonte de marca só carregam no modo social).
   */
  refreshUseMelhorCarousel?: (editionDir: string) => Promise<UseMelhorCarouselRefresh>;
  /**
   * #14859: seam da geração do slide de CTA do TikTok quando ele falta no disco
   * (edição cujo Stage 3 rodou antes do slide existir). Default: o real
   * (`ensureTikTokCarouselCtaSlide`, com o guard da fonte de marca) só com os
   * uploaders reais e o TikTok ligado; com uploaders injetados (testes) e sem
   * este seam, não gera nada.
   */
  ensureTikTokCtaSlide?: (editionDir: string) => Promise<{ status: string; reason?: string }>;
  /**
   * #16031: seam da geração dos slides de CTA do LinkedIn e do Facebook quando
   * faltam no disco. Mesmo contrato do `ensureTikTokCtaSlide`: default real
   * (com o guard da fonte de marca) só com os uploaders reais.
   */
  ensureNetworkCtaSlide?: (editionDir: string, network: "linkedin" | "facebook") => Promise<{ status: string; reason?: string }>;
  /** #10784: seam da geração da cópia do hero do D1 com play (default: sharp real). */
  ensureD1PlayImage?: (editionDir: string) => Promise<D1PlayImageResult>;
  /**
   * #12194: seam do `warn` no run-log quando a flag R2 está ligada e a edição
   * caiu toda no KV. Default: `logEvent` real (data/run-log.jsonl) só com os
   * uploaders reais; com uploaders injetados (testes), nada é gravado a menos
   * que o teste passe este seam.
   */
  logRunEvent?: (event: RunLogEvent) => void;
  /**
   * #15052 item 2: o flag do indicador de deslize como o upload o vê. Default:
   * `isCarouselSwipeIndicatorEnabled()` (sempre `false` sob `node:test`).
   * Desligado, a capa `d{N}_carousel_cover` não sobe e sai do cache.
   */
  swipeIndicator?: boolean;
  /**
   * #15591: adia as chaves de peça `pending` da cascata do gate da Etapa 4
   * (`_internal/stage4-cascade-status.json`, #15570). Opt-in: só a receita M
   * e o passo 6.9 do gate passam (`--respect-cascade` no CLI). Sem ele (Etapa
   * 5, pré-render da Etapa 4, recovery), o upload ignora o estado e sobe o
   * arquivo do disco, como antes do #15583 — estado de cascata que sobrou
   * nunca congela a arte publicada. Mesmo com ele, entrada mais velha que
   * `CASCADE_PENDING_TTL_MS` é ignorada, com aviso.
   *
   * #15594: os dois callers passam `--mode social`, então na prática só o
   * card 4:5, a capa do carrossel, os slides e o hero 2:1 de D2/D3 são
   * adiados. `cover` e `d1_play` só existem no modo newsletter/all, que nenhum
   * caminho documentado roda com a flag: o gate não sobe imagem em modo
   * newsletter (o preview do e-mail embute os bytes do disco,
   * `embed-images-base64.ts --edition-dir`). O adiamento dessas duas chaves é
   * preparação para um futuro caller newsletter com a flag, não proteção ativa.
   */
  respectCascade?: boolean;
  /** #15591: seam do relógio usado no TTL da cascata (default `Date.now()`). */
  nowMs?: number;
}

export interface UploadDeps {
  uploadToCloudflare?: (
    imagePath: string,
    key: string,
    cfg: { kvNamespaceId: string; workerUrl: string },
  ) => Promise<string>;
  /**
   * #11412: uploader R2 (recebe a key no formato KV, `img-{AAMMDD}-…`, e
   * devolve a URL pública). `null` desliga o R2. Ausente: com o uploader KV
   * real, resolve pela flag `public_images_r2` + env; com o KV injetado
   * (testes), desligado — o teste não lê `platform.config.json`.
   */
  uploadToR2?: R2ImageUploader | null;
}

/**
 * #11412: a imagem vai pro R2? Só com uploader R2 ativo, só key
 * content-addressed (o É IA?, `noCacheBust`, fica no KV: o `/vote` monta a URL
 * com nome fixo) e só key com forma `img-{AAMMDD}-…`.
 */
export function shouldUploadToR2(spec: Pick<ImageSpec, "noCacheBust">, kvKey: string, r2Active: boolean): boolean {
  return r2Active && !spec.noCacheBust && r2KeyForImageKey(kvKey) !== null;
}

// #13997: `cloudflareKvKey` mora em lib/cloudflare-kv-key.ts (lib não importa
// CLI de topo, #14001); reexportada aqui para os consumidores atuais.
export { cloudflareKvKey };

/**
 * (#10879) Aviso do carrossel do 4º post defasado que não pôde ser regerado
 * porque a fonte de marca (Georgia) não existe nesta máquina. Georgia não é
 * redistribuível (#4090), então o conserto é rodar a geração numa máquina com
 * ela (ou aceitar o fallback de fonte de propósito) — nunca "tentar de novo aqui".
 */
export function useMelhorFontMissingWarning(editionDir: string): string {
  return (
    `carrossel do 4º post DEFASADO e NÃO regerado: a fonte Georgia não existe nesta máquina (#10879). ` +
    `O 4º post (USE MELHOR) vai ser PULADO no LinkedIn/Instagram/Facebook (#10834). ` +
    `Conserto: numa máquina com Georgia (Windows/macOS), rodar ` +
    `"npx tsx scripts/gen-carousel-cards.ts --edition-dir ${editionDir}" e ` +
    `"npx tsx scripts/upload-images-public.ts --edition-dir ${editionDir} --mode social"; ` +
    `ou, aceitando a arte fora da marca, re-rodar este upload com DIARIA_ALLOW_FONT_FALLBACK=1.`
  );
}

// puro, sem side effect de .env/CLI) — re-exportado aqui pra não quebrar
// consumidores existentes que importam a função a partir deste arquivo.
export { hero2x1KeyFor };

/**
 * Verifica que o cache final contém todas as keys esperadas pro mode.
 * (#1275) — defesa contra cache misto entre modes onde upload-images-public
 * é chamado várias vezes mas cache fica parcial (ex: mode newsletter rodou,
 * mode social não, mas publish-linkedin lê cache assumindo d1/d2/d3 presentes).
 *
 * #2352: `destaqueCount` (default 3) controla se d3/d3_2x1 são exigidas.
 * Para edições 2-destaque, d3 não é requerida em nenhum mode.
 *
 * #7399: a chave BASE 1:1 (`d1`/`d2`/`d3`) deixou de ser uploadada — a
 * "presença de imagem pro destaque" agora é satisfeita por QUALQUER um dos
 * dois: o card 4:5 (`d{N}_4x5`) OU o hero 2:1 (`hero2x1KeyFor`, sempre
 * presente em edições normais — é o mesmo hero que o email usa). Isso
 * substitui o requisito antigo da chave base 1:1 sem reduzir a garantia real
 * (o 1:1 nunca era, de fato, o que os publishers usavam quando o 4:5 existia).
 *
 * Throw com erro claro se alguma key estiver faltando.
 */
export function assertCacheCompleteness(
  images: Record<string, PublicImage>,
  mode: UploadMode,
  destaqueCount: 2 | 3 = 3,
): void {
  const destaques = destaqueCount === 2 ? ["d1", "d2"] : ["d1", "d2", "d3"];
  const missing: string[] = [];

  if (mode === "social" || mode === "all") {
    for (const d of destaques) {
      if (!isDestaqueImagePresent(images, d)) missing.push(d);
    }
  }
  if (mode === "newsletter" || mode === "all") {
    // #1583: newsletter sobe cover/eia (o que o EMAIL usa).
    // #2133/#2141: d2_2x1/d3_2x1 são required — email body usa {{IMG:04-d2-2x1.jpg}}
    // / {{IMG:04-d3-2x1.jpg}}; se ausentes, substitute-image-urls.ts escreve o HTML
    // com placeholders crus e sai com exit 2. Defense-in-depth na camada de upload.
    // #2352: d3_2x1 only required when destaque_count == 3.
    const newsletterKeys = [
      "cover",
      "eia_a",
      "eia_b",
      "d2_2x1",
      ...(destaqueCount === 3 ? ["d3_2x1"] : []),
    ];
    for (const k of newsletterKeys) {
      if (!images[k]?.url) missing.push(k);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `upload-images-public: cache final não tem todas as keys esperadas pro mode=${mode}. ` +
      `Missing: ${missing.join(", ")}. Presentes: ${Object.keys(images).join(", ") || "<none>"}. ` +
      `Verifique platform.config.json + se imagens locais existem em data/editions/{AAMMDD}/.`,
    );
  }
}

/**
 * #15570: chaves de imagem que uma cascata do gate da Etapa 4 (receita E de
 * `context/stage-4-gate-receitas.md`) ainda está regerando em background,
 * mapeadas para a peça (`image`/`carousel`) que as escreve. A receita M roda
 * este upload enquanto `image-generate.ts` + `gen-social-card-4x5.ts` (peça
 * `image`) ou `gen-carousel-cards.ts` (peça `carousel`) podem estar no meio
 * da escrita: subir o arquivo nessa hora publica um JPEG pela metade no
 * preview. Só peças `pending` contam; `done`/`error` liberam o upload.
 *
 * Peça `image`: card 4:5, capa do carrossel (derivada do card) e o hero 2:1;
 * no D1 também a cópia do hero com o convite do vídeo (`d1_play`, derivada do
 * hero, #15591). `cover` (hero do D1) e `d1_play` só caem no upload em modo
 * newsletter/all, que hoje ninguém roda com `respectCascade` (#15594).
 * Peça `carousel`: os 4 slides sem foto (p1-p3 + cta).
 *
 * #15591: com `opts.nowMs`, entrada cujo `updated_at` é mais velho que
 * `opts.ttlMs` (default `CASCADE_PENDING_TTL_MS`) ou ilegível não retém nada:
 * é cascata que morreu sem `--mark` (sessão caiu, job em background morto), e
 * segurá-la congelaria a arte antiga no cache para sempre. Sem `nowMs`, sem
 * filtro de idade (forma pura usada nos testes do #15570).
 */
export const CASCADE_PENDING_TTL_MS = 15 * 60 * 1000;

/** #15591: a entrada de cascata passou do TTL (ou tem `updated_at` ilegível)? */
export function isStaleCascadeEntry(
  entry: { updated_at: string },
  nowMs: number,
  ttlMs: number = CASCADE_PENDING_TTL_MS,
): boolean {
  const t = Date.parse(entry.updated_at);
  return !Number.isFinite(t) || nowMs - t > ttlMs;
}

export function cascadeHeldImageKeys(
  state: CascadeState | null,
  opts: { nowMs?: number; ttlMs?: number } = {},
): Map<string, "image" | "carousel"> {
  const held = new Map<string, "image" | "carousel">();
  if (!state) return held;
  for (const [highlight, entry] of Object.entries(state)) {
    if (!/^d[1-3]$/.test(highlight)) continue;
    if (opts.nowMs !== undefined && isStaleCascadeEntry(entry, opts.nowMs, opts.ttlMs)) continue;
    if (entry.pieces.image === "pending") {
      const keys = [`${highlight}_4x5`, `${highlight}_carousel_cover`, hero2x1KeyFor(highlight)];
      if (highlight === "d1") keys.push(D1_PLAY_IMAGE_KEY);
      for (const key of keys) held.set(key, "image");
    }
    if (entry.pieces.carousel === "pending") {
      for (const slot of ["p1", "p2", "p3", "cta"]) held.set(`${highlight}_carousel_${slot}`, "carousel");
    }
  }
  return held;
}

/** #14859: chave do slide de CTA do TikTok (= `TIKTOK_CAROUSEL_CTA_IMAGE_KEY`, literal pelo ciclo de módulos). */
const TIKTOK_CTA_KEY = "carousel_cta_tiktok";
/** #16031: chaves dos slides de CTA do LinkedIn e do Facebook (= `CAROUSEL_CTA_VARIANTS[rede].imageKey`). */
const LINKEDIN_CTA_KEY = "carousel_cta_linkedin";
const FACEBOOK_CTA_KEY = "carousel_cta_facebook";

export async function uploadPublicImages(
  opts: UploadOptions,
): Promise<PublicImagesOutput> {
  const { editionDir } = opts;
  const skipExisting = opts.skipExisting ?? true;
  const forceReupload = opts.forceReupload ?? false;
  const mode = opts.mode ?? "social";
  const target = opts.target ?? defaultTargetFor(mode);

  // Determinar lista de imagens a upload
  let specs: ImageSpec[];
  let useMelhorSlots: string[] = [];
  let useMelhorCarousel: UseMelhorCarouselRefresh | undefined;
  const warnings: string[] = [];
  // #14859: geração do CTA do TikTok falhou nesta rodada — a URL antiga do
  // cache não pode ser reaproveitada (seria a arte de outro texto/layout).
  let tiktokCtaFailed = false;
  // #16031: idem para os CTAs do LinkedIn e do Facebook.
  const failedNetworkCtaKeys: string[] = [];
  // #9568: slots do 4º post só quando o carimbo do Stage 3 bate com o texto
  // atual (import dinâmico — o estático fecharia ciclo de módulos, ver
  // `useMelhorSlideSpecs`). Modo newsletter não sobe slides sociais.
  if (mode !== "newsletter") {
    // #10834: `## um` editado depois do Stage 3 deixava o carimbo defasado e
    // os publicadores pulavam o 4º post. Regera o carrossel ANTES de decidir
    // os slots — fail-soft (a função nunca lança; o seam idem por contrato).
    const refresh =
      opts.refreshUseMelhorCarousel ??
      (async (dir: string) => (await import("./use-melhor-carousel-gen.ts")).refreshStaleUseMelhorCarousel(dir));
    try {
      useMelhorCarousel = await refresh(editionDir);
    } catch (e) {
      useMelhorCarousel = { status: "failed", reason: (e as Error).message };
    }
    if (useMelhorCarousel.status === "regenerated") {
      console.error(
        `upload-images-public: carrossel do 4º post estava defasado ('## um' mudou depois do Stage 3) — regerado (#10834).`,
      );
    } else if (useMelhorCarousel.status === "failed" && useMelhorCarousel.cause === "font_missing") {
      // #10879: Georgia ausente (servidor 300). O aviso genérico abaixo mandava
      // "corrigir o motivo" sem dizer qual — e o motivo não tem conserto nesta máquina.
      const msg = useMelhorFontMissingWarning(editionDir);
      console.error(`upload-images-public: ${msg}`);
      warnings.push(msg);
    } else if (useMelhorCarousel.status === "skipped" || useMelhorCarousel.status === "failed") {
      warnings.push(
        `carrossel do 4º post DEFASADO e não regerado (${useMelhorCarousel.status}: ${useMelhorCarousel.reason ?? "sem motivo"}) — ` +
          `os slides não sobem e o 4º post é pulado no LinkedIn/Instagram/Facebook (#10834). ` +
          `Conserto: corrigir o motivo e rodar "npx tsx scripts/gen-carousel-cards.ts --edition-dir ${editionDir}" + este upload de novo.`,
      );
    }
    const { freshUseMelhorCarouselSlots } = await import("./use-melhor-dispatch.ts");
    useMelhorSlots = freshUseMelhorCarouselSlots(editionDir);

    // #14859: slide de CTA do TikTok — fail-soft, só o TikTok depende dele.
    const ensureTikTok =
      opts.ensureTikTokCtaSlide ??
      (opts.uploaders
        ? null
        : async (dir: string) => {
            const cta = await import("./tiktok-carousel-cta.ts");
            const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
            const cfg = JSON.parse(readFileSync(resolve(repoRoot, "platform.config.json"), "utf8"));
            if (!cta.tiktokCarouselEnabled(cfg)) return { status: "disabled" };
            const { assertBrandSerifAvailable } = await import("./shared/assert-brand-font.ts");
            return cta.ensureTikTokCarouselCtaSlide(dir, { assertFont: assertBrandSerifAvailable });
          });
    if (ensureTikTok) {
      let tk: { status: string; reason?: string };
      try {
        tk = await ensureTikTok(editionDir);
      } catch (e) {
        tk = { status: "failed", reason: (e as Error).message };
      }
      if (tk.status === "failed") {
        tiktokCtaFailed = true;
        const msg = `slide de CTA do TikTok NÃO gerado (${tk.reason ?? "sem motivo"}) — o carrossel no TikTok vai ser pulado (#14859)`;
        console.error(`upload-images-public: ${msg}`);
        warnings.push(msg);
      } else if (tk.status === "generated") {
        console.error("upload-images-public: slide de CTA do TikTok gerado (#14859).");
      }
    }

    // #16031: slides de CTA do LinkedIn e do Facebook — fail-soft: sem eles a
    // rede cai no slide padrão (`resolveCarouselImageUrls`), nada é pulado.
    const ensureNetworkCta =
      opts.ensureNetworkCtaSlide ??
      (opts.uploaders
        ? null
        : async (dir: string, network: "linkedin" | "facebook") => {
            const v = await import("./carousel-cta-variants.ts");
            const { assertBrandSerifAvailable } = await import("./shared/assert-brand-font.ts");
            return v.ensureCarouselCtaVariantSlide(dir, network, { assertFont: assertBrandSerifAvailable });
          });
    if (ensureNetworkCta) {
      for (const network of ["linkedin", "facebook"] as const) {
        let r: { status: string; reason?: string };
        try {
          r = await ensureNetworkCta(editionDir, network);
        } catch (e) {
          r = { status: "failed", reason: (e as Error).message };
        }
        if (r.status === "failed") {
          failedNetworkCtaKeys.push(network === "linkedin" ? LINKEDIN_CTA_KEY : FACEBOOK_CTA_KEY);
          const msg = `slide de CTA do ${network} NÃO gerado (${r.reason ?? "sem motivo"}) — a rede sai com o slide de CTA padrão (#16031)`;
          console.error(`upload-images-public: ${msg}`);
          warnings.push(msg);
        } else if (r.status === "generated") {
          console.error(`upload-images-public: slide de CTA do ${network} gerado (#16031).`);
        }
      }
    }
  }
  specs = imageSpecsFor(mode, editionDir, { useMelhorSlots });

  // #15570/#15591: peças da cascata do gate ainda em geração — só quando o
  // caller pede (receita M, passo 6.9). Calculado antes da cópia do hero com o
  // convite (`d1_play`), que é derivada do hero e não pode ser gerada a partir
  // de um hero pela metade.
  const cascadeWarnings: string[] = [];
  let held = new Map<string, "image" | "carousel">();
  if (opts.respectCascade) {
    const nowMs = opts.nowMs ?? Date.now();
    const state = readCascadeStatus(resolve(editionDir, "_internal", "stage4-cascade-status.json"));
    for (const [highlight, entry] of Object.entries(state ?? {})) {
      const pending = Object.values(entry.pieces).some((s) => s === "pending");
      if (pending && /^d[1-3]$/.test(highlight) && isStaleCascadeEntry(entry, nowMs)) {
        cascadeWarnings.push(
          `cascata do gate de ${highlight} com peça pending sem atualização desde ${entry.updated_at} ` +
            `(mais de ${CASCADE_PENDING_TTL_MS / 60000} min) — estado sobrado ignorado, arquivos do disco sobem (#15591). ` +
            `Limpar com "npx tsx scripts/stage4-cascade-status.ts --clear".`,
        );
      }
    }
    held = cascadeHeldImageKeys(state, { nowMs });
  }

  // #11125: edição marcada como sem vídeo (`_internal/no-video.json`) — a
  // cópia com o convite não é gerada nem sobe, e a que sobrou de uma rodada
  // anterior (com o carimbo) sai do disco; a chave `d1_play` sai do cache logo
  // abaixo. Sem isso, cada upload em modo newsletter regerava o convite.
  const noVideo = mode !== "social" && isNoVideoEdition(editionDir);
  if (noVideo) {
    specs = specs.filter((s) => s.key !== D1_PLAY_IMAGE_KEY);
    rmSync(resolve(editionDir, D1_PLAY_HERO_FILE), { force: true });
    rmSync(resolve(editionDir, D1_PLAY_STAMP_FILE), { force: true });
    console.error(
      `upload-images-public: edição sem vídeo (${D1_NO_VIDEO_MARKER_FILE}) — D1 sai com o hero puro, sem convite nem link (#11125).`,
    );
  }

  // #10784: a cópia do hero do D1 com o convite escrito é derivada — (re)gera
  // antes do upload sempre que o hero mudou. Fail-soft: sem a cópia, a
  // newsletter usa o hero original SEM link pro vídeo/canal (#10995 —
  // `d1VideoHeroFields` devolve `{}`).
  if (mode !== "social" && specs.some((s) => s.key === D1_PLAY_IMAGE_KEY) && !held.has(D1_PLAY_IMAGE_KEY)) {
    const ensure =
      opts.ensureD1PlayImage ??
      (async (dir: string) => (await import("./diaria/d1-play-image.ts")).ensureD1PlayImage(dir));
    let play: D1PlayImageResult;
    try {
      play = await ensure(editionDir);
    } catch (e) {
      // Cópia antiga pode ser de outra arte — sem regerar, não pode ir pro e-mail.
      rmSync(resolve(editionDir, D1_PLAY_HERO_FILE), { force: true });
      play = { status: "failed", path: null, reason: (e as Error).message };
    }
    if (play.status === "failed") {
      const msg = `cópia do hero do D1 com o convite NÃO gerada (${play.reason}) — a newsletter sai com o hero original SEM link pro vídeo/canal (#10784, #10995)`;
      console.error(`upload-images-public: ${msg}`);
      warnings.push(msg);
    } else if (play.status === "generated") {
      console.error(`upload-images-public: ${D1_PLAY_HERO_FILE} gerado a partir do hero do D1 (#10784).`);
    }
  }

  const cachePath = resolve(editionDir, "06-public-images.json");
  // #1865: SEMPRE carregar o `06-public-images.json` existente como base do
  // merge — preserva entries de OUTROS modos (cover/eia_a/eia_b do newsletter
  // quando o social roda, e d1/d2/d3 do social quando o newsletter roda). Os
  // dois modos gravam no mesmo arquivo. `--no-cache` (skipExisting=false) deve
  // forçar só RE-UPLOAD (decisão de reuse abaixo, que já gateia em skipExisting),
  // NÃO apagar o merge cross-mode. Antes, `--no-cache` zerava a base (`{}`) e o
  // modo que rodava por último sobrescrevia as chaves do outro → cover/É IA?
  // sumiam e a newsletter quase saiu sem capa (260605).
  const existing = mergeBaseFromCache(cachePath); // snapshot imutável (reuse + cloudflare_url lookup)
  const images: Record<string, PublicImage> = { ...existing }; // base mutável do merge
  // #11125: sem vídeo, a URL da cópia com o convite não pode sobrar no cache.
  if (noVideo) delete images[D1_PLAY_IMAGE_KEY];
  // #14859: CTA do TikTok não gerado agora — sai do cache e não sobe (sem o
  // slide, o prep pula o TikTok; nunca publica a arte velha como atual).
  if (tiktokCtaFailed) {
    delete images[TIKTOK_CTA_KEY];
    specs = specs.filter((s) => s.key !== TIKTOK_CTA_KEY);
  }
  // #16031: CTA do LinkedIn/Facebook não gerado agora — mesma regra (nunca a arte velha).
  for (const key of failedNetworkCtaKeys) {
    delete images[key];
    specs = specs.filter((s) => s.key !== key);
  }

  // #15570: peça de cascata do gate ainda em geração — o arquivo pode estar
  // pela metade. Não sobe agora; o cache mantém a URL anterior (o preview
  // segue com a arte velha + badge "regenerando") e o próximo upload, depois
  // do `--mark ... --state done`, pega o arquivo inteiro. Só com
  // `respectCascade` (#15591; `held` vazio sem ele).
  warnings.push(...cascadeWarnings);
  if (held.size > 0) {
    const deferred = specs.filter((s) => held.has(s.key));
    specs = specs.filter((s) => !held.has(s.key));
    for (const s of deferred) {
      warnings.push(
        `${s.key} (${s.filename}): peça "${held.get(s.key)}" da cascata do gate ainda em geração — upload adiado, ` +
          `cache mantém a URL anterior. Rodar este upload de novo depois do --mark done (#15570).`,
      );
    }
  }

  // #1865: uploaders injetáveis (default = reais). Testes stubbam pra exercitar
  // o merge sem rede.
  const uploadToCloudflare = opts.uploaders?.uploadToCloudflare ?? uploadImageToWorkerKV;

  // Cloudflare config (lazy — só carrega com o uploader real).
  // Quando opts.uploaders.uploadToCloudflare é injetado (testes), o cfConfig
  // não é necessário — o stub ignora o 3º arg. Isso elimina a dependência
  // implícita de platform.config.json nos testes (#2147 finding 6).
  let cfConfig: { kvNamespaceId: string; workerUrl: string } | null = null;
  let uploadToR2: R2ImageUploader | null = opts.uploaders?.uploadToR2 ?? null;
  // #12194: a flag como o upload a viu. Uploader R2 injetado (testes) conta
  // como ligada; com a config real, vale `public_images_r2.enabled` (inclusive
  // ligada sem env, que é justamente o caso de alarme).
  let r2FlagEnabled = uploadToR2 !== null;
  if (!opts.uploaders?.uploadToCloudflare) {
    const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const cfg = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    const kvNamespaceId = cfg?.poll?.kv_namespace_id;
    const workerUrl = cfg?.poll?.worker_url ?? DIARIA_EIA_URL; // #3904
    if (!kvNamespaceId) {
      throw new Error("platform.config.json → poll.kv_namespace_id não configurado (target=cloudflare)");
    }
    cfConfig = { kvNamespaceId, workerUrl };
    // #11412: R2 atrás da flag; sem credencial, avisa e segue no KV.
    if (opts.uploaders?.uploadToR2 === undefined) {
      const r2Settings = readPublicImagesR2Settings(cfg);
      r2FlagEnabled = r2Settings.enabled;
      const r2 = resolveR2ImageUploader(r2Settings, process.env, workerUrl);
      uploadToR2 = r2.uploader;
      if (r2.warning) warnings.push(r2.warning);
    }
  }

  const swipeIndicator = opts.swipeIndicator ?? isCarouselSwipeIndicatorEnabled();
  for (const spec of specs) {
    const imagePath = resolve(editionDir, spec.filename);
    // #15052 item 2: a capa do carrossel com o indicador é DERIVADA do card
    // 4:5 (`generateCard` grava com o flag ligado e apaga com ele desligado).
    // Flag desligado, ou arquivo ausente (geração que não rodou), a URL velha
    // sai do cache: senão o aviso do #5085 dispara à toa e, se o flag voltar
    // sem regerar, a capa sairia com o título antigo.
    if (isDailySwipeCoverKey(spec.key) && (!swipeIndicator || !existsSync(imagePath))) {
      delete images[spec.key];
      continue;
    }
    if (!existsSync(imagePath)) {
      // #1701: specs best-effort (d2/d3 no newsletter mode) pulam quando ausentes
      // — não bloqueiam o upload do que o email de fato usa (cover/d1/eia).
      if (spec.optional) {
        // #5085: se JÁ existe uma entry cacheada pra essa key (upload anterior
        // teve sucesso), o `continue` abaixo preserva esse cache antigo sem
        // NENHUMA reverificação — é exatamente esse silêncio que permitiu o
        // incidente ao vivo da edição 260812 (arquivo local sumiu após um
        // rename malsucedido sob junction do Google Drive, e o cache stale seguiu
        // sendo servido como se fosse válido). Não bloqueamos o upload (a
        // maioria dos specs `optional` legitimamente nunca teve upload nenhum
        // — `existing[spec.key]` ausente é o caso normal), mas tornamos o
        // reuse do cache stale AUDITÁVEL em vez de silencioso.
        if (existing[spec.key]) {
          warnings.push(
            `${spec.key} (${spec.filename}): arquivo local ausente, mas 06-public-images.json ` +
              `tem uma entry cacheada de upload anterior — mantendo essa URL antiga SEM revalidar ` +
              `hash/existência. Confirme que o arquivo não sumiu por engano (ex: reorder-destaques.ts ` +
              `sob sync do Drive, #5085) antes de publicar.`,
          );
        }
        continue;
      }
      throw new Error(`Imagem não encontrada: ${imagePath}`);
    }
    const mime = mimeTypeFor(spec.filename);
    const localMd5 = md5OfFile(imagePath);

    // #1418: cache hit + md5 match → reuse. md5 ausente (entries pre-#1418)
    // OU entry legada do Drive OU bytes locais diferem → re-uploadar.
    // #1865: a decisão de REUSE ainda gateia em `skipExisting` (--no-cache →
    // false → reuse=false → re-upload). `existing[spec.key]` só alimenta o
    // shouldReuse e a preservação de cloudflare_url; não força reuse sozinho.
    const cached = existing[spec.key];
    // #11412: o target desta imagem — R2 ou KV — entra no reuse: entry de um
    // host diferente do atual é re-uploadada (ligar a flag migra o cache).
    const kvKey = kvKeyForSpec(editionDir, spec, localMd5);
    const specTarget: HostTarget = shouldUploadToR2(spec, kvKey, uploadToR2 !== null) ? "r2" : target;
    let reuse =
      skipExisting && !forceReupload && shouldReuseCachedUpload(cached, imagePath, specTarget, localMd5);
    // #1704 self-heal: pra cloudflare, a key cacheada precisa bater com a que
    // gravaríamos agora. Uma key legacy do É IA? COM hash (cacheada antes do
    // noCacheBust) passa no check de md5 mas aponta pra key errada → /vote 404.
    // Forçar re-upload nesse caso pra a key sem hash de fato cair no KV.
    if (reuse && cached?.file_id !== kvKey) {
      reuse = false;
    }
    if (reuse) continue;

    // #1584: md5 suffix no key cache-busts re-uploads.
    // #1704: imagens do É IA? (spec.noCacheBust) NÃO recebem o sufixo — o
    // Worker /vote monta a URL com convenção fixa sem hash; com sufixo dá 404.
    const key = kvKey;
    let url: string | null = null;
    let hostTarget: HostTarget = specTarget;
    if (specTarget === "r2") {
      try {
        url = await uploadToR2!(imagePath, key, mime);
      } catch (e) {
        // #11412: falha do R2 nunca deixa a edição sem a imagem — vai pro KV.
        warnings.push(`${spec.key} (${spec.filename}): upload pro R2 falhou (${(e as Error).message}) — enviada pro KV, como antes (#11412).`);
        hostTarget = target;
      }
    }
    if (url === null) url = await uploadToCloudflare(imagePath, key, cfConfig!);
    images[spec.key] = {
      file_id: key,
      url,
      mime_type: mime,
      filename: spec.filename,
      target: hostTarget,
      md5: localMd5,
      cloudflare_url: url,
    };
  }

  // #9795: chaves de slide do 4º post sem arquivo local (sobra de um render
  // com mais slides — `## um` reescrito mais curto) saem do cache; senão o
  // publish/preview seguiam montando o carrossel com slides que não existem.
  // Slots do carimbo atual (quando fresco) nunca são podados aqui (arquivo
  // atual sumido é o caso #5085, que já avisa e mantém).
  for (const key of staleUseMelhorImageKeys(images, editionDir, useMelhorSlots)) {
    delete images[key];
    warnings.push(`${key}: slide do 4º post sem arquivo local (render anterior com mais slides) — removido de 06-public-images.json (#9795).`);
  }

  writeFileSync(
    cachePath,
    JSON.stringify({ images }, null, 2) + "\n",
    "utf8",
  );

  // #12194: flag ligada e a edição inteira no KV (env ausente, PUT/HEAD
  // falhando em todas) — o fallback é seguro, mas sem isto a migração fica
  // inerte sem ninguém ver. Aviso + `warn` no run-log, que
  // `collect-edition-signals.ts` leva ao auto-reporter.
  const r2Coverage = summarizePublicImagesR2Coverage(images, r2FlagEnabled);
  if (r2Coverage.inert) {
    const message = publicImagesR2InertMessage(r2Coverage);
    warnings.push(message);
    const logRunEvent = opts.logRunEvent ?? (opts.uploaders ? undefined : (e: RunLogEvent) => void logEvent(e));
    const editionBase = basename(resolve(editionDir));
    logRunEvent?.({
      edition: /^\d{6}$/.test(editionBase) ? editionBase : null,
      stage: null,
      agent: "upload-images-public",
      level: "warn",
      message,
      details: { eligible: r2Coverage.eligible, r2: r2Coverage.r2, kv: r2Coverage.kv, kv_keys: r2Coverage.kvKeys, mode },
    });
  }

  for (const w of warnings) {
    console.warn(`⚠️  upload-images-public: ${w}`);
  }

  return {
    out_path: cachePath,
    images,
    warnings,
    r2_coverage: r2Coverage,
    ...(useMelhorCarousel && { use_melhor_carousel: useMelhorCarousel }),
  };
}
