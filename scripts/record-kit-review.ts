/**
 * record-kit-review.ts (#9594)
 *
 * Grava `_internal/05-review-kit.json` com o resultado do loop
 * `review-test-email` (§5f do Stage 5) no backend Kit — o equivalente aos
 * campos `review_*` que o caminho Beehiiv grava em `05-published.json`.
 * É o que o invariante `stage-5-review-completed` (ramo Kit) e o gate do
 * Stage 6 (§6b) leem; sem o arquivo, os dois acusam que o review NÃO rodou.
 *
 * Uso:
 *   npx tsx scripts/record-kit-review.ts --edition-dir data/editions/2610/261005 \
 *     --status ok|inconclusive|issues_unfixable [--attempts 0|1|2] \
 *     [--reason mcp_unavailable|not_found_timeout|truncated_fetch|ui_test_not_marked|lint_failed] \
 *     [--issues-json '["issue 1","issue 2"]'] [--email-file <corpo do e-mail entregue>]
 *
 * `--email-file` (#10243): confere em TS que `wrong_value` de
 * `_internal/intentional-error.json` aparece no e-mail ENTREGUE e grava
 * `intentional_error_check`; `--status ok` com `missing` é recusado (o agente
 * pode ter alucinado o texto correto).
 *
 * `--attempts` (default 1) conta despachos do agente: `0` quando o §5f saiu
 * `inconclusive` no passo 0 sem despachar o `review-test-email` (#9885) —
 * aceito só com `--status inconclusive`.
 *
 * `--status ok` exige o laudo `_internal/lint-test-email-{AAMMDD}.json`
 * (`run-test-email-lints.ts`, #17795) completo e do mesmo corpo de `--email-file`.
 *
 * Exit 1 = argumento inválido / edition-dir ausente (nada gravado).
 * Escrita verificada (`writeFilesVerified`, #9173 — `data/` vive no Google Drive).
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { isMainModule, parseArgsSimple } from "./lib/cli-args.ts";
import { logEvent } from "./lib/run-log.ts";
import { writeFilesVerified } from "./lib/write-files-verified.ts";
import {
  buildKitReviewRecord,
  checkIntentionalErrorInEmail,
  KIT_REVIEW_FILENAME,
  type IntentionalErrorCheck,
  type KitReviewRecord,
} from "./lib/kit-review-record.ts";
import { isIntentionalErrorPlaceholder } from "./lib/intentional-errors.ts";
import { SENT_AFTER_SKEW_MS } from "./fetch-test-email.ts";
import { lintReportBlocksOk, lintReportFindings } from "./lib/test-email-lint-report.ts";
import { readSentinel, resolveSentinelEndMs } from "./lib/pipeline-state.ts";
import { autoUpdateStageStatusOnSentinel } from "./pipeline-sentinel.ts";

/**
 * (#15943) `--email-file` com mtime anterior ao `test_sent_at` de
 * `_internal/newsletter-kit-published.json` é o corpo de um teste ANTERIOR
 * (a busca do teste atual não o regravou). Devolve a mensagem de recusa, ou
 * `null` quando o arquivo é fresco ou não há âncora para comparar (estado
 * ausente/ilegível, sem `test_sent_at`, arquivo inexistente: esses casos já
 * têm aviso próprio em `checkEditionEmail`).
 */
export function staleEmailFileReason(editionDir: string, emailFile: string): string | null {
  const statePath = resolve(editionDir, "_internal", "newsletter-kit-published.json");
  if (!existsSync(statePath) || !existsSync(emailFile)) return null;
  let sentAtMs = NaN;
  try {
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { test_sent_at?: unknown };
    if (typeof state.test_sent_at === "string") sentAtMs = Date.parse(state.test_sent_at);
  } catch {
    return null;
  }
  if (!Number.isFinite(sentAtMs)) return null;
  const mtimeMs = statSync(emailFile).mtimeMs;
  if (mtimeMs >= sentAtMs - SENT_AFTER_SKEW_MS) return null;
  return (
    `--email-file ${emailFile} é anterior ao envio do teste atual (mtime ${new Date(mtimeMs).toISOString()} < ` +
    `test_sent_at ${new Date(sentAtMs).toISOString()}): é o corpo de um teste velho. ` +
    "Rode fetch-test-email.ts de novo e só registre depois de status found (#15943)"
  );
}

export function recordKitReview(
  editionDir: string,
  input: Parameters<typeof buildKitReviewRecord>[0],
): { path: string; record: KitReviewRecord } {
  const internalDir = resolve(editionDir, "_internal");
  if (!existsSync(internalDir)) throw new Error(`_internal/ ausente em ${editionDir}`);
  const record = buildKitReviewRecord(input);
  const path = resolve(internalDir, KIT_REVIEW_FILENAME);
  writeFilesVerified([{ path, content: JSON.stringify(record, null, 2) + "\n" }], "record-kit-review");
  return { path, record };
}

/**
 * #10243 — lê `wrong_value` do erro intencional da edição e confere no corpo.
 *
 * #10267: `no_error: true` = edição sem erro declarado → `no_wrong_value` (mesmo
 * que o JSON ainda carregue um `wrong_value`). `warnings` lista as causas que
 * DESLIGAM a checagem sem ser uma decisão editorial — JSON ilegível, `wrong_value`
 * ainda placeholder `{PREENCHER}` (#10293), `--email-file` ausente/ilegível — pra que o chamador as torne visíveis em vez de engolir.
 * #10351: também o JSON AUSENTE (o Stage 2 sempre grava o arquivo, nem que com
 * placeholder; a decisão editorial de "sem erro" é `no_error: true`, nunca a
 * falta do arquivo) e o corpo do e-mail VAZIO/só espaço (fetch truncado gravado
 * como arquivo vazio cairia em `no_email` calado).
 */
export function checkEditionEmail(
  editionDir: string,
  emailFile: string,
): { check: IntentionalErrorCheck; warnings: string[] } {
  const warnings: string[] = [];
  const ie = resolve(editionDir, "_internal", "intentional-error.json");
  let wrong: string | undefined;
  if (existsSync(ie)) {
    try {
      const parsed = JSON.parse(readFileSync(ie, "utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("não é um objeto JSON");
      }
      const rec = parsed as { wrong_value?: unknown; no_error?: unknown };
      if (rec.no_error !== true && typeof rec.wrong_value === "string") wrong = rec.wrong_value;
      // #10293: placeholder vira `no_wrong_value` (não há o que procurar no e-mail),
      // mas NÃO é decisão editorial como `no_error: true` — é o gabarito que o gate
      // deixou passar sem preencher. Sem este aviso a edição saía sem gabarito, calada.
      if (wrong !== undefined && isIntentionalErrorPlaceholder(wrong.trim())) {
        warnings.push(
          `${ie}: wrong_value ainda é placeholder (${JSON.stringify(wrong)}) — gabarito do erro intencional ` +
            "não declarado; checagem desligada (#10293)",
        );
      }
    } catch (e) {
      warnings.push(
        `${ie} ilegível (${(e as Error).message}) — checagem do erro intencional desligada (#10267)`,
      );
    }
  } else {
    warnings.push(
      `${ie} ausente — gabarito do erro intencional não declarado; checagem desligada ` +
        "(sem erro na edição se declara com no_error: true, #10351)",
    );
  }
  let body: string | undefined;
  if (!existsSync(emailFile)) {
    warnings.push(`--email-file ${emailFile} não existe — checagem do erro intencional desligada (#10267)`);
  } else {
    try {
      body = readFileSync(emailFile, "utf8");
      if (body.trim() === "") {
        warnings.push(
          `--email-file ${emailFile} está vazio — corpo do e-mail entregue não capturado (fetch truncado?); ` +
            "checagem do erro intencional desligada (#10351)",
        );
        body = undefined;
      }
    } catch (e) {
      warnings.push(
        `--email-file ${emailFile} ilegível (${(e as Error).message}) — checagem do erro intencional desligada (#10267)`,
      );
    }
  }
  return { check: checkIntentionalErrorInEmail(body, wrong), warnings };
}

/**
 * #17493: quando o review é registrado DEPOIS do sentinel da Etapa 5, a guarda
 * já recusou o `done` e a linha ficou aberta. Fecha com o horário do sentinel.
 */
export function closeStage5AfterReview(editionDir: string): boolean {
  const sentinel = readSentinel(editionDir, 5);
  if (!sentinel) return false;
  return autoUpdateStageStatusOnSentinel(
    editionDir,
    basename(resolve(editionDir)),
    5,
    resolveSentinelEndMs(sentinel, "record-kit-review"),
  );
}

if (isMainModule(import.meta.url)) {
  const args = parseArgsSimple(process.argv.slice(2));
  const editionDir = args["edition-dir"];
  if (!editionDir || !args.status) {
    console.error(
      "uso: record-kit-review.ts --edition-dir <dir> --status ok|inconclusive|issues_unfixable " +
        "[--attempts N] [--reason R] [--issues-json '[...]'] [--email-file <corpo do e-mail entregue>]\n" +
        "  --email-file liga a checagem do erro intencional (#10243): wrong_value de _internal/intentional-error.json\n" +
        "  precisa aparecer no e-mail entregue; sem o flag a checagem não roda.",
    );
    process.exit(1);
  }
  try {
    const issues = args["issues-json"] !== undefined ? (JSON.parse(args["issues-json"]) as unknown) : undefined;
    let intentionalErrorCheck: IntentionalErrorCheck | undefined;
    if (args["email-file"]) {
      const stale = staleEmailFileReason(editionDir, args["email-file"]);
      // inconclusive (#15956): o registro precisa ser gravado mesmo com corpo velho, senão o gate da
      // Etapa 6 mostra "review automático NÃO rodou". Vira aviso e a checagem do erro intencional
      // (que leria o corpo velho) é pulada. ok e issues_unfixable seguem recusando.
      if (stale && args.status !== "inconclusive") throw new Error(stale);
      const res = stale
        ? { check: undefined, warnings: [`${stale} — checagem do erro intencional pulada (status inconclusive, #15956)`] }
        : checkEditionEmail(editionDir, args["email-file"]);
      intentionalErrorCheck = res.check;
      for (const w of res.warnings) {
        console.error(`record-kit-review: WARN ${w}`);
        logEvent({
          edition: basename(resolve(editionDir)),
          stage: 5,
          agent: "record-kit-review",
          level: "warn",
          message: w,
          details: { intentional_error_check: res.check },
        });
      }
    }
    let lintFindings: string[] | undefined;
    // #17795: sem o laudo dos lints deste e-mail, `ok` seria "sem achados" sem ninguém ter conferido.
    if (args.status === "ok") {
      const blocked = lintReportBlocksOk(editionDir, args["email-file"]);
      if (blocked) throw new Error(`review_status=ok recusado: ${blocked} (#17795)`);
      // Só avisa: o passo 4.5 do §5f descarta falso-positivo legítimo.
      lintFindings = lintReportFindings(editionDir);
      if (lintFindings.length > 0) {
        console.error(`record-kit-review: WARN ok com ${lintFindings.length} achado(s) email: no laudo dos lints: ${lintFindings.join(" | ")}`);
      }
    }
    const r = recordKitReview(editionDir, {
      status: args.status,
      attempts: args.attempts !== undefined ? Number(args.attempts) : undefined,
      reason: args.reason,
      issues,
      intentionalErrorCheck,
      lintFindings,
    });
    if (closeStage5AfterReview(editionDir)) {
      console.error("record-kit-review: Etapa 5 marcada done (sentinel anterior ao registro do review)");
    }
    console.log(JSON.stringify({ path: r.path, ...r.record }));
  } catch (e) {
    console.error(`record-kit-review: ${(e as Error).message}`);
    process.exit(1);
  }
}
