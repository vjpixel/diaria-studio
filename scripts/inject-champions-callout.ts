#!/usr/bin/env tsx
/**
 * inject-champions-callout.ts (#2725; #9236 — hoje só o Sorteio)
 *
 * Auto-gera e injeta o box de início de mês (sorteio do erro intencional —
 * criado manualmente na edição 260701, #2725) em `02-reviewed.md`, na 1ª
 * edição do mês. #9236 (pedido do editor 30/09/2026): os campeões do É IA?
 * saíram deste callout e vivem no box do É IA? (`renderLeaderboardTop1Row`),
 * nas 3 primeiras edições do mês — o nome do arquivo ficou por compat com o
 * Stage 3 (`stage-3-run.ts`, playbook). Gate "1ª edição do mês" (#1753):
 * nenhuma edição publicada (`data/past-editions-raw.json`) cai no mesmo
 * ano-mês com data anterior. Reusa `isFirstEditionOfMonth`/
 * `readPublishedDates`/`editionToMonthSlug` de `fetch-leaderboard-top1.ts` —
 * não duplica a lógica de detecção.
 *
 * Roda no Stage 3, DEPOIS do Stage 2 já ter escrito `02-reviewed.md` (fonte
 * do texto onde o box é injetado). Desde #9236 não lê mais
 * `_internal/04-leaderboard-top1.json` (a flag `--leaderboard-json` é aceita
 * e ignorada, por compat).
 *
 * Precedência (#2725 item — "não sobrescrever um introCallout que já exista
 * por outro motivo, ex: patrocínio"): se `extractIntroCallout` já encontra um
 * callout na região de intro de `02-reviewed.md` (patrocínio 📣, ou qualquer
 * 🎉 colado manualmente), a injeção é PULADA — o callout existente vence.
 * `extractIntroCallout` é greedy e assume um único bloco na região de intro
 * (#2727); tentar fundir os dois corrompe o parse (risco documentado como F3
 * em #2727, ainda sem lint dedicado). Skip é a opção segura.
 *
 * Graceful (mesmo padrão de fetch-leaderboard-top1.ts): qualquer pré-condição
 * AUSENTE (não é 1ª edição do mês, bloco `raffle` ausente em
 * platform.config.json) é um NO-OP —
 * loga o motivo e sai 0. Nunca bloqueia o pipeline.
 *
 * #4583: exceção deliberada — `raffle.sorteio_do_mes.mes` PRESENTE mas
 * divergente do mês da edição corrente NÃO é tratado como no-op gracioso.
 * O dia do sorteio muda todo mês (não existe "dia fixo"); se o campo não foi
 * atualizado, renderizar o `dia` herdado do mês anterior publicaria uma data
 * errada em silêncio pra base inteira — pior que abortar. Mesma severidade
 * do `02-reviewed.md` ausente abaixo (fatal, exit 1).
 *
 * Uso:
 *   npx tsx scripts/inject-champions-callout.ts --edition AAMMDD [--edition-dir path] \
 *     [--leaderboard-json path] [--reviewed path] [--past-editions path] [--platform-config path] \
 *     [--editions-dir path]  # override do editions root — só para testes (#3491)
 *     [--force-month-gate]   # #14617: injeta mesmo fora da 1ª edição do mês
 *
 * `--force-month-gate` (#14617): pedido explícito do editor ("inclua o box do
 * sorteio") numa edição que não é a 1ª do mês. Pula SÓ o gate "1ª edição do
 * mês"; a precedência do callout existente e o abort de
 * `raffle.sorteio_do_mes.mes` divergente continuam valendo iguais.
 *
 * Exit codes:
 *   0  sucesso — injetado, OU no-op gracioso (motivo no stdout)
 *   1  fatal — 02-reviewed.md ausente (Stage 2 deveria ter escrito),
 *      raffle.sorteio_do_mes.mes divergente do mês da edição corrente (#4583),
 *      ou I/O error inesperado
 *   2  arg inválido
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts"; // #3491: layout flat+nested
import {
  editionToMonthSlug,
  isFirstEditionOfMonth,
  readPublishedDates,
} from "./fetch-leaderboard-top1.ts";
import {
  buildRaffleCallout,
  raffleDateLabel,
  type RaffleConfig,
} from "./lib/build-champions-callout.ts";
import { extractIntroCallout } from "./lib/newsletter-parse.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "inject-champions-callout.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface PlatformConfigShape {
  raffle?: RaffleConfig;
}

/** Boundary exata usada por `stitch-newsletter.ts` entre a região de intro
 * (coverage line + eventual callout) e o 1º destaque — `\n\n---\n\n` seguido
 * IMEDIATAMENTE por `**DESTAQUE` (lookahead garante que é o separador certo
 * mesmo havendo outros `---` mais acima na região de intro, ex: entre
 * TÍTULO/SUBTÍTULO e a coverage line). */
const SEP_BEFORE_DESTAQUE = /\n\n---\n\n(?=\*\*DESTAQUE)/;

export function parseCliArgs(argv: string[]) {
  const { values, flags } = parseArgs(argv);
  const edition = values.edition ?? "";
  if (!edition) return null;
  // #3491: sem --edition-dir, o default construía `data/editions/{AAMMDD}`
  // à mão (layout FLAT) — mesma classe de bug de #3483/#3484. Na prática o
  // orchestrator (Stage 3, `.claude/agents/orchestrator-stage-3.md`) SEMPRE
  // passa `--edition-dir` explícito, então este fallback não é exercitado em
  // produção hoje — corrigido por defesa em profundidade (invocação manual
  // futura, ou mudança no orchestrator que esqueça a flag). `--editions-dir`
  // (plural, raiz) é override só de teste (mesmo padrão de close-poll.ts
  // #3031) — distinto de `--edition-dir` (singular, dir completo).
  const editionDir = values["edition-dir"] ?? (() => {
    const editionsRootDir = values["editions-dir"]
      ? resolve(process.cwd(), values["editions-dir"])
      : resolve(ROOT, "data", "editions");
    return resolveEditionDir(editionsRootDir, edition);
  })();
  return {
    edition,
    leaderboardJson: values["leaderboard-json"] ??
      join(editionDir, "_internal", "04-leaderboard-top1.json"),
    reviewedPath: values.reviewed ?? join(editionDir, "02-reviewed.md"),
    pastEditions: values["past-editions"] ?? join("data", "past-editions-raw.json"),
    platformConfig: values["platform-config"] ?? "platform.config.json",
    forceMonthGate: flags.has("force-month-gate"),
  };
}

/** Lê JSON graciosamente — arquivo ausente/inválido → `null` (caller trata
 * como precondição não atendida, no-op). */
function readJsonGraceful<T>(path: string): T | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Pure (#2725): insere `calloutInner` (texto já preenchido, sem `**` de wrap)
 * como `**🎉 ...**` na região de intro de `reviewedText`, imediatamente antes
 * do separador `---` que precede o 1º `**DESTAQUE`.
 *
 * O box fica delimitado por `---` em AMBOS os lados (#4310): um fechando a
 * região de intro/coverage line logo antes dele, outro reabrindo antes de
 * DESTAQUE 1. Necessário para que `captureUntilCoverageBoundary`
 * (`newsletter-parse.ts`) não estenda a coverage line pra dentro do box —
 * sem o `---` de abertura, o box some dentro da coverage line E
 * `extractIntroCallout` extrai o mesmo bloco de novo, duplicando no HTML.
 *
 * Retorna `null` se:
 *  - já existe um introCallout na região de intro (precedência — caller loga
 *    e pula, #2725);
 *  - o separador esperado (`SEP_BEFORE_DESTAQUE`) não é encontrado (formato
 *    inesperado de `02-reviewed.md` — fail-safe, não corrompe o arquivo).
 */
export function insertChampionsCallout(
  reviewedText: string,
  calloutInner: string,
): { text: string; skippedReason: null } | { text: null; skippedReason: string } {
  // #15730: arquivo CRLF recebia a caixa com `\n` puro (fim de linha misto).
  // Trabalha em LF e devolve no fim de linha do arquivo.
  if (reviewedText.includes("\r\n")) {
    const r = insertChampionsCallout(reviewedText.replace(/\r\n/g, "\n"), calloutInner.replace(/\r\n/g, "\n"));
    return r.text === null ? r : { text: r.text.replace(/\n/g, "\r\n"), skippedReason: null };
  }
  const existing = extractIntroCallout(reviewedText);
  if (existing !== null) {
    return {
      text: null,
      skippedReason:
        `callout já presente na região de intro ("${existing.slice(0, 40)}..."); ` +
        "precedência: callout existente vence (patrocínio ou outro motivo) — callout do sorteio NÃO injetado nesta edição.",
    };
  }
  // #15721: sem abertura, o DESTAQUE 1 pode vir no começo do arquivo ou logo
  // depois do frontmatter. O separador só vale se for o do DESTAQUE 1; o
  // primeiro que casa poderia ser o do 2.
  const d1 = reviewedText.search(/^\*\*DESTAQUE/m);
  const sep = reviewedText.match(SEP_BEFORE_DESTAQUE);
  const sepIsD1 = !!sep && sep.index! + sep[0].length === d1;
  const head = d1 === -1 ? null : reviewedText.slice(0, d1).trimEnd();
  if (!sepIsD1 && head !== null && (head === "" || /(?:^|\n)---$/.test(head))) {
    const prefix = head ? `${head}\n\n` : "";
    return { text: `${prefix}**${calloutInner}**\n\n---\n\n${reviewedText.slice(d1)}`, skippedReason: null };
  }
  if (!sepIsD1) {
    return {
      text: null,
      skippedReason: "separador '---' antes de '**DESTAQUE' não encontrado — formato inesperado de 02-reviewed.md, injeção abortada (fail-safe).",
    };
  }
  // #4310: SEP_BEFORE_DESTAQUE CONSOME o `---` que separava a região de intro
  // do DESTAQUE 1 (lookahead não devolve o que veio antes dele no match). O
  // `block` precisa devolver esse separador — sem ele, a região de intro
  // (`captureUntilCoverageBoundary`) se estende até DEPOIS do box de
  // campeões (não encontra o `---` que deveria fechá-la logo antes do box),
  // e `extractIntroCallout` extrai o MESMO bloco de novo — duplicação no
  // HTML final. Com a coverage line legada (linha única), o bug não se
  // manifestava porque o regex de coverage line dela não se estende por
  // boundary — só a coverage line multi-parágrafo (#3461/#3691, formato
  // padrão desde 260715) expõe o bug.
  const block = `\n\n---\n\n**${calloutInner}**\n\n---\n\n`;
  const text = reviewedText.replace(SEP_BEFORE_DESTAQUE, block);
  return { text, skippedReason: null };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args) {
    console.error("Uso: inject-champions-callout.ts --edition AAMMDD [--edition-dir path] [--leaderboard-json path] [--reviewed path] [--past-editions path] [--platform-config path] [--force-month-gate]");
    process.exit(2);
  }

  const slug = editionToMonthSlug(args.edition);
  if (!slug) {
    console.error(`[inject-champions-callout] edição inválida: ${args.edition} (esperado AAMMDD)`);
    process.exit(2);
  }

  // Sorteio: só a 1ª edição do mês (mesmo helper do leaderboard, #1753 — o
  // pódio no box do É IA? usa a janela das 3 primeiras, #9236).
  const publishedAt = readPublishedDates(resolve(ROOT, args.pastEditions));
  if (!isFirstEditionOfMonth(args.edition, publishedAt)) {
    if (!args.forceMonthGate) {
      console.log(`[inject-champions-callout] edição ${args.edition} não é a 1ª do mês — callout do sorteio não é aplicável. No-op. (Use --force-month-gate para injetar mesmo assim, #14617.)`);
      return;
    }
    // #14617: só o gate de 1ª edição é pulado; precedência do callout
    // existente e abort de mês divergente abaixo seguem valendo.
    console.log(`[inject-champions-callout] edição ${args.edition} não é a 1ª do mês, mas --force-month-gate foi passado — seguindo com a injeção.`);
  }

  const platformConfig = readJsonGraceful<PlatformConfigShape>(resolve(ROOT, args.platformConfig));
  const raffle = platformConfig?.raffle;
  if (!raffle) {
    console.log(`[inject-champions-callout] bloco 'raffle' ausente em ${args.platformConfig} — sem config de sorteio pra montar o box. No-op.`);
    return;
  }

  // #4583: o dia do sorteio muda todo mês — não existe "dia fixo". Diferente
  // das precondições graciosas acima (dado FALTANTE — no-op silencioso é
  // seguro), aqui o dado está PRESENTE mas pode estar STALE (herdado do mês
  // anterior): publicar a data errada pra base inteira é pior que abortar.
  // Fatal, mesma severidade/exit code do "02-reviewed.md ausente" abaixo —
  // nunca renderiza silenciosamente um `dia` que não é deste mês.
  if (raffle.sorteio_do_mes?.mes !== slug) {
    console.error(
      `[inject-champions-callout] FATAL: raffle.sorteio_do_mes.mes ("${raffle.sorteio_do_mes?.mes ?? "ausente"}") não bate com o mês da edição corrente ("${slug}") em ${args.platformConfig}. ` +
      `Peça ao editor o dia do sorteio de ${slug} e atualize platform.config.json → raffle.sorteio_do_mes para { "mes": "${slug}", "dia": N } antes de rodar de novo.`,
    );
    process.exit(1);
  }

  const raffleDate = raffleDateLabel(slug, raffle.sorteio_do_mes.dia);
  if (!raffleDate) {
    console.log("[inject-champions-callout] falha ao resolver label de data do sorteio — no-op (fail-safe).");
    return;
  }

  // #9236: o callout de intro carrega SÓ o Sorteio. Os campeões do É IA? do
  // mês anterior (antes montados aqui a partir do `podium` de
  // `04-leaderboard-top1.json`) são renderizados dentro do box do É IA?
  // (`renderLeaderboardTop1Row`) nas 3 primeiras edições do mês.
  const calloutInner = buildRaffleCallout(raffle, raffleDate);

  const reviewedPathAbs = resolve(ROOT, args.reviewedPath);
  if (!existsSync(reviewedPathAbs)) {
    console.error(`[inject-champions-callout] FATAL: ${args.reviewedPath} não existe — Stage 2 deveria ter escrito antes do Stage 3 rodar este script.`);
    process.exit(1);
  }
  const reviewedText = readFileSync(reviewedPathAbs, "utf8");

  const result = insertChampionsCallout(reviewedText, calloutInner);
  if (result.text === null) {
    console.log(`[inject-champions-callout] ${result.skippedReason}`);
    return;
  }

  writeFileSync(reviewedPathAbs, result.text, "utf8");
  console.log(`[inject-champions-callout] callout do sorteio (${raffleDate}) injetado em ${args.reviewedPath}`);
}

const isDirectRun = isMainModule(import.meta.url);
if (isDirectRun) {
  await main();
}
