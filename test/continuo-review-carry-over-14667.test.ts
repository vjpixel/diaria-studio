/**
 * test/continuo-review-carry-over-14667.test.ts (#14667)
 *
 * Regressão do `re-review-esgotado` da PR #14614: o `update-branch` do #13641
 * mergeava a base na branch (HEAD 8fc461e4 → 1e5886e8, só "Merge branch
 * 'master'"), o review ficava `stale`, e cada merge da base custava uma
 * sessão de review paga sobre o MESMO diff. Duas falhas de sessão nesse SHA
 * esgotaram o teto do #8445 e a PR escalou. O transporte reaproveita o
 * approve quando o diff da PR contra a base tem o mesmo patch-id nos dois SHAs.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCarryOverCommentBody,
  CARRY_OVER_EXIT_CODE,
  decideReviewCarryOver,
  evaluateReviewStaleness,
  parsePatchIdOutput,
  STALE_EXIT_CODE,
} from "../scripts/lib/continuo-review-staleness.ts";
import {
  classifyReviewComment,
  extractIndependentReviewHeadSha,
  extractIndependentReviewVerdict,
} from "../scripts/lib/pr-review-authenticity.ts";
import { prDiffPatchId } from "../scripts/check-continuo-review-stale.ts";

const SKIP_WIN32 = process.platform === "win32" && "#11243: roda bash/jq do script do continuo (300, Linux)";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REVIEW_SH = join(ROOT, "hermes", "scripts", "continuo-pr-review.sh");
const review = readFileSync(REVIEW_SH, "utf8");

const R = "8fc461e4d9961b366c78c858c6811cf0445c9fb0";
const H = "1e5886e888455d86a67dac05e5fadb2b4c2bb051";
const P = "64a4301caf6b6389f12059fb3f2fe30832e925e5";

describe("#14667 — decisão de transporte (pura)", () => {
  it("approve + mesmo patch-id → transporta", () => {
    assert.equal(decideReviewCarryOver({ reviewedVerdict: "approve", reviewedPatchId: P, currentPatchId: P }).carry, true);
  });
  it("reject nunca é transportado", () => {
    assert.equal(decideReviewCarryOver({ reviewedVerdict: "reject", reviewedPatchId: P, currentPatchId: P }).carry, false);
  });
  it("veredito ausente (marcador legado) não transporta", () => {
    assert.equal(decideReviewCarryOver({ reviewedVerdict: null, reviewedPatchId: P, currentPatchId: P }).carry, false);
  });
  it("patch-id diferente ou ilegível → re-review de sempre", () => {
    assert.equal(decideReviewCarryOver({ reviewedVerdict: "approve", reviewedPatchId: P, currentPatchId: "a".repeat(40) }).carry, false);
    assert.equal(decideReviewCarryOver({ reviewedVerdict: "approve", reviewedPatchId: null, currentPatchId: P }).carry, false);
    assert.equal(decideReviewCarryOver({ reviewedVerdict: "approve", reviewedPatchId: P, currentPatchId: null }).carry, false);
  });
  it("parsePatchIdOutput lê o 1º campo e rejeita vazio/lixo", () => {
    assert.equal(parsePatchIdOutput(`${P} 0000000000000000000000000000000000000000\n`), P);
    assert.equal(parsePatchIdOutput(""), null);
    assert.equal(parsePatchIdOutput("fatal: bad revision"), null);
  });
  it("exit code do transporte é distinto de stale (10) e de crash (1)", () => {
    assert.equal(CARRY_OVER_EXIT_CODE, 11);
    assert.notEqual(CARRY_OVER_EXIT_CODE, STALE_EXIT_CODE);
  });
});

describe("#14667 — o comentário transportado é lido pelo gate como review do HEAD atual", () => {
  it("cenário #14614: marcador approve em R, transporte para H → não-stale, approve, head=H", () => {
    const body = buildCarryOverCommentBody({
      currentHeadSha: H,
      reviewedHeadSha: R,
      patchId: P,
      runId: "1764665000-123-carry42",
      at: "2026-12-02T10:43:00Z",
    });
    assert.equal(classifyReviewComment(body), "independent-review");
    const comments = [
      {
        authorAssociation: "OWNER",
        body: `Review automatizado (1 agente, effort low): approve\n<!-- continuo-review: run=1-2-3 at=2026-12-02T08:42:42Z verdict=approve head=${R} -->`,
      },
      { authorAssociation: "OWNER", body },
    ];
    assert.equal(extractIndependentReviewVerdict(comments), "approve");
    assert.equal(extractIndependentReviewHeadSha(comments), H);
    assert.equal(
      evaluateReviewStaleness({ currentHeadSha: H, reviewedHeadSha: extractIndependentReviewHeadSha(comments) }).verdict,
      "fresh",
    );
  });
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} falhou: ${r.stderr}`);
  return r.stdout.trim();
}

describe("#14667 — patch-id do diff da PR num repo git real", () => {
  it("merge da base sem conflito mantém o patch-id; mudança no merge ou commit novo muda", () => {
    const dir = mkdtempSync(join(tmpdir(), "carry-14667-"));
    try {
      git(dir, "init", "-q", "-b", "master");
      git(dir, "config", "user.email", "t@example.com");
      git(dir, "config", "user.name", "t");
      git(dir, "config", "commit.gpgsign", "false");
      writeFileSync(join(dir, "a.txt"), "a\n");
      writeFileSync(join(dir, "b.txt"), "b\n");
      git(dir, "add", ".");
      git(dir, "commit", "-q", "-m", "base");
      git(dir, "checkout", "-q", "-b", "pr");
      writeFileSync(join(dir, "a.txt"), "a\nmudança da PR\n");
      git(dir, "commit", "-q", "-am", "pr");
      const reviewed = git(dir, "rev-parse", "HEAD");
      git(dir, "checkout", "-q", "master");
      writeFileSync(join(dir, "b.txt"), "b\nmaster andou\n");
      git(dir, "commit", "-q", "-am", "master andou");
      git(dir, "checkout", "-q", "pr");
      git(dir, "merge", "-q", "--no-edit", "master");
      const merged = git(dir, "rev-parse", "HEAD");
      assert.notEqual(merged, reviewed);

      const pReviewed = prDiffPatchId(dir, "master", reviewed);
      const pMerged = prDiffPatchId(dir, "master", merged);
      assert.ok(pReviewed, "patch-id do SHA revisado ilegível");
      assert.equal(pMerged, pReviewed, "merge só da base tem de manter o patch-id (o caso #14614)");

      // commit novo da PR depois do merge: conteúdo mudou → sem transporte
      writeFileSync(join(dir, "a.txt"), "a\nmudança da PR\nmais uma\n");
      git(dir, "commit", "-q", "-am", "push novo");
      const pushed = git(dir, "rev-parse", "HEAD");
      assert.notEqual(prDiffPatchId(dir, "master", pushed), pReviewed);

      // push só de espaço em branco (fim de linha, indentação) → sem transporte.
      // `--stable` daria o mesmo patch-id aqui; `--verbatim` não (review do #14776).
      git(dir, "reset", "-q", "--hard", merged);
      writeFileSync(join(dir, "a.txt"), "a\nmudança da PR \n");
      git(dir, "commit", "-q", "-am", "só espaço no fim");
      assert.notEqual(prDiffPatchId(dir, "master", git(dir, "rev-parse", "HEAD")), pReviewed, "espaço no fim de linha não pode herdar o approve");
      git(dir, "reset", "-q", "--hard", merged);
      writeFileSync(join(dir, "a.txt"), "a\n  mudança da PR\n");
      git(dir, "commit", "-q", "-am", "só indentação");
      assert.notEqual(prDiffPatchId(dir, "master", git(dir, "rev-parse", "HEAD")), pReviewed, "indentação não pode herdar o approve");

      // merge que também muda arquivo da PR (amend no commit de merge) → sem transporte
      git(dir, "reset", "-q", "--hard", merged);
      writeFileSync(join(dir, "c.txt"), "entrou escondido no merge\n");
      git(dir, "add", "c.txt");
      git(dir, "commit", "-q", "--amend", "--no-edit");
      const sneaky = git(dir, "rev-parse", "HEAD");
      assert.notEqual(prDiffPatchId(dir, "master", sneaky), pReviewed);

      // SHA ausente no checkout → null (desliga o transporte, nunca vira merge)
      assert.equal(prDiffPatchId(dir, "master", "f".repeat(40)), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#14667 — ligação no continuo-pr-review.sh", { skip: SKIP_WIN32 }, () => {
  it("o checker recebe o checkout da PR e o rc 11 posta o transporte antes do gate", () => {
    assert.match(review, /STALE_OUT=\$\(npx tsx scripts\/check-continuo-review-stale\.ts --pr "\$PR" --git-cwd "\$REVIEW_CWD"/);
    const carry = review.indexOf('if [ "$STALE_RC" -eq 11 ] && ! post_review_carry_over "$PR" "$STALE_OUT"; then');
    const gate = review.indexOf('try_merge_gate "$PR"', carry);
    assert.ok(carry > 0, "ramo do rc 11 não encontrado");
    assert.ok(gate > carry, "o transporte tem de vir antes do gate");
  });

  function extractFn(name: string): string {
    const start = review.indexOf(`${name}() {`);
    assert.ok(start >= 0, `função ${name} não encontrada`);
    const end = review.indexOf("\n}\n", start);
    return review.slice(start, end + 3);
  }

  function runCarry(ghRc: number, staleOut: string): { status: number | null; stdout: string; stderr: string } {
    const script = `set -euo pipefail
INFRA_ERRORS=0
log_infra_error() { echo "LOG $1 $2" >&2; }
gh() { echo "GH $*" >&2; echo "https://github.com/x/y/pull/9#issuecomment-1"; return ${ghRc}; }
${extractFn("post_review_carry_over")}
if post_review_carry_over 14614 "$STALE_OUT"; then echo "RET=0 INFRA=$INFRA_ERRORS"; else echo "RET=1 INFRA=$INFRA_ERRORS"; fi
`;
    const r = spawnSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, STALE_OUT: staleOut } });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  }

  it("posta o corpo do JSON e não imprime nada no stdout entregue", () => {
    const body = buildCarryOverCommentBody({ currentHeadSha: H, reviewedHeadSha: R, patchId: P, runId: "1-2-carry3", at: "2026-12-02T10:43:00Z" });
    const r = runCarry(0, JSON.stringify({ pr: 14614, carryOver: true, carryOverComment: body }));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "RET=0 INFRA=0");
    assert.match(r.stderr, /GH pr comment 14614 --body Review transportado/);
    assert.match(r.stderr, new RegExp(`verdict=approve head=${H}`));
  });

  it("falha do gh pr comment → retorna 1, conta infra e loga (o chamador pula a PR, sem gate)", () => {
    const body = buildCarryOverCommentBody({ currentHeadSha: H, reviewedHeadSha: R, patchId: P, runId: "1-2-carry3", at: "2026-12-02T10:43:00Z" });
    const r = runCarry(1, JSON.stringify({ carryOverComment: body }));
    assert.equal(r.stdout.trim(), "RET=1 INFRA=1");
    assert.match(r.stderr, /LOG 14614 review_carry_over_rc=1/);
  });

  it("JSON sem corpo → retorna 1 sem chamar o gh", () => {
    const r = runCarry(0, "{}");
    assert.equal(r.stdout.trim(), "RET=1 INFRA=1");
    assert.doesNotMatch(r.stderr, /GH pr comment/);
    assert.match(r.stderr, /LOG 14614 review_carry_over_body/);
  });
});
