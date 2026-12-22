/**
 * find-current-edition.ts (#583)
 *
 * Detecta edições em curso para um stage da pipeline diar.ia.br. Usado pelas
 * skills `/diaria-{2,3,4,5}-*` quando o editor omite o argumento AAMMDD: se há
 * exatamente uma edição com o stage anterior aprovado e o output do stage
 * atual faltando, a skill assume essa edição em vez de perguntar.
 *
 * Critérios por stage (relativos a `data/editions/{AAMMDD}/`):
 *   - Stage 2: prereq `_internal/01-approved.json`; output esperado
 *       `_internal/.step-2-done.json` (sentinela — #7186: `02-reviewed.md` é
 *       escrito no MEIO do stage, não no fim; um crash entre a escrita dele e
 *       a passada da Clarice deixaria o arquivo de output final no disco com
 *       conteúdo incompleto, e o detector concluiria "stage concluído").
 *   - Stage 3: prereq `_internal/01-approved.json`; output esperado
 *       `_internal/.step-3-done.json` (sentinela — mesmo motivo do Stage 2,
 *       #7186: `04-d1-1x1.jpg` é só a 1ª das quatro imagens de destaque).
 *   - Stage 4 (Revisão, #1694): prereqs `02-reviewed.md`, `03-social.md` e
 *       `_internal/.step-3-done.json` (sentinela do Stage 3 — #7220: era
 *       `04-d1-1x1.jpg`, arquivo de conteúdo escrito no MEIO do Stage 3,
 *       mesma classe de falso-positivo do #7186); output esperado
 *       `_internal/.step-4-done.json`.
 *   - Stage 5 (Publicação, #1694): prereq `_internal/.step-4-done.json`;
 *       output esperado `_internal/06-social-published.json` (escrito após social
 *       dispatch; 05-published.json é escrito mid-stage e causaria falso-done se
 *       social falhasse — #1694 finding 3).
 *
 * "Em curso" = todos os prereqs presentes, o prereq mais recente tem no máximo
 * 7 dias, E ao menos um output ausente.
 *
 * CLI:
 *   npx tsx scripts/lib/find-current-edition.ts --stage 2
 *   → {"stage":2,"candidates":["260505","260506"]}
 * Com zero candidatos, o stderr ganha uma linha `[aviso]` com "possível
 * defasagem de sync do Drive" (`SYNC_LAG_PHRASE`) e a idade do arquivo mais recente da edição
 * (#11729, `describeNoCandidates`).
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { parseArgsSimple as parseArgs, isMainModule } from "./cli-args.ts";
import { describeSentinelAbsence } from "./sentinel-absence-hint.ts";
import { explainDataPathUnavailable } from "./data-dir-probe.mjs";

export type Stage = 2 | 3 | 4 | 5 | 6;

interface StageRequirements {
  /** Files that must exist for this stage to be ready to run. */
  prereq: string[];
  /** Files that signal this stage's output is complete. */
  output: string[];
}

const STAGE_REQUIREMENTS: Record<Stage, StageRequirements> = {
  2: {
    prereq: ["_internal/01-approved.json"],
    // #7186: sentinela, não `02-reviewed.md` (conteúdo escrito no MEIO do
    // stage, antes da passada da Clarice — ver docstring do módulo).
    output: ["_internal/.step-2-done.json"],
  },
  3: {
    prereq: ["_internal/01-approved.json"],
    // #7186: sentinela, não `04-d1-1x1.jpg` (só a 1ª de quatro imagens —
    // ver docstring do módulo).
    output: ["_internal/.step-3-done.json"],
  },
  4: {
    // Stage 4 = Revisão editorial assistida (#1694)
    // #6731: 02-reviewed.md/03-social.md são artefatos do STAGE 2 — sem um
    // sinal do Stage 3 (imagens) no prereq, o detector marcava "gate 4 em
    // progresso" (e disparava notificação de "Gate pendente") assim que o
    // Stage 2 terminava, edições inteiras antes do Stage 3 sequer rodar.
    // #7220: o sinal do Stage 3 usado aqui era "04-d1-1x1.jpg" — a 1ª de
    // quatro imagens de destaque, escrita no MEIO do Stage 3. Se o Stage 3
    // morre logo após gerá-la (antes de d2/d3), o prereq batia igual, com o
    // Stage 3 genuinamente incompleto. Trocado pela sentinela
    // `.step-3-done.json` (#7186), a mesma usada como output do Stage 3 —
    // só existe quando o Stage 3 de fato terminou.
    prereq: ["02-reviewed.md", "03-social.md", "_internal/.step-3-done.json"],
    output: ["_internal/.step-4-done.json"],
  },
  5: {
    // Stage 5 = Publicação (#1694, was Stage 4 before the split)
    // Output marker is 06-social-published.json (written after social dispatch, end of Stage 5).
    // 05-published.json is written mid-stage (newsletter only) and would cause false-done
    // detection if social dispatch fails (#1694 finding 3).
    prereq: ["_internal/.step-4-done.json"],
    output: ["_internal/06-social-published.json"],
  },
  6: {
    // Stage 6 = Agendamento (#1694): gate humano + Schedule Beehiiv + auto-reporter.
    // prereq: .step-5-done.json (Stage 5 completed its dispatch).
    // output: .step-6-done.json (written after Schedule confirmed + auto-reporter done).
    // Guard: editions that have 05-published.json with scheduled_at OR status="published"
    //        are historical/complete — do NOT re-flag as Stage 6 in-progress.
    prereq: ["_internal/.step-5-done.json"],
    output: ["_internal/.step-6-done.json"],
  },
};

const EDITIONS_DIR = "data/editions";
const MAX_PREREQUISITE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const AAMMDD_RE = /^\d{6}$/;
const AAMM_RE = /^\d{4}$/;

/**
 * Enumera candidatos {aammdd → editionDirPath} olhando os DOIS layouts
 * possíveis (#2463): o FLAT legado `data/editions/{AAMMDD}/` (ainda em uso
 * até a migração real — step 3, gated — rodar) e o NESTED novo
 * `data/editions/{AAMM}/{AAMMDD}/` (o que `editionDir()` já produz a partir
 * deste PR). Coexistem no disco até a migração.
 *
 * Ordem de processamento (determinística, NÃO depende da ordem do
 * `readdirSync`): primeiro registra TODAS as entradas FLAT, depois processa
 * as NESTED por cima — nested sempre sobrescreve incondicionalmente. Isso
 * garante "nested vence em caso de conflito" (não deveria acontecer na
 * prática) independente de como o SO ordena a listagem do diretório.
 *
 * Exportado (não só de uso interno) para reuso futuro por outros scripts que
 * precisam enumerar edições em ambos os layouts (ex: reports/aggregators
 * hoje ainda fazem `readdirSync(editionsRoot()).filter(/^\d{6}$/)` direto —
 * candidatos a migrar pra este helper quando tocados).
 */
export function enumerateEditionDirs(editionsRoot: string): Map<string, string> {
  const found = new Map<string, string>();
  if (!existsSync(editionsRoot)) return found;

  const entries = readdirSync(editionsRoot);

  // Passo 1: registra todo layout FLAT primeiro.
  for (const entry of entries) {
    if (!AAMMDD_RE.test(entry)) continue;
    const entryPath = join(editionsRoot, entry);
    let isDir = false;
    try {
      isDir = statSync(entryPath).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;
    found.set(entry, entryPath);
  }

  // Passo 2: processa layout NESTED por cima — sempre sobrescreve (nested vence).
  for (const entry of entries) {
    if (!AAMM_RE.test(entry)) continue;
    const entryPath = join(editionsRoot, entry);
    let isDir = false;
    try {
      isDir = statSync(entryPath).isDirectory();
    } catch {
      continue;
    }
    if (!isDir) continue;

    let subEntries: string[];
    try {
      subEntries = readdirSync(entryPath);
    } catch {
      continue; // dir apagado/inacessível entre o statSync e o readdirSync — não deixa crashar todo o scan
    }

    for (const sub of subEntries) {
      if (!AAMMDD_RE.test(sub)) continue;
      // Sanidade: {AAMM} deve ser o prefixo de {AAMMDD}
      if (!sub.startsWith(entry)) continue;
      const subPath = join(entryPath, sub);
      let subIsDir = false;
      try {
        subIsDir = statSync(subPath).isDirectory();
      } catch {
        continue;
      }
      if (!subIsDir) continue;
      found.set(sub, subPath);
    }
  }

  return found;
}

export function findEditionsInProgress(
  stage: Stage,
  rootDir: string = process.cwd(),
): string[] {
  const editionsRoot = resolve(rootDir, EDITIONS_DIR);
  if (!existsSync(editionsRoot)) return [];

  const reqs = STAGE_REQUIREMENTS[stage];
  const candidates: string[] = [];

  const editionDirsByAammdd = enumerateEditionDirs(editionsRoot);

  for (const [entry, editionDir] of editionDirsByAammdd) {
    const prereqPaths = reqs.prereq.map((f) => join(editionDir, f));
    if (!prereqPaths.every((path) => existsSync(path))) continue;

    // Abandoned editions lack their output sentinel forever. Only treat an edition
    // as in progress while its most recently updated prerequisite is still recent.
    let newestPrereqMtimeMs = -Infinity;
    try {
      for (const path of prereqPaths) {
        newestPrereqMtimeMs = Math.max(newestPrereqMtimeMs, statSync(path).mtimeMs);
      }
    } catch {
      // A prerequisite may disappear between existsSync and statSync; skip it.
      continue;
    }
    if (Date.now() - newestPrereqMtimeMs > MAX_PREREQUISITE_AGE_MS) continue;

    const outputDone = reqs.output.every((f) => existsSync(join(editionDir, f)));
    if (outputDone) continue;

    // #1694 finding 2: guard against pre-#1694 editions being detected as Stage 4
    // in-progress. Pre-split editions have 05-published.json (already published) but
    // lack .step-4-done.json (the new Stage 4 sentinel). Without this guard, they would
    // be flagged as Stage 4 candidates and Stage 4 Revisão would re-run on a published edition.
    if (stage === 4 && existsSync(join(editionDir, "_internal", "05-published.json"))) {
      continue; // already fully published — treat as complete
    }

    // #1694: guard against historical editions (pre-Stage-6) being detected as Stage 6
    // in-progress. Pre-split editions with 05-published.json that already have
    // scheduled_at or status="published" are fully complete — Stage 6 sentinel
    // was not written for them (feature not yet deployed). Treat as done.
    if (stage === 6 && existsSync(join(editionDir, "_internal", "05-published.json"))) {
      try {
        const pub = JSON.parse(
          readFileSync(join(editionDir, "_internal", "05-published.json"), "utf8"),
        ) as { scheduled_at?: string; status?: string };
        if (pub.scheduled_at || pub.status === "published") {
          continue; // already fully completed — treat as done
        }
      } catch {
        // corrupted JSON — don't skip, let normal logic handle
      }
    }

    candidates.push(entry);
  }

  return candidates.sort();
}

/**
 * Zero candidatos para o stage (#11729): no `300`, o motivo mais comum é o
 * prereq (ex.: `.step-4-done.json` aprovado no Neo) ainda não ter chegado pelo
 * sync do Drive (#12837; era o OneDrive até a #12359), e não a etapa anterior
 * não ter rodado. Devolve a dica de "possível defasagem de sync do Drive"
 * com a idade do arquivo mais recente da edição mais nova ainda não concluída para este stage, ou `null`
 * se nenhuma edição desta máquina tem prereq faltando. Só lê o disco; nunca
 * lança. Sai no stderr do CLI — o stdout continua sendo só o JSON.
 */
export function describeNoCandidates(
  stage: Stage,
  rootDir: string = process.cwd(),
  nowMs: number = Date.now(),
): string | null {
  const editionsRoot = resolve(rootDir, EDITIONS_DIR);
  if (!existsSync(editionsRoot)) return null;
  const reqs = STAGE_REQUIREMENTS[stage];
  const byAammdd = enumerateEditionDirs(editionsRoot);
  const ordered = [...byAammdd.keys()].sort().reverse();
  for (const aammdd of ordered) {
    const editionDir = byAammdd.get(aammdd)!;
    if (reqs.output.every((f) => existsSync(join(editionDir, f)))) continue;
    const missing = reqs.prereq.filter((f) => !existsSync(join(editionDir, f)));
    if (missing.length === 0) continue;
    return (
      `Nenhuma edição em curso para o Stage ${stage} nesta máquina. ` +
      describeSentinelAbsence(editionDir, aammdd, missing, nowMs, rootDir)
    );
  }
  return null;
}

/**
 * Resolve o path RELATIVO real de uma edição a partir do AAMMDD (#3024).
 *
 * Usado por SKILL.md prose (`/diaria-2-escrita` a `/diaria-6-agendamento`)
 * pra nunca montar `data/editions/{AAMMDD}/...` à mão — a edição pode já
 * existir no disco em QUALQUER um dos 2 layouts (flat legado ou nested novo,
 * coexistindo até a migração real — step 3 do #2463, gated). Ordem:
 *   1. Se existir no disco (flat OU nested) → retorna esse path exato.
 *   2. Senão (edição ainda não criada por nenhum stage anterior) → retorna o
 *      path NESTED (default de `editionDir()`, o layout que qualquer novo
 *      write vai produzir a partir de #3023).
 *
 * Retorna path RELATIVO (ex: `data/editions/2604/260423`), com `/` mesmo
 * no Windows — consistente com o resto da CLI (aparece em prompts/bash).
 */
export function resolveEditionDir(
  editionsRootDir: string,
  aammdd: string,
): string {
  const found = enumerateEditionDirs(editionsRootDir);
  const onDisk = found.get(aammdd);
  if (onDisk) return onDisk;
  const aamm = aammdd.slice(0, 4);
  return join(editionsRootDir, aamm, aammdd);
}

/**
 * #13179: `path` (dentro de `{rootDir}/data/`) não existe porque `data/` não
 * resolve (link/junction pendente: Google Drive para desktop desmontado,
 * Google Drive fechado)? Devolve a mensagem que nomeia causa e ação; `null`
 * quando o caminho existe ou de fato não existe com `data/` saudável. Sem
 * isso o `--resolve` devolvia um path que o Stage 0 tentava criar (ENOENT
 * genérico) e o `--stage N` devolvia zero candidatos como se não houvesse
 * edição em curso.
 */
export function describeDataUnavailable(rootDir: string, path: string): string | null {
  const abs = resolve(rootDir, path);
  if (existsSync(abs)) return null;
  return explainDataPathUnavailable(rootDir, abs);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

/**
 * `--resolve <AAMMDD>` do CLI sem tocar em `process` (#14599): mesmo exit
 * code e mesmo stdout/stderr do `main()`, com `cwd` explícito. Os runners de
 * etapa chamam isto no mesmo processo (`scripts/lib/stage-run-inprocess.ts`)
 * em vez de subir um `node --import tsx` só para resolver o path.
 */
export function runResolveCli(
  aammdd: string,
  cwd: string,
): { code: number; stdout: string; stderr: string } {
  if (!AAMMDD_RE.test(aammdd)) {
    return { code: 1, stdout: "", stderr: "Uso: find-current-edition.ts --resolve <AAMMDD>\n" };
  }
  const editionsRootDir = resolve(cwd, EDITIONS_DIR);
  const unavailable = describeDataUnavailable(cwd, editionsRootDir);
  if (unavailable) {
    return { code: 1, stdout: "", stderr: `[erro] ${unavailable}\n` };
  }
  const dir = resolveEditionDir(editionsRootDir, aammdd);
  return { code: 0, stdout: relative(cwd, dir).replaceAll("\\", "/") + "\n", stderr: "" };
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));

  if (args["resolve"]) {
    const r = runResolveCli(args["resolve"], process.cwd());
    if (r.stdout) process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    if (r.code !== 0) process.exit(r.code);
    return;
  }

  const stageRaw = args["stage"];
  const stageNum = parseInt(stageRaw ?? "", 10);
  if (stageNum !== 2 && stageNum !== 3 && stageNum !== 4 && stageNum !== 5 && stageNum !== 6) {
    console.error("Uso: find-current-edition.ts --stage <2|3|4|5|6> | --resolve <AAMMDD>");
    process.exit(1);
  }
  const candidates = findEditionsInProgress(stageNum as Stage);
  process.stdout.write(JSON.stringify({ stage: stageNum, candidates }) + "\n");
  if (candidates.length === 0) {
    // #13179: zero candidatos com `data/` desmontado não é "nenhuma edição em
    // curso" — sai com erro e a causa, em vez do aviso de defasagem de sync.
    const unavailable = describeDataUnavailable(process.cwd(), EDITIONS_DIR);
    if (unavailable) {
      console.error(`[erro] ${unavailable}`);
      process.exitCode = 1;
      return;
    }
    const hint = describeNoCandidates(stageNum as Stage);
    if (hint) console.error(`[aviso] ${hint}`);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
