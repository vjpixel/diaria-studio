/**
 * test/review-session-avisos-16472.test.ts (#16472)
 *
 * Cerca de código fechada no texto publicado, aviso quando o `gh` falha na
 * busca da origem, e o review do contínuo parando sem título/corpo.
 */
import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findOrigin } from "../hermes/scripts/lib/publish-daily-findings.mjs";
import { sanitizePublicText } from "../hermes/scripts/lib/public-text.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("#16472 cerca de código no texto publicado", () => {
  it("texto acima do limite com cerca aberta sai com a cerca fechada", () => {
    const long = `intro\n\n\`\`\`\`ts\n${"x\n".repeat(40_000)}\`\`\`\`\nfim`;
    const out = sanitizePublicText(long);
    assert.ok(out.endsWith("x\n````"), out.slice(-20));
    assert.ok(out.length <= 60_005);
  });
  it("cerca ~~~ cortada no meio da linha ganha a quebra antes do fechamento", () => {
    assert.equal(sanitizePublicText("~~~\nabcdef", 7), "~~~\nabc\n~~~");
  });
  it("cerca já fechada não ganha outra", () => {
    assert.equal(sanitizePublicText("```\na\n```\n"), "```\na\n```\n");
  });
});

describe("#16472 findOrigin", () => {
  const run = (gh: () => string) => {
    const warn = mock.method(console, "error", () => {});
    try {
      const origin = findOrigin("a".repeat(40), gh);
      return { origin, warnings: warn.mock.calls.map((c) => String(c.arguments[0])) };
    } finally {
      warn.mock.restore();
    }
  };
  it("falha do gh produz aviso com o motivo", () => {
    const r = run(() => {
      throw new Error("HTTP 502\ndetalhe");
    });
    assert.deepEqual(r.origin, { pr: "desconhecida", trilha: "desconhecida" });
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /AVISO.*HTTP 502$/);
  });
  it("PR não encontrada não avisa", () => {
    assert.deepEqual(run(() => "[]").warnings, []);
  });
});

/** Roda o trecho real do script, de `PR_DATA=` ao fim da guarda, com as funções trocadas. */
function guard(failingLabel: string): string {
  const src = readFileSync(join(ROOT, "hermes", "scripts", "continuo-pr-review.sh"), "utf8");
  const start = src.indexOf("  PR_DATA=$(review_delimit titulo");
  const end = src.indexOf('  PROMPT="Você é o review externo', start);
  assert.ok(start > 0 && end > start, "trecho não encontrado no script");
  const script = `set -euo pipefail
review_delimit() { [ "$1" != '${failingLabel}' ] || return 1; echo "$1"; }
review_pr_discussion() { echo discussao; }
review_snapshot() { :; }; review_project_rules() { :; }; review_material() { :; }
log_infra_error() { echo "infra: $2"; }
cleanup_review_work_dir() { :; }
PR=1 PR_TITLE=t PR_BODY=c REVIEW_WORK_DIR=/nao-usado REVIEW_WORK_TREE=/x REVIEW_CWD=. BASE_SHA=a HEAD_SHA=b INFRA_ERRORS=0
for _ in 1; do
  set +e
${src.slice(start, end)}
  echo "segue para o review"
done`;
  const r = spawnSync("bash", ["-c", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

describe("#16472 continuo-pr-review.sh sem título ou corpo", { skip: process.platform === "win32" }, () => {
  for (const label of ["titulo", "corpo"]) {
    it(`falha ao delimitar o ${label}: pula a PR, mesmo com a discussão lida`, () => {
      assert.equal(guard(label).trim(), "infra: review_material_rc=0 pr_data_rc=1");
    });
  }
  it("sem falha: segue para o review", () => {
    assert.equal(guard("nenhum").trim(), "segue para o review");
  });
});
