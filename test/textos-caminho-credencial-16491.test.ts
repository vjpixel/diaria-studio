/**
 * #16491: o aviso de captura manda conferir no Gmail, as mensagens citam o
 * caminho real da credencial, e o runbook do A/B passa pelo guard do `gh`.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluate, evaluateBodyFileName } from "../.claude/hooks/block-gh-comment-secrets.mjs";
import { wrongMailboxMessage } from "../scripts/capture-subscriber-replies.ts";
import { main } from "../scripts/clarice-replies-triage.ts";
import { formatCapturedLintReport } from "../scripts/lib/captured-replies-lint.ts";
import { GOOGLE_CREDENTIALS_FILE, SECRETS_DIR_OVERRIDE_ENV } from "../scripts/lib/secret-files.ts";

const dir = mkdtempSync(join(tmpdir(), "t16491-"));
writeFileSync(join(dir, GOOGLE_CREDENTIALS_FILE), "{}");
const previous = process.env[SECRETS_DIR_OVERRIDE_ENV];
process.env[SECRETS_DIR_OVERRIDE_ENV] = dir;
after(() => {
  if (previous === undefined) delete process.env[SECRETS_DIR_OVERRIDE_ENV];
  else process.env[SECRETS_DIR_OVERRIDE_ENV] = previous;
  rmSync(dir, { recursive: true, force: true });
});
const expected = join(dir, GOOGLE_CREDENTIALS_FILE);

describe("aviso de captura suspeita (#16491)", () => {
  it("manda conferir no Gmail, sem reler a thread inteira", () => {
    const [head] = formatCapturedLintReport([{}], [{ index: 0, thread_id: "t1", code: "body_empty", message: "corpo vazio" }]);
    assert.match(head, /conferir a thread no Gmail/);
    assert.doesNotMatch(head, /reler em FULL_CONTENT/);
  });
});

describe("mensagens imprimem o caminho resolvido da credencial (#16491)", () => {
  it("capture-subscriber-replies, caixa errada", () => {
    const msg = wrongMailboxMessage();
    assert.ok(msg.includes(expected), msg);
    assert.ok(!msg.includes("data/.credentials.json"));
  });

  it("clarice-replies-triage, nenhuma resposta", async () => {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.join(" "));
    try {
      await main(["--plan-dir", dir, "--db", join(dir, "nao-existe.db")], { reader: { list: async () => [] } });
    } finally {
      console.error = original;
    }
    const msg = lines.find((l) => l.includes("nenhuma resposta encontrada")) ?? "";
    assert.ok(msg.includes(expected), lines.join("\n"));
  });
});

describe("runbook do A/B Jev passa pelo guard do gh (#16491)", () => {
  const md = readFileSync(resolve(import.meta.dirname, "..", "docs", "jev-ab-runbook-8421.md"), "utf8");
  const publish = md.match(/^gh issue comment 8412 .*$/m)?.[0].trim() ?? "";

  it("2º passo: publica um arquivo já gravado, por caminho literal", () => {
    assert.ok(publish && !publish.includes("$"), publish);
    assert.equal(evaluate(publish, dir, () => "relatório"), null);
    assert.ok(!evaluateBodyFileName(publish, dir, { statMtimeMs: () => Date.now() }).deny);
  });

  it("a forma antiga, num comando só, é recusada", () => {
    const old = 'F=/tmp/jev-ab-8412-$(date +%s).md\nnpx tsx x.ts > "$F"\ngh issue comment 8412 --body-file "$F"';
    assert.match(evaluate(old, dir) ?? "", /#16378/);
  });
});
