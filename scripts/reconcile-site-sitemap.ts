/**
 * scripts/reconcile-site-sitemap.ts (#7578)
 *
 * Garante que toda página em `workers/site/public/p/` tenha entrada em
 * `workers/site/public/sitemap.xml`. Miolo puro (e o porquê do invariante)
 * em `scripts/lib/site-sitemap-orphans.ts`; aqui só a CLI.
 *
 * Desde o #10509 cobre também toda landing pública fora de `/p/` (todo
 * `public/**\/index.html`: home, `/produto/…`, `/guia/…`, `/evento/…`),
 * menos o que `SITEMAP_EXCLUDED_PATHS` nomeia ou a página marca `noindex`.
 * `--public-dir` aponta a raiz da varredura; sem ele, a varredura só roda
 * quando `--sitemap` é o default.
 *
 * ## Por que este script existe, se já havia dois caminhos que mexem no sitemap
 *
 * Os dois cobrem casos disjuntos e nenhum cobre o buraco entre eles:
 *
 *   1. `gen-archive-pages.ts` — regenera o acervo INTEIRO a partir do cache
 *      Beehiiv (`data/beehiiv-cache/posts/`), sitemap junto.
 *   2. `publish-edition-site-page.ts --sitemap` — publica UMA edição nova e
 *      acrescenta só a entrada dela (`addSitemapEntry`, aditivo e idempotente).
 *
 * Página escrita fora desses dois caminhos — ou por um deles numa execução
 * que falhou depois de escrever e antes de commitar — fica órfã, e órfã é
 * invisível no buscador E em `arquivo.diar.ia.br` ao mesmo tempo. Medido em
 * 07/09/2026: 259 páginas locais, 254 no sitemap, **5 órfãs**, a mais antiga
 * de 28/08.
 *
 * ## A armadilha: `gen-archive-pages.ts` APAGA página que não conhece
 *
 * `gen-archive-pages.ts` faz `rmSync(outDir)` no `public/p/` inteiro e depois
 * reescreve só o que está na fonte dele — o cache Beehiiv (o caminho Kit
 * depende de `data/kit-cache/broadcasts/` populado, ver docstring de
 * `gen-archive-pages.ts`). Desde 04/09/2026 (envio Kit, #7388; só Kit desde o
 * #11225) as edições novas não passam mais pela Beehiiv.
 *
 * Ou seja: rodá-lo **apagaria do DISCO** as páginas publicadas pelo Kit, não
 * só as tiraria do sitemap. **Este script NÃO recupera isso** — ele só
 * reconcilia o sitemap a partir de páginas que existem; recuperar exige
 * re-rodar `publish-edition-site-page.ts` slug por slug.
 *
 * Por isso o #7578 fechou o buraco na origem: `gen-archive-pages.ts` agora
 * RECUSA rodar (exit 2, `WouldDeleteUnknownPagesError`) quando encontraria
 * página que não reproduziria, e só apaga com `--allow-prune` explícito.
 * Este script continua sendo o passo aditivo que garante o sitemap; os dois
 * resolvem problemas diferentes e nenhum substitui o outro.
 *
 * ## Modos
 *
 *   --check   não escreve; sai 2 se houver órfã. É o modo do alarme e do CI.
 *   (padrão)  acrescenta as entradas faltantes e reescreve o sitemap.
 *
 * `--check` compara só CONJUNTOS (página existe ⇒ `<loc>` existe), então não
 * depende de `data/` nem do cache Beehiiv — roda em clone fresco e em CI.
 * O modo de escrita usa `data/` apenas para o `<lastmod>`, e degrada para
 * "entrada sem data" quando ele não está disponível.
 *
 * Uso:
 *   npx tsx scripts/reconcile-site-sitemap.ts
 *   npx tsx scripts/reconcile-site-sitemap.ts --check
 *   npx tsx scripts/reconcile-site-sitemap.ts --pages-dir ... --sitemap ...
 *
 * Exit codes:
 *   0 — sitemap já cobria tudo, ou passou a cobrir (modo escrita)
 *   1 — uso inválido, ou artefato ausente
 *   2 — `--check`: há página órfã (nomeadas na saída)
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getStringArg, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { addSitemapEntry, archiveUrlForSlug } from "./lib/site-archive-pages.ts";
import { ARCHIVE_CARD_LIMIT, HOME_VIDEO_LIMIT, buildHomeFeed, buildIndexHtml, buildVideoFeed } from "./lib/site-home-page.ts";
import {
  DEFAULT_PAGES_DIR,
  DEFAULT_PUBLIC_DIR,
  DEFAULT_SITEMAP,
  buildSlugDateMap,
  findLandingOrphanPaths,
  findOrphanSlugs,
  listPageSlugs,
  locForPublicPath,
  slugsInSitemap,
} from "./lib/site-sitemap-orphans.ts";
refuseDryRunEntrypoint(import.meta.url, "reconcile-site-sitemap.ts"); // #17821

/**
 * #14128: valores via `getStringArg` (`cli-args.ts`). Antes, o
 * `argv[indexOf(flag) + 1]` lia a flag seguinte como valor: `--sitemap --check`
 * virava sitemap `"--check"`, e `--home --check` mandava escrever a home num
 * arquivo chamado `--check`. Flag de valor sem valor (fim do argv, seguida de
 * outra flag, ou vazia) agora lança, e `main` sai 1 com a mensagem.
 */
export function parseReconcileArgs(argv: string[]) {
  const get = (flag: string, fallback: string) => getStringArg(argv, flag) ?? fallback;
  const sitemapPath = get("sitemap", DEFAULT_SITEMAP);
  const publicDirArg = getStringArg(argv, "public-dir");
  return {
    check: argv.includes("--check"),
    pagesDir: get("pages-dir", DEFAULT_PAGES_DIR),
    sitemapPath,
    // A home DERIVA do sitemap — mora no mesmo diretório. Usar um caminho fixo
    // aqui fazia `--sitemap /tmp/x.xml` regenerar mesmo assim
    // `workers/site/public/index.html`, ou seja: apontar o script pra outro
    // lugar sobrescrevia a home de PRODUÇÃO. Foi o que os testes desta PR
    // fizeram (a home passou a listar os slugs de fixture "a" e "b"), e o guard
    // do #6375 pegou. Um `--home` explícito continua vencendo.
    homePath: get("home", join(dirname(sitemapPath), "index.html")),
    // #10509: raiz da varredura de landings fora de `/p/`. Só tem default
    // quando o sitemap também é o default — `--sitemap` apontado pra outro
    // lugar sem `--public-dir` desliga a varredura, em vez de comparar um
    // sitemap de fixture com as landings de PRODUÇÃO (mesma armadilha do
    // `--home` logo acima).
    publicDir: publicDirArg !== undefined
      ? publicDirArg
      : sitemapPath === DEFAULT_SITEMAP
        ? DEFAULT_PUBLIC_DIR
        : null,
  };
}

export function main(argv = process.argv.slice(2)): number {
  let parsed: ReturnType<typeof parseReconcileArgs>;
  try {
    parsed = parseReconcileArgs(argv);
  } catch (e) {
    console.error(`[reconcile-site-sitemap] ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  const { check, pagesDir, sitemapPath, homePath, publicDir } = parsed;

  if (!existsSync(sitemapPath)) {
    console.error(`[reconcile-site-sitemap] sitemap ausente: ${sitemapPath}`);
    return 1;
  }
  const pageSlugs = listPageSlugs(pagesDir);
  if (pageSlugs.length === 0) {
    console.error(`[reconcile-site-sitemap] nenhuma página em ${pagesDir} — nada a reconciliar`);
    return 1;
  }

  const xml = readFileSync(sitemapPath, "utf8");
  const orphans = findOrphanSlugs(pageSlugs, xml);
  // #10509: landings fora de `/p/` (home, /produto, /guia, /evento, …).
  const landingOrphans = publicDir ? findLandingOrphanPaths(publicDir, xml) : [];

  console.log(
    `[reconcile-site-sitemap] páginas=${pageSlugs.length} no sitemap=${slugsInSitemap(xml).size} órfãs=${orphans.length}` +
      (publicDir ? ` landings órfãs=${landingOrphans.length}` : " (varredura de landings desligada: --sitemap sem --public-dir)"),
  );
  if (orphans.length === 0 && landingOrphans.length === 0) return 0;
  for (const slug of orphans) console.log(`  órfã: ${slug}`);
  for (const p of landingOrphans) console.log(`  landing órfã: ${p}`);

  if (check) {
    console.error(
      `[reconcile-site-sitemap] ${orphans.length + landingOrphans.length} página(s) fora do sitemap — invisíveis para buscador ` +
        `(e, as de /p/, para arquivo.diar.ia.br). Corrigir: 'npx tsx scripts/reconcile-site-sitemap.ts' ` +
        `— ou, se a landing não deve ser indexada, nomeá-la em SITEMAP_EXCLUDED_PATHS (scripts/lib/site-sitemap-orphans.ts).`,
    );
    return 2;
  }

  // `addSitemapEntry` insere via `.replace("</urlset>", …)`, que num XML sem
  // essa tag devolve a string intacta — no-op SILENCIOSO. Checar antes para
  // que a causa apareça nomeada, em vez de virar "0 entradas" inexplicável.
  if (!xml.includes("</urlset>")) {
    console.error(
      `[reconcile-site-sitemap] ${sitemapPath} não tem a tag de fechamento </urlset> — ` +
        `nenhuma entrada pode ser inserida. Corrigir o arquivo antes de reconciliar.`,
    );
    return 1;
  }

  const { map: dates, corrupt } = buildSlugDateMap();
  // "sem data" tem duas causas opostas (data/ ausente vs. cache ilegível) e
  // colapsá-las esconderia corrupção sistêmica — por isso reporta separado.
  for (const c of corrupt) console.warn(`[reconcile-site-sitemap] cache ilegível, ignorado: ${c}`);

  let next = xml;
  let semData = 0;
  for (const slug of orphans) {
    const lastmod = dates.get(slug);
    if (!lastmod) semData += 1;
    next = addSitemapEntry(next, { loc: archiveUrlForSlug(slug), lastmod });
  }
  // Landings entram sem `<lastmod>` — não há fonte de data de conteúdo pra
  // elas (o `lastmod` é opcional no protocolo) e, por não terem slug de
  // edição, ficam fora do feed da home (`KNOWN_STATIC_SITEMAP_PATHS`).
  for (const p of landingOrphans) next = addSitemapEntry(next, { loc: locForPublicPath(p) });
  writeFileSync(sitemapPath, next, "utf8");

  // VERIFICA O PRÓPRIO CONSERTO antes de reportar sucesso. Contar chamadas a
  // `addSitemapEntry` não prova que houve inserção; sem esta releitura, um
  // no-op devolveria exit 0 com "N entradas acrescentadas" e mandaria o editor
  // de volta ao gate achando que resolveu — que é exatamente a classe de falha
  // silenciosa que este script existe para acabar, reintroduzida no corretor.
  const relido = readFileSync(sitemapPath, "utf8");
  const restantes = [
    ...findOrphanSlugs(pageSlugs, relido),
    ...(publicDir ? findLandingOrphanPaths(publicDir, relido) : []),
  ];
  if (restantes.length > 0) {
    console.error(
      `[reconcile-site-sitemap] a escrita não resolveu ${restantes.length} órfã(s): ` +
        `${restantes.join(", ")}. O sitemap foi gravado, mas segue incompleto — NÃO tratar como corrigido.`,
    );
    return 1;
  }

  // #10509: só landings entraram — elas nunca entram no feed da home
  // (`KNOWN_STATIC_SITEMAP_PATHS`), então regenerar a home aqui só traria
  // ruído (a eleição do hero depende do relógio, #7686) sem nada novo.
  if (orphans.length === 0) {
    console.log(
      `[reconcile-site-sitemap] ${landingOrphans.length} landing(s) acrescentada(s), 0 órfãs restantes; ` +
        `home não regenerada (nenhuma edição nova no sitemap)`,
    );
    return 0;
  }

  // A home (`index.html`) é DERIVADA do sitemap + das páginas
  // (`buildHomeFeed`), então acrescentar entrada sem regenerá-la deixa
  // `diar.ia.br/` mostrando uma edição antiga — o mesmo tipo de defasagem
  // que este script existe para acabar, uma superfície acima. É a mesma
  // regeneração que `publish-edition-site-page.ts --sitemap` já faz por
  // edição; aqui ela fecha o caso do backfill em lote. Idempotente e barata:
  // só lê arquivos que já estão em disco.
  const readPageHtml = (slug: string): string | null => {
    const f = join(pagesDir, slug, "index.html");
    return existsSync(f) ? readFileSync(f, "utf8") : null;
  };
  // #8360: no diff do sitemap a mudança parece "só reordenação", mas é ela
  // que decide qual edição a home elege — foi assim que o #8358 trocou o
  // hero de 18/09 por 03/09 sem nenhum aviso. Nomear a troca explicitamente.
  const heroAntes = buildHomeFeed(xml, readPageHtml, ARCHIVE_CARD_LIMIT + 1)[0]?.slug ?? null;
  const feed = buildHomeFeed(next, readPageHtml, ARCHIVE_CARD_LIMIT + 1);
  if (feed[0] && feed[0].date == null) {
    // Fail-safe: hero eleito sem NENHUMA data (nem `<lastmod>`, nem data na
    // página — o empate total cai no desempate lexicográfico por `<loc>`).
    // Substituir a home existente por essa eleição seria trocar uma edição
    // real por um guess alfabético; a home fica intacta e o próximo rodar
    // com `data/` montada dataria as entradas e regeneraria de verdade.
    console.error(
      `[reconcile-site-sitemap] home NÃO regenerada: nenhuma entrada tem data (nem <lastmod> nem data na página) — ` +
        `a eleição do hero degradaria para ordem alfabética. Re-rodar com data/ montada para datar as entradas.`,
    );
  } else {
    // #13382: `videos` é opcional em `buildIndexHtml`, então omiti-lo não
    // quebra o tsc — mas reescreve a home SEM a seção "Vídeos" até o regen
    // das 06:00, e o `check-seed-html-sync` passa a discordar do arquivo
    // commitado. Mesma chamada de `gen-home-page.ts`/`publish-edition-site-page.ts`.
    const videos = buildVideoFeed(next, readPageHtml, HOME_VIDEO_LIMIT);
    writeFileSync(homePath, buildIndexHtml({ feature: feed[0] ?? null, archive: feed.slice(1), videos }), "utf8");
    console.log(
      `[reconcile-site-sitemap] ${orphans.length + landingOrphans.length} entrada(s) acrescentada(s), 0 órfãs restantes; home regenerada` +
        (semData > 0
          ? ` (${semData} sem <lastmod> — sem data a entrada não compete pelo hero; re-rodar com data/ montada para datá-las)`
          : "") +
        (corrupt.length > 0 ? ` (${corrupt.length} arquivo(s) de cache ilegível)` : ""),
    );
    const heroDepois = feed[0]?.slug ?? null;
    if (heroDepois !== heroAntes) {
      console.log(
        `[reconcile-site-sitemap] hero da home mudou: ${heroAntes ?? "(nenhum)"} → ${heroDepois ?? "(nenhum)"}`,
      );
    }
  }
  return 0;
}

if (process.argv[1]?.endsWith("reconcile-site-sitemap.ts")) {
  process.exit(main());
}
