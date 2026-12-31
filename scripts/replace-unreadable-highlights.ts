#!/usr/bin/env tsx
/**
 * replace-unreadable-highlights.ts (#15131)
 *
 * Passo 0b da Etapa 2, logo depois de `refresh-destaque-sources.ts
 * --record-writer-inputs`: destaque cuja página não pôde ser baixada (403,
 * erro, casca de JS) ganha fonte equivalente, sai para o próximo candidato
 * legível, ou fica com aviso no gate (enviado pelo editor, ou sem candidato).
 * A regra é pura e mora em `lib/diaria/unreadable-highlight-fallback.ts`; aqui
 * ficam a troca nos dois approved e o re-download.
 *
 * Troca: o destaque ilegível sai da edição (`--drop` do `swap-destaque.ts`,
 * que também o tira dos buckets de pool, onde ele bloquearia o gate como item
 * de pool sem texto lido, #13884); o substituto entra na MESMA posição em
 * `01-approved.json` e `01-approved-capped.json` e sai do pool do capped. Depois
 * da troca as fontes são baixadas de novo (`refreshDestaqueSources`, com o
 * registro do writer) e a regra roda outra vez: o substituto também pode dar
 * 403. Teto de `MAX_ROUNDS` rodadas.
 *
 * Antes de fechar a escolha, o texto do candidato é lido (pool-sources ou
 * download) para o planner preterir quem repete o assunto de outro destaque
 * (#16253); até `MAX_CANDIDATE_FETCHES` downloads por execução.
 *
 * Roda antes dos writers: não há `02-reviewed.md`, texto, imagem nem social
 * para refazer.
 *
 * Saída (stdout, JSON): `{ changed, rounds, actions[], source_text_overrides,
 * sources?, notes[] }`. `source_text_overrides` = `{ "N": path }` da fonte
 * equivalente, para o `source_text_path` do writer-destaque N. `sources` só
 * vem quando houve troca (é a lista do último re-download, no formato do
 * `refresh-destaque-sources.ts`). `changed` sem `sources` = o re-download
 * falhou: as fontes dos slots trocados estão defasadas.
 *
 * Log: `_internal/02-unreadable-highlights.json` (`{ events[] }`, acumulado
 * entre execuções), lido pelo invariante `source-not-read` no gate 4.
 *
 * Uso:
 *   npx tsx scripts/replace-unreadable-highlights.ts --edition-dir data/editions/2612/261209/ [--dry-run]
 *
 * Exit: 0 sempre que leu os arquivos (inclusive sem nada a fazer); 1 erro de
 * args ou approved ausente/ilegível.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { runCli } from "./lib/cli-exit.ts";
import { readExistingManifest, type PrefetchedSource } from "./run-fact-checker.ts";
import { fetchSourceText } from "./fetch-source-text.ts";
import { readPoolSourceText } from "./lib/diaria/pool-sources.ts";
import { urlKey, readExtrasManifest } from "./lib/fact-check-extra-sources.ts";
import {
  UNREADABLE_HIGHLIGHTS_LOG,
  candidateKey,
  logEventKey,
  planUnreadableHighlightFallback,
  readUnreadableHighlightsLog,
  sameStoryNote,
  type UnreadableAction,
  type UnreadableLogEvent,
} from "./lib/diaria/unreadable-highlight-fallback.ts";
import {
  applySwapToCapped,
  findBucketIndexByUrl,
  removeUrlFromPoolBuckets,
  swapInApprovedJson,
  type SourceBucket,
} from "./swap-destaque.ts";
import { refreshDestaqueSources } from "./refresh-destaque-sources.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

/** Rodadas de troca + re-download (o substituto também pode falhar). */
export const MAX_ROUNDS = 3;

/** (#16253) Downloads de texto de candidato por execução; acima disso, compara só título/resumo/slug. */
export const MAX_CANDIDATE_FETCHES = 5;

export const REPLACED_REASON = "substituiu destaque com página não lida (#15131)";

type Rec = Record<string, unknown>;

export interface ReplaceResult {
  changed: boolean;
  rounds: number;
  actions: UnreadableAction[];
  source_text_overrides: Record<string, string>;
  sources?: PrefetchedSource[];
  notes: string[];
}

/**
 * Aplica UMA troca nos dois approved (muta os dois objetos, sem I/O). Devolve
 * aviso em vez de lançar quando o substituto não está no bucket do approved.
 */
export function applyReplacement(
  approved: Rec,
  capped: Rec,
  action: Extract<UnreadableAction, { action: "replaced" }>,
): { ok: boolean; warnings: string[] } {
  const warnings: string[] = [];
  const bucket = action.replacement.bucket as SourceBucket;
  const pos = action.destaque - 1;
  const idx = findBucketIndexByUrl(approved, bucket, action.replacement.url);
  if (idx < 0) {
    return { ok: false, warnings: [`substituto ${action.replacement.url} não está em ${bucket} do 01-approved.json — D${action.destaque} mantido`] };
  }
  const swap = swapInApprovedJson(approved, bucket, idx, pos, true);
  if (!swap.ok) return { ok: false, warnings: [`swap no 01-approved.json falhou: ${swap.reason}`] };
  const capRes = applySwapToCapped(capped, bucket, action.replacement.url, swap.promotedItem, action.replacement.title, pos, true);
  warnings.push(...capRes.warnings);
  // O capped não repete destaque no pool (apply-stage2-caps); o substituto saía de lá.
  removeUrlFromPoolBuckets(capped, action.replacement.url);
  for (const data of [approved, capped]) {
    const h = (data.highlights as Rec[] | undefined)?.[pos];
    if (h && typeof h === "object") h.reason = REPLACED_REASON;
  }
  return { ok: true, warnings };
}

function readJson(path: string): Rec {
  if (!existsSync(path)) throw new Error(`ausente: ${path}`);
  return JSON.parse(readFileSync(path, "utf8")) as Rec;
}

export async function replaceUnreadableHighlights(
  editionDir: string,
  opts: {
    dryRun?: boolean;
    fetchImpl?: typeof fetch;
    now?: () => Date;
    maxRounds?: number;
    refreshImpl?: typeof refreshDestaqueSources;
  } = {},
): Promise<ReplaceResult> {
  const internalDir = join(editionDir, "_internal");
  const sourcesDir = join(internalDir, "fact-check-sources");
  const approvedPath = join(internalDir, "01-approved.json");
  const cappedPath = join(internalDir, "01-approved-capped.json");
  const now = opts.now ?? (() => new Date());
  const maxRounds = opts.maxRounds ?? MAX_ROUNDS;

  const result: ReplaceResult = { changed: false, rounds: 0, actions: [], source_text_overrides: {}, notes: [] };
  const failedUrls = new Set<string>();
  let last: UnreadableAction[] = [];
  // #15248: substituto cuja troca falhou não é escolhido de novo.
  const excluded = new Set<string>();
  const swapErrors = new Map<number, string>();

  // #16253: o assunto do candidato pode só aparecer no corpo. Planeja, lê o
  // texto de quem foi escolhido e replaneja até a escolha não trazer URL nova.
  const candidateTexts = new Map<string, string>();
  let fetches = 0;
  const uncompared = new Set<string>();
  const planWithTexts = async (input: Parameters<typeof planUnreadableHighlightFallback>[0]): Promise<UnreadableAction[]> => {
    for (;;) {
      const plan = planUnreadableHighlightFallback({ ...input, candidateTexts });
      let grew = false;
      for (const a of plan) {
        if (a.action !== "replaced") continue;
        const key = urlKey(a.replacement.url);
        if (candidateTexts.has(key)) continue;
        let text = readPoolSourceText(internalDir, a.replacement.url)?.text;
        if (text === undefined) {
          if (fetches >= MAX_CANDIDATE_FETCHES) {
            if (!uncompared.has(key)) {
              uncompared.add(key);
              result.notes.push(`candidato comparado sem o texto (teto de ${MAX_CANDIDATE_FETCHES} downloads): ${a.replacement.url}`);
            }
            continue;
          }
          fetches++;
          const r = await fetchSourceText(a.replacement.url, opts.fetchImpl ?? fetch);
          if (!r.ok) result.notes.push(`texto do candidato não lido (${r.message}): ${a.replacement.url}`);
          text = (r.ok && r.text) || "";
        }
        candidateTexts.set(key, text);
        grew = true;
      }
      if (!grew) return plan;
    }
  };

  for (let round = 1; round <= maxRounds; round++) {
    const approved = readJson(approvedPath);
    const capped = readJson(cappedPath);
    result.rounds = round;
    last = await planWithTexts({
      capped,
      approved,
      manifest: readExistingManifest(sourcesDir) ?? [],
      extras: readExtrasManifest(sourcesDir),
      sourcesDir,
      failedUrls,
      failedSwaps: excluded,
    });
    const replacements = last.filter((a): a is Extract<UnreadableAction, { action: "replaced" }> => a.action === "replaced");
    if (opts.dryRun) {
      // Dry-run: a troca planejada é o próprio relatório (nada é gravado).
      result.actions.push(...replacements);
      break;
    }
    if (replacements.length === 0) break;

    // Só a troca aplicada entra no histórico (#15208). A que falhou (substituto
    // fora do bucket do 01-approved.json, swap recusado) vira `no_candidate`
    // na rodada: o slot segue com a URL ilegível e o gate 4 precisa avisar.
    let applied = 0;
    const failedSwaps = new Map<number, Extract<UnreadableAction, { action: "no_candidate" }>>();
    for (const r of replacements) {
      const res = applyReplacement(approved, capped, r);
      result.notes.push(...res.warnings);
      if (res.ok) {
        applied++;
        swapErrors.delete(r.destaque); // o erro era de outra URL do slot
        failedUrls.add(r.url);
        result.actions.push(r);
      } else {
        excluded.add(candidateKey(r.replacement.bucket, r.replacement.url));
        const detail = `troca por ${r.replacement.url} falhou (${res.warnings.join("; ") || "sem detalhe"})`;
        swapErrors.set(r.destaque, detail);
        failedSwaps.set(r.destaque, {
          action: "no_candidate",
          destaque: r.destaque,
          url: r.url,
          reason: `${r.reason}; ${detail}`,
          negative_required: r.replacement.negative_required,
        });
      }
    }
    if (failedSwaps.size > 0) {
      last = last.map((a) => (a.action === "replaced" ? (failedSwaps.get(a.destaque) ?? a) : a));
    }
    // Nada aplicado (nada a gravar): replaneja sem o excluído. Não gasta rodada do teto,
    // que conta trocas; termina porque `excluded` só cresce.
    if (applied === 0) {
      round--;
      continue;
    }
    writeFileSync(approvedPath, JSON.stringify(approved, null, 2) + "\n", "utf8");
    writeFileSync(cappedPath, JSON.stringify(capped, null, 2) + "\n", "utf8");
    result.changed = true;
    try {
      const refreshed = await (opts.refreshImpl ?? refreshDestaqueSources)(editionDir, {
        approvedPath: cappedPath,
        recordWriterInputs: true,
        fetchImpl: opts.fetchImpl,
      });
      result.sources = refreshed.sources;
    } catch (e) {
      // A troca já está gravada: sair sem JSON deixaria o runner com as fontes do destaque antigo.
      delete result.sources;
      result.notes.push(
        `re-download das fontes falhou depois da troca (${(e as Error).message}): rodar ` +
          `refresh-destaque-sources.ts --edition-dir ${editionDir} --approved ${cappedPath} --record-writer-inputs`,
      );
      break;
    }
    if (round === maxRounds) {
      // Última rodada já gastou: o que o re-download ainda acusar fica para o gate.
      last = (await planWithTexts({
        capped: readJson(cappedPath),
        approved: readJson(approvedPath),
        manifest: readExistingManifest(sourcesDir) ?? [],
        extras: readExtrasManifest(sourcesDir),
        sourcesDir,
        failedUrls,
        failedSwaps: excluded,
      })).map((a) =>
        a.action === "replaced"
          ? { action: "no_candidate" as const, destaque: a.destaque, url: a.url, reason: `${a.reason}; teto de ${maxRounds} trocas`, negative_required: a.replacement.negative_required }
          : a,
      );
    }
  }

  const finalNonReplace = last
    .filter((a) => a.action !== "replaced")
    .map((a) => {
      const detail = swapErrors.get(a.destaque);
      return a.action === "no_candidate" && detail && !a.reason.includes(detail) ? { ...a, reason: `${a.reason}; ${detail}` } : a;
    });
  result.actions.push(...finalNonReplace);
  for (const a of finalNonReplace) {
    if (a.action === "equivalent_source") result.source_text_overrides[String(a.destaque)] = a.equivalent_path;
  }
  for (const a of result.actions) {
    if (a.action === "replaced") {
      result.notes.push(`D${a.destaque}: "${a.title}" sem página lida (${a.reason}) → "${a.replacement.title}" (${a.replacement.bucket})`);
      if (a.same_story) result.notes.push(sameStoryNote(a.destaque, a.same_story));
    }
    else if (a.action === "equivalent_source") result.notes.push(`D${a.destaque}: página não lida (${a.reason}); writer usa a fonte equivalente ${a.equivalent_url}`);
    else if (a.action === "editor_submitted_kept") result.notes.push(`D${a.destaque}: enviado pelo editor, mantido sem a página lida (${a.reason})`);
    else result.notes.push(`D${a.destaque}: página não lida (${a.reason}) e nenhum candidato legível para trocar`);
  }

  if (!opts.dryRun && result.actions.length > 0) {
    const at = now().toISOString();
    const events: UnreadableLogEvent[] = readUnreadableHighlightsLog(internalDir);
    const seen = new Set(events.map(logEventKey));
    for (const a of result.actions) {
      if (seen.has(logEventKey(a))) continue;
      seen.add(logEventKey(a));
      events.push({ ...a, at });
    }
    writeFileSync(join(internalDir, UNREADABLE_HIGHLIGHTS_LOG), JSON.stringify({ events }, null, 2) + "\n", "utf8");
  }
  return result;
}

async function main(): Promise<number | void> {
  if (refuseDryRunValue(process.argv.slice(2), "replace-unreadable-highlights")) return 2; // #17711
  const { values: args, flags } = parseArgs(process.argv.slice(2));
  if (!args["edition-dir"]) {
    console.error("Uso: replace-unreadable-highlights.ts --edition-dir data/editions/AAMM/AAMMDD/ [--dry-run]");
    return 1;
  }
  let result: ReplaceResult;
  try {
    result = await replaceUnreadableHighlights(resolve(process.cwd(), args["edition-dir"]), { dryRun: flags.has("dry-run") });
  } catch (e) {
    console.error(`replace-unreadable-highlights: ${(e as Error).message}`);
    return 1;
  }
  for (const n of result.notes) console.error(`replace-unreadable-highlights: ${n}`);
  console.log(JSON.stringify(result, null, 2));
}

if (isMainModule(import.meta.url)) {
  runCli(main, { onError: (e) => console.error(`replace-unreadable-highlights: ${(e as Error).message}`) });
}
