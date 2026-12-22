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
 * O HTML novo perdeu algo que o HTML no ar tinha? Só compara o que o HTML
 * anterior de fato continha; HTML anterior sem imagens não exige imagens.
 */
export function previousHtmlRegressions(previousHtml: string, nextHtml: string): string[] {
  const problems: string[] = [];
  const lostImgs = kvImageUrls(previousHtml).filter((u) => !nextHtml.includes(u));
  if (lostImgs.length) problems.push(`HTML novo perdeu ${lostImgs.length} imagem(ns) que o HTML no ar tinha`);
  const lostVotes = voteLinks(previousHtml).filter((v) => !nextHtml.includes(v));
  if (lostVotes.length) problems.push(`HTML novo perdeu o link de voto do É IA? (${lostVotes.join(", ")})`);
  if (/acertaram/i.test(previousHtml) && !/acertaram/i.test(nextHtml)) {
    problems.push('HTML novo perdeu a linha "% acertaram" do É IA? anterior');
  }
  const before = relinkedEditionLinkCount(previousHtml);
  const after = relinkedEditionLinkCount(nextHtml);
  if (after < before) problems.push(`HTML novo tem ${after} link(s) para a edição diária; o HTML no ar tinha ${before} (relink falhou?)`);
  return problems;
}
