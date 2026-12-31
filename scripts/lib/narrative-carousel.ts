/**
 * narrative-carousel.ts (#16273) — carrossel narrativo pintado.
 *
 * Módulo puro + leitura do manifesto: spec do editor, prompts do Codex e a
 * resolução do que o Instagram publica. A produção (Codex, OpenCV, R2) vive em
 * `scripts/carrossel-narrativo.ts`.
 *
 * O manifesto (`_internal/carrossel-narrativo.json`) é indexado pela URL da
 * NOTÍCIA, nunca por D1/D2/D3: trocar a ordem dos destaques depois de subir os
 * slides não pode pôr a história de um no post do outro.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalize } from "./url-utils.ts";
import type { WorkerQueuePayload } from "./worker-queue-client.ts";

export const NARRATIVE_MANIFEST = "_internal/carrossel-narrativo.json";
/** Slides ao todo, com o convite no fim (decisão do editor na #16273). */
export const NARRATIVE_MIN_SLIDES = 6;
export const NARRATIVE_MAX_SLIDES = 10;
/** Vídeo único, em segundos (iguais a CAPA, CARD e FECHO de `scripts/carrossel/video_unico.py`). */
export const VIDEO_SECONDS = { capa: 4, card: 6.5, convite: 4.5 } as const;
export const videoSeconds = (cenas: number): number => VIDEO_SECONDS.capa + (cenas - 1) * VIDEO_SECONDS.card + VIDEO_SECONDS.convite;
/**
 * Escolha editorial (#17599), não teto da API: o teto técnico do Reels é o do
 * publicador (`publishing.shorts.instagram_api_max_seconds_by_account`),
 * conferido em `scripts/carrossel-narrativo.ts`.
 */
export const VIDEO_MAX_SCENES = 5;

export interface NarrativeScene {
  titulo: string;
  texto: string;
  /** Quem aparece na cena, em inglês ("the WOMAN and the AUTOMATON"; "no character, only two hands"). */
  elenco: string;
  /** Descrição da cena e da ação, em inglês, para o gerador. */
  cena: string;
}
/**
 * `desenho` (carrossel ilustrado): uma pintura parada por cena. `video`: 16 pinturas por cena num
 * vídeo só. `animado` (um vídeo por slide) saiu do rodízio no #16669; continua legível.
 */
export type NarrativeFormat = "animado" | "video" | "desenho";
export interface NarrativeSpec {
  /** Ausente = `animado`. */
  formato?: NarrativeFormat;
  source_url: string;
  /** Personagens fixos (rosto, roupa, cores), em inglês: vai em todo prompt. */
  personagens: string;
  /** Imagem de referência dos personagens, relativa à pasta do carrossel. */
  referencia?: string;
  cenas: NarrativeScene[];
  /** #18009: figura pública que protagoniza a notícia e é retratada a partir de foto livre. */
  pessoa_publica?: PublicFigure;
}

export interface PublicFigure {
  /** Nome do artigo da Wikipedia. Fica fora de `personagens` e das cenas. */
  nome: string;
  /** Organizações ligadas a ela na notícia ("Meta; Scale AI"): o artigo da foto tem de citar uma. */
  organizacao: string;
  /** Rótulo dela em `personagens` (SPEAKER). */
  personagem: string;
  /** O elenco inteiro sem retrato dela (figura anônima ou símbolo no mesmo rótulo): vale sem foto ou com recusa. */
  sem_retrato: string;
}

export interface NarrativeMediaItem {
  type: "image" | "video";
  url: string;
}
export interface NarrativeManifestEntry {
  source_url: string;
  media: NarrativeMediaItem[];
  /** Os mesmos slides parados, na mesma ordem. */
  stills: string[];
  /** Formato `video`: sai como Reels. `media` e `stills` ficam com os slides parados. */
  video?: { url: string; cover: string };
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Valida a spec escrita à mão. Lança com todos os problemas de uma vez. */
export function parseNarrativeSpec(raw: unknown): NarrativeSpec {
  const s = (raw ?? {}) as Partial<NarrativeSpec>;
  const errors: string[] = [];
  if (!nonEmpty(s.source_url) || !/^https?:\/\//.test(s.source_url)) errors.push("source_url: URL da notícia do destaque");
  if (!nonEmpty(s.personagens)) errors.push("personagens: descrição fixa dos personagens, em inglês");
  if (s.referencia !== undefined && !nonEmpty(s.referencia)) errors.push("referencia: caminho de imagem");
  if (s.formato !== undefined && !["animado", "video", "desenho"].includes(s.formato)) errors.push('formato: "animado", "video" ou "desenho"');
  const cenas = Array.isArray(s.cenas) ? s.cenas : [];
  const total = cenas.length + 1; // + convite
  if (total < NARRATIVE_MIN_SLIDES || total > NARRATIVE_MAX_SLIDES) {
    errors.push(`cenas: ${cenas.length}; use de ${NARRATIVE_MIN_SLIDES - 1} a ${NARRATIVE_MAX_SLIDES - 1} (o convite é o último slide)`);
  }
  if (s.formato === "video" && cenas.length > VIDEO_MAX_SCENES) errors.push(`cenas: ${cenas.length}; no formato video use até ${VIDEO_MAX_SCENES} (escolha editorial)`);
  cenas.forEach((c, i) => {
    // A capa não mostra texto de apoio: vazio vale (#16773).
    for (const k of ["titulo", "texto", "elenco", "cena"] as const) if (!(i === 0 && k === "texto") && !nonEmpty(c?.[k])) errors.push(`cenas[${i + 1}].${k} vazio`);
  });
  // `null` é o roteirista dizendo que não há pessoa a retratar.
  const pessoa = s.pessoa_publica ?? undefined;
  if (pessoa !== undefined) errors.push(...publicFigureProblems(pessoa, s.personagens, cenas));
  if (errors.length) throw new Error(`spec inválida:\n- ${errors.join("\n- ")}`);
  // Capa sem `texto` vira "": o hash do slide e a validação do texto contam com a string.
  return { ...s, pessoa_publica: pessoa, cenas: cenas.map((c, i) => (i === 0 ? { ...c, texto: c.texto ?? "" } : c)) } as NarrativeSpec;
}

/** Partes de nome que não identificam ninguém. */
const PARTICLES = new Set(["da", "de", "do", "das", "dos", "van", "von", "der", "den", "del", "di", "la", "le", "al", "el", "bin", "ibn", "jr", "sr", "ii", "iii", "junior", "filho", "neto"]);
/** Prenomes que são palavra comum: sozinhos não bloqueiam (o nome completo e o sobrenome, sim). */
const COMMON_WORDS = new Set(["will", "may", "mark", "bill", "grace", "hope", "rich", "frank", "art"]);

/** Nome sem o desambiguador do título da Wikipedia ("(scientist)"). */
export const publicName = (nome: string) => nome.replace(/\s*\([^)]*\)/g, "").trim();

const unaccented = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "");
const word = (s: string, flags: string) => new RegExp(`(?<![\\p{L}])(?:${s})(?![\\p{L}])`, flags);
const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function namesPerson(nome: string, texts: string[]): boolean {
  const full = unaccented(publicName(nome));
  const parts = full.split(/[\s-]+/).map((p) => p.replace(/[.,]/g, "")).filter((p) => p.length > 1 && !PARTICLES.has(p.toLowerCase()));
  // Parte com a inicial maiúscula ou toda em caixa alta: "a cook" não é o Tim Cook.
  const distinct = parts.filter((p, i) => i === parts.length - 1 || !COMMON_WORDS.has(p.toLowerCase())).map((p) => `${escaped(p)}|${escaped(p.toUpperCase())}`);
  const patterns = [word(escaped(full), "iu"), ...(distinct.length ? [word(distinct.join("|"), "u")] : [])];
  return texts.some((t) => patterns.some((re) => re.test(unaccented(t))));
}

/** O nome vai à busca da foto e ao pedido com a foto anexa, nunca à descrição. */
function publicFigureProblems(p: Partial<PublicFigure>, personagens: unknown, cenas: NarrativeScene[]): string[] {
  if (!nonEmpty(p.nome) || !nonEmpty(p.organizacao) || !nonEmpty(p.personagem) || !nonEmpty(p.sem_retrato)) return ["pessoa_publica: nome, organizacao, personagem e sem_retrato"];
  const out: string[] = [];
  const tag = p.personagem;
  const labelled = word(escaped(tag), "u");
  if (!labelled.test(String(personagens)) || !labelled.test(p.sem_retrato)) out.push(`pessoa_publica.personagem: "${tag}" tem de aparecer em personagens e em sem_retrato`);
  const texts = [String(personagens), p.sem_retrato, ...cenas.flatMap((c) => [String(c?.cena), String(c?.elenco)])];
  if (namesPerson(p.nome, texts)) out.push("pessoa_publica.nome não pode aparecer em personagens, sem_retrato, elenco nem cena");
  return out;
}

/** A spec sem retrato: o elenco anônimo, e o rosto fora de cada cena em que ele aparece. */
export function anonymizeSpec(spec: NarrativeSpec): NarrativeSpec {
  const p = spec.pessoa_publica!;
  const hidden = `${p.personagem} is anonymous, never a portrait: face never visible, only seen from behind or as a silhouette in deep shadow`;
  const label = word(escaped(p.personagem), "iu");
  const cast = (s: string) => label.test(s);
  return {
    ...spec,
    pessoa_publica: undefined,
    personagens: `${p.sem_retrato}. ${hidden}, also on the reference sheet.`,
    cenas: spec.cenas.map((c) => (cast(c.elenco) || cast(c.cena) ? { ...c, elenco: `${c.elenco} (${hidden})`, cena: `${c.cena} ${hidden}.` } : c)),
  };
}

const NEVER = "No letters, digits or symbols, no swirling sky, no moon or stars. Do not draw or edit with code. Do not run commands, read files or copy the image: generating it is the whole task.";

/** A pintura ocupa a tela toda e o texto vai por cima: a parte de cima fica livre. */
const COMPOSICAO =
  "COMPOSITION OF EVERY PANEL: a headline will be laid over the top. Every figure, head and object stays inside the LOWER 56% of the panel; the UPPER 44% is only the natural continuation of the same background (wall, dark room, foliage in shadow), calm, dark and low in contrast, with no lamps, windows, faces, objects or bright spots there.";

/** Folha 4x4 com as 16 poses da cena. `hasReference`: a imagem dos personagens vai anexada. */
export function buildStoryboardPrompt(spec: NarrativeSpec, scene: NarrativeScene, hasReference: boolean): string {
  return [
    "Use the built-in image generation tool exactly once. Produce ONE portrait 4:5 image, at the highest resolution available: a storyboard sprite sheet for a feature film animated entirely in hand-painted oil on canvas, in the manner of Van Gogh, thick directional impasto, realistic expressive faces. It is a 4x4 grid of 16 equal portrait 4:5 panels, no gaps, no borders, no captions, read left to right, top to bottom. Fixed camera, same scale, setting, people and clothes in all panels. ONE continuous action that only moves forward in small even steps: nothing appears suddenly, nothing goes back.",
    `CHARACTERS${hasReference ? " (the attached image shows them exactly; keep their faces and clothes)" : ""}: ${spec.personagens}`,
    `CAST OF THIS SCENE: ONLY ${scene.elenco}. Nobody else from CHARACTERS appears in any panel, not even in the background: that list${hasReference ? " and the attached image are" : " is"} a costume reference, not the cast of this scene.`,
    `SCENE AND ACTION: ${scene.cena}`,
    COMPOSICAO,
    `The action is COMPLETE by panel 13. Panels 13, 14, 15 and 16 are the SAME still final pose: nothing moves any more. Leave clear space above the heads and at every edge: the outer 8% of each panel is cropped. ${NEVER}`,
  ].join("\n");
}

const PAINTED = "hand-painted oil on canvas, in the manner of Van Gogh, thick directional impasto, realistic expressive faces";

/** Folha de referência: cada personagem uma vez, para o rosto e a roupa não mudarem entre as cenas. */
export function buildCastPrompt(spec: NarrativeSpec, portrait?: Pick<PublicFigure, "nome" | "personagem">): string {
  return [
    `Use the built-in image generation tool exactly once. Produce ONE landscape 4:3 image: a character reference sheet, ${PAINTED}. Each character from CHARACTERS appears exactly once, side by side, full figure, facing the viewer, neutral pose, on a plain dark blue background.`,
    `CHARACTERS: ${spec.personagens}`,
    // #18009: a foto anexada é a única referência de rosto.
    ...(portrait
      ? [
          `The attached photo shows ${publicName(portrait.nome)}. Paint ${portrait.personagem} as a recognizable likeness of this real public person: same face shape, eyes, nose, mouth, hair, skin tone and apparent age. Use the photo only for face and hair: ignore its background, other people, clothes and pose; ${portrait.personagem} wears the clothes described in CHARACTERS. Dignified, neutral portrayal. It stays an oil painting, with visible impasto brushstrokes on the face too: never a photograph or a photorealistic rendering.`,
        ]
      : []),
    NEVER,
  ].join("\n");
}

/** Formato `desenho`: uma pintura só, já final, no momento que fecha a cena. */
export function buildStillPrompt(spec: NarrativeSpec, scene: NarrativeScene, hasReference: boolean): string {
  return [
    `Use the built-in image generation tool exactly once. Produce ONE portrait 4:5 image, at the highest resolution available: a single finished painting, ${PAINTED}, thick, clearly separated strokes that follow the form. One picture only: no grid, no panels, no borders, no captions.`,
    `CHARACTERS${hasReference ? " (the attached image shows them exactly; keep their faces and clothes)" : ""}: ${spec.personagens}`,
    `CAST OF THIS PICTURE: ONLY ${scene.elenco}. Nobody else from CHARACTERS appears, not even in the background: that list${hasReference ? " and the attached image are" : " is"} a costume reference, not the cast.`,
    `SCENE: ${scene.cena}`,
    COMPOSICAO,
    `If the scene describes an action, paint only its final moment. Leave clear space above the heads and at every edge: the outer 8% is cropped. ${NEVER}`,
  ].join("\n");
}

/** Repintura de uma guia 2x2: mesma pose, pinceladas novas. */
export const PAINT_PROMPT = [
  "Use the built-in image generation tool exactly once. The attached image is a 2x2 sheet with 4 consecutive film frames; it is the POSE GUIDE. Repaint the sheet as 4 finished frames of a feature film in which every single frame is a separate oil painting on canvas, in the manner of Van Gogh. Produce ONE portrait 4:5 image at the highest resolution available: the same 2x2 grid of 4 equal portrait panels, no gaps, no borders, no captions.",
  "Like rotoscoping: in each panel keep EXACTLY the pose, position, outline, scale, framing, faces, clothes, number of people, light and colors of the corresponding guide panel. Do not make the four panels more alike or more different in pose than the guide.",
  "What is new is the paint. Every panel is painted from scratch with its own fresh brushwork: thick, loaded, clearly separated impasto strokes, long and directional, following the form of faces, cloth, wood, stone and ground, with visible ridges and flecks of broken color. The strokes sit in different places in each panel, also in the still background, so that the paint seems alive when the frames play. Crisp, no smooth gradients, no blur, no photographic texture.",
  NEVER,
].join("\n");

function isHttps(u: unknown): u is string {
  return typeof u === "string" && /^https:\/\//.test(u);
}

/** Motivo de uma entrada do manifesto não poder ser publicada, ou `null`. */
export function manifestEntryProblem(e: Partial<NarrativeManifestEntry> | null | undefined): string | null {
  if (!e || !nonEmpty(e.source_url)) return "sem source_url";
  if (!Array.isArray(e.media) || !Array.isArray(e.stills)) return "sem media/stills";
  if (e.media.length < NARRATIVE_MIN_SLIDES || e.media.length > NARRATIVE_MAX_SLIDES) return `${e.media.length} slides`;
  if (e.stills.length !== e.media.length) return `${e.media.length} slides e ${e.stills.length} parados`;
  if (!e.media.every((m) => (m?.type === "image" || m?.type === "video") && isHttps(m.url)) || !e.stills.every(isHttps)) return "slide sem URL https";
  if (e.video !== undefined && (!isHttps(e.video?.url) || !isHttps(e.video?.cover))) return "vídeo sem URL https";
  return null;
}

/** Mídia do post na fila do Worker, conforme o formato. Reels não leva imagem: o Worker recusa os dois juntos (`validateReelsFields`). */
export function instagramQueueMedia(
  imageUrl: string,
  imageUrls: string[],
  narrative: NarrativeManifestEntry | null,
): Pick<WorkerQueuePayload, "image_url" | "image_urls" | "carousel_media" | "media_type" | "video_url" | "cover_url"> {
  if (narrative?.video) return { image_url: null, media_type: "REELS", video_url: narrative.video.url, cover_url: narrative.video.cover };
  return {
    image_url: imageUrl,
    // #6005 Parte B: omitido sem carrossel; com 2 a 10 URLs o Worker vai pelo `fireInstagramCarousel` (#4153).
    ...(imageUrls.length > 1 && { image_urls: imageUrls }),
    ...(narrative?.media.some((m) => m.type === "video") && { carousel_media: narrative.media }),
  };
}

/** Lê o manifesto. Ausente = `[]`; ilegível lança (o caller decide). */
export function readNarrativeManifest(editionDir: string): NarrativeManifestEntry[] {
  const path = resolve(editionDir, NARRATIVE_MANIFEST);
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (!Array.isArray(parsed)) throw new Error(`${NARRATIVE_MANIFEST}: esperado um array`);
  return parsed as NarrativeManifestEntry[];
}

/** URLs dos destaques aprovados, na ordem D1..D3. */
export function approvedUrls(editionDir: string): string[] {
  const approved = JSON.parse(readFileSync(resolve(editionDir, "_internal/01-approved.json"), "utf8")) as {
    highlights?: Array<{ url?: string; article?: { url?: string } }>;
  };
  return (approved.highlights ?? []).map((h) => canonicalize(h?.url ?? h?.article?.url ?? ""));
}

/**
 * Carrossel narrativo do destaque, ou `null` (sai o carrossel de sempre).
 * Tudo ou nada, e nunca derruba o canal: manifesto quebrado vira aviso.
 */
export function resolveNarrativeCarousel(
  editionDir: string,
  destaque: string,
  warn: (msg: string) => void = (m) => console.warn(m),
): NarrativeManifestEntry | null {
  const fallback = "sai o carrossel de sempre (#16273)";
  const n = /^d([1-3])$/.exec(destaque)?.[1];
  if (!n) return null;
  try {
    const entries = readNarrativeManifest(editionDir);
    if (entries.length === 0) return null;
    const urls = approvedUrls(editionDir);
    const same = (e: NarrativeManifestEntry) => canonicalize(e?.source_url ?? "");
    if (n === "1") {
      for (const e of entries) if (!urls.includes(same(e))) warn(`[carrossel-narrativo] ${e?.source_url} não é destaque desta edição: não sai (#16273)`);
    }
    const url = urls[Number(n) - 1];
    const entry = url ? entries.find((e) => same(e) === url) : undefined;
    if (!entry) return null;
    const problem = manifestEntryProblem(entry);
    if (problem) {
      warn(`[carrossel-narrativo] ${destaque}: ${problem} no manifesto — ${fallback}`);
      return null;
    }
    return entry;
  } catch (e) {
    warn(`[carrossel-narrativo] ${destaque}: ${(e as Error).message} — ${fallback}`);
    return null;
  }
}

/**
 * #16582: formato do carrossel que SAIU numa rede (`carousel_format` no registro).
 * `video_parado` = o destaque era de vídeo, o vídeo não subiu e saíram as imagens paradas.
 */
export const SOCIAL_CAROUSEL_FORMATS = ["atual", "desenho", "video", "video_parado"] as const;
export type SocialCarouselFormat = (typeof SOCIAL_CAROUSEL_FORMATS)[number];

export interface SocialCarousel {
  urls: string[] | null;
  /** `null` = sem carrossel (imagem única ou só texto). */
  format: "atual" | "desenho" | null;
}

/**
 * #16582: o convite da peça pintada é o card do Instagram ("link no perfil").
 * Nas outras redes o último slide é o do carrossel de sempre daquela rede, que
 * leva o CTA dela (#16031). Sem o carrossel de sempre, fica o da peça.
 */
export function withNetworkCta(stills: string[], normal: string[] | null): string[] {
  const cta = normal?.at(-1);
  return cta ? [...stills.slice(0, -1), cta] : stills;
}

/**
 * #16582: carrossel de uma rede que só recebe imagens (Facebook, Threads,
 * LinkedIn e as reservas do X e do TikTok). O carrossel ilustrado aprovado vence
 * o de sempre; destaque de vídeo (ou o antigo `animado`) fica com o de sempre.
 */
export function resolveSocialCarousel(
  editionDir: string,
  destaque: string,
  normal: string[] | null,
  warn?: (msg: string) => void,
): SocialCarousel {
  const e = resolveNarrativeCarousel(editionDir, destaque, warn);
  if (e && !e.video && e.media.every((m) => m.type === "image")) return { urls: withNetworkCta(e.stills, normal), format: "desenho" };
  return { urls: normal, format: normal ? "atual" : null };
}

/** #16582: vídeo único aprovado do destaque, com as pinturas paradas de reserva, ou `null`. */
export function resolveNarrativeVideo(
  editionDir: string,
  destaque: string,
  warn?: (msg: string) => void,
): { url: string; cover: string; stills: string[] } | null {
  const e = resolveNarrativeCarousel(editionDir, destaque, warn);
  return e?.video ? { url: e.video.url, cover: e.video.cover, stills: e.stills } : null;
}
