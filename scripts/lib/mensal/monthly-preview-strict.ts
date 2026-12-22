/**
 * monthly-preview-strict.ts (#16161)
 *
 * Miolo puro do modo estrito (`--require-images`) de
 * `scripts/monthly-preview-cloudflare.ts`, usado só pela troca automática do
 * box de produto (#16109): ali o HTML re-renderizado vai para a base da
 * Clarice sem o editor revisar antes.
 *
 * Duas barreiras, que cobrem coisas diferentes:
 *
 * 1. Imagem ESPERADA que não subiu. "Esperada" = o que o preview de fato usa:
 *    o par É IA? completo no disco, cada `04-d{N}-2x1.jpg` que existe, e a
 *    imagem de livros só quando o draft tem `**LIVROS**` E o arquivo existe.
 *    Imagem ausente do disco nunca é erro (ciclo sem box de livros, sem par
 *    É IA?, destaque sem imagem): não foi esperada. Upload que lançou, ou que
 *    voltou sem URL pública sem lançar, é erro.
 * 2. Regressão contra o HTML que está no ar. O disco pode ter perdido o
 *    arquivo (sync parcial do Drive) e então a barreira 1 não esperaria a
 *    imagem; o HTML anterior diz o que o envio já tinha. O novo não pode
 *    perder imagem do KV, link de voto do É IA?, a linha "% acertaram" nem
 *    links relinkados para a edição diária.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { LIVROS_PROMO_FILENAME, resolveEiaImagePair } from "./monthly-image-upload.ts";

/** Nomes dos arquivos de envio gravados pelo preview em `_internal/`. */
export const PREVIEW_HTML_FILE = "cloudflare-preview.html";
export const PREVIEW_PUBLIC_IMAGES_FILE = "public-images.json";

export interface ExpectedImages {
  eia: boolean;
  destaques: number[];
  livros: boolean;
}

/** `**LIVROS**` sozinho na linha: mesmo teste que o preview usa para subir a imagem. */
export function draftHasLivrosBox(draft: string): boolean {
  return /^\**LIVROS\**\s*$/m.test(draft);
}

/** Pure por disco: o que o preview tentaria subir neste ciclo. */
export function expectedImages(monthlyDir: string, draft: string): ExpectedImages {
  return {
    eia: resolveEiaImagePair(monthlyDir) !== null,
    destaques: [1, 2, 3].filter((n) => existsSync(resolve(monthlyDir, `04-d${n}-2x1.jpg`))),
    livros: draftHasLivrosBox(draft) && existsSync(resolve(monthlyDir, LIVROS_PROMO_FILENAME)),
  };
}

/** URL pública utilizável: string http(s) não vazia (upload que "volta sem URL" não conta). */
export function isPublicImageUrl(u: unknown): u is string {
  return typeof u === "string" && /^https?:\/\/\S+$/.test(u);
}

export interface GotImages {
  eia: { a?: string; b?: string };
  destaqueImages: Record<number, string>;
  livrosImageUrl?: string;
}

/** Imagem esperada que não chegou (upload lançou ou voltou sem URL). */
export function strictImageProblems(expected: ExpectedImages, got: GotImages, uploadErrors: string[]): string[] {
  const problems: string[] = [...uploadErrors];
  if (expected.eia && !(isPublicImageUrl(got.eia.a) && isPublicImageUrl(got.eia.b))) {
    problems.push("imagens do É IA? (A/B) esperadas e sem URL pública");
  }
  for (const n of expected.destaques) {
    if (!isPublicImageUrl(got.destaqueImages[n])) problems.push(`imagem do destaque D${n} esperada e sem URL pública`);
  }
  if (expected.livros && !isPublicImageUrl(got.livrosImageUrl)) {
    problems.push("imagem do box de livros esperada e sem URL pública");
  }
  return problems;
}

/** URLs das imagens servidas pelo KV do poll (`/img/img-{edition}-...`) no HTML. */
export function kvImageUrls(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/https?:\/\/[^\s"'<>)]*\/img\/img-[^\s"'<>)]+/g)) out.add(m[0]);
  return [...out];
}

/** Links de voto do É IA? (`/vote/{edition}/{A|B}`). */
export function voteLinks(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/\/vote\/[\w-]+\/[AB]\b/g)) out.add(m[0]);
  return [...out];
}

/** Links para páginas de edição da diária (resultado do relink, #4048). */
export function relinkedEditionLinkCount(html: string): number {
  return (html.match(/href="https:\/\/diar\.ia\.br\/p\//g) ?? []).length;
}

/**
 * Box de produto que sai (no HTML no ar) e que entra (no HTML novo), #16169.
 * O que o box trouxe de imagem do KV e de link `/p/` não é conteúdo editorial:
 * trocar de box não pode reprovar por isso. Sem `previousBox` a comparação é a
 * de sempre (o caminho manual nunca recebe isto).
 */
export interface PreviousHtmlBoxes {
  /** Texto (markdown) do box que estava no draft que gerou o HTML no ar. */
  previousBox: string;
  /** Texto do box do draft novo; `null` = não achado (nada a descontar do lado novo). */
  nextBox?: string | null;
  /**
   * Passa um fragmento de `<a href>` pela mesma reescrita que o preview aplica
   * ao HTML (relink dos destaques e `diaria.beehiiv.com` para `diar.ia.br`),
   * para saber que links o box viraria no HTML no ar. Default: só normaliza o host.
   */
  relinkFragment?: (html: string) => string;
}

/** Chave de URL para comparar ocorrências: sem `utm_*`, sem hash, `&amp;` decodificado. */
export function urlKey(u: string): string {
  const raw = u.replace(/&amp;/g, "&");
  try {
    const x = new URL(raw);
    x.hash = "";
    for (const k of [...x.searchParams.keys()]) if (/^utm_/i.test(k)) x.searchParams.delete(k);
    return (x.host.replace(/^www\./, "") + x.pathname.replace(/\/+$/, "") + x.search).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

type Counts = Map<string, number>;
const bump = (m: Counts, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);

/** Ocorrências (não URLs distintas) de imagem do KV, por chave de URL. */
function kvImageCounts(text: string): Counts {
  const m: Counts = new Map();
  for (const x of text.matchAll(/https?:\/\/[^\s"'<>)]*\/img\/img-[^\s"'<>)]+/g)) bump(m, urlKey(x[0]));
  return m;
}

/** Ocorrências de `href` para a edição diária (`/p/`), por chave de URL. */
function editionLinkCounts(html: string): Counts {
  const m: Counts = new Map();
  for (const x of html.matchAll(/href="(https:\/\/diar\.ia\.br\/p\/[^"]*)"/g)) bump(m, urlKey(x[1]));
  return m;
}

/** Links (markdown, `href`) do texto de um box, na ordem em que aparecem. */
function boxLinkUrls(box: string): string[] {
  const out: string[] = [];
  for (const x of box.matchAll(/\]\(\s*<?(https?:\/\/[^\s)>]+)/g)) out.push(x[1]);
  for (const x of box.matchAll(/href="(https?:\/\/[^"]+)"/g)) out.push(x[1]);
  return out;
}

/** Links `/p/` que o box vira no HTML (depois do host canônico e do relink), por chave. */
function boxEditionLinkCounts(box: string, relinkFragment?: (html: string) => string): Counts {
  const urls = boxLinkUrls(box);
  if (urls.length === 0) return new Map();
  let frag = urls.map((u) => `<a href="${u.replace(/&/g, "&amp;")}">x</a>`).join("\n").replace(/https:\/\/diaria\.beehiiv\.com/g, "https://diar.ia.br");
  if (relinkFragment) {
    try {
      frag = relinkFragment(frag);
    } catch {
      // sem relink o HTML também não foi reescrito: a forma canônica acima vale
    }
  }
  return editionLinkCounts(frag);
}

/** Desconta do total o que o box contribuiu, limitado ao que o HTML de fato tem de cada URL. */
function editorialTotal(htmlCounts: Counts, boxCounts: Counts): number {
  let total = 0;
  for (const [k, n] of htmlCounts) total += n - Math.min(n, boxCounts.get(k) ?? 0);
  return total;
}

/**
 * O HTML novo perdeu algo que o HTML no ar tinha? Só compara o que o HTML
 * anterior de fato continha; HTML anterior sem imagens não exige imagens.
 *
 * Com `boxes` (#16169, só a troca automática do box), o que veio do corpo do
 * box antigo sai da conta do HTML no ar e o que veio do box novo sai da conta
 * do HTML novo. O desconto é por ocorrência e limitado ao que o HTML tem: uma
 * URL que o box usava E o conteúdo editorial também usava segue exigida lá, e
 * link `/p/` é descontado só na quantidade que o box tinha.
 */
export function previousHtmlRegressions(previousHtml: string, nextHtml: string, boxes?: PreviousHtmlBoxes): string[] {
  const problems: string[] = [];

  const prevImgs = kvImageCounts(previousHtml);
  const nextImgs = kvImageCounts(nextHtml);
  const boxOldImgs = boxes ? kvImageCounts(boxes.previousBox) : new Map<string, number>();
  const boxNewImgs = boxes?.nextBox ? kvImageCounts(boxes.nextBox) : new Map<string, number>();
  let lostImgs = 0;
  for (const [k, n] of prevImgs) {
    const editorialBefore = n - Math.min(n, boxOldImgs.get(k) ?? 0);
    if (editorialBefore <= 0) continue; // só o box antigo usava esta imagem
    const have = nextImgs.get(k) ?? 0;
    if (have - Math.min(have, boxNewImgs.get(k) ?? 0) <= 0) lostImgs++;
  }
  if (lostImgs) problems.push(`HTML novo perdeu ${lostImgs} imagem(ns) que o HTML no ar tinha`);

  const lostVotes = voteLinks(previousHtml).filter((v) => !nextHtml.includes(v));
  if (lostVotes.length) problems.push(`HTML novo perdeu o link de voto do É IA? (${lostVotes.join(", ")})`);
  if (/acertaram/i.test(previousHtml) && !/acertaram/i.test(nextHtml)) {
    problems.push('HTML novo perdeu a linha "% acertaram" do É IA? anterior');
  }

  const prevLinks = editionLinkCounts(previousHtml);
  const nextLinks = editionLinkCounts(nextHtml);
  const before = editorialTotal(prevLinks, boxes ? boxEditionLinkCounts(boxes.previousBox, boxes.relinkFragment) : new Map());
  const after = editorialTotal(nextLinks, boxes?.nextBox ? boxEditionLinkCounts(boxes.nextBox, boxes.relinkFragment) : new Map());
  if (after < before) problems.push(`HTML novo tem ${after} link(s) para a edição diária; o HTML no ar tinha ${before} (relink falhou?)`);
  return problems;
}
