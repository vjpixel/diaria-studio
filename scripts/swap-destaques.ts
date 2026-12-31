#!/usr/bin/env tsx
/**
 * swap-destaques.ts (#8995)
 *
 * Substitui 1-3 destaques por itens que NÃO estão no pool de
 * `01-approved.json` (URL nova, dada pelo editor no gate — ex: "inclua X
 * como D1 e Y como D2"). Complementa `swap-destaque.ts` (#2499), que só
 * aceita itens JÁ presentes num bucket secundário — o caso descrito na
 * #8995 é justamente quando nenhum dos itens novos veio do pool, e o
 * processo documentado na #8784 continuava 100% manual (escrever
 * `01-approved*.json` à mão, deslocar imagens/prompts, re-render).
 *
 * O que ESTE script faz (mecânico, nas duas `01-approved*.json`):
 *   1. Insere um highlight mínimo `{ rank, score: null, bucket: "manual",
 *      url, article: { url, title, title_options: [title], score: null } }`
 *      na posição pedida, substituindo o destaque existente ali;
 *   2. O destaque substituído volta para o bucket `radar` (índice 0) —
 *      default determinístico (não há bucket de origem do item promovido
 *      pra "trocar de lugar" com ele, ao contrário do swap-destaque.ts;
 *      RADAR é o pool genérico de reentrada, mesmo destino usado quando o
 *      editor demove um D3 manualmente, CLAUDE.md #2316/#2343) — ou vai
 *      pro bucket de `--demote-to {bucket}` (#9869, mesmo flag do
 *      swap-destaque.ts), ou é descartado com `--drop`. Qualquer cópia
 *      pré-existente da mesma URL em outro bucket de pool sai junto (#9869:
 *      senão o `url-bucket` acusa a duplicata `lancamento` + `radar`);
 *   3. Bloco `**DESTAQUE N**` de `02-reviewed.md` substituído por
 *      placeholder `[RASCUNHO PENDENTE]`;
 *   4. Imagens (`04-d{N}-*`) e prompts/rascunho (`02-d{N}-*`) antigos da
 *      posição tirados do lugar (precisam regenerar) — MOVIDOS para
 *      `_internal/_forensic/swap-{aammdd-hhmm}-dN/` com manifest, nunca
 *      apagados (#11573, mesmo backup do swap-destaque.ts #11529). Se o
 *      editor trouxer o item de volta à posição, `swap-destaque.ts --restore
 *      dN` devolve arquivos e chaves de `06-public-images.json`;
 *   5. `_internal/04-estilo-regen.json` (#10335): estado do plano de
 *      regeneração por Noite Estrelada das posições trocadas zerado;
 *   6. `_internal/carousel-keep-art.json` (#11213): exceção "manter a arte"
 *      das posições trocadas removida;
 *   7. `06-public-images.json` (#11252): todas as chaves das posições
 *      trocadas (hero 2:1, 4:5, carrossel, legado) removidas — a URL pública
 *      ainda era da arte do destaque antigo;
 *   8. `_internal/stage4-capture-state.json` (#12589): com o D1 trocado,
 *      `whatsappUrl`/`metaDescriptionSuggestion` zerados (derivavam do D1
 *      antigo; o §4c.1b/§4c.1c recomputa).
 *
 * O que NÃO faz (exige LLM/agente ou decisão editorial — sai em
 * `next_steps`, mesmo padrão do promote-to-destaque.ts):
 *   - regravar `.social-source-hash.json` (#9149) — de propósito: o
 *     `03-social.md` ainda descreve o destaque antigo, então o guard
 *     `social-hash-fresh` (#1413) TEM que continuar acusando até o `## d{N}`
 *     ser reescrito. O recarimbo vem em `next_steps` logo após o splice do
 *     social, via `refresh-social-hash.ts` (hash da lib
 *     `social-source-hash.ts`, o mesmo que o check do Stage 4 recomputa e que
 *     o `reorder-destaques.ts` grava). Nada impede MECANICAMENTE um recarimbo
 *     prematuro — a ordem é garantida só pelo `next_steps`;
 *   - re-baixar a fonte do destaque novo e invalidar o manifest do
 *     fact-check (`refresh-destaque-sources.ts`, #9102) — 1º passo de
 *     `next_steps`, antes do writer-destaque;
 *   - reescrever o texto de `02-reviewed.md`/`03-social.md` para o novo
 *     destaque (writer-destaque + social-writer/social-curto);
 *   - gerar a imagem 2:1/4:5 + cards de carrossel + upload;
 *   - fact-check e re-render.
 *
 * Uso:
 *   npx tsx scripts/swap-destaques.ts --edition 260929 \
 *     --d1-url https://exemplo.com/artigo-x --d1-title "Título de X" \
 *     --d2-url https://exemplo.com/artigo-y --d2-title "Título de Y" \
 *     [--demote-to radar|lancamento|use_melhor|video|runners_up] \
 *     [--d1-negative-impact sim|nao] [--d2-negative-impact sim|nao] \
 *     [--drop] [--dry-run] [--edition-dir <path>]
 *
 * `--drop` descarta TODOS os destaques substituídos nesta chamada (em vez
 * de devolvê-los ao RADAR) — não há flag por-slot: numa edição real o
 * motivo de descartar (o destaque não serve mais pra lugar nenhum) tende
 * a ser o mesmo para todos os slots trocados na mesma chamada; usar
 * `swap-destaque.ts` ou chamadas separadas para misturar drop/keep.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expandFileArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { recordUndoOnExit } from "./lib/destaque-undo-journal.ts"; // #17637
import { resolveEditionDir } from "./lib/find-current-edition.ts"; // #3491: layout flat+nested
import { writeFilesVerified, type VerifiedWrite } from "./lib/write-files-verified.ts"; // #9173
import { appendStage4DroppedItems, stage4DroppedItemsPath } from "./lib/stage4-dropped-items.ts"; // #10100
import { clearEstiloRegenDestaques, updateEstiloRegenStateFile } from "./lib/estilo-regen-state.ts"; // #10335
import {
  planPublicImagesInvalidation,
  publicImagesInvalidatedWarning,
  uploadImagesNextSteps, // #12692
} from "./lib/public-images-invalidate.ts"; // #11252
import { clearCarouselKeepArt, updateCarouselKeepArtFile } from "./lib/carousel-keep-art.ts"; // #11213
import { invalidateStage4D1Capture } from "./lib/stage4-capture-state.ts"; // #12589
import { d1NoVideoSwapStep } from "./lib/diaria/d1-video-invite-status.ts"; // #12946
import {
  extractUrl,
  extractTitle,
  toBucketItem,
  removeDestaqueBlockFromMd,
  removeUrlFromPoolBuckets,
  POOL_BUCKETS,
  swapCappedCountWarnings, // #14539
  type SourceBucket,
} from "./swap-destaque.ts";
import {
  backupDemotedDestaque,
  readPublicImagesForPosition,
  type BackupResult,
} from "./lib/swap-destaque-forensic.ts"; // #11573
import { checkGateUrlsAgainstPastEditions, formatPastEditionRepeat } from "./lib/gate-url-past-edition-check.ts"; // #14502
import { stripAprofundeHint } from "./lib/aprofunde-removal.ts"; // #14657
import { destaqueCropReviewStep, destaqueImageGenSteps } from "./lib/destaque-image-steps.ts"; // #14955, #14974
import {
  classifyPromotedHighlight,
  parseNegativeImpactFlag,
  unclassifiedWarning,
} from "./lib/negative-impact-classification.ts"; // #17636
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

export { removeUrlFromPoolBuckets }; // #9869 — vive no swap-destaque.ts desde o #9961

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SlotSwap {
  position: 1 | 2 | 3;
  url: string;
  title: string;
  /** #17636: `--d{N}-negative-impact sim|nao`; ausente = não classificado. */
  negativeImpact?: boolean;
}

export interface SwapDestaquesArgs {
  edition: string;
  editionDir: string;
  slots: SlotSwap[];
  drop: boolean;
  /** #9869: bucket que recebe o(s) rebaixado(s) (`--demote-to`). Default `radar`. */
  demoteTo: SourceBucket;
  dryRun: boolean;
  /** #14502: mantém a URL mesmo já publicada nos últimos 30 dias. */
  force?: boolean;
  /** #14502: override de `data/past-editions.md` (teste). */
  pastEditionsPath?: string;
}

/** #9869: buckets de pool aceitos por `--demote-to` (os mesmos do swap-destaque.ts). */
export const DEMOTE_BUCKETS: readonly SourceBucket[] = POOL_BUCKETS;

export interface SwapDestaquesResult {
  edition: string;
  dry_run: boolean;
  swapped: Array<{
    position: number;
    promoted: { url: string; title: string };
    demoted: { url: string; title: string; dropped: boolean; to_bucket?: SourceBucket };
  }>;
  modified: {
    rewritten: string[];
    deleted: string[];
  };
  /**
   * #11573: backup dos artefatos de cada posição trocada
   * (`_internal/_forensic/swap-...`; `dir: null` = nada a guardar).
   * Restaurar com `swap-destaque.ts --restore dN`.
   */
  backups?: Array<{ position: number } & BackupResult>;
  /** Avisos não-fatais — arquivo secundário divergente, placeholder não inserido, etc. */
  warnings: string[];
  next_steps: string[];
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/**
 * Bucket de origem de um highlight para o manifest do backup (#11573) —
 * `bucket` do wrapper, senão `article.category`, senão `null`. Mesma regra do
 * swap-destaque.ts (#11529).
 *
 * @pure
 */
export function highlightSourceBucket(h: unknown): string | null {
  const x = (h ?? {}) as { bucket?: unknown; article?: { category?: unknown } };
  if (typeof x.bucket === "string") return x.bucket;
  if (typeof x.article?.category === "string") return x.article.category;
  return null;
}

/** Highlight mínimo pra um item que não veio de nenhum bucket do pool. */
export function buildManualHighlight(
  url: string,
  title: string,
  position: number,
): Record<string, unknown> {
  return {
    rank: position,
    score: null,
    bucket: "manual",
    url,
    article: { url, title, title_options: [title], score: null },
  };
}

/**
 * Aplica os swaps em `data.highlights[]` IN PLACE. `slots` já validado sem
 * posições duplicadas pelo parser de CLI, mas a função revalida (chamada
 * também direto em teste). O destaque substituído em cada slot vai para
 * `data[demoteTo][0]` (default `radar`; a menos que `drop`), NUNCA inferido
 * do bucket original do highlight (não é rastreável de forma confiável — ver
 * docstring do arquivo). #9869: antes de inserir, remove dos buckets de pool
 * (`DEMOTE_BUCKETS`) qualquer cópia da mesma URL — o item fica em UM bucket só.
 */
export function swapManualInApprovedJson(
  data: Record<string, unknown>,
  slots: SlotSwap[],
  drop: boolean,
  demoteTo: SourceBucket = "radar",
): {
  ok: true;
  demoted: Array<{ position: number; url: string; title: string }>;
} | { ok: false; reason: string } {
  const highlights = data.highlights as Record<string, unknown>[] | undefined;
  if (!Array.isArray(highlights)) {
    return { ok: false, reason: "highlights[] ausente ou inválido no JSON" };
  }

  for (const s of slots) {
    if (s.position < 1 || s.position > highlights.length) {
      return {
        ok: false,
        reason: `posição d${s.position} fora de range (edição tem ${highlights.length} destaque(s))`,
      };
    }
  }
  const positions = slots.map((s) => s.position);
  if (new Set(positions).size !== positions.length) {
    return { ok: false, reason: "posições repetidas entre os slots pedidos" };
  }

  const existingUrls = new Set(highlights.map((h) => extractUrl(h)));
  const newUrls = new Set<string>();
  for (const s of slots) {
    if (!s.url) {
      return { ok: false, reason: `slot d${s.position}: --url vazia` };
    }
    if (!s.title) {
      return { ok: false, reason: `slot d${s.position}: --title vazio` };
    }
    if (existingUrls.has(s.url)) {
      return { ok: false, reason: `a URL já é destaque nesta edição: ${s.url}` };
    }
    if (newUrls.has(s.url)) {
      return { ok: false, reason: `a mesma URL foi pedida em mais de um slot: ${s.url}` };
    }
    newUrls.add(s.url);
  }

  const demoted: Array<{ position: number; url: string; title: string }> = [];
  for (const s of slots) {
    const idx = s.position - 1;
    const demotedItem = highlights[idx];
    demoted.push({
      position: s.position,
      url: extractUrl(demotedItem),
      title: extractTitle(demotedItem),
    });
    highlights[idx] = buildManualHighlight(s.url, s.title, s.position);
    classifyPromotedHighlight(highlights[idx], s.negativeImpact); // #17636
    removeUrlFromPoolBuckets(data, extractUrl(demotedItem)); // #9869; #9990: também no --drop
    if (!drop) {
      const target = (data[demoteTo] as Record<string, unknown>[] | undefined) ?? [];
      data[demoteTo] = [toBucketItem(demotedItem, demoteTo), ...target]; // #9381 + #9601: item de pool é flat
    }
  }
  data.highlights = highlights;

  return { ok: true, demoted };
}

// #9869: `removeUrlFromPoolBuckets` mudou pro swap-destaque.ts no #9961 (o
// swap de item do pool tinha o mesmo bug) — re-exportado acima.

/**
 * `next_steps` impressos após a troca, em ORDEM de execução. #9149: o 1º é o
 * refresh de fontes do #9102 (sem ele o writer-destaque escreve só do título
 * e o fact-checker lê o manifest do destaque ANTIGO); o recarimbo do hash
 * social vem DEPOIS do splice do `03-social.md`, nunca antes.
 */
export function buildSwapNextSteps(editionDir: string, slots: SlotSwap[]): string[] {
  const ds = slots.map((s) => `d${s.position}`).join(", ");
  const dir = editionDir.replace(/\/+$/, "");
  return [
    `Re-baixar a fonte dos destaques novos (${ds}) e invalidar o manifest do fact-check: npx tsx scripts/refresh-destaque-sources.ts --edition-dir ${dir} --pool-sources — rodar UMA vez, antes dos writer-destaque (#9102); o --pool-sources baixa também o texto do item que desceu ao pool (#13884).`,
    ...slots.map(
      (s) =>
        `Escrever DESTAQUE ${s.position} em 02-reviewed.md (writer-destaque, item: "${s.title}", source_text_path = path da entrada de sources com destaque === ${s.position} no stdout do refresh)${stripAprofundeHint(dir, s.position)}`,
    ),
    `social-writer + social-curto em escopo reduzido (${ds}), gravando _internal/03-social.tmp.md e _internal/03-curto.tmp.md; splice em 03-social.md (## d{N} e ## d{N}-cards em # Social, #12094) com npx tsx scripts/splice-social-sections.ts --edition-dir ${dir} --destaque ${slots.map((s) => `d${s.position}`).join(",")} (remove os comentários HTML como o merge do Stage 2, #13431)`,
    `Só DEPOIS do splice: recarimbar o hash social — npx tsx scripts/refresh-social-hash.ts --edition-dir ${dir} (até lá o social-hash-fresh do Stage 4 acusa de propósito, #9149)`,
    ...slots.flatMap((s) => destaqueImageGenSteps(dir, s.position)), // #14955: 2:1 + nativa 4:5 + card
    // #14981: crop ANTES do carrossel/upload — regen por estilo precisa subir a arte nova, não a rejeitada.
    destaqueCropReviewStep(dir, slots.map((s) => s.position)), // #14974: um passo só, cobre todos os slots
    `Gerar os cards do carrossel das posições novas: npx tsx scripts/gen-carousel-cards.ts --edition-dir ${dir}`,
    // #12946: D1 trocado em edição sem vídeo — marcar antes do upload, senão o convite volta.
    ...[d1NoVideoSwapStep(dir, slots.some((s) => s.position === 1))].filter((x): x is string => x !== null),
    ...uploadImagesNextSteps(dir), // #12692: --mode newsletter e --mode social, nessa ordem
    `fact-checker completo antes do gate (destaques novos, sem checagem prévia)`,
    `npx tsx scripts/check-invariants.ts --edition-dir ${dir} --stage 4`,
  ];
}

// ---------------------------------------------------------------------------
// CLI arg parsing
// ---------------------------------------------------------------------------

export function parseSwapDestaquesArgs(argv: string[]): SwapDestaquesArgs {
  const args: Record<string, string> = {};
  let dryRun = false;
  let drop = false;
  let force = false;

  // #17698: `--dry-run=1` não casa com o teste abaixo e a troca seria gravada.
  if (refuseDryRunValue(argv, "swap-destaques")) process.exit(2);

  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (argv[i] === "--drop") {
      drop = true;
      continue;
    }
    if (argv[i] === "--force") {
      force = true; // #14502
      continue;
    }
    const eq = argv[i].indexOf("=");
    if (argv[i].startsWith("--") && eq !== -1) {
      args[argv[i].slice(2, eq)] = argv[i].slice(eq + 1);
    } else if (argv[i].startsWith("--") && i + 1 < argv.length) {
      args[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }

  if (!args.edition) {
    console.error("Erro: --edition AAMMDD é obrigatório");
    console.error(
      "Uso: swap-destaques.ts --edition AAMMDD --d1-url <url> --d1-title <title> " +
        "[--d2-url <url> --d2-title <title>] [--d3-url <url> --d3-title <title>] [--d{N}-negative-impact sim|nao] " +
        "[--demote-to <bucket>] [--drop] [--force] [--dry-run]",
    );
    process.exit(2);
  }

  const slots: SlotSwap[] = [];
  for (const position of [1, 2, 3] as const) {
    const url = args[`d${position}-url`];
    const title = args[`d${position}-title`];
    const flag = `--d${position}-negative-impact`;
    let negativeImpact: boolean | undefined;
    try {
      // flag sem valor (último argumento) não entra em `args`: recusar em vez de ignorar.
      const present = argv.some((a) => a === flag || a.startsWith(`${flag}=`));
      negativeImpact = parseNegativeImpactFlag(present ? (args[flag.slice(2)] ?? "") : undefined, flag);
      if (present && !url) throw new Error(`${flag} sem --d${position}-url`);
    } catch (e) {
      console.error(`Erro: ${(e as Error).message}`);
      process.exit(2);
    }
    if (!url && !title) continue;
    if (!url || !title) {
      console.error(
        `Erro: --d${position}-url e --d${position}-title precisam vir juntos (recebido só ${url ? "url" : "title"})`,
      );
      process.exit(2);
    }
    slots.push({ position, url, title, ...(negativeImpact !== undefined ? { negativeImpact } : {}) });
  }

  if (slots.length === 0) {
    console.error("Erro: pelo menos um par --d{N}-url/--d{N}-title é obrigatório");
    process.exit(2);
  }

  // #3491: mesmo default de swap-destaque.ts — resolveEditionDir acha o dir
  // real (flat ou nested); --edition-dir é o override cru de path completo.
  const editionsRootDir = args["editions-dir"]
    ? resolve(args["editions-dir"])
    : resolve(ROOT, "data", "editions");
  const editionDir =
    args["edition-dir"] ?? resolveEditionDir(editionsRootDir, args.edition);

  // #9869: --demote-to bucket (opcional, default radar)
  let demoteTo: SourceBucket = "radar";
  if (args["demote-to"] !== undefined) {
    if (!DEMOTE_BUCKETS.includes(args["demote-to"] as SourceBucket)) {
      console.error(`Erro: --demote-to "${args["demote-to"]}" inválido. Válidos: ${DEMOTE_BUCKETS.join(", ")}`);
      process.exit(2);
    }
    if (drop) {
      console.error("Erro: --demote-to e --drop são mutuamente exclusivos");
      process.exit(2);
    }
    demoteTo = args["demote-to"] as SourceBucket;
  }

  return {
    edition: args.edition,
    editionDir,
    slots,
    drop,
    demoteTo,
    dryRun,
    ...(force ? { force } : {}),
    ...(args["past-editions"] ? { pastEditionsPath: args["past-editions"] } : {}),
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function jsonContent(data: unknown): string {
  return JSON.stringify(data, null, 2) + "\n";
}

function main(): void {
  const { edition, editionDir, slots, drop, demoteTo, dryRun, force, pastEditionsPath } = parseSwapDestaquesArgs(
    expandFileArgs(process.argv.slice(2), ["d1-url", "d2-url", "d3-url", "d1-title", "d2-title", "d3-title"]),
  );

  if (!existsSync(editionDir)) {
    console.error(`Edition dir não encontrado: ${editionDir}`);
    process.exit(1);
  }
  const internalDir = resolve(editionDir, "_internal");
  const approvedPath = resolve(internalDir, "01-approved.json");
  const approvedCappedPath = resolve(internalDir, "01-approved-capped.json");

  if (!existsSync(approvedPath)) {
    console.error(`Erro: ${approvedPath} não encontrado`);
    process.exit(1);
  }

  let approvedData: Record<string, unknown>;
  try {
    approvedData = readJson(approvedPath);
  } catch (e) {
    console.error(`Erro ao parsear ${approvedPath}: ${(e as Error).message}`);
    process.exit(1);
  }

  // Pré-condição validada ANTES de qualquer mutação (mesma disciplina do
  // swap-destaque.ts) — se qualquer slot for inválido, nada é escrito.
  const projected = JSON.parse(JSON.stringify(approvedData));
  const dryCheck = swapManualInApprovedJson(
    projected,
    slots,
    drop,
    demoteTo,
  );
  if (!dryCheck.ok) {
    console.error(`Erro: ${dryCheck.reason}`);
    process.exit(1);
  }

  // #14502: URL nova já publicada na janela de dedup recusa sem --force.
  const pastRepeatWarnings: string[] = [];
  for (const r of checkGateUrlsAgainstPastEditions(slots.map((s) => s.url), editionDir, pastEditionsPath)) {
    if (!force) {
      console.error(`Erro: ${formatPastEditionRepeat(r, false)}`);
      process.exit(1);
    }
    pastRepeatWarnings.push(formatPastEditionRepeat(r, true));
    console.error(`AVISO: ${pastRepeatWarnings[pastRepeatWarnings.length - 1]}`);
  }

  const result: SwapDestaquesResult = {
    edition,
    dry_run: dryRun,
    swapped: slots.map((s, i) => ({
      position: s.position,
      promoted: { url: s.url, title: s.title },
      demoted: {
        url: dryCheck.demoted[i].url,
        title: dryCheck.demoted[i].title,
        dropped: drop,
        ...(drop ? {} : { to_bucket: demoteTo }),
      },
    })),
    modified: { rewritten: [], deleted: [] },
    warnings: [
      ...pastRepeatWarnings, // #14502
      ...slots.filter((s) => s.negativeImpact === undefined).map((s) => unclassifiedWarning(s.position, s.title)), // #17636
    ],
    next_steps: [],
  };

  // #14539: mesmos tetos do resto do pipeline (capRadar #1629, total #9785),
  // medidos no 01-approved-capped.json projetado — nunca no 01-approved.json
  // (`projected` acima), que é o pool antes dos caps.
  let cappedForCheck: Record<string, unknown> | null = null;
  let cappedReadNote: string | undefined;
  if (existsSync(approvedCappedPath)) {
    try {
      cappedForCheck = readJson(approvedCappedPath);
    } catch (e) {
      cappedReadNote = `01-approved-capped.json ilegível (${(e as Error).message}) — contagens do pool não conferidas (#14539).`;
    }
  }
  const capCheck = cappedReadNote
    ? { warnings: [] as string[], note: cappedReadNote }
    : swapCappedCountWarnings(
        cappedForCheck,
        (capped) => Array.isArray(capped.highlights) && swapManualInApprovedJson(capped, slots, drop, demoteTo).ok,
      );
  if (capCheck.note) console.error(`swap-destaques: ${capCheck.note}`);
  for (const warning of capCheck.warnings) {
    console.error(`AVISO: ${warning}`);
    result.warnings.push(warning);
  }

  if (dryRun) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  recordUndoOnExit(editionDir, "swap-destaques"); // #17637

  // #11573: highlights originais das posições trocadas (o swap abaixo os
  // substitui IN PLACE) — o bucket de origem vai pro manifest do backup.
  const originalHighlights = Array.isArray(approvedData.highlights)
    ? [...(approvedData.highlights as unknown[])]
    : [];

  // 1. 01-approved.json
  const swapResult = swapManualInApprovedJson(approvedData, slots, drop, demoteTo);
  if (!swapResult.ok) {
    console.error(`Erro ao aplicar swap em 01-approved.json: ${swapResult.reason}`);
    process.exit(1);
  }
  // #9173: as escritas de conteúdo (approved, capped, 02-reviewed.md) são
  // acumuladas e gravadas num LOTE verificado (writeFilesVerified — irmão do
  // stageAndWriteVerified do reorder-destaques) antes de apagar imagens/prompts.
  const pendingWrites: VerifiedWrite[] = [{ path: approvedPath, content: jsonContent(approvedData) }];

  // 2. 01-approved-capped.json (mesmo swap, arquivo separado)
  if (existsSync(approvedCappedPath)) {
    let cappedData: Record<string, unknown>;
    try {
      cappedData = readJson(approvedCappedPath);
    } catch (e) {
      const w = `${approvedCappedPath} ilegível (${(e as Error).message}), não sincronizado.`;
      console.error(`AVISO: ${w}`);
      result.warnings.push(w);
      cappedData = {};
    }
    if (Array.isArray(cappedData.highlights)) {
      const cappedSwap = swapManualInApprovedJson(cappedData, slots, drop, demoteTo);
      if (cappedSwap.ok) {
        pendingWrites.push({ path: approvedCappedPath, content: jsonContent(cappedData) });
      } else {
        const w = `01-approved-capped.json não sincronizado (${cappedSwap.reason}) — possível divergência entre os 2 arquivos.`;
        console.error(`AVISO: ${w}`);
        result.warnings.push(w);
      }
    }
  }

  // #10100: `--drop` declara os descartes em `_internal/stage4-dropped-items.json`
  // (mesmo lote verificado) — o invariante `approved-item-removed` (#8121)
  // reconhece o registro e não acusa o drop legítimo.
  if (drop) {
    const droppedPath = stage4DroppedItemsPath(editionDir);
    const droppedAt = new Date().toISOString();
    pendingWrites.push({
      path: droppedPath,
      content: appendStage4DroppedItems(
        existsSync(droppedPath) ? readFileSync(droppedPath, "utf8") : null,
        swapResult.demoted
          .filter((d) => d.url)
          .map((d) => ({
            url: d.url,
            title: d.title,
            position: d.position,
            source: "swap-destaques" as const,
            dropped_at: droppedAt,
          })),
      ),
    });
  }

  // .social-source-hash.json — NÃO regravado aqui (#9149). Ver docstring
  // do arquivo, "O que NÃO faz": recarimbar agora desligaria o guard do #1413 com o
  // 03-social.md ainda descrevendo o destaque antigo; o recarimbo está em
  // next_steps, logo depois do splice do social.

  // 3. 02-reviewed.md — placeholder por slot. removeDestaqueBlockFromMd
  // (swap-destaque.ts) falha SILENCIOSO — devolve o md intocado + console.error
  // quando não acha o bloco DESTAQUE da posição pedida — então cada slot é
  // checado individualmente (mesmo padrão que swap-destaque.ts já usa no seu
  // próprio main(): `if (updatedMd !== md)`) em vez de assumir sucesso e
  // marcar o arquivo como reescrito incondicionalmente.
  const mdPath = resolve(editionDir, "02-reviewed.md");
  if (existsSync(mdPath)) {
    let md = readFileSync(mdPath, "utf8");
    let mdChanged = false;
    for (const s of slots) {
      const updated = removeDestaqueBlockFromMd(md, s.position, s.title, s.url);
      if (updated !== md) {
        md = updated;
        mdChanged = true;
      } else {
        result.warnings.push(
          `02-reviewed.md: bloco DESTAQUE ${s.position} não encontrado — placeholder NÃO inserido, texto antigo permanece.`,
        );
      }
    }
    if (mdChanged) {
      pendingWrites.push({ path: mdPath, content: md });
    }
  }

  // #11573: guarda as entradas públicas das posições ANTES de o lote abaixo
  // gravar o cache invalidado — vão para o manifest do backup de cada posição.
  const demotedPublicImages = new Map(
    slots.map((s) => [s.position, readPublicImagesForPosition(editionDir, s.position)] as const),
  );

  // 3b. 06-public-images.json (#11252): as URLs públicas das posições trocadas
  // apontam pra arte do destaque ANTIGO. Sem remover as chaves, um upload
  // rodado antes da imagem nova existir (spec optional pula arquivo ausente e
  // MANTÉM o cache) deixava o e-mail sair com a imagem de outro assunto.
  const publicPlan = planPublicImagesInvalidation(editionDir, slots.map((s) => s.position));
  if (publicPlan.content !== undefined) {
    pendingWrites.push({ path: publicPlan.path, content: publicPlan.content });
    result.warnings.push(publicImagesInvalidatedWarning(publicPlan.removedKeys));
  } else if (publicPlan.error) {
    const w = `06-public-images.json ilegível (${publicPlan.error}) — chaves das posições trocadas NÃO removidas; conferir à mão antes do upload (#11252).`;
    console.error(`AVISO: ${w}`);
    result.warnings.push(w);
  }

  writeFilesVerified(pendingWrites, "swap-destaques");
  for (const w of pendingWrites) result.modified.rewritten.push(w.path);

  // 4. Imagens e prompts/rascunho antigos por slot — MOVIDOS para
  // _internal/_forensic/ com manifest, nunca apagados (#11573, mesmo backup
  // do swap-destaque.ts #11529): se o editor trouxer o item de volta,
  // `swap-destaque.ts --restore dN` devolve tudo.
  result.backups = [];
  for (const s of slots) {
    const demoted = swapResult.demoted.find((d) => d.position === s.position);
    const backup = backupDemotedDestaque({
      editionDir,
      position: s.position,
      url: demoted?.url ?? "",
      title: demoted?.title ?? "",
      sourceBucket: highlightSourceBucket(originalHighlights[s.position - 1]),
      demotedTo: drop ? null : demoteTo,
      publicImages: demotedPublicImages.get(s.position) ?? {},
    });
    result.backups.push({ position: s.position, ...backup });
    // Compatibilidade: modified.deleted mantém os nomes sem o prefixo `_internal/`.
    for (const f of backup.files) result.modified.deleted.push(f.replace(/^_internal\//, ""));
  }

  // 5. Zera o estado do plano de Noite Estrelada das posições trocadas
  // (#10335, mesmo passo do swap-destaque.ts): cada posição recebe outro item
  // e imagem nova; um `pending` vivo da imagem antiga faria o plano seguinte
  // tratar a imagem nova como a regenerada e levar o destaque a `exhausted`.
  const estilo = updateEstiloRegenStateFile(
    internalDir,
    (d) => clearEstiloRegenDestaques(d, slots.map((s) => `d${s.position}`)),
    false,
    (path, content) => writeFilesVerified([{ path, content }], "swap-destaques"),
  );
  if (estilo.rewritten) result.modified.rewritten.push(estilo.rewritten);
  if (estilo.warning) {
    console.error(`AVISO: ${estilo.warning}`);
    result.warnings.push(estilo.warning);
  }

  // 6. Tira a exceção "manter a arte" das posições trocadas (#11213, mesmo
  // passo do swap-destaque.ts): era das histórias substituídas e, mantida,
  // congelaria a arte NOVA assim que gerada.
  const keepArt = updateCarouselKeepArtFile(
    editionDir,
    (k) => clearCarouselKeepArt(k, slots.map((s) => `d${s.position}`)),
    false,
    (path, content) => writeFilesVerified([{ path, content }], "swap-destaques"),
    `swap trocou a história de ${slots.map((s) => `d${s.position}`).join(", ")} (remover essas chaves)`,
  );
  if (keepArt.rewritten) result.modified.rewritten.push(keepArt.rewritten);
  if (keepArt.warning) {
    console.error(`AVISO: ${keepArt.warning}`);
    result.warnings.push(keepArt.warning);
  }

  // 7. D1 trocado: zera whatsappUrl/metaDescriptionSuggestion capturados no
  // §4c.1b/§4c.1c (#12589) — derivavam do D1 antigo e o gate mostraria o
  // link de compartilhamento da notícia que saiu.
  if (slots.some((s) => s.position === 1)) {
    const d1Capture = invalidateStage4D1Capture(editionDir);
    if (d1Capture.rewritten) result.modified.rewritten.push(d1Capture.rewritten);
    if (d1Capture.message) result.warnings.push(d1Capture.message);
  }

  result.next_steps = buildSwapNextSteps(editionDir, slots);

  console.log(JSON.stringify(result, null, 2));
  console.error(
    [
      "",
      `✓ swap-destaques concluído (edição ${edition})`,
      ...result.swapped.map(
        (s) =>
          `  d${s.position}: "${s.promoted.title}" ← NOVO  |  "${s.demoted.title}" → ${s.demoted.dropped ? "DESCARTADO" : `${s.demoted.to_bucket}[0]`}`,
      ),
      ...(result.backups ?? [])
        .filter((b) => b.dir)
        .map(
          (b) =>
            `  Backup do d${b.position} substituído: ${b.dir} (voltando à posição: swap-destaque.ts --restore d${b.position}, #11573)`,
        ),
      ...(result.warnings.length > 0
        ? ["", "  Avisos:", ...result.warnings.map((w) => `    ⚠️  ${w}`)]
        : []),
      "",
      "  Próximos passos:",
      ...result.next_steps.map((n) => `    • ${n}`),
    ].join("\n"),
  );
}

if (isMainModule(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error("Fatal:", e);
    process.exit(2);
  }
}
