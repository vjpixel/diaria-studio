/**
 * scripts/lib/site-destaque-anchors.ts (#11003)
 *
 * Âncoras por destaque nas páginas de edição do site (`diar.ia.br/p/{slug}`):
 * `#d1`, `#d2`, `#d3` levam direto à manchete de cada destaque, em vez do
 * topo da edição. O consumidor de origem é o post semanal da Stack
 * (`circle-stack-render.ts`, #10904), mas vale para qualquer link
 * compartilhado para um destaque específico.
 *
 * ## Por que no site e não no e-mail
 *
 * A issue sugeria pôr o `id` em `renderHeadlineInner` (HTML do e-mail). O id
 * entra aqui, na montagem da página (`buildArchivePageHtml`), por três razões:
 *
 *   1. Cliente de e-mail ignora `id`; a página é o único lugar onde ele serve.
 *   2. A MESMA função cobre o backfill das páginas já publicadas — elas não
 *      passam de novo pelo render do e-mail, só pelo HTML que já está em disco.
 *   3. O HTML do e-mail não muda, então nenhum snapshot de e-mail se mexe.
 *
 * ## Como o destaque é reconhecido
 *
 * Pela manchete `<a class="headline" ...>`, com título direto no link ou
 * dentro de `<h2 ...>` (render atual). Os destaques saem na ordem D1, D2,
 * D3, então a N-ésima manchete é o destaque N. Os comentários do render
 * não servem: o HTML servido pelo Kit chega sem comentários. O acervo
 * também contém páginas sem a classe `headline`, que não são reconhecidas.
 *
 * Fora do formato reconhecido a página fica intocada, nunca com âncora
 * chutada: zero manchetes (acervo Beehiiv, formato antigo) ou mais de 3 (algo
 * que a regra de 2–3 destaques, #3369, diz que não existe).
 *
 * ## Modal
 *
 * Âncora sem o ajuste do modal faria o convite abrir na chegada (`#d2`/`#d3`
 * caem no meio ou no fim da página, além dos 50% do gatilho). O ajuste vive
 * em `edition-page-cta.ts` (`editionCtaScript`). Por isso o backfill só põe
 * âncora numa página cujo script do modal consegue trocar pelo atual
 * (`backfillDestaqueAnchors`): âncora com o script antigo é exatamente o
 * pop-up na chegada que a decisão de 07/09/2026 (#7576) proíbe.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { editionCtaScript } from "./edition-page-cta.ts";
import { externalizeInlineBlocks, SHARED_ASSETS_REL_DIR, SHARED_ASSETS_URL } from "./site-shared-assets.ts"; // #13995
import { stripHtmlBasic } from "./strip-html.ts";
import { escHtml } from "./html-escape.ts";

/**
 * Folga acima da manchete quando o navegador rola até a âncora. A barra de
 * navegação do site (`shared/site-nav.ts`) não é fixa, então não há nada a
 * compensar além de não colar o título na borda da tela.
 */
export const DESTAQUE_ANCHOR_SCROLL_MARGIN_PX = 16;

/** Máximo de destaques por edição (#3369). */
const MAX_DESTAQUES = 3;

/** `d1`, `d2`, `d3` — o fragmento que os links usam (`/p/{slug}#d2`). */
export function destaqueAnchorId(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > MAX_DESTAQUES) {
    throw new Error(`índice de destaque inválido: ${n} (esperado 1..${MAX_DESTAQUES})`);
  }
  return `d${n}`;
}

/** Manchete com h2 opcional: preserva o alvo h2 do render atual. */
const HEADLINE_RE = /<a\b([^>]*\bclass="headline"[^>]*)>(\s*)(?:<h2\b([^>]*)>)?/gi;

/** Qualquer elemento que já use um dos ids das âncoras. */
const ANCHOR_ID_PRESENT_RE = /\bid\s*=\s*["']d[1-3]["']/i;

/**
 * #13324: título dos destaques D2 e D3 (nessa ordem), lido do `<h2 id="d2">`
 * e do `<h2 id="d3">` que `injectDestaqueAnchors` grava na página. É a forma
 * estruturada dos títulos, sem separar a "linha fina" `"D2 | D3"` por `|`
 * (um título pode conter `|`). Texto plano: tags internas removidas e
 * entidades comuns decodificadas.
 *
 * Só o `<h2>` conta: a âncora no próprio `<a class="headline">` (render
 * antigo, sem h2) não tem um fim de título confiável. Lista vazia quando a
 * página não tem o h2 do D2; para no 1º destaque ausente (D3 sem D2 nunca
 * vira um bullet solto) e ignora título vazio.
 */
export function extractSecondaryDestaqueTitles(html: string): string[] {
  const titles: string[] = [];
  for (const n of [2, 3]) {
    const re = new RegExp(`<h2\\b[^>]*\\bid\\s*=\\s*["']${destaqueAnchorId(n)}["'][^>]*>([\\s\\S]*?)<\\/h2>`, "i");
    const m = re.exec(html);
    if (!m) break;
    const text = stripHtmlBasic(m[1]);
    if (!text) break;
    titles.push(text);
  }
  return titles;
}

/**
 * #13324: `<meta name="dek-item">`, uma por destaque secundário (D2, D3), na
 * ordem. Forma estruturada da linha fina que a home lê para mostrar os
 * títulos em bullets (`extractPageDekItems`, `site-home-page.ts`). A `<meta
 * name="dek">` (`"D2 | D3"`, #7921) continua na página, para compatibilidade.
 */
export const DEK_ITEM_META_NAME = "dek-item";

const DEK_ITEM_META_PRESENT_RE = new RegExp(`<meta\\s+name=["']${DEK_ITEM_META_NAME}["']`, "i");

/** A página já declara alguma `<meta name="dek-item">`? */
export function hasDekItemMetas(html: string): boolean {
  return DEK_ITEM_META_PRESENT_RE.test(html);
}

/** As `<meta name="dek-item">` dos títulos dados (`""` para lista vazia). */
export function renderDekItemMetas(titles: readonly string[]): string {
  return titles.map((t) => `<meta name="${DEK_ITEM_META_NAME}" content="${escHtml(t)}">`).join("");
}

/**
 * Backfill idempotente das `/p/` já publicadas: grava as `dek-item` a partir
 * dos `<h2 id="d2|d3">` da própria página, logo depois da `<meta name="dek">`
 * (ou do `</title>`, sem ela). Página que já tem `dek-item`, ou sem o h2 do
 * D2, volta igual.
 */
export function backfillDekItems(html: string): { html: string; changed: boolean } {
  if (hasDekItemMetas(html)) return { html, changed: false };
  const titles = extractSecondaryDestaqueTitles(html);
  if (titles.length === 0) return { html, changed: false };
  const metas = renderDekItemMetas(titles);
  const dekTag = /<meta\s+name=["']dek["'][^>]*>/i.exec(html);
  if (dekTag) {
    const at = dekTag.index + dekTag[0].length;
    return { html: html.slice(0, at) + metas + html.slice(at), changed: true };
  }
  if (!/<\/title>/i.test(html)) return { html, changed: false };
  return { html: html.replace(/<\/title>/i, (m) => `${m}${metas}`), changed: true };
}

/** A página já tem âncoras de destaque (ou algo usando os mesmos ids)? */
export function hasDestaqueAnchors(html: string): boolean {
  return ANCHOR_ID_PRESENT_RE.test(html);
}

/**
 * Pure: põe `id="dN"` (e a folga de rolagem) no `<h2>` de cada manchete,
 * ou no próprio `<a>` quando não há h2. Idempotente: página que já tem qualquer `id="d1|d2|d3"` volta
 * igual — nunca duplica id. Formato não reconhecido (0 ou mais de 3
 * manchetes) também volta igual.
 */
export function injectDestaqueAnchors(html: string): string {
  if (hasDestaqueAnchors(html)) return html;
  const count = [...html.matchAll(HEADLINE_RE)].length;
  if (count === 0 || count > MAX_DESTAQUES) return html;

  let n = 0;
  return html.replace(HEADLINE_RE, (_full, aAttrs: string, whitespace: string, h2Attrs: string | undefined) => {
    const attrs = h2Attrs ?? aAttrs;
    n += 1;
    const margin = `scroll-margin-top:${DESTAQUE_ANCHOR_SCROLL_MARGIN_PX}px;`;
    const styleRe = /\bstyle\s*=\s*"([^"]*)"/i;
    const withStyle = styleRe.test(attrs)
      ? attrs.replace(styleRe, (_m, css: string) => `style="${margin}${css}"`)
      : `${attrs} style="${margin}"`;
    return h2Attrs !== undefined
      ? `<a${aAttrs}>${whitespace}<h2 id="${destaqueAnchorId(n)}"${withStyle}>`
      : `<a id="${destaqueAnchorId(n)}"${withStyle}>${whitespace}`;
  });
}

/** Linha que só o script do modal (`editionCtaScript`) tem, em qualquer versão. */
const CTA_SCRIPT_MARKER = 'var modal = document.getElementById("diaria-cta-modal");';

/** Lê um arquivo de `/assets/comum` pelo nome; `undefined` se não existe. */
export type SharedAssetReader = (name: string) => string | undefined;

const readRepoSharedAsset: SharedAssetReader = (name) => {
  const file = join(resolve(import.meta.dirname, "..", ".."), SHARED_ASSETS_REL_DIR, name);
  return existsSync(file) ? readFileSync(file, "utf8") : undefined;
};

/**
 * #16907: localiza a referência ao script do modal já em arquivo comum, de
 * QUALQUER versão. O nome é o hash do conteúdo, então só o conteúdo diz qual
 * dos arquivos referenciados é o do modal.
 */
function findCtaScriptRef(html: string, readAsset: SharedAssetReader): { start: number; end: number } | undefined {
  const re = new RegExp(`<script src="${SHARED_ASSETS_URL}/([0-9a-f]+\\.js)"></script>`, "g");
  for (const m of html.matchAll(re)) {
    if (readAsset(m[1])?.includes(CTA_SCRIPT_MARKER)) return { start: m.index, end: m.index + m[0].length };
  }
  return undefined;
}

/**
 * Localiza o `<script>` do modal de assinatura (o de `editionCtaScript`) numa
 * página já renderizada. Reconhecido pela linha que só ele tem.
 */
function findCtaScriptBlock(html: string): { start: number; end: number } | undefined {
  const marker = CTA_SCRIPT_MARKER;
  const at = html.indexOf(marker);
  if (at < 0) return undefined;
  const start = html.lastIndexOf("<script>", at);
  const close = html.indexOf("</script>", at);
  if (start < 0 || close < 0) return undefined;
  // Nenhum outro `<script` entre a abertura achada e o marcador: senão a
  // abertura é de outro bloco e a troca cortaria HTML alheio.
  if (html.slice(start + "<script>".length, at).includes("<script")) return undefined;
  return { start, end: close + "</script>".length };
}

export interface DestaqueAnchorBackfillResult {
  html: string;
  changed: boolean;
  /** Por que a página ficou como estava, quando ficou. */
  skipped?: "sem-manchetes" | "sem-script-do-modal" | "ja-atualizada";
  /** Arquivos comuns que `html` passou a referenciar: gravar ANTES da página (`writeSharedAssets`). */
  assets?: Map<string, string>;
}

/**
 * Pure: backfill de uma página já publicada. Aplica as âncoras E troca o
 * script do modal pelo atual, juntos ou nenhum dos dois — âncora com o
 * script antigo abre o modal na chegada (ver docstring do módulo).
 *
 * Em página com o script em `/assets/comum` (#13995), a troca é da referência:
 * o arquivo antigo fica (outras páginas apontam para ele) e o novo volta em
 * `assets`. `readAsset` default lê a pasta commitada do repo.
 */
export function backfillDestaqueAnchors(
  html: string,
  readAsset: SharedAssetReader = readRepoSharedAsset,
): DestaqueAnchorBackfillResult {
  const anchored = injectDestaqueAnchors(html);
  const hasAnchors = hasDestaqueAnchors(anchored);
  if (!hasAnchors) return { html, changed: false, skipped: "sem-manchetes" };

  // #13995: página com o script em arquivo comum, na versão atual: só âncoras.
  const current = externalizeInlineBlocks(editionCtaScript());
  if (anchored.includes(current.html)) {
    return anchored === html
      ? { html, changed: false, skipped: "ja-atualizada" }
      : { html: anchored, changed: true };
  }

  const ref = findCtaScriptRef(anchored, readAsset);
  if (ref) {
    const swapped = anchored.slice(0, ref.start) + current.html + anchored.slice(ref.end);
    return { html: swapped, changed: true, assets: current.assets };
  }

  const block = findCtaScriptBlock(anchored);
  if (!block) return { html, changed: false, skipped: "sem-script-do-modal" };

  const out = anchored.slice(0, block.start) + editionCtaScript() + anchored.slice(block.end);
  if (out === html) return { html, changed: false, skipped: "ja-atualizada" };
  return { html: out, changed: true };
}
