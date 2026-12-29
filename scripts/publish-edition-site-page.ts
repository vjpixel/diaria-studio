#!/usr/bin/env node
/**
 * scripts/publish-edition-site-page.ts (#6202, fatia do #467)
 *
 * Publica a página da edição recém-agendada no Worker `diaria-site`.
 *
 * ## Por que existe
 *
 * O Worker já serve `/p/{slug}` para as 253 páginas do acervo (#6167), mas o
 * acervo é **estático**: sem este passo, as edições novas nunca entram, e o
 * site que o cutover vai colocar no apex nasce parado no tempo.
 *
 * O editor amarrou o greenlight da janela de cutover a este passo
 * (comentário de 26/08 no #467) — enquanto ele não roda, a janela não abre.
 *
 * ## Onde roda, e por que ali
 *
 * Etapa 6, **antes** da parada única do gate (§6b-site, #8221 — movido de
 * depois do agendamento confirmado, espelhando o guard de slug do #8205).
 * Decisão explícita do editor (17/09/2026): o trade-off de a página do site
 * já estar publicada mesmo que o editor responda `abortar` no gate foi
 * aceito por escrito — a alternativa (separar validação-antes de
 * publicação-depois) foi apresentada e recusada em favor da versão simples
 * e simétrica ao guard de slug.
 *
 * **#10160 (261014): passou pro INÍCIO da Etapa 5** (§5b-site do
 * `orchestrator-stage-5.md`), com `--no-wait-merge`: abre o PR e devolve na
 * hora (1 poll; CI pendente → waiter em background), e o resto do dispatch
 * roda enquanto CI/review andam. O merge virou TRAVA do fim da Etapa 6:
 * `scripts/check-site-page-pr-gate.ts` antes do Schedule + invariante
 * `site-page-pr-merged` (bloqueante) no sentinel `.step-6-done.json`. O
 * Stage 6 só re-roda este script como fallback (state ausente/falho).
 *

 * ## O slug vem de `--slug`, nunca de `post_url` sozinho (#6202 review, problema 1)
 *
 * `_internal/05-published.json` nunca tem `post_url` populado no momento em
 * que este passo roda no Stage 6 — Stage 5 grava `draft_url`/`post_id`,
 * `verify-scheduled-post.ts` grava `status`/`published_at`, e o único
 * escritor de `post_url` é `refresh-dedup.ts:autoStampPublishedJson()`, que
 * exige `post.published_at` no cache da Beehiiv — só disponível no dia
 * seguinte. Sem `--slug`, toda execução normal caía no "nada a publicar",
 * em silêncio, permanentemente.
 *
 * O dado já está na mão: §6b-slug do orchestrator (que roda ANTES deste
 * passo, e antes do gate — #8205/#8221) já busca
 * `mcp__claude_ai_Beehiiv__get_post({ post_id })` → `web_settings.slug` —
 * então quando este passo roda, o slug real já foi apurado (divergência,
 * se houver, vira aviso no gate, não bloqueia). §6b-site recebe esse MESMO
 * valor via `--slug`.
 *
 * `--slug` ausente ainda é suportado (invocação ad-hoc pós-`refresh-dedup`,
 * quando `post_url` já foi carimbado) — mas dentro do Stage 6 normal, sempre
 * passar `--slug`.
 *
 * ## Fail-soft, sempre
 *
 * Publicar no site é ACESSÓRIO ao envio. Nenhuma falha aqui pode derrubar a
 * edição — todos os caminhos ruins viram exit != 0 com motivo, e a Etapa 6
 * trata como warning. É a mesma disciplina do canal Brevo (#5772) e do canal
 * Kit (#6126).
 *
 * ## #8636 (260921): o passo roda num worktree temporário, nunca no checkout compartilhado
 *
 * **O bug.** O guard do #7287 recusava o passo quando o checkout compartilhado
 * estava em branch de trabalho (`HEAD != origin/master`) — e o passo roda no
 * mesmo checkout onde outras sessões (overnight, develop, outro `continuo`)
 * trocam de branch o tempo todo. Resultado: code 3, a página ficava só em
 * disco, o gate mostrava um aviso, e o orchestrador tinha que rodar o passo
 * de novo depois de sincronizar. O guard está **certo** — o problema é que o
 * passo não deveria depender do estado do checkout compartilhado.
 *
 * **A correção.** `--worktree-dir <path>` (ou, por default, um temp em
 * `tmpdir()`) faz o script criar um `git worktree add --detach` a partir de
 * `origin/master` e rodar TODO o commit/push DENTRO do worktree (cwd =
 * `worktreeDir`). O worktree nasce em `origin/master`, então "nascer de um
 * master conhecido" é satisfeito por construção — o guard do #7287 é pulado
 * (não verificado), e não há `checkout` de volta porque o checkout
 * compartilhado nunca foi tocado. O worktree é removido no `finally`
 * (`git worktree remove --force`, fail-soft) e `main` tem fallback de
 * `rmSync` + `git worktree prune`.
 *
 * **O que muda e o que não muda.** `writePage` e `updateSitemapAndHome`
 * continuam escrevendo em `rootDir` (o checkout compartilhado) — mas o
 * worktree **não** enxerga esse conteúdo sozinho: o comando de worktree faz
 * um checkout físico a partir de um REF (reflete só o que já está COMMITADO
 * em `origin/master`), nunca arquivos untracked de outro working tree.
 * Página nova (slug nunca commitado) e sitemap/home atualizados (rastreados,
 * mas com conteúdo novo só em `rootDir`) ficam invisíveis pro worktree por
 * padrão — foi exatamente essa suposição errada que causou a regressão P0
 * do #8636 (reaberta 21/09/2026, reproduzida com git real). **Correção**:
 * logo após o checkout dedicado dentro do worktree, `commitAndPushSitePage`
 * copia (`cpSync`) de `rootDir` pro `worktreeDir` cada path que vai ser
 * staged (`relPageDir` sempre; `optionalPaths` só os que existirem) — só
 * então o add/status/commit do worktree enxergam o conteúdo certo. **Ressalva
 * para paths que são DIRETÓRIOS** (ex: o acervo de #8645/#8664, quando essa
 * branch mergear): `cpSync` recursivo é aditivo — não remove do worktree um
 * arquivo que foi PODADO em `rootDir` (o worktree herdou esse arquivo do
 * mesmo jeito de `origin/master`, então nunca é tocado). Pra esses paths, o
 * bloco de cópia limpa `dest` por completo (`rmSync` recursivo) antes do
 * `cpSync`, deixando `dest` byte-a-byte igual a `src` — nunca um merge
 * aditivo dos dois. O merge lock cross-sessão (#6626) continua valendo no
 * caminho do worktree também — ele serializa a abertura do PR, que é a única
 * parte mesmo assim compartilhada. O caminho legado (sem `--worktree-dir`) é
 * preservado byte a byte: os testes existentes de `commitAndPushSitePage`
 * não mudam.
 *
 * **#11673 (261108): a GERAÇÃO também saiu do checkout compartilhado.** A
 * cópia `rootDir` → worktree acima deixava `p/{slug}/`, `sitemap.xml` e
 * `index.html` sujos no checkout depois de toda publicação, e o `sync-code`
 * da edição seguinte os empurrava pro autostash sempre que não batiam com o
 * master (home regerada pelo cron das 06:00, sitemap podado só no worktree
 * pelo índice do acervo, #11126). Agora `productionDeps` cria o worktree
 * (`prepareSitePublishWorktree`) na 1ª escrita e `writePage`,
 * `updateSitemapAndHome`, o backfill e a limpeza do slug velho escrevem
 * DENTRO dele; `commitAndPushSitePage` recebe `worktreePrepared` e pula o
 * fetch, o `worktree add` e a cópia. O sitemap passa a nascer do
 * `origin/master` recém-buscado, não da cópia do checkout. O site em produção
 * continua saindo do merge do PR em master (`deploy-site.yml`); o checkout
 * compartilhado só recebe a página pelo `sync-code` depois desse merge.
 * A cópia de `rootDir` segue em `commitAndPushSitePage` para quem a chama
 * com conteúdo escrito ali (testes do #8636/#8665).
 *
 * **Quando usar.** Default do `main` (sem `--skip-publish` e sem
 * `--worktree-dir` explícito) é SEMPRE o worktree — o checkout compartilhado
 * nunca mais é o cwd do commit/push. `--skip-publish` (testes, ou rodada
 * só-escrita) pula o worktree: a página fica em `rootDir`, sem git. Testes
 * que precisam de um worktree já existente passam `--worktree-dir`.
 *
 * ## #8684 (260921): checkout desincronizado ainda podia acontecer via CÓDIGO
 * velho no disco, não só via `origin/master` velho
 *
 * **O bug.** Edição 260922, Stage 6: `publish-edition-site-page.ts` saiu com
 * `exit 3` — "checkout não está sincronizado com origin/master" (o guard
 * legado do #7287, ver `commitAndPushSitePage`). O worktree default do
 * #8636 já existia em `master` nesse momento, mas o checkout que rodou o
 * script ainda não tinha puxado esse commit: a sessão de Stage 5/6 (#6171,
 * sempre NOVA) nunca roda `sync-code.ts` (isso só acontece no Passo 0 de
 * `/diaria-edicao`), então o script que de fato executou era a versão SEM
 * worktree default — caiu no caminho legado (`!worktreeDir`) e bateu no
 * guard que o #8636 existe justamente para tornar irrelevante.
 *
 * **2 correções, em camadas diferentes (nenhuma sozinha bastava).** (1)
 * Sessão: `.claude/skills/diaria-5-publicacao/SKILL.md` ganhou um passo de
 * sync-code no início, espelhando o Passo 0 de `/diaria-edicao` — garante
 * que o CÓDIGO em disco (não só o conteúdo publicado) esteja atualizado
 * antes de qualquer script deste stage rodar; sem isso, uma correção futura
 * no PRÓPRIO `publish-edition-site-page.ts` teria o mesmo problema recursivo
 * que o #8636 teve aqui. (2) Script: `commitAndPushSitePage` agora tenta
 * `git fetch origin master` (best-effort, fail-soft) imediatamente antes do
 * `git worktree add --detach <tmp> origin/master` — o worktree nasce do ref
 * LOCAL de `origin/master`, que `git worktree add` sozinho nunca atualiza;
 * sem um fetch fresco nesta mesma chamada, o worktree podia nascer de um
 * `origin/master` desatualizado por horas (mesmo já rodando código pós-#8636
 * correto) sempre que a sessão ficar muito tempo entre o sync inicial (1) e
 * este passo — falha de fetch nunca lança, só avisa em stderr e segue com o
 * ref já cacheado (nunca pior que o comportamento pré-#8684).
 *
 * ## #8645 (260921): backfill de SEO + reindexação do acervo NO PRÓPRIO publish
 *
 * **Os 2 gaps.** (a) `buildEditionArchivePost` (`edition-site-page.ts`) nunca
 * seta `thumbnail_url` — sem ele, `buildArchivePageHtml` nunca preenche
 * `image` no JSON-LD `NewsArticle` (og:image/twitter:image também ficam
 * ausentes, mas nenhum teste de CI cobre isso hoje — só o `image` do
 * JSON-LD, `test/discover-news-requisitos-8390.test.ts`). (b)
 * `archive/{n}/index.html` (o índice paginado) só é regenerado por
 * `gen-archive-index.ts`, chamado hoje só pelo cron diário
 * `regen-home.yml` — sem isso, a edição nova nunca aparece linkada em
 * nenhuma página do índice (`test/site-archive-index-8353.test.ts`).
 *
 * **A correção.** `backfillAndReindexArchive` (`PublishPageDeps`) roda
 * DEPOIS de `updateSitemapAndHome` (precisa do `sitemap.xml` já com a
 * entrada desta edição) e ANTES do commit único: (1)
 * `runBackfill(..., { onlySlug: slug })` — o MESMO backfill que
 * `backfill-archive-page-links-seo.ts` já usava em lote (#8352/#8353/
 * #8359/#8390), agora restrito a 1 slug (ver docstring de `runBackfill`
 * pra por que — rodar as ~270 páginas do acervo a cada publicação diária
 * seria I/O desperdiçado; desde o #17756 ele também reescreve a nav das
 * edições vizinhas, que entram no mesmo commit, sem apontar "Próxima" para
 * edição com data futura: isso fica com o `regen-home.yml`); (2) `gen-archive-index.ts` `main()` importado e
 * chamado em processo (nunca subprocesso) contra o MESMO sitemap/pages-dir
 * já atualizados — regenera o índice inteiro (barato, ~9 páginas com
 * `ARCHIVE_INDEX_PAGE_SIZE=30`), incluindo a poda de páginas órfãs e a
 * limpeza do sitemap na MESMA execução (sem `--no-sitemap` — este publish
 * já É o commit que vai levar essa mudança, ao contrário do cron diário).
 * Ambos fail-soft: uma falha aqui vira aviso em stderr, nunca reverte a
 * publicação da página em si.
 *
 * **Worktree (#11126).** O backfill da página continua em `rootDir`.
 * A regeneração do índice paginado roda só no worktree, após copiar a página
 * e o sitemap atualizados e antes do staging. Assim a poda e a limpeza do
 * sitemap entram no PR sem modificar `archive/` no checkout compartilhado.
 *
 * ## Mecanismo de publicação: branch dedicada + PR, nunca push direto em `master` (#6598)
 *
 * **Histórico (#6202): este script fazia `git push` DIRETO em `master`.**
 * Em 260828 (#6598) uma regra de proteção de branch (`GH013`, ruleset
 * "Changes must be made through a pull request") foi ativada em `master`
 * no GitHub e o push direto passou a ser rejeitado — toda edição doravante
 * falharia esse passo (fail-soft, não bloqueia o pipeline, mas o acervo do
 * site para de crescer). Migrado para: `git checkout -B
 * site-publish/{slug}` a partir do checkout local (precondição revisada pelo
 * #7287: o checkout precisa estar SINCRONIZADO com `origin/master` — HEAD no
 * mesmo commit — antes de começar; não precisa se CHAMAR `master`. Garante
 * que a branch nasça de um ponto conhecido, não de um checkout divergente
 * de outra sessão), commit escopado ao
 * pathspec da página (mesma disciplina P1-A/P1-B de sempre), `git push
 * --force-with-lease -u origin site-publish/{slug}` (force-with-lease é
 * seguro aqui porque a branch é de propriedade exclusiva deste script —
 * recriada do zero a cada chamada via `-B`, nunca editada por humano), e
 * de volta pro `master` local (`finally`, mesmo em erro) — o checkout
 * compartilhado nunca fica preso numa branch de publicação de página.
 * Depois do push, `gh pr create` (reusando um PR já aberto pra essa
 * branch, se existir — `gh pr list --head ... --state open`) abre o PR;
 * **o script NUNCA mergeia** (decisão do editor, #6598: menos código novo,
 * e mergear automaticamente uma página de site foge do padrão
 * branch→CI→merge já estabelecido pra esta linha de skills — Stage 6 já é
 * gate humano, um PR extra pendente não atrasa a edição). O deploy real só
 * acontece quando alguém — o coordenador de uma próxima rodada
 * overnight/develop, ou o editor manualmente — mergear o PR
 * (`.github/workflows/deploy-site.yml` dispara em push a `master`).
 *
 * `wrangler deploy` local segue descartado pelo mesmo motivo de sempre:
 * publicaria estado NÃO-commitado e faria o worker em produção divergir do
 * que está no repo, todo dia, sem sinal.
 *
 * Fail-soft, inalterado: falha de checkout/commit/push/`gh pr create`
 * nunca lança pro chamador do módulo — vira `code: 3` com o motivo; a
 * página já está escrita localmente (e, se o commit teve sucesso antes de
 * algo mais adiante falhar, já commitada na branch) — a próxima
 * rodada/push manual a leva junto.
 *
 * ## Idempotência
 *
 * Escrever a mesma página duas vezes é inofensivo (mesmo conteúdo, mesmo
 * caminho). `commitAndPushSitePage` recria `site-publish/{slug}` do zero a
 * cada chamada (`checkout -B`, sempre a partir do `master` atual) — não há
 * estado local acumulando entre chamadas. Não gera commit vazio: se `git
 * status --porcelain` não acusar mudança no caminho da página, pula o
 * `commit` — mas SEMPRE tenta o `push` (#6202 review, problema P1-B: status
 * limpo significa "nada novo a commitar", não "nada a empurrar" — um commit
 * de uma rodada anterior pode ter ficado sem push por falha de rede/auth, e
 * só tentar de novo nessa 2ª chamada recupera isso). Reabrir um PR já aberto
 * pra mesma branch nunca duplica — `gh pr list --head ... --state open` é
 * checado antes de `gh pr create`. `--skip-publish` existe pra quando só a
 * escrita local importa; o resultado informa se o push está confirmado em
 * dia com o remoto (`published`) e, quando disponível, a URL do PR.
 *
 * Exit codes:
 *   0 — página escrita (e branch publicada + PR aberto/reusado — se pedido;
 *       o deploy real só acontece depois do PR ser mergeado, ver acima)
 *   1 — uso
 *   2 — pré-requisito AUSENTE: `_internal/newsletter-final.html` ou
 *       `_internal/05-published.json` ainda não existem. NÃO é erro, é "esta
 *       edição não tem o que publicar ainda".
 *   3 — falha ao escrever, comitar ou dar push
 *   4 — artefato PRESENTE porém inválido/inesperado (html vazio, título
 *       ausente, slug não-extraível de `post_url`, ou `post_url` ausente sem
 *       `--slug`) — diferente do `2`, isto é sintoma de bug num stage
 *       anterior e merece atenção, não silêncio.
 *   5 — GUARD (#6202): `buildArchivePageHtml` recusou o HTML por merge tag
 *       não resolvida (`UnresolvedMergeTagError`, guard do #6210/#6256 —
 *       mesma função que o gerador do acervo usa, `lib/site-archive-pages.ts`).
 *       Falha fechada: NADA é escrito nem commitado. **Não é o caminho comum**
 *       — a merge tag padrão do link de voto (`?email={{email}}`, presente em
 *       toda edição Beehiiv) já é sanitizada dentro de `buildArchivePageHtml`
 *       antes deste guard rodar; `5` só dispara pra tag DESCONHECIDA (ex:
 *       backend Kit, ou uma variante nova). Nomeia a(s) tag(s) na mensagem.
 *       Agnóstico à decisão pendente do #6210 (o que a página web deve fazer
 *       com o bloco de voto do É IA? — remover parâmetro, apontar pro
 *       `/jogar`, ou remover o bloco): este guard só recusa publicar o
 *       literal cru, não decide como resolvê-lo.
 *
 * ## #9963 (261009): guard #9821 recusou → re-roda de um worktree limpo
 * Quando o checkout está defasado no gerador (#9821) e não dá pra sincronizar
 * (sujeira de outra sessão, stash preso — #9960), `main` cria um worktree
 * temporário em `origin/master`, linka `node_modules/` e `data/` do
 * hospedeiro e re-roda este script de lá (`runWithFreshCodeWorktree`), com
 * `--edition-dir` absoluto e `--no-fresh-code-fallback` (anti-recursão). Só
 * se esse fallback não conseguir rodar a recusa `code: 3` original volta.
 *
 * Uso:
 *   npx tsx scripts/publish-edition-site-page.ts --edition-dir data/editions/AAMMDD --slug o-slug-do-post
 *   npx tsx scripts/publish-edition-site-page.ts --edition-dir ... --slug ... --skip-publish
 *   npx tsx scripts/publish-edition-site-page.ts --edition-dir ... --slug ... --sitemap workers/site/public/sitemap.xml
 *   npx tsx scripts/publish-edition-site-page.ts --edition-dir ... --slug ... --sitemap ... --no-wait-merge   (Stage 5, #10160)
 *   ... --no-wait-merge --no-merge-waiter   (#12284: sem waiter destacado; o chamador roda `--merge-pr N` em foreground)
 *
 * #6454 (achado 04/09/2026: a flag existia desde a 1ª versão, mas só
 * STAGEAVA o arquivo pro commit — nada escrevia conteúdo nele, então o
 * sitemap nunca mudava de verdade e a home ficava congelada mesmo com
 * `--sitemap` passado): `--sitemap <path>` agora ATUALIZA `sitemap.xml` com
 * a entrada desta edição (`sitemapEntryFromPost`/`addSitemapEntry`,
 * idempotente — não duplica) e REGENERA `index.html` (a home) a partir do
 * feed resultante (`buildHomeFeed`/`buildIndexHtml`, mesmo miolo puro que
 * `gen-home-page.ts` usa) — ambos escritos localmente ANTES do
 * commit+push, no mesmo diretório público
 * (`workers/site/public/{sitemap.xml,index.html}`), então o mesmo deploy
 * que publica a página também serve o feed atualizado da home. A home
 * passa a se manter sozinha a cada edição publicada por este script — sem
 * depender de alguém rodar `gen-archive-pages.ts`/`gen-home-page.ts` à
 * mão, ou do cache Beehiiv (que edições publicadas pelo Kit nunca
 * alimentam — ver #6454 original). Falha nesta etapa é fail-soft: a
 * publicação da página em si nunca é bloqueada por um problema aqui.
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync, cpSync, statSync, openSync, closeSync, symlinkSync, lstatSync, unlinkSync, rmdirSync } from "node:fs";
import { resolve, dirname, join, basename, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { isSameRepoPr } from "./lib/trusted-item-author.ts";
import { createHash, randomUUID } from "node:crypto";
import { getArg, getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import {
  buildArchivePageHtml,
  UnresolvedMergeTagError,
  sitemapEntryFromPost,
  addSitemapEntry,
  removeSitemapEntry,
  archiveUrlForSlug,
  buildSitemapXml,
  type ArchivePost,
} from "./lib/site-archive-pages.ts";
import { buildEditionArchivePost, type EditionPageInputs } from "./lib/edition-site-page.ts";
import { externalizeInlineBlocks, writeSharedAssets, SHARED_ASSETS_REL_DIR } from "./lib/site-shared-assets.ts"; // #13995
import { readEditionVideoMeta } from "./lib/edition-video-meta.ts"; // #12080
import type { WebVideoInput } from "./lib/site-page-video.ts"; // #12080
import {
  SITE_PAGE_VIDEO_REPUBLISH_FIELD,
  SITE_PAGE_VIDEO_URL_FIELD,
} from "./lib/site-page-video-republish.ts"; // #12080, #16616
import { SITE_PAGE_CODE_FRESHNESS_FIELD, type SitePageCodeFreshnessRecord } from "./lib/sync-code-marker.ts"; // #14739
import { buildHomeFeed, buildIndexHtml, buildVideoFeed, ARCHIVE_CARD_LIMIT, HOME_VIDEO_LIMIT } from "./lib/site-home-page.ts";
// #10160: `--slug-from-d1` (§5b-site, antes de existir qualquer slug de post).
import { parseDestaques } from "./extract-destaques.ts";
import { seoSlug } from "./lib/slug.ts";
import { evaluatePrChecksGate } from "./lib/pr-checks-gate.ts";
import { notifyEditor, type NotifyEditorFinding } from "./lib/editor-notify.ts";
import { logEvent } from "./lib/run-log.ts";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { SITE_PAGE_HTML_RENDERED_FROM_FIELD, SITE_PAGE_REVIEWED_DIGEST_FIELD } from "./lib/site-page-staleness.ts";
import { readRenderSourceStamp, REVIEWED_MD, sha256OfFileOrNull } from "./lib/newsletter-html-freshness.ts"; // #11987
// #8645: backfill de SEO (image no JSON-LD a partir do hero) restrito a 1
// slug + regeneração do índice paginado do acervo — ambos rodam como parte
// deste próprio publish, ANTES do commit único (ver `backfillAndReindexArchive`).
import { runBackfill } from "./backfill-archive-page-links-seo.ts";
import { main as genArchiveIndexMain } from "./gen-archive-index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SITE_PAGES_DIR = resolve(ROOT, "workers", "site", "public", "p");

/** Sinaliza "artefato PRESENTE mas com conteúdo inválido" — vira `code: 4`. */
export class EditionInputsInvalid extends Error {}

/**
 * #7437: deriva um `publishedAtIso` pro caminho `--slug` (usado pelo backend
 * Kit, que nunca escreve `05-published.json`) — antes disto, o campo ficava
 * fixo em `null`, e esse `null` É consumido: `buildEditionArchivePost`
 * (`edition-site-page.ts`) usa pra `publish_date` → `sitemapEntryFromPost`
 * grava a `<url>` do sitemap SEM `<lastmod>` → `buildHomeFeed` (#7436, que
 * agora ordena por `lastmod`) trata a entrada como a mais antiga possível.
 * Toda edição publicada pelo caminho Kit saía sem data em lugar nenhum.
 *
 * Duas fontes, nesta ordem:
 * 1. `_internal/newsletter-kit-published.json` → `scheduled_at` (gravado por
 *    `publish-newsletter-kit.ts`, ver `KitNewsletterPublished`) — é o
 *    timestamp real do broadcast, quando disponível.
 * 2. Fallback: o `AAMMDD` do próprio nome do diretório da edição
 *    (`data/editions/{AAMM}/{AAMMDD}` desde #2463, ou o layout flat antigo —
 *    em ambos o basename é o `AAMMDD`), interpretado como meia-noite UTC.
 *    Menos preciso que 1, mas nunca deixa o campo vazio à toa.
 *
 * Fail-soft: qualquer arquivo ausente/malformado ou basename que não bata
 * `AAMMDD` cai silenciosamente pro próximo passo, terminando em `null` só se
 * NENHUMA fonte render uma data válida.
 */
function deriveFallbackPublishedAtIso(editionDir: string): string | null {
  const kitPublishedPath = join(editionDir, "_internal", "newsletter-kit-published.json");
  if (existsSync(kitPublishedPath)) {
    try {
      const raw = JSON.parse(readFileSync(kitPublishedPath, "utf8")) as { scheduled_at?: unknown };
      if (typeof raw.scheduled_at === "string" && !Number.isNaN(Date.parse(raw.scheduled_at))) {
        return raw.scheduled_at;
      }
    } catch {
      // segue pro fallback abaixo
    }
  }

  const m = basename(editionDir).match(/^(\d{2})(\d{2})(\d{2})$/);
  if (!m) return null;
  const [, yy, mm, dd] = m;
  const iso = `20${yy}-${mm}-${dd}T00:00:00.000Z`;
  return Number.isNaN(Date.parse(iso)) ? null : iso;
}

/**
 * Resultado de `publish()`: `pushed` indica se o push da branch
 * `site-publish/{slug}` está CONFIRMADAMENTE em dia com o remoto ao final da
 * chamada (#6202 review P1-B, mantido no #6598 mesmo com o mecanismo trocado
 * de push-direto-em-master pra branch+PR) — verdadeiro tanto quando este
 * `publish()` de fato empurrou algo quanto quando não havia nada pendente a
 * empurrar. `prUrl`/`prNumber` só vêm preenchidos quando `gh pr create`/`gh
 * pr list` tiveram sucesso — ausentes não significam falha (o push pode ter
 * confirmado e a etapa de abrir/reusar o PR ainda assim lançar, o que
 * `publish()` propaga como qualquer outra falha). `prCreated` distingue "PR
 * novo aberto nesta chamada" de "PR já existente reusado" — só informativo
 * pro log, nunca decide comportamento. `publish()` lança em qualquer falha
 * (branch base errada, commit/push/gh com erro) — nunca retorna `pushed:
 * false` como forma de reportar erro.
 */
export interface PublishResult {
  pushed: boolean;
  prUrl?: string;
  prNumber?: number;
  prCreated: boolean;
  /**
   * #8158: revoga o #6598 — o PR deixou de "ficar aberto de propósito".
   * `true` quando `waitAndMergeSitePagePr` confirmou CI verde e mergeou;
   * `false` quando não mergeou (CI vermelho/bloqueado/timeout, ou nenhum
   * `prNumber` disponível pra tentar) — o PR fica aberto pra revisão manual
   * nesse caso, mesmo fallback que era o comportamento ÚNICO pré-#8158.
   * `mergeReason` sempre populado junto, mesmo quando `merged: true`.
   */
  merged?: boolean;
  mergeReason?: string;
  /**
   * #8689: `true` quando o `git fetch origin master` best-effort (#8684)
   * falhou e o worktree nasceu do ref local, possivelmente desatualizado.
   * Ausente/`false` = fetch ok (ou caminho legado, sem fetch).
   */
  fetchStale?: boolean;
  /**
   * #15972: `gh pr create` recusou com "No commits between" — a branch pushada
   * é idêntica a `master`, ou seja, a página gerada já é a publicada. É
   * "nada mudou", não falha de push; sem `prUrl`, `prCreated: false`.
   */
  noChanges?: boolean;
}

/** #15972: motivo gravado quando a página gerada é idêntica à de `master`. */
export const NO_CHANGES_REASON =
  "nada mudou: a página gerada é idêntica à já publicada em master (gh pr create: 'No commits between'), nenhum PR necessário (#15972)";

/** #15972: o `gh pr create` recusa branch sem commit à frente da base com "No commits between". */
export function isNoCommitsBetweenError(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  const stderr = (e as { stderr?: unknown } | null)?.stderr;
  return /No commits between/i.test(msg) || /No commits between/i.test(String(stderr ?? ""));
}

export interface PublishPageDeps {
  readEditionInputs(editionDir: string, slugOverride?: string): EditionPageInputs | null;
  writePage(slug: string, html: string): void;
  /**
   * #6454: atualiza `sitemap.xml` (idempotente — só adiciona a entrada se
   * ainda não estiver lá) e regenera `index.html` a partir do feed
   * resultante, ambos alongside da página (mesmo diretório público que o
   * commit/push de `publish()` abaixo empurra). Só chamado quando
   * `--sitemap` é passado — opcional pra não quebrar deps de teste que não
   * exercitam esse caminho.
   */
  updateSitemapAndHome?(post: ArchivePost, sitemapRelPath: string): { sitemapChanged: boolean };
  /**
   * #8645: roda DEPOIS de `updateSitemapAndHome` (precisa do `sitemap.xml`
   * já refletindo a entrada desta edição) e ANTES do commit único — fecha
   * os 2 gaps documentados na issue: (a) backfill de SEO restrito a este
   * slug (`image` no JSON-LD `NewsArticle`, a partir do `<img class="hero">`
   * do próprio corpo — `buildEditionArchivePost` nunca seta `thumbnail_url`,
   * então `buildArchivePageHtml` sozinho nunca preenche isso pra edição
   * nova) e (b) regeneração do índice paginado do acervo (`archive/{n}`),
   * senão a edição nova nunca aparece linkada em nenhuma página dele.
   * Fail-soft no CALLER (`publishEditionSitePage`) — uma falha aqui não
   * pode reverter a publicação da página em si, que já aconteceu. Optional
   * pra não quebrar deps de teste que não exercitam esse caminho.
   */
  backfillAndReindexArchive?(
    slug: string,
    sitemapRelPath: string,
  ): {
    seoImageAdded: boolean;
    archiveIndexRegenerated: boolean;
    archiveIndexDeferred?: boolean;
    /** #17756: páginas vizinhas com a nav reescrita; entram no mesmo commit. */
    neighborPaths?: string[];
  };
  /** Commit + push. Nunca é `wrangler deploy` — ver docstring do módulo.
   * `editionDir` (#9593) só serve pro waiter em background saber qual state
   * file atualizar quando o CI não fecha dentro da espera síncrona. */
  publish(
    slug: string,
    sitemapRelPath?: string,
    editionDir?: string,
    removedPaths?: string[],
    redirect?: SlugRedirect,
    updatedPaths?: string[],
  ): PublishResult;
  /**
   * #10194: a republicação mudou o slug da página desta edição (o título do D1
   * mudou no loop do Stage 5 depois do §5b-site). Fecha o PR antigo, sinaliza o
   * waiter dele, tira a entrada do slug velho do sitemap/home e devolve os paths
   * TRACKED a remover no mesmo commit do PR novo (página velha já mergeada).
   * Roda ANTES de `updateSitemapAndHome`. Fail-soft no caller. Opcional pra não
   * quebrar deps de teste que não exercitam esse caminho.
   */
  supersedePrevious?(args: SupersedeArgs): SupersedeOutcome;
  log(line: string): void;
}

export type PublishPageResult =
  | {
      code: 0;
      slug: string;
      bytes: number;
      published: boolean;
      prUrl?: string;
      merged?: boolean;
      mergeReason?: string;
      /** #8689: ver `PublishResult.fetchStale`. */
      fetchStale?: boolean;
      /** #15992: página idêntica à de master (#15972) — `merged: true` sem PR. */
      noChanges?: boolean;
    }
  | { code: 2; reason: string }
  /** `prUrl`/`prNumber`: PR já aberta que a falha não pode apagar do state (#16481). */
  | { code: 3; reason: string; prUrl?: string; prNumber?: number }
  | { code: 4; reason: string }
  | { code: 5; reason: string; tags: string[] };

/**
 * Lê os artefatos da edição.
 *
 * `slugOverride`, quando presente, DETERMINA o slug — não depende de
 * `post_url` estar populado em `05-published.json` (nunca está, no momento
 * em que o Stage 6 chama este passo — ver docstring do módulo). Sem
 * `slugOverride`, mantém o caminho antigo: lê `post_url` de
 * `05-published.json` (invocação ad-hoc pós-`refresh-dedup`).
 *
 * Retorna `null` só quando os ARQUIVOS estão ausentes (`code: 2`, benigno).
 * Lança `EditionInputsInvalid` quando os arquivos existem mas o conteúdo é
 * inválido/inesperado (`code: 4` — ex: sem `post_url` e sem `slugOverride`).
 */
export function readEditionInputs(
  editionDir: string,
  slugOverride?: string,
): EditionPageInputs | null {
  const htmlPath = join(editionDir, "_internal", "newsletter-final.html");
  const publishedPath = join(editionDir, "_internal", "05-published.json");
  const htmlExists = existsSync(htmlPath);
  const publishedExists = existsSync(publishedPath);

  if (!htmlExists) return null;

  // #7420 (achado ao vivo, edição 260904): `slugOverride` DETERMINA o slug e
  // não deveria depender de `05-published.json` existir — mas até aqui, com
  // backend Kit (que nunca escreve esse arquivo), passar `--slug` ainda caía
  // no `code: 2` benigno logo abaixo, porque o guard exigia os DOIS
  // (`htmlExists && publishedExists`) antes mesmo de olhar `slugOverride`. Na
  // prática isso significava que o workaround documentado em §6b-site
  // ("passe --slug explicitamente") nunca funcionava de verdade pra Kit —
  // apenas trocava um `code: 4` silencioso por um `code: 2` igualmente mudo.
  // Com `slugOverride`, ignoramos `05-published.json` por completo (nem
  // tentamos lê-lo) — a URL vem só do slug. `publishedAtIso` (#7437) vem de
  // `deriveFallbackPublishedAtIso` — ver docstring dela: é metadado
  // consumido (sitemap `<lastmod>` + data do card na home), não decorativo,
  // então nunca fica fixo em `null` quando existe alguma fonte disponível.
  if (slugOverride) {
    const reviewedPath = join(editionDir, "02-reviewed.md");
    let title = "";
    let subtitle: string | null = null;
    if (existsSync(reviewedPath)) {
      const md = readFileSync(reviewedPath, "utf8");
      title = extractBloco(md, "TÍTULO") ?? "";
      subtitle = extractBloco(md, "SUBTÍTULO");
    }
    return {
      html: readFileSync(htmlPath, "utf8"),
      // URL sintética — só serve pra extractSlugFromPostUrl/web_url; a
      // convenção de domínio é a mesma usada em todo o resto do módulo
      // (ver EditionPageInputs em edition-site-page.ts).
      postUrl: `https://diar.ia.br/p/${slugOverride}`,
      title,
      subtitle,
      publishedAtIso: deriveFallbackPublishedAtIso(editionDir),
      ...coverField(editionDir), // #10924
      ...videoField(editionDir), // #12080
    };
  }

  if (!publishedExists) {
    // #6202 review, problema P2-F: o caminho Kit nunca escreve
    // `05-published.json` (escreve `newsletter-kit-published.json`) —
    // pré-render (Stage 4) É backend-agnóstico, então `newsletter-final.html`
    // existe mesmo em edição Kit. Sem esta checagem, backend Kit caía pra
    // sempre no `code: 2` benigno ("nada a publicar ainda"), indistinguível
    // do caso normal "edição ainda não chegou no Stage 4/6" — a mesma doença
    // do P0 original, só que no outro backend.
    throw new EditionInputsInvalid(
      "newsletter-final.html existe, mas 05-published.json (slug só de edições antigas da Beehiiv) nunca " +
        "é escrito por edições Kit, e nenhum --slug foi passado. Passe --slug explicitamente " +
        "(ver §6b-site em orchestrator-stage-6.md).",
    );
  }

  const published = JSON.parse(readFileSync(publishedPath, "utf8")) as {
    post_url?: string;
    scheduled_at?: string;
    published_at?: string;
  };

  if (!published.post_url) {
    throw new EditionInputsInvalid(
      "05-published.json existe mas não tem post_url, e nenhum --slug foi passado — " +
        "a edição nova usa --slug-from-d1 (§5b-site e §6b-site); edição antiga da Beehiiv, " +
        "passe --slug com o slug real do post.",
    );
  }

  // Título/subtítulo saem do bloco TÍTULO/SUBTÍTULO do markdown revisado —
  // a mesma fonte que os publishers já usam pra assunto e preview.
  const reviewedPath = join(editionDir, "02-reviewed.md");
  let title = "";
  let subtitle: string | null = null;
  if (existsSync(reviewedPath)) {
    const md = readFileSync(reviewedPath, "utf8");
    title = extractBloco(md, "TÍTULO") ?? "";
    subtitle = extractBloco(md, "SUBTÍTULO");
  }

  return {
    html: readFileSync(htmlPath, "utf8"),
    postUrl: published.post_url,
    title,
    subtitle,
    publishedAtIso: published.published_at ?? published.scheduled_at ?? null,
    ...coverField(editionDir), // #10924
    ...videoField(editionDir), // #12080
  };
}

/**
 * #10924: URL pública da capa ORIGINAL do D1 (`images.cover.url` de
 * `06-public-images.json`, upload do `04-d1-2x1.jpg`). Não é a cópia com o
 * convite/play do #10784 (`d1_play`), que é só do e-mail. Arquivo ausente,
 * ilegível ou sem a chave → `null` (a página segue com a capa derivada do
 * corpo, comportamento anterior) — nunca lança: a capa não pode derrubar a
 * publicação da página.
 */
export function readD1CoverPublicUrl(editionDir: string): string | null {
  const p = join(editionDir, "06-public-images.json");
  if (!existsSync(p)) return null;
  try {
    const data = JSON.parse(readFileSync(p, "utf8")) as { images?: Record<string, { url?: unknown }> };
    const url = data.images?.cover?.url;
    return typeof url === "string" && /^https:\/\//.test(url) ? url : null;
  } catch (e) {
    process.stderr.write(
      `[site-page] aviso: 06-public-images.json ilegível (${(e as Error).message}) — og:image da página ` +
        "fica com a capa derivada do corpo (#10924).\n",
    );
    return null;
  }
}

/** #10924: campo `coverImageUrl` só quando a capa existe (shape anterior intacto sem ela). */
function coverField(editionDir: string): { coverImageUrl?: string } {
  const url = readD1CoverPublicUrl(editionDir);
  return url ? { coverImageUrl: url } : {};
}

/**
 * #12080: vídeo do D1 no disco da edição — player + `VideoObject` da página.
 * Sem vídeo (ou edição marcada sem vídeo) → campo ausente, página sem player
 * do disco (o link da imagem do D1 no HTML ainda pode trazer o vídeo).
 */
function videoField(editionDir: string): { video?: WebVideoInput } {
  const meta = readEditionVideoMeta(editionDir);
  return meta ? { video: { videoUrl: meta.videoUrl, name: meta.title, uploadDate: meta.uploadDate } } : {};
}

/** Primeira linha não-vazia após o rótulo — mesmo formato do #916. */
function extractBloco(md: string, rotulo: string): string | null {
  const linhas = md.split("\n");
  const i = linhas.findIndex((l) => l.trim() === rotulo);
  if (i === -1) return null;
  for (let j = i + 1; j < linhas.length; j++) {
    const v = linhas[j].trim();
    if (v) return v;
  }
  return null;
}

/** Roda `git`, síncrono, capturando stdout como string. Injetável pra teste. */
export type GitRunner = (args: string[], cwd: string) => string;

const defaultGitRunner: GitRunner = (args, cwd) =>
  // windowsHide (#13559): no waiter `--merge-pr` (destacado, sem console),
  // sem a flag cada `git`/`gh` filho abriria uma janela própria no Windows.
  execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).toString("utf8");

/**
 * #9821: estado do CÓDIGO que está rodando (o checkout em `rootDir`) frente a
 * `origin/master`.
 *
 * O worktree do #8636 isola só o COMMIT/PUSH — os geradores (página, home,
 * `archive/`) rodam a partir do checkout em disco e escrevem em `rootDir`
 * antes de o resultado ser copiado pro worktree. Checkout defasado = páginas
 * geradas com o gerador VELHO e empurradas como se fossem atuais. Incidente
 * 261007: `sync-code.ts` saiu `protected_config_dirty` (#9276), o checkout
 * ficou 97 commits atrás e o PR #9797 regerou 12 páginas com a seta `→` que o
 * #9721/#9723 já proibia (CI vermelho, gate atrasado).
 */
export interface CodeFreshness {
  /**
   * `true` quando `origin/master` tem mudança ausente de `HEAD` em algum
   * caminho do gerador (`siteGeneratorDependencyPaths`), ou quando não deu pra
   * medir. Commits atrás que NÃO tocam o gerador não contam (#9828).
   */
  stale: boolean;
  /** Commits em `origin/master` ausentes de `HEAD`; `-1` = não mediu. */
  behindBy: number;
  /** `true` quando o `git fetch origin master` best-effort falhou. */
  fetchFailed: boolean;
  /**
   * #9828: arquivos do gerador que `origin/master` mudou e `HEAD` não tem
   * (diff `HEAD...origin/master`). Vazio com `behindBy > 0` = defasagem
   * irrelevante pra página (segue).
   */
  generatorFilesChanged?: string[];
  /** Detalhe do erro quando a medição falhou (`stale: true` fail-closed). */
  error?: string;
}

/**
 * #9828: caminhos fora do grafo de imports que também mudam a SAÍDA do
 * gerador — dependências npm (`package*.json`), resolução do tsx
 * (`tsconfig.json`), config lida em runtime (`platform.config.json`, URLs e
 * backend) e o worker do site inteiro (`workers/site/`: a home e o `archive/`
 * são montados a partir de `public/` local — sitemap, páginas já publicadas).
 * Conservador de propósito: na dúvida, o caminho entra.
 */
export const SITE_GENERATOR_EXTRA_PATHS: readonly string[] = [
  "workers/site/",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "platform.config.json",
];

/** Entrada do grafo de imports do gerador (relativo à raiz do repo). */
export const SITE_GENERATOR_ENTRY = "scripts/publish-edition-site-page.ts";

const RELATIVE_IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)["'](\.{1,2}\/[^"']+)["']/g;

/**
 * #9828: caminhos (relativos à raiz, forward-slash) cujo conteúdo decide o que
 * a página/home/archive saem: o FECHO TRANSITIVO de imports relativos a partir
 * de `publish-edition-site-page.ts` (hoje ~55 arquivos em `scripts/` +
 * `scripts/lib/shared/hub-meta.ts`) mais `SITE_GENERATOR_EXTRA_PATHS`.
 * Derivado do código em disco em vez de lista fixa pra não envelhecer quando
 * um import novo entra — e um import novo que `origin/master` adicione
 * aparece como mudança num arquivo que JÁ está no fecho local, então é pego.
 * O scan é textual (casa `from "./x"` até em comentário): sobra = mais
 * conservador, nunca menos. Specifier relativo que não resolve pra arquivo é
 * ignorado (comentário de exemplo); entrada ausente lança (fail-closed no
 * chamador).
 */
export function siteGeneratorDependencyPaths(rootDir: string, entry: string = SITE_GENERATOR_ENTRY): string[] {
  const rootAbs = resolve(rootDir);
  const start = resolve(rootAbs, entry);
  if (!existsSync(start)) throw new Error(`entrada do gerador ausente: ${entry}`);
  const seen = new Set<string>();
  const queue = [start];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(RELATIVE_IMPORT_RE)) {
      const target = resolve(dirname(file), m[1]);
      if (existsSync(target) && statSync(target).isFile() && !seen.has(target)) queue.push(target);
    }
  }
  const rel = [...seen].map((f) => relative(rootAbs, f).split(sep).join("/"));
  return [...new Set([...rel, ...SITE_GENERATOR_EXTRA_PATHS])].sort();
}

/**
 * Mede a defasagem do checkout. Fail-CLOSED quando não consegue medir
 * (`origin/master` ausente, git quebrado, fecho de imports ilegível): o
 * caminho de publicação cria o worktree a partir de `origin/master` de
 * qualquer forma, então sem esse ref ele falharia mais adiante — recusar aqui
 * só antecipa com motivo melhor. Fetch falho é fail-soft: compara contra o
 * ref local e sinaliza `fetchFailed`.
 *
 * #9828: estar N commits atrás só é `stale` se algum desses commits mexe num
 * caminho do gerador (`git diff --name-only HEAD...origin/master -- <paths>`,
 * três pontos = só o que `origin/master` trouxe desde o merge-base, ignorando
 * commits locais). Antes, qualquer merge entre o `sync-code.ts` do Stage 5 e
 * o §6b-site (10-50 min) recusava a página — 261001/261005/261006 teriam
 * saído com exit 3 por commits que não tocavam o gerador.
 * `generatorPaths` é injetável pra teste; default = `siteGeneratorDependencyPaths(rootDir)`.
 */
export function checkCodeFreshness(
  rootDir: string,
  git: GitRunner = defaultGitRunner,
  generatorPaths?: readonly string[],
): CodeFreshness {
  let fetchFailed = false;
  try {
    git(["fetch", "origin", "master"], rootDir);
  } catch {
    fetchFailed = true;
  }
  let behindBy: number;
  try {
    const raw = git(["rev-list", "--count", "HEAD..origin/master"], rootDir).trim();
    behindBy = Number(raw);
    if (raw === "" || !Number.isInteger(behindBy) || behindBy < 0) {
      return { stale: true, behindBy: -1, fetchFailed, error: `saída inesperada de rev-list: '${raw}'` };
    }
  } catch (e) {
    return { stale: true, behindBy: -1, fetchFailed, error: (e as Error).message };
  }
  if (behindBy === 0) return { stale: false, behindBy, fetchFailed, generatorFilesChanged: [] };
  try {
    const paths = generatorPaths ?? siteGeneratorDependencyPaths(rootDir);
    if (paths.length === 0) throw new Error("lista de caminhos do gerador vazia");
    const out = git(["diff", "--name-only", "HEAD...origin/master", "--", ...paths], rootDir);
    const changed = out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    return { stale: changed.length > 0, behindBy, fetchFailed, generatorFilesChanged: changed };
  } catch (e) {
    return {
      stale: true,
      behindBy,
      fetchFailed,
      error: `não deu pra medir se os ${behindBy} commit(s) tocam o gerador: ${(e as Error).message}`,
    };
  }
}

/** Motivo acionável (vira `reason` do `code: 3`) — `null` quando o código está em dia. */
export function staleCodeRefusalReason(f: CodeFreshness): string | null {
  if (!f.stale) return null;
  const changed = f.generatorFilesChanged ?? [];
  const shown = changed.slice(0, 5).join(", ") + (changed.length > 5 ? `, +${changed.length - 5}` : "");
  const what =
    f.behindBy > 0 && !f.error
      ? `checkout ${f.behindBy} commit(s) atrás de origin/master, mudando o gerador da página (${shown})`
      : `não foi possível medir a defasagem do checkout contra origin/master (${f.error ?? "erro desconhecido"})`;
  return (
    `código defasado (#9821): ${what} — publicação recusada antes de gerar qualquer página, porque ` +
    `página/home/archive seriam gerados com o gerador velho (incidente 261007: seta proibida pelo #9721 ` +
    `regerada em 12 páginas). Rode \`npx tsx scripts/sync-code.ts\` e confira que saiu em dia ` +
    `(\`commits_behind: 0\`); se o outcome for \`protected_config_dirty\` (#9276), commite ou descarte a ` +
    `edição local de platform.config.json e rode de novo. Depois re-rode este script. ` +
    `(Rodado sem \`--${NO_FRESH_CODE_FALLBACK_FLAG}\`, o script já tenta sozinho um worktree limpo em ` +
    `origin/master antes de recusar — #9963.) ` +
    `Emergência consciente: \`--allow-stale-code\` pula este guard.` +
    (f.fetchFailed ? " (aviso: `git fetch origin master` falhou — comparação feita contra o ref local.)" : "")
  );
}

/**
 * #9963: variável que o pai do fallback seta pro filho — caminho do checkout
 * hospedeiro (o que estava defasado). Presente = este processo roda num
 * worktree TEMPORÁRIO de código fresco, que o pai remove ao fim.
 */
export const FRESH_CODE_HOST_ROOT_ENV = "DIARIA_SITE_PAGE_HOST_ROOT";

/** #9963: flag que o pai passa ao filho — impede o fallback de recursar. */
export const NO_FRESH_CODE_FALLBACK_FLAG = "no-fresh-code-fallback";

/**
 * #9963: de onde o waiter do #9593 deve rodar. Dentro do worktree de código
 * fresco, ele roda do checkout HOSPEDEIRO (o worktree some quando o filho
 * termina, e o waiter vive até 35min). O código do waiter só espera CI e
 * mergeia — não gera página —, então rodar a versão do hospedeiro não reabre
 * o problema do #9821. Puro.
 */
export function resolveWaiterLaunch(
  rootDir: string,
  selfScript: string,
  env: NodeJS.ProcessEnv,
  exists: (p: string) => boolean,
): { rootDir: string; scriptPath: string } {
  const host = env[FRESH_CODE_HOST_ROOT_ENV];
  if (host) {
    const hostScript = join(host, "scripts", "publish-edition-site-page.ts");
    if (exists(hostScript)) return { rootDir: host, scriptPath: hostScript };
  }
  return { rootDir, scriptPath: selfScript };
}

/**
 * #9963: argv do filho — `--edition-dir` absoluto (o filho resolve caminhos
 * relativos contra o worktree, não contra o hospedeiro) e a flag anti-recursão.
 * Aceita `--edition-dir X` e `--edition-dir=X`. Puro.
 */
export function freshCodeChildArgv(argv: string[], editionDirAbs: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--edition-dir") {
      out.push("--edition-dir", editionDirAbs);
      i++;
      continue;
    }
    if (a.startsWith("--edition-dir=")) {
      out.push("--edition-dir", editionDirAbs);
      continue;
    }
    if (a === `--${NO_FRESH_CODE_FALLBACK_FLAG}`) continue;
    out.push(a);
  }
  out.push(`--${NO_FRESH_CODE_FALLBACK_FLAG}`);
  return out;
}

/** Diretórios fora do git que o filho precisa enxergar no worktree (link pro hospedeiro). */
export const FRESH_CODE_LINKED_DIRS = ["node_modules", "data"] as const;

export interface FreshCodeFallbackDeps {
  git: GitRunner;
  mkTemp: () => string;
  exists: (p: string) => boolean;
  /** Cria `linkPath` apontando pra `target` (symlink de diretório; junction no Windows). */
  link: (target: string, linkPath: string) => void;
  /**
   * Remove SÓ o link (nunca o conteúdo do alvo) e devolve `true` se ele sumiu.
   * Chamado antes de qualquer remoção do worktree — remoção recursiva com o
   * link no lugar poderia atravessar uma junction e esvaziar o `node_modules`/
   * `data` do hospedeiro (classe do #7763).
   */
  unlink: (linkPath: string) => boolean;
  /** Roda o script do worktree com o argv dado; devolve o exit (`null` = não iniciou). */
  runChild: (args: { cwd: string; scriptPath: string; argv: string[]; hostRoot: string }) => number | null;
  /**
   * Grava um state PROVISÓRIO (`code: 3`, "filho não gravou o resultado")
   * antes de lançar o filho, que o sobrescreve ao terminar. Sem isto, um filho
   * que morre antes de gravar deixaria o state de uma chamada ANTERIOR, e o
   * invariant do #7283 leria um resultado velho (self-review do PR #9971).
   */
  writePendingState: (editionDirAbs: string) => void;
  /** Remove o diretório do worktree (já sem links) — fallback quando `git worktree remove` falha. */
  rmDir: (p: string) => void;
  log: (line: string) => void;
}

export type FreshCodeFallbackResult = { ran: true; exitCode: number } | { ran: false; reason: string };

/**
 * #9963: quando o guard #9821 recusa (checkout defasado), em vez de devolver
 * `code: 3` e deixar a página sem publicar até alguém agir, re-roda ESTE
 * script a partir de um worktree temporário em `origin/master` (já buscado
 * pelo `checkCodeFreshness`) — o código do gerador fica em dia sem depender
 * do estado do checkout compartilhado (sujeira de outra sessão, stash preso,
 * `protected_config_dirty`). Automatiza o workaround manual do incidente
 * 261009 (PR #9951).
 *
 * `node_modules/` e `data/` (fora do git) entram como link pro hospedeiro.
 * O filho recebe `--edition-dir` absoluto e `--no-fresh-code-fallback`; ele
 * grava sozinho `_internal/site-page-published.json` e imprime o JSON do
 * resultado. Limpeza: links desfeitos PRIMEIRO; se algum não sair, o worktree
 * fica no disco (com aviso) em vez de arriscar uma remoção que atravesse o
 * link. `ran: false` = o fallback não chegou a rodar o filho (worktree,
 * link ou spawn falhou) — o chamador devolve a recusa original.
 */
export function runWithFreshCodeWorktree(
  hostRoot: string,
  argv: string[],
  editionDirAbs: string,
  deps: FreshCodeFallbackDeps,
): FreshCodeFallbackResult {
  const wt = deps.mkTemp();
  try {
    deps.git(["worktree", "add", "--detach", wt, "origin/master"], hostRoot);
  } catch (e) {
    try {
      deps.rmDir(wt);
    } catch {
      /* fail-soft */
    }
    return { ran: false, reason: `git worktree add em origin/master falhou: ${(e as Error).message}` };
  }
  const linked: string[] = [];
  let result: FreshCodeFallbackResult;
  try {
    for (const name of FRESH_CODE_LINKED_DIRS) {
      const target = join(hostRoot, name);
      if (!deps.exists(target)) {
        if (name === "node_modules") throw new Error(`${target} ausente — sem dependências pro filho`);
        continue;
      }
      const linkPath = join(wt, name);
      deps.link(target, linkPath);
      linked.push(linkPath);
    }
    deps.log(`código defasado (#9821) — re-rodando a partir de worktree limpo em origin/master: ${wt} (#9963)`);
    deps.writePendingState(editionDirAbs);
    const status = deps.runChild({
      cwd: wt,
      scriptPath: join(wt, "scripts", "publish-edition-site-page.ts"),
      argv: freshCodeChildArgv(argv, editionDirAbs),
      hostRoot,
    });
    result = status === null ? { ran: false, reason: "processo filho não iniciou" } : { ran: true, exitCode: status };
  } catch (e) {
    result = { ran: false, reason: (e as Error).message };
  }
  // Limpeza: links primeiro; só remove o worktree se TODOS saíram.
  const stuck = linked.filter((l) => !deps.unlink(l));
  if (stuck.length > 0) {
    deps.log(
      `aviso: não consegui desfazer ${stuck.join(", ")} — worktree ${wt} mantido no disco pra não atravessar o ` +
        `link na remoção; remova o link à mão e depois \`git worktree remove --force ${wt}\` (#9963)`,
    );
    return result;
  }
  try {
    deps.git(["worktree", "remove", "--force", wt], hostRoot);
  } catch {
    try {
      deps.rmDir(wt);
    } catch {
      /* fail-soft */
    }
    try {
      deps.git(["worktree", "prune"], hostRoot);
    } catch {
      /* higiene, nunca bloqueio */
    }
  }
  return result;
}

/** Deps reais do fallback #9963. */
export function defaultFreshCodeFallbackDeps(git: GitRunner = defaultGitRunner): FreshCodeFallbackDeps {
  return {
    git,
    mkTemp: () => mkdtempSync(join(tmpdir(), "diaria-site-page-code-")),
    exists: existsSync,
    link: (target, linkPath) => symlinkSync(target, linkPath, process.platform === "win32" ? "junction" : "dir"),
    unlink: (linkPath) => {
      try {
        if (!lstatSync(linkPath).isSymbolicLink()) return false; // não é link: nunca remover conteúdo
      } catch {
        return true; // já não existe
      }
      try {
        unlinkSync(linkPath);
      } catch {
        try {
          rmdirSync(linkPath); // junction no Windows: remove só o ponto de junção
        } catch {
          return false;
        }
      }
      try {
        lstatSync(linkPath);
        return false;
      } catch {
        return true;
      }
    },
    runChild: ({ cwd, scriptPath, argv, hostRoot }) => {
      const r = spawnSync(process.execPath, ["--import", "tsx", scriptPath, ...argv], {
        cwd,
        stdio: "inherit",
        windowsHide: true,
        env: { ...process.env, [FRESH_CODE_HOST_ROOT_ENV]: hostRoot },
      });
      if (r.error) return null; // não iniciou
      return r.status ?? 1; // morto por sinal: rodou, falhou
    },
    writePendingState: (editionDirAbs) =>
      writeSitePageState(editionDirAbs, { code: 3, reason: FRESH_CODE_PENDING_REASON }),
    rmDir: (p) => rmSync(p, { recursive: true, force: true }),
    log: (line) => process.stderr.write(`[site-page] ${line}\n`),
  };
}

/** #9963: motivo do state provisório — só sobrevive se o filho morrer sem gravar o dele. */
export const FRESH_CODE_PENDING_REASON =
  "fallback em worktree limpo (#9963) lançou o processo filho, mas ele terminou sem gravar o resultado " +
  "(crash/erro de import antes do fim) — rode de novo e confira o stderr";

/** Roda `gh`, síncrono, capturando stdout como string. Injetável pra teste. */
export type GhRunner = (args: string[], cwd: string) => string;

export const defaultGhRunner: GhRunner = (args, cwd) =>
  execFileSync("gh", args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).toString("utf8"); // #13559

/** Nome da branch dedicada de publicação de página, sempre determinístico a partir do slug. */
function sitePublishBranch(slug: string): string {
  return `site-publish/${slug}`;
}

/**
 * #6454: `index.html` da home mora sempre no MESMO diretório de
 * `sitemap.xml` (ambos em `workers/site/public/`) — deriva o path relativo
 * um do outro em vez de aceitar um 2º parâmetro de CLI/flag redundante.
 * Puro, forward-slash sempre (mesma convenção do resto do módulo — ver
 * comentário de `pathsToStage` em `commitAndPushSitePage`).
 */
export function homePageRelPathFromSitemap(sitemapRelPath: string): string {
  const lastSlash = sitemapRelPath.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : sitemapRelPath.slice(0, lastSlash + 1);
  return `${dir}index.html`;
}

/**
 * #8645: `archive/` (o índice paginado do acervo — `gen-archive-index.ts`)
 * mora sempre no MESMO diretório de `sitemap.xml`, mesma convenção de
 * `homePageRelPathFromSitemap` logo acima. Devolve o diretório inteiro (não
 * um arquivo) — `commitAndPushSitePage` faz `git add` num pathspec de
 * diretório, que cobre novas páginas do índice E remoções (poda de páginas
 * órfãs, ver `gen-archive-index.ts`).
 */
export function archiveIndexRelDirFromSitemap(sitemapRelPath: string): string {
  const lastSlash = sitemapRelPath.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : sitemapRelPath.slice(0, lastSlash + 1);
  return `${dir}archive`;
}

/**
 * Roda `npx tsx scripts/lib/session-registry.ts merge-lock-*`, síncrono,
 * mesmo mecanismo/script que `merge-train-live.ts` usa pro merge lock
 * cross-sessão (#6626). Nunca lança em "denied" (exit 1 — outra sessão
 * segura o lock, concorrência esperada) — só em erro genuíno de spawn/I/O
 * (script ausente, `npx`/`tsx` quebrado). Injetável pra teste (nunca chama
 * o subprocesso de verdade fora de `defaultLockRunner`).
 */
export type LockRunner = (args: string[], cwd: string) => { ok: boolean; stdout: string; stderr: string };

/** Mesmo timeout individual por chamada que `merge-train-live.ts:107` usa
 * pro runner real (`spawnSync(..., { timeout: 60_000 })`) — sem isso, o
 * retry loop bounded (3 tentativas) de `acquireSitePublishLock` não é de
 * fato bounded: uma única chamada travada (`npx`/`tsx` pendurado) bloqueia
 * pra sempre (#6630). */
const LOCK_RUNNER_TIMEOUT_MS = 60_000;

/** Assinatura mínima de `execFileSync` usada por `createExecFileSyncLockRunner` —
 * injetável pra teste de regressão do #6630 sem tocar o subprocesso real.
 * `windowsHide: true` literal (não `boolean`) desde o #13592: este runner roda
 * dentro do waiter destacado, e o tipo é que garante a flag em toda chamada.
 * Nome próprio (era `ExecFileSyncFn`, homônimo do tipo de `lib/exec-mode.ts`
 * com outro rigor). */
export type LockRunnerExecFn = (
  cmd: string,
  args: string[],
  options: { cwd: string; stdio: ["ignore", "pipe", "pipe"]; timeout: number; windowsHide: true; shell?: boolean },
) => Buffer | string;

/**
 * Deriva `shell: true` pro `execFileSync` de `npx` — puro e testável sem
 * depender de `process.platform` real (#6899). No Windows, `npx` resolve
 * pra `npx.cmd`, não um executável direto: `execFileSync("npx", ...)` sem
 * `shell: true` lança `ENOENT` (Windows CreateProcess não sabe rodar um
 * `.cmd` como se fosse `.exe`) — e `execFileSync("npx.cmd", ...)` sem shell
 * lança `EINVAL` (Windows exige o shell pra interpretar batch files
 * corretamente). A única combinação que funciona nos dois SOs é manter
 * `cmd: "npx"` e ligar `shell: true` só no win32; em POSIX (`linux`/`darwin`,
 * onde `npx` já é um executável/symlink direto) `shell: true` é
 * desnecessário e reintroduziria o risco de escaping do shell à toa.
 */
export function needsShellForNpx(platform: NodeJS.Platform): boolean {
  return platform === "win32";
}

/** Fábrica do `LockRunner` real, parametrizada pela função de exec (default
 * `execFileSync` de `node:child_process`) só pra permitir o teste de
 * regressão do #6630/#6899 inspecionar as opções passadas sem invocar
 * processo de verdade. `defaultLockRunner` abaixo é
 * `createExecFileSyncLockRunner()` — nenhum comportamento de produção muda.
 * `platform` é injetável pelo mesmo motivo (default `process.platform`
 * real; teste passa `"win32"`/`"linux"` explícito pra ser determinístico
 * em qualquer SO que rode o CI). */
export function createExecFileSyncLockRunner(
  exec: LockRunnerExecFn = execFileSync,
  platform: NodeJS.Platform = process.platform,
): LockRunner {
  const shell = needsShellForNpx(platform);
  return (args, cwd) => {
    try {
      const stdout = exec("npx", ["tsx", "scripts/lib/session-registry.ts", ...args], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: LOCK_RUNNER_TIMEOUT_MS,
        windowsHide: true, // #13559
        ...(shell ? { shell: true } : {}),
      }).toString("utf8");
      return { ok: true, stdout, stderr: "" };
    } catch (e) {
      const err = e as { status?: number | null; stdout?: Buffer | string; stderr?: Buffer | string };
      return {
        ok: false,
        stdout: err.stdout ? err.stdout.toString() : "",
        stderr: err.stderr ? err.stderr.toString() : "",
      };
    }
  };
}

const defaultLockRunner: LockRunner = createExecFileSyncLockRunner();

/**
 * Pausa síncrona real (`Atomics.wait` sobre um `SharedArrayBuffer` — não
 * precisa de `node:timers/promises`, então o retry de lock continua
 * síncrono como o resto de `commitAndPushSitePage`, sem forçar a função
 * inteira a virar `async`). Injetável pra teste — a suíte nunca dorme de
 * verdade.
 */
export type SleepFn = (ms: number) => void;

const defaultSleep: SleepFn = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// #6626: bounded e curto — mesma disciplina do `MAX_LOCK_RETRIES`/
// `LOCK_RETRY_DELAY_MS` de `merge-train-live.ts`, mas pra uma janela bem
// mais curta (troca de checkout, não um merge inteiro), então o retry
// também é mais curto.
const SITE_PUBLISH_LOCK_RETRY_ATTEMPTS = 3;
const SITE_PUBLISH_LOCK_RETRY_DELAY_MS = 5_000;

/**
 * Adquire o merge lock cross-sessão (#6626) antes de mexer no checkout
 * compartilhado — mesma classe de proteção que `merge-train-live.ts` já usa
 * em torno de "manipular o checkout compartilhado temporariamente pra uma
 * ação git ligada a `master`" (ver docblock de `commitAndPushSitePage`).
 *
 * A identidade usada aqui (`sessionId`) é local a ESTA chamada
 * (`randomUUID`, gerada uma vez em `commitAndPushSitePage`) — não precisa
 * ser a sessão real do coordenador: o lock serializa qualquer contestante
 * que tente adquiri-lo, não só quem sabe o session-id de quem o detém, e
 * não há reentrância dentro desta função (1 acquire, 1 release, sempre o
 * mesmo id).
 *
 * Retry curto e bounded só pro caso comum de contenção transitória
 * (`merge-lock-acquire` nega quando OUTRA sessão segura o lock — não é
 * erro, é concorrência esperada); lança se esgotar as tentativas, antes de
 * tocar qualquer arquivo/branch.
 *
 * #6703 achado 1: `res.ok === false` conflava dois casos bem diferentes —
 * "negado, outra sessão detém o lock" (exit 1 do script, esperado sob
 * concorrência) e "erro de infra" (crash do `npx tsx`, script ausente,
 * timeout de 60s do `LockRunner` — ver `LOCK_RUNNER_TIMEOUT_MS`). A
 * mensagem final SEMPRE afirmava a 1ª causa, mesmo quando o erro real era
 * infra quebrada. Mesma discriminação denied-vs-infra-error que
 * `merge-train-live.ts` (`mergeTrainBatch`/`mergeSoloPr`) já faz via regex
 * `/denied/i` em stdout/stderr — reusada aqui em vez de reinventada.
 */
function acquireSitePublishLock(rootDir: string, sessionId: string, lock: LockRunner, sleep: SleepFn): void {
  let lastDenied = false;
  let lastDetail = "sem detalhe";
  for (let attempt = 1; attempt <= SITE_PUBLISH_LOCK_RETRY_ATTEMPTS; attempt++) {
    const res = lock(["merge-lock-acquire", "--session-id", sessionId], rootDir);
    if (res.ok) return;
    lastDenied = /denied/i.test(res.stdout) || /denied/i.test(res.stderr);
    lastDetail = res.stderr || res.stdout || "sem detalhe";
    if (attempt < SITE_PUBLISH_LOCK_RETRY_ATTEMPTS) sleep(SITE_PUBLISH_LOCK_RETRY_DELAY_MS);
  }
  if (lastDenied) {
    throw new Error(
      `merge lock não adquirido após ${SITE_PUBLISH_LOCK_RETRY_ATTEMPTS} tentativas (#6626) — outra sessão detém ` +
        "o checkout compartilhado agora. Commit/push de site-page abortado antes de tocar qualquer arquivo/branch.",
    );
  }
  throw new Error(
    `merge-lock-acquire falhou após ${SITE_PUBLISH_LOCK_RETRY_ATTEMPTS} tentativas por erro de infra (#6703) — ` +
      `não é contenção de outra sessão, causa não identificada: ${lastDetail}. Commit/push de site-page ` +
      "abortado antes de tocar qualquer arquivo/branch.",
  );
}

/**
 * Libera o merge lock adquirido por `acquireSitePublishLock`. Fail-soft de
 * propósito: uma falha ao liberar nunca deve mascarar o resultado real do
 * commit/push que já aconteceu (o `finally` que chama isto não pode lançar
 * por cima de um erro genuíno em curso) — loga em stderr e segue. Um lock
 * preso expira sozinho pelo TTL do `session-registry` (mesma rede de
 * segurança que qualquer outro consumidor do merge lock já depende).
 */
function releaseSitePublishLock(rootDir: string, sessionId: string, lock: LockRunner): void {
  const res = lock(["merge-lock-release", "--session-id", sessionId], rootDir);
  if (!res.ok) {
    process.stderr.write(
      `[site-page] aviso: merge-lock-release falhou (${res.stderr || res.stdout || "sem detalhe"}) — o TTL expira sozinho.\n`,
    );
  }
}

/**
 * Renova o TTL do lock adquirido por `acquireSitePublishLock` (#6703 achado
 * 2). `MERGE_LOCK_TTL_MS` (2min, `session-registry.ts`) foi dimensionado
 * pra "gh pr merge + git pull" — a janela protegida aqui é mais longa
 * (`checkout -B` + `add` + `commit` + `push --force-with-lease` + `gh pr
 * list` + `gh pr create` + `checkout` de volta, múltiplos round-trips de
 * rede), podendo ultrapassar o TTL original. `renewMergeLock`
 * (`session-registry.ts merge-lock-renew`) só estende um hold que a PRÓPRIA
 * sessão já detém — nunca cria um hold novo, nunca rouba lock alheio (ver
 * docblock de `renewMergeLock`). Fail-soft, mesmo padrão de
 * `releaseSitePublishLock`: uma falha de renovação não pode abortar a
 * janela no meio (deixaria o checkout preso em `site-publish/{slug}` sem
 * nunca voltar pro branch original) — loga em stderr e segue; o pior caso é
 * a mesma corrida que o TTL já aceitava antes de existir renovação.
 */
function renewSitePublishLock(rootDir: string, sessionId: string, lock: LockRunner): void {
  const res = lock(["merge-lock-renew", "--session-id", sessionId], rootDir);
  if (!res.ok) {
    process.stderr.write(
      `[site-page] aviso: merge-lock-renew falhou (${res.stderr || res.stdout || "sem detalhe"}) — TTL pode ` +
        "expirar antes do fim da janela protegida.\n",
    );
  }
}

/**
 * Pura: extrai o número do PR de uma URL `https://github.com/{org}/{repo}/pull/{N}`
 * (o formato que `gh pr create` imprime em stdout) — evita uma 2ª chamada de
 * rede (`gh pr view`/`gh pr list`) só pra descobrir o número que a própria
 * URL já carrega. `undefined` pra qualquer entrada que não bata o formato
 * (URL ausente, malformada, ou de outro path do GitHub) — nunca lança.
 */
export function parsePrNumberFromUrl(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const m = /\/pull\/(\d+)(?:[/?#]|$)/.exec(url);
  return m ? Number(m[1]) : undefined;
}

/**
 * Corpo do PR de publicação de página — documenta o mecanismo atual
 * (#8158, revoga o #6598) diretamente no PR, pro coordenador de uma rodada
 * overnight/develop futura (ou o editor) entender o porquê sem precisar
 * caçar a issue, mesmo que o auto-merge abaixo não confirme a tempo e o PR
 * acabe ficando aberto de qualquer forma.
 */
export function buildSitePagePrBody(slug: string): string {
  return [
    `Publica a página \`/p/${slug}\` no acervo do site (Worker \`diaria-site\`).`,
    "",
    "Gerado automaticamente por `scripts/publish-edition-site-page.ts` (Stage 6).",
    "",
    "**Mecanismo (#6598):** branch dedicada + PR, nunca push direto em `master` — " +
      "`master` passou a exigir PR (ruleset `GH013`) em 260828, e o push direto que " +
      "este script fazia antes (#6202) começou a ser rejeitado.",
    "",
    "**Auto-merge (#8158, revoga o #6598):** o próprio script espera o CI e mergeia " +
      "sozinho quando fica verde — o diff é sempre 100% artefato gerado por template " +
      "(HTML, 1 linha de `sitemap.xml` e, se a data já chegou, a nav das edições vizinhas), sem julgamento editorial, mesma categoria de " +
      "isenção de review do PR-trem/PR de resgate. Se o CI não convergir a tempo ou " +
      "vier vermelho, o PR fica aberto pra revisão manual — mesmo fallback que era o " +
      "comportamento único antes do #8158.",
    "",
    "**Nav das vizinhas (#17756):** a edição anterior só aponta para ela quando a data da edição já chegou; " +
      "antes disso quem grava o link é o `regen-home.yml` das 06:00 BRT.",
    "",
    "Refs #6202, #6598, #8158",
    "",
    "removal-declaration: nada — artefato gerado por template (página da edição + regen de home/archive/sitemap)",
  ].join("\n");
}

/** Espera síncrona do CI dentro da chamada do Stage 6 (#8158). */
export const SITE_PAGE_CI_SYNC_WAIT_MS = 120_000;
/**
 * #9593: janela do waiter em background — cobre o job `test` (~12min medido
 * no PR #9588) com folga de quase 3×. Ainda termina horas antes do envio das
 * 06:00 BRT (o Stage 6 roda na véspera).
 */
export const SITE_PAGE_CI_BACKGROUND_WAIT_MS = 35 * 60_000;
/** #9593: intervalo de poll do waiter — 15s basta pra um job de ~12min e
 * mantém o total de chamadas `gh pr view` em ~140 no pior caso. */
export const SITE_PAGE_CI_BACKGROUND_POLL_MS = 15_000;

export interface MergeAttemptResult {
  merged: boolean;
  reason: string;
  /** #9593: `true` só quando o CI seguia `pending` no fim da janela — o
   * único desfecho em que esperar mais pode resolver (vermelho, conflito,
   * erro de `gh` e PR fechado não se resolvem esperando). */
  timedOut?: boolean;
  /** #10160: `true` só quando o `gh pr view` falhou (estado do PR
   * DESCONHECIDO) — distingue "não deu pra verificar" de "CI vermelho /
   * conflito / PR fechado" pra trava do Stage 6 (`check-site-page-pr-gate.ts`),
   * que nunca trata o desconhecido como mergeado. */
  ghError?: boolean;
}

/**
 * #9621 item 2: o merge lock que o waiter segura em volta do `gh pr merge`.
 * `acquire` devolve `false` quando outro dono segura o lock (ou em erro de
 * I/O — nunca assumir posse de um estado que não deu pra ler); `release` só
 * libera o que é deste dono. Injetável: testes nunca tocam `data/sessions/`.
 */
export interface SitePageMergeLock {
  acquire: () => boolean;
  release: () => void;
  /** #14276: motivo da última recusa do `acquire` (quem segura, backend,
   * erro de infra), para o desfecho "lock ocupado" do waiter dizer POR QUÊ.
   * Opcional: locks injetados nos testes não precisam informar. */
  lastDenial?: () => string | undefined;
}

/**
 * Lock real: o MESMO merge lock de `session-registry merge-lock-acquire`,
 * pela MESMA porta — o CLI, que põe o D1 na frente (#12842) e usa o arquivo
 * `data/sessions/.merge-lock.json` (TTL 2min) como espelho e fallback. O dono
 * é próprio por processo: o waiter não é sessão registrada, então o id é
 * sintético e nunca colide com o `session_id` de um coordenador.
 *
 * #14276: até aqui o waiter chamava `acquireMergeLock` direto, que só olha o
 * arquivo local. Na edição 261127 ele (e o `check-site-page-pr-gate.ts`, que
 * monta o lock por esta mesma função) ficou ~1h20 em "merge lock ocupado"
 * enquanto o `merge-lock-acquire` manual, pelo CLI, adquiriu de primeira: o
 * D1 concedeu e o arquivo local estava ilegível. O caminho do arquivo sozinho
 * não tem a autoridade do D1 para passar por cima de um espelho defasado ou
 * ilegível, e recusava sem dizer o motivo. Com o CLI, o waiter decide igual
 * aos coordenadores, segura o lock também no D1 (exclusão entre máquinas) e
 * a recusa guarda o texto do CLI (`lastDenial`), que nomeia quem segura.
 *
 * `data/` ausente no `rootDir` (junction não montada) = lock indisponível
 * (`acquire` → `false`, com aviso no stderr/log do waiter): o
 * `mkdirSync(recursive)` do session-registry criaria um `data/sessions/`
 * REAL no lugar da junction, mascarando a junction ausente (review do PR
 * #9695). O waiter segue no poll até o deadline e termina `timedOut`, que
 * dispara o alerta do #9616 — falha alta, nunca merge fora do lock.
 */
export function makeSessionRegistryMergeLock(
  rootDir: string,
  prNumber: number,
  lock: LockRunner = defaultLockRunner,
  warn: (msg: string) => void = (msg) => process.stderr.write(msg),
): SitePageMergeLock {
  const owner = `site-page-merge-waiter:pr-${prNumber}:pid-${process.pid}`;
  let lastDenial: string | undefined;
  let lastLogged: string | undefined;
  return {
    acquire: () => {
      if (!existsSync(join(rootDir, "data"))) {
        lastDenial = `${join(rootDir, "data")} ausente (junction data/ não montada)`;
        warn(
          `[site-page-merge-waiter] ${join(rootDir, "data")} ausente — junction data/ não montada; merge lock indisponível, não mergeio fora dele\n`,
        );
        return false;
      }
      const res = lock(["merge-lock-acquire", "--session-id", owner], rootDir);
      if (res.ok) {
        lastDenial = undefined;
        return true;
      }
      const denied = /denied/i.test(res.stdout) || /denied/i.test(res.stderr);
      const detail = `${res.stdout}\n${res.stderr}`.replace(/\s+/g, " ").trim() || "sem detalhe";
      lastDenial = `${denied ? "negado" : "erro de infra (não é contenção)"}: ${detail}`;
      // Uma linha por motivo distinto: o poll roda a cada 5s por até 35min.
      if (lastDenial !== lastLogged) {
        lastLogged = lastDenial;
        warn(`[site-page-merge-waiter] merge-lock-acquire PR #${prNumber} ${lastDenial}\n`);
      }
      return false;
    },
    release: () => {
      const res = lock(["merge-lock-release", "--session-id", owner], rootDir);
      if (!res.ok) {
        warn(
          `[site-page-merge-waiter] aviso: merge-lock-release falhou (${res.stderr || res.stdout || "sem detalhe"}) — o TTL expira sozinho.\n`,
        );
      }
    },
    lastDenial: () => lastDenial,
  };
}

/**
 * #9593: dispara o waiter destacado que continua esperando o CI depois que
 * a chamada síncrona do Stage 6 devolveu. Devolve o PID (informativo) ou
 * lança se o spawn falhar — o caller trata como fail-soft.
 */
export type MergeWaiterSpawner = (args: { rootDir: string; prNumber: number; editionDir?: string }) => {
  pid?: number;
  /** #12284: `true` = nenhum waiter disparado; o CHAMADOR espera o merge
   * (`--merge-pr` em foreground). Ver `deferredMergeWaiterSpawner`. */
  deferred?: boolean;
};

/** #12284: flag que troca o waiter destacado por `deferredMergeWaiterSpawner`. */
export const NO_MERGE_WAITER_FLAG = "no-merge-waiter";

/**
 * #12284: não dispara waiter nenhum — o chamador roda `--merge-pr N` em
 * foreground depois que este processo termina. Para quem roda dentro de um
 * unit systemd `Type=oneshot` (`Diaria-Video-D1-Link-Watch`): com o
 * `KillMode=control-group` padrão, o systemd mata o cgroup inteiro quando o
 * processo principal sai, e `detached`/`setsid` não tira o filho do cgroup —
 * o waiter destacado morreria junto com a task e o PR ficaria aberto.
 */
export const deferredMergeWaiterSpawner: MergeWaiterSpawner = () => ({ deferred: true });

/**
 * Spawner real: o PRÓPRIO script em modo `--merge-pr`, com o mesmo node e os
 * mesmos `execArgv` (o loader do tsx vem neles — `npx tsx` roda o script num
 * node filho com `--import`/`--require` do tsx), `detached` + `unref` pra
 * sobreviver ao fim do processo pai (e da chamada Bash do harness). stdout/
 * stderr vão pra `_internal/site-page-merge-waiter.log` da edição quando há
 * `editionDir`; senão, descartados.
 *
 * **Por que não o auto-merge nativo do GitHub (`gh pr merge --auto`)** —
 * o ruleset de `master` exige só o check `test` (desde 28/12/2026, #16376).
 * O auto-merge esperaria por ele e ignoraria os demais, pulando o gate que o
 * #8158 exige (`evaluatePrChecksGate` sobre TODOS os checks).
 */
export const defaultMergeWaiterSpawner: MergeWaiterSpawner = ({ rootDir: rootDirIn, prNumber, editionDir }) => {
  // #9963: rodando dentro do worktree de código fresco (fallback do guard
  // #9821), o pai remove esse worktree assim que este processo termina — o
  // waiter (até 35min) roda a partir do checkout HOSPEDEIRO.
  const { rootDir, scriptPath } = resolveWaiterLaunch(rootDirIn, fileURLToPath(import.meta.url), process.env, existsSync);
  const args = [...process.execArgv, scriptPath, "--merge-pr", String(prNumber)];
  let out: number | "ignore" = "ignore";
  if (editionDir) {
    args.push("--edition-dir", editionDir);
    try {
      mkdirSync(join(editionDir, "_internal"), { recursive: true });
      out = openSync(join(editionDir, "_internal", "site-page-merge-waiter.log"), "a");
    } catch {
      out = "ignore";
    }
  }
  const child = spawn(process.execPath, args, {
    cwd: rootDir,
    detached: true,
    // #9616: sem isto, no Windows o filho destacado ganha console próprio por
    // até 35min (classe do #7106).
    windowsHide: true,
    stdio: ["ignore", out, out],
  });
  child.unref();
  if (typeof out === "number") {
    try {
      closeSync(out);
    } catch {
      // fail-soft: o filho já herdou o fd.
    }
  }
  return { pid: child.pid };
};

/**
 * #9593: aplica o desfecho do waiter ao `_internal/site-page-published.json`
 * que a chamada síncrona gravou. Puro (testável sem disco). Só altera o state
 * quando o `prUrl` dele aponta pro MESMO PR — uma republicação posterior (outro
 * slug/PR) não pode ser sobrescrita por um waiter antigo. Devolve `null`
 * quando não há o que atualizar.
 */
export function applyMergeWaiterResult(
  state: Record<string, unknown>,
  prNumber: number,
  result: MergeAttemptResult,
  now: Date = new Date(),
  // #10160: a trava do Stage 6 (`check-site-page-pr-gate.ts`) reusa esta
  // função pra gravar o merge que ela mesma fez — o rótulo diz quem mergeou.
  sourceLabel: string = "waiter em background (#9593)",
): Record<string, unknown> | null {
  const statePr = parsePrNumberFromUrl(typeof state.prUrl === "string" ? state.prUrl : undefined);
  if (statePr !== prNumber) return null;
  // #9616: idempotência — um merge já registrado (por um 2º waiter que chegou
  // antes, ou pela própria chamada síncrona) nunca é rebaixado pra
  // `merged:false`. Merge é irreversível; o desfecho ruim de um waiter tardio
  // não pode apagá-lo do state file nem ressuscitar o `mergeBlocker`.
  if (state.merged === true && !result.merged) return null;
  const mergeReason = `${sourceLabel}: ${result.reason}`;
  const next: Record<string, unknown> = {
    ...state,
    merged: result.merged,
    mergeReason,
    merge_waiter_finished_at: now.toISOString(),
    status: sitePagePrStatus({
      merged: result.merged,
      prUrl: typeof state.prUrl === "string" ? state.prUrl : undefined,
    }),
  };
  const blocker = sitePageMergeBlocker({
    published: state.published === true,
    merged: result.merged,
    mergeReason,
    prUrl: typeof state.prUrl === "string" ? state.prUrl : undefined,
    slug: typeof state.slug === "string" ? state.slug : undefined,
  });
  if (blocker) next.mergeBlocker = blocker;
  else delete next.mergeBlocker;
  return next;
}

/**
 * #9616: o que o waiter sabe quando termina sem merge — insumo do alerta.
 */
export interface MergeWaiterFailure {
  prNumber: number;
  result: MergeAttemptResult;
  /** Diretório absoluto da edição, quando o waiter recebeu `--edition-dir`. */
  editionDirAbs?: string;
  slug?: string;
  prUrl?: string;
  /** Falha ao regravar `_internal/site-page-published.json`, se houve. */
  stateWriteError?: string;
}

/** #9616: canal de alerta do waiter — injetável (testes nunca tocam gh/Gmail). */
export type MergeWaiterAlerter = (failure: MergeWaiterFailure) => Promise<void>;

/** AAMMDD da edição a partir do path dela (`.../2610/261005`), ou `null`. */
function editionIdFromDir(editionDirAbs: string | undefined): string | null {
  if (!editionDirAbs) return null;
  const id = basename(editionDirAbs);
  return /^\d{6}$/.test(id) ? id : null;
}

/**
 * #9616: monta o achado do alerta (puro). `urgente` porque há envio em risco:
 * o `/p/{slug}` do e-mail das 06:00 dá 404 enquanto o PR não for mergeado, e
 * o gate do Stage 6 quase sempre já foi aprovado quando o waiter termina (o
 * job `test` leva ~12min) — não há mais ninguém olhando o state file.
 * `evento` porque o waiter roda uma vez só: ninguém re-checa a condição pra
 * auto-resolver a issue, então quem fecha é o humano que mergear.
 * Fingerprint por PR: 2 waiters do mesmo PR (resume do Stage 6) caem na mesma
 * issue, nunca em duas.
 */
export function buildMergeWaiterAlertFinding(failure: MergeWaiterFailure): NotifyEditorFinding {
  const { prNumber, result } = failure;
  const edition = editionIdFromDir(failure.editionDirAbs);
  const slug = failure.slug ?? "?";
  const prRef = failure.prUrl ?? `PR #${prNumber}`;
  const lines = [
    `O waiter em background (#9593) terminou SEM mergear o PR da página do site.`,
    ``,
    `- Edição: ${edition ?? "?"}`,
    `- PR: ${prRef}`,
    `- Página: /p/${slug}`,
    `- Motivo: ${result.reason}`,
  ];
  if (failure.stateWriteError) {
    lines.push(`- State file NÃO foi atualizado: ${failure.stateWriteError}`);
  }
  if (failure.editionDirAbs) {
    lines.push(`- Log do waiter: ${join(failure.editionDirAbs, "_internal", "site-page-merge-waiter.log")}`);
  }
  lines.push(
    ``,
    `Efeito: enquanto o PR não for mergeado, /p/${slug} (link de WhatsApp do e-mail) dá 404 no envio das 06:00.`,
    ``,
    `Ação: conferir o CI com \`gh pr view ${prNumber} --json state,statusCheckRollup\`, corrigir se vermelho/conflito e mergear com \`gh pr merge ${prNumber} --squash\`. Fechar esta issue depois do merge.`,
    ``,
    `Achado automático de \`scripts/publish-edition-site-page.ts --merge-pr\` (#9616).`,
  );
  return {
    check: "site-page-merge-waiter",
    fingerprint: `site-page-merge-waiter:pr-${prNumber}`,
    severity: "urgente",
    family: "evento",
    priority: "P1",
    subject: `Página do site: PR #${prNumber} não mergeado — /p/${slug} dá 404 no envio${edition ? ` (${edition})` : ""}`,
    body: lines.join("\n"),
  };
}

/**
 * #9616: alerta real — `log-event` nível error no `data/run-log.jsonl` (lido
 * pelo auto-reporter e por `/diaria-log`) + `notifyEditor` urgente (issue de
 * alarme; e-mail na criação). Nunca lança: o alerta é observabilidade, e o
 * waiter já terminou o trabalho dele.
 */
export function makeDefaultMergeWaiterAlerter(rootDir: string): MergeWaiterAlerter {
  return async (failure) => {
    const finding = buildMergeWaiterAlertFinding(failure);
    logEvent(
      {
        edition: editionIdFromDir(failure.editionDirAbs),
        stage: 6,
        agent: "publish-edition-site-page",
        level: "error",
        message: finding.subject,
        details: { pr: failure.prNumber, reason: failure.result.reason, stateWriteError: failure.stateWriteError },
      },
      rootDir,
    );
    try {
      const r = await notifyEditor(finding, { cwd: rootDir, rootDir });
      process.stderr.write(
        `[site-page] waiter: alerta registrado (issue ${r.issue?.action ?? "?"} #${r.issue?.issueNumber ?? "?"}, e-mail ${r.emailSent ? "enviado" : "não enviado"})\n`,
      );
    } catch (e) {
      process.stderr.write(`[site-page] waiter: alerta falhou (${(e as Error).message})\n`);
    }
  };
}

/**
 * #9593: modo `--merge-pr N [--edition-dir D]` — o corpo do waiter. Espera o
 * CI com a janela longa, mergeia se verde, e reflete o desfecho no state file
 * da edição. Nunca lança; exit 0 só quando mergeado.
 *
 * #9616: terminando SEM merge, dispara `alert` — o gate do Stage 6 já passou
 * quando o waiter termina, e sem isto o desfecho ruim só existia no state
 * file e no log, que ninguém lê depois do gate. Não alerta quando o state
 * file aponta pra OUTRO PR (republicação posterior assumiu a página) nem
 * quando ele já registra um merge (outro waiter chegou antes).
 */
export async function runMergeWaiter(
  rootDir: string,
  prNumber: number,
  editionDirAbs: string | undefined,
  gh: GhRunner = defaultGhRunner,
  sleep: SleepFn = defaultSleep,
  maxWaitMs: number = SITE_PAGE_CI_BACKGROUND_WAIT_MS,
  pollIntervalMs: number = SITE_PAGE_CI_BACKGROUND_POLL_MS,
  alert: MergeWaiterAlerter = makeDefaultMergeWaiterAlerter(rootDir),
  // #9621 item 2: opcional aqui (testes passam rootDir fictício); o `main()`
  // sempre injeta `makeSessionRegistryMergeLock`.
  mergeLock?: SitePageMergeLock,
): Promise<MergeAttemptResult> {
  // Pausa inicial: o CI estava `pending` há instantes (é por isso que o
  // waiter existe), e o processo pai ainda vai gravar o state file DEPOIS de
  // disparar este waiter — sem a pausa, um merge relâmpago aqui poderia ser
  // sobrescrito pelo `merged:false` que o pai grava logo em seguida.
  sleep(pollIntervalMs);
  // #10194: desistência quando uma republicação com slug novo marcou este PR.
  const superseded = (): boolean =>
    editionDirAbs !== undefined && readSupersededPrNumbers(editionDirAbs).includes(prNumber);
  const result = waitAndMergeSitePagePr(rootDir, prNumber, gh, sleep, maxWaitMs, pollIntervalMs, mergeLock, superseded);
  process.stderr.write(`[site-page] waiter PR #${prNumber}: merged=${result.merged} — ${result.reason}\n`);
  // PR substituído não mergeado é o desfecho esperado, não falha a alertar.
  let shouldAlert = !result.merged && !superseded();
  let slug: string | undefined;
  let prUrl: string | undefined;
  let stateWriteError: string | undefined;
  if (editionDirAbs) {
    const path = join(editionDirAbs, "_internal", "site-page-published.json");
    try {
      // Relido AGORA (não no início do waiter): é o estado mais recente que um
      // 2º waiter ou uma republicação podem ter gravado nos últimos 35min.
      const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      slug = typeof state.slug === "string" ? state.slug : undefined;
      prUrl = typeof state.prUrl === "string" ? state.prUrl : undefined;
      const next = applyMergeWaiterResult(state, prNumber, result);
      if (next) {
        // #9760: atômico (tmp + rename) — reboot no meio da escrita não pode
        // deixar o state vazio/truncado pro check das 05:15.
        writeFileAtomic(path, JSON.stringify(next, null, 2));
      } else if (parsePrNumberFromUrl(prUrl) !== prNumber) {
        process.stderr.write(`[site-page] waiter: state file aponta pra outro PR — não alterado\n`);
        shouldAlert = false;
      } else {
        process.stderr.write(`[site-page] waiter: state file já registra merge deste PR — não rebaixado\n`);
        shouldAlert = false;
      }
    } catch (e) {
      stateWriteError = `${path}: ${(e as Error).message}`;
      process.stderr.write(`[site-page] waiter: falha ao atualizar ${stateWriteError}\n`);
    }
  }
  if (shouldAlert) {
    try {
      await alert({ prNumber, result, editionDirAbs, slug, prUrl, stateWriteError });
    } catch (e) {
      process.stderr.write(`[site-page] waiter: alerta falhou (${(e as Error).message})\n`);
    }
  }
  return result;
}

/** #9616: `true` só quando o `gh` confirma `state: MERGED`; falha do `gh` → `false`. */
function isPrMerged(rootDir: string, prNumber: number, gh: GhRunner): boolean {
  try {
    const raw = gh(["pr", "view", String(prNumber), "--json", "state"], rootDir);
    return (JSON.parse(raw) as { state?: string }).state === "MERGED";
  } catch {
    return false;
  }
}

/**
 * #8158 (revoga #6598): espera o CI do PR ficar verde e mergeia sozinho —
 * fecha o laço que antes exigia ação humana/de outra sessão pra um diff que
 * é sempre 100% artefato gerado por template (HTML da página + 1 linha de
 * `sitemap.xml`), nunca conteúdo com julgamento editorial. Reusa a mesma
 * lógica pura (`evaluatePrChecksGate`, #6225) que o gate de merge autônomo
 * do overnight/develop já usa — `gh pr view --json statusCheckRollup` em vez
 * de `gh pr checks --json`, que não existe no `gh` 2.46.0 do `300`.
 *
 * Poll simples (sem lock — a janela protegida de `commitAndPushSitePage` já
 * terminou e o checkout já voltou pro branch original; `gh pr merge` é
 * operação remota via API, não precisa do checkout na branch do PR).
 * `maxWaitMs`/`pollIntervalMs` (2min/5s default) refletem a duração
 * medida no #8158 (19-44s por check) — **premissa que caiu (#9593)**: o job
 * `test` leva ~12min (PR #9588, 261005: 11m45s), então a espera síncrona de
 * 2min quase nunca vê o CI fechar. Em vez de esticar a espera síncrona (que
 * segura o gate do Stage 6 e esbarra no teto de 10min de um Bash foreground
 * do harness), o timeout `pending` agora devolve `timedOut: true` e o
 * `publish()` delega o merge a um waiter destacado (`spawnSitePageMergeWaiter`,
 * modo `--merge-pr` deste mesmo script) com janela de
 * `SITE_PAGE_CI_BACKGROUND_WAIT_MS`.
 *
 * PR já `MERGED` (waiter/editor/2ª chamada chegou antes) devolve
 * `merged: true` sem chamar `gh pr merge` de novo; `CLOSED` devolve
 * `merged: false` sem esperar.
 *
 * **Sempre fail-soft**: qualquer desfecho que não seja "CI verde + merge
 * confirmado" devolve `merged: false` com o motivo — o PR fica aberto,
 * exatamente o comportamento único que existia antes do #8158. Nunca lança
 * (uma falha aqui não pode derrubar a publicação da página em si, que já
 * aconteceu com sucesso antes deste passo rodar).
 */
export function waitAndMergeSitePagePr(
  rootDir: string,
  prNumber: number,
  gh: GhRunner = defaultGhRunner,
  sleep: SleepFn = defaultSleep,
  maxWaitMs: number = SITE_PAGE_CI_SYNC_WAIT_MS,
  pollIntervalMs: number = 5_000,
  mergeLock?: SitePageMergeLock,
  // #10194: `true` = uma republicação com slug novo substituiu este PR — o
  // waiter desiste em vez de mergear a página velha. Conferido a cada volta,
  // antes do merge (o `gh pr close` da republicação é o sinal principal; este
  // cobre o close que falhou ou ainda não chegou).
  shouldAbort?: () => boolean,
): MergeAttemptResult {
  const deadline = Date.now() + maxWaitMs;
  let lockBusySeen = false;
  for (;;) {
    let payload: unknown;
    try {
      const raw = gh(
        ["pr", "view", String(prNumber), "--json", "statusCheckRollup,mergeable,state,headRefOid,isCrossRepository,baseRefName"],
        rootDir,
      );
      payload = JSON.parse(raw);
    } catch (e) {
      return {
        merged: false,
        ghError: true,
        reason: `gh pr view falhou (${(e as Error).message}) — PR #${prNumber} fica aberto pra revisão manual`,
      };
    }
    // #9593: o waiter em background (ou o editor à mão, ou uma 2ª chamada do
    // Stage 6) pode já ter mergeado este PR — `gh pr merge` num PR MERGED
    // lança, e sem isto o desfecho viraria "merge falhou" (merged:false),
    // sobrescrevendo no state file um merge que de fato aconteceu.
    const prState = (payload as { state?: string }).state;
    if (prState === "MERGED") {
      return { merged: true, reason: `PR #${prNumber} já estava MERGED` };
    }
    if (prState === "CLOSED") {
      return { merged: false, reason: `PR #${prNumber} foi FECHADO sem merge — nada a mergear` };
    }
    // #16481: só mergeia PR do próprio repo para master; campo ausente recusa.
    if (!isSameRepoPr(payload) || (payload as { baseRefName?: unknown }).baseRefName !== "master") {
      return {
        merged: false,
        reason: `PR #${prNumber} é de fork, tem outra base ou a consulta não informou: não mergeado (#16481)`,
      };
    }
    if (shouldAbort?.()) {
      return {
        merged: false,
        reason: `PR #${prNumber} substituído por republicação da página com slug novo — waiter desiste (#10194)`,
      };
    }
    const rollup = (payload as { statusCheckRollup?: unknown }).statusCheckRollup;
    const mergeable = (payload as { mergeable?: string }).mergeable;
    const result = evaluatePrChecksGate(rollup, { mergeable });

    // #9621 item 2: com lock injetado (o waiter em background), o merge só
    // acontece segurando o merge lock da máquina (`data/sessions/.merge-lock.json`,
    // o mesmo de `session-registry merge-lock-acquire`, #636). Lock ocupado
    // não é falha: volta pro poll (o CI é reavaliado na próxima volta) até o
    // deadline — o TTL do lock é 2min, então um hold real termina bem antes
    // dos 35min da janela do waiter.
    let lockHeld = false;
    if (result.verdict === "pass" && mergeLock) {
      let acquired = false;
      try {
        acquired = mergeLock.acquire();
      } catch {
        acquired = false;
      }
      if (!acquired) {
        lockBusySeen = true;
        if (Date.now() >= deadline) {
          // #14276: o motivo da última recusa (quem segura, backend do lock,
          // erro de infra) entra no desfecho, que vai pro log e pro alerta.
          let denial: string | undefined;
          try {
            denial = mergeLock.lastDenial?.();
          } catch {
            denial = undefined;
          }
          return {
            merged: false,
            timedOut: true,
            reason:
              `CI verde, mas o merge lock seguiu ocupado até o fim da janela de ${maxWaitMs}ms — PR #${prNumber} fica aberto pra revisão manual (#9621)` +
              (denial ? ` — última recusa: ${denial}` : ""),
          };
        }
        sleep(pollIntervalMs);
        continue;
      }
      lockHeld = true;
    }
    if (result.verdict === "pass") {
      try {
        // #8158 fleet review, finding 2: SEM `--delete-branch` de propósito.
        // Essa flag também apaga a branch LOCAL `site-publish/{slug}` no
        // checkout compartilhado — e este merge roda DEPOIS que
        // `acquireSitePublishLock`/`releaseSitePublishLock` já liberou a
        // janela protegida (`gh pr merge` em si é operação remota via API,
        // não precisa do checkout na branch, mas a deleção local É uma
        // mutação do checkout que o lock existe pra proteger, #6626/#6703).
        // Uma 2ª chamada concorrente pro MESMO slug (retry de sessão
        // interrompida, Stage 6 rodado 2x) poderia colidir com essa
        // deleção fora de qualquer proteção. Deletar a branch remota fica
        // pro GitHub decidir sozinho (settings do repo) ou pra um cleanup
        // separado — `git checkout -B` já recria a branch do zero a cada
        // chamada de qualquer forma, então uma branch local órfã não
        // acumula problema real.
        //
        // #9616: `--match-head-commit` amarra o merge ao head cujo CI acabou
        // de ser avaliado — um push na branch entre o poll e o merge (o waiter
        // roda até 35min depois) faz o GitHub recusar em vez de mergear um
        // head não verificado.
        const headSha = (payload as { headRefOid?: string }).headRefOid;
        const mergeArgs = ["pr", "merge", String(prNumber), "--squash"];
        if (typeof headSha === "string" && /^[0-9a-f]{40}$/i.test(headSha)) {
          mergeArgs.push("--match-head-commit", headSha);
        }
        gh(mergeArgs, rootDir);
        return {
          merged: true,
          reason:
            "CI verde — mergeado automaticamente (#8158, revoga #6598)" +
            (mergeLock ? `, sob o merge lock${lockBusySeen ? " (esperou o lock liberar)" : ""} (#9621)` : ""),
        };
      } catch (e) {
        // #9616: o `gh pr merge` lança também quando OUTRO processo mergeou o
        // PR no mesmo intervalo de poll (2 waiters num resume do Stage 6, ou o
        // editor à mão). Sem re-checar, o desfecho virava `merged:false` e
        // sobrescrevia um merge real no state file. Re-lê o estado do PR antes
        // de declarar falha.
        if (isPrMerged(rootDir, prNumber, gh)) {
          return {
            merged: true,
            reason: `gh pr merge falhou (${(e as Error).message}), mas o PR #${prNumber} já está MERGED — merge concorrente`,
          };
        }
        return {
          merged: false,
          reason: `CI verde mas gh pr merge falhou (${(e as Error).message}) — PR #${prNumber} fica aberto pra revisão manual`,
        };
      } finally {
        if (lockHeld && mergeLock) {
          try {
            mergeLock.release();
          } catch {
            // fail-soft: lock não liberado expira sozinho pelo TTL (2min).
          }
        }
      }
    }
    if (result.verdict === "fail" || result.verdict === "blocked_by_conflict" || result.verdict === "error") {
      return {
        merged: false,
        reason: `CI ${result.verdict} — PR #${prNumber} fica aberto pra revisão manual (${result.reason})`,
      };
    }
    // "pending": ainda rodando — continua até o timeout.
    if (Date.now() >= deadline) {
      return {
        merged: false,
        timedOut: true,
        reason: `CI não convergiu em ${maxWaitMs}ms — PR #${prNumber} fica aberto pra revisão manual (fail-soft, mesmo comportamento pré-#8158)`,
      };
    }
    sleep(pollIntervalMs);
  }
}

/**
 * #8636/#8684: `git fetch origin master` (best-effort) + `git worktree add
 * --detach {worktreeDir} origin/master`. `fetchStale: true` quando o fetch
 * falhou e o worktree nasceu do ref local. Lança se o `worktree add` falhar.
 * #11673: chamado por `productionDeps` ANTES do `writePage`, pra a geração da
 * página, do sitemap e da home acontecer dentro do worktree e o checkout
 * compartilhado nunca ser escrito; `commitAndPushSitePage` só o chama quando
 * recebe um worktree ainda não criado.
 * #12962: com slug, consulta PR mergeado da mesma branch; nesse caso exige
 * fetch fresco com refspec explícito, sem fallback para origin/master velho.
 */
export function prepareSitePublishWorktree(
  rootDir: string,
  worktreeDir: string,
  git: GitRunner = defaultGitRunner,
  slug?: string,
  gh: GhRunner = defaultGhRunner,
): { fetchStale: boolean } {
  // #12962: o PR antigo pode ter sido squash-mergeado e a branch ainda
  // existir. Consulte o GitHub, não a ancestralidade dessa branch nem só o
  // state local da edição. A geração precisa começar DEPOIS do fetch.
  const merged = slug
    ? JSON.parse(gh(
        ["pr", "list", "--head", sitePublishBranch(slug), "--base", "master",
          "--state", "merged", "--limit", "20", "--json", "number,isCrossRepository"],
        rootDir,
      )) as unknown
    : [];
  if (!Array.isArray(merged)) throw new Error("resposta inválida ao consultar PR mergeado da página");
  // #16481: PR de fork com o mesmo nome de branch não conta. Campo ausente
  // conta (o efeito é só exigir fetch fresco).
  const republishingMerged = merged.some((p) => (p as { isCrossRepository?: unknown }).isCrossRepository !== true);
  let fetchStale = false;
  try {
    // Refspec explícito: fetch nominal pode atualizar só FETCH_HEAD quando
    // remote.origin.fetch não inclui master (clone restrito a uma branch).
    git(["fetch", "origin", republishingMerged ? "+refs/heads/master:refs/remotes/origin/master" : "master"], rootDir);
  } catch (e) {
    if (republishingMerged) {
      throw new Error(
        `republicação de /p/${slug}: PR anterior mergeado (MERGED), mas não foi possível atualizar ` +
          `origin/master (${(e as Error).message}) — tente novamente antes de abrir outro PR (#12962)`,
      );
    }
    fetchStale = true;
    process.stderr.write(
      `[site-page] aviso: 'git fetch origin master' falhou (${(e as Error).message}) — seguindo com o ` +
        `ref local de origin/master, que pode estar desatualizado (#8684).\n`,
    );
  }
  git(["worktree", "add", "--detach", worktreeDir, "origin/master"], rootDir);
  return { fetchStale };
}

/**
 * `git checkout -B` numa branch dedicada + (`git commit` condicional) +
 * `git push` + `gh pr create` (reusando PR aberto existente, se houver) — e
 * de volta pro branch original.
 *
 * #6598: NUNCA `git push` em `master` — desde 260828 uma regra de proteção
 * (`GH013`) rejeita push direto. Mecanismo atual: `checkout -B
 * site-publish/{slug}` a partir do branch de origem (precisa ser `master` —
 * ver guard abaixo), commit escopado, `push --force-with-lease` (seguro
 * porque a branch é recriada do zero a cada chamada, propriedade exclusiva
 * deste script), `gh pr create`/reuse, e `checkout` de volta pro branch
 * original em `finally` — o checkout compartilhado nunca fica preso numa
 * branch de publicação de página, mesmo se algo no meio lançar.
 *
 * #6202 review, problema P1-C — REVISADO pelo #7287: recusa rodar fora de um
 * checkout SINCRONIZADO com `origin/master`. A branch nova precisa nascer de
 * um ponto conhecido — commitar a partir de um checkout divergente (checkout
 * compartilhado com sessões overnight/develop concorrentes, #5156) produziria
 * uma página divergente do `master` real. Lança — o chamador
 * (`publishEditionSitePage`) converte em `code: 3`.
 *
 * **O guard compara COMMIT, não NOME de branch (#7287).** A versão original
 * comparava `git rev-parse --abbrev-ref HEAD` contra a string `"master"` —
 * mas o invariante que a docstring do módulo sempre descreveu é sobre o
 * CONTEÚDO do checkout ("a branch de publicação de página precisa nascer de
 * um master conhecido"), não sobre como a branch local se chama. Medido ao
 * vivo em 03/09/2026: com 5+ sessões concorrentes, o nome `master` fica
 * tomado por um worktree boa parte do tempo (`git worktree` não permite a
 * mesma branch em dois lugares) — um checkout com o conteúdo EXATO de
 * `origin/master` falhava aqui só porque a branch local se chamava diferente
 * (ex: outra sessão criou `site-publish-master` pra contornar exatamente
 * este defeito). Quatro edições consecutivas (31/08–03/09) perderam a
 * página do acervo por isso. Comparar `HEAD` contra `origin/master` (via
 * `git rev-parse HEAD origin/master`, 1 chamada, 2 revs) preserva o
 * invariante real e para de recusar um checkout que já está no ponto certo,
 * só porque o nome local não é `"master"`.
 *
 * #6202 review, problema P1-A (mantido): `commit` é escopado ao MESMO
 * pathspec do `add`/`status` (nunca commita o índice inteiro) — e antes de
 * commitar, confirma que NADA além do pathspec da página está staged. Um
 * `git add` alheio (sessão concorrente no mesmo checkout compartilhado)
 * entraria no commit sem review; a checagem lança em vez de commitar
 * silenciosamente por cima.
 *
 * #6202 review, problema P1-B (mantido): `status --porcelain` limpo
 * significa "nada NOVO a commitar" — não "nada a empurrar". Por isso o
 * `push` roda SEMPRE (não só quando há commit novo nesta chamada).
 *
 * `git`/`gh` injetados — não roda comando de verdade fora de `productionDeps`.
 *
 * #6626: a janela inteira entre `checkout -B site-publish/{slug}` e o
 * `checkout` de volta pro branch original é protegida pelo merge lock
 * cross-sessão (`acquireSitePublishLock`/`releaseSitePublishLock`, mesmo
 * mecanismo de `merge-train-live.ts`) — sem isso, uma sessão concorrente no
 * mesmo checkout compartilhado podia observar/operar na branch errada
 * durante essa janela (achado do review consolidado da rodada 260828f).
 * `lock`/`sleep` injetados — mesmo padrão de `git`/`gh` acima.
 *
 * **#8636 (260921): caminho isolado por `git worktree`.** Quando
 * `worktreeDir` é passado, esta função NUNCA toca o checkout compartilhado:
 * todas as chamadas de `git` roda com `cwd = worktreeDir` (um worktree
 * temporário que `main` criou a partir de `origin/master` em `--detach`),
 * o guard do #7287 é pulado (o worktree NASCE em `origin/master`, então
 * "nascer de um master conhecido" é satisfeito por construção — e o guard
 * era exatamente o que bloqueava o passo quando outra sessão tinha o
 * checkout em branch de trabalho, o caso real do #8636), e o `finally`
 * descarta o worktree (`git worktree remove --force`, fail-soft) em vez de
 * fazer `checkout` de volta. O merge lock continua valendo no caminho do
 * worktree também — ele serializa o `gh pr create` cross-sessão, que é a
 * única parte mesmo assim compartilhada. O caminho legado (sem
 * `worktreeDir`) é preservado byte a byte.
 */
export function commitAndPushSitePage(
  rootDir: string,
  slug: string,
  git: GitRunner = defaultGitRunner,
  sitemapRelPath?: string,
  gh: GhRunner = defaultGhRunner,
  lock: LockRunner = defaultLockRunner,
  sleep: SleepFn = defaultSleep,
  worktreeDir?: string,
  // #10194: paths de uma página de slug VELHO (republicação mudou o slug e o
  // PR velho já estava mergeado) a remover no MESMO commit — ver
  // `supersedePreviousSitePage`. Só sai o que estiver tracked em `gitCwd`.
  removedPaths: readonly string[] = [],
  // #10206: slug velho -> novo; `_redirects` só é tocado (e staged) com isto,
  // aplicado SOBRE a cópia do `gitCwd` — nunca copiado do checkout compartilhado.
  // #10265: `priorSlugs` reaplica as regras de TODOS os slugs anteriores.
  redirect?: SlugRedirect,
  prepareWorktree?: (dir: string) => void,
  // #11673: `true` quando o worktree já foi criado (`prepareSitePublishWorktree`)
  // e os geradores escreveram DENTRO dele (caminho de `productionDeps`). Aí não
  // há fetch/`worktree add` aqui, e a cópia `rootDir` → worktree é pulada: o
  // conteúdo certo já está no worktree, e copiar do checkout compartilhado
  // sobrescreveria com o estado (defasado) de lá.
  worktreePrepared = false,
  // #17756: diretórios de outras páginas reescritas nesta publicação (a nav
  // das edições vizinhas), no MESMO commit.
  updatedPaths: readonly string[] = [],
): { committed: boolean; pushed: boolean; prUrl?: string; prNumber?: number; prCreated: boolean; fetchStale: boolean; noChanges?: boolean } {
  // #8636: no caminho legado, salva o branch original pra voltar depois.
  let originalBranch = "";
  if (!worktreeDir) {
    originalBranch = git(["rev-parse", "--abbrev-ref", "HEAD"], rootDir).trim();
    // #7287: 1 chamada, 2 revs — `git rev-parse` imprime um SHA por linha, na
    // ordem dos argumentos. Guard compara COMMIT (o invariante real — "nasce
    // de um master conhecido"), não o NOME da branch local (ver docblock).
    const [headCommit, originMasterCommit] = git(["rev-parse", "HEAD", "origin/master"], rootDir)
      .trim()
      .split("\n")
      .map((l) => l.trim());
    if (!headCommit || !originMasterCommit || headCommit !== originMasterCommit) {
      throw new Error(
        `checkout não está sincronizado com origin/master (HEAD ${headCommit || "?"}, origin/master ` +
          `${originMasterCommit || "?"}, branch local '${originalBranch}') — commit/push abortado antes de ` +
          `tocar qualquer arquivo. A branch de publicação de página precisa nascer de um master conhecido; ` +
          `commitar a partir de um checkout divergente produziria uma página divergente do master real. ` +
          `Provável sessão concorrente com o checkout desatualizado ou em branch de trabalho — ` +
          `\`git fetch origin && git pull\` (ou passar --worktree-dir pra este script, #8636) ` +
          `resolve (#5156, #6202/#6598, #7287).`,
      );
    }
  }

  const branchName = sitePublishBranch(slug);

  // Forward-slash sempre — git normaliza pathspecs assim mesmo no Windows, e
  // é o formato em que `git status --porcelain`/`git diff --name-only`
  // devolvem paths (necessário pra comparação exata abaixo).
  const relPageDir = ["workers", "site", "public", "p", slug].join("/");
  const pathsToStage = [relPageDir, SHARED_ASSETS_REL_DIR, ...updatedPaths];
  // #6454: sitemap.xml E index.html (a home regenerada a partir dele) são
  // escritos juntos por `updateSitemapAndHome` ANTES desta função rodar —
  // aqui só precisam entrar no mesmo commit/push da página. Rastreados à
  // parte (`optionalPaths`) porque, ao contrário de `relPageDir`, podem não
  // existir em disco se `updateSitemapAndHome` tiver falhado antes de
  // escrevê-los (ver guard de `existsSync` no loop de `git add` abaixo).
  // #8645: `archive/` (índice paginado regenerado por
  // `backfillAndReindexArchive`, também ANTES desta função) entra na mesma
  // lista — é um DIRETÓRIO, então `git add -- <dir>` cobre tanto páginas
  // novas/modificadas quanto páginas podadas (removidas) por
  // `gen-archive-index.ts` num único pathspec.
  // #13995: os arquivos comuns vão no mesmo commit da página que os referencia.
  const optionalPaths = new Set<string>([SHARED_ASSETS_REL_DIR]);
  if (sitemapRelPath) {
    const homeRelPath = homePageRelPathFromSitemap(sitemapRelPath);
    const archiveRelDir = archiveIndexRelDirFromSitemap(sitemapRelPath);
    pathsToStage.push(sitemapRelPath, homeRelPath, archiveRelDir);
    optionalPaths.add(sitemapRelPath);
    optionalPaths.add(homeRelPath);
    optionalPaths.add(archiveRelDir);
  }

  let committed = false;
  let pushed = false;
  let prUrl: string | undefined;
  let prNumber: number | undefined;
  let prCreated = false;
  let noChanges = false; // #15972
  // #8689: sinal estruturado da falha do fetch best-effort (antes só stderr).
  let fetchStale = false;

  // #6626: id local a esta chamada — ver docblock de `acquireSitePublishLock`.
  const lockSessionId = `site-publish-${randomUUID()}`;
  acquireSitePublishLock(rootDir, lockSessionId, lock, sleep);

  // #8636: `gitCwd` é o cwd de TODAS as operações git de commit/push — no
  // caminho legado é `rootDir` (o checkout compartilhado, como antes); no
  // caminho do worktree é `worktreeDir` (um clone isolado de origin/master).
  // O `rootDir` continua sendo o cwd do lock, do `gh` (o PR é global, não
  // depende do worktree) e do `existsSync` de `optionalPaths` (a fonte da
  // verdade do que foi escrito em disco pelo `writePage`).
  const gitCwd = worktreeDir ?? rootDir;

  try {
    // #8636: caminho isolado por worktree. `main` cria um worktree temporário
    // a partir de `origin/master` em `--detach` ANTES de chamar esta função e
    // passa o path em `worktreeDir`; aqui só usamos ele como `cwd` de toda a
    // operação. `--detach` (não `-b`) porque um `site-publish/{slug}` já
    // existente no repositório (rodada interrompida) tornaria o `-b` um
    // `checkout -b` em branch já existente — o `--detach` pula isso: o
    // worktree nasce sem branch, e o `checkout -B` abaixo cria a branch de
    // publicação de qualquer estado. O worktree é descartado no `finally`.
    //
    // #8684: `git fetch origin master` ANTES do `worktree add` — best-effort,
    // fail-soft. O worktree nasce do ref LOCAL `origin/master` (`git
    // worktree add` não faz rede sozinho); sem um fetch recente nesta mesma
    // chamada, esse ref pode estar tão desatualizado quanto o pior caso do
    // guard legado do #7287 (que este caminho pula por construção) — a
    // única diferença seria não LANÇAR, mas ainda assim publicar uma página
    // a partir de um master conhecido só POR NOME, não de fato o mais
    // recente. Não lançar em falha de fetch (offline, rede instável): o
    // pior caso é idêntico ao comportamento pré-#8684 (usa o ref já
    // cacheado), nunca pior — mesma disciplina fail-soft do resto do
    // módulo (#6202, ver docstring).
    if (worktreeDir && !worktreePrepared) {
      fetchStale = prepareSitePublishWorktree(rootDir, worktreeDir, git, slug, gh).fetchStale;
    }

    // -B (não -b): sempre recria a branch a partir do master atual, mesmo se
    // uma chamada anterior a deixou pra trás localmente — elimina qualquer
    // estado acumulado entre chamadas (idempotência, ver docstring do módulo).
    // No worktree, o "master atual" é o `origin/master` que o worktree nasceu
    // (o #7287 é satisfeito por construção, não por verificação).
    git(["checkout", "-B", branchName], worktreeDir ?? rootDir);

    // #8636 REGRESSÃO (achado 21/09/2026, reabertura P0): a suposição
    // original de que "o worktree é um clone completo de origin/master,
    // então a página já está lá" é FALSA para conteúdo recém-escrito.
    // `git worktree add` faz um checkout físico a partir de um REF — reflete
    // só o que já está COMMITADO naquele ref, nunca arquivos untracked de
    // outro working tree. Como `relPageDir` é sempre um slug NOVO (nunca
    // commitado em `origin/master`), o worktree simplesmente não o tem: um
    // `git add` incondicional nele lançava `pathspec did not match any
    // files` — reproduzido com git real, 3x independentes (ver PR/issue
    // #8636). `sitemapRelPath`/`homeRelPath` (`optionalPaths`) são piores
    // ainda: COMO já existem em `origin/master` (arquivos rastreados), o
    // `git add` não lançava — silenciosamente staged o conteúdo VELHO que o
    // worktree herdou do ref, não o conteúdo atualizado que
    // `updateSitemapAndHome` acabou de escrever em `rootDir`.
    //
    // Correção (opção A da issue): antes de `git add`, copiar do `rootDir`
    // (onde `writePage`/`updateSitemapAndHome` sempre escrevem, worktree ou
    // não) pro `worktreeDir` os MESMOS paths que serão staged — sempre
    // `relPageDir` (a página é staged incondicionalmente, então precisa
    // existir), e cada `optionalPaths` que de fato exista em `rootDir` (os
    // que não existirem seguem pulados pelo guard de `existsSync` logo
    // abaixo, igual antes). Depois da cópia, o `git add`/`status`/`commit`
    // dentro do worktree enxergam o conteúdo certo — commitando exatamente o
    // que foi escrito nesta chamada, nunca o herdado de `origin/master`.
    // Rejeitada a opção B (escrever direto no worktree): exigiria que
    // `writePage`/`updateSitemapAndHome`/o backfill do acervo (#8645/#8664)
    // conhecessem `worktreeDir` — mas o worktree só existe DEPOIS que `main`
    // já decidiu usá-lo, e essas funções rodam antes de `commitAndPushSitePage`
    // ser chamada (ver `publishEditionSitePage`); inverter essa ordem
    // tocaria mais call sites pra um ganho que não paga o risco.
    // #11673: a opção B virou o caminho de produção (`productionDeps` cria o
    // worktree antes do `writePage`, `worktreePrepared`), porque a cópia
    // deixava o checkout compartilhado sujo a cada edição. Esta cópia segue só
    // pra quem chama a função com conteúdo escrito em `rootDir`.
    if (worktreeDir && !worktreePrepared) {
      for (const p of pathsToStage) {
        const src = resolve(rootDir, p);
        // Guard genérico ao loop (cobre relPageDir também, ainda que na
        // prática nunca dispare pra ele — a página sempre existe em rootDir
        // por definição): sem ele, um optionalPaths ausente (ex:
        // sitemap.xml se updateSitemapAndHome falhou antes de escrevê-lo)
        // lançaria em `statSync` abaixo.
        if (!existsSync(src)) continue;
        const dest = resolve(worktreeDir, p);
        mkdirSync(dirname(dest), { recursive: true });
        // #8636 REGRESSÃO 2 (achado no fleet review da PR, 21/09/2026):
        // cpSync com recursive:true é ADITIVO — copia o que existe/mudou em
        // `src`, mas nunca remove de `dest` um arquivo que deixou de existir
        // em `src`. Inofensivo para os paths de arquivo único (a página,
        // sitemap.xml, index.html — sempre reescritos do zero pelo caller).
        // Mas um path que seja um DIRETÓRIO em pathsToStage/optionalPaths
        // (ex: o acervo de #8645/#8664) pode ter arquivos PODADOS em rootDir
        // (gen-archive-index.ts remove páginas órfãs) — o worktree nasceu
        // com esse diretório idêntico ao HEAD de origin/master, então o
        // arquivo removido em rootDir nunca é tocado pelo cpSync (não é
        // criação nem alteração) e sobrevive intacto no worktree: `git add`
        // não vê remoção nenhuma, e a poda nunca chega ao commit —
        // silencioso, sem exceção, sucesso aparente. Correção: para um `src`
        // que é diretório, limpar `dest` por completo (rmSync recursivo)
        // ANTES do cpSync, de modo que `dest` fique byte-a-byte igual a
        // `src` (nunca um merge aditivo dos dois). Para um `src` que é
        // arquivo, o cpSync sozinho já basta — sobrescreve o arquivo inteiro,
        // sem resíduo possível.
        // #13995: arquivos comuns são só de acréscimo (nome = hash). Apagar o
        // que `rootDir` não tem quebraria páginas já publicadas.
        if (statSync(src).isDirectory() && p !== SHARED_ASSETS_REL_DIR) {
          rmSync(dest, { recursive: true, force: true });
        }
        cpSync(src, dest, { recursive: true });
      }
    }

    // #11126: regenerar só depois de copiar a página e o sitemap atualizados.
    if (worktreeDir) prepareWorktree?.(worktreeDir);

    // #8645 REGRESSÃO (achado ao vivo, 21/09/2026, integração com #8636 no
    // merge dos dois): o `git commit -- <pathspec>` mais abaixo usava
    // `pathsToStage` inteiro, sem filtrar os paths que o guard logo acima
    // pulou por não existirem. `git commit -- <path>` (diferente de `git
    // add`, que só reclama se NADA casar) exige que TODO pathspec passado
    // exista (staged OU no working tree) — antes do #8645 os dois
    // `optionalPaths` (sitemap.xml/index.html) já eram sempre paths
    // TRACKED de edições anteriores, então mesmo "ausentes por falha do
    // updateSitemapAndHome" o `git commit --` nunca via um pathspec
    // genuinamente inexistente. `archive/` quebra essa premissa: numa
    // publicação genuinamente nova (ou no teste `#8636-worktree-real-git`,
    // que simula um repo sem histórico de acervo) o diretório pode nunca
    // ter existido — `git commit -- workers/site/public/archive` lança
    // `pathspec ... did not match any file(s) known to git`, revertendo o
    // que seria um publish bem-sucedido. Correção: montar `stagedPathspecs`
    // só com os paths que de fato passaram pelo guard (mesmo critério do
    // loop de `git add`), e usar essa lista — nunca `pathsToStage` bruto —
    // tanto no `git status` quanto no `git commit`.
    const stagedPathspecs: string[] = [];
    for (const p of pathsToStage) {
      // #6454 self-review: sitemap.xml/index.html (`optionalPaths`) podem
      // não existir em disco se `updateSitemapAndHome` tiver falhado antes
      // de escrevê-los (fail-soft, ver caller) — sem este guard, `git add`
      // de um pathspec inexistente lança e a página em si, já escrita com
      // sucesso, é reportada como falha de publicação. `relPageDir` nunca
      // passa por este guard — é sempre staged incondicionalmente, como
      // antes (é a própria página, `writePage` já rodou por definição).
      // #11126: o índice pode ter sido criado só no worktree após a cópia.
      if (optionalPaths.has(p) && !existsSync(resolve(gitCwd, p))) {
        continue;
      }
      git(["add", "--", p], gitCwd);
      stagedPathspecs.push(p);
    }
    if (redirect && sitemapRelPath) {
      const redirectsRel = redirectsRelPathFromSitemap(sitemapRelPath);
      const redirectsAbs = resolve(gitCwd, redirectsRel);
      const cur = existsSync(redirectsAbs) ? readFileSync(redirectsAbs, "utf8") : "";
      let next = cur;
      for (const oldSlug of slugRedirectSources(redirect)) next = addSlugRedirect(next, oldSlug, redirect.newSlug);
      if (next !== cur) {
        mkdirSync(dirname(redirectsAbs), { recursive: true });
        writeFileSync(redirectsAbs, next, "utf8");
      }
      // #10233: stage pelo estado no git, não por `next !== cur` — no caminho
      // legado o arquivo pode já carregar a linha sem estar commitado (escrita
      // de uma rodada anterior no checkout compartilhado), e pular o `add`
      // deixava o redirect fora do commit.
      if (next !== cur || git(["status", "--porcelain", "--", redirectsRel], gitCwd).trim()) {
        git(["add", "--", redirectsRel], gitCwd);
        stagedPathspecs.push(redirectsRel);
      }
    }
    // #10194: remoção da página do slug velho. `git rm` só quando o path está
    // TRACKED em `gitCwd` (`git ls-files`): no worktree ele nasce de
    // origin/master (a página velha está lá se o PR velho foi mergeado); no
    // caminho legado o `rmSync` do supersede já apagou do disco e o `git rm`
    // só registra a remoção. Path não rastreado fica fora do pathspec do
    // commit — `git commit -- <path>` lança com pathspec desconhecido.
    const removedPathspecs: string[] = [];
    for (const p of removedPaths) {
      if (stagedPathspecs.includes(p)) continue;
      if (!git(["ls-files", "--", p], gitCwd).trim()) continue;
      git(["rm", "-r", "-q", "--", p], gitCwd);
      stagedPathspecs.push(p);
      removedPathspecs.push(p);
    }

    const status = git(["status", "--porcelain", "--", ...stagedPathspecs], gitCwd);
    committed = status.trim().length > 0;

    if (committed) {
      const stagedFiles = git(["diff", "--cached", "--name-only"], gitCwd)
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const outsidePathspec = stagedFiles.filter(
        (f) => !stagedPathspecs.includes(f) && !stagedPathspecs.some((p) => f.startsWith(p + "/")),
      );
      if (outsidePathspec.length > 0) {
        throw new Error(
          `git add deixou ${outsidePathspec.length} arquivo(s) alheio(s) staged fora do ` +
            `pathspec — provável mudança concorrente no mesmo checkout (#5156, #6202 review ` +
            `problema P1-A). No caminho do worktree (#8636) isso é impossível por construção ` +
            `(o worktree é clone isolado de origin/master, sem sessão concorrente nele), ` +
            `mas o guard continua valendo no caminho legado. Commit abortado, nada foi commitado: ` +
            `${outsidePathspec.join(", ")}`,
        );
      }
      git(
        [
          "commit",
          "-m",
          `chore(site): publica página da edição /p/${slug}\n\n` +
            (removedPathspecs.length > 0
              ? `Remove a página substituída (slug mudou na republicação, #10194): ${removedPathspecs.join(", ")}\n\n`
              : "") +
            `Refs #6202, #6598`,
          "--",
          ...stagedPathspecs,
        ],
        gitCwd,
      );
    }

    // #6703 achado 2: renova o TTL antes de cada round-trip de rede restante
    // — push, e (mais adiante) gh pr list/create — pra janela protegida não
    // exceder o TTL de 2min dimensionado pra uma operação bem mais curta.
    renewSitePublishLock(rootDir, lockSessionId, lock);
    // #10266: ref de tracking stale (branch remota apagada por fora) faria o lease recusar.
    dropStaleTrackingRef(git, gitCwd, branchName);
    git(["push", "--force-with-lease", "-u", "origin", branchName], gitCwd);
    pushed = true;

    renewSitePublishLock(rootDir, lockSessionId, lock);
    // #16481: a PR reaproveitada aqui é mergeada sozinha, e `--head` filtra só
    // pelo NOME da branch (PR de fork entra na resposta).
    const pushedSha = git(["rev-parse", "HEAD"], gitCwd).trim().split("\n")[0].trim();
    const existing = findOwnSitePagePr(
      rootDir, branchName, pushedSha, gh, sleep,
      () => renewSitePublishLock(rootDir, lockSessionId, lock),
    );

    if (existing.length > 0) {
      prNumber = existing[0].number;
      prUrl = existing[0].url;
      prCreated = false;
    } else {
      renewSitePublishLock(rootDir, lockSessionId, lock);
      let createOut = "";
      try {
        createOut = gh(
          [
            "pr",
            "create",
            "--base",
            "master",
            "--head",
            branchName,
            "--title",
            `chore(site): publica página da edição /p/${slug} (#6598)`,
            "--body",
            buildSitePagePrBody(slug),
          ],
          rootDir,
        );
      } catch (e) {
        // #15972: branch igual a master = a página gerada já é a publicada.
        if (!isNoCommitsBetweenError(e)) throw e;
        noChanges = true;
      }
      // `gh pr create` imprime a URL do PR criado como última linha do stdout.
      prUrl = noChanges
        ? undefined
        : createOut
            .trim()
            .split("\n")
            .pop()
            ?.trim();
      prCreated = !noChanges;
      // #8158 (achado ao implementar o auto-merge): até aqui `prNumber`
      // NUNCA era populado neste ramo (só no ramo `existing`, que lê
      // `--json number` de `gh pr list`) — `gh pr create` só imprime a URL.
      // Sem isso, `waitAndMergeSitePagePr` (que precisa do NÚMERO, não da
      // URL, pra chamar `gh pr view`/`gh pr merge`) nunca rodaria no caso
      // comum (1ª publicação de cada edição, que sempre CRIA o PR — reuso
      // só acontece se uma chamada anterior já tiver criado e a atual
      // rodar de novo antes do merge). A URL sempre termina em
      // `/pull/{número}` — extrai dali em vez de outra chamada de rede.
      prNumber = parsePrNumberFromUrl(prUrl);
    }
  } finally {
    // #8636: no caminho do worktree, o checkout compartilhado NUNCA foi
    // tocado (todas as chamadas de `git` rodaram com `cwd = worktreeDir`) —
    // o que sobra é descartar o worktree temporário. O `checkout` de volta
    // pro branch original era o risco do #6703 (checkout compartilhado
    // preso em `site-publish/{slug}`); no worktree não há esse risco, e o
    // `git worktree remove --force` é fail-soft: se falhar (já removido,
    // path desaparecido, permissão), loga e segue — o worktree é temp,
    // `main` tem fallback de `rmSync` + `git worktree prune`, e o custo de
    // deixar um worktree órfão é um `git worktree list` mais longo, nunca
    // um checkout corrompido.
    if (worktreeDir) {
      try {
        git(["worktree", "remove", "--force", worktreeDir], rootDir);
      } catch (e) {
        process.stderr.write(
          `[site-page] aviso: remoção do worktree temporário '${worktreeDir}' falhou (${(e as Error).message}) — ` +
            `use 'git worktree prune' ou remova manualmente (#8636).\n`,
        );
      }
    } else {
      // Sempre volta pro branch original, mesmo em erro — o checkout
      // compartilhado nunca fica preso numa branch de publicação de página.
      // #6703 achado 3: o `checkout` de volta em si pode lançar (conflito,
      // I/O, branch original removida por outra sessão) — sem este try/catch,
      // essa exceção pulava DIRETO pro topo do `finally`, e
      // `releaseSitePublishLock` NUNCA rodava (o lock só sairia pelo TTL) E o
      // checkout compartilhado ficava preso em `site-publish/{slug}`. O
      // release precisa rodar independente do checkout de volta ter lançado
      // ou não — por isso vira um `catch` que só loga, nunca relança (não
      // pode mascarar o erro real que já estava em curso e propagando por
      // cima deste `finally`).
      try {
        git(["checkout", originalBranch], rootDir);
      } catch (e) {
        process.stderr.write(
          `[site-page] aviso: checkout de volta para '${originalBranch}' falhou (${(e as Error).message}) — ` +
            `checkout compartilhado pode ter ficado preso em '${branchName}'.\n`,
        );
      }
    }
    // #6626: libera o lock só DEPOIS da tentativa de checkout de volta (ou, no
    // caminho do worktree, da remoção do worktree) — a janela protegida cobre
    // a troca inteira, não só metade dela. No worktree, o lock continua
    // valendo porque o `gh pr create` cross-sessão é a única parte mesmo
    // assim compartilhada.
    releaseSitePublishLock(rootDir, lockSessionId, lock);
  }

  return { committed, pushed, prUrl, prNumber, prCreated, fetchStale, ...(noChanges ? { noChanges } : {}) };
}

/**
 * Espera pelo head da PR depois do push: prazo de relógio de 60 s, que inclui
 * as leituras do `gh` e as renovações do lock (cada uma abre um `npx tsx`), para
 * caber com o push nos 120 s padrão do Bash que chama o script. O lock (TTL de
 * 2 min) é renovado a cada 4 voltas, cerca de 20 s.
 */
const SITE_PR_HEAD_WAIT_MS = 60_000;
const SITE_PR_HEAD_READ_DELAY_MS = 5_000;
const SITE_PR_HEAD_RENEW_EVERY = 4;

/** #16481: head da PR não alcançou o push. Carrega a PR para o state não a perder. */
export class SitePrHeadMismatch extends Error {
  constructor(message: string, readonly prUrl: string, readonly prNumber: number) {
    super(message);
  }
}

/**
 * #16481: a PR aberta desta branch que pode ser reaproveitada (e mergeada):
 * do próprio repo, base `master` e head igual ao SHA recém-enviado. PR de fork
 * (ou sem o campo) é ignorada. PR do repo com outro head é relida algumas vezes
 * (o GitHub atualiza o head depois do push) e, persistindo, lança. `[]` = criar.
 */
export function findOwnSitePagePr(
  rootDir: string,
  branchName: string,
  pushedSha: string,
  gh: GhRunner = defaultGhRunner,
  sleep: SleepFn = defaultSleep,
  renewLock: () => void = () => {},
  now: () => number = () => Date.now(),
): Array<{ number: number; url: string }> {
  const deadline = now() + SITE_PR_HEAD_WAIT_MS;
  for (let attempt = 1; ; attempt++) {
    const raw = gh(
      ["pr", "list", "--head", branchName, "--base", "master", "--state", "open",
        "--json", "number,url,isCrossRepository,baseRefName,headRefOid"],
      rootDir,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = [];
    }
    const own = (Array.isArray(parsed) ? parsed : []).filter(
      (p): p is { number: number; url: string; headRefOid?: string } =>
        isSameRepoPr(p) && (p as { baseRefName?: unknown }).baseRefName === "master",
    );
    if (own.length === 0) return [];
    const match = own.filter((p) => pushedSha !== "" && p.headRefOid === pushedSha);
    if (match.length > 0) return match;
    if (now() >= deadline) {
      throw new SitePrHeadMismatch(
        `PR #${own[0].number} de '${branchName}' não está no commit recém-enviado (${pushedSha || "?"}, ` +
          `PR em ${own[0].headRefOid ?? "?"}), não reaproveitada nem mergeada (#16481)`,
        own[0].url,
        own[0].number,
      );
    }
    if (attempt % SITE_PR_HEAD_RENEW_EVERY === 0) renewLock();
    sleep(Math.max(0, Math.min(SITE_PR_HEAD_READ_DELAY_MS, deadline - now())));
  }
}

/** Regenera no checkout que será staged, com a mesma política fail-soft. */
function regenerateArchiveIndex(rootDir: string, sitemapRelPath: string): boolean {
  const sitemapAbsPath = resolve(rootDir, sitemapRelPath);
  const pagesDirAbs = resolve(rootDir, "workers", "site", "public", "p");
  const outDirAbs = resolve(rootDir, dirname(sitemapRelPath));
  let archiveIndexRegenerated = false;
  try {
    // Regenera o índice paginado inteiro (`archive/{n}`) a partir do
    // MESMO sitemap.xml/pages-dir já atualizados acima — barato (~9
    // páginas com `ARCHIVE_INDEX_PAGE_SIZE=30`), mesmo custo que o cron
    // `regen-home.yml` diário já paga. Sem `--no-sitemap`: poda de
    // páginas órfãs e limpeza do sitemap acontecem na MESMA execução
    // (ver docstring de `gen-archive-index.ts`) — este publish já É o
    // commit que vai levar essa mudança.
    const code = genArchiveIndexMain([
      "--sitemap",
      sitemapAbsPath,
      "--pages-dir",
      pagesDirAbs,
      "--out-dir",
      outDirAbs,
    ]);
    archiveIndexRegenerated = code === 0;
    if (code !== 0) {
      process.stderr.write(
        `[site-page] aviso: gen-archive-index (#8645) saiu com code ${code} — índice paginado do acervo ` +
          "pode estar sem a página nova.\n",
      );
    }
  } catch (e) {
    process.stderr.write(
      `[site-page] aviso: gen-archive-index (#8645) falhou (${(e as Error).message}) — índice paginado ` +
        "do acervo pode estar sem a página nova.\n",
    );
  }

  return archiveIndexRegenerated;
}

/**
 * @param git Injetável (#6202 review, problema P2-G) — permite exercitar a
 *   amarração de `publish` com um `GitRunner` controlado, sem depender de um
 *   repositório git real. Default: `defaultGitRunner` (git de verdade).
 * @param gh Injetável (#6598, mesmo motivo do `git` acima) — permite
 *   exercitar `gh pr create`/`gh pr list` sem depender do CLI `gh` real.
 *   Default: `defaultGhRunner` (gh de verdade).
 * @param lock Injetável (#6626, mesmo motivo do `git`/`gh` acima) — permite
 *   exercitar o merge lock sem depender de `session-registry.ts` real.
 *   Default: `defaultLockRunner` (subprocesso de verdade).
 * @param sleep Injetável (#6626) — pausa entre retries de lock. Default:
 *   `defaultSleep` (sono real via `Atomics.wait`).
 */
export function productionDeps(
  rootDir: string = ROOT,
  git: GitRunner = defaultGitRunner,
  gh: GhRunner = defaultGhRunner,
  lock: LockRunner = defaultLockRunner,
  sleep: SleepFn = defaultSleep,
  worktreeDir?: string,
  spawnWaiter: MergeWaiterSpawner = defaultMergeWaiterSpawner,
  // #10160: `0` (flag `--no-wait-merge`, Stage 5) = 1 único poll e, com o CI
  // ainda pendente, delega na hora ao waiter em background — o dispatch da
  // Etapa 5 não fica 2min parado esperando um CI que leva ~12min.
  syncWaitMs: number = SITE_PAGE_CI_SYNC_WAIT_MS,
  // #17756: "hoje" em BRT pro corte da nav, injetável pra teste.
  todayBrt?: string,
): PublishPageDeps {
  // #11673: com `worktreeDir`, a página, o sitemap, a home, o backfill e a
  // limpeza do slug velho escrevem DENTRO do worktree de publicação, criado
  // (fetch + `worktree add` de origin/master) na 1ª escrita. Antes os geradores
  // escreviam em `rootDir` e `commitAndPushSitePage` copiava pro worktree: o
  // checkout compartilhado ficava com `p/{slug}/`, `sitemap.xml` e `index.html`
  // sujos depois de toda publicação, e o `sync-code` da edição seguinte os
  // empurrava pro autostash quando não batiam com o master (o cron das 06:00
  // regera a home; o índice do acervo poda o sitemap só no worktree, #11126).
  // De quebra, o sitemap passa a nascer do origin/master recém-buscado, não da
  // cópia do checkout, que podia estar atrás. Sem `worktreeDir` (`--skip-publish`,
  // caminho legado), tudo segue em `rootDir`, como sempre.
  let writeRootReady = !worktreeDir;
  let preparedFetchStale = false;
  const writeRoot = (slug?: string): string => {
    if (!worktreeDir) return rootDir;
    if (!writeRootReady) {
      preparedFetchStale = prepareSitePublishWorktree(rootDir, worktreeDir, git, slug, gh).fetchStale;
      writeRootReady = true;
    }
    return worktreeDir;
  };
  return {
    readEditionInputs,
    writePage: (slug, html) => {
      const dir = join(resolve(writeRoot(slug), "workers", "site", "public", "p"), slug);
      mkdirSync(dir, { recursive: true });
      // #13995: blocos comuns viram arquivo; grava antes da página que aponta pra eles.
      const page = externalizeInlineBlocks(html);
      writeSharedAssets(resolve(writeRoot(slug), "workers", "site", "public"), page.assets);
      writeFileSync(join(dir, "index.html"), page.html, "utf8");
    },
    updateSitemapAndHome: (post, sitemapRelPath) => {
      const base = writeRoot(post.slug);
      const sitemapAbsPath = resolve(base, sitemapRelPath);
      const homeAbsPath = resolve(base, homePageRelPathFromSitemap(sitemapRelPath));
      const pagesDir = resolve(base, "workers", "site", "public", "p");

      let existingXml: string;
      try {
        existingXml = readFileSync(sitemapAbsPath, "utf8");
      } catch (e) {
        // Sitemap ainda não existe (1ª edição publicada por este caminho,
        // ou diretório recém-criado) — nasce vazio, mesmo formato que
        // `buildSitemapXml` já produz pro gerador em lote. Mas ENOENT é o
        // ÚNICO erro que essa leitura tolera silenciosamente — qualquer
        // outro (permissão negada, etc.) é um erro genuíno de leitura, não
        // "sitemap ausente", e recriar vazio nesse caso apagaria entradas
        // que na verdade existem em disco (#6454 self-review).
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          process.stderr.write(
            `[site-page] aviso: leitura de ${sitemapAbsPath} falhou com erro diferente de ENOENT ` +
              `(${(e as Error).message}) — seguindo com sitemap vazio mesmo assim.\n`,
          );
        }
        existingXml = buildSitemapXml([]);
      }
      const newXml = addSitemapEntry(existingXml, sitemapEntryFromPost(post));
      const sitemapChanged = newXml !== existingXml;
      if (sitemapChanged) {
        mkdirSync(dirname(sitemapAbsPath), { recursive: true });
        writeFileSync(sitemapAbsPath, newXml, "utf8");
      }

      // Regenera a home sempre que este passo roda — idempotente e barato
      // (lê arquivos já em disco), e cobre o caso em que a entrada já
      // estava no sitemap mas `index.html` ficou pra trás por uma falha
      // anterior no meio do commit/push.
      const readPageHtml = (s: string): string | null => {
        const p = join(pagesDir, s, "index.html");
        return existsSync(p) ? readFileSync(p, "utf8") : null;
      };
      const feed = buildHomeFeed(newXml, readPageHtml, ARCHIVE_CARD_LIMIT + 1);
      // #13323: a seção "Vídeos" acompanha a home — a página republicada com
      // o link do vídeo (video-d1-link-watch) já põe o vídeo na home.
      // #13382 item 2: `/videos` (`gen-videos-page.ts`) NÃO é regenerada
      // aqui, só no `regen-home.yml` (06:00 BRT) — de propósito: escrevê-la
      // exigiria pôr `public/videos/` no commit único desta publicação
      // (`pathsToStage`/`optionalPaths`, worktree isolado #11673) só para
      // adiantar uma página secundária em poucas horas. Até as 06:00 a home
      // pode mostrar um card que `/videos` ainda não lista.
      const videos = buildVideoFeed(newXml, readPageHtml, HOME_VIDEO_LIMIT);
      const homeHtml = buildIndexHtml({ feature: feed[0] ?? null, archive: feed.slice(1), videos });
      mkdirSync(dirname(homeAbsPath), { recursive: true });
      writeFileSync(homeAbsPath, homeHtml, "utf8");

      return { sitemapChanged };
    },
    // #8645: roda DEPOIS de `updateSitemapAndHome` (o sitemap já reflete a
    // entrada desta edição) e ANTES do commit único — ver docstring do
    // campo em `PublishPageDeps` pros 2 gaps que isto fecha.
    backfillAndReindexArchive: (slug, sitemapRelPath) => {
      const base = writeRoot(slug);
      const sitemapAbsPath = resolve(base, sitemapRelPath);
      const pagesDirAbs = resolve(base, "workers", "site", "public", "p");

      let seoImageAdded = false;
      let neighborPaths: string[] = [];
      try {
        const sitemapXml = readFileSync(sitemapAbsPath, "utf8");
        // `onlySlug` (#8645): restringe o backfill a ESTA página (e à nav das
        // vizinhas, #17756), ver docstring de `runBackfill`.
        const result = runBackfill(pagesDirAbs, sitemapXml, { onlySlug: slug, todayBrt });
        seoImageAdded = result.jsonLdImageChanged > 0;
        neighborPaths = result.neighborsChanged.map((s) => ["workers", "site", "public", "p", s].join("/"));
      } catch (e) {
        process.stderr.write(
          `[site-page] aviso: backfill de SEO (#8645) falhou pra /p/${slug} (${(e as Error).message}) — ` +
            "página segue publicada, mas pode faltar `image` no JSON-LD.\n",
        );
      }

      // #11126: no modo isolado, o índice só é escrito após criar o worktree.
      const archiveIndexRegenerated = !worktreeDir && regenerateArchiveIndex(rootDir, sitemapRelPath);

      return { seoImageAdded, archiveIndexRegenerated, archiveIndexDeferred: !!worktreeDir, neighborPaths };
    },
    supersedePrevious: (args) => supersedePreviousSitePage(rootDir, gh, args, git, writeRoot(args.newSlug)),
    publish: (slug, sitemapPath?: string, editionDir?: string, removedPaths?: string[], redirect?: SlugRedirect, updatedPaths?: string[]) => {
      // #11673: garante o worktree mesmo se nenhuma escrita o criou (deps de teste).
      writeRoot(slug);
      const committedResult = commitAndPushSitePage(
        rootDir,
        slug,
        git,
        sitemapPath,
        gh,
        lock,
        sleep,
        worktreeDir,
        removedPaths,
        redirect,
        sitemapPath ? (dir) => { regenerateArchiveIndex(dir, sitemapPath); } : undefined,
        !!worktreeDir,
        updatedPaths,
      );
      const { pushed, prUrl, prNumber, prCreated } = committedResult;
      const fetchStale = committedResult.fetchStale || preparedFetchStale;
      // #8158 (revoga #6598): só tenta mergear quando há um PR de verdade
      // pra checar — `prNumber` ausente (gh pr create/list não devolveu URL
      // parseável) não é motivo pra lançar aqui, é motivo pra não tentar.
      if (committedResult.noChanges) {
        // #15972: nada a mergear — a página já está em master.
        return { pushed, prCreated, noChanges: true, merged: true, mergeReason: NO_CHANGES_REASON, fetchStale };
      }
      if (prNumber === undefined) {
        return { pushed, prUrl, prNumber, prCreated, merged: false, mergeReason: "sem prNumber — nada a mergear", fetchStale };
      }
      // #10199: este PR é o corrente agora — se uma republicação anterior o
      // marcou como substituído (A → B → A), o marcador sai antes do waiter
      // ler, senão ele desiste em silêncio.
      if (editionDir) {
        const err = unmarkSitePagePrSuperseded(editionDir, prNumber);
        if (err) {
          process.stderr.write(
            `[site-page] aviso: PR #${prNumber} segue no marcador de substituídos (${err}) — o waiter vai desistir; mergear à mão (#10199)\n`,
          );
        }
      }
      const attempt = waitAndMergeSitePagePr(rootDir, prNumber, gh, sleep, syncWaitMs);
      let mergeReason = attempt.reason;
      if (!attempt.merged && attempt.timedOut) {
        // #9593: o job `test` leva ~12min — a espera síncrona de 2min quase
        // nunca o vê fechar. Delega a um waiter destacado em vez de deixar o
        // PR parado até alguém mergear à mão. Fail-soft: spawn falho só vira
        // texto no motivo (o PR fica aberto, mesmo fallback de antes).
        try {
          const { pid, deferred } = spawnWaiter({ rootDir, prNumber, editionDir });
          mergeReason = deferred
            ? `${attempt.reason}; merge fica com o chamador (--merge-pr ${prNumber} em foreground, #12284)`
            : `${attempt.reason}; merge delegado ao waiter em background (pid ${pid ?? "?"}, até ` +
              `${Math.round(SITE_PAGE_CI_BACKGROUND_WAIT_MS / 60_000)}min) — ele grava o desfecho em ` +
              `_internal/site-page-published.json (#9593)`;
        } catch (e) {
          mergeReason = `${attempt.reason}; waiter em background NÃO disparou (${(e as Error).message}) (#9593)`;
        }
      }
      return { pushed, prUrl, prNumber, prCreated, merged: attempt.merged, mergeReason, fetchStale };
    },
    log: (line) => process.stderr.write(`[site-page] ${line}\n`),
  };
}

export function publishEditionSitePage(
  editionDir: string,
  deps: PublishPageDeps,
  opts: {
    skipPublish?: boolean;
    slug?: string;
    sitemap?: string;
    previous?: PreviousSitePage | null;
    /** #10265: todos os slugs já publicados desta edição (`readSitePageSlugHistory`). */
    priorSlugs?: readonly string[];
  } = {},
): PublishPageResult {
  let inputs: EditionPageInputs | null;
  try {
    inputs = deps.readEditionInputs(editionDir, opts.slug);
  } catch (e) {
    if (e instanceof EditionInputsInvalid) {
      deps.log(`artefato presente mas inválido: ${e.message}`);
      return { code: 4, reason: e.message };
    }
    const reason = `artefatos da edição ilegíveis: ${(e as Error).message}`;
    deps.log(reason);
    return { code: 3, reason };
  }
  if (!inputs) {
    const reason = "edição sem newsletter-final.html ou sem 05-published.json — nada a publicar ainda";
    deps.log(reason);
    return { code: 2, reason };
  }

  // #15972: o HTML foi renderizado de OUTRA versão do `02-reviewed.md` (o
  // carimbo do render, #10258, difere do hash atual): a página sairia com o
  // texto velho. Recusa já, dizendo o que rodar. Sem carimbo, checagem pulada.
  const staleHtml = checkHtmlRenderedFromCurrentReviewed(editionDir);
  if (staleHtml) {
    deps.log(staleHtml);
    return { code: 4, reason: staleHtml };
  }

  const built = buildEditionArchivePost(inputs);
  if (!built.ok) {
    deps.log(`artefato presente mas inválido: ${built.reason}`);
    return { code: 4, reason: built.reason };
  }

  let html: string;
  try {
    html = buildArchivePageHtml(built.post, inputs.video ? { video: inputs.video } : {}); // #12080
  } catch (e) {
    if (e instanceof UnresolvedMergeTagError) {
      // #6202 guard: recusa fechada, ANTES de qualquer write/commit/push.
      // `e.tags` já vem deduplicado (ver docstring de UnresolvedMergeTagError
      // em lib/site-archive-pages.ts). Não é sintoma de bug de config — é o
      // caminho esperado até o #6210 decidir o que a página web faz com o
      // bloco de voto (ver docstring do módulo pro exit code 5).
      const reason =
        `página de /p/${built.post.slug} recusada — merge tag não resolvida: ${e.tags.join(", ")}. ` +
        `newsletter-final.html é insumo de E-MAIL (o ESP expande a merge tag só no ENVIO); uma página ` +
        `web estática nunca passa por essa expansão. Nada foi escrito/commitado. Resolver via #6210 ` +
        `(o que a página web faz com o bloco de voto do É IA?), não neste passo.`;
      deps.log(`GUARD (#6202): ${reason}`);
      return { code: 5, reason, tags: e.tags };
    }
    const reason = `render da página falhou: ${(e as Error).message}`;
    deps.log(reason);
    return { code: 3, reason };
  }

  try {
    deps.writePage(built.post.slug, html);
  } catch (e) {
    const reason = `escrita da página falhou: ${(e as Error).message}`;
    deps.log(reason);
    return { code: 3, reason };
  }
  deps.log(`página escrita: /p/${built.post.slug} (${html.length} bytes)`);

  // #10194: republicação com slug novo (título do D1 mudou depois do
  // §5b-site). Antes de `updateSitemapAndHome` — a entrada velha sai do
  // sitemap antes da nova entrar, e a home regenerada já nasce sem ela. Só
  // quando vai publicar: `--skip-publish` nunca fecha PR de ninguém.
  let removedPaths: string[] = [];
  let redirect: SlugRedirect | undefined;
  const previous = opts.previous;
  if (!opts.skipPublish && previous && previous.slug !== built.post.slug && deps.supersedePrevious) {
    try {
      const out = deps.supersedePrevious({
        oldSlug: previous.slug,
        newSlug: built.post.slug,
        oldPrNumber: previous.prNumber,
        sitemapRelPath: opts.sitemap,
        editionDirAbs: editionDir,
      });
      removedPaths = out.removedPaths;
      redirect = { oldSlug: previous.slug, newSlug: built.post.slug };
      deps.log(
        `slug mudou na republicação: /p/${previous.slug} -> /p/${built.post.slug} (#10194) — PR anterior ` +
          `${previous.prNumber !== undefined ? `#${previous.prNumber}` : "não identificado"}: ${out.oldPrState}; ` +
          `entrada velha ${out.sitemapEntryRemoved ? "removida do" : "ausente no"} sitemap` +
          (removedPaths.length > 0 ? `; página velha sai no commit novo (${removedPaths.join(", ")})` : "") +
          (out.notes.length > 0 ? `; avisos: ${out.notes.join("; ")}` : ""),
      );
    } catch (e) {
      deps.log(`aviso: limpeza do slug anterior /p/${previous.slug} falhou (${(e as Error).message}) (#10194)`);
    }
  }

  // #10265: o redirect e o `git rm` de um slug substituído só viviam no commit
  // do PR da republicação que trocou o slug. Toda republicação reconstrói a
  // branch a partir de master, então uma republicação seguinte com o MESMO
  // slug (A→B→B) ou uma cadeia (A→B→C, com o PR B fechado antes do merge)
  // perdia essa limpeza. Reaplica a cada republicação, para TODOS os slugs já
  // publicados desta edição: redirect pro slug atual, entrada fora do sitemap
  // e `git rm` da página (o commit só remove o que estiver tracked, então
  // página que nunca chegou ao master não entra). O slug tratado no bloco
  // acima (PR fechado/marcado) não passa de novo.
  if (!opts.skipPublish && deps.supersedePrevious) {
    const current = built.post.slug;
    const older = [...new Set(opts.priorSlugs ?? [])].filter(
      (s) => s && s !== current && !(redirect && s === redirect.oldSlug),
    );
    for (const oldSlug of older) {
      try {
        // Sem `oldPrNumber`: o PR desse slug já foi tratado na troca original.
        // Só tira a entrada do sitemap e a cópia local da página.
        deps.supersedePrevious({ oldSlug, newSlug: current, sitemapRelPath: opts.sitemap, editionDirAbs: editionDir });
      } catch (e) {
        deps.log(`aviso: limpeza do slug anterior /p/${oldSlug} falhou (${(e as Error).message}) (#10265)`);
      }
      const rel = ["workers", "site", "public", "p", oldSlug].join("/");
      if (!removedPaths.includes(rel)) removedPaths.push(rel);
    }
    if (older.length > 0) {
      redirect = redirect
        ? { ...redirect, priorSlugs: older }
        : { oldSlug: older[0], newSlug: current, priorSlugs: older.slice(1) };
      deps.log(
        `slugs anteriores desta edição reaplicados (#10265): ${older.map((s) => `/p/${s}`).join(", ")} -> /p/${current} ` +
          `(redirect + remoção da página se ela estiver no master)`,
      );
    }
  }

  // #6454: sitemapRelPath é o caminho relativo do sitemap.xml a ser
  // atualizado alongside da página. O caller (main) passa --sitemap; em
  // testes é undefined. Roda ANTES do check de --skip-publish — escrever
  // localmente (sitemap + home) é parte de "escrita", não de "publicar"
  // (commit/push), mesma distinção que `writePage` já faz acima.
  const sitemapRelPath = opts.sitemap;
  let neighborPaths: string[] = []; // #17756
  if (sitemapRelPath && deps.updateSitemapAndHome) {
    try {
      const { sitemapChanged } = deps.updateSitemapAndHome(built.post, sitemapRelPath);
      deps.log(
        sitemapChanged
          ? `sitemap.xml atualizado com /p/${built.post.slug} (${sitemapRelPath}); home regenerada (${homePageRelPathFromSitemap(sitemapRelPath)})`
          : `sitemap.xml já continha /p/${built.post.slug} — home regenerada mesmo assim (idempotente)`,
      );
    } catch (e) {
      // Fail-soft, mesma disciplina do módulo inteiro: a página em si já
      // foi escrita e segue sendo publicada normalmente — o feed da home
      // ficar desatualizado nesta rodada não pode derrubar a edição.
      deps.log(
        `aviso: atualização de sitemap.xml/home falhou (${(e as Error).message}) — página do acervo segue publicada normalmente.`,
      );
    }

    // #8645: precisa do `sitemap.xml` já atualizado acima (a entrada desta
    // edição precisa estar lá pro backfill resolver vizinhos e pro índice
    // paginado incluir a página nova) — por isso roda DEPOIS, mas ainda
    // ANTES do commit único (a mesma disciplina de "escrita local antes de
    // publicar" do bloco acima). Fail-soft: nunca pode reverter a
    // publicação da página em si, que já aconteceu.
    if (deps.backfillAndReindexArchive) {
      try {
        const backfill = deps.backfillAndReindexArchive(built.post.slug, sitemapRelPath);
        const { seoImageAdded, archiveIndexRegenerated, archiveIndexDeferred } = backfill;
        neighborPaths = backfill.neighborPaths ?? [];
        deps.log(
          `backfill/reindex do acervo (#8645): ${seoImageAdded ? "image adicionada ao JSON-LD" : "JSON-LD já tinha image (ou página sem hero)"}; ` +
            `${archiveIndexDeferred ? "índice paginado será regenerado no worktree antes do commit" : archiveIndexRegenerated ? "índice paginado regenerado" : "índice paginado NÃO regenerado (ver aviso acima)"}`,
        );
      } catch (e) {
        deps.log(
          `aviso: backfill/reindex do acervo (#8645) falhou (${(e as Error).message}) — página do acervo segue publicada normalmente.`,
        );
      }
    }
  }

  if (opts.skipPublish) {
    deps.log("publicação pulada (--skip-publish) — a página só existe localmente.");
    return { code: 0, slug: built.post.slug, bytes: html.length, published: false };
  }

  let publishResult: PublishResult;
  try {
    publishResult = deps.publish(built.post.slug, sitemapRelPath, editionDir, removedPaths, redirect, neighborPaths);
  } catch (e) {
    if (e instanceof SitePrHeadMismatch) {
      // O push passou: falta só o GitHub refletir o head (ou alguém conferir a PR).
      const reason = `push feito, PR não reaproveitada: ${e.message}. Conferir a PR e re-rodar o script`;
      deps.log(reason);
      return { code: 3, reason, prUrl: e.prUrl, prNumber: e.prNumber };
    }
    // #11673: a página foi gerada no worktree temporário, que sai junto com
    // a falha (no caminho legado/`--skip-publish` ela fica em `rootDir`). A
    // geração é determinística a partir dos insumos da edição: re-rodar o
    // script regera tudo, então a falha só adia a publicação.
    const reason = `commit/push falhou — re-rodar o script regera a página (#11673): ${(e as Error).message}`;
    deps.log(reason);
    return { code: 3, reason };
  }

  // #6202 review, problema P1-B: `published` só é `true` quando `publish()`
  // confirma o push (de fato ocorreu, ou já estava em dia com o remoto) —
  // nunca inferido do sucesso de `deps.writePage`/da ausência de exceção.
  // #6598: `published: true` não significa mais "já no próximo deploy" —
  // significa "branch pushada, PR aberto/reusado, aguardando merge".
  if (publishResult.noChanges) {
    deps.log(`${NO_CHANGES_REASON} — /p/${built.post.slug}`);
    return {
      code: 0,
      slug: built.post.slug,
      bytes: html.length,
      published: true,
      merged: true,
      mergeReason: NO_CHANGES_REASON,
      noChanges: true, // #15992
      ...(publishResult.fetchStale ? { fetchStale: true } : {}),
    };
  }
  if (publishResult.pushed) {
    // #8158 (revoga #6598): "merge pendente pro deploy" só é verdade quando
    // `waitAndMergeSitePagePr` não conseguiu mergear sozinho — o caso comum
    // agora é `merged: true`, e o log precisa refletir isso (senão o editor
    // lê "merge pendente" numa edição que já foi deployada).
    let prNote: string;
    if (!publishResult.prUrl) {
      prNote = " — push confirmado, mas gh pr create/list não retornou URL";
    } else if (publishResult.merged) {
      prNote = ` — PR ${publishResult.prCreated ? "aberto" : "reusado"} e MERGEADO automaticamente: ${publishResult.prUrl} (${publishResult.mergeReason})`;
    } else {
      prNote = ` — PR ${publishResult.prCreated ? "aberto" : "reusado"}: ${publishResult.prUrl} — NÃO mergeado (${publishResult.mergeReason ?? "motivo desconhecido"}), fica pra revisão manual`;
    }
    deps.log(`publicado — branch site-publish/${built.post.slug} em dia com o remoto${prNote}`);
    return {
      code: 0,
      slug: built.post.slug,
      bytes: html.length,
      published: true,
      prUrl: publishResult.prUrl,
      merged: publishResult.merged,
      // #8158 fleet review, finding 1: `mergeReason` (o PORQUÊ de merged:false —
      // CI vermelho vs. bloqueado por conflito vs. timeout vs. erro de `gh`, cada
      // um com texto distinto) estava sendo descartado aqui, sobrando só o
      // booleano em `_internal/site-page-published.json`. Quem auditar esse
      // arquivo depois não conseguia distinguir os motivos.
      mergeReason: publishResult.mergeReason,
      ...(publishResult.fetchStale ? { fetchStale: true } : {}),
    };
  }
  deps.log(`git commit/push rodou sem lançar mas não confirmou push — /p/${built.post.slug} não tem branch pushada ainda`);
  return {
    code: 0,
    slug: built.post.slug,
    bytes: html.length,
    published: false,
    ...(publishResult.fetchStale ? { fetchStale: true } : {}),
  };
}

/**
 * #9278: na 261001 o PR do site ficou aberto (CI não convergiu em 120 s), a
 * sessão não pôde mergear (guard #5716) e o editor mergeou à mão — sem isso,
 * o link `/p/{slug}` do e-mail daria 404 às 06:00. `published: true` com
 * `merged: false` passava silencioso no gate 6 (só `published` era olhado).
 * Devolve o texto de BLOQUEIO com prazo, ou `null` quando não há o que
 * mergear (merged, ou sem publicação — essa tem aviso próprio via
 * `SITE_PUBLISH_OK === false`).
 *
 * #9326: bloqueia também SEM `prUrl`. `publish()` devolve `pushed: true` +
 * `merged: false` quando `gh pr create/list` não deu URL parseável ("sem
 * prNumber — nada a mergear") — a branch está pushada, nada foi mergeado, e
 * o link `/p/{slug}` do e-mail daria 404 do mesmo jeito. Antes isso caía no
 * `null` e o gate 6 ficava verde (o único aviso era uma linha de stderr).
 */
/**
 * #10194: página do site publicada ANTES nesta edição, lida do
 * `_internal/site-page-published.json` da última chamada. Só conta publicação
 * confirmada (`published: true` + slug). #10198: quando a última chamada
 * falhou, vale o `last_published` que ela herdou — a tentativa falha pode ter
 * rodado o supersede e precisa que a próxima o refaça (o `git rm` da página
 * velha só entra no commit que de fato for pushado).
 */
export interface PreviousSitePage {
  slug: string;
  prNumber?: number;
}

/**
 * #10198: campo do state file com o último par (slug, PR) CONFIRMADO. O state
 * é sobrescrito a cada chamada; sem isto, uma tentativa que falha DEPOIS do
 * supersede (push/lock/worktree → `code: 3`, `published: false`, sem slug)
 * apagava a memória do slug velho e a rodada seguinte não refazia o supersede
 * — `p/{slug-velho}` ficava no master pra sempre, ou o PR velho seguia aberto
 * e sem marcador pro waiter.
 */
export const SITE_PAGE_LAST_PUBLISHED_FIELD = "last_published";

/** Extrai `{ slug, prNumber? }` de um registro — `null` se não houver slug. */
function previousFromRecord(rec: Record<string, unknown>): PreviousSitePage | null {
  if (typeof rec.slug !== "string" || !rec.slug) return null;
  const prNumber =
    typeof rec.prNumber === "number"
      ? rec.prNumber
      : parsePrNumberFromUrl(typeof rec.prUrl === "string" ? rec.prUrl : undefined);
  return { slug: rec.slug, ...(prNumber !== undefined ? { prNumber } : {}) };
}

/**
 * #10198: o par a carregar em `last_published` dado o state ANTERIOR (o que
 * está em disco) — a publicação confirmada dele, senão o `last_published` que
 * ele já carregava. Pura.
 */
export function lastConfirmedSitePage(state: Record<string, unknown> | null): PreviousSitePage | null {
  if (!state) return null;
  if (state.published === true) {
    const own = previousFromRecord(state);
    if (own) return own;
  }
  const last = state[SITE_PAGE_LAST_PUBLISHED_FIELD];
  return last && typeof last === "object" ? previousFromRecord(last as Record<string, unknown>) : null;
}

/**
 * #10265: campo do state file com TODOS os slugs já publicados (confirmados)
 * desta edição, em ordem. `last_published` só guarda o último; o redirect e o
 * `git rm` dos anteriores precisam ser reaplicados a cada republicação, porque
 * a branch de publicação sempre renasce de master.
 */
export const SITE_PAGE_PUBLISHED_SLUGS_FIELD = "published_slugs";

/**
 * #10265: slugs já publicados registrados no state. State anterior ao campo
 * (só `last_published`/publicação confirmada) entra semeado com esse slug. Pura.
 */
export function publishedSlugHistory(state: Record<string, unknown> | null): string[] {
  if (!state) return [];
  const out: string[] = [];
  const raw = state[SITE_PAGE_PUBLISHED_SLUGS_FIELD];
  if (Array.isArray(raw)) {
    for (const s of raw) if (typeof s === "string" && s && !out.includes(s)) out.push(s);
  }
  const last = lastConfirmedSitePage(state);
  if (last && !out.includes(last.slug)) out.push(last.slug);
  return out;
}

/** #10265: `publishedSlugHistory` do state em disco; ausente/ilegível → `[]`. */
export function readSitePageSlugHistory(editionDirAbs: string): string[] {
  const path = join(editionDirAbs, "_internal", "site-page-published.json");
  if (!existsSync(path)) return [];
  try {
    return publishedSlugHistory(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>);
  } catch (e) {
    process.stderr.write(
      `[site-page] aviso: ${path} ilegível (${(e as Error).message}) — slugs anteriores não reaplicados (#10265)\n`,
    );
    return [];
  }
}

export function readPreviousSitePage(editionDirAbs: string): PreviousSitePage | null {
  const path = join(editionDirAbs, "_internal", "site-page-published.json");
  if (!existsSync(path)) return null;
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return lastConfirmedSitePage(state);
  } catch (e) {
    process.stderr.write(
      `[site-page] aviso: ${path} ilegível (${(e as Error).message}) — republicação não confere slug anterior (#10194)\n`,
    );
    return null;
  }
}

/**
 * #10194: marcador durável dos PRs de página substituídos por uma republicação
 * com slug novo. Arquivo à parte (não o state file) porque o state file é
 * sobrescrito a cada chamada e o waiter antigo precisa ler a desistência
 * durante os 35min dele. Append-only.
 */
const SITE_PAGE_SUPERSEDED_FILE = "site-page-superseded.json";

export function readSupersededPrNumbers(editionDirAbs: string): number[] {
  try {
    const raw = JSON.parse(readFileSync(join(editionDirAbs, "_internal", SITE_PAGE_SUPERSEDED_FILE), "utf8")) as {
      prNumbers?: unknown;
    };
    return Array.isArray(raw.prNumbers) ? raw.prNumbers.filter((n): n is number => typeof n === "number") : [];
  } catch {
    return [];
  }
}

/**
 * #10199: tira `prNumber` do marcador quando ele volta a ser o PR CORRENTE da
 * página (republicação A → B → A reusa a branch `site-publish/A` e o PR #A
 * ainda aberto). Sem isto o waiter de #A lê o marcador e desiste em silêncio
 * (`shouldAlert` falso pra PR substituído). Chamado assim que o PR da
 * publicação é conhecido, ANTES de disparar o waiter. Fail-soft: devolve o
 * erro em vez de lançar.
 */
export function unmarkSitePagePrSuperseded(editionDirAbs: string, prNumber: number): string | undefined {
  const current = readSupersededPrNumbers(editionDirAbs);
  if (!current.includes(prNumber)) return undefined;
  try {
    writeFileAtomic(
      join(editionDirAbs, "_internal", SITE_PAGE_SUPERSEDED_FILE),
      JSON.stringify(
        { prNumbers: current.filter((n) => n !== prNumber), updated_at: new Date().toISOString() },
        null,
        2,
      ),
    );
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

function markSitePagePrSuperseded(editionDirAbs: string, prNumber: number): void {
  const current = readSupersededPrNumbers(editionDirAbs);
  if (current.includes(prNumber)) return;
  mkdirSync(join(editionDirAbs, "_internal"), { recursive: true });
  writeFileAtomic(
    join(editionDirAbs, "_internal", SITE_PAGE_SUPERSEDED_FILE),
    JSON.stringify({ prNumbers: [...current, prNumber], updated_at: new Date().toISOString() }, null, 2),
  );
}

/**
 * #10266: a ref de tracking `refs/remotes/origin/{branch}` sobrevive quando a
 * branch remota some por fora do fluxo (DELETE via API, "delete branch on
 * close", limpeza manual) — nada roda `fetch --prune`. Num A→B→A o
 * `push --force-with-lease` esperaria o commit antigo numa branch inexistente
 * e recusaria. Só apaga a ref de tracking quando `ls-remote` CONFIRMA que a
 * branch não existe no remoto (exit 2); erro de rede/ambíguo não apaga nada.
 * Nunca lança; devolve nota em caso de falha.
 */
export function dropStaleTrackingRef(git: GitRunner, cwd: string, branch: string): string | undefined {
  const ref = `refs/remotes/origin/${branch}`;
  try {
    git(["rev-parse", "--verify", "--quiet", ref], cwd);
  } catch {
    return undefined; // sem ref local: nada a limpar
  }
  let remoteHas: boolean;
  try {
    remoteHas = git(["ls-remote", "--heads", "origin", branch], cwd).trim().length > 0;
  } catch (e) {
    return `ref local origin/${branch} não conferida (${(e as Error).message}) — rodar git fetch --prune`;
  }
  if (remoteHas) return undefined;
  try {
    git(["update-ref", "-d", ref], cwd);
  } catch (e) {
    return `ref local origin/${branch} não apagada (${(e as Error).message}) — rodar git fetch --prune`;
  }
  return undefined;
}

export interface SupersedeArgs {
  oldSlug: string;
  newSlug: string;
  oldPrNumber?: number;
  sitemapRelPath?: string;
  editionDirAbs?: string;
}

/**
 * `closed` = estava aberto e esta chamada fechou; `merged` = já mergeado (a
 * página velha está em master e sai no commit novo); `already-closed` = fechado
 * sem merge antes; `open` = continua aberto (o `gh pr close` falhou — o
 * marcador de desistência segue valendo pro waiter); `unknown` = `gh pr view`
 * falhou; `none` = nenhum PR anterior identificado.
 */
export type OldSitePagePrState = "closed" | "merged" | "already-closed" | "open" | "unknown" | "none";

/**
 * #10206: redirect de slug velho pro novo. #10265: `priorSlugs` são os demais
 * slugs já publicados desta edição — cada um ganha a sua regra pro `newSlug`.
 */
export interface SlugRedirect {
  oldSlug: string;
  newSlug: string;
  priorSlugs?: readonly string[];
}

/** #10265: origens das regras de um `SlugRedirect`, sem repetição nem o próprio destino. */
export function slugRedirectSources(redirect: SlugRedirect): string[] {
  return [...new Set([redirect.oldSlug, ...(redirect.priorSlugs ?? [])])].filter((s) => s && s !== redirect.newSlug);
}

/** #10206: `_redirects` do site, irmão do sitemap (forward-slash, relativo a rootDir). */
export function redirectsRelPathFromSitemap(sitemapRelPath: string): string {
  const i = sitemapRelPath.replace(/\\/g, "/").lastIndexOf("/");
  return (i < 0 ? "" : sitemapRelPath.slice(0, i + 1).replace(/\\/g, "/")) + "_redirects";
}

/**
 * #10206: acrescenta `/p/{velho} /p/{novo} 301` ao conteúdo de `_redirects`
 * (idempotente; ignora slugs iguais). Posts sociais já agendados levam o slug
 * velho — sem o redirect o leitor cai em 404 depois do supersede.
 *
 * #10353: nunca deixa 301 em cadeia. Regra já existente com origem
 * `/p/{velho}` tem o destino reescrito pra `/p/{novo}` (antes saía sem mexer,
 * e A→B + republicação com C deixava A→B, B→C); regra cujo destino é
 * `/p/{velho}` (X→velho) também passa a apontar pro `/p/{novo}`.
 */
export function addSlugRedirect(content: string, oldSlug: string, newSlug: string): string {
  if (oldSlug === newSlug) return content;
  const oldPath = `/p/${oldSlug}`;
  const newPath = `/p/${newSlug}`;
  const line = `${oldPath} ${newPath} 301`;
  // A -> B depois B -> A: tira a regra com origem em /p/{novo}, senão vira loop.
  const lines = content.split("\n").filter((l) => !l.trim().startsWith(`${newPath} `));
  let hasOrigin = false;
  const rewritten = lines.map((l) => {
    const tokens = l.trim().split(/\s+/);
    if (tokens.length < 2 || !tokens[0].startsWith("/p/")) return l;
    if (tokens[0] === oldPath) hasOrigin = true;
    if (tokens[0] !== oldPath && tokens[1] !== oldPath) return l;
    if (tokens[1] === newPath) return l;
    tokens[1] = newPath;
    return tokens.join(" ");
  });
  content = rewritten.join("\n");
  if (hasOrigin) return content;
  return (content === "" || content.endsWith("\n") ? content : content + "\n") + line + "\n";
}

export interface SupersedeOutcome {
  oldPrState: OldSitePagePrState;
  /** Paths (relativos a `rootDir`, forward-slash) a remover no commit do PR novo. */
  removedPaths: string[];
  sitemapEntryRemoved: boolean;
  notes: string[];
}

function viewPrState(rootDir: string, prNumber: number, gh: GhRunner): string | undefined {
  try {
    const raw = gh(["pr", "view", String(prNumber), "--json", "state"], rootDir);
    const state = (JSON.parse(raw) as { state?: unknown }).state;
    return typeof state === "string" ? state : undefined;
  } catch {
    return undefined;
  }
}

/**
 * #10194: desfaz a publicação do slug velho quando a republicação da página
 * da edição muda de slug. Ordem importa:
 *
 * 1. Marca o PR velho como substituído (o waiter dele lê isso antes de mergear
 *    e desiste) — ANTES de qualquer chamada de rede, pra fechar a janela entre
 *    o `gh pr view` e o `gh pr close`.
 * 2. `gh pr view`: OPEN → `gh pr close` (sem `--delete-branch`, que mexeria
 *    na branch local do checkout compartilhado fora do lock — #8158) + DELETE
 *    só da ref remota via `gh api`, fail-soft; se o close falhar, relê o
 *    estado (o waiter pode ter mergeado no intervalo).
 * 3. Tira a `<loc>` do slug velho do sitemap em `writeRoot` SEMPRE — mesmo com
 *    o PR velho só aberto, a escrita local da chamada anterior deixou a entrada
 *    no sitemap do checkout, e o commit novo a carregaria (duplicata).
 * 4. Apaga `p/{slug-velho}` do disco em `writeRoot`; quando o PR velho está
 *    MERGED (ou o estado não pôde ser lido), devolve esse path em
 *    `removedPaths` pra `commitAndPushSitePage` tirar a página do master no
 *    MESMO commit do PR novo — lá só sai o que estiver TRACKED.
 *
 * Fail-soft: nunca lança — cada passo que falha vira nota.
 */
export function supersedePreviousSitePage(
  rootDir: string,
  gh: GhRunner,
  args: SupersedeArgs,
  git: GitRunner = defaultGitRunner,
  // #11673: onde a página e o sitemap desta publicação são escritos — o
  // worktree de publicação em produção. `rootDir` segue como cwd do `gh`/`git`.
  writeRoot: string = rootDir,
): SupersedeOutcome {
  const notes: string[] = [];
  const { oldSlug, newSlug, oldPrNumber, sitemapRelPath, editionDirAbs } = args;
  let oldPrState: OldSitePagePrState = "none";

  if (oldPrNumber !== undefined) {
    if (editionDirAbs) {
      try {
        markSitePagePrSuperseded(editionDirAbs, oldPrNumber);
      } catch (e) {
        notes.push(`marcador de desistência do waiter não gravado (${(e as Error).message})`);
      }
    }
    const state = viewPrState(rootDir, oldPrNumber, gh);
    if (state === "MERGED") {
      oldPrState = "merged";
    } else if (state === "CLOSED") {
      oldPrState = "already-closed";
    } else if (state === "OPEN") {
      try {
        gh(
          [
            "pr",
            "close",
            String(oldPrNumber),
            "--comment",
            `Substituído: a página desta edição foi republicada em /p/${newSlug} (título do D1 mudou) — #10194.`,
          ],
          rootDir,
        );
        oldPrState = "closed";
        // SEM `--delete-branch` no close (#8158, mesma razão do merge): a flag
        // também apaga a branch LOCAL no checkout compartilhado, e o supersede
        // roda fora do lock de publicação. Só a ref REMOTA sai, via API —
        // não toca o checkout. Falha aqui é cosmética (branch órfã no remoto).
        const oldBranch = sitePublishBranch(oldSlug);
        try {
          gh(["api", "-X", "DELETE", `repos/{owner}/{repo}/git/refs/heads/${oldBranch}`], rootDir);
          // #10266: ver dropStaleTrackingRef.
          const dropNote = dropStaleTrackingRef(git, rootDir, oldBranch);
          if (dropNote) notes.push(dropNote);
        } catch (e) {
          notes.push(`branch remota ${oldBranch} não apagada (${(e as Error).message}) — apagar à mão`);
        }
      } catch (e) {
        const after = viewPrState(rootDir, oldPrNumber, gh);
        if (after === "MERGED") oldPrState = "merged";
        else if (after === "CLOSED") oldPrState = "closed";
        else {
          oldPrState = "open";
          notes.push(`gh pr close #${oldPrNumber} falhou (${(e as Error).message}) — fechar à mão`);
        }
      }
    } else {
      oldPrState = "unknown";
      notes.push(`estado do PR #${oldPrNumber} não lido — conferir à mão se /p/${oldSlug} ficou no master`);
    }
  }

  let sitemapEntryRemoved = false;
  if (sitemapRelPath) {
    const sitemapAbs = resolve(writeRoot, sitemapRelPath);
    try {
      if (existsSync(sitemapAbs)) {
        const xml = readFileSync(sitemapAbs, "utf8");
        const next = removeSitemapEntry(xml, archiveUrlForSlug(oldSlug));
        if (next !== xml) {
          writeFileSync(sitemapAbs, next, "utf8");
          sitemapEntryRemoved = true;
        }
      }
    } catch (e) {
      notes.push(`entrada /p/${oldSlug} não removida do sitemap (${(e as Error).message})`);
    }
  }

  // #10233: o redirect `/p/{velho} /p/{novo} 301` NÃO é gravado aqui — só em
  // `commitAndPushSitePage` (parâmetro `redirect`), sobre a cópia do `gitCwd`.
  // Gravar também em `rootDir` sujava o checkout compartilhado no caminho do
  // worktree (o `_redirects` não está em `pathsToStage`) e, no caminho legado
  // (`gitCwd === rootDir`), fazia o commit achar a linha já presente
  // (`next === cur`) e deixar o `_redirects` FORA do commit — 404 nos posts
  // agendados com o slug velho.
  if (!sitemapRelPath) {
    notes.push(`sem --sitemap: redirect /p/${oldSlug} -> /p/${newSlug} não gravado — posts agendados com o slug velho darão 404 (#10206)`);
  }

  const relOldPageDir = ["workers", "site", "public", "p", oldSlug].join("/");
  try {
    rmSync(resolve(writeRoot, relOldPageDir), { recursive: true, force: true });
  } catch (e) {
    notes.push(`página local /p/${oldSlug} não apagada (${(e as Error).message})`);
  }
  const removedPaths = oldPrState === "merged" || oldPrState === "unknown" ? [relOldPageDir] : [];

  return { oldPrState, removedPaths, sitemapEntryRemoved, notes };
}

/**
 * #10160: slug da página derivado do título do D1 em `02-reviewed.md` —
 * `seoSlug(d1.title)`, o MESMO de `deriveEditionUrl` (`publish-newsletter-kit.ts`
 * grava `05-edition-url.txt` com ele) e do link de WhatsApp que o pré-render do
 * Stage 4 já crava no e-mail. Existe pra §5b-site rodar ANTES do dispatch da
 * newsletter, quando nenhum slug de post existe ainda. Lança
 * `EditionInputsInvalid` (→ `code: 4`) sem `02-reviewed.md` ou sem D1.
 */
export function deriveSlugFromD1(editionDirAbs: string): string {
  const reviewedPath = join(editionDirAbs, "02-reviewed.md");
  if (!existsSync(reviewedPath)) throw new EditionInputsInvalid(`${reviewedPath} ausente`);
  const destaques = parseDestaques(readFileSync(reviewedPath, "utf8"));
  const d1 = destaques.find((d) => d.n === 1);
  const slug = d1?.title ? seoSlug(d1.title) : "";
  if (!slug) throw new EditionInputsInvalid(`D1 sem título parseável em ${reviewedPath}`);
  return slug;
}

/**
 * #10190: impressão digital dos insumos que DETERMINAM o conteúdo da página
 * no caminho `--slug`/`--slug-from-d1` (o único que o Stage 5/6 usa):
 * `_internal/newsletter-final.html` + blocos TÍTULO/SUBTÍTULO do
 * `02-reviewed.md` (ver `readEditionInputs`). Gravada no state file quando a
 * página é publicada; a trava do Stage 6 (`check-site-page-pr-gate.ts`)
 * compara com a atual — divergência = a página no PR foi gerada antes de uma
 * correção do Stage 5 (loop do §5f, `kit-draft-fresh` #9428) e precisa ser
 * republicada. Só os insumos da página, nunca o arquivo inteiro: uma edição em
 * `02-reviewed.md` que não muda a página não pode disparar republicação vazia.
 * `undefined` sem `newsletter-final.html`.
 */
export function sitePageSourceDigest(editionDirAbs: string): string | undefined {
  const htmlPath = join(editionDirAbs, "_internal", "newsletter-final.html");
  if (!existsSync(htmlPath)) return undefined;
  const reviewedPath = join(editionDirAbs, "02-reviewed.md");
  const md = existsSync(reviewedPath) ? readFileSync(reviewedPath, "utf8") : "";
  return createHash("sha256")
    .update(readFileSync(htmlPath, "utf8"))
    .update("\u0000")
    .update(extractBloco(md, "TÍTULO") ?? "")
    .update("\u0000")
    .update(extractBloco(md, "SUBTÍTULO") ?? "")
    .digest("hex");
}

/**
 * #11954: digest do `02-reviewed.md` inteiro (CRLF normalizado), gravado no
 * state quando a página é publicada. O `sitePageSourceDigest` acima só vê o
 * HTML já renderizado + TÍTULO/SUBTÍTULO, e o HTML não é regerado quando o
 * editor mexe no corpo do `.md` depois do Stage 4 (o publisher do Kit lê o
 * `.md` direto). Com este digest a trava do Stage 6 acusa a página defasada
 * mesmo com o PR já mergeado. `undefined` sem `02-reviewed.md`.
 */
export function sitePageReviewedDigest(editionDirAbs: string): string | undefined {
  const reviewedPath = join(editionDirAbs, "02-reviewed.md");
  if (!existsSync(reviewedPath)) return undefined;
  return createHash("sha256").update(readFileSync(reviewedPath, "utf8").replace(/\r\n/g, "\n")).digest("hex");
}

/**
 * #10160: estado do PR da página em 1 palavra — `merged` (merge confirmado),
 * `open` (PR identificado, ainda não mergeado — esperando CI/waiter, ou
 * travado) ou `none` (nenhum PR identificado). Derivado, nunca fonte da
 * verdade: a trava do Stage 6 confirma `open` ao vivo por `gh pr view`.
 */
export type SitePagePrStatus = "merged" | "open" | "none";
export function sitePagePrStatus(state: { merged?: boolean; prUrl?: string }): SitePagePrStatus {
  if (state.merged === true) return "merged";
  return parsePrNumberFromUrl(state.prUrl) !== undefined ? "open" : "none";
}

export function sitePageMergeBlocker(state: {
  published?: boolean;
  merged?: boolean;
  mergeReason?: string;
  prUrl?: string;
  slug?: string;
}): string | null {
  if (state.published !== true || state.merged !== false) return null;
  const why = state.mergeReason ? ` (${state.mergeReason})` : "";
  const path = state.slug ? `/p/${state.slug}` : "a página da edição";
  const what = state.prUrl
    ? `PR da página do site ${state.prUrl} NÃO mergeado${why}`
    : `PR da página do site não identificado${why} — verificar branch site-publish/${state.slug ?? "{slug}"} ` +
      `(abrir/achar o PR e mergear)`;
  return (
    `BLOQUEIO: ${what}. Mergear ANTES do envio (06:00 BRT) — ` +
    `sem o merge, ${path} (link de WhatsApp do e-mail) dá 404 (#9278, #9326).`
  );
}

/**
 * #11987: sha256 do `02-reviewed.md` que gerou o `newsletter-final.html` em
 * disco, lido do carimbo do render (#10258). Gravado no state na publicação:
 * o `reviewedDigest` (#11954) é o `.md` do momento, e uma republicação sem
 * re-render o regrava com o `.md` editado sobre a página antiga. `undefined`
 * sem carimbo (render anterior ao #10258) — a checagem fica pulada.
 */
export function sitePageHtmlRenderedFrom(editionDirAbs: string): string | undefined {
  return readRenderSourceStamp(editionDirAbs)?.reviewed_sha256;
}

/**
 * #11987: sha256 dos bytes atuais do `02-reviewed.md` — o mesmo algoritmo do
 * carimbo do render (bytes crus, sem normalizar CRLF), pra comparar com
 * `htmlRenderedFromReviewedSha256`. `undefined` sem o arquivo.
 */
export function sitePageCurrentReviewedSha256(editionDirAbs: string): string | undefined {
  return sha256OfFileOrNull(join(editionDirAbs, REVIEWED_MD)) ?? undefined;
}

/**
 * #15972: `null` quando o `newsletter-final.html` veio do `02-reviewed.md`
 * atual (ou não dá para saber); senão a mensagem de recusa com o que rodar.
 */
export function checkHtmlRenderedFromCurrentReviewed(editionDirAbs: string): string | null {
  const rendered = sitePageHtmlRenderedFrom(editionDirAbs);
  const current = sitePageCurrentReviewedSha256(editionDirAbs);
  if (!rendered || !current || rendered === current) return null;
  return (
    `newsletter-final.html está defasado: foi renderizado de outra versão do 02-reviewed.md ` +
    `(carimbo ${rendered.slice(0, 8)} != atual ${current.slice(0, 8)}) (#15972). A página sairia com o texto velho. ` +
    `Re-renderize antes: npx tsx scripts/render-newsletter-html.ts e depois npx tsx scripts/substitute-image-urls.ts ` +
    `(passos 1.1-1.3 de context/publishers/newsletter-prerender.md) e rode este script de novo.`
  );
}

function safeReviewedDigest(editionDirAbs: string): string | undefined {
  try {
    return sitePageReviewedDigest(editionDirAbs);
  } catch (e) {
    process.stderr.write(`[site-page] aviso: reviewedDigest não calculado (${(e as Error).message})\n`);
    return undefined;
  }
}

function safeVideoUrl(editionDirAbs: string): string | undefined {
  try {
    return readEditionVideoMeta(editionDirAbs)?.videoUrl;
  } catch (e) {
    process.stderr.write(`[site-page] aviso: URL do vídeo não lida (${(e as Error).message})\n`);
    return undefined;
  }
}

function safeSourceDigest(editionDirAbs: string): string | undefined {
  try {
    return sitePageSourceDigest(editionDirAbs);
  } catch (e) {
    // Sem digest a trava só não confere o conteúdo (o slug segue conferido).
    process.stderr.write(`[site-page] aviso: sourceDigest não calculado (${(e as Error).message})\n`);
    return undefined;
  }
}

/**
 * Grava o resultado desta chamada em `_internal/site-page-published.json`
 * (#7283) — estado determinístico, escrito pelo PRÓPRIO script, sem depender
 * de o orchestrator lembrar de chamar `log-event.ts` com o nível certo
 * (prosa, não reforçado por código — mesma classe de falha do #4574: sem
 * isto, nada em CÓDIGO verifica que o passo rodou nem qual foi o resultado,
 * só a prosa de `orchestrator-stage-6.md` §6b-site instrui um agente LLM a
 * logar; se ele pular/errar isso, a falha vira silêncio absoluto — foi
 * exatamente o que aconteceu nas 4 edições do #7283/#7266). O invariant
 * `site-page-published` (`scripts/lib/invariant-checks/stage-6.ts`) lê este
 * arquivo pra acusar em `check-invariants.ts --stage 6` (severity: warning —
 * nunca bloqueia, o fail-soft do #6202 continua intocado) quando a página do
 * acervo não foi de fato publicada.
 *
 * Sempre sobrescreve (1 arquivo por edição, reflete a ÚLTIMA tentativa) —
 * mesma convenção de `05-published.json`/`brevo-diaria-published.json`.
 * Fail-soft: uma falha ao ESCREVER este arquivo de estado nunca pode mascarar
 * o `result` real já computado — loga em stderr e segue, nunca lança.
 */
/**
 * #14739: a medição do guard de código defasado vira registro no state da
 * página — o invariant `sync-code-ran` do Stage 6 lê para não bloquear o
 * sentinel quando os commits pendentes não tocam o gerador (#9828).
 */
export function codeFreshnessRecord(f: CodeFreshness, checkedAt: string = new Date().toISOString()): SitePageCodeFreshnessRecord {
  return {
    checked_at: checkedAt,
    stale: f.stale,
    behind_by: f.behindBy,
    ...(f.generatorFilesChanged ? { generator_files_changed: f.generatorFilesChanged } : {}),
  };
}

export function writeSitePageState(
  editionDirAbs: string,
  result: PublishPageResult,
  opts: { codeFreshness?: SitePageCodeFreshnessRecord } = {},
): void {
  const path = join(editionDirAbs, "_internal", "site-page-published.json");
  // #10198: o último par confirmado sobrevive a tentativas falhas — ver
  // `SITE_PAGE_LAST_PUBLISHED_FIELD`. Publicação confirmada AGORA vira o novo
  // par; senão herda o do state anterior em disco.
  let lastPublished: PreviousSitePage | null = null;
  let prevState: Record<string, unknown> | null = null;
  if (existsSync(path)) {
    try {
      prevState = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch (e) {
      process.stderr.write(
        `[site-page] aviso: state anterior ilegível (${(e as Error).message}) — último slug publicado não preservado (#10198)\n`,
      );
    }
  }
  if ("published" in result && result.published === true) {
    const prNumber = parsePrNumberFromUrl(result.prUrl);
    lastPublished = { slug: result.slug, ...(prNumber !== undefined ? { prNumber } : {}) };
  } else {
    lastPublished = lastConfirmedSitePage(prevState);
  }
  // #10265: histórico cumulativo dos slugs publicados — sobrevive a tentativas
  // falhas pela mesma herança do `last_published`.
  const publishedSlugs = publishedSlugHistory(prevState);
  if ("published" in result && result.published === true && !publishedSlugs.includes(result.slug)) {
    publishedSlugs.push(result.slug);
  }
  const state = {
    code: result.code,
    slug: "slug" in result ? result.slug : undefined,
    published: "published" in result ? result.published : false,
    reason: "reason" in result ? result.reason : undefined,
    prUrl: "prUrl" in result ? result.prUrl : undefined,
    // #10160: número + estado do PR explícitos — o Stage 5 abre o PR e segue
    // (`--no-wait-merge`); a trava do Stage 6 lê isto pra saber o que checar.
    prNumber: parsePrNumberFromUrl("prUrl" in result ? result.prUrl : undefined),
    status: sitePagePrStatus({
      merged: "merged" in result ? result.merged : undefined,
      prUrl: "prUrl" in result ? result.prUrl : undefined,
    }),
    // #8158 (revoga #6598): `undefined` (sem PR nenhum, ou publicação nem
    // chegou nesse ponto) é distinto de `false` (PR aberto mas NÃO
    // mergeado — CI vermelho/timeout) — o invariant do #7283 pode usar essa
    // distinção pra só alarmar no 2º caso.
    merged: "merged" in result ? result.merged : undefined,
    mergeReason: "mergeReason" in result ? result.mergeReason : undefined,
    // #8689: worktree nasceu de um origin/master possivelmente desatualizado.
    fetchStale: "fetchStale" in result ? result.fetchStale : undefined,
    // #15992: o gate do Stage 6 aceita `merged: true` sem `prUrl` só com isto.
    noChanges: "noChanges" in result && result.noChanges === true ? true : undefined,
    // #9278: PR aberto e NÃO mergeado = /p/{slug} (link de WhatsApp do
    // e-mail) dá 404 no envio. Texto pronto pro gate 6 exibir como bloqueio.
    mergeBlocker: sitePageMergeBlocker({
      published: "published" in result ? result.published : false,
      merged: "merged" in result ? result.merged : undefined,
      mergeReason: "mergeReason" in result ? result.mergeReason : undefined,
      prUrl: "prUrl" in result ? result.prUrl : undefined,
      slug: "slug" in result ? result.slug : undefined,
    }) ?? undefined,
    // #10190: insumos da página publicada — a trava do Stage 6 republica se mudarem.
    sourceDigest: "published" in result && result.published === true ? safeSourceDigest(editionDirAbs) : undefined,
    // #11954: `02-reviewed.md` da publicação — edição posterior no corpo (box,
    // destaque) não muda `newsletter-final.html` sem re-render.
    [SITE_PAGE_REVIEWED_DIGEST_FIELD]:
      "published" in result && result.published === true ? safeReviewedDigest(editionDirAbs) : undefined,
    // #11987: o `.md` que GEROU o HTML publicado (carimbo do render) — o
    // `reviewedDigest` acima não distingue republicação sem re-render.
    [SITE_PAGE_HTML_RENDERED_FROM_FIELD]:
      "published" in result && result.published === true ? sitePageHtmlRenderedFrom(editionDirAbs) : undefined,
    // #12080: vídeo do D1 que a página publicada embutiu (URL lida do disco).
    // `video-d1-link-watch.ts` republica a página quando o vídeo chega depois.
    [SITE_PAGE_VIDEO_URL_FIELD]:
      "published" in result && result.published === true ? safeVideoUrl(editionDirAbs) ?? null : undefined,
    // #16616: contador de tentativas da task, herdado até a publicação confirmar.
    [SITE_PAGE_VIDEO_REPUBLISH_FIELD]:
      "published" in result && result.published === true ? undefined : prevState?.[SITE_PAGE_VIDEO_REPUBLISH_FIELD],
    [SITE_PAGE_LAST_PUBLISHED_FIELD]: lastPublished ?? undefined,
    [SITE_PAGE_PUBLISHED_SLUGS_FIELD]: publishedSlugs.length > 0 ? publishedSlugs : undefined,
    // #14739: medição do #9828 DESTA chamada (ausente com --skip-publish/--allow-stale-code).
    [SITE_PAGE_CODE_FRESHNESS_FIELD]: opts.codeFreshness,
    checked_at: new Date().toISOString(),
  };
  try {
    mkdirSync(join(editionDirAbs, "_internal"), { recursive: true });
    writeFileAtomic(path, JSON.stringify(state, null, 2)); // #9760: tmp + rename
  } catch (e) {
    process.stderr.write(
      `[site-page] aviso: falha ao gravar _internal/site-page-published.json (${(e as Error).message}) — ` +
        "o invariant do #7283 pode não detectar este resultado.\n",
    );
  }
}

/**
 * #9821: guard de código defasado do `main`. Só vale quando a página vai ser
 * PUBLICADA (`--skip-publish` só escreve local, nada sai do disco) e pode ser
 * desligado conscientemente com `--allow-stale-code`. Retorna o resultado
 * `code: 3` a gravar/imprimir, ou `null` pra seguir.
 */
export function codeFreshnessPreflight(
  argv: string[],
  rootDir: string,
  git: GitRunner = defaultGitRunner,
  generatorPaths?: readonly string[],
  onChecked?: (freshness: CodeFreshness) => void,
): { code: 3; reason: string } | null {
  if (hasFlag(argv, "skip-publish")) return null;
  if (hasFlag(argv, "allow-stale-code")) {
    process.stderr.write("[site-page] aviso: --allow-stale-code — guard de código defasado (#9821) desligado.\n");
    return null;
  }
  const freshness = checkCodeFreshness(rootDir, git, generatorPaths);
  onChecked?.(freshness);
  if (!freshness.stale && freshness.behindBy > 0) {
    // #9828: atrás, mas nada do gerador mudou — segue, com rastro no stderr.
    process.stderr.write(
      `[site-page] checkout ${freshness.behindBy} commit(s) atrás de origin/master, ` +
        "nenhum tocando o gerador da página — segue (#9828).\n",
    );
  }
  const reason = staleCodeRefusalReason(freshness);
  return reason ? { code: 3, reason } : null;
}

export async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const editionDir = getArg(argv, "edition-dir");
  // #9593: modo waiter (disparado por `defaultMergeWaiterSpawner`, não pelo
  // Stage 6 diretamente) — só espera o CI do PR e mergeia; não escreve página.
  const mergePrRaw = getArg(argv, "merge-pr");
  if (mergePrRaw) {
    const prNumber = Number(mergePrRaw);
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      console.error(`--merge-pr precisa de um número de PR positivo (recebido: ${mergePrRaw})`);
      process.exitCode = 1;
      return;
    }
    const result = await runMergeWaiter(
      ROOT,
      prNumber,
      editionDir ? resolve(ROOT, editionDir) : undefined,
      defaultGhRunner,
      defaultSleep,
      SITE_PAGE_CI_BACKGROUND_WAIT_MS,
      SITE_PAGE_CI_BACKGROUND_POLL_MS,
      makeDefaultMergeWaiterAlerter(ROOT),
      makeSessionRegistryMergeLock(ROOT, prNumber),
    );
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.merged ? 0 : 1;
    return;
  }
  if (!editionDir) {
    console.error(
      "uso: npx tsx scripts/publish-edition-site-page.ts --edition-dir <dir> [--slug <slug>] [--skip-publish] [--sitemap <path>] [--worktree-dir <path>] [--allow-stale-code] [--no-fresh-code-fallback] [--no-wait-merge] [--no-merge-waiter] [--slug-from-d1]\n" +
        "     npx tsx scripts/publish-edition-site-page.ts --merge-pr <N> [--edition-dir <dir>]   (waiter do #9593)",
    );
    process.exitCode = 1;
    return;
  }
  // #6202 review, problema P2-E: `getArg` colapsa "--slug ausente" e "--slug
  // presente mas vazio/sem valor" no mesmo `""` — um `--slug ""` acidental
  // virava silenciosamente "nenhum slug passado", com o diagnóstico
  // resultante apontando pro lugar errado. `getStringArg` distingue os dois
  // (lança em `--slug` sem valor, `--slug=`, ou valor vazio/whitespace após
  // `.trim()`) e devolve `undefined` só quando a flag está genuinamente
  // ausente.
  let slug: string | undefined;
  try {
    slug = getStringArg(argv, "slug", { example: "titulo-da-edicao" });
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
    return;
  }
  const editionDirAbs = resolve(ROOT, editionDir);
  // #10160: no início da Etapa 5 o slug real do post ainda não existe — usa o
  // slug que o bloco WhatsApp do e-mail já crava (`seoSlug` do título do D1).
  if (!slug && hasFlag(argv, "slug-from-d1")) {
    try {
      slug = deriveSlugFromD1(editionDirAbs);
    } catch (e) {
      const invalid = { code: 4 as const, reason: `--slug-from-d1: ${(e as Error).message}` };
      writeSitePageState(editionDirAbs, invalid);
      console.log(JSON.stringify(invalid, null, 2));
      process.exitCode = invalid.code;
      return;
    }
  }
  // #9821: recusa ANTES de gerar qualquer coisa quando o código em disco está
  // defasado — o worktree do #8636 não protege os geradores (ver CodeFreshness).
  let codeFreshness: SitePageCodeFreshnessRecord | undefined;
  const staleRefusal = codeFreshnessPreflight(argv, ROOT, undefined, undefined, (f) => {
    codeFreshness = codeFreshnessRecord(f);
  });
  if (staleRefusal && !hasFlag(argv, NO_FRESH_CODE_FALLBACK_FLAG)) {
    // #9963: em vez de devolver code 3 e deixar a página sem publicar, re-roda
    // a partir de um worktree limpo em origin/master. O filho grava o state e
    // imprime o JSON; aqui só repassa o exit.
    const fb = runWithFreshCodeWorktree(ROOT, argv, editionDirAbs, defaultFreshCodeFallbackDeps());
    if (fb.ran) {
      process.exitCode = fb.exitCode;
      return;
    }
    staleRefusal.reason += ` Fallback automático em worktree limpo de origin/master (#9963) não rodou: ${fb.reason}.`;
  }
  if (staleRefusal) {
    writeSitePageState(editionDirAbs, staleRefusal, { codeFreshness });
    console.log(JSON.stringify(staleRefusal, null, 2));
    process.exitCode = staleRefusal.code;
    return;
  }
  // #8636: worktree temporário. Cria ANTES de chamar publishEditionSitePage
  // (que chama productionDeps → commitAndPushSitePage) e passa o path em
  // `worktreeDir`. `--skip-publish` não precisa de worktree (não roda git,
  // a página fica só em `rootDir`); nem `--worktree-dir` explícito (testes
  // injetam um path já existente). Fallback de limpeza: se o worktree não
  // for removido pelo `finally` de `commitAndPushSitePage` (ex: crash antes
  // do finally), `main` own cleanup cobre — `rmSync` + `git worktree prune`.
  const explicitWorktreeDir = getStringArg(argv, "worktree-dir");
  let worktreeDir: string | undefined;
  if (!hasFlag(argv, "skip-publish") && !explicitWorktreeDir) {
    worktreeDir = mkdtempSync(join(tmpdir(), "diaria-site-page-wt-"));
  }
  let result: PublishPageResult;
  try {
    result = publishEditionSitePage(
      editionDirAbs,
      productionDeps(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        // #11673: com `--skip-publish` a página fica em `rootDir` — sem worktree,
        // mesmo com `--worktree-dir` explícito (as escritas iriam pra ele).
        hasFlag(argv, "skip-publish") ? undefined : (worktreeDir ?? explicitWorktreeDir),
        // #12284: `--no-merge-waiter` = o chamador espera o merge (`--merge-pr`).
        hasFlag(argv, NO_MERGE_WAITER_FLAG) ? deferredMergeWaiterSpawner : undefined,
        // #10160: Stage 5 abre o PR e segue — nada espera o merge aqui.
        hasFlag(argv, "no-wait-merge") ? 0 : SITE_PAGE_CI_SYNC_WAIT_MS,
      ),
      {
        skipPublish: hasFlag(argv, "skip-publish"),
        slug,
        sitemap: getArg(argv, "sitemap"),
        // #10194: a publicação anterior desta edição (slug + PR), pra
        // republicação com slug novo desfazer a velha.
        previous: readPreviousSitePage(editionDirAbs),
        // #10265: todos os slugs já publicados, pra reaplicar redirect/remoção.
        priorSlugs: readSitePageSlugHistory(editionDirAbs),
      },
    );
  } catch (e) {
    result = { code: 3, reason: `erro inesperado: ${(e as Error).message}` };
  } finally {
    // #8636: cleanup own. `commitAndPushSitePage` já remove o worktree no
    // `finally` dele (fail-soft) — este trecho cobre o diretório que nunca
    // virou worktree (ex: `publishEditionSitePage` retornou code 2/4/5 antes
    // da 1ª escrita), o worktree criado na escrita (#11673) quando
    // `deps.publish` lançou antes do `try` de `commitAndPushSitePage` (lock),
    // e a remoção que falhou. `force: true` cobre
    // worktree já removido; o `git worktree prune` é o fallback de registry
    // (entries órfãos de worktrees que sumiram sem `git worktree remove`).
    if (worktreeDir) {
      try {
        rmSync(worktreeDir, { recursive: true, force: true });
      } catch {
        // fail-soft — ver docstring do `finally` de `commitAndPushSitePage`.
      }
      try {
        // `shell: true` porque `execSync` não aceita array de args (a
        // assinatura é `(command: string, options?)`); o mesmo `git worktree
        // prune` que o `git` injetado em `commitAndPushSitePage` rodaria se o
        // `finally` dele não tiver limpado o worktree.
        execSync("git worktree prune", { cwd: ROOT, shell: "bash", stdio: "ignore", windowsHide: true });
      } catch {
        // fail-soft: `git worktree prune` é higiene, nunca bloqueio.
      }
    }
  }
  // #7283: grava sempre que chegou até aqui com um `editionDirAbs` resolvido
  // (ou seja, depois dos 2 early-return de erro de USO acima — `--edition-dir`
  // ausente não tem onde escrever, `--slug` malformado é erro de invocação,
  // não resultado de publish desta edição) — nunca depende de o orchestrator
  // lembrar de logar certo. Ver docblock de writeSitePageState.
  writeSitePageState(editionDirAbs, result, { codeFreshness });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.code;
}

if (isMainModule(import.meta.url)) {
  if (refuseDryRun(process.argv.slice(2), "publish-edition-site-page.ts")) process.exit(1); // #17292
  await main();
}

export { SITE_PAGES_DIR };
