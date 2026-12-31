#!/usr/bin/env node
/**
 * scripts/build-annual-page.ts (#7581)
 *
 * CLI: lê `data/annual/{slug}/draft.md`, gera o HTML público da retrospectiva
 * anual (`buildAnnualHtml`/`buildAnnualTeaserHtml`,
 * `scripts/lib/anual/build-annual-page.ts`) e imprime em stdout (ou grava em
 * `--out <path>`). Com `--push` (+ credenciais Cloudflare no env), grava no
 * KV `ARTICLES` do worker `anual` sob a chave `article:{slug}` (completo) e
 * `article:{slug}:teaser` (trecho) — mesmo padrão de
 * `scripts/build-article-page.ts` (#7580).
 *
 * Uso:
 *   npx tsx scripts/build-annual-page.ts --slug 2026-aniversario [--out path.html] [--push]
 *
 * Sem `--out` e sem `--push`: imprime o HTML completo em stdout (dry-run puro).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { annualPaths, themeIndexFromImageFilename } from "./lib/anual/annual-paths.ts";
import { tipoFromSlug } from "./lib/anual/annual-window.ts";
import { AnnualTeaserCutError, buildAnnualHtml, buildAnnualTeaserHtml } from "./lib/anual/build-annual-page.ts";
import { relinkAnnualEditionHtml } from "./lib/anual/annual-relink.ts";
import { filterPublicEditionsWithWarning, loadUnifiedEditionCache } from "./lib/shared/edition-cache-reader.ts";
import { RETROSPECTIVA_ANUAL_UTM_MEDIUM, RETROSPECTIVA_ANUAL_EDICOES_UTM_SOURCE } from "./lib/shared/utm-registry.ts";
import { uploadTextToWorkerKV } from "./lib/cloudflare-kv-upload.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { DIARIA_RETROSPECTIVA_URL } from "./lib/canonical-urls.ts";
import { readRetrospectivaNamespaceId } from "./lib/shared/retrospectiva-kv-namespaces.ts";
import { anualPathFromSlug, classifyRetrospectivaPath } from "./lib/shared/retrospectiva-path.ts";

const __dir = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dir, "..");

/** Namespace KV do binding `ARTICLES` do worker `anual` — lido do
 * `wrangler.toml`, a mesma fonte que `wrangler deploy` consome. Função (não
 * `const`), mesma disciplina de `articleKvNamespaceId` em
 * `build-article-page.ts` — só resolve no caminho que grava. */
export function annualKvNamespaceId(): string {
  return readRetrospectivaNamespaceId("ARTICLES");
}

/**
 * Chave do KV a partir do SLUG do repo (`2026-aniversario`, `2026-janeiro`).
 *
 * #7658: derivada do PATH público (`anualPathFromSlug` → `aniversario2026` /
 * `2026`), não mais do slug cru. Mesma função que o Worker usa pra classificar
 * a URL — divergir aqui grava numa chave que ele nunca lê.
 */
export function annualKvKey(slug: string): string {
  const path = anualPathFromSlug(slug);
  if (!path) {
    throw new Error(
      `slug "${slug}" não vira path de retrospectiva (esperado AAAA-janeiro ou AAAA-aniversario) — ` +
        "recusando gravar sob uma chave que o Worker não leria.",
    );
  }
  return `article:${path}`;
}

export function annualTeaserKvKey(slug: string): string {
  return `${annualKvKey(slug)}:teaser`;
}

/** Trava da página publicada e o `id` que a conferência no ar deve achar no trecho (#18119). */
export function annualGateCheck(slug: string): { gate: "apoio" | "cadastro"; marcador: string } {
  const apoio = classifyRetrospectivaPath(`/${anualPathFromSlug(slug)}`)?.gate === "apoio-mantenedor";
  return apoio
    ? { gate: "apoio", marcador: 'id="retrospectiva-paywall"' }
    : { gate: "cadastro", marcador: 'id="retrospectiva-signup"' };
}

export async function main(argv: string[] = process.argv.slice(2), rootDir: string = REPO_ROOT): Promise<void> {
  const args = parseCliArgs(argv);
  const log = (m: string) => process.stderr.write(`[build-annual-page] ${m}\n`);
  const slug = args.values.slug;
  if (!slug) {
    log("uso: --slug 2026-aniversario [--out path.html] [--push]");
    process.exitCode = 1;
    return;
  }

  const paths = annualPaths(slug, resolve(rootDir, "data/annual"));
  let draftMd: string;
  try {
    draftMd = readFileSync(paths.draft, "utf8");
  } catch (e) {
    log(`falha lendo ${paths.draft}: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  const tipo = tipoFromSlug(slug);
  const windowLabel = args.values["window-label"] ?? slug;

  const publicImages: Record<string, string> = (() => {
    try {
      return JSON.parse(readFileSync(paths.publicImages, "utf8"));
    } catch {
      return {};
    }
  })();
  const images: Record<number, string> = {};
  for (const [url, filename] of Object.entries(publicImages)) {
    const n = themeIndexFromImageFilename(String(filename));
    if (n !== null) images[n] = url;
  }

  const page = buildAnnualHtml(draftMd, { windowLabel, tipo, images });

  // #18127: mesmo relink do e-mail (`publish-annual-kit.ts`), com UTM de página.
  let relink = (html: string): string => html;
  try {
    const raw = JSON.parse(readFileSync(paths.rawDestaques, "utf8")) as {
      destaques?: { url?: string; edition?: string }[];
    };
    const posts = filterPublicEditionsWithWarning(
      loadUnifiedEditionCache({
        beehiivPostsDir: resolve(rootDir, "data/beehiiv-cache/posts"),
        kitBroadcastsDir: resolve(rootDir, "data/kit-cache/broadcasts"),
      }),
      "build-annual-page",
    );
    relink = (html) => {
      const r = relinkAnnualEditionHtml(
        html,
        raw.destaques ?? [],
        posts,
        `anual-${slug}`,
        RETROSPECTIVA_ANUAL_EDICOES_UTM_SOURCE,
        { medium: RETROSPECTIVA_ANUAL_UTM_MEDIUM },
      );
      log(`relink: ${r.relinked} link(s) reescrito(s) pra edição diária, ${r.naoMapeado} sem mapeamento.`);
      if (r.ambiguous.length > 0) {
        log(`aviso: URL em mais de uma edição, usada a 1ª: ${r.ambiguous.map((a) => a.url).join("; ")}`);
      }
      return r.html;
    };
  } catch (e) {
    log(`aviso: relink pulado (${(e as Error).message})`);
    // Página publicada vai ao ar na hora: não subir com os links da fonte.
    if (hasFlag(argv, "push")) {
      log("--push recusado: corrija o relink antes de publicar.");
      process.exitCode = 1;
      return;
    }
  }
  page.html = relink(page.html);

  const outPath = args.values.out;
  if (outPath) {
    writeFileSync(resolve(rootDir, outPath), page.html, "utf-8");
    log(`gravado em ${outPath} (${page.html.length} bytes)`);
  } else if (!hasFlag(argv, "push")) {
    process.stdout.write(page.html);
  }

  if (hasFlag(argv, "push")) {
    loadProjectEnv(rootDir);
    log(`--push: enviando ${annualKvKey(slug)} (${page.html.length} bytes) pro KV ARTICLES...`);
    await uploadTextToWorkerKV(page.html, annualKvKey(slug), {
      kvNamespaceId: annualKvNamespaceId(),
      contentType: "text/html; charset=utf-8",
    });
    // O TRECHO é secundário ao completo — falhar em cortá-lo (draft sem TEMA
    // 1 estruturado) não pode impedir a publicação do artigo completo, que é
    // o que quem passa no gate lê. Sem `:teaser` no KV o Worker cai no
    // paywall seco (ver workers/anual/src/render.ts).
    try {
      const trecho = buildAnnualTeaserHtml(draftMd, slug, { windowLabel, tipo, images });
      trecho.html = relink(trecho.html);
      log(
        `--push: enviando ${annualTeaserKvKey(slug)} (${trecho.html.length} bytes, ` +
          `${Math.round((trecho.html.length / page.html.length) * 100)}% do completo)...`,
      );
      await uploadTextToWorkerKV(trecho.html, annualTeaserKvKey(slug), {
        kvNamespaceId: annualKvNamespaceId(),
        contentType: "text/html; charset=utf-8",
      });
    } catch (e) {
      if (!(e instanceof AnnualTeaserCutError)) throw e;
      log(`AVISO: trecho NÃO publicado — ${e.message}. O completo foi publicado normalmente.`);
    }
    log(`push concluído. URL pública: ${DIARIA_RETROSPECTIVA_URL}/${anualPathFromSlug(slug)}`);
    const { gate, marcador } = annualGateCheck(slug);
    log(`trava: ${gate}. Conferir que a página sem credencial traz ${marcador}.`);
  } else if (!outPath) {
    log(`dry-run (default) — HTML gerado (${page.html.length} bytes), NENHUM push ao KV. Use --push para gravar.`);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "build-annual-page.ts", ["push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`build-annual-page: erro fatal: ${(e as Error).message}\n`);
    process.exitCode = 1;
  });
}
