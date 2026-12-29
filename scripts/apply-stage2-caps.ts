#!/usr/bin/env tsx
/**
 * apply-stage2-caps.ts (#358, #907) — CLI
 *
 * Lê `_internal/01-approved.json`, aplica caps editoriais de Stage 2
 * (#358) e grava `_internal/01-approved-capped.json` (ou `--out` custom).
 *
 * Uso:
 *   npx tsx scripts/apply-stage2-caps.ts \
 *     --in data/editions/{AAMMDD}/_internal/01-approved.json \
 *     --out data/editions/{AAMMDD}/_internal/01-approved-capped.json
 *
 * Stdout: JSON com `report` (before/after/caps/truncated). Stderr: linha
 * humana com resumo. Exit 0 sempre que conseguir escrever output (mesmo
 * sem nenhum bucket precisando truncar).
 */

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyStage2Caps,
  STAGE_2_MIN_USE_MELHOR,
  STAGE_2_MAX_USE_MELHOR,
  CAPS_REMOVED_FILE,
  type ApprovedJson,
} from "./lib/apply-stage2-caps.ts";
import {
  formatCoverageLine,
  readCaptureFailedFromMarker,
  renderCaptureFailedLine,
} from "./lib/inbox-stats.ts";
import { readRecentPublishedDestaques } from "./demote-same-fact-highlights.ts";
import { deriveCurrentEdition } from "./lib/past-editions-extract.ts";
import { POOL_PAST_WINDOW } from "./lib/pool-quality.ts";
import { logEvent } from "./lib/run-log.ts";
import { parseArgsSimple as parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
refuseDryRunEntrypoint(import.meta.url, "apply-stage2-caps.ts"); // #17821

interface CoverageLike {
  editor_submitted?: number;
  diaria_discovered?: number;
  selected?: number;
  line?: string;
}

/** CLI exportada para os runners (#14599, `scripts/lib/cli-in-process.ts`); `argv` default = `process.argv.slice(2)`. */
export function main(argv: string[] = process.argv.slice(2)): void {
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const args = parseArgs(argv);
  if (!args.in || !args.out) {
    console.error(
      "Uso: apply-stage2-caps.ts --in <approved.json> --out <approved-capped.json>",
    );
    process.exit(1);
  }
  const inPath = resolve(ROOT, args.in);
  const outPath = resolve(ROOT, args.out);
  if (!existsSync(inPath)) {
    console.error(`Arquivo não existe: ${inPath}`);
    process.exit(1);
  }

  const approved = JSON.parse(readFileSync(inPath, "utf8")) as ApprovedJson;
  const current = deriveCurrentEdition(inPath);
  const past = current ? readRecentPublishedDestaques(resolve(ROOT, "data/editions"), POOL_PAST_WINDOW, current) : [];
  const { approved: capped, report } = applyStage2Caps(approved, past);
  for (const entry of (capped.pool_reserve ?? []) as Array<{ bucket: string; article: { url?: string }; reason: string }>) {
    console.error(`[apply-stage2-caps] reserva ${entry.bucket}: ${entry.article.url} (${entry.reason}; #10794)`);
  }

  // #8593: nunca em silêncio — cada item removido pelo limite de domínio vai
  // pro stderr e pro run-log (warn). A coverage.line abaixo já recontará o total.
  for (const r of report.domain_limit.removed) {
    console.error(
      `[apply-stage2-caps] removido ${r.bucket}: ${r.url} (score ${r.score ?? "?"}) — ${r.reason}`,
    );
  }
  for (const w of report.domain_limit.warnings) {
    console.error(`[apply-stage2-caps] ⚠️ ${w}`);
  }
  if (report.domain_limit.removed.length > 0 || report.domain_limit.warnings.length > 0) {
    const m = inPath.match(/(\d{6})[\\/]_internal[\\/]/);
    logEvent({
      edition: m ? m[1] : null,
      stage: 2,
      agent: "apply-stage2-caps",
      level: "warn",
      message: `limite de ${report.domain_limit.max} URLs por domínio (#8593): ${report.domain_limit.removed.length} item(ns) removido(s) das seções secundárias`,
      details: { removed: report.domain_limit.removed, warnings: report.domain_limit.warnings },
    });
  }

  // #9785: teto global de conteúdos — mesma regra do #8593, nunca em silêncio.
  const gc = report.global_cap;
  for (const r of gc.removed) {
    console.error(
      `[apply-stage2-caps] teto de ${gc.max} conteúdos (#9785): removido ${r.bucket}: ${r.url} (score ${r.score ?? "?"})`,
    );
  }
  if (gc.after > gc.max) {
    console.error(
      `[apply-stage2-caps] ⚠️ teto de ${gc.max} conteúdos excedido (${gc.after}) só por itens pinados pelo editor ` +
        `(${gc.editor_pinned}) — nada mais a cortar; o invariante max-content-items acusa no Stage 4.`,
    );
  }
  if (gc.removed.length > 0 || gc.after > gc.max) {
    const m = inPath.match(/(\d{6})[\\/]_internal[\\/]/);
    logEvent({
      edition: m ? m[1] : null,
      stage: 2,
      agent: "apply-stage2-caps",
      level: gc.after > gc.max ? "warn" : "info",
      message: `teto global de ${gc.max} conteúdos (#9785): ${gc.before} → ${gc.after} (${gc.removed.length} cortado(s) por score)`,
      details: { removed: gc.removed, editor_pinned: gc.editor_pinned },
    });
  }

  // #906 — recalcular coverage.line com o `selected` real pós-caps. Sem
  // isso, o writer copia coverage.line literal e a intro fica com "30
  // mais relevantes" mesmo quando a edição publica 12 artigos.
  //
  // #3763: mas #906 recalcula incondicionalmente — se `apply-gate-edits.ts`
  // (Stage 1, #3709) já trocou coverage.line pelo aviso de capture_failed
  // (fetch-newsletter-threads.ts falhou por auth/rede), este passo sobrescrevia
  // o aviso com uma frase confiante ("Nesta edição, a IA analisou N artigos...")
  // construída a partir dos mesmos números não confiáveis. Mesmo guard que
  // apply-gate-edits.ts e sync-coverage-line.ts (#2878) já aplicam: se o marker
  // (adjacente ao --in, mesmo dir de inPath) sinaliza capture_failed, preserva o
  // aviso — não recalcula.
  const inboxMarkerDir = dirname(inPath);
  const captureFailure = readCaptureFailedFromMarker(inboxMarkerDir);
  const cov = capped.coverage as CoverageLike | undefined;
  if (cov && typeof cov.editor_submitted === "number" && typeof cov.diaria_discovered === "number") {
    const selectedCapped =
      (capped.highlights?.length ?? 0) +
      (capped.lancamento?.length ?? 0) +
      (capped.radar?.length ?? 0) +
      ((capped.use_melhor as unknown[] | undefined)?.length ?? 0) +
      ((capped.video as unknown[] | undefined)?.length ?? 0);
    capped.coverage = {
      ...cov,
      selected: selectedCapped,
      line: captureFailure.failed
        ? renderCaptureFailedLine(captureFailure.error ?? "motivo desconhecido")
        : formatCoverageLine({
            editorSubmissions: cov.editor_submitted,
            diariaDiscovered: cov.diaria_discovered,
            selected: selectedCapped,
          }),
    };
  } else if (cov && captureFailure.failed) {
    // #3763: mesmo sem editor_submitted/diaria_discovered numéricos (coverage
    // parcial/legado), ainda preserva o aviso se já presente — nunca deixa o
    // ramo sem cov.editor_submitted apagar um aviso existente silenciosamente.
    capped.coverage = {
      ...cov,
      line: renderCaptureFailedLine(captureFailure.error ?? "motivo desconhecido"),
    };
  }

  // Atomic write via .tmp + rename — previne corrupção do output em
  // caso de crash mid-write (review #921 P1). Padrão consistente com
  // `savePublished` em scripts/publish-linkedin.ts.
  const tmpPath = outPath + ".tmp";
  writeFileSync(tmpPath, JSON.stringify(capped, null, 2) + "\n", "utf8");
  renameSync(tmpPath, outPath);

  // #14916: sidecar com o motivo de cada item que o Stage 2 tirou da edição.
  // `audit-newsletter-intake.ts` lê como `removals`; sem ele o relatório do
  // intake dizia "removido antes do pool; motivo não registrado".
  const removedPath = resolve(dirname(outPath), CAPS_REMOVED_FILE);
  writeFileSync(removedPath + ".tmp", JSON.stringify({ removed: report.removed_items }, null, 2) + "\n", "utf8");
  renameSync(removedPath + ".tmp", removedPath);
  for (const r of report.removed_items) {
    if (r.reason === "radar-cap" || r.reason === "lancamento-cap") {
      console.error(`[apply-stage2-caps] ${r.reason}: ${r.url} (score ${r.score ?? "?"}) — fora do cap por score (#14916)`);
    }
  }

  console.error(
    `[apply-stage2-caps] dest=${approved.highlights?.length ?? 0}, ` +
      `lanç=${report.before.lancamento}→${report.after.lancamento} (cap ${report.caps.lancamento}), ` +
      `radar=${report.before.radar}→${report.after.radar} (cap ${report.caps.radar}), ` +
      `use_melhor=${report.use_melhor.before}→${report.use_melhor.after}` +
      (report.use_melhor.promoted > 0 ? ` (+${report.use_melhor.promoted} promovidos)` : "") +
      (report.use_melhor.truncated > 0 ? ` (−${report.use_melhor.truncated} pelo cap máximo ${STAGE_2_MAX_USE_MELHOR}, #2313)` : "") +
      `, total=${gc.before}→${gc.after} (teto ${gc.max}, #9785)`,
  );
  // #1855: warn loud quando nem com runners-up dá pra bater o mínimo de USE
  // MELHOR — o orchestrator surfa no gate. NUNCA preencher com não-tutorial.
  if (report.use_melhor.shortfall > 0) {
    console.error(
      `[apply-stage2-caps] ⚠️ USE MELHOR abaixo do mínimo: ${report.use_melhor.after}/${STAGE_2_MIN_USE_MELHOR} ` +
        `tutoriais (faltam ${report.use_melhor.shortfall}). Pool sem candidatos use_melhor suficientes — ` +
        `surfar no gate; NÃO completar com notícia/análise (editorial-rules.md:146).`,
    );
  }
  process.stdout.write(
    JSON.stringify({ out: outPath, report }, null, 2) + "\n",
  );
}

if (isMainModule(import.meta.url)) {
  main();
}
