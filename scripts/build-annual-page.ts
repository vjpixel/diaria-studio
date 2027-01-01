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
 *
 * `--push` é recusado (exit 1) com lint reprovado, relink degradado ou
 * `_internal/links-na-fonte.json` malformado (#18179) ou com URL ausente do
 * draft (#18188); sem ele, só avisa.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as parseCliArgs, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { annualPaths, themeIndexFromImageFilename } from "./lib/anual/annual-paths.ts";
import { tipoFromSlug } from "./lib/anual/annual-window.ts";
import { AnnualTeaserCutError, buildAnnualHtml, buildAnnualTeaserHtml } from "./lib/anual/build-annual-page.ts";
import {
  formatUndecidedDates,
  linksNaFonteForaDoDraft,
  loadLinksNaFonte,
  relinkAnnualEditionHtml,
  type RelinkDestaque,
} from "./lib/anual/annual-relink.ts";
import { makeSitePageUrlResolver } from "./lib/edition-page-url.ts";
import { lintAnnualDraft } from "./lint-annual-draft.ts";
import { editionsFromRawDestaques, loadWindowIntentionalErrors } from "./lib/intentional-error-scrub.ts";
import type { AnnualRenderOptions } from "./lib/anual/annual-render.ts";
import { filterPublicEditionsWithWarning, loadUnifiedEditionCache, type UnifiedCachedPost } from "./lib/shared/edition-cache-reader.ts";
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

/**
 * Completo e trecho já com o relink (#18127). Pura. `trecho` é `null` quando o
 * draft não permite cortar (`trechoErro` diz por quê).
 */
export function renderAnnualPages(
  draftMd: string,
  slug: string,
  opts: AnnualRenderOptions,
  relink: (html: string) => string,
): { completo: string; trecho: string | null; trechoErro: string | null } {
  const completo = relink(buildAnnualHtml(draftMd, opts).html);
  try {
    return { completo, trecho: relink(buildAnnualTeaserHtml(draftMd, slug, opts).html), trechoErro: null };
  } catch (e) {
    if (!(e instanceof AnnualTeaserCutError)) throw e;
    return { completo, trecho: null, trechoErro: e.message };
  }
}

/**
 * Motivos para recusar o `--push` por relink degradado que não lança (#18127).
 * Além de edição sem URL, recusa por proporção: links de matéria sem mapeamento
 * acima de 10% do total E mais de 3. Link do draft que já é `diar.ia.br/p/`
 * ou que está em `links-na-fonte.json` (`servico`, #18179) conta como resolvido.
 */
export function relinkPushBlockers(
  r: { relinked: number; naoMapeado: number; servico?: number; semUrlEdicao: number; edicoesSemUrl: string[] },
  destaquesCount: number,
  draftMd: string,
): string[] {
  if (destaquesCount === 0) return ["raw-destaques.json sem destaques: nenhum link seria reescrito"];
  const out: string[] = [];
  if (r.semUrlEdicao > 0) {
    out.push(
      `${r.semUrlEdicao} link(s) de destaque ficariam na fonte, edição sem URL pública ` +
        `(${r.edicoesSemUrl.join(", ")}): conferir data/beehiiv-cache e data/kit-cache, ` +
        `ou pôr o link https://diar.ia.br/p/{slug} direto no draft.md`,
    );
  }
  const jaResolvidos = draftMd.match(/\]\(https?:\/\/diar\.ia\.br\/p\//g)?.length ?? 0;
  const total = r.relinked + r.naoMapeado + (r.servico ?? 0) + jaResolvidos;
  if (r.naoMapeado > 3 && r.naoMapeado * 10 > total) {
    out.push(`${r.naoMapeado} de ${total} link(s) de matéria sem mapeamento (limite: 10% e mais de 3)`);
  }
  return out;
}

/**
 * Lê o draft, roda o lint e o relink, e devolve as páginas com os motivos que
 * recusam o `--push` (#18127, #18133). Só lê disco. `null` sem `draft.md`.
 */
export function prepareAnnualPages(
  slug: string,
  rootDir: string,
  log: (m: string) => void,
  windowLabelArg?: string,
): { pages: ReturnType<typeof renderAnnualPages>; blockers: string[] } | null {
  const paths = annualPaths(slug, resolve(rootDir, "data/annual"));
  let draftMd: string;
  try {
    draftMd = readFileSync(paths.draft, "utf8");
  } catch (e) {
    log(`falha lendo ${paths.draft}: ${(e as Error).message}`);
    return null;
  }

  const tipo = tipoFromSlug(slug);
  const windowLabel = windowLabelArg ?? slug;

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

  // Motivos para recusar o `--push`; sem ele viram só aviso (#18127, #18133).
  const blockers: string[] = [];

  // #18133: o draft pode ter mudado depois do gate. Seção desconhecida ou
  // proibida é descartada pelo render sem avisar; o lint é quem a acusa.
  const editions = editionsFromRawDestaques(paths.rawDestaques);
  const lint = lintAnnualDraft(draftMd, tipo, {
    intentionalErrors: loadWindowIntentionalErrors(resolve(rootDir, "data/editions"), editions),
  });
  for (const w of lint.warnings) log(`aviso: ${w}`);
  for (const e of lint.errors) log(`ERRO de lint: ${e}`);
  if (!lint.ok) blockers.push(`lint reprovado (${lint.errors.length} erro(s) acima)`);

  let linksNaFonte: string[] = [];
  try {
    linksNaFonte = loadLinksNaFonte(paths.linksNaFonte);
  } catch (e) {
    log(`ERRO: ${(e as Error).message}`);
    blockers.push("links-na-fonte.json malformado");
  }
  // #18188: URL listada errada deixaria o link certo ser trocado.
  const foraDoDraft = linksNaFonteForaDoDraft(linksNaFonte, draftMd);
  for (const u of foraDoDraft) log(`aviso: links-na-fonte.json: ${u} não aparece no draft.md`);
  if (foraDoDraft.length > 0) blockers.push(`links-na-fonte.json com ${foraDoDraft.length} URL(s) ausente(s) do draft.md`);

  // #18127: mesmo relink do e-mail (`publish-annual-kit.ts`), com UTM de página.
  let relink = (html: string): string => html;
  let destaques: RelinkDestaque[] | null = null;
  let posts: UnifiedCachedPost[] = [];
  try {
    const raw = JSON.parse(readFileSync(paths.rawDestaques, "utf8")) as { destaques?: RelinkDestaque[] };
    posts = filterPublicEditionsWithWarning(
      loadUnifiedEditionCache({
        beehiivPostsDir: resolve(rootDir, "data/beehiiv-cache/posts"),
        kitBroadcastsDir: resolve(rootDir, "data/kit-cache/broadcasts"),
      }),
      "build-annual-page",
    );
    destaques = raw.destaques ?? [];
  } catch (e) {
    log(`aviso: relink pulado (${(e as Error).message})`);
    blockers.push("relink pulado: a página sairia com os links da fonte");
  }
  if (destaques) {
    const found = destaques;
    const pageUrl = makeSitePageUrlResolver(rootDir, (m) => log(`aviso: registro da página ${m}`));
    let call = 0;
    relink = (html) => {
      const r = relinkAnnualEditionHtml(
        html,
        found,
        posts,
        `anual-${slug}`,
        RETROSPECTIVA_ANUAL_EDICOES_UTM_SOURCE,
        { medium: RETROSPECTIVA_ANUAL_UTM_MEDIUM, linksNaFonte },
        pageUrl,
      );
      // A 1ª chamada é o completo, que contém os links do trecho: avisa e decide só nela.
      if (call++ > 0) return r.html;
      log(`relink: ${r.relinked} link(s) reescrito(s) pra edição diária, ${r.naoMapeado} sem mapeamento.`);
      if (r.mantidos.length > 0) {
        log(`relink: ${r.mantidos.length} link(s) mantido(s) na fonte (links-na-fonte.json): ${r.mantidos.join(" ; ")}`);
      }
      if (r.retagged > 0) log(`relink: UTM do canal aplicado a ${r.retagged} link(s) de edição já prontos no draft.`);
      if (r.ambiguous.length > 0) {
        log(`aviso: URL em mais de uma edição, usada a 1ª: ${r.ambiguous.map((a) => a.url).join("; ")}`);
      }
      if (r.unmapped.length > 0) log(`aviso: links sem mapeamento (ficam na fonte): ${r.unmapped.join(" ; ")}`);
      const undecided = formatUndecidedDates(r.undecided);
      if (undecided) log(undecided);
      for (const b of relinkPushBlockers(r, found.length, draftMd)) {
        log(`aviso: ${b}`);
        blockers.push(b);
      }
      return r.html;
    };
  }

  const pages = renderAnnualPages(draftMd, slug, { windowLabel, tipo, images }, relink);
  return { pages, blockers };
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

  const push = hasFlag(argv, "push");
  const prepared = prepareAnnualPages(slug, rootDir, log, args.values["window-label"]);
  if (!prepared) {
    process.exitCode = 1;
    return;
  }
  const { pages, blockers } = prepared;
  const page = { html: pages.completo };

  if (push && blockers.length > 0) {
    log(`--push recusado, nada foi publicado: ${blockers.join("; ")}. Corrija e rode de novo.`);
    process.exitCode = 1;
    return;
  }

  const outPath = args.values.out;
  if (outPath) {
    writeFileSync(resolve(rootDir, outPath), page.html, "utf-8");
    log(`gravado em ${outPath} (${page.html.length} bytes)`);
  } else if (!push) {
    process.stdout.write(page.html);
  }

  if (push) {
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
    if (pages.trecho !== null) {
      log(
        `--push: enviando ${annualTeaserKvKey(slug)} (${pages.trecho.length} bytes, ` +
          `${Math.round((pages.trecho.length / page.html.length) * 100)}% do completo)...`,
      );
      await uploadTextToWorkerKV(pages.trecho, annualTeaserKvKey(slug), {
        kvNamespaceId: annualKvNamespaceId(),
        contentType: "text/html; charset=utf-8",
      });
    } else {
      log(`AVISO: trecho NÃO publicado — ${pages.trechoErro}. O completo foi publicado normalmente.`);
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
