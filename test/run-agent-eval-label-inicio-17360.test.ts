/**
 * test/run-agent-eval-label-inicio-17360.test.ts (#17360)
 *
 * `--live` tira a label `agent-eval:passed` antes da primeira chamada ao modelo,
 * depois das validações que não gastam cota. O script roda de verdade com `gh` e
 * `claude` falsos (`CLAUDE_BIN`): nenhum modelo é chamado.
 *
 * Forma das respostas do `gh` falso:
 * - `pr view --json`: https://cli.github.com/manual/gh_pr_view
 * - labels: https://docs.github.com/en/rest/issues/labels
 * - contents (`.content` em base64): https://docs.github.com/en/rest/repos/contents
 * - pulls (`.base.sha`): https://docs.github.com/en/rest/pulls/pulls
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const FAKE_GH = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const line = args.join(" ");
fs.appendFileSync(process.env.GH_LOG, line + "\\n");
const flag = process.env.GH_LOG + ".removed";
if (line.startsWith("pr view")) {
  console.log(JSON.stringify({ number: 1, url: "u", title: "t", headRefOid: process.env.GH_HEAD, files: [{ path: ".claude/agents/writer-destaque.md" }] }));
} else if (line.includes(".base.sha")) {
  console.log("b".repeat(40));
} else if (line.includes("/contents/")) {
  console.log(Buffer.from("---\\nmodel: m\\n---\\n" + (line.includes(process.env.GH_HEAD) ? "novo" : "velho")).toString("base64"));
} else if (args.includes("DELETE")) {
  if (process.env.GH_DELETE_FAILS) { console.error("HTTP 500"); process.exit(1); }
  fs.writeFileSync(flag, "");
} else if (line.includes("/labels")) {
  if (!fs.existsSync(flag)) console.log("agent-eval:passed");
} else {
  process.exit(1);
}
`;

const FAKE_CLAUDE = `#!/usr/bin/env node
require("node:fs").appendFileSync(process.env.GH_LOG, "MODELO\\n");
process.exit(1);
`;

/** `edition`: existe uma edição legível, então as validações passam. */
function run({ edition, deleteFails = false, baselineRef = "HEAD" }: { edition: boolean; deleteFails?: boolean; baselineRef?: string }) {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-label-"));
  try {
    writeFileSync(join(dir, "gh"), FAKE_GH, { mode: 0o755 });
    writeFileSync(join(dir, "claude"), FAKE_CLAUDE, { mode: 0o755 });
    const editions = join(dir, "edicoes");
    if (edition) {
      const internal = join(editions, "261210", "_internal");
      mkdirSync(internal, { recursive: true });
      const article = { url: "https://x.com/um", title: "Um", summary: "resumo" };
      writeFileSync(join(internal, "01-approved.json"), JSON.stringify({ highlights: [{ article }] }));
      writeFileSync(join(editions, "261210", "01-categorized.md"), "# pool\n");
    }
    const log = join(dir, "gh.log");
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const r = spawnSync(
      process.execPath,
      [
        "--import", "tsx", resolve("scripts/run-agent-eval-for-pr.ts"), "--pr", "1", "--live",
        "--editions-dir", editions, "--reports-root", join(dir, "relatorios"), "--baseline-ref", baselineRef,
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${dir}${delimiter}${process.env.PATH}`,
          CLAUDE_BIN: join(dir, "claude"),
          GH_LOG: log,
          GH_HEAD: head,
          GH_DELETE_FAILS: deleteFails ? "1" : "",
        },
      },
    );
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: existsSync(log) ? readFileSync(log, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("label antiga na rodada --live (#17360)", { skip: process.platform === "win32" }, () => {
  it("falha de validação (sem edição de referência) mantém a label", () => {
    const r = run({ edition: false });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Nenhuma edição de referência/);
    assert.doesNotMatch(r.calls, /DELETE/);
  });

  it("com as validações ok, a label sai com aviso antes do modelo", () => {
    const r = run({ edition: true });
    assert.equal(r.status, 1);
    assert.match(r.stdout, /label "agent-eval:passed" de rodada anterior removida/);
    assert.match(r.calls, /MODELO/);
    const [before] = r.calls.split("MODELO");
    assert.match(before, /-X DELETE .*labels\/agent-eval%3Apassed/);
  });

  it("--baseline-ref inexistente mantém a label", () => {
    const r = run({ edition: true, baselineRef: "refs/nao-existe" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /nao-existe/);
    assert.doesNotMatch(r.calls, /DELETE|MODELO/);
  });

  it("remoção recusada: para antes do modelo", () => {
    const r = run({ edition: true, deleteFails: true });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /continua na PR #1/);
    assert.doesNotMatch(r.calls, /MODELO/);
  });
});
