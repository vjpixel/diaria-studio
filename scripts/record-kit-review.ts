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
 *     [--issues-file F] [--email-file <corpo do e-mail entregue>]
 *   npx tsx scripts/record-kit-review.ts --edition-dir DIR \
 *     --agent-return <retorno do review-test-email.json> --email-file <corpo>
 *
 * `--agent-return` é o caminho do §5f quando o agente foi despachado (#17795):
 * `scripts/lib/close-kit-review.ts` une, filtra e decide o status.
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
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgsSimple, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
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
import { decideKitReview } from "./lib/close-kit-review.ts";
import { readSentinel, resolveSentinelEndMs } from "./lib/pipeline-state.ts";
import { autoUpdateStageStatusOnSentinel } from "./pipeline-sentinel.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076
refuseDryRunEntrypoint(import.meta.url, "record-kit-review.ts"); // #17821

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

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

async function main(argv: string[]): Promise<number> {
  const args = parseArgsSimple(argv);
  const editionDir = args["edition-dir"];
  const agentReturn = args["agent-return"];
  // Recusa em vez de ignorar: texto do e-mail não vai na linha de comando.
  if (args["issues-json"] !== undefined) {
    console.error("record-kit-review: --issues-json não existe mais; use --issues-file <arquivo.json>");
    return 1;
  }
  if (!editionDir || !args.status === !agentReturn || (agentReturn && !args["email-file"])) {
    console.error(
      "uso: record-kit-review.ts --edition-dir <dir> (--agent-return <retorno.json> --email-file <corpo> | " +
        "--status ok|inconclusive|issues_unfixable [--reason R] [--issues-file F]) [--attempts N] [--email-file <corpo>]\n" +
        "  --agent-return une o laudo dos lints ao retorno do review-test-email, filtra e decide o status (#17795).\n" +
        "  --email-file liga a checagem do erro intencional (#10243): wrong_value de _internal/intentional-error.json\n" +
        "  precisa aparecer no e-mail entregue; sem o flag a checagem não roda.",
    );
    return 1;
  }
  try {
    const decision = agentReturn
      ? await decideKitReview({
          editionDir,
          emailFile: args["email-file"],
          agentReturnFile: agentReturn,
          intentionalErrorsPath: args["intentional-errors"] || resolve(ROOT, "data", "intentional-errors.jsonl"),
        })
      : undefined;
    let status: string = decision?.status ?? args.status;
    let issues: unknown = decision
      ? decision.issues
      : args["issues-file"] !== undefined
        ? (JSON.parse(readFileSync(args["issues-file"], "utf8")) as unknown)
        : undefined;
    let intentionalErrorCheck: IntentionalErrorCheck | undefined;
    if (args["email-file"]) {
      const stale = staleEmailFileReason(editionDir, args["email-file"]);
      // inconclusive (#15956): o registro precisa ser gravado mesmo com corpo velho, senão o gate da
      // Etapa 6 mostra "review automático NÃO rodou". Vira aviso e a checagem do erro intencional
      // (que leria o corpo velho) é pulada. ok e issues_unfixable seguem recusando.
      if (stale && status !== "inconclusive") throw new Error(stale);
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
    if (decision && intentionalErrorCheck === "missing" && status !== "inconclusive") {
      status = "issues_unfixable";
      issues = [
        ...decision.issues,
        "email:intentional_error_missing: wrong_value do erro intencional não aparece no e-mail entregue (#10243)",
      ];
    }
    for (const d of decision?.downgradeRefused ?? []) {
      console.error(`record-kit-review: WARN rebaixamento recusado (gabarito não confirma): ${d.issue}`);
    }
    let lintFindings: string[] | undefined;
    // #17795: sem o laudo dos lints deste e-mail, `ok` seria "sem achados" sem ninguém ter conferido.
    if (status === "ok") {
      const blocked = lintReportBlocksOk(editionDir, args["email-file"]);
      if (blocked) throw new Error(`review_status=ok recusado: ${blocked} (#17795)`);
      // Só avisa: o passo 4.5 do §5f descarta falso-positivo legítimo.
      lintFindings = lintReportFindings(editionDir);
      if (lintFindings.length > 0) {
        console.error(`record-kit-review: WARN ok com ${lintFindings.length} achado(s) email: no laudo dos lints: ${lintFindings.join(" | ")}`);
      }
    }
    const r = recordKitReview(editionDir, {
      status,
      attempts: args.attempts !== undefined ? Number(args.attempts) : undefined,
      reason: decision ? decision.reason : args.reason,
      issues,
      intentionalErrorCheck,
      lintFindings,
      audit: decision && {
        review_info: decision.info,
        review_dropped: decision.dropped,
        review_downgraded: decision.downgraded,
        review_downgrade_refused: decision.downgradeRefused,
      },
    });
    logEvent({
      edition: basename(resolve(editionDir)),
      stage: 5,
      agent: "record-kit-review",
      level: r.record.review_status === "ok" ? "info" : "warn",
      message: `review-test-email (kit): ${r.record.review_status}`,
      details: {
        attempts: r.record.review_attempts,
        reason: r.record.review_reason ?? null,
        issues: r.record.review_final_issues,
        dropped: r.record.review_dropped ?? [],
      },
    });
    if (closeStage5AfterReview(editionDir)) {
      console.error("record-kit-review: Etapa 5 marcada done (sentinel anterior ao registro do review)");
    }
    console.log(JSON.stringify({ path: r.path, ...r.record }));
    return 0;
  } catch (e) {
    console.error(`record-kit-review: ${(e as Error).message}`);
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
