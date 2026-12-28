/**
 * site-shared-assets.ts (#13995)
 *
 * Tira os blocos `<style>`/`<script>` inline de uma página de edição do site e
 * os troca por referência a `/assets/comum/{hash}.{css,js}`. O nome é o hash
 * do conteúdo: o arquivo é imutável (cache de 1 ano em `public/_headers`) e
 * NUNCA pode ser apagado enquanto uma página já publicada apontar para ele.
 * Vale para `git revert` do #16906: manter `public/assets/comum/`
 * (`test/site-assets-comum-refs-16907.test.ts` reprova quem apagar).
 *
 * A troca é no mesmo lugar do documento, então a ordem da cascata CSS e a
 * ordem de execução dos scripts não mudam. O `<script src>` sai sem
 * `async`/`defer` de propósito: qualquer um dos dois mudaria a ordem.
 *
 * Fica inline o que não é bloco comum: `<script>` com `src`, `type` de dados
 * (o JSON-LD, único por página) ou qualquer outro atributo.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomicIfChanged } from "./atomic-write.ts";

/** Caminho público (URL) da pasta dos arquivos comuns. */
export const SHARED_ASSETS_URL = "/assets/comum";
/** A mesma pasta, relativa à raiz do repo (forward-slash, vai em pathspec do git). */
export const SHARED_ASSETS_REL_DIR = `workers/site/public${SHARED_ASSETS_URL}`;

// O comentário entra na alternância para que `<style>` citado dentro de
// `<!-- -->` não seja extraído.
const BLOCK_RE = /<!--[\s\S]*?-->|<(style|script)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;

export function sharedAssetName(content: string, ext: "css" | "js"): string {
  return `${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16)}.${ext}`;
}

export interface ExternalizeResult {
  html: string;
  /** nome do arquivo → conteúdo (bytes do bloco, sem alteração). */
  assets: Map<string, string>;
}

/** Pura e idempotente: uma página já convertida volta igual, sem assets. */
export function externalizeInlineBlocks(html: string): ExternalizeResult {
  const assets = new Map<string, string>();
  const out = html.replace(BLOCK_RE, (full: string, tag?: string, attrs?: string, body?: string) => {
    if (!tag || attrs === undefined || !body?.trim()) return full;
    if (tag.toLowerCase() === "style") {
      // Só `type="text/css"` e `media` têm equivalente no <link>.
      let media = "";
      const rest = attrs
        .replace(/\s*\btype\s*=\s*(["'])text\/css\1/i, "")
        .replace(/\s*\bmedia\s*=\s*(["'])(.*?)\1/i, (m: string) => {
          media = ` ${m.trim()}`;
          return "";
        });
      if (rest.trim()) return full;
      const name = sharedAssetName(body, "css");
      assets.set(name, body);
      return `<link rel="stylesheet" href="${SHARED_ASSETS_URL}/${name}"${media}>`;
    }
    if (attrs.replace(/\s*\btype\s*=\s*(["'])text\/javascript\1/i, "").trim()) return full;
    const name = sharedAssetName(body, "js");
    assets.set(name, body);
    return `<script src="${SHARED_ASSETS_URL}/${name}"></script>`;
  });
  return { html: out, assets };
}

/** Grava em `{publicDir}/assets/comum/` o que ainda não existe com o mesmo conteúdo. */
export function writeSharedAssets(publicDir: string, assets: ReadonlyMap<string, string>): void {
  if (assets.size === 0) return;
  const dir = join(publicDir, ...SHARED_ASSETS_URL.split("/").filter(Boolean));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of assets) writeFileAtomicIfChanged(join(dir, name), content);
}
