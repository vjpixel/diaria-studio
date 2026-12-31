/**
 * carrossel-previa-embedded.ts (#18036) — módulo do `carrossel-rodizio.ts previa`:
 * grava `previa/previa-embedded.html`, o `index.html` com as imagens em data:
 * URI, para abrir como arquivo único por `file://` (app móvel do Antigravity).
 * Vídeo não é embutido: vira o quadro parado com aviso. Imagem ausente e item
 * fora da prévia aparecem como falha visível no HTML.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { mimeFor } from "./embed-images-base64.ts";
import { esc } from "./lib/social-card-4x5.ts";

export const EMBEDDED_PREVIEW = "previa-embedded.html";

/** Troca a introdução de `previa.html` (`data-intro`), que promete vídeo tocando. */
const EMBEDDED_INTRO = "<p>Arraste para o lado para ver os slides. Neste arquivo os vídeos não tocam: onde há vídeo aparece só o quadro parado.</p>";

export interface EmbeddedPreview {
  html: string;
  ausentes: string[];
  videos_fora: string[];
}

/** `dir` é a pasta da prévia: os `src`/`poster` do index.html são nomes relativos a ela. */
export function embedPreview(html: string, dir: string): EmbeddedPreview {
  const ausentes: string[] = [];
  const videos_fora: string[] = [];
  const attr = (tag: string, name: string) => tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];

  const image = (name: string | undefined, alt: string, style = ""): string => {
    const path = name ? join(dir, name) : "";
    if (!name || !existsSync(path)) {
      ausentes.push(name ?? "(sem nome)");
      return `<p role="alert"><strong>FALHA: imagem ${name ?? "(sem nome)"} não encontrada. Rode "previa" de novo antes de aprovar.</strong></p>`;
    }
    return `<img src="data:${mimeFor(name, undefined)};base64,${readFileSync(path).toString("base64")}" alt="${alt}"${style}>`;
  };

  const out = html.replace(/<p data-intro>[\s\S]*?<\/p>/, () => EMBEDDED_INTRO).replace(/<video\b[^>]*>\s*<\/video>|<img\b[^>]*>/g, (tag) => {
    if (tag.startsWith("<img")) {
      // O `style` impede que o CSS geral da prévia deforme a foto de referência; já vem escapado.
      const style = attr(tag, "style");
      return image(attr(tag, "src"), attr(tag, "alt") ?? "", style === undefined ? "" : ` style="${style}"`);
    }
    const src = attr(tag, "src") ?? "(sem nome)";
    videos_fora.push(src);
    const style = /\sclass="unico"/.test(tag) ? ' style="max-width:360px"' : "";
    return `${image(attr(tag, "poster"), attr(tag, "aria-label") ?? "", style)}<p><strong>O vídeo ${src} não toca neste arquivo</strong>: aqui aparece só o quadro parado.</p>`;
  });
  return { html: out, ausentes, videos_fora };
}

/** `fora`: itens que o `previa` não conseguiu montar; sem o aviso eles sumiriam em silêncio. */
export function writeEmbeddedPreview(dir: string, indexHtml: string, fora: readonly string[]) {
  const { html, ...report } = embedPreview(indexHtml, dir);
  const falhas = fora.map((f) => `<p role="alert"><strong>FALHA: fora da prévia: ${esc(f)}</strong></p>`).join("");
  const arquivo = join(dir, EMBEDDED_PREVIEW);
  writeFileSync(arquivo, html.replace("</h1>", () => `</h1>${falhas}`));
  return { arquivo, url: pathToFileURL(arquivo).href, ...report };
}

/**
 * Falha do arquivo embutido vira `embedded_falhou` no JSON do `previa`: o fluxo
 * do Claude Code não usa esse arquivo e não pode cair por causa dele (#18065).
 */
export function tryWriteEmbeddedPreview(dir: string, indexHtml: string, fora: readonly string[]) {
  try {
    return { embedded: writeEmbeddedPreview(dir, indexHtml, fora) };
  } catch (e) {
    let falha = `${EMBEDDED_PREVIEW} não foi gravado: ${(e as Error).message}`;
    // Arquivo antigo ou pela metade seria aberto como se fosse a prévia de agora.
    try {
      rmSync(join(dir, EMBEDDED_PREVIEW), { force: true });
    } catch (rmErr) {
      falha += `; e o arquivo anterior não foi apagado: ${(rmErr as Error).message}`;
    }
    console.warn(`[aviso] ${falha}`);
    return { embedded_falhou: falha };
  }
}
