#!/usr/bin/env npx tsx
/**
 * run-test-email-lints.ts (#17795)
 *
 * Roda, do lado de quem despacha o `review-test-email`, o que o agente fazia
 * com Bash no teste do Kit (dump, completude do fetch, seis lints, guard de
 * decode do #4694). O agente não tem shell e só lê o laudo.
 *
 * Uso (depois de o corpo do e-mail de teste estar em disco):
 *   npx tsx scripts/run-test-email-lints.ts --edition-dir data/editions/2610/261008 \
 *     --email-file {edition_dir}/_internal/.email-body.tmp \
 *     --subject-expected-file {edition_dir}/_internal/arg-email-title.txt \
 *     [--subject-received-file F] [--prev-title-file F] \
 *     [--size-estimate N] [--html-bytes N]
 *
 * Sem `--subject-received-file`, o assunto recebido sai do
 * `_internal/test-email-fetch.json` (só se ele aponta para o mesmo e-mail).
 *
 * Grava `_internal/test-email-{AAMMDD}.txt` (dump) e
 * `_internal/lint-test-email-{AAMMDD}.json` (laudo). O laudo anterior é
 * apagado quando a rodada começa (erro de uso sai antes e não o apaga; quem
 * barra laudo velho é o sha256 conferido pelo `record-kit-review.ts`).
 *
 * Exit: 0 = todos rodaram (achado, mesmo blocker, não muda o exit);
 * 1 = algum não rodou (laudo gravado com `status: "lint_failed"`);
 * 2 = uso ou corpo ausente (nenhum laudo novo).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyCliAction, isMainModule, parseArgsSimple, type CliSpec } from "./lib/cli-args.ts";
import { classifyFetchCompleteness } from "./lib/email-fetch-completeness.ts";
import { checkLinkTracking } from "./lint-test-email-link-tracking.ts";
import { testEmailReportPath, type TestEmailLintReport } from "./lib/test-email-lint-report.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI_SPEC: CliSpec = {
  script: "scripts/run-test-email-lints.ts",
  values: [
    "edition-dir",
    "email-file",
    "subject-expected-file",
    "subject-received-file",
    "prev-title-file",
    "size-estimate",
    "html-bytes",
  ],
  numeric: ["size-estimate", "html-bytes"],
  errorExit: 2,
};
const LINT_TIMEOUT_MS = 240_000;

/** Um achado cru de qualquer um dos lints (campos variam por lint). */
export type RawIssue = Record<string, unknown>;
export type LintName = "content" | "structure" | "encoding" | "link_tracking" | "image_freshness" | "size";

export interface LintRun {
  code: number | null;
  stderr: string;
}
/** Fronteira de I/O — injetável nos testes. */
export interface RunnerDeps {
  run: (script: string, args: string[]) => LintRun;
  /** `true` = a URL passa pelo mesmo critério do lint de links, sem achado. */
  resolves: (url: string) => Promise<boolean>;
}

const defaultDeps: RunnerDeps = {
  run: (script, args) => {
    const r = spawnSync(process.execPath, ["--import", "tsx", resolve(ROOT, "scripts", script), ...args], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: LINT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: r.status, stderr: r.error ? r.error.message : (r.stderr ?? "") };
  },
  resolves: async (url) => {
    const r = await checkLinkTracking(`<a href="${url}">x</a>`, undefined, 1, "delivered");
    // `passed`, não `checked`: 401/403/429 são pulados sem confirmar nada.
    return r.passed > 0 && r.issues.length === 0;
  },
};

const s = (v: unknown): string => (v === undefined || v === null ? "" : String(v));

/** Laudo de um lint → strings do `issues[]` do review. @pure */
export function mapIssues(name: LintName, issues: readonly RawIssue[], publicImagesRaw = ""): string[] {
  const out: string[] = [];
  let unverified = 0;
  for (const i of issues) {
    const category = s(i.category);
    const type = s(i.type);
    if (name === "content") {
      if (category === "subject_mismatch") out.push(`email:subject_mismatch: ${s(i.detail)}`);
      else if (category === "vote_merge_tag_unresolved") out.push(`email:link_dead: ${s(i.detail)}`);
      else if (category === "version_inconsistency") {
        out.push(`email:version_inconsistency: ${s(i.destaque)} ${s(i.detail)} — source: ${s(i.source_md_value)}`);
      } else if (category === "semantic_drift") out.push(`email:semantic_drift: ${s(i.destaque)} ${s(i.detail)}`);
      else if (category === "intentional_error_confirmed") {
        out.push(`info:intentional_error_confirmed: ${s(i.destaque)} ${s(i.detail)}`);
      } else if (category === "reveal_previous_edition_mismatch") {
        out.push(`info:${category}: ${s(i.detail)} — verificar com o editor`);
      } else out.push(`${type === "blocker" ? "email" : "info"}:${category}: ${s(i.detail)}`);
    } else if (name === "structure") {
      if (type === "eia_section_missing") out.push("email:eia_section_missing: source tem É IA? mas email não");
      else if (type === "section_missing") {
        out.push(`email:section_missing: '${s(i.section)}' presente no source com ${s(i.source_count)} itens, ausente no email`);
      } else if (type === "destaque_count_mismatch") {
        out.push(`email:destaque_count_mismatch: source ${s(i.source_count)}, email ${s(i.email_count)}`);
      } else out.push(`email:${type}: ${s(i.details)}`);
    } else if (name === "encoding") {
      // #4629: ordem literal — o parser de `agent-issue-validator.ts` depende dela.
      if (type === "char_dropped") {
        out.push(`email:encoding_drop: ${s(i.codepoint)} '${s(i.char)}' em '…${s(i.source_context)}…'`);
      } else {
        out.push(`info:encoding_subst: ${s(i.codepoint)} '${s(i.char)}' → '${s(i.email_substitute)}' (ASCII fallback aceitável)`);
      }
    } else if (name === "link_tracking") {
      if (i.severity === "blocker") {
        out.push(
          type === "link_redirect_chain_long"
            ? `email:link_redirect_chain_long: ${s(i.url)} → ${s(i.details)}`
            : `email:link_dead: ${s(i.url)} → ${s(i.details)}`,
        );
      } else if (type === "link_timeout") out.push(`info:link_timeout: ${s(i.url)} (>5s, transiente)`);
      else out.push(`info:${type}: ${s(i.url)} → ${s(i.details)}`);
    } else if (name === "image_freshness") {
      const file = s(i.expected_local_file);
      if (i.severity === "blocker") out.push(`email:image_stale: ${file} — ${s(i.details)}`);
      // #3941: imagem confirmada no Worker → o erro de rede não vira linha.
      else if (s(i.url) && publicImagesRaw.includes(s(i.url))) unverified++;
      else {
        out.push(`info:image_unreachable: ${file} — ${s(i.url)} retornou erro após retries`);
      }
    } else {
      // #9311: tamanho é sempre `info:` — cortar conteúdo é decisão editorial.
      out.push(category === "delivered_size_unmeasured" ? `info:${category}` : `info:${category}: ${s(i.detail)}`);
    }
  }
  if (unverified > 0) out.push(`info:image_freshness_unverified: ${unverified} imagem(ns) do upload não baixada(s) agora`);
  return out;
}

/**
 * #4694: acha no HTML de origem a URL cujo decode quoted-printable (aplicado
 * por engano na leitura) produz `dumpUrl`. Merge tags da origem casam com o
 * valor expandido no e-mail. @pure
 */
export function reconstructDecodedUrl(rawDumpUrl: string, sourceHtml: string): string | null {
  // O lint de links lê o `href` cru, então a URL do dump pode vir com `&amp;`.
  const dumpUrl = rawDumpUrl.replace(/&amp;/g, "&");
  for (const m of sourceHtml.matchAll(/href="([^"]+)"/g)) {
    const src = m[1].replace(/&amp;/g, "&");
    const pieces = src.split(/(\{\{[\s\S]*?\}\})/);
    const decode = (t: string) => t.replace(/=([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    if (pieces.every((p, k) => k % 2 === 1 || decode(p) === p)) continue;
    const pattern = pieces
      .map((p, k) => (k % 2 === 1 ? "([^&]*)" : decode(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
      .join("");
    const hit = new RegExp(`^${pattern}$`).exec(dumpUrl);
    if (!hit) continue;
    let group = 1;
    return pieces.map((p, k) => (k % 2 === 1 ? hit[group++] : p)).join("");
  }
  return null;
}

export interface RunOptions {
  editionDir: string;
  emailFile: string;
  subjectExpectedFile?: string;
  subjectReceivedFile?: string;
  prevTitleFile?: string;
  sizeEstimate?: string;
  htmlBytes?: string;
}

function readIfExists(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Assunto recebido do resumo do `fetch-test-email.ts`, se for do mesmo e-mail.
 * O path do corpo é constante, então o tamanho também precisa bater.
 */
function subjectFromFetch(internal: string, emailFile: string, bytes: number): { path: string } | { why: string } {
  try {
    const f = JSON.parse(readFileSync(resolve(internal, "test-email-fetch.json"), "utf8")) as {
      email_file?: string;
      email_subject?: string;
      body_bytes?: number;
    };
    if (!f.email_file || resolve(f.email_file) !== emailFile || f.body_bytes !== bytes || !f.email_subject) {
      return { why: "test-email-fetch.json não é deste e-mail ou não tem assunto" };
    }
    const out = resolve(internal, "arg-subject-received.txt");
    writeFileSync(out, f.email_subject);
    return { path: out };
  } catch (e) {
    return { why: (e as Error).message };
  }
}

export async function runTestEmailLints(opts: RunOptions, deps: RunnerDeps = defaultDeps): Promise<TestEmailLintReport> {
  const editionDir = resolve(opts.editionDir);
  const internal = resolve(editionDir, "_internal");
  const edition = basename(editionDir);
  const reportPath = testEmailReportPath(editionDir);
  rmSync(reportPath, { force: true });
  // O retorno do agente de uma rodada anterior não pode fechar esta.
  rmSync(resolve(internal, "review-test-email-return.json"), { force: true });

  const emailFile = resolve(opts.emailFile);
  const body = existsSync(emailFile) ? readFileSync(emailFile) : Buffer.alloc(0);
  if (body.toString("utf8").trim() === "") throw new Error(`--email-file ausente ou vazio: ${emailFile}`);
  const dump = resolve(internal, `test-email-${edition}.txt`);
  copyFileSync(emailFile, dump);

  const lints: TestEmailLintReport["lints"] = {};
  const issues: string[] = [];
  const fail = (name: string, detail: string) => {
    lints[name] = { ran: false, error: detail };
    issues.push(`lint_failed: ${name}: ${detail}`);
  };

  // Completude (#2317). Sem HTML local ela não roda, e o laudo não pode sair `ran`.
  let completeness: TestEmailLintReport["completeness"] = "unknown";
  const finalHtml = resolve(internal, "newsletter-final.html");
  if (existsSync(finalHtml) && statSync(finalHtml).size > 0) {
    completeness = classifyFetchCompleteness(body.length, statSync(finalHtml).size);
  } else {
    fail("completeness", "newsletter-final.html ausente ou vazio");
  }

  const publicImages = readIfExists(resolve(editionDir, "06-public-images.json"));

  /** Roda um lint e devolve os achados crus, ou `null` quando ele não rodou. */
  const lint = (name: LintName, script: string, args: string[], out: string): RawIssue[] | null => {
    rmSync(out, { force: true });
    const r = deps.run(script, [...args, "--out", out]);
    // Exceção não tratada também sai 1: só o JSON novo prova que rodou.
    let parsed: { issues?: unknown } | null = null;
    try {
      parsed = JSON.parse(readFileSync(out, "utf8")) as { issues?: unknown };
    } catch {
      parsed = null;
    }
    if ((r.code !== 0 && r.code !== 1) || !Array.isArray(parsed?.issues)) {
      fail(name, `exit ${r.code}: ${r.stderr.trim().slice(-300) || "sem JSON de saída"}`);
      return null;
    }
    lints[name] = { ran: true, exit: r.code };
    return parsed.issues as RawIssue[];
  };
  const out = (stem: string) => resolve(internal, `${stem}-${edition}.json`);
  const source = resolve(editionDir, "02-reviewed.md");

  // Assunto (#1645): sem os dois lados o lint pularia o check calado.
  const fromFetch = opts.subjectReceivedFile ? null : subjectFromFetch(internal, emailFile, body.length);
  const received = opts.subjectReceivedFile ?? (fromFetch && "path" in fromFetch ? fromFetch.path : null);
  const expected = opts.subjectExpectedFile;
  const subjectArgs: string[] = [];
  if (received && expected && existsSync(received) && existsSync(expected)) {
    subjectArgs.push("--subject-received-file", resolve(received), "--subject-expected-file", resolve(expected));
    if (opts.prevTitleFile) subjectArgs.push("--prev-title-file", resolve(opts.prevTitleFile));
  } else {
    const why = fromFetch && "why" in fromFetch ? ` (${fromFetch.why})` : "";
    fail("subject", `assunto recebido ou esperado indisponível: --subject-received-file / --subject-expected-file${why}`);
  }

  const content = lint(
    "content",
    "lint-test-email.ts",
    ["--email-file", dump, "--source-md", source, "--edition", edition, ...subjectArgs],
    out("lint-result"),
  );
  if (content) issues.push(...mapIssues("content", content));

  const common = ["--email-file", dump, "--source-md", source];
  let structure = lint("structure", "lint-test-email-structure.ts", common, out("lint-structure"));
  // Fetch truncado: `section_missing` é artefato do corte (o JSON fica para debug).
  if (completeness === "incomplete") structure = structure?.filter((i) => i.type !== "section_missing") ?? null;
  if (structure) issues.push(...mapIssues("structure", structure));

  const encoding = lint("encoding", "lint-test-email-encoding.ts", common, out("lint-encoding"));
  if (encoding) issues.push(...mapIssues("encoding", encoding));

  const links = lint("link_tracking", "lint-test-email-link-tracking.ts", ["--email-file", dump], out("lint-link-tracking"));
  // Zero URL extraída = o lint não viu o corpo.
  if (links && JSON.parse(readFileSync(out("lint-link-tracking"), "utf8")).total_urls_extracted === 0) {
    fail("link_tracking", "nenhuma URL extraída do corpo");
  } else if (links) {
    const sources = ["newsletter-final-kit.html", "newsletter-final.html"]
      .map((f) => readIfExists(resolve(internal, f)))
      .join("\n");
    for (const link of links) {
      const url = s(link.url);
      const rebuilt = link.type === "link_dead" ? reconstructDecodedUrl(url, sources) : null;
      let artifact = false;
      if (rebuilt) {
        try {
          artifact = await deps.resolves(rebuilt);
        } catch {
          artifact = false;
        }
      }
      issues.push(
        ...(artifact
          ? [`info:link_decode_artifact: ${url} → provável double-decode do dump, URL reconstruída '${rebuilt}' resolve normalmente; ver #4694`]
          : mapIssues("link_tracking", [link])),
      );
    }
  }

  const images = lint(
    "image_freshness",
    "lint-test-email-image-freshness.ts",
    ["--email-file", dump, "--edition-dir", editionDir],
    out("lint-image-freshness"),
  );
  if (images) issues.push(...mapIssues("image_freshness", images, publicImages));

  // Tamanho (#9277): o `fetch-test-email.ts` já mediu a parte HTML real; só
  // mede de novo com número novo na linha ou sem laudo deste e-mail.
  const sizeFile = out("lint-size");
  let size: RawIssue[] | null = null;
  if (!opts.sizeEstimate && !opts.htmlBytes && existsSync(sizeFile) && statSync(sizeFile).mtimeMs >= statSync(emailFile).mtimeMs) {
    try {
      const parsed = JSON.parse(readFileSync(sizeFile, "utf8")) as { issues?: unknown };
      if (Array.isArray(parsed.issues)) size = parsed.issues as RawIssue[];
    } catch {
      size = null;
    }
    if (size) lints.size = { ran: true };
  }
  if (!size) {
    size = lint(
      "size",
      "lint-test-email-size.ts",
      [
        ...(opts.htmlBytes ? ["--html-bytes", opts.htmlBytes] : []),
        ...(opts.sizeEstimate ? ["--size-estimate", opts.sizeEstimate] : []),
        "--email-file",
        dump,
        "--local-html",
        resolve(internal, "newsletter-final-kit.html"),
      ],
      sizeFile,
    );
  }
  if (size) issues.push(...mapIssues("size", size));

  const failed = Object.keys(lints).filter((n) => !lints[n].ran);
  const report: TestEmailLintReport = {
    edition,
    generated_at: new Date().toISOString(),
    email_sha256: createHash("sha256").update(body).digest("hex"),
    email_bytes: body.length,
    dump_file: dump,
    completeness,
    status: failed.length > 0 ? "lint_failed" : completeness === "incomplete" ? "truncated_fetch" : "ran",
    lints,
    failed,
    issues,
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n");
  return report;
}

async function main(argv: string[]): Promise<number> {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) return exit;
  const a = parseArgsSimple(argv);
  if (!a["edition-dir"] || !a["email-file"] || !existsSync(resolve(a["edition-dir"], "_internal"))) {
    console.error(
      "uso: run-test-email-lints.ts --edition-dir <dir> --email-file <corpo> --subject-expected-file <f> " +
        "[--subject-received-file <f>] [--prev-title-file <f>] [--size-estimate N] [--html-bytes N]",
    );
    return 2;
  }
  try {
    const r = await runTestEmailLints({
      editionDir: a["edition-dir"],
      emailFile: a["email-file"],
      subjectExpectedFile: a["subject-expected-file"],
      subjectReceivedFile: a["subject-received-file"],
      prevTitleFile: a["prev-title-file"],
      sizeEstimate: a["size-estimate"],
      htmlBytes: a["html-bytes"],
    });
    const lint_report = testEmailReportPath(resolve(a["edition-dir"]));
    console.log(JSON.stringify({ lint_report, status: r.status, failed: r.failed, issues: r.issues }));
    return r.failed.length > 0 ? 1 : 0;
  } catch (e) {
    console.error(`run-test-email-lints: ${(e as Error).message}`);
    return 2;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
