#!/usr/bin/env npx tsx
/**
 * check-continuo-review-stale.ts (#8445)
 *
 * CLI de `scripts/lib/continuo-review-staleness.ts`. Consumido por
 * `hermes/scripts/continuo-pr-review.sh` no ramo "PR já tem review": se a
 * revisão é de um SHA anterior ao HEAD atual, a PR precisa de review novo em
 * vez de ir direto ao portão de merge (que só vai escalar por "HEAD mudou").
 *
 * Uso: npx tsx scripts/check-continuo-review-stale.ts --pr 8381 [--git-cwd DIR] [--base-ref origin/master] [--carry-over-only]
 *
 * Saída: JSON `{pr, verdict, reason, currentHeadSha, reviewedHeadSha}`.
 * Exit: 0 = fresh, unknown ou stale-com-tentativas-esgotadas (manter o caminho de sempre),
 *       10 = stale (re-revisar), 2 = uso inválido, 3 = gh falhou/payload ruim,
 *       11 = stale só por merge da base (#14667): o diff da PR contra a base
 *            (`--base-ref`, default `origin/<baseRefName>`, no checkout
 *            `--git-cwd`, default cwd) tem o mesmo patch-id no SHA revisado com
 *            approve e no HEAD atual. O JSON traz `carryOverComment`, o corpo
 *            com o marcador transportado que o chamador posta. Não consome
 *            tentativa.
 *       NUNCA 1 pra stale: exceção não tratada do Node sai 1 (review da PR #8451).
 *       O chamador só re-revisa em 10; qualquer outro código mantém o caminho seguro.
 *       Teto de MAX_RE_REVIEW_ATTEMPTS por PR+SHA (estado em --attempts-file).
 *       `--carry-over-only` (#14773): stale sem transporte sai 0 em vez de 10 e
 *       não consome tentativa (a volta no mesmo tick só quer o 11).
 *       `--peek` (#16548): mesmo veredito, sem consumir; o chamador registra
 *       depois de ler a PR, com `--record`.
 *       `--record attempt|read-failure --pr N --sha SHA` (#16548): sem `gh`;
 *       grava a tentativa (antes da sessão) ou a falha de leitura. 0 = gravado,
 *       3 = não gravado (teto, arquivo ilegível ou sem escrita). Após
 *       MAX_PRE_REVIEW_FAILURES falhas o `--peek` sai 0 e a PR vai ao portão.
 */
import { spawnSync } from "node:child_process";
import { isMainModule, parseArgs, refuseDryRun } from "./lib/cli-args.ts";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  addPreReviewFailure,
  attemptsFilePath,
  buildCarryOverCommentBody,
  CARRY_OVER_EXIT_CODE,
  consumeReReviewAttempt,
  decideReviewCarryOver,
  evaluateReviewStaleness,
  parsePatchIdOutput,
  reReviewBlockedReason,
  STALE_EXIT_CODE,
  type ReReviewAttempts,
} from "./lib/continuo-review-staleness.ts";
import { extractIndependentReviewHeadSha, extractIndependentReviewVerdict } from "./lib/pr-review-authenticity.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** #14667: `git patch-id --verbatim` do diff da PR (`<base>...<sha>`, três
 *  pontos) no checkout `cwd`. `--verbatim`, não `--stable`: o `--stable`
 *  descarta espaço em branco, e um push só de espaço (string literal,
 *  indentação de YAML/Python) herdaria o approve de um conteúdo diferente.
 *  `null` em qualquer falha: commit ausente, base ausente, diff vazio. Falha
 *  aqui só desliga o transporte (re-review de sempre), nunca vira merge. */
export function prDiffPatchId(cwd: string, baseRef: string, sha: string): string | null {
  const diff = spawnSync("git", ["diff", `${baseRef}...${sha}`], {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (diff.error || diff.status !== 0 || !diff.stdout) return null;
  const pid = spawnSync("git", ["patch-id", "--verbatim"], {
    cwd,
    input: diff.stdout,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  if (pid.error || pid.status !== 0) return null;
  return parsePatchIdOutput(pid.stdout);
}

/** `null` = arquivo ilegível: NUNCA zera o teto. */
function readAttempts(file: string): ReReviewAttempts | null {
  try {
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as ReReviewAttempts) : {};
  } catch {
    return null;
  }
}

function writeAttempts(attemptsFile: string, state: ReReviewAttempts): boolean {
  try {
    mkdirSync(dirname(attemptsFile), { recursive: true });
    // escrita atômica: leitor concorrente (o detector diário) nunca vê JSON truncado
    const tmp = `${attemptsFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, attemptsFile);
    return true;
  } catch {
    return false;
  }
}

function record(file: string, kind: string, pr: number, sha: string | undefined): never {
  if (!sha || (kind !== "attempt" && kind !== "read-failure")) {
    console.error("[check-continuo-review-stale] uso: --record attempt|read-failure --pr N --sha SHA");
    process.exit(2);
  }
  const state = readAttempts(file);
  let next: ReReviewAttempts | null = null;
  if (state && kind === "read-failure") next = addPreReviewFailure(state, pr, sha, Date.now());
  else if (state) {
    const consumed = consumeReReviewAttempt(state, pr, sha);
    next = consumed.allowed ? consumed.next : null;
  }
  const recorded = next !== null && writeAttempts(file, next);
  console.log(JSON.stringify({ pr, sha, record: kind, recorded }));
  process.exit(recorded ? 0 : 3);
}

function main(): void {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const pr = Number(values["pr"]);
  if (!Number.isInteger(pr) || pr <= 0) {
    console.error("[check-continuo-review-stale] uso: --pr N");
    process.exit(2);
  }
  // mesma resolução (relativa ao REPO, nunca ao cwd) do detector check-continuo-stale-review-health.ts —
  // se divergissem, o detector leria um arquivo diferente do que o merger grava.
  const attemptsFile = resolve(values["attempts-file"] ?? attemptsFilePath(REPO_ROOT));
  if (values["record"] || flags.has("record")) record(attemptsFile, values["record"] ?? "", pr, values["sha"]);
  const res = spawnSync("gh", ["pr", "view", String(pr), "--json", "headRefOid,baseRefName,comments"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error || res.status !== 0) {
    console.error(`[check-continuo-review-stale] gh pr view falhou: ${res.error?.message ?? res.stderr}`);
    process.exit(3);
  }
  let payload: { headRefOid?: unknown; baseRefName?: unknown; comments?: unknown };
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    console.error("[check-continuo-review-stale] JSON malformado de gh pr view");
    process.exit(3);
  }
  const currentHeadSha = typeof payload.headRefOid === "string" ? payload.headRefOid : null;
  const reviewedHeadSha = extractIndependentReviewHeadSha(payload.comments);
  const result = evaluateReviewStaleness({ currentHeadSha, reviewedHeadSha });
  if (result.verdict !== "stale" || !currentHeadSha) {
    console.log(JSON.stringify({ pr, ...result, currentHeadSha, reviewedHeadSha }));
    process.exit(0);
  }
  // #14667: HEAD novo que só traz a base mergeada (update-branch do #13641)
  // não precisa de sessão de review: o diff da PR é o mesmo que já teve approve.
  // Decidido ANTES do teto de tentativas, e sem consumir tentativa.
  if (reviewedHeadSha) {
    const baseRefName = typeof payload.baseRefName === "string" && payload.baseRefName ? payload.baseRefName : null;
    const baseRef = values["base-ref"] ?? (baseRefName ? `origin/${baseRefName}` : null);
    const gitCwd = resolve(values["git-cwd"] ?? process.cwd());
    const reviewedPatchId = baseRef ? prDiffPatchId(gitCwd, baseRef, reviewedHeadSha) : null;
    const currentPatchId = baseRef ? prDiffPatchId(gitCwd, baseRef, currentHeadSha) : null;
    const carry = decideReviewCarryOver({
      reviewedVerdict: extractIndependentReviewVerdict(payload.comments),
      reviewedPatchId,
      currentPatchId,
    });
    if (carry.carry && currentPatchId) {
      const runId = `${Math.floor(Date.now() / 1000)}-${process.pid}-carry${Math.floor(Math.random() * 1e6)}`;
      const at = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      const carryOverComment = buildCarryOverCommentBody({
        currentHeadSha,
        reviewedHeadSha,
        patchId: currentPatchId,
        runId,
        at,
      });
      console.log(JSON.stringify({ pr, ...result, carryOver: true, carryReason: carry.reason, patchId: currentPatchId, currentHeadSha, reviewedHeadSha, carryOverComment }));
      process.exit(CARRY_OVER_EXIT_CODE);
    }
    result.reason += ` — sem transporte: ${carry.reason}`;
  }
  // #14773: `--carry-over-only` (volta no mesmo tick do continuo-pr-review.sh
  // depois do update-branch) só quer saber se o approve transporta. Sem
  // transporte, sai 0 SEM consumir tentativa de re-review: quem consome é o
  // fluxo normal do próximo tick, que de fato roda a sessão de review.
  if (flags.has("carry-over-only")) {
    console.log(JSON.stringify({ pr, ...result, carryOver: false, reReview: false, currentHeadSha, reviewedHeadSha }));
    process.exit(0);
  }
  // stale: só re-revisa se ainda há tentativa pra este PR+SHA, e só se conseguir
  // GRAVAR o consumo — sem persistência não há teto, e sem teto o laço de custo volta.
  const state = readAttempts(attemptsFile);
  if (!state) {
    // Estado ilegível NUNCA reseta o teto: zerar aqui reabriria o laço de custo que o teto
    // existe pra impedir. Caminho seguro (sem re-review); o gate escala como sempre.
    console.log(JSON.stringify({ pr, ...result, reReview: false, currentHeadSha, reviewedHeadSha, reason: result.reason + " — arquivo de estado das tentativas ilegível, mantendo caminho seguro" }));
    process.exit(0);
  }
  const blocked = reReviewBlockedReason(state, pr, currentHeadSha);
  const reReview = !blocked && (flags.has("peek") || writeAttempts(attemptsFile, consumeReReviewAttempt(state, pr, currentHeadSha).next));
  console.log(JSON.stringify({ pr, ...result, reReview, currentHeadSha, reviewedHeadSha, ...(blocked ? { reason: `${result.reason} — ${blocked}, mantendo caminho seguro` } : {}) }));
  process.exit(reReview ? STALE_EXIT_CODE : 0);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "check-continuo-review-stale.ts", ["record"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) main();
