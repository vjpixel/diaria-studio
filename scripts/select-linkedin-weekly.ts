#!/usr/bin/env tsx
/**
 * select-linkedin-weekly.ts (#4456)
 *
 * Orquestra a seleção por clique da newsletter semanal do LinkedIn:
 *   1. Resolve ciclo + janela de conteúdo (segunda a sexta) a partir do
 *      AAMMDD da segunda de PUBLICAÇÃO.
 *   2. Lê `02-reviewed.md` de cada edição da janela, extrai candidatos
 *      (destaques + itens de seção).
 *   3. Cruza com o cache local de cliques (#6185: Beehiiv `data/beehiiv-cache/posts/*.json`
 *      E Kit `data/kit-cache/broadcasts/*.json`, via `loadUnifiedPostsForRanking`
 *      — mesma partição por origem que o #6048 aplicou à verificação de
 *      assinante; o manifest de enriquecimento via MCP continua Beehiiv-only,
 *      ver `loadBeehiivCache`/`identifyWeeklyPostsNeedingClicks` abaixo).
 *   4. Ranqueia por taxa (cliques verificados ÷ aberturas), filtra links
 *      comerciais/próprios, seleciona manchetes + Use Melhor + Edições da
 *      semana (link + destaques de cada edição, até 5).
 *   5. Escreve `data/weekly/{cycle}/_internal/ln-selection.json`.
 *
 * **`--manifest-only`**: só resolve a janela + cruza com o cache pra emitir
 * o manifest de posts que precisam de enriquecimento de clicks via MCP
 * (mesmo shape de `posts_needing_clicks` do `beehiiv-sync.ts`) — NÃO calcula
 * seleção. Desde o #11225 é só diagnóstico: o agent `beehiiv-clicks-enricher`
 * que consumia o manifest foi aposentado (a semana sai pelo Kit, cujos
 * clicks vêm de `kit-sync.ts`).
 *
 * **`--picks url1,url2,...`** (#5109): resolve o `pendingGroup` de uma
 * invocação anterior — quando `selectHeadlines` (`weekly-linkedin-select.ts`)
 * defere um empate dentro do ruído de 1 clique maior que as vagas restantes
 * pro editor decidir (ver docstring de `selectHeadlines`), a 1ª invocação
 * (sem `--picks`) grava `pendingGroup` no output e o `headlines` sai mais
 * curto que o cap. A skill apresenta o grupo ao editor no gate (Passo 3) e
 * re-invoca este script com `--picks` (URLs na ordem escolhida) pra
 * finalizar a seleção. Erro explícito (exit 2) se `--picks` não bater
 * EXATAMENTE com o `pendingGroup` da rodada mais recente (contagem errada,
 * URL fora do grupo, repetida) — nunca completa/trunca em silêncio. Passar
 * `--picks` quando não há `pendingGroup` pendente também é erro.
 *
 * **`--use-melhor-url <url>`** (#11777): troca manual do Use Melhor (o
 * automático é o de maior taxa, `selectUseMelhor`). A URL precisa ser
 * candidata `use_melhor` elegível da janela — senão erro explícito (exit 2),
 * igual ao `--picks`. A escolha fica gravada em `useMelhorOverride` no
 * `ln-selection.json` e é REAPLICADA nas re-rodadas seguintes sem a flag
 * (inclusive a do `--picks`): re-rodar a seleção não desfaz mais a troca em
 * silêncio. Se a URL gravada deixar de ser candidata, a re-rodada falha
 * (exit 2) em vez de voltar ao automático. **`--use-melhor-auto`** apaga a
 * escolha gravada e volta ao de maior taxa.
 *
 * Uso:
 *   npx tsx scripts/select-linkedin-weekly.ts --publish-monday AAMMDD [--manifest-only]
 *   npx tsx scripts/select-linkedin-weekly.ts --publish-monday AAMMDD --picks url1,url2
 *   npx tsx scripts/select-linkedin-weekly.ts --publish-monday AAMMDD --use-melhor-url URL
 *   npx tsx scripts/select-linkedin-weekly.ts --publish-monday AAMMDD --use-melhor-auto
 *   npx tsx scripts/select-linkedin-weekly.ts --publish-monday AAMMDD --shared-selection PATH [--require-approved]
 *
 * **`--shared-selection PATH`** (#13022): manchetes do ranking compartilhado
 * do `/diaria-pacote-semanal` (`weekly-shared-selection.ts`) no lugar da
 * seleção própria — ver `applySharedLinkedinSelection`. Sem a flag, nada
 * muda (a skill isolada segue com `selectHeadlines`). Com
 * `--require-approved` (#13035, re-rodada pós-gate), arquivo sem aprovação
 * do gate sai com exit 2; sem ela, só avisa (a prévia pré-gate é legítima).
 */

import { caminhoDoDesconto, carregarDesconto, descontarJanela } from "./lib/desconto-cliques-automaticos.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expandFileArgs, getArg, hasFlag, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { applyVideoOverride, readVideoOverrideMarker, resolveVideoOverride } from "./lib/weekly-video-override.ts"; // #13820
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import { readReviewedMdScrubbed } from "./lib/intentional-error-scrub.ts";
import { resolveWeeklyLinkedinCycle, weeklyLinkedinRelDir, parseAAMMDD } from "./lib/weekly-linkedin-cycle.ts";
import { extractWeeklyCandidates, detectDeadSectionHeaders, type WeeklyRawCandidate } from "./lib/weekly-linkedin-parse.ts";
import { deriveEditionUrl } from "./lib/edition-url.ts";
import {
  matchPostsToWindow,
  identifyWeeklyPostsNeedingClicks,
  clickCountsForUrl,
  uniqueOpensOf,
  detectPostCutoverBeehiivDates,
  detectDualOriginDates,
  KIT_SEND_CUTOVER_AAMMDD,
  type BeehiivCachePost,
} from "./lib/weekly-linkedin-clicks.ts";
import {
  filterPublicEditionsWithWarning,
  loadBeehiivCache as loadUnifiedBeehiivCache,
  loadKitCache,
  mergeEditionsByDate,
} from "./lib/shared/edition-cache-reader.ts";
import {
  toRankedCandidate,
  computeHeadlineCap,
  selectHeadlines,
  selectUseMelhor,
  resolveUseMelhorOverride,
  applyPendingPicks,
  editorialTiebreakScore,
  type WeeklyRankedCandidate,
} from "./lib/weekly-linkedin-select.ts";
import { normalizeUrl } from "./lib/weekly-linkedin-clicks.ts";
import { hasSuspiciousCommercialLanguage } from "./lib/weekly-linkedin-filter.ts";
import { parseDestaques } from "./extract-destaques.ts";
import { checkSharedFileForProduct, validateOverrides } from "./lib/weekly-shared-ranking.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "select-linkedin-weekly.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface EditionRead {
  date: string;
  found: boolean;
  d1Title?: string;
  /** Títulos dos destaques (1-3, na ordem) — usado pra montar "Edições da semana" (#4456). */
  destaqueTitles: string[];
  candidates: WeeklyRawCandidate[];
  /** #4491: labels de seção (RADAR/LANÇAMENTOS/USE MELHOR/VÍDEOS) com header
   * reconhecível no markdown bruto mas ZERO candidatos extraídos — falha
   * PARCIAL de parse, distinta de `candidates.length === 0` (falha total). */
  deadSections: string[];
}

function readEdition(date: string, editionsRootDir: string): EditionRead {
  const dir = resolveEditionDir(editionsRootDir, date);
  const mdPath = join(dir, "02-reviewed.md");
  if (!existsSync(mdPath)) return { date, found: false, destaqueTitles: [], candidates: [], deadSections: [] };
  // #13051: o erro intencional da edição nunca sai dela.
  const raw = readReviewedMdScrubbed(dir, date);
  const destaques = parseDestaques(raw)
    .filter((d) => d.n >= 1 && d.n <= 3)
    .sort((a, b) => a.n - b.n);
  const d1 = destaques.find((d) => d.n === 1);
  const candidates = extractWeeklyCandidates(raw, date);
  return {
    date,
    found: true,
    d1Title: d1?.title,
    destaqueTitles: destaques.map((d) => d.title),
    candidates,
    deadSections: detectDeadSectionHeaders(raw, candidates),
  };
}

/**
 * Wrapper fail-soft de leitura unificada Beehiiv+Kit (#6185, mesmas peças de
 * `edition-cache-reader.ts` que `loadUnifiedEditionCache` combina) —
 * diretório Beehiiv ausente vira `[]` em vez de lançar.
 * `loadUnifiedEditionCache` cru lança nesse caso porque trata Beehiiv como
 * fonte PRIMÁRIA obrigatória; este script não pode ter essa exigência
 * porque `--publish-monday` roda em qualquer edição, inclusive em tmpdir de
 * teste sem `data/beehiiv-cache/` (mesmo raciocínio de
 * `loadUnifiedPostsCache`, `box-click-report.ts`). `loadKitCache` já é
 * fail-soft (diretório ausente → `[]`) — sem mudança necessária desse lado.
 * Usada só pra SELEÇÃO por clique (ranking) — o manifest de enriquecimento
 * via MCP (`identifyWeeklyPostsNeedingClicks`) continua Beehiiv-only de
 * propósito e usa `loadBeehiivCache` (RAW, abaixo) em vez desta função.
 *
 * **Superfície PÚBLICA (#8233): filtra por `isPublicEdition`.** O resultado
 * ranqueia candidatos a POST PÚBLICO de LinkedIn — igual a
 * `generate-hub-sources.ts`, nunca pode ranquear/publicar conteúdo de um
 * envio de teste do Stage 5 (`teste-*`) ou da variante Patronos
 * (`*-patronos`, duplicata da mesma matéria já presente sob o slug
 * canônico — incluí-la inflaria artificialmente os cliques do candidato ou
 * competiria como um 2º candidato pra história que já está representada).
 */
export function loadUnifiedPostsForRanking(beehiivPostsDir: string, kitBroadcastsDir: string) {
  const beehiiv = existsSync(beehiivPostsDir) ? loadUnifiedBeehiivCache(beehiivPostsDir) : [];
  const kit = loadKitCache(kitBroadcastsDir);
  return filterPublicEditionsWithWarning(mergeEditionsByDate(beehiiv, kit), "select-linkedin-weekly");
}

/**
 * Lê o cache RAW do Beehiiv (shape `BeehiivCachePost`, com `id` — usado só
 * pelo manifest de enriquecimento via MCP, `identifyWeeklyPostsNeedingClicks`,
 * que é Beehiiv-only de propósito — ver docstring de `weekly-linkedin-clicks.ts`).
 * A SELEÇÃO por clique (ranking) usa `loadUnifiedPostsForRanking` (#6185,
 * cache Beehiiv+Kit) em vez desta função — ver `main()`.
 */
function loadBeehiivCache(beehiivPostsDir: string): BeehiivCachePost[] {
  if (!existsSync(beehiivPostsDir)) return [];
  const out: BeehiivCachePost[] = [];
  for (const f of readdirSync(beehiivPostsDir)) {
    if (f === "index.json" || !f.endsWith(".json")) continue;
    try {
      out.push(JSON.parse(readFileSync(join(beehiivPostsDir, f), "utf8")));
    } catch {
      // cache corrompido — ignora (mesmo comportamento de monthly-click-sections.ts)
    }
  }
  return out;
}

/**
 * @param rootDirOverride Opcional. Default = raiz do repo. Em testes, passar
 *   tempdir com fixture controlado (`data/editions/`, `data/beehiiv-cache/posts/`)
 *   pra evitar tocar `data/` real (#4489 finding 4, mesmo padrão de
 *   `publish-monthly.ts main(monthlyDirOverride)`).
 */
export function main(rootDirOverride?: string) {
  const rootDir = rootDirOverride ?? ROOT;
  const editionsRootDir = join(rootDir, "data/editions");
  const beehiivPostsDir = join(rootDir, "data/beehiiv-cache/posts");
  // #6185: dir Kit relativo ao MESMO rootDir de teste (nunca o repo real) —
  // mesmo padrão de `beehiivPostsDir` acima (#4489 finding 4). Equivale a
  // `DEFAULT_KIT_BROADCASTS_DIR` quando `rootDirOverride` está ausente (os
  // dois resolvem pro mesmo `ROOT` do repo) — join explícito em vez do
  // default importado pra manter os dois dirs consistentes sob o MESMO
  // rootDir de teste. Sem escritor ainda (`kit-sync.ts`), então na prática
  // hoje é sempre "diretório ausente" → `[]` (ver `loadKitCache`,
  // `edition-cache-reader.ts`).
  const kitBroadcastsDir = join(rootDir, "data/kit-cache/broadcasts");

  const argv = expandFileArgs(process.argv.slice(2), ["picks", "use-melhor-url"]);
  const publishMonday = getArg(argv, "publish-monday");
  const manifestOnly = hasFlag(argv, "manifest-only");
  const picksArg = getArg(argv, "picks");
  const picks = picksArg
    ? picksArg.split(",").map((s) => s.trim()).filter(Boolean)
    : null;

  const useMelhorUrlArg = getArg(argv, "use-melhor-url").trim();
  const useMelhorAuto = hasFlag(argv, "use-melhor-auto");
  const sharedSelectionArg = getArg(argv, "shared-selection").trim();
  if (hasFlag(argv, "shared-selection")) {
    console.error("--shared-selection precisa do caminho do shared-selection.json (weekly-shared-selection.ts, #13022).");
    process.exit(2);
  }
  // #13035: re-rodada pós-gate do pacote semanal — recusa arquivo sem aprovação.
  const requireApproved = hasFlag(argv, "require-approved");
  if (requireApproved && !sharedSelectionArg) {
    console.error("--require-approved só vale com --shared-selection PATH.");
    process.exit(2);
  }

  if (!publishMonday) {
    console.error(
      "Uso: select-linkedin-weekly.ts --publish-monday AAMMDD [--manifest-only] [--picks url1,url2 | --shared-selection PATH] [--use-melhor-url URL | --use-melhor-auto]",
    );
    process.exit(2);
  }
  if (hasFlag(argv, "use-melhor-url") && !useMelhorUrlArg) {
    console.error("--use-melhor-url precisa de uma URL (candidato use_melhor da janela).");
    process.exit(2);
  }
  if (useMelhorUrlArg && useMelhorAuto) {
    console.error("--use-melhor-url e --use-melhor-auto são excludentes — escolha um.");
    process.exit(2);
  }

  const resolution = resolveWeeklyLinkedinCycle(publishMonday);
  if (!resolution) {
    console.error(`--publish-monday inválido: "${publishMonday}" (esperado AAMMDD)`);
    process.exit(2);
  }

  // #4489 finding 7: guard explícito — `resolveWeeklyLinkedinCycle` só valida
  // FORMATO (AAMMDD), não que a data seja de fato uma segunda-feira. Sem
  // isso, um AAMMDD de outro dia da semana desliza a janela de conteúdo
  // silenciosamente (contentWindowFromPublishMonday assume segunda sem checar).
  const publishMondayDate = parseAAMMDD(publishMonday)!; // não-null: resolution já validou o formato acima
  if (publishMondayDate.getDay() !== 1) {
    const DAY_NAMES = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
    console.error(
      `--publish-monday ${publishMonday} não é uma segunda-feira (é ${DAY_NAMES[publishMondayDate.getDay()]}) — ` +
        `a janela de conteúdo desliza incorretamente se a data não for uma segunda.`,
    );
    process.exit(2);
  }

  const { cycle, contentWindow } = resolution;

  const editions = contentWindow.map((d) => readEdition(d, editionsRootDir));
  const editionsFound = editions.filter((e) => e.found);

  // Manifest de enriquecimento via MCP — Beehiiv-only de propósito (ver
  // docstring de `loadBeehiivCache` acima e de `weekly-linkedin-clicks.ts`).
  const cachePosts = loadBeehiivCache(beehiivPostsDir);
  const windowPosts = matchPostsToWindow(cachePosts, contentWindow);

  if (manifestOnly) {
    const manifest = identifyWeeklyPostsNeedingClicks(windowPosts);
    console.log(JSON.stringify({ cycle, contentWindow, editionsFound: editionsFound.length, posts_needing_clicks: manifest }, null, 2));
    return;
  }

  // #6185: seleção por clique lê Beehiiv+Kit unificado — mesma partição por
  // origem que o #6048 aplicou à verificação de assinante. **O cache Kit é
  // real desde o #7570** (`kit-sync.ts` roda no Stage 0 diário) — a ressalva
  // original ("`loadKitCache` devolve `[]`, comportamento não muda") caducou,
  // e foi o que mascarou o defeito de fusão corrigido no #7637: com as duas
  // origens populadas, quem vence a vaga da data passou a importar.
  const unifiedPosts = loadUnifiedPostsForRanking(beehiivPostsDir, kitBroadcastsDir);
  const windowPostsUnified = descontarJanela(matchPostsToWindow(unifiedPosts, contentWindow), carregarDesconto(caminhoDoDesconto(join(rootDir, "data"))));

  if (editionsFound.length === 0) {
    console.error(`Nenhuma edição encontrada na janela ${contentWindow.join(", ")} — nada pra selecionar.`);
    process.exit(1);
  }

  const allCandidates: WeeklyRawCandidate[] = editionsFound.flatMap((e) => e.candidates);

  const ranked: WeeklyRankedCandidate[] = allCandidates.map((c) => {
    const post = windowPostsUnified.get(c.editionDate);
    const clicks = clickCountsForUrl(c.url, post?.stats?.clicks);
    const opens = uniqueOpensOf(post);
    return toRankedCandidate(c, clicks, opens, windowPostsUnified.has(c.editionDate));
  });

  const headlineCap = computeHeadlineCap(editionsFound.length);
  const headlineResult = selectHeadlines(ranked, headlineCap);

  // #5109: `--picks` resolve o pendingGroup de uma invocação anterior.
  // Exatidão obrigatória — nunca completa/trunca em silêncio (ver
  // docstring de `applyPendingPicks`).
  let finalHeadlines: WeeklyRankedCandidate[] = headlineResult.selected;
  let pendingGroupForOutput = headlineResult.pendingGroup;
  let pendingSlotsForOutput = headlineResult.pendingSlots;
  let selectionWarnings = headlineResult.warnings;
  // #13022: `--shared-selection` troca a seleção própria pelas manchetes do
  // ranking compartilhado do `/diaria-pacote-semanal`.
  if (sharedSelectionArg) {
    if (picks !== null) {
      console.error("--shared-selection e --picks são excludentes: o empate do pacote se resolve em weekly-shared-selection.ts --pick linkedin.");
      process.exit(2);
    }
    const shared = applySharedLinkedinSelection(
      sharedSelectionArg,
      resolution.publishMonday,
      headlineResult.headlineEligible,
      { editionsFound: editionsFound.map((e) => e.date), candidates: ranked },
      { requireApproved },
    );
    if (shared.error) {
      console.error(`--shared-selection inválido: ${shared.error}`);
      process.exit(2);
    }
    finalHeadlines = shared.headlines;
    pendingGroupForOutput = shared.pendingGroup;
    pendingSlotsForOutput = shared.pendingSlots;
    // Semana curta / falta de candidato vêm da seleção própria e continuam
    // valendo ao lado dos avisos do pacote (revisão da PR #13026).
    selectionWarnings = [
      ...shared.warnings,
      ...headlineResult.warnings.filter((w) => w.startsWith("Semana com ") || w.startsWith("Só ")),
    ];
  } else if (picks !== null) {
    if (headlineResult.pendingGroup === null) {
      console.error(
        `--picks foi passado mas não há empate pendente nesta seleção (${headlineResult.selected.length}/${headlineCap} manchete(s) já resolvida(s) sem ambiguidade) — rode sem --picks.`,
      );
      process.exit(2);
    }
    const applied = applyPendingPicks(headlineResult.selected, headlineResult.pendingGroup, headlineResult.pendingSlots, picks);
    if (applied.error) {
      console.error(`--picks inválido: ${applied.error}`);
      process.exit(2);
    }
    finalHeadlines = applied.selected;
    pendingGroupForOutput = null;
  }

  // #5109: dica de desempate editorial (ângulo Brasil > implicação
  // profissional > diversidade de categoria) calculada só pra EXIBIÇÃO no
  // gate — nunca decide automaticamente qual candidato do pendingGroup
  // entra (ver docstring de `selectHeadlines`).
  const pendingGroupWithHint = pendingGroupForOutput
    ? (() => {
        const selectedCategoriesSoFar = new Set(finalHeadlines.map((c) => c.category.toUpperCase()));
        return pendingGroupForOutput.map((c) => ({
          ...c,
          editorialTiebreakHint: editorialTiebreakScore(c, selectedCategoriesSoFar),
        }));
      })()
    : null;

  const headlineUrls = new Set(finalHeadlines.map((c) => normalizeUrl(c.url)));

  // #11777: troca manual do Use Melhor. Precedência: flag explícita >
  // escolha gravada na rodada anterior (`useMelhorOverride`) > automático.
  // `--use-melhor-auto` descarta a gravada.
  const outDir = join(rootDir, weeklyLinkedinRelDir(cycle), "_internal");
  const outPath = join(outDir, "ln-selection.json");
  const persistedOverride = useMelhorAuto ? null : readPersistedUseMelhorOverride(outPath);
  const useMelhorOverride = useMelhorUrlArg || persistedOverride || null;
  const videoCarry = resolveVideoCarry(outPath, editionsRootDir, argv, editions);
  let useMelhor: WeeklyRankedCandidate | undefined;
  if (useMelhorOverride) {
    const resolved = resolveUseMelhorOverride(ranked, headlineUrls, useMelhorOverride);
    if (resolved.error) {
      const origem = useMelhorUrlArg
        ? "--use-melhor-url inválido"
        : `Use Melhor escolhido manualmente numa rodada anterior (useMelhorOverride em ${outPath}) não é mais candidato`;
      console.error(
        `${origem}: ${resolved.error}` +
          (useMelhorUrlArg ? "" : " Passe --use-melhor-url com outro candidato ou --use-melhor-auto para voltar ao de maior taxa."),
      );
      process.exit(2);
    }
    useMelhor = resolved.selected;
  } else {
    useMelhor = selectUseMelhor(ranked, headlineUrls);
  }

  // #4456 (decisão do editor, 260802): "Edições da semana" lista as
  // edições da janela com D1 parseável (até 5), não só as que perderam a
  // manchete — é o índice da semana inteira, com link + os até-3 destaques
  // de cada dia, independente de um deles já ter virado manchete acima.
  // Precisa de d1Title pra derivar a URL (deriveEditionUrl usa o slug do
  // D1) — sem D1 parseável, a edição fica de fora (mesmo guard de antes,
  // ver warning `missingD1` abaixo).
  const weeklyEditions = editionsFound
    .filter((e) => e.d1Title)
    .map((e) => ({
      editionDate: e.date,
      url: deriveEditionUrl(e.d1Title as string),
      destaques: e.destaqueTitles,
    }));

  const warnings: string[] = [];

  // #4489 finding 1 (item 1): edição com 02-reviewed.md presente mas cujo
  // post NUNCA entrou no cache Beehiiv com status=confirmed+publish_date
  // (gap de sync, status errado, etc.) fica inteiramente AUSENTE de
  // `windowPosts` — diferente de "post presente sem stats.clicks" (isso o
  // manifest de enriquecimento abaixo já cobre). Sem este warning, os
  // candidatos dessa edição caem em ratePct=0 e perdem a disputa por
  // manchete sem NENHUM sinal de que foi por falta de dado, não de
  // engajamento real.
  const editionsMissingClickData = editionsFound.filter((e) => !windowPostsUnified.has(e.date)).map((e) => e.date);
  for (const date of editionsMissingClickData) {
    warnings.push(
      `Sem dados de clique pra edição ${date} — post não encontrado/confirmado no cache Beehiiv/Kit; candidatos dessa edição não competiram por clique real.`,
    );
  }

  // #7637: data pós-cutover de envio (#7388/#7386) que resolveu pra um post
  // BEEHIIV — `matchPostsToWindow` já prefere Kit quando os dois existem,
  // então isto só acontece quando o Kit não tem post cacheado pro dia
  // (kit-sync.ts não rodou, broadcast ainda `scheduled`, `public:false`).
  // O ranking dessa data está contando clique de um canal com 0 ativos.
  const postCutoverBeehiiv = detectPostCutoverBeehiivDates(windowPostsUnified);
  for (const date of postCutoverBeehiiv) {
    warnings.push(
      `Edição ${date} resolveu pro cache BEEHIIV mesmo sendo pós-cutover de envio (${KIT_SEND_CUTOVER_AAMMDD}, #7388) — a Beehiiv tem 0 assinantes ativos, então esses cliques não medem entrega real. Rode \`npx tsx scripts/kit-sync.ts\` e re-rode este script antes de confiar na seleção.`,
    );
  }

  // #7637: janela de rampa (envio duplo Beehiiv+Kit) — o ranking fica com o
  // lado Kit e o sinal do outro canal não entra. Ver `detectDualOriginDates`
  // pra por que somar as duas origens não é uma opção.
  const dualOrigin = detectDualOriginDates(unifiedPosts, contentWindow);
  if (dualOrigin.length > 0) {
    warnings.push(
      `${dualOrigin.length} edição(ões) da janela saíram pelos DOIS canais (rampa Kit + base Beehiiv): ${dualOrigin.join(", ")} — o ranking usou só os cliques do Kit (lado que venceu o desempate), então o número de cada candidato desses dias cobre um canal só — a proporção entre os dois lados varia por dia, não é meio a meio.`,
    );
  }

  // --picks já resolveu o empate; preservar só os avisos ainda aplicáveis.
  warnings.push(...selectionWarnings.filter(
    (warning) => pendingGroupForOutput !== null || !warning.includes("escolha manual necessária no gate"),
  ));

  const manifest = identifyWeeklyPostsNeedingClicks(windowPosts);
  if (manifest.length > 0) {
    warnings.push(
      `${manifest.length} post(s) da janela ainda sem clicks enriquecidos no cache (posts antigos da Beehiiv; o beehiiv-clicks-enricher foi aposentado no #11225, então eles não serão mais enriquecidos).`,
    );
  }
  const missingD1 = editionsFound.filter((e) => !e.d1Title);
  if (missingD1.length > 0) {
    warnings.push(
      `${missingD1.length} edição(ões) sem DESTAQUE 1 parseável — não entram na lista "Edições da semana" (sem D1 não dá pra derivar a URL): ${missingD1.map((e) => e.date).join(", ")}`,
    );
  }

  // #4501 (review PR): `deriveEditionUrl` trunca o slug em 60 caracteres —
  // 2 D1 com prefixo idêntico (ou D1 idênticos) produzem a MESMA URL sem
  // nenhum aviso, e o link de uma das edições em "Edições da semana" aponta
  // pro post ERRADO em silêncio (o rótulo do link, "Edição de DD/MM", segue
  // correto — só o href fica errado, imperceptível na revisão visual do
  // gate). Correção de dado, não estilo — sempre checar antes de aprovar.
  const urlToDates = new Map<string, string[]>();
  for (const e of weeklyEditions) {
    urlToDates.set(e.url, [...(urlToDates.get(e.url) ?? []), e.editionDate]);
  }
  for (const [url, dates] of urlToDates) {
    if (dates.length > 1) {
      warnings.push(
        `Edições da semana: URL derivada colide entre ${dates.join(" e ")} (slug idêntico "${url}") — pelo menos uma dessas edições vai linkar pro post ERRADO. Confira o slug real de cada post no Beehiiv antes de publicar.`,
      );
    }
  }

  // #4489 finding 6: `found && candidates.length === 0` é uma falha TOTAL de
  // parse (seção existe no markdown mas em formato que `parseSections`/
  // `parseDestaques` não reconhece) — diferente de missingD1 (que só cobre
  // a manchete). Sem isso, uma edição inteira perde TODOS os candidatos de
  // RADAR/LANÇAMENTOS/USE MELHOR em silêncio, indistinguível de "edição
  // genuinamente sem mais nada notável".
  const emptyParseEditions = editionsFound.filter((e) => e.candidates.length === 0);
  if (emptyParseEditions.length > 0) {
    warnings.push(
      `${emptyParseEditions.length} edição(ões) com 02-reviewed.md presente mas ZERO candidatos extraídos (seção vazia ou formato não reconhecido pelo parser) — não competiram por seleção: ${emptyParseEditions.map((e) => e.date).join(", ")}`,
    );
  }

  // #4491: falha PARCIAL de parse — diferente de emptyParseEditions acima
  // (que só pega candidates.length===0 pra edição INTEIRA), aqui uma edição
  // pode ter candidatos de OUTRAS seções (candidates.length > 0 no total) e
  // ainda assim ter UMA seção específica com header reconhecido no markdown
  // bruto mas zero candidatos extraídos dela — sinal de regressão no parser
  // (formato de item não reconhecido), não de seção genuinamente vazia (sem
  // header). Sem isso, os itens da seção quebrada sumiam da disputa de
  // seleção sem nenhum sinal, sempre que ao menos uma outra seção da mesma
  // edição continuasse parseando normalmente.
  for (const e of editionsFound) {
    if (e.deadSections.length === 0) continue;
    warnings.push(
      `Edição ${e.date}: se${e.deadSections.length > 1 ? "ções" : "ção"} ${e.deadSections.join(", ")} tem header reconhecido no 02-reviewed.md mas ZERO candidatos extraídos — possível regressão no parser (formato de item não reconhecido), não seção genuinamente vazia.`,
    );
  }

  // #4489 finding 2 (finding 1 item 2): `editionsMissing` já era computado
  // (linha abaixo, no output) mas NUNCA empurrado pro array `warnings` —
  // mesmo tratamento que `missingD1` já recebe.
  const editionsMissing = editions.filter((e) => !e.found).map((e) => e.date);
  if (editionsMissing.length > 0) {
    warnings.push(
      `${editionsMissing.length} edição(ões) da janela sem 02-reviewed.md no disco (nunca criada ou já arquivada) — fora da seleção: ${editionsMissing.join(", ")}`,
    );
  }

  // #4489 finding 5: heurística de baixa confiança — a exclusão comercial
  // (weekly-linkedin-filter.ts) é allowlist ESTÁTICA de domínio; um parceiro
  // novo não cadastrado passa despercebido do mesmo jeito que
  // `prepara.com.br` quase virou destaque por engano em julho/2026. Sinaliza
  // pro gate humano (Passo 3 do SKILL.md) — nunca bloqueia automaticamente.
  const suspiciousPicks = [...finalHeadlines, ...(useMelhor ? [useMelhor] : [])].filter((c) =>
    hasSuspiciousCommercialLanguage(`${c.title} ${c.body}`),
  );
  for (const c of suspiciousPicks) {
    warnings.push(
      `"${c.title}" (${c.editionDate}) contém linguagem comercial (parceria/patrocinado/divulgação/cupom/desconto) apesar de não estar na blocklist de domínio — confira antes de aprovar.`,
    );
  }

  const output = {
    cycle,
    publishMonday: resolution.publishMonday,
    contentWindow,
    editionsFound: editionsFound.map((e) => e.date),
    editionsMissing,
    headlines: finalHeadlines,
    // #5109: presente (não-null) só quando ainda há empate aguardando escolha
    // manual do editor (Passo 3 da skill) — `editorialTiebreakHint` é
    // DICA, não decisor (ver docstring de `selectHeadlines`).
    pendingGroup: pendingGroupWithHint,
    pendingSlots: pendingGroupForOutput ? pendingSlotsForOutput : 0,
    // #13022: caminho da seleção compartilhada do pacote semanal, quando veio de lá.
    sharedSelection: sharedSelectionArg || null,
    headlineCandidatesRanked: headlineResult.headlineEligible,
    excludedCandidates: headlineResult.excluded,
    useMelhor: useMelhor ?? null,
    // #11777: URL do Use Melhor escolhido à mão (`--use-melhor-url`), reaplicada
    // nas re-rodadas; `null` = automático (maior taxa).
    useMelhorOverride,
    // #13820: vídeo da semana escolhido à mão, reaplicado nas re-rodadas (o render só mede o mais visto quando `video` não existe).
    ...videoCarry,
    weeklyEditions,
    postsNeedingClicks: manifest,
    warnings,
    generatedAt: new Date().toISOString(),
  };

  mkdirSync(outDir, { recursive: true });
  writeFileSync(outPath, JSON.stringify(output, null, 2), "utf8");

  // Colunas de exibição pedidas pelo gate (#5109): taxa, cliques/opens
  // absolutos ("3cl/177op") e tipo (destaque/section), além de
  // título/edição/seção já existentes.
  function fmtCandidate(c: WeeklyRankedCandidate): string {
    const totalClicks = c.uniqueVerifiedClicks + c.webUniqueClicks;
    return `[${c.ratePct.toFixed(2)}% · ${totalClicks}cl/${c.opens}op · ${c.kind}] ${c.title} (${c.editionDate}, ${c.section})`;
  }

  console.log(`OK: ciclo ${cycle} — ${finalHeadlines.length} manchete(s), Use Melhor ${useMelhor ? "✓" : "✗"}, ${weeklyEditions.length} em Edições da semana → ${outPath}`);
  if (useMelhorOverride && useMelhor) {
    console.log(
      `  Use Melhor escolhido manualmente${useMelhorUrlArg ? "" : " (gravado numa rodada anterior)"}: ${useMelhor.title} — --use-melhor-auto volta ao de maior taxa.`,
    );
  }
  for (const h of finalHeadlines) {
    console.log(`  ${fmtCandidate(h)}`);
  }
  if (pendingGroupWithHint) {
    console.log(
      `\nEmpate pendente — ${pendingSlotsForOutput} vaga(s) restante(s), ${pendingGroupWithHint.length} candidato(s) disputando (escolha manual no gate, re-rode com --picks url1,url2,...):`,
    );
    for (const c of pendingGroupWithHint) {
      console.log(`  ${fmtCandidate(c)} (dica de desempate editorial: ${c.editorialTiebreakHint})`);
    }
  }
  if (warnings.length > 0) {
    console.log("\nWarnings:");
    for (const w of warnings) console.log(`  - ${w}`);
  }

  emitIncompleteClickDataBanner({
    cycle,
    editionsMissingClickData,
    manifestCount: manifest.length,
    postCutoverBeehiiv,
  });
}

/**
 * #13022: manchetes vindas da seleção compartilhada do `/diaria-pacote-semanal`
 * (`weekly-shared-selection.ts`). Cada URL de `linkedin.urls` precisa ser
 * destaque elegível desta janela (o mesmo `headlineEligible` da seleção
 * própria). Empate do #5109 ainda só com a SUGESTÃO do pacote volta como
 * `pendingGroup` (com as manchetes já preenchidas pela sugestão, para a
 * prévia): o gate consolidado confirma ou troca antes do paste. Com `now`, o
 * estado do empate vem da seleção RECALCULADA, não do `resolution` gravado
 * (#13035). Arquivo sem aprovação do gate (`approved`) sai com aviso; com
 * `requireApproved` (`--require-approved`, re-rodada pós-gate) é recusado.
 * Exportada para teste.
 */
export function applySharedLinkedinSelection(
  path: string,
  publishMonday: string,
  headlineEligible: WeeklyRankedCandidate[],
  now?: { editionsFound: string[]; candidates: WeeklyRankedCandidate[] },
  opts: { requireApproved?: boolean } = {},
): {
  headlines: WeeklyRankedCandidate[];
  pendingGroup: WeeklyRankedCandidate[] | null;
  pendingSlots: number;
  warnings: string[];
  error: string | null;
} {
  const empty = { headlines: [], pendingGroup: null, pendingSlots: 0, warnings: [] };
  if (!existsSync(path)) return { ...empty, error: `${path} não existe — rode weekly-shared-selection.ts antes.` };
  let shared: {
    version?: number;
    publishMonday?: string;
    clicked?: { urls?: string[] };
    linkedin?: { urls?: string[]; pending?: { group: string[]; slots: number; resolution: string } | null; warnings?: string[] };
  };
  try {
    shared = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return { ...empty, error: `${path} ilegível: ${(e as Error).message}` };
  }
  if (shared.version !== 1 || !Array.isArray(shared.linkedin?.urls)) {
    return { ...empty, error: `${path} não é uma seleção compartilhada válida (version 1, com linkedin.urls).` };
  }
  if (shared.publishMonday !== publishMonday) {
    return { ...empty, error: `${path} é da segunda ${shared.publishMonday}, não de ${publishMonday}.` };
  }
  // Revisão da PR #13026: refaz a seleção com os candidatos de agora e as
  // decisões gravadas. Seleção mudou (kit-sync/edição nova que mexe nas
  // manchetes ou no clicked) ou hash da aprovação não bate = recusa. Taxa que
  // mudou sem mudar a seleção vira só aviso.
  const dataWarnings: string[] = [];
  let replayPendingUnresolved: boolean | null = null;
  const approved = Boolean((shared as { approved?: { hash?: string } | null }).approved?.hash);
  const unapprovedMsg =
    "seleção compartilhada sem aprovação do gate (nunca aprovada, ou --pick/--swap depois da aprovação) — grave a aprovação com weekly-shared-selection.ts --confirm-suggestions e re-rode antes do paste";
  if (opts.requireApproved && !approved) return { ...empty, error: `${unapprovedMsg}.` };
  if (now) {
    const sh = shared as { ranking?: unknown; overrides?: unknown };
    if (!Array.isArray(sh.ranking) || !Array.isArray(shared.clicked?.urls)) {
      return { ...empty, error: `${path} sem ranking/clicked gravados — re-rode weekly-shared-selection.ts.` };
    }
    const badOverrides = validateOverrides(sh.overrides);
    if (badOverrides) return { ...empty, error: `${path}: ${badOverrides} — re-rode weekly-shared-selection.ts (--reset-overrides).` };
    const check = checkSharedFileForProduct("linkedin", shared as unknown as Parameters<typeof checkSharedFileForProduct>[1], now);
    if (check.blocking.length > 0) {
      return {
        ...empty,
        error: `seleção compartilhada desatualizada (${check.blocking.join("; ")}) — re-rode weekly-shared-selection.ts e leve a seleção nova ao gate.`,
      };
    }
    dataWarnings.push(...check.warnings);
    replayPendingUnresolved = check.pendingUnresolved;
  }
  if (!approved) dataWarnings.push(`Antes do paste: ${unapprovedMsg}.`);
  const byUrl = new Map(headlineEligible.map((c) => [normalizeUrl(c.url), c]));
  const resolveUrls = (urls: string[]): { list: WeeklyRankedCandidate[]; missing: string[] } => {
    const list: WeeklyRankedCandidate[] = [];
    const missing: string[] = [];
    for (const u of urls) {
      const c = byUrl.get(normalizeUrl(u));
      if (c) list.push(c);
      else missing.push(u);
    }
    return { list, missing };
  };
  const headlines = resolveUrls(shared.linkedin!.urls!);
  if (headlines.missing.length > 0) {
    return { ...empty, error: `URL(s) que não são destaque elegível desta janela: ${headlines.missing.join(", ")}` };
  }
  const warnings = [
    `Manchetes da seleção compartilhada do pacote semanal (#13022): ${path}.`,
    ...(shared.linkedin!.warnings ?? []),
    ...dataWarnings,
  ];
  const pending = shared.linkedin!.pending;
  // #13035: com replay, o `resolution` do arquivo não decide (editado à mão
  // ele divergiria do replay e já teria recusado acima; isto é a 2ª trava).
  const unresolved = replayPendingUnresolved ?? Boolean(pending && pending.resolution !== "editor");
  if (pending && unresolved) {
    const group = resolveUrls(pending.group);
    if (group.missing.length > 0) {
      return { ...empty, error: `empate pendente com URL fora dos destaques elegíveis: ${group.missing.join(", ")}` };
    }
    warnings.push(
      `Empate (#5109) ainda com a SUGESTÃO do pacote — confirme no gate consolidado (weekly-shared-selection.ts --confirm-suggestions ou --pick linkedin) e re-rode antes do paste.`,
    );
    return { headlines: headlines.list, pendingGroup: group.list, pendingSlots: pending.slots, warnings, error: null };
  }
  return { headlines: headlines.list, pendingGroup: null, pendingSlots: 0, warnings, error: null };
}

/**
 * #13820: vídeo da semana escolhido à mão. Precedência: `--video-edition`/`--video-url`
 * > escolha gravada numa rodada anterior (`videoOverride`, reaplicada com o `video`
 * e a frase já escritos) > nada (o render mede o mais visto). `--video-auto`
 * descarta a gravada. Flag inválida sai 2. Exportada para teste.
 */
export function resolveVideoCarry(
  selectionPath: string,
  editionsRootDir: string,
  argv: string[],
  editions: ReadonlyArray<{ date: string; destaqueTitles: string[] }> = [],
): Record<string, unknown> {
  if (hasFlag(argv, "video-auto")) return {};
  const videoEdition = getArg(argv, "video-edition").trim();
  const videoUrl = getArg(argv, "video-url").trim();
  let prev: Record<string, unknown> | null = null;
  if (existsSync(selectionPath)) {
    try {
      prev = JSON.parse(readFileSync(selectionPath, "utf8")) as Record<string, unknown>;
    } catch {
      prev = null;
    }
  }
  if (videoEdition || videoUrl) {
    const resolved = resolveVideoOverride({
      editionsRoot: editionsRootDir,
      videoEdition,
      videoUrl,
      fallbackTitle: (d) => editions.find((e) => e.date === d)?.destaqueTitles[0] ?? "",
    });
    if (!resolved.ok) {
      console.error(`--video-edition/--video-url recusado (#13820): ${resolved.error}`);
      process.exit(2);
    }
    const { selection, invalidated } = applyVideoOverride(prev ?? {}, resolved);
    if (invalidated.length > 0) {
      console.warn(`Vídeo da semana trocado para ${resolved.video.editionDate}: reescreva ${invalidated.join(" e ")} — era sobre o vídeo anterior.`);
    }
    return { video: selection.video, videoOverride: selection.videoOverride };
  }
  const marker = readVideoOverrideMarker(prev);
  if (marker && prev?.video) return { video: prev.video, videoOverride: marker };
  if (marker) {
    // #13820 review: `video` apagado à mão com o marcador gravado — não some em silêncio.
    console.warn(
      `⚠ videoOverride gravado (edição ${marker.editionDate}) sem o campo video na seleção anterior: a escolha foi descartada e o render volta a medir o mais visto. ` +
        `Para manter, rode com --video-edition ${marker.editionDate}.`,
    );
  }
  return {};
}

/**
 * Lê `useMelhorOverride` de um `ln-selection.json` anterior (#11777). Arquivo
 * ausente, ilegível ou sem o campo → `null` (automático). Exportada para teste.
 */
export function readPersistedUseMelhorOverride(selectionPath: string): string | null {
  if (!existsSync(selectionPath)) return null;
  try {
    const prev = JSON.parse(readFileSync(selectionPath, "utf8")) as { useMelhorOverride?: unknown };
    return typeof prev.useMelhorOverride === "string" && prev.useMelhorOverride.trim() ? prev.useMelhorOverride.trim() : null;
  } catch {
    console.error(`Aviso: ${selectionPath} ilegível — ignorando a escolha manual de Use Melhor gravada, se havia.`);
    return null;
  }
}

/**
 * Banner de dado de clique INCOMPLETO (#7642) — barulhento, **não**
 * bloqueante.
 *
 * ## Por que não bloqueia (a assimetria com o irmão é deliberada)
 *
 * `publish-weekly-social.ts` (semanal do Instagram) aborta no mesmo sinal, a
 * menos de `--force-incomplete-click-data` (#4511). A razão declarada lá é
 * específica do que aquele script FAZ: ele **despacha** (`--schedule`
 * enfileira post no Worker), e em `--no-gates` "ninguém via o warning antes
 * do `--schedule` disparar" — sem o abort, dado incompleto viraria post
 * publicado sem nenhum humano no meio.
 *
 * Aqui não existe esse caminho. Este script só ESCREVE
 * `ln-selection.json`; quem publica é o editor, colando o artigo à mão na
 * newsletter nativa do LinkedIn (não há API de publicação), depois de passar
 * pelo gate humano do Passo 3 do SKILL.md — que existe justamente pra ele
 * olhar a seleção antes de virar artigo. Abortar aqui adicionaria fricção
 * sem reduzir blast radius nenhum: não há nada pra "não disparar".
 *
 * **O que o #7642 conserta é o VOLUME do sinal, não a ausência de gate.** O
 * aviso existia, mas como mais uma linha entre 4-5 warnings — e numa lista
 * onde os outros são rotina (empate dentro do ruído, linguagem comercial),
 * "esta edição não competiu por clique" some. Banner com a mesma
 * proeminência visual do irmão, em `stderr`, resolve isso sem trocar a
 * natureza do fluxo.
 *
 * Se um dia este script ganhar um caminho que publique sozinho, a decisão
 * muda junto — é o DESPACHO que justifica o abort, não a incompletude.
 */
function emitIncompleteClickDataBanner(args: {
  cycle: string;
  editionsMissingClickData: string[];
  manifestCount: number;
  postCutoverBeehiiv: string[];
}): void {
  const { cycle, editionsMissingClickData, manifestCount, postCutoverBeehiiv } = args;
  if (editionsMissingClickData.length === 0 && manifestCount === 0 && postCutoverBeehiiv.length === 0) return;

  const linhas = [
    "",
    "=".repeat(72),
    `ATENÇÃO: dado de clique INCOMPLETO para a newsletter semanal ${cycle}.`,
    "",
    ...(editionsMissingClickData.length > 0
      ? [`• ${editionsMissingClickData.length} edição(ões) sem post confirmado no cache Beehiiv/Kit: ${editionsMissingClickData.join(", ")}.`]
      : []),
    ...(postCutoverBeehiiv.length > 0
      ? [`• ${postCutoverBeehiiv.length} edição(ões) pós-cutover resolveram pro cache BEEHIIV (0 assinantes ativos): ${postCutoverBeehiiv.join(", ")}.`]
      : []),
    ...(manifestCount > 0 ? [`• ${manifestCount} post(s) Beehiiv sem clicks enriquecidos por link.`] : []),
    "",
    "Candidatos dessas edições entram no ranking com ratePct=0 — indistinguível",
    "de 'genuinamente zero cliques'. Eles NÃO competiram de verdade por manchete.",
    "",
    "Antes de aprovar no gate do Passo 3:",
    "  npx tsx scripts/kit-sync.ts        # cache Kit (é o canal vivo desde 04/09)",
    "  npx tsx scripts/select-linkedin-weekly.ts --manifest-only   # diagnóstico (enricher aposentado, #11225)",
    "e re-rode este script.",
    "",
    "A seleção FOI escrita mesmo assim — este script não publica nada, e o gate",
    "humano do Passo 3 vem antes de qualquer coisa ir pro LinkedIn (#7642).",
    "=".repeat(72),
    "",
  ];
  console.error(linhas.join("\n"));
}

if (isMainModule(import.meta.url)) {
  main();
}
