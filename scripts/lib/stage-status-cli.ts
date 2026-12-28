/**
 * scripts/lib/stage-status-cli.ts — corpo do CLI `scripts/update-stage-status.ts`
 * sem tocar em `process` (#14599).
 *
 * Movido do `main()` do CLI para que os runners de etapa o chamem no mesmo
 * processo (`scripts/lib/stage-run-inprocess.ts`); lib não importa CLI de
 * topo (`test/lib-boundary.test.ts`, regra 5). O CLI segue como entrada de
 * linha de comando e só escreve o resultado e sai com o exit code.
 */
import { resolve } from "node:path";
import { parseArgs as parseArgsLib } from "./cli-args.ts";
import {
  applyUpdate,
  evaluateStageDoneGate,
  loadDoc,
  makeInitialDoc,
  readStepCheckpointEnds,
  reconcileRunningStages,
  saveDoc,
  type StageStatus,
  type StageStatusDoc,
} from "./stage-status.ts";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  // #2834: `--key value` (valor condicional, não pode começar com "--") e
  // flags booleanas sem valor já são o comportamento canônico de parseArgs —
  // idêntico ao parser manual anterior pra todo flag exceto `--init`.
  // `--init` era tratado como boolean incondicional (sempre true, mesmo se
  // seguido por um token que pareceria um valor) — preservado explicitamente
  // abaixo, mesmo padrão defensivo usado em resolve-edition-url.ts pro
  // `--validate-social` (#2834).
  const { values, flags } = parseArgsLib(argv);
  const out: Record<string, string | boolean> = { ...values };
  for (const f of flags) out[f] = true;
  if (argv.includes("--init")) out.init = true;
  return out;
}

/** Resultado do CLI sem tocar em `process` (#14599): o `main()` escreve e sai
 * com `code`; os runners de etapa chamam isto no mesmo processo
 * (`stage-run-inprocess.ts`) em vez de subir um `node --import tsx`. */
export interface UpdateStageStatusResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Corpo do CLI, com o mesmo contrato de exit code + stdout/stderr do
 * `main()` de antes do #14599 (cada `console.log`/`console.error` vira uma
 * linha terminada em `\n`). `rootDir` é a base de `--edition-dir` relativo
 * (a raiz do repo no CLI). O aviso de backfill de `start` que
 * `applyUpdate` escreve com `console.error` continua saindo por lá: quem
 * chama no mesmo processo o captura (`captureConsoleSync`).
 */
export function runUpdateStageStatus(argv: string[], rootDir: string): UpdateStageStatusResult {
  const out: string[] = [];
  const err: string[] = [];
  const done = (code: number): UpdateStageStatusResult => ({
    code,
    stdout: out.map((l) => l + "\n").join(""),
    stderr: err.map((l) => l + "\n").join(""),
  });
  const args = parseArgs(argv);
  const editionDirRaw = args["edition-dir"] as string | undefined;
  if (!editionDirRaw) {
    err.push(
      "Uso:\n" +
        "  --edition-dir <path> --init                                # inicializa (todos pending)\n" +
        "  --edition-dir <path> --reconcile-running                   # marca stages 'running' órfãos como 'failed', ou 'done' se houver .step-N-done.json (#2525, achado 260716)\n" +
        "  --edition-dir <path> --stage N --status pending|running|done|failed [field=val]...",
    );
    return done(2);
  }
  const editionDir = resolve(rootDir, editionDirRaw);
  const editionId = editionDir.replace(/\/$/, "").split(/[\\/]/).pop() ?? "";
  const statusPath = resolve(editionDir, "stage-status.md");

  let doc: StageStatusDoc;
  if (args.init) {
    doc = makeInitialDoc(editionId);
  } else if (args["reconcile-running"]) {
    // #2525: reconcile orphaned running stages on resume.
    // Marks `running` stages as `failed` — EXCETO quando `.step-N-done.json`
    // prova que o stage terminou de verdade (achado 260716, edição 260706:
    // reconciliação manual do editor tinha atualizado os dados da edição mas
    // não este doc, deixando Stage 5 "running" por 11 dias apesar de
    // concluído) — nesse caso usa "done" com o `completed_at` real.
    doc = loadDoc(editionDir, editionId);
    const checkpointEnds = readStepCheckpointEnds(editionDir, doc);
    const { doc: reconciledDoc, reconciledStages } = reconcileRunningStages(
      doc,
      new Date().toISOString(),
      checkpointEnds,
    );
    doc = reconciledDoc;

    try {
      saveDoc(editionDir, doc);
    } catch (e) {
      err.push(`falha ao gravar ${statusPath}: ${e instanceof Error ? e.message : String(e)}`);
      return done(1);
    }

    out.push(
      JSON.stringify({
        path: statusPath,
        reconciled_stages: reconciledStages,
        message: reconciledStages.length > 0
          ? `stages ${reconciledStages.join(",")} reconciled running→failed`
          : "no running stages found — nothing to reconcile",
      }),
    );
    return done(0);
  } else {
    // #1216: load from JSON sidecar (canonical) — MD parse fallback for legacy.
    doc = loadDoc(editionDir, editionId);
    const stage = parseInt(args.stage as string, 10);
    if (isNaN(stage)) {
      err.push("--stage é obrigatório (número)");
      return done(2);
    }
    const status = (args.status as string) ?? "pending";
    if (!["pending", "running", "done", "failed"].includes(status)) {
      err.push(`--status inválido: ${status}`);
      return done(2);
    }
    // #1530 + #1563: stage transition gates (centralized)
    if (status === "done") {
      const { block: blockReason, missingReport, warnings } = evaluateStageDoneGate(editionDir, stage);
      for (const w of warnings) err.push(`[update-stage-status] AVISO: ${w}`);
      if (blockReason) {
        const hint = missingReport
          ? `\n  Run: npx tsx scripts/send-edition-report.ts --edition {AAMMDD} --edition-dir ${editionDirRaw}/`
          : "";
        err.push(`[update-stage-status] BLOCKED: ${blockReason}${hint}`);
        return done(1);
      }
    }

    doc = applyUpdate(
      doc,
      {
        stage,
        status: status as StageStatus,
        start: args.start as string | undefined,
        end: args.end as string | undefined,
        gate_at: args["gate-at"] as string | undefined,
        duration_ms: args["duration-ms"] ? parseInt(args["duration-ms"] as string, 10) : undefined,
        pipeline_ms: args["pipeline-ms"] ? parseInt(args["pipeline-ms"] as string, 10) : undefined,
        cost_usd: args["cost-usd"] ? parseFloat(args["cost-usd"] as string) : undefined,
        tokens_in: args["tokens-in"] ? parseInt(args["tokens-in"] as string, 10) : undefined,
        tokens_out: args["tokens-out"] ? parseInt(args["tokens-out"] as string, 10) : undefined,
        models: args.models
          ? (args.models as string).split(",").map((s) => s.trim()).filter(Boolean)
          : undefined,
        // #8899: só a CLI (chamada explícita `--status done`/`failed`) opta pelo
        // auto-bump de `end` numa 2ª chamada — nunca `capture-stage-usage.ts`
        // (backfill de métricas, roda logo em seguida, preservando `status`).
        allowEndAdvance: status === "done" || status === "failed",
      },
      // #1783: now real pro auto-carimbo de start/end quando o playbook não passa.
      new Date().toISOString(),
    );
  }

  try {
    // #1216: persist canonical JSON + rendered MD together.
    saveDoc(editionDir, doc);
  } catch (e) {
    err.push(`falha ao gravar ${statusPath}: ${e instanceof Error ? e.message : String(e)}`);
    return done(1);
  }

  const totals = {
    duration_ms: doc.rows.reduce((a, r) => a + (r.duration_ms ?? 0), 0),
    cost_usd: doc.rows.reduce((a, r) => a + (r.cost_usd ?? 0), 0),
    tokens_in: doc.rows.reduce((a, r) => a + (r.tokens_in ?? 0), 0),
    tokens_out: doc.rows.reduce((a, r) => a + (r.tokens_out ?? 0), 0),
  };

  out.push(
    JSON.stringify({
      path: statusPath,
      stage_updated: args.init ? "all (init)" : args.stage,
      totals,
    }),
  );
  return done(0);
}
