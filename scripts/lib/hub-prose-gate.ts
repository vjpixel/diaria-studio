/**
 * hub-prose-gate.ts (#17072, #17080)
 *
 * Trava de merge para PR que muda a prosa de um hub
 * (`scripts/lib/hubs/{slug}.ts`): só passa com um relatório do fact-checker
 * `mode:hub` feito sobre EXATAMENTE aquele texto e com o gate recalculado
 * liberado. O relatório mora em `data/` (fora do git), então a trava vive nos
 * portões de merge locais (`check-pr-retido-gate.ts`, o trem e o gate do
 * contínuo), não na CI.
 *
 * O vínculo relatório ↔ texto é o `prose_sha256`: `extract-hub-facts.ts` grava
 * o hash no manifesto e o agente o copia para o relatório. mtime não serve
 * aqui (o relatório é de outro checkout). A linha `UPDATED_DATE` fica fora do
 * hash: o regen semanal só mexe nela e é isento de fact-check (#8906).
 *
 * Veredito sem fonte lida (`claims[].origin`, #17126) vira `warnings` no
 * resultado e nunca bloqueia.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomicIfChanged } from "./atomic-write.ts";
import { resolveMainCheckoutRoot } from "./main-checkout-root.ts";
import {
  formatHubSourceWarnings,
  hubSourceWarnings,
  recomputeHubFactGate,
  type HubFactGateClaim,
  type HubFactGateContradiction,
} from "./shared/hub-fact-verdict.ts";

const HUB_PROSE_PATH_RE = /^scripts\/lib\/hubs\/([a-z0-9-]+)\.ts$/;

export function hubProseSha256(source: string): string {
  const normalized = source
    .replace(/\r\n/g, "\n")
    .replace(/^const UPDATED_DATE = "\d{4}-\d{2}-\d{2}";$/m, "const UPDATED_DATE;");
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** `data/hub-fact-check/` do checkout principal (worktree não tem `data/`). */
export function hubFactCheckDir(cwd: string = process.cwd()): string {
  return join(resolveMainCheckoutRoot(cwd), "data", "hub-fact-check");
}

/** Relatório truncado não libera: `claims` vazio ou `contradictions` ausente bloqueiam (#17109). */
export function hubReportShapeProblem(report: Record<string, unknown>): string | null {
  if (!Array.isArray(report.claims) || report.claims.length === 0) return "relatório sem a lista `claims` ou com ela vazia";
  if (!Array.isArray(report.contradictions)) return "relatório sem a lista `contradictions`";
  return null;
}

/**
 * Contagens e gate saem dos itens, nunca do que o agente escreveu (#17080).
 * Relatório mal formado volta como veio (o gate o reprova à parte).
 */
export function normalizeHubFactReport(
  report: Record<string, unknown>,
  approvedClaimIds: string[],
): Record<string, unknown> {
  if (hubReportShapeProblem(report)) return report;
  const claims = report.claims as HubFactGateClaim[];
  const contradictions = report.contradictions as HubFactGateContradiction[];
  const count = (v: HubFactGateClaim["verdict"]) => claims.filter((c) => c.verdict === v).length;
  return {
    ...report,
    summary: {
      total_claims: claims.length,
      sustained: count("SUSTAINED"),
      divergent: count("DIVERGENT"),
      not_found_in_source: count("NOT_FOUND_IN_SOURCE"),
      source_unreachable: count("SOURCE_UNREACHABLE"),
      inferred: count("INFERRED"),
      contradictions_found: contradictions.length,
    },
    gate: recomputeHubFactGate(claims, contradictions, approvedClaimIds),
    source_warnings: hubSourceWarnings(claims),
  };
}

/** Regrava o relatório normalizado preservando o mtime, que o
 * `build-hub-page.ts --check-facts` usa como sinal de frescor. */
export function rewriteHubFactReport(path: string, report: Record<string, unknown>, approvedClaimIds: string[]): void {
  const { atime, mtime } = statSync(path);
  const json = JSON.stringify(normalizeHubFactReport(report, approvedClaimIds), null, 2) + "\n";
  if (writeFileAtomicIfChanged(path, json)) utimesSync(path, atime, mtime);
}

function readJson(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${path} não é um objeto JSON`);
  return parsed as Record<string, unknown>;
}

/** Motivo do bloqueio para UM hub cujo texto passa a ser o de hash `sha`, ou `null`. */
export function hubReportProblem(slug: string, sha: string, dir: string): string | null {
  const reportPath = join(dir, `${slug}-report.json`);
  if (!existsSync(reportPath)) return `${slug}: sem relatório de fact-check em ${reportPath}`;
  const report = readJson(reportPath);
  const shape = hubReportShapeProblem(report);
  if (shape) return `${slug}: ${shape}`;
  const approvalsPath = join(dir, `${slug}-approvals.json`);
  const approved = existsSync(approvalsPath) ? readJson(approvalsPath).approved_claim_ids : undefined;
  const approvedIds = Array.isArray(approved) ? (approved as string[]) : [];
  rewriteHubFactReport(reportPath, report, approvedIds);
  if (report.prose_sha256 !== sha) {
    return `${slug}: o relatório é de outro texto (prose_sha256 ${report.prose_sha256 ? "diverge" : "ausente"})`;
  }
  const gate = normalizeHubFactReport(report, approvedIds).gate as { blocked: boolean; blocking_items: string[] };
  return gate.blocked ? `${slug}: fact-check reprovado (${gate.blocking_items.join(", ")})` : null;
}

/** Aviso de vereditos sem fonte lida de UM hub já aprovado, ou `null`. */
function hubReportSourceWarning(slug: string, dir: string): string | null {
  const report = readJson(join(dir, `${slug}-report.json`));
  const text = formatHubSourceWarnings(hubSourceWarnings(report.claims as HubFactGateClaim[]));
  return text ? `${slug}: ${text}` : null;
}

export type GhExec = (args: string[]) => { ok: boolean; stdout: string; stderr: string };

export interface HubProseGateResult {
  /** `true` = não mergear; `null` = não deu para verificar (fail-closed). */
  blocked: boolean | null;
  reason: string;
  /** #17126: um item por hub aprovado com veredito sem fonte lida. */
  warnings?: string[];
}

/** Caminhos alterados da PR (REST paginado, lista completa). `null` = falha. */
function prFiles(gh: GhExec, repo: string, pr: number): string[] | null {
  const r = gh(["api", `repos/${repo}/pulls/${pr}/files`, "--paginate", "--jq", ".[].filename"]);
  return r.ok ? r.stdout.split("\n").map((l) => l.trim()).filter(Boolean) : null;
}

/** Conteúdo do arquivo na ref; `null` só em 404 (arquivo não existe ali). */
function contentAt(gh: GhExec, repo: string, path: string, ref: string): string | null {
  const r = gh(["api", `repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, "-H", "Accept: application/vnd.github.raw+json"]);
  if (r.ok) return r.stdout;
  if (/HTTP 404/.test(r.stderr)) return null;
  throw new Error(`gh api contents ${path}@${ref}: ${r.stderr.trim()}`);
}

/** Ponto em que a branch da PR saiu da base. */
function mergeBaseSha(gh: GhExec, repo: string, base: string, head: string): string {
  const r = gh(["api", `repos/${repo}/compare/${encodeURIComponent(base)}...${head}`, "--jq", ".merge_base_commit.sha"]);
  const sha = r.stdout.trim();
  if (!r.ok || !sha) throw new Error(`gh api compare ${base}...${head}: ${r.stderr.trim() || "sem merge_base_commit"}`);
  return sha;
}

/**
 * Gate de uma PR. `files` evita reler a lista quando o chamador já a tem.
 * PR sem hub em `files` não faz mais nenhuma chamada.
 */
export function checkHubProsePr(
  gh: GhExec,
  pr: number,
  opts: { repo?: string; files?: readonly string[]; dir?: string } = {},
): HubProseGateResult {
  const repo = opts.repo ?? "vjpixel/diaria-studio";
  try {
    const files = opts.files ?? prFiles(gh, repo, pr);
    if (files === null) return { blocked: null, reason: "não consegui listar os arquivos da PR (gate de prosa de hub)" };
    const hubs = files.filter((f) => HUB_PROSE_PATH_RE.test(f));
    if (hubs.length === 0) return { blocked: false, reason: "PR não toca prosa de hub" };

    const refs = gh(["api", `repos/${repo}/pulls/${pr}`, "--jq", "{head: .head.sha, base: .base.ref}"]);
    if (!refs.ok) throw new Error(`gh api pulls/${pr}: ${refs.stderr.trim()}`);
    const { head, base } = JSON.parse(refs.stdout) as { head?: string; base?: string };
    if (!head || !base) throw new Error("PR sem head/base legíveis");

    const dir = opts.dir ?? hubFactCheckDir();
    const problems: string[] = [];
    const warnings: string[] = [];
    let mergeBase: string | undefined;
    for (const path of hubs) {
      const after = contentAt(gh, repo, path, head);
      if (after === null) continue; // hub apagado: não publica texto novo
      const before = contentAt(gh, repo, path, base);
      const sha = hubProseSha256(after);
      if (before !== null && hubProseSha256(before) === sha) continue;
      const slug = HUB_PROSE_PATH_RE.exec(path)![1];
      // O relatório cobre o texto do HEAD; se a base mexeu no hub depois do
      // merge-base, o texto mergeado é outro.
      mergeBase ??= mergeBaseSha(gh, repo, base, head);
      const fork = contentAt(gh, repo, path, mergeBase);
      if ((fork === null ? null : hubProseSha256(fork)) !== (before === null ? null : hubProseSha256(before))) {
        problems.push(`${slug}: o hub mudou na base depois do merge-base, atualize a branch e refaça o fact-check`);
        continue;
      }
      const problem = hubReportProblem(slug, sha, dir);
      if (problem) {
        problems.push(problem);
        continue;
      }
      const warning = hubReportSourceWarning(slug, dir);
      if (warning) warnings.push(warning);
    }
    if (problems.length === 0) {
      return { blocked: false, reason: "prosa de hub com fact-check aprovado", ...(warnings.length ? { warnings } : {}) };
    }
    return {
      blocked: true,
      reason:
        `prosa de hub sem fact-check aprovado (#17072): ${problems.join("; ")}. ` +
        "Do checkout da PR: `extract-hub-facts.ts --hub {slug} --out <checkout principal>/data/hub-fact-check/{slug}-facts.json` " +
        "e despachar o `fact-checker` com mode=hub.",
    };
  } catch (e) {
    return { blocked: null, reason: `gate de prosa de hub ilegível: ${e instanceof Error ? e.message : String(e)}` };
  }
}
