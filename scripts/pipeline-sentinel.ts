#!/usr/bin/env npx tsx
/**
 * pipeline-sentinel.ts (#780, #1330) — CLI wrapper para pipeline-state.ts.
 *
 * Subcomandos (step-level — gate approvals):
 *   write  --edition AAMMDD --step N --outputs "file1,file2" [--session-id ID]
 *          (grava `session_id` = `--session-id` ou `CLAUDE_CODE_SESSION_ID`, #14038)
 *   refresh-hashes --edition AAMMDD --step 4 --reason "ajuste editorial confirmado"
 *          [--bypass-reason "<falso-positivo conhecido>"]
 *          (preserva sessão/horário do gate; exige outputs presentes e sem conflitos editoriais;
 *          roda os invariantes `error` da Etapa 4 como o `write`, #14653)
 *   assert --edition AAMMDD --step N [--outputs "file1,file2"] [--sync-hint]
 *   exists --edition AAMMDD --step N
 *
 * Subcomandos (sub-step markers — invariantes intra-stage, #1330):
 *   write-marker  --edition AAMMDD --name <kebab-case> [--details '{"k":"v"}']
 *   assert-marker --edition AAMMDD --name <kebab-case>
 *
 * `--dir <path>` (opcional, #2795): sobrepõe o diretório default
 * `data/editions/{edition}` — usado por pipelines com outro layout (ex:
 * `/diaria-mensal` → `--dir data/monthly/{ciclo}`). `--edition` continua
 * obrigatório mesmo com `--dir` (vira label do editionId; auto-update de
 * stage-status é no-op fora do layout da diária). Ver `resolveEditionDir`.
 *
 * Exit codes para `assert`:
 *   0 — sentinel presente + todos os outputs existem (pass)
 *   1 — sentinel ausente (hard fail); com --outputs, só retorna 1 se algum
 *       output também estiver ausente (caso sem --outputs → sempre 1)
 *   2 — sentinel presente mas outputs ausentes (hard fail)
 *   3 — sentinel ausente MAS todos os arquivos em --outputs existem (legacy/migração — warn)
 *   4 — sentinel presente mas malformado (#14133): JSON ilegível, não-objeto,
 *       ou `outputs` ausente/não-array/com item não-string. Hard fail, e não
 *       é "stage não rodou": quem lê o exit não deve re-rodar o stage às cegas
 *
 * Exit codes para `assert-marker`:
 *   0 — marker presente (pass)
 *   1 — marker ausente (hard fail)
 *
 * Exit codes para `write` / `write-marker`:  0 = ok, 1 = erro
 * Exit codes para `exists`: 0 = presente, 1 = ausente
 *
 * Sentinel ausente pode ser defasagem de sync do Google Drive, não etapa não
 * aprovada (#11729): `exists` com sentinel ausente imprime no stderr uma dica
 * com a idade do arquivo mais recente da edição (`scripts/lib/
 * sentinel-absence-hint.ts`). Em `assert`, a mesma dica sai só com
 * `--sync-hint` (o `assert` também é o resume check do orchestrator, onde
 * sentinel ausente é o caso normal de "stage ainda não rodou"). Com
 * `--sync-hint`, o exit 2 (sentinel presente, outputs ausentes: sync parcial)
 * também imprime a dica. `find-current-edition.ts --stage N` sem candidatos e
 * o exit 4 do `stale-edition-guard.ts` mostram a mesma idade.
 *
 * `--wait-seconds N [--poll-seconds S]` em `assert` (#13851): enquanto o
 * sentinel não passar (ausente, ou presente com outputs ausentes), relê a cada
 * S segundos (default 30) por até N segundos antes de decidir o exit. É a
 * espera curta pelo sync do Drive na pré-condição da Etapa 5: na edição 261123
 * o gate 4 foi aprovado no `300` três minutos antes e o sentinel ainda não
 * tinha chegado ao Neo. Sem a flag, o `assert` decide na hora (resume check).
 *
 * `write` (#6009): antes de gravar o sentinel de um stage 1-6 no layout
 * padrão da diária (sem `--dir`, `--edition` AAMMDD), roda as regras de
 * `check-invariants --stage N` (via `checkStageInvariantsForWrite`) e recusa
 * o write (exit 1) se houver violação de `severity: "error"` — gate mecânico,
 * não depende do orchestrator lembrar de rodar o check antes. Passe
 * `--bypass-reason "<motivo>"` pra escrever mesmo assim (logado como warn,
 * sem bloquear) quando a violação for um falso-positivo conhecido.
 */

import { checkEditionSyncConflicts } from "./lib/invariant-checks/stage-4.ts";
import { recordFactCheckWarning, stage6FactCheckWarning } from "./lib/fact-check-presence.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs as parseCliArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { resolveEditionDir as resolveFindEditionDir } from "./lib/find-current-edition.ts";
import { getRulesForStage } from "./lib/invariant-checks/index.ts";
import type { InvariantViolation } from "./lib/invariant-checks/types.ts";
import {
  findWrongBackendNewsletterOutputs,
} from "./lib/newsletter-backend.ts";
import { captureStage2Baseline, type CaptureOutcome } from "./lib/editor-request-snapshots.ts";
import { captureStage1Records, type CaptureStage1Result } from "./lib/stage1-funnel.ts";
import { repeatJudgePending } from "./lib/stage1-repeat-pending.ts";
import { ensureHandoffClosed } from "./lib/session-handoff.ts";
import { ensureClariceGateWarnedOnSentinel } from "./lib/stage4-clarice-gate-banner.ts";
import type { RunLogEvent } from "./lib/run-log.ts";
import { describeSentinelAbsence } from "./lib/sentinel-absence-hint.ts";
import { currentSessionId } from "./lib/session-transcript.ts";
import {
  assertMarker,
  assertSentinel,
  readSentinel,
  resolveSentinelEndMs,
  sentinelExists,
  writeMarker,
  writeSentinel,
  refreshStage4Hashes,
  type AssertResult,
} from "./lib/pipeline-state.js";
import { editionUrlCandidates, normalizeForApprovedHash } from "./lib/stage5-freshness.ts";
import {
  applyUpdate,
  evaluateStageDoneGate,
  loadDoc,
  saveDoc,
  STAGES,
} from "./update-stage-status.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "pipeline-sentinel.ts"); // #17821

/**
 * #1563: when a stage sentinel is written, auto-update stage-status to mark
 * the stage as `done` if it was previously `running`. Orchestrator can forget
 * the explicit `update-stage-status --status done` call; the sentinel write
 * is the authoritative completion signal so we mirror it here.
 *
 * Best-effort: never throws. Returns `true` if stage-status was updated,
 * `false` if no-op (already done, no running row, no stage-status file, or
 * any internal error).
 */
export function autoUpdateStageStatusOnSentinel(
  editionDir: string,
  editionId: string,
  step: number,
  nowMs: number = Date.now(),
): boolean {
  if (!STAGES.includes(step as (typeof STAGES)[number])) return false;
  // Don't touch legacy editions (pre-#1216) that only have stage-status.md —
  // loadDoc fallback to parseStageStatus drops start/end/duration/cost/tokens,
  // and saveDoc would re-render the MD with empty columns.
  const jsonPath = resolve(editionDir, "_internal", "stage-status.json");
  if (!existsSync(jsonPath)) return false;
  try {
    const doc = loadDoc(editionDir, editionId);
    const row = doc.rows.find((r) => r.stage === step);
    // #2374: handle both "running" and "pending" — a stage interrupted before
    // the orchestrator called update-stage-status --status running stays "pending"
    // even though its sentinel is written. On resume, assert detects the sentinel
    // and skips the stage, but the status is never repaired. Treat pending+sentinel
    // the same as running+sentinel: transition to done using the sentinel's
    // completed_at as the end timestamp.
    if (!row || (row.status !== "running" && row.status !== "pending")) return false;
    // Same transition gates as the CLI (#1530 — Stage 4 needs report). If
    // we can't safely mark this stage done, leave it for the editor /
    // explicit update-stage-status call instead of silently flipping.
    const gate = evaluateStageDoneGate(editionDir, step);
    for (const w of gate.warnings) console.warn(`[pipeline-sentinel step ${step}] AVISO: ${w}`);
    if (gate.block !== null) {
      console.warn(`[pipeline-sentinel step ${step}] stage-status NÃO marcado done: ${gate.block}`);
      return false;
    }
    const nowIso = new Date(nowMs).toISOString();
    // #2439 Item 3: guard NaN para row.start — `new Date(malformed).getTime()` retorna
    // NaN, que propagaria para duration_ms silenciosamente. Usar o mesmo padrão de
    // resolveSentinelEndMs: checar isNaN, cair para undefined (preserva row.duration_ms
    // existente) com warn para que o problema fique visível nos logs.
    let durationMs: number | undefined;
    if (row.start) {
      const startMs = new Date(row.start).getTime();
      if (Number.isNaN(startMs)) {
        console.warn(
          `[autoUpdateStageStatusOnSentinel step ${step}] row.start malformado="${row.start}" — durationMs não calculado`,
        );
        durationMs = typeof row.duration_ms === "number" ? row.duration_ms : undefined;
      } else {
        durationMs = nowMs - startMs;
      }
    } else {
      durationMs = typeof row.duration_ms === "number" ? row.duration_ms : undefined;
    }
    const updated = applyUpdate(doc, {
      stage: step,
      status: "done",
      end: nowIso,
      duration_ms: durationMs,
    });
    saveDoc(editionDir, updated);
    return true;
  } catch {
    return false;
  }
}

/**
 * Data de corte do mecanismo de sentinel (#1216, commit `8b10346a`,
 * 2026-05-13) — edições CRIADAS a partir desta data sempre tiveram o
 * mecanismo disponível, então nunca deveriam cair no fallback
 * "legacy/migração" de `assert` (exit 3, warn-only). Esse fallback existe
 * só pra edições anteriores ao #1216, que nunca chegaram a ter
 * `.step-N-done.json`; uma edição recente que caia nele é sinal de stage
 * rodado FORA do playbook (dispatch direto de subagentes em vez de
 * `/diaria-N-*`), não de legado — e deveria falhar de verdade em vez de só
 * logar warn (#5678).
 */
export const SENTINEL_MECHANISM_CUTOFF_AAMMDD = "260513";

/** Pure: parseia `AAMMDD` pra `Date` local (meia-noite). `null` se inválido. */
function parseAammdd(s: string): Date | null {
  if (!/^\d{6}$/.test(s)) return null;
  const yy = Number(s.slice(0, 2));
  const mm = Number(s.slice(2, 4));
  const dd = Number(s.slice(4, 6));
  const year = 2000 + yy;
  const d = new Date(year, mm - 1, dd);
  // Reconfirma componentes — rejeita datas inválidas tipo 260231 (31/fev)
  // que o construtor de Date rola silenciosamente pro mês seguinte.
  if (d.getFullYear() !== year || d.getMonth() !== mm - 1 || d.getDate() !== dd) return null;
  return d;
}

/**
 * Pure (#5678): `true` quando `editionId` (AAMMDD) é anterior à data de
 * corte do mecanismo de sentinel — só nesse caso o fallback legado de
 * `assert` deve fazer warn em vez de falhar de verdade. `editionId`
 * malformado (não bate o formato AAMMDD) é tratado como NÃO-legado
 * (retorna `false`) — fail-safe: um id que não parseia não deveria herdar
 * silenciosamente o comportamento mais permissivo.
 */
export function isLegacySentinelEdition(
  editionId: string,
  cutoff: string = SENTINEL_MECHANISM_CUTOFF_AAMMDD,
): boolean {
  const editionDate = parseAammdd(editionId);
  const cutoffDate = parseAammdd(cutoff);
  if (!editionDate || !cutoffDate) return false;
  return editionDate.getTime() < cutoffDate.getTime();
}

/**
 * #2795: resolve o diretório alvo do sentinel. Comportamento DEFAULT inalterado
 * (compat com a diária): resolve `data/editions/{edition}`. Quando `--dir` é
 * passado explicitamente, usa esse path (relativo a `cwd`) em vez do layout
 * `data/editions/` — permite reusar a mesma infra de sentinel/checkpoint
 * (`.step-N-done.json`) para outros pipelines com layout de diretório
 * diferente, ex: `/diaria-mensal` (#2795), cujos outputs vivem em
 * `data/monthly/{ciclo}/`, não `data/editions/{AAMMDD}/`.
 *
 * `--edition` continua obrigatório mesmo com `--dir` — vira só o `editionId`
 * usado como label pro auto-update de stage-status (no-op fora do layout da
 * diária: `autoUpdateStageStatusOnSentinel` exige `_internal/stage-status.json`
 * no dir, ausente em outros pipelines — ver guard no topo da função).
 */
export function resolveEditionDir(
  args: { edition?: string; dir?: string },
  cwd: string = process.cwd(),
): string {
  if (args.dir) return resolve(cwd, args.dir);
  // #3024: resolve o path REAL da edição (flat legado OU nested novo, #2463)
  // em vez de montar `data/editions/{edition}` à mão — hardcode flat quebraria
  // pra qualquer edição criada após o cutover de editionDir() pro layout nested.
  const editionsDirAbs = resolve(cwd, "data", "editions");
  return resolveFindEditionDir(editionsDirAbs, args.edition ?? "");
}

/**
 * #6009: gate mecânico pré-`write` — recusa gravar o sentinel de conclusão
 * de um stage (1-6, layout AAMMDD da diária) se `check-invariants --stage N`
 * reportar violação de `severity: "error"`.
 *
 * Fecha a lacuna que permitiu o sentinel do Stage 2 ser gravado como "done"
 * numa execução caótica multi-máquina (edição 260824) com `humanizer-ran`
 * falhando pra newsletter E social — o texto nunca passou pelo humanizador,
 * mas o sentinel foi escrito assim mesmo. Até este fix, `check-invariants
 * --stage 2` só rodava como PROSA no playbook do orchestrator (§2d de
 * `orchestrator-stage-2.md`) — um passo que uma sessão LLM pode pular sob
 * colisão/retry/resume sem nenhum ponto de execução determinístico
 * impedindo o `write` seguinte. Este helper roda as mesmas regras
 * (`getRulesForStage`, o registry que `check-invariants.ts` consulta) direto
 * no processo do `write`, então pular o passo do playbook não basta mais
 * pra produzir um sentinel inválido.
 *
 * Escopo deliberadamente restrito ao layout padrão da diária — pipelines com
 * `--dir` custom (ex: `/diaria-mensal`, `data/monthly/{ciclo}`) e edições com
 * `editionId` fora do formato AAMMDD de 6 dígitos NÃO são cobertos: o
 * registry de invariantes assume a estrutura de arquivos da diária
 * (`02-reviewed.md`, `03-social.md`, ...), que não existe nesses layouts —
 * rodar as mesmas regras ali produziria falso-positivo garantido em vez de
 * sinal útil. Mesmo padrão de restrição já usado no fallback legado do
 * `assert` (ver `editionIsAammdd` mais abaixo).
 *
 * **Anti-deadlock (2 filtros, achado no self-review deste PR):** o `write`
 * roda ANTES do sentinel do próprio stage existir — é literalmente o que
 * está prestes a criá-lo. Rodar o registry completo sem cuidado produziria
 * um deadlock onde o stage nunca conseguiria se auto-declarar concluído:
 *   1. `getRulesForStage(step, { phase: "pre-dispatch" })` exclui regras
 *      `postDispatchOnly` (ex: Stage 5 `stage-usage-captured`, que só pode
 *      passar DEPOIS que este mesmo `write` já rodou e `capture-stage-usage.ts`
 *      já populou `stage-status.json` — checar isso ANTES seria
 *      falso-positivo garantido, mesmo comportamento que motivou o `--phase
 *      pre-dispatch` original do #4516).
 *   2. Filtro explícito de qualquer regra `step-${step}-sentinel-exists` —
 *      cobre o caso do Stage 6 (`checkStep6Sentinel`, que verifica
 *      `.step-6-done.json`), que **não** está marcada `postDispatchOnly`
 *      (só o filtro 1 não bastaria) mas é old-testamente self-referencial:
 *      checar a existência do sentinel que este `write` está prestes a criar
 *      sempre falharia. Regras `step-N-sentinel-exists` para um stage
 *      ANTERIOR (ex: Stage 6 checando `.step-5-done.json`) continuam rodando
 *      normalmente — essas são legítimas (aquele sentinel já deveria existir).
 *
 * Pure o suficiente para teste direto: recebe `editionDir` já resolvido e
 * devolve o resultado sem tocar em stdout/stderr/process.exit — quem chama
 * decide como reportar.
 */
export function checkStageInvariantsForWrite(
  editionDir: string,
  step: number,
): { passed: boolean; errors: InvariantViolation[] } {
  if (!Number.isInteger(step) || step < 0 || step > 6) {
    return { passed: true, errors: [] };
  }
  const selfSentinelRuleId = `step-${step}-sentinel-exists`;
  const rules = getRulesForStage(step as 0 | 1 | 2 | 3 | 4 | 5 | 6, {
    phase: "pre-dispatch",
  }).filter((rule) => rule.id !== selfSentinelRuleId);
  const errors: InvariantViolation[] = [];
  for (const rule of rules) {
    for (const v of rule.run(editionDir)) {
      if (v.severity === "error") errors.push(v);
    }
  }
  return { passed: errors.length === 0, errors };
}

/**
 * #7963: gate mecânico pré-`write` — recusa gravar o sentinel dos Stages 5 e
 * 6 (os únicos cujos outputs citam um artefato de newsletter específico de
 * backend) se `outputs` contiver o artefato do backend OPOSTO ao ativo em
 * `platform.config.json`.
 *
 * Diferente de `checkStageInvariantsForWrite` (que roda regras que checam o
 * DISCO), este guard checa a própria STRING passada em `--outputs` — pega o
 * erro de "lista de outputs errada" mesmo quando o artefato certo também
 * existe em disco (o `check-invariants` de Stage 5 não reprovaria isso,
 * porque ele valida arquivos existentes, não o `--outputs` do sentinel).
 *
 * Sem bypass: ao contrário de `checkStageInvariantsForWrite`, não existe
 * cenário legítimo de falso-positivo aqui — um backend nunca escreve o
 * artefato do outro, então citar o artefato errado é sempre um erro de
 * contabilidade, nunca uma checagem desatualizada.
 *
 * Pure: recebe os `outputs` já parseados + o backend resolvido; quem chama
 * decide como reportar (nenhum `console.error`/`process.exit` aqui).
 */
export function checkBackendOutputsForWrite(
  step: number,
  outputs: string[],
): { passed: boolean; wrongOutputs: string[] } {
  if (step !== 5 && step !== 6) {
    return { passed: true, wrongOutputs: [] };
  }
  const wrongOutputs = findWrongBackendNewsletterOutputs(outputs);
  return { passed: wrongOutputs.length === 0, wrongOutputs };
}

/**
 * #14653: `refresh-hashes --step 4` com os mesmos gates do `write`.
 *
 * 1. Conflito de sync na pasta da edição recusa sempre.
 * 2. Com `runInvariants` (layout da diária, mesma restrição do `write`), os
 *    invariantes `error` da Etapa 4 rodam antes de recarimbar: sem isso, um
 *    swap pós-`sim` deixava placeholder/título provisório no `02-reviewed.md`
 *    e o `refresh-hashes` (ação sugerida para `diverged` na Etapa 5) aprovava
 *    o texto que o gate mecânico do #6009 barraria. `bypassReason` espelha o
 *    `--bypass-reason` do `write` e fica gravado em `hash_refresh`.
 * 3. O hash do `03-social.md` é gravado com a URL da edição revertida a
 *    `{edition_url}`, a forma que a freshness da Etapa 5 espera.
 *
 * Lança em toda recusa; devolve as violações ignoradas por bypass.
 * `checkInvariants` é injetável para teste.
 */
export function runRefreshHashes(
  editionDir: string,
  opts: {
    reason: string;
    runInvariants: boolean;
    bypassReason?: string;
    checkInvariants?: (editionDir: string, step: number) => { passed: boolean; errors: InvariantViolation[] };
  },
): { bypassed: InvariantViolation[] } {
  const conflicts = checkEditionSyncConflicts(editionDir);
  if (conflicts.length) throw new Error(conflicts.map((v) => v.message).join("\n"));
  let bypassed: InvariantViolation[] = [];
  const bypassReason = opts.bypassReason?.trim() || undefined;
  if (opts.runInvariants) {
    const result = (opts.checkInvariants ?? checkStageInvariantsForWrite)(editionDir, 4);
    if (!result.passed) {
      if (!bypassReason) {
        const lines = result.errors.map((v) => `  ❌ [${v.rule}/${v.source_issue}] ${v.message}`);
        throw new Error(
          `hashes do gate 4 NÃO atualizados — check-invariants --stage 4 reportou ${result.errors.length} violação(ões) de severity=error:\n` +
            `${lines.join("\n")}\n` +
            `Corrija as violações (ou re-rode a Etapa 4), ou passe --bypass-reason "<motivo>" se for um falso-positivo conhecido.`,
        );
      }
      bypassed = result.errors;
    }
  }
  const { urls, problem } = editionUrlCandidates(editionDir);
  if (problem) throw new Error(problem.message);
  refreshStage4Hashes(editionDir, opts.reason, {
    normalize: (rel, content) => normalizeForApprovedHash(rel, content, urls),
    ...(bypassed.length && bypassReason ? { bypassReason } : {}),
  });
  return { bypassed };
}

/**
 * #16738: imprime o aviso de checagem de fatos no fim das Etapas 4 e 6, com ou
 * sem gate. A Etapa 4 grava o veredito; a 6 repete. Nunca lança.
 */
export function printFactCheckWarning(editionDir: string, step: number): void {
  if (step !== 4 && step !== 6) return;
  try {
    const line = step === 4 ? recordFactCheckWarning(editionDir) : stage6FactCheckWarning(editionDir);
    if (line) console.log(line);
  } catch (e: unknown) {
    console.warn(`[warn] falha ao conferir a checagem de fatos (#16738): ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * #9356: no write do sentinel do Stage 2, grava o baseline `stage2-post-gate`
 * (saída da pipeline, antes de qualquer edição humana do Stage 4) — imutável:
 * reexecução/retomada é no-op. Só no layout da diária (`02-reviewed.md`
 * presente); o mensal usa o mesmo sentinel com outros arquivos. Nunca lança.
 */
export function captureEditorBaselineOnStage2Sentinel(editionDir: string): CaptureOutcome | "skipped" | "error" {
  try {
    if (!existsSync(resolve(editionDir, "02-reviewed.md"))) return "skipped";
    const outcome = captureStage2Baseline(editionDir, "pipeline-sentinel-step-2");
    if (outcome === "created") console.log(`baseline de correções do editor (stage2-post-gate) gravado (#9356)`);
    return outcome;
  } catch (e: unknown) {
    console.warn(`[warn] falha ao gravar baseline stage2-post-gate (#9356): ${e instanceof Error ? e.message : String(e)}`);
    return "error";
  }
}

/**
 * #9372: no write do sentinel do Stage 1 (que roda DEPOIS do gate 1 aplicado),
 * congela `01-approved.json` em `01-approved.gate1.json` e grava o manifesto
 * do funil `stage1-funnel.json` — os dois write-once. Só no layout da diária
 * (`_internal/01-categorized.json` presente). Nunca lança: falha aqui não
 * derruba o sentinel.
 */
export function captureStage1RecordsOnSentinel(editionDir: string, edition: string): CaptureStage1Result | "skipped" | "error" {
  try {
    if (!existsSync(resolve(editionDir, "_internal", "01-categorized.json"))) return "skipped";
    const result = captureStage1Records(editionDir, edition);
    if (result.gate1_snapshot === "created") console.log("snapshot do gate 1 (01-approved.gate1.json) gravado (#9372)");
    if (result.funnel_manifest === "created") console.log("manifesto do funil do Stage 1 (stage1-funnel.json) gravado (#9372)");
    return result;
  } catch (e: unknown) {
    console.warn(`[warn] falha ao gravar registros do Stage 1 (#9372): ${e instanceof Error ? e.message : String(e)}`);
    return "error";
  }
}

/**
 * #9374: no write do sentinel do Stage 4 (último passo da 1ª sessão), fecha
 * o handoff `_internal/session-1-handoff.json` — cria vazio+fechado se a
 * sessão não registrou nada. Sem isso, o Stage 6 (sessão nova) não distingue
 * "nada aconteceu" de "ninguém registrou" quando a prosa do §4e é pulada.
 * Idempotente; só no layout da diária (`02-reviewed.md`). Nunca lança.
 */
export function closeSessionHandoffOnStage4Sentinel(
  editionDir: string,
  edition: string,
): "closed" | "already-closed" | "skipped" | "error" {
  try {
    if (!existsSync(resolve(editionDir, "02-reviewed.md"))) return "skipped";
    const outcome = ensureHandoffClosed(editionDir, edition);
    if (outcome === "closed") console.log(`handoff da 1ª sessão fechado (#9374)`);
    return outcome;
  } catch (e: unknown) {
    console.warn(`[warn] falha ao fechar handoff da 1ª sessão (#9374): ${e instanceof Error ? e.message : String(e)}`);
    return "error";
  }
}

/**
 * #15170: no write do sentinel do Stage 4, grava o warn
 * `gate_clarice_unavailable` (`via: sentinel`) e imprime o banner quando a
 * Clarice não revisou a edição e nenhum caminho do gate (`check` da
 * apresentação, `record --via painel|auto_approve`) gravou o aviso. Fecha o
 * `--no-gates` em que a sessão pulou o `record` da prosa. Nunca lança.
 */
export function warnClariceOnStage4Sentinel(
  editionDir: string,
  edition: string,
  opts: { log?: (e: RunLogEvent) => unknown; out?: (s: string) => void } = {},
): ReturnType<typeof ensureClariceGateWarnedOnSentinel>["outcome"] {
  const r = ensureClariceGateWarnedOnSentinel(editionDir, { edition: /^\d{6}$/.test(edition) ? edition : null, log: opts.log });
  if (r.banner !== "") (opts.out ?? console.log)(r.banner);
  if (r.outcome === "log-failed" || r.outcome === "error") {
    console.warn(`[warn] aviso da Clarice no sentinel do Stage 4 não gravado no run-log (#15170): ${r.outcome}`);
  }
  return r.outcome;
}

export interface WaitForSentinelOptions {
  /** Janela total de espera em ms (0 = uma leitura só). */
  waitMs: number;
  /** Intervalo entre releituras em ms. */
  intervalMs: number;
  /** Injetável nos testes; default dorme de verdade (síncrono). */
  sleep?: (ms: number) => void;
  /** Injetável nos testes; default `Date.now`. */
  now?: () => number;
  /** Chamado antes de cada espera (para o log no stderr). */
  onWait?: (attempt: number, remainingMs: number, result: AssertResult) => void;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * #13851: relê o sentinel do `step` até ele passar ou a janela acabar.
 * Devolve o último `AssertResult` lido; quem chama decide o exit com ele,
 * do mesmo jeito que sem espera.
 */
export function waitForSentinel(
  editionDir: string,
  step: number,
  opts: WaitForSentinelOptions,
): AssertResult {
  const sleep = opts.sleep ?? sleepSync;
  const now = opts.now ?? Date.now;
  const deadline = now() + Math.max(0, opts.waitMs);
  const interval = Math.max(1, opts.intervalMs);
  let attempt = 1;
  let result = assertSentinel(editionDir, step);
  while (!result.ok) {
    const remaining = deadline - now();
    if (remaining <= 0) break;
    opts.onWait?.(attempt, remaining, result);
    sleep(Math.min(interval, remaining));
    attempt += 1;
    result = assertSentinel(editionDir, step);
  }
  return result;
}

/** Exit de erro de uso de `--wait-seconds`/`--poll-seconds` (EX_USAGE), distinto do 1 de sentinel ausente. */
export const WAIT_USAGE_EXIT = 64;

/** Motivo legível da releitura: `outputs_missing` lista os outputs que faltam. */
export function describeWaitReason(r: AssertResult): string {
  if (r.ok) return "ok";
  if (r.reason === "outputs_missing") return `outputs_missing (${r.missingOutputs.join(", ")})`;
  if (r.reason === "sentinel_malformed") return `sentinel_malformed (${r.detail})`;
  return r.reason;
}

/**
 * #14133: exit de `assert` para sentinel presente mas malformado, distinto do
 * 1 de "sentinel ausente" (que o resume check lê como "stage não rodou") e do
 * 2 de "outputs ausentes".
 */
export const SENTINEL_MALFORMED_EXIT = 4;

/** Mensagem do `[error]` de sentinel malformado (#14133). */
export function formatMalformedSentinelError(step: number, r: { path: string; detail: string }): string {
  return `[error] sentinel step ${step} presente mas inválido: ${r.path} — ${r.detail}. Não é "stage não rodou": o arquivo existe, mas não foi gravado pelo writeSentinel (pipeline-sentinel.ts write). Conferir o arquivo antes de re-rodar o stage.`;
}

/** Linha `[aguardando]` do stderr, antes de cada releitura. */
export function formatWaitLine(
  step: number,
  attempt: number,
  remainingMs: number,
  intervalMs: number,
  r: AssertResult,
): string {
  return `[aguardando] sentinel step ${step} ${describeWaitReason(r)} (leitura ${attempt}); relendo em até ${Math.ceil(Math.min(intervalMs, remainingMs) / 1000)} s, janela restante ${Math.ceil(remainingMs / 1000)} s (#13851: sync do Drive)`;
}

/** Lê `--wait-seconds`/`--poll-seconds`; `null` = flag ausente; lança em valor inválido. */
export function parseWaitArgs(values: Record<string, string>): { waitMs: number; intervalMs: number } | null {
  const raw = values["wait-seconds"];
  if (raw === undefined) return null;
  // `Number("")` é 0: valor em branco (`--wait-seconds=`) viraria "sem espera" em silêncio.
  const wait = raw.trim() === "" ? Number.NaN : Number(raw);
  if (!Number.isFinite(wait) || wait < 0) throw new Error(`--wait-seconds inválido: "${raw}"`);
  const rawPoll = values["poll-seconds"] ?? "30";
  const poll = rawPoll.trim() === "" ? Number.NaN : Number(rawPoll);
  if (!Number.isFinite(poll) || poll <= 0) throw new Error(`--poll-seconds inválido: "${rawPoll}"`);
  return { waitMs: wait * 1000, intervalMs: poll * 1000 };
}

/**
 * O CLI inteiro com `argv` (sem `node` e sem o script) e `cwd` explícitos
 * (#14599): os runners de etapa o rodam no mesmo processo
 * (`scripts/lib/stage-run-inprocess.ts`, via `runCliInProcess`) em vez de
 * subir um `node --import tsx` por chamada. Mesmo código do CLI: o `exit`
 * continua sendo `process.exit` e a saída continua sendo `console.*`.
 */
export function runSentinelCli(argv: string[], cwd: string): void {
  const [subcmd, ...rest] = argv;
  const parsedArgs = parseCliArgs(rest);
  const args = parsedArgs.values;

  if (!args.edition) {
    console.error("[error] --edition é obrigatório");
    process.exit(1);
  }

  const editionDir = resolveEditionDir(args, cwd);

  // Marker subcmds só precisam de --name. Step subcmds precisam de --step.
  const isMarkerCmd = subcmd === "write-marker" || subcmd === "assert-marker";

  if (!isMarkerCmd && !args.step) {
    console.error("[error] --step é obrigatório (use --name para sub-step markers)");
    process.exit(1);
  }

  if (isMarkerCmd && !args.name) {
    console.error("[error] --name é obrigatório para write-marker/assert-marker");
    process.exit(1);
  }

  const step = isMarkerCmd ? -1 : Number(args.step);

  if (!isMarkerCmd && (Number.isNaN(step) || step < 1)) {
    console.error(`[error] --step inválido: ${args.step}`);
    process.exit(1);
  }

  switch (subcmd) {
    case "refresh-hashes": {
      try {
        if (step !== 4) throw new Error("refresh-hashes aceita apenas --step 4");
        // #14653: invariantes da Etapa 4 com a mesma restrição de layout do `write`.
        const runInvariants = !args.dir && /^\d{6}$/.test(args.edition);
        const { bypassed } = runRefreshHashes(editionDir, {
          reason: args.reason ?? "",
          runInvariants,
          bypassReason: args["bypass-reason"],
        });
        if (bypassed.length) {
          console.warn(
            `[warn] hashes do gate 4 atualizados com --bypass-reason apesar de ${bypassed.length} violação(ões) de invariantes: "${args["bypass-reason"]}"`,
          );
        }
        console.log("hashes do gate 4 atualizados; sessão e horário originais preservados");
        if (runInvariants) printFactCheckWarning(editionDir, 4);
      } catch (e) {
        console.error(`[error] ${e instanceof Error ? e.message : String(e)}`);
        process.exit(1);
      }
      break;
    }
    case "write": {
      if (!args.outputs) {
        console.error("[error] --outputs é obrigatório para write");
        process.exit(1);
      }
      const outputs = args.outputs.split(",").map((s) => s.trim()).filter(Boolean);
      // #6009: gate mecânico — recusa escrever o sentinel se check-invariants
      // pro mesmo stage reportar violação de severity=error. Restrito ao
      // layout padrão da diária (sem --dir custom, editionId AAMMDD de 6
      // dígitos) — ver docstring de checkStageInvariantsForWrite.
      const editionIsAammdd = /^\d{6}$/.test(args.edition);
      // #18004: sem bypass — o conserto é rodar a fase, não há falso-positivo.
      if (step === 1 && repeatJudgePending(editionDir)) {
        console.error(
          `[error] sentinel step 1 NÃO escrito — há pares de repetição sem julgamento. Rode o agente dedup-judge ` +
            `com pairs_path=${editionDir}/_internal/01-repeat-pairs.json out_path=${editionDir}/_internal/01-repeat-verdicts.json ` +
            `e depois: npx tsx scripts/stage-1-run.ts --phase post-judge --edition ${args.edition} (#18004).`,
        );
        process.exit(1);
      }
      if (!args.dir && editionIsAammdd) {
        // #7963: gate SEM bypass — outputs citando o artefato legado da Beehiiv
        // é sempre um erro de contabilidade (ver docstring de
        // checkBackendOutputsForWrite), nunca um falso-positivo conhecido como
        // o check-invariants abaixo pode ser.
        if (step === 5 || step === 6) {
          const backendResult = checkBackendOutputsForWrite(step, outputs);
          if (!backendResult.passed) {
            console.error(
              `[error] sentinel step ${step} NÃO escrito — outputs cita artefato legado da Beehiiv: ` +
                `${backendResult.wrongOutputs.join(", ")}. ` +
                `O envio é só Kit e nunca escreve esse arquivo — corrija --outputs pra newsletter-kit-published.json (#7963).`,
            );
            process.exit(1);
          }
        }
        const invariantResult = checkStageInvariantsForWrite(editionDir, step);
        if (!invariantResult.passed) {
          if (args["bypass-reason"]) {
            console.warn(
              `[warn] sentinel step ${step} escrito com --bypass-reason apesar de ${invariantResult.errors.length} violação(ões) de invariantes: "${args["bypass-reason"]}"`,
            );
          } else {
            console.error(
              `[error] sentinel step ${step} NÃO escrito — check-invariants --stage ${step} reportou ${invariantResult.errors.length} violação(ões) de severity=error:`,
            );
            for (const v of invariantResult.errors) {
              console.error(`  ❌ [${v.rule}/${v.source_issue}] ${v.message}`);
            }
            console.error(
              `Corrija as violações acima e rode 'write' de novo, ou passe --bypass-reason "<motivo>" se for um falso-positivo conhecido (registrado no stderr acima para auditoria).`,
            );
            process.exit(1);
          }
        }
      }
      try {
        // #14038: a sessão que gravou o sentinel (o gate 4, no caso que
        // importa) fica registrada para o Passo 0 da Etapa 5 conferir que
        // roda numa sessão nova. `--session-id` sobrepõe o ambiente (testes).
        const sessionId = args["session-id"]?.trim() || currentSessionId();
        writeSentinel(editionDir, step, outputs, { sessionId });
        console.log(`sentinel step ${step} escrito em ${editionDir}/_internal/.step-${step}-done.json`);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[error] falha ao escrever sentinel: ${msg}`);
        process.exit(1);
      }
      if (!args.dir && editionIsAammdd) printFactCheckWarning(editionDir, step);
      // #1563: auto-update stage-status when sentinel is written.
      if (autoUpdateStageStatusOnSentinel(editionDir, args.edition, step)) {
        console.log(`stage-status auto-updated: stage ${step} → done`);
      }
      // #9356: baseline das correções do editor gravado MECANICAMENTE no
      // fim do Stage 2 — o passo em prosa equivalente era pulado em 15 de 21
      // edições. Fail-soft: falha aqui nunca derruba o sentinel.
      if (step === 2) captureEditorBaselineOnStage2Sentinel(editionDir);
      // #9372: registro imutável do fim do Stage 1 (snapshot do gate 1 +
      // manifesto do funil). Fail-soft, mesmo padrão do #9356 acima.
      if (step === 1) captureStage1RecordsOnSentinel(editionDir, args.edition);
      // #9374: fechamento mecânico do handoff da 1ª sessão — mesmo motivo
      // (o `close` em prosa do §4e pode ser pulado). Fail-soft.
      if (step === 4) closeSessionHandoffOnStage4Sentinel(editionDir, args.edition);
      // #15170: aviso da Clarice que nenhum caminho do gate gravou (o
      // `record --via auto_approve` do `--no-gates` é prosa). Nunca bloqueia.
      if (step === 4) warnClariceOnStage4Sentinel(editionDir, args.edition);
      break;
    }

    case "assert": {
      // #11729: dica de defasagem de sync do Google Drive só com --sync-hint
      // (o assert também é o resume check, onde ausência é o caso normal).
      const syncHint = parsedArgs.flags.has("sync-hint");
      let waitArgs: { waitMs: number; intervalMs: number } | null;
      try {
        if (parsedArgs.flags.has("wait-seconds") || parsedArgs.flags.has("poll-seconds")) {
          throw new Error("--wait-seconds/--poll-seconds exigem um valor em segundos");
        }
        waitArgs = parseWaitArgs(args);
      } catch (e) {
        console.error(`[error] ${(e as Error).message}`);
        // Exit próprio de uso (EX_USAGE), para não se confundir com o 1 de
        // "sentinel ausente" na tabela de saídas da Etapa 5.
        process.exit(WAIT_USAGE_EXIT);
      }
      const result = waitArgs
        ? waitForSentinel(editionDir, step, {
            ...waitArgs,
            onWait: (attempt, remainingMs, r) =>
              console.error(formatWaitLine(step, attempt, remainingMs, waitArgs!.intervalMs, r)),
          })
        : assertSentinel(editionDir, step);
      if (result.ok) {
        // #2374: resume path — sentinel exists but stage-status may still be
        // "running" or "pending" from the interrupted session. Repair it here
        // so timing is recorded even when the orchestrator skips write.
        // #2401: use sentinel.completed_at as nowMs (not Date.now()) so the
        // recorded `end` reflects when the stage actually completed, not the
        // resume time.
        const sentinel = readSentinel(editionDir, step);
        // #2416: guard NaN via helper compartilhado (resolveSentinelEndMs) —
        // `completed_at` malformado → NaN → new Date(NaN).toISOString() lança
        // RangeError engolido por try/catch → no-op silencioso. O helper cai
        // para Date.now() com warn. Sentinel ausente (não deveria após assert ok)
        // também usa Date.now().
        const nowMs = sentinel
          ? resolveSentinelEndMs(sentinel, `pipeline-sentinel step ${step}`)
          : Date.now();
        if (autoUpdateStageStatusOnSentinel(editionDir, args.edition, step, nowMs)) {
          console.log(`stage-status auto-updated on resume: stage ${step} → done`);
        }
        process.exit(0);
      }
      if (result.reason === "sentinel_malformed") {
        console.error(formatMalformedSentinelError(step, result));
        process.exit(SENTINEL_MALFORMED_EXIT);
      }
      if (result.reason === "sentinel_missing") {
        if (args.outputs) {
          const files = args.outputs.split(",").map((s) => s.trim()).filter(Boolean);
          const missingFiles = files.filter((f) => !existsSync(resolve(editionDir, f)));
          if (missingFiles.length === 0) {
            // #5678: o fallback legado só vale pra edições anteriores ao
            // mecanismo de sentinel (#1216) — uma edição recente sem
            // sentinel mas com outputs em disco não é "legado", é um stage
            // rodado fora do playbook, e precisa falhar de verdade (não
            // mascarar o buraco em stage-status.json/run-log.jsonl). Escopo
            // restrito ao layout AAMMDD da diária (`args.edition` de 6
            // dígitos) — pipelines com id fora desse formato (ex: mensal,
            // `2604-06`) não têm data de corte conhecida e continuam com o
            // comportamento legado inalterado (fora do escopo do #5678).
            const editionIsAammdd = /^\d{6}$/.test(args.edition);
            if (!editionIsAammdd || isLegacySentinelEdition(args.edition)) {
              console.warn(
                `[warn] sentinel step ${step} ausente mas outputs encontrados em disco (legado) — logar e continuar`,
              );
              process.exit(3);
            }
            console.error(
              `[error] sentinel step ${step} ausente mas outputs encontrados em disco — edição ${args.edition} é posterior à data de corte do mecanismo de sentinel (${SENTINEL_MECHANISM_CUTOFF_AAMMDD}, #1216) e não pode usar o fallback legado. Stage provavelmente rodou fora do playbook (dispatch direto em vez de /diaria-N-*) — rode o stage completo pelo fluxo padrão.`,
            );
            if (syncHint) {
              console.error(`[aviso] ${describeSentinelAbsence(editionDir, args.edition, [`_internal/.step-${step}-done.json`])}`);
            }
            process.exit(1);
          }
          // Some outputs missing — list them for actionable diagnosis
          console.error(
            `[error] sentinel step ${step} ausente e outputs faltando: ${missingFiles.join(", ")}`,
          );
          if (syncHint) {
            console.error(
              `[aviso] ${describeSentinelAbsence(editionDir, args.edition, [`_internal/.step-${step}-done.json`, ...missingFiles])}`,
            );
          }
          process.exit(1);
        }
        console.error(`[error] sentinel step ${step} ausente em ${editionDir}`);
        if (syncHint) {
          console.error(`[aviso] ${describeSentinelAbsence(editionDir, args.edition, [`_internal/.step-${step}-done.json`])}`);
        }
        process.exit(1);
      }
      // outputs_missing
      const missing = result.missingOutputs.join(", ");
      console.error(`[error] sentinel step ${step} presente mas outputs ausentes: ${missing}`);
      // #11729: o sentinel pode ter chegado pelo Google Drive antes dos outputs
      // (sync parcial) — mesma dica, com os outputs que faltam.
      if (syncHint) {
        console.error(`[aviso] ${describeSentinelAbsence(editionDir, args.edition, result.missingOutputs)}`);
      }
      process.exit(2);
    }

    case "exists": {
      if (sentinelExists(editionDir, step)) process.exit(0);
      // #11729: ausência aqui pode ser sync do Google Drive atrasado (etapa
      // aprovada em outra máquina), não etapa não aprovada.
      console.error(`[aviso] ${describeSentinelAbsence(editionDir, args.edition, [`_internal/.step-${step}-done.json`])}`);
      process.exit(1);
    }

    case "write-marker": {
      let details: Record<string, unknown> | undefined;
      if (args.details) {
        try {
          details = JSON.parse(args.details) as Record<string, unknown>;
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.error(`[error] --details JSON inválido: ${msg}`);
          process.exit(1);
        }
      }
      try {
        writeMarker(editionDir, args.name, details);
        console.log(`marker '${args.name}' escrito em ${editionDir}/_internal/.marker-${args.name}.json`);
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`[error] falha ao escrever marker: ${msg}`);
        process.exit(1);
      }
      break;
    }

    case "assert-marker": {
      const result = assertMarker(editionDir, args.name);
      if (result.ok) {
        process.exit(0);
      }
      console.error(`[error] marker '${args.name}' ausente em ${editionDir}/_internal/`);
      process.exit(1);
    }

    default: {
      console.error(`[error] subcomando desconhecido: ${subcmd}. Use write|assert|exists|write-marker|assert-marker`);
      process.exit(1);
    }
  }
}

if (isMainModule(import.meta.url)) {
  runSentinelCli(process.argv.slice(2), process.cwd());
}
