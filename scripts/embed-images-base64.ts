/**
 * embed-images-base64.ts
 *
 * Substitui URLs remotas de imagem (eia.diar.ia.br, #3904) por data: URIs
 * base64 num HTML já renderizado. Usado exclusivamente para o preview de
 * revisão do Stage 4 publicado via Claude Artifacts (#3214): Artifacts rodam
 * sob CSP estrita que bloqueia carregamento de imagem remota, então
 * newsletter-final.html/social-preview.html (com URLs reais) nunca renderizam
 * imagem dentro do preview — regressão silenciosa desde a migração #3214.
 *
 * NÃO usar para o HTML de produção (o que o Stage 5 sobe pro Beehiiv/Worker):
 * esse precisa manter URLs reais — e-mail com imagem embutida em base64 fica
 * gigante e a maioria dos clientes de e-mail não renderiza data: URI de
 * qualquer forma. Este script gera um arquivo SEPARADO, só para o preview.
 *
 * Uso:
 *   npx tsx scripts/embed-images-base64.ts \
 *     --html <input.html> \
 *     --images <06-public-images.json> \
 *     --edition-dir <data/editions/AAMMDD/> \
 *     --out <output.html> --require-all-embedded
 *
 * Resolve cada `img.url` de 06-public-images.json pelo `img.filename`
 * correspondente no disco (raiz da edição), lê os bytes localmente — não
 * depende da URL remota estar acessível. Lista src HTTP(S) restantes em
 * remaining_remote; --require-all-embedded faz esses resíduos saírem com exit 1.
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { resolve, dirname, join, extname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { adicionarPerguntaNaPrevia, lerPerguntaFrequencia } from "./lib/pergunta-frequencia-previa.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "embed-images-base64.ts"); // #17821

interface PublicImage {
  url: string;
  mime_type?: string;
  filename: string;
}

interface PublicImagesFile {
  images?: Record<string, PublicImage>;
}

const EXT_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function mimeFor(filename: string, declared: string | undefined): string {
  if (declared) return declared;
  return EXT_MIME[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

const SITE_ICON_PREFIX = "https://diar.ia.br/icons/";
const SITE_ICON_URL_RE = /https:\/\/diar\.ia\.br\/icons\/[A-Za-z0-9_\-./]+\.(?:png|jpe?g|gif|webp)/g;

export interface EmbedResult {
  html: string;
  embedded: string[];
  missing: string[];
  remaining_remote: string[];
}

/**
 * Pure: substitui cada `img.url` presente no HTML por um data: URI lendo o
 * arquivo local `editionDir/img.filename`. Imagem sem arquivo local vira
 * `missing` e a URL remota é mantida (fail-open — melhor preview parcial que
 * abortar tudo).
 */
export function embedImagesAsDataUri(
  html: string,
  images: Record<string, PublicImage>,
  editionDir: string,
  siteAssetsDir?: string,
): EmbedResult {
  const embedded: string[] = [];
  const missing: string[] = [];
  let result = html;

  for (const img of Object.values(images)) {
    if (!img.url || !img.filename) continue;
    if (!result.includes(img.url)) continue; // essa imagem não aparece neste HTML

    const localPath = join(editionDir, img.filename);
    if (!existsSync(localPath)) {
      missing.push(img.filename);
      continue;
    }

    const bytes = readFileSync(localPath);
    const dataUri = `data:${mimeFor(img.filename, img.mime_type)};base64,${bytes.toString("base64")}`;
    result = result.split(img.url).join(dataUri);
    embedded.push(img.filename);
  }

  if (siteAssetsDir) {
    // Ícones do rodapé ("Siga a diar.ia.br:") ficam em https://diar.ia.br/icons/...,
    // fora de 06-public-images.json — sem isto o preview (CSP do Artifact, offline)
    // mostra imagem quebrada.
    const iconUrls = new Set(result.match(SITE_ICON_URL_RE) ?? []);
    for (const url of iconUrls) {
      const rel = url.slice(SITE_ICON_PREFIX.length);
      const localPath = join(siteAssetsDir, "icons", rel);
      if (!existsSync(localPath)) {
        missing.push(`icons/${rel}`);
        continue;
      }
      const bytes = readFileSync(localPath);
      const dataUri = `data:${mimeFor(rel, undefined)};base64,${bytes.toString("base64")}`;
      result = result.split(url).join(dataUri);
      embedded.push(`icons/${rel}`);
    }
  }

  // Inspeciona o HTML final: URLs antigas podem não existir mais no JSON.
  const remaining_remote = [...new Set(
    [...result.matchAll(/<img\b[^>]*?\ssrc\s*=\s*(?:"(https?:\/\/[^"]*)"|'(https?:\/\/[^']*)'|(https?:\/\/[^\s>]+))/gi)]
      .map((match) => match[1] ?? match[2] ?? match[3]),
  )];
  return { html: result, embedded, missing, remaining_remote };
}

function main(): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const { values: args, flags } = parseArgs(process.argv.slice(2));
  const htmlArg = args.html;
  const imagesArg = args.images;
  const editionDirArg = args["edition-dir"];
  const outArg = args.out;

  if (!htmlArg || !imagesArg || !editionDirArg || !outArg) {
    console.error(
      "Uso: embed-images-base64.ts --html <input.html> --images <06-public-images.json> " +
        "--edition-dir <data/editions/AAMMDD/> --out <output.html> [--require-all-embedded]",
    );
    process.exit(1);
  }

  const htmlPath = resolve(ROOT, htmlArg);
  const imagesPath = resolve(ROOT, imagesArg);
  const editionDir = resolve(ROOT, editionDirArg);
  const outPath = resolve(ROOT, outArg);

  let html = readFileSync(htmlPath, "utf8");
  // #16537: só a prévia da newsletter diária ganha a pergunta de frequência.
  const edition = basename(editionDir);
  if (basename(htmlPath) === "newsletter-final.html" && /^\d{6}$/.test(edition)) {
    html = adicionarPerguntaNaPrevia(html, edition, lerPerguntaFrequencia());
  }
  const imagesFile = JSON.parse(readFileSync(imagesPath, "utf8")) as PublicImagesFile;

  const result = embedImagesAsDataUri(
    html,
    imagesFile.images ?? {},
    editionDir,
    join(ROOT, "workers", "site", "public"),
  );

  writeFileSync(outPath, result.html, "utf8");

  console.log(
    JSON.stringify(
      {
        out_path: outPath,
        embedded: result.embedded,
        missing: result.missing,
        remaining_remote: result.remaining_remote,
      },
      null,
      2,
    ),
  );

  if (result.remaining_remote.length > 0) {
    console.error(
      `⚠️  ${result.remaining_remote.length} imagem(ns) com src remoto: ${result.remaining_remote.join(", ")}. Re-renderize o HTML com o 06-public-images.json atual antes de embutir novamente.`,
    );
    if (flags.has("require-all-embedded")) process.exitCode = 1;
  }

  if (result.missing.length > 0) {
    console.error(
      `⚠️  ${result.missing.length} imagem(ns) sem arquivo local: ${result.missing.join(", ")}`,
    );
    // code-review low (#3370): sinaliza falha parcial via exit code — sem isso,
    // um caller que só checa exit code (como substitute-image-urls.ts faz pra
    // placeholders não-resolvidas) não percebe imagem faltante e o Artifact
    // publicado carrega URL remota quebrada pra aquela imagem, sem sinal de erro.
    process.exitCode = 1;
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
