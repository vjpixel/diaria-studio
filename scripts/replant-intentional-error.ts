#!/usr/bin/env tsx
/**
 * scripts/replant-intentional-error.ts (#10176, #10213)
 *
 * Stage 4: replanta o erro intencional quando o item que o carregava saiu do
 * `02-reviewed.md` no gate (poda, movimento, retirada pelo editor — edição
 * 261014). Antes isso era à mão em 3 lugares (`_internal/intentional-error.json`,
 * `data/intentional-errors.jsonl`, narrativa "Nessa edição, …" no MD) e
 * `propose-intentional-error-candidate.ts` podia devolver `candidate: null`.
 *
 * Fluxo: propõe o próximo candidato plantável do MD ATUAL (mesmo catálogo e
 * filtro de repetição do #9101 — a entry antiga desta edição não conta como
 * histórico) → troca a menção no MD → reescreve a linha "Nessa edição, …" →
 * valida `intentional-error-present-in-final` e `intentional-error-not-recent-repeat`
 * → grava MD + JSON + JSONL num lote verificado (`writeFilesVerified`, #9173).
 *
 * Garantias (#10213):
 *   - A validação roda sobre uma CÓPIA em diretório temporário do SO (fora de
 *     `data/`), nunca sobre os arquivos reais: `--dry-run` não toca em nada e
 *     um processo morto no meio não deixa estado intermediário pro Google Drive
 *     sincronizar.
 *   - Antes de gravar, relê `02-reviewed.md`; se mudou desde a leitura (save do
 *     editor pelo Studio na janela), aborta sem gravar (#495/#7401).
 *   - O JSONL é reescrito a partir do TEXTO CRU — só as linhas desta edição são
 *     trocadas; linhas corrompidas/sem `edition` são preservadas. JSONL que
 *     existe mas não pode ser lido aborta (nunca reescreve a partir de `[]`).
 *   - Se o `wrong_value` do erro ANTIGO ainda aparece no MD (item só movido),
 *     recusa: replantar deixaria a edição com dois erros e só um declarado.
 *     Ocorrência só FORA da seção declarada em `location` (#10234) também
 *     recusa (`old_error_maybe_moved` — mover RADAR → LANÇAMENTOS/USE MELHOR
 *     ou promover a destaque é rotina do editor), salvo quando o baseline
 *     pós-Stage 2 confiável mostra que a contagem de ocorrências CAIU (o item
 *     com o erro saiu; o que sobrou é menção legítima de outro item) ou com
 *     `--allow-elsewhere` explícito.
 *
 * Escolha do editor (#11553): `--entity <marca>` (ex. `Gemini`, ou a grafia
 * errada `Gemine`) e/ou `--section <SEÇÃO>` (ex. `RADAR`) restringem os
 * candidatos ao item/grafia escolhido em vez do 1º da ordem de preferência.
 * O filtro de repetição dos últimos 30 dias continua valendo: entidade vetada
 * pelo histórico não vira candidato, e o motivo sai em `no_candidate`.
 *
 * Plant manual (#14618): `--entity <Marca> --manual [--wrong <grafia>] [--kind ia|tecnologia]`
 * planta a marca escolhida mesmo fora do catálogo #5742 (ex.: Telegram, na
 * 261202, quando todas as marcas do catálogo estavam vetadas pelo histórico).
 * `--wrong` é obrigatório para marca fora do catálogo; para marca do catálogo,
 * o default é a 1ª grafia ainda não usada. `--kind` muda só a narrativa
 * ("marca de IA" × "marca de tecnologia"; default: o tipo do catálogo, ou
 * `tecnologia` fora dele). Grava os mesmos 3 lugares (MD com a dica "Nessa
 * edição, …", `_internal/intentional-error.json` e o JSONL) pelo mesmo lote
 * verificado, depois das mesmas validações (presença no final e repetição de
 * 30 dias) — o manual não fura o histórico, só o catálogo.
 *
 * Uso: npx tsx scripts/replant-intentional-error.ts --edition-dir data/editions/AAMMDD/ [--entity Marca] [--section SEÇÃO] [--manual [--wrong Grafia] [--kind ia|tecnologia]] [--jsonl path] [--dry-run] [--allow-elsewhere]
 * Stdout: JSON `{ action: "replanted"|"no_candidate"|"manual_invalid"|"invalid"|"old_error_still_present"|"old_error_maybe_moved"|"md_changed"|..., ... }`.
 * Exit: 0 = replantado (ou dry-run ok); 1 = sem candidato / validação falhou / recusa; 2 = uso inválido.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgsWithTrueDefault as parseArgs, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import {
  brandKindLabel,
  catalogEntryFor,
  listIntentionalErrorCandidates,
  type BrandKind,
  type IntentionalErrorCandidate,
} from "./lib/propose-intentional-error-candidate.ts";
import { findRecentRepeats } from "./lib/intentional-error-repeat.ts";
import {
  frontmatterToEntry,
  intentionalErrorJsonPath,
  loadIntentionalErrorJson,
  readIntentionalErrorsJsonlStrict,
  replaceEditionInJsonlRaw,
} from "./lib/intentional-errors.ts";
import { intentionalErrorsJsonlPathForEditionDir } from "./lib/intentional-error-repeat.ts";
import { plantIntentionalError } from "./lib/plant-intentional-error.ts";
import { checkIntentionalErrorNotRecentRepeat } from "./lib/intentional-error-repeat.ts";
import { checkIntentionalErrorPresentInFinal } from "./lib/invariant-checks/stage-4.ts";
import { writeFilesVerified, type VerifiedWrite } from "./lib/write-files-verified.ts";
import { assessStage2BaselineOnDisk, readSnapshots, STAGE2_BASELINE_LABEL } from "./lib/editor-request-snapshots.ts";
import type { IntentionalError, IntentionalErrorJson } from "./lib/intentional-errors.ts";
import { sectionKeyFromLocation, sectionTexts } from "./lib/intentional-error-sections.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

/** Linha da declaração corrente ("Nessa edição, …" — frase única até o 1º ponto final da linha). */
const CURRENT_NARRATIVE_LINE_RE = /^Nessa edição,.*$/m;

// Seções do MD e `sectionKeyFromLocation`: `scripts/lib/intentional-error-sections.ts` (#13105).
export { sectionKeyFromLocation };

/**
 * (#10270) Identidade dos itens que carregam `wrong`: chave (URL do item, ou a linha de
 * título) → seção. Item = bloco iniciado por linha `**[título](url)**`; só entram os que
 * contêm o termo. Permite ver um item MOVIDO de seção mesmo quando as contagens por seção
 * empatam (item movido + menção legítima podada na seção de destino).
 */
function carrierKeys(md: string, wrong: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [section, text] of sectionTexts(md)) {
    const items = text.split(/\n(?=\*\*\[)/);
    for (const item of items) {
      if (!/^\*\*\[/.test(item) || countWholeWord(item, wrong) === 0) continue;
      const url = item.match(/\]\((https?:[^)\s]+)\)/)?.[1];
      out.set(url ?? item.split("\n")[0].trim(), section || "(topo)");
    }
  }
  return out;
}

/** Regex de palavra inteira (sem flag `g`) pro `wrong_value`. */
function wholeWordRe(wrong: string, flags = "u"): RegExp {
  const esc = wrong.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${esc}(?![\\p{L}\\p{N}])`, flags);
}

/** Nº de ocorrências de `wrong` (palavra inteira) em `text`. */
export function countWholeWord(text: string, wrong: string): number {
  const w = wrong.trim();
  if (!w) return 0;
  return [...text.matchAll(wholeWordRe(w, "gu"))].length;
}

/**
 * (#10234) Contagem do `wrong_value` no `02-reviewed.md` do baseline pós-Stage 2
 * (`_internal/editor-request-snapshots/stage2-post-gate/`). `count: null`
 * quando o baseline não existe ou não é confiável (legado/capturado tarde —
 * pode já conter as edições do editor).
 */
export function baselineOccurrences(
  editionDir: string,
  wrong: string,
): { status: string; count: number | null; bySection: Map<string, number>; carriers: Map<string, string> } {
  const bySection = new Map<string, number>();
  const carriers = new Map<string, string>();
  const health = assessStage2BaselineOnDisk(editionDir);
  if (health.status !== "ok") return { status: health.status, count: null, bySection, carriers };
  const md = readSnapshots(editionDir, STAGE2_BASELINE_LABEL, ["02-reviewed.md"]).get("02-reviewed.md");
  if (md === undefined) return { status: "missing", count: null, bySection, carriers };
  for (const [k, text] of sectionTexts(md)) bySection.set(k || "(topo)", countWholeWord(text, wrong));
  return { status: "ok", count: countWholeWord(md, wrong), bySection, carriers: carrierKeys(md, wrong) };
}

/**
 * (#10234) O erro ANTIGO ainda está no texto? Antes era `md.includes(wrong)`,
 * que recusava por coincidência — o editor poda o item com "Sonnet" e outro
 * item cita "Claude Sonnet 5". Agora:
 *   - casamento por palavra inteira (não acha "Large 3" dentro de "Large 30");
 *   - quando `location` (ou `description`) aponta UMA seção ainda presente no
 *     MD, `present` só considera ocorrência DENTRO dela; ocorrência só em
 *     outra seção volta em `elsewhere` — o chamador (`main`) decide entre
 *     "item movido" (recusa) e "menção legítima" (contagem vs baseline, ou
 *     `--allow-elsewhere`).
 * Conservador quando não dá pra escopar: seção não resolvida, ou o header da
 * seção declarada sumiu do MD (item pode ter sido movido junto com a
 * reorganização) → qualquer ocorrência no texto inteiro conta.
 */
export function findOldErrorStillPresent(
  md: string,
  record: Pick<IntentionalErrorJson, "wrong_value" | "location" | "description">,
): { present: boolean; scope: string; elsewhere: string[] } {
  const wrong = (record.wrong_value ?? "").trim();
  if (!wrong) return { present: false, scope: "nenhum", elsewhere: [] };
  const re = wholeWordRe(wrong);
  if (!re.test(md)) return { present: false, scope: "texto inteiro", elsewhere: [] };
  const key = sectionKeyFromLocation(record.location) ?? sectionKeyFromLocation(record.description);
  const sections = sectionTexts(md);
  if (!key || !sections.has(key)) return { present: true, scope: "texto inteiro", elsewhere: [] };
  if (re.test(sections.get(key) ?? "")) return { present: true, scope: key, elsewhere: [] };
  const elsewhere = [...sections].filter(([, text]) => re.test(text)).map(([k]) => k || "(topo)");
  return { present: false, scope: key, elsewhere };
}

/** Normaliza pra comparar nome de marca/seção: caixa, acento e espaços. */
function norm(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * (#11553) O candidato bate com a escolha do editor? `entity` casa com o
 * `correct_value` ou o `wrong_value` (a marca certa ou a grafia errada);
 * `section` casa com o prefixo de `location` ("RADAR (menção a …)").
 * Filtro ausente = aceita.
 */
export function candidateMatchesChoice(
  c: Pick<IntentionalErrorJson, "correct_value" | "wrong_value" | "location">,
  choice: { entity?: string; section?: string },
): boolean {
  if (choice.entity) {
    const want = norm(choice.entity);
    if (norm(c.correct_value ?? "") !== want && norm(c.wrong_value ?? "") !== want) return false;
  }
  if (choice.section) {
    const loc = norm(c.location ?? "");
    const want = norm(choice.section);
    if (loc !== want && !loc.startsWith(`${want} (`)) return false;
  }
  return true;
}

/** Seções secundárias onde o plant manual procura a menção, na ordem do documento padrão. */
const MANUAL_SECTIONS = ["LANÇAMENTOS", "RADAR", "USE MELHOR", "VÍDEOS", "É IA?"] as const;

export interface ManualChoice {
  entity: string;
  wrong?: string;
  section?: string;
  kind?: BrandKind;
}

/**
 * (#14618) Candidatos do plant manual: a marca escolhida pelo editor, dentro
 * ou fora do catálogo #5742, uma tentativa por seção secundária (ou só a
 * `section` pedida). Devolve `{ error }` quando falta dado para montar o
 * candidato (grafia errada de marca fora do catálogo, seção desconhecida).
 */
export function buildManualCandidates(
  choice: ManualChoice,
  history: IntentionalError[] = [],
  edition = "",
): { candidates: IntentionalErrorCandidate[]; kind: BrandKind } | { error: string } {
  const entry = catalogEntryFor(choice.entity);
  const correct = entry?.correct ?? choice.entity.trim();
  const wrong =
    choice.wrong?.trim() ||
    entry?.wrongs.find(
      (w) => findRecentRepeats({ wrong_value: w }, history, edition, { windowDays: Infinity }).length === 0,
    );
  if (!wrong) {
    return {
      error: entry
        ? `todas as grafias erradas de "${correct}" no catálogo já foram usadas — passe --wrong <grafia>.`
        : `"${correct}" está fora do catálogo #5742 — passe --wrong <grafia errada> junto com --manual.`,
    };
  }
  if (norm(wrong) === norm(correct)) return { error: `--wrong ("${wrong}") é igual à marca ("${correct}").` };
  let sections: readonly string[] = MANUAL_SECTIONS;
  if (choice.section) {
    const hit = MANUAL_SECTIONS.find((s) => norm(s) === norm(choice.section!));
    if (!hit) return { error: `seção "${choice.section}" desconhecida — use uma de: ${MANUAL_SECTIONS.join(", ")}.` };
    sections = [hit];
  }
  const kind: BrandKind = choice.kind ?? entry?.kind ?? "tecnologia";
  const candidates = sections.map((sec) => ({
    description: `Uma ${brandKindLabel(kind)} muito conhecida do público da newsletter aparece com o nome grafado errado numa menção lateral do texto.`,
    location: `${sec} (menção a "${correct}")`,
    category: "ortografico" as const,
    correct_value: correct,
    wrong_value: wrong,
    reveal: `Na última edição, escrevi "${wrong}" onde o correto é "${correct}".`,
  }));
  return { candidates, kind };
}

function jsonRecordBody(record: IntentionalErrorJson): string {
  // Mesmo formato de `writeIntentionalErrorJson`.
  return JSON.stringify(record, null, 2) + "\n";
}

/**
 * (#10213) Valida o candidato numa cópia descartável em `os.tmpdir()` (fora de
 * `data/`), preservando o basename AAMMDD que o check de repetição exige.
 */
function validateInScratch(
  edition: string,
  newMd: string,
  record: IntentionalErrorJson,
  history: IntentionalError[],
): string[] {
  const root = mkdtempSync(join(tmpdir(), "replant-validate-"));
  try {
    const dir = join(root, edition);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), newMd, "utf8");
    writeFileSync(intentionalErrorJsonPath(dir), jsonRecordBody(record), "utf8");
    return [
      ...checkIntentionalErrorPresentInFinal(dir),
      ...checkIntentionalErrorNotRecentRepeat(dir, { history }),
    ]
      .filter((v) => v.severity === "error")
      .map((v) => v.message);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function main(argv: string[] = process.argv.slice(2)): number {
  if (refuseDryRunValue(argv, "replant-intentional-error")) return 2; // #17711
  const values = parseArgs(argv);
  const dryRun = values["dry-run"] === "true" || argv.includes("--dry-run");
  const allowElsewhere = values["allow-elsewhere"] === "true" || argv.includes("--allow-elsewhere");
  const editionDirArg = values["edition-dir"]?.replace(/[\\/]+$/, "");
  const choice = { entity: values["entity"]?.trim() || undefined, section: values["section"]?.trim() || undefined };
  const manual = values["manual"] === "true" || argv.includes("--manual");
  const kindArg = values["kind"]?.trim();
  const usage =
    "Uso: npx tsx scripts/replant-intentional-error.ts --edition-dir data/editions/AAMMDD/ [--entity Marca] [--section SEÇÃO] [--manual [--wrong Grafia] [--kind ia|tecnologia]] [--dry-run] [--allow-elsewhere]";
  if (!editionDirArg || editionDirArg === "true" || ["entity", "section", "jsonl", "wrong", "kind"].some((k) => values[k] === "true")) {
    console.error(usage);
    return 2;
  }
  // (#14618) --manual exige a marca; --wrong/--kind só fazem sentido com --manual.
  if ((manual && !choice.entity) || (!manual && (values["wrong"] || kindArg))) {
    console.error(`${usage}\n--manual exige --entity; --wrong e --kind só valem com --manual.`);
    return 2;
  }
  if (kindArg && kindArg !== "ia" && kindArg !== "tecnologia") {
    console.error(`${usage}\n--kind aceita só "ia" ou "tecnologia".`);
    return 2;
  }
  const editionDir = resolve(editionDirArg);
  const mdPath = join(editionDir, "02-reviewed.md");
  if (!existsSync(mdPath)) {
    console.error(`replant-intentional-error: ${mdPath} não existe`);
    return 2;
  }
  const jsonPath = intentionalErrorJsonPath(editionDir);
  const edition = basename(editionDir);
  const jsonlPath = values["jsonl"] ?? intentionalErrorsJsonlPathForEditionDir(editionDir);

  // (#10213) Leitura estrita: JSONL existente mas ilegível aborta em vez de virar `[]`
  // (histórico vazio desligaria o filtro de repetição e a reescrita apagaria o arquivo).
  let jsonlRaw: string | null = null;
  let history: IntentionalError[] = [];
  if (jsonlPath) {
    try {
      const read = readIntentionalErrorsJsonlStrict(jsonlPath);
      jsonlRaw = read.raw;
      history = read.entries;
      if (read.unparsedLines > 0) {
        console.error(
          `replant-intentional-error: ${read.unparsedLines} linha(s) de ${jsonlPath} não parseiam — ` +
            "ficam de fora do filtro de repetição, mas são preservadas na reescrita.",
        );
      }
    } catch (err) {
      console.log(JSON.stringify({ action: "jsonl_unreadable", jsonl: jsonlPath }));
      console.error(
        `replant-intentional-error: ${jsonlPath} existe mas não pôde ser lido (${(err as Error).message}) — ` +
          "abortando sem gravar nada (reescrever a partir de leitura vazia apagaria o histórico do concurso).",
      );
      return 1;
    }
  }

  const md = readFileSync(mdPath, "utf8");
  if (!CURRENT_NARRATIVE_LINE_RE.test(md)) {
    console.log(JSON.stringify({ action: "no_narrative_line" }));
    console.error(`replant-intentional-error: linha "Nessa edição, …" ausente em ${mdPath} — rode render-erro-intencional.ts antes.`);
    return 1;
  }

  // (#10213) Erro velho ainda no texto (item só movido, não removido) → replantar
  // deixaria a edição com dois erros e só o novo declarado.
  const prevRecord = loadIntentionalErrorJson(jsonPath);
  let elsewhereInfo: Record<string, unknown> | null = null;
  const oldWrong = (prevRecord?.wrong_value ?? "").trim();
  if (prevRecord && prevRecord.no_error !== true && oldWrong && !/^\{PREENCHER/i.test(oldWrong)) {
    // (#10234) Escopado à seção declarada em `location` — ver `findOldErrorStillPresent`.
    const old = findOldErrorStillPresent(md, prevRecord);
    if (old.present) {
      console.log(JSON.stringify({ action: "old_error_still_present", wrong_value: oldWrong, scope: old.scope }));
      console.error(
        `replant-intentional-error: o erro antigo ("${oldWrong}") ainda aparece em 02-reviewed.md (${old.scope}) — ` +
          "o item provavelmente só foi movido e não precisa de replantio. Se for mesmo replantar, corrija o erro antigo no texto antes.",
      );
      return 1;
    }
    if (old.elsewhere.length > 0) {
      // (#10234) Ocorrência só fora da seção declarada: pode ser o item com o erro
      // MOVIDO (RADAR → LANÇAMENTOS, promoção a destaque — rotina do editor), e aí
      // replantar deixaria dois erros com um só declarado. Só segue quando o
      // baseline confiável mostra que a contagem CAIU (o item com o erro saiu e o
      // que restou é menção de outro item) ou com override explícito.
      const currentCount = countWholeWord(md, oldWrong);
      const baseline = baselineOccurrences(editionDir, oldWrong);
      // (#10237) Total menor não basta: se o item do erro foi movido pra uma seção e OUTRO
      // item foi cortado, o total cai mas o erro antigo segue lá. Cada seção de `elsewhere`
      // precisa já ter tido >= as ocorrências de hoje no baseline (crescimento = movimento).
      const currentBySection = new Map<string, number>();
      for (const [k, text] of sectionTexts(md)) currentBySection.set(k || "(topo)", countWholeWord(text, oldWrong));
      const grewElsewhere = old.elsewhere.some(
        (k) => (currentBySection.get(k) ?? 0) > (baseline.bySection.get(k) ?? 0),
      );
      // (#10270) Contagem por seção empata se o item movido substituiu uma menção legítima
      // podada no destino: compara a identidade do item (URL) contra o baseline.
      const movedItem = [...carrierKeys(md, oldWrong)].some(([key, sec]) => {
        const was = baseline.carriers.get(key);
        return was !== undefined && was !== sec;
      });
      const countDropped = baseline.count !== null && baseline.count > currentCount && !grewElsewhere && !movedItem;
      elsewhereInfo = {
        wrong_value: oldWrong,
        scope: old.scope,
        elsewhere: old.elsewhere,
        current_count: currentCount,
        baseline_count: baseline.count,
        baseline_status: baseline.status,
        resolved_by: countDropped ? "baseline_count" : allowElsewhere ? "allow_elsewhere" : null,
      };
      if (!countDropped && !allowElsewhere) {
        console.log(JSON.stringify({ action: "old_error_maybe_moved", ...elsewhereInfo, override: "--allow-elsewhere" }));
        console.error(
          `replant-intentional-error: "${oldWrong}" não está mais em ${old.scope}, mas aparece em ${old.elsewhere.join(", ")} — ` +
            `o item com o erro pode ter sido só movido de seção (${currentCount} ocorrência(s) agora; baseline pós-Stage 2: ` +
            `${baseline.count ?? `indisponível (${baseline.status})`}). Nada gravado. Se for menção legítima de outro item, ` +
            "rode de novo com --allow-elsewhere.",
        );
        return 1;
      }
      console.error(
        `replant-intentional-error: "${oldWrong}" ainda aparece fora da seção declarada (${old.scope}) — em ${old.elsewhere.join(", ")}; ` +
          (countDropped
            ? `contagem caiu de ${baseline.count} (baseline pós-Stage 2) pra ${currentCount}: tratado como menção legítima (#10234).`
            : "tratado como menção legítima por --allow-elsewhere (#10234)."),
      );
    }
  }

  const tried: string[] = [];
  const invalid: string[] = [];
  const filtered = !!(choice.entity || choice.section);
  // (#14618) Plant manual: a marca do editor, dentro ou fora do catálogo.
  let manualKind: BrandKind | undefined;
  let candidates: Iterable<IntentionalErrorCandidate> = listIntentionalErrorCandidates(md, { history, edition });
  if (manual) {
    const built = buildManualCandidates(
      { entity: choice.entity!, wrong: values["wrong"], section: choice.section, kind: kindArg as BrandKind | undefined },
      history,
      edition,
    );
    if ("error" in built) {
      console.log(JSON.stringify({ action: "manual_invalid", choice, error: built.error }));
      console.error(`replant-intentional-error: ${built.error} Nada gravado.`);
      return 2;
    }
    candidates = built.candidates;
    manualKind = built.kind;
  }
  for (const c of candidates) {
    if (!manual && filtered && !candidateMatchesChoice(c, choice)) continue;
    tried.push(c.location);
    const planted = plantIntentionalError(md, c, manualKind);
    if (!planted) continue;
    const newMd = planted.md.replace(CURRENT_NARRATIVE_LINE_RE, () => planted.narrative);
    // Record só do candidato: campos do record antigo (reveal etc.) descreveriam o erro velho.
    const record: IntentionalErrorJson = { ...c };
    const violations = validateInScratch(edition, newMd, record, history);
    if (violations.length > 0) {
      invalid.push(...violations);
      continue;
    }
    if (dryRun) {
      console.log(JSON.stringify({ action: "replanted", dry_run: true, validated: true, manual, section: planted.section, candidate: c, old_error_elsewhere: elsewhereInfo }, null, 2));
      return 0;
    }

    // (#10213) Save do editor na janela entre a leitura e a escrita → não sobrescrever.
    if (readFileSync(mdPath, "utf8") !== md) {
      console.log(JSON.stringify({ action: "md_changed" }));
      console.error("replant-intentional-error: 02-reviewed.md mudou durante a execução (save do editor?) — nada gravado; rode de novo.");
      return 1;
    }

    const writes: VerifiedWrite[] = [
      { path: mdPath, content: newMd },
      { path: jsonPath, content: jsonRecordBody(record) },
    ];
    if (jsonlPath) {
      // Substitui TODA entry desta edição (qualquer `source`), preservando as demais linhas verbatim.
      writes.push({ path: jsonlPath, content: replaceEditionInJsonlRaw(jsonlRaw, edition, frontmatterToEntry(record, edition)) });
    } else {
      console.error("replant-intentional-error: JSONL não resolvido — data/intentional-errors.jsonl NÃO sincronizado.");
    }
    for (const w of writes) mkdirSync(dirname(w.path), { recursive: true });
    writeFilesVerified(writes, "replant-intentional-error");
    console.log(JSON.stringify({ action: "replanted", dry_run: false, manual, jsonl_synced: !!jsonlPath, section: planted.section, candidate: c, old_error_elsewhere: elsewhereInfo }, null, 2));
    return 0;
  }
  if (invalid.length > 0) {
    console.log(JSON.stringify({ action: "invalid", violations: invalid, tried }));
    return 1;
  }
  const manualHint = `--entity <Marca> --wrong <Grafia> --manual`;
  if (manual) {
    console.log(JSON.stringify({ action: "no_candidate", choice, manual: true, reason: "sem_mencao_plantavel", tried }));
    console.error(
      `replant-intentional-error: "${choice.entity}" não aparece fora de URL ${choice.section ? `na seção ${choice.section}` : "em nenhuma seção secundária"} do texto atual. Nada gravado.`,
    );
    return 1;
  }
  if (filtered) {
    // (#11553) Sem candidato com a escolha do editor: a marca não aparece numa seção
    // secundária, não está no catálogo #5742, ou o histórico a veta (últimos 30 dias /
    // grafia já usada). Nada gravado — nunca cai pra outro candidato sem a escolha.
    const available = [...listIntentionalErrorCandidates(md, { history, edition })].map((c) => c.location);
    const unfiltered = [...listIntentionalErrorCandidates(md, { edition })].filter((c) => candidateMatchesChoice(c, choice));
    const reason = unfiltered.length > 0 ? "vetado_pelo_historico" : "fora_do_catalogo_ou_sem_mencao";
    console.log(JSON.stringify({ action: "no_candidate", choice, reason, tried, available, manual_hint: manualHint }));
    console.error(
      `replant-intentional-error: nenhum candidato com ${JSON.stringify(choice)} — ` +
        (reason === "vetado_pelo_historico"
          ? "a escolha repete erro dos últimos 30 dias (ou grafia já usada) no data/intentional-errors.jsonl. "
          : "a marca não aparece numa seção secundária do texto atual ou não está no catálogo #5742. ") +
        `Disponíveis: ${available.join("; ") || "nenhum"}. Nada gravado. ` +
        `Para plantar uma marca/plataforma citada no texto fora do catálogo (ex.: Telegram), rode com ${manualHint} (#14618).`,
    );
    return 1;
  }
  console.log(JSON.stringify({ action: "no_candidate", tried, manual_hint: manualHint }));
  console.error(
    "replant-intentional-error: nenhuma menção plantável do catálogo #5742 em seção secundária — " +
      `escolha uma marca/plataforma citada numa seção secundária e rode com ${manualHint} (#14618), ` +
      "ou declare {\"no_error\": true} em _internal/intentional-error.json.",
  );
  return 1;
}

if (isMainModule(import.meta.url)) {
  process.exit(main());
}
