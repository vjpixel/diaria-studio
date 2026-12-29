/**
 * Laudo dos lints do e-mail de teste (#17795): escrito por
 * `run-test-email-lints.ts`, lido pelo `review-test-email` e conferido por
 * `record-kit-review.ts` antes de aceitar `--status ok`.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

export interface TestEmailLintReport {
  edition: string;
  generated_at: string;
  email_sha256: string;
  email_bytes: number;
  dump_file: string;
  completeness: "complete" | "incomplete" | "unknown";
  /** `ran` = todos os lints rodaram sobre o corpo inteiro (achados em `issues`). */
  status: "ran" | "truncated_fetch" | "lint_failed";
  lints: Record<string, { ran: boolean; exit?: number | null; error?: string }>;
  failed: string[];
  issues: string[];
}

export function testEmailReportPath(editionDir: string): string {
  const dir = resolve(editionDir);
  return resolve(dir, "_internal", `lint-test-email-${basename(dir)}.json`);
}

/**
 * Motivo para recusar um review `ok`, ou `null`. Laudo ausente, ilegível,
 * incompleto ou de outro e-mail nunca vale como "sem achados".
 */
export function lintReportBlocksOk(editionDir: string, emailFile?: string): string | null {
  const path = testEmailReportPath(editionDir);
  if (!existsSync(path)) return `laudo dos lints ausente (${path}): rode run-test-email-lints.ts`;
  let report: Partial<TestEmailLintReport>;
  try {
    report = JSON.parse(readFileSync(path, "utf8")) as Partial<TestEmailLintReport>;
  } catch (e) {
    return `laudo dos lints ilegível (${(e as Error).message})`;
  }
  if (report.status !== "ran") {
    return `laudo dos lints com status ${JSON.stringify(report.status)} (${(report.failed ?? []).join(", ") || "fetch truncado"})`;
  }
  if (!emailFile || !existsSync(emailFile)) {
    return "falta o corpo entregue: passe --email-file com o arquivo sobre o qual os lints rodaram";
  }
  const sha = createHash("sha256").update(readFileSync(emailFile)).digest("hex");
  if (sha !== report.email_sha256) return "laudo dos lints é de outro corpo de e-mail: rode run-test-email-lints.ts de novo";
  return null;
}

/** Achados `email:` do laudo (vazio se ausente ou ilegível; quem barra isso é `lintReportBlocksOk`). */
export function lintReportFindings(editionDir: string): string[] {
  try {
    const report = JSON.parse(readFileSync(testEmailReportPath(editionDir), "utf8")) as Partial<TestEmailLintReport>;
    return (report.issues ?? []).filter((i) => i.startsWith("email:"));
  } catch {
    return [];
  }
}

/** O laudo deste corpo de e-mail, ou `null` (ausente, ilegível ou de outro corpo). */
export function readFreshLintReport(editionDir: string, emailFile: string): TestEmailLintReport | null {
  try {
    const report = JSON.parse(readFileSync(testEmailReportPath(editionDir), "utf8")) as TestEmailLintReport;
    const sha = createHash("sha256").update(readFileSync(emailFile)).digest("hex");
    return report.email_sha256 === sha && Array.isArray(report.issues) ? report : null;
  } catch {
    return null;
  }
}
