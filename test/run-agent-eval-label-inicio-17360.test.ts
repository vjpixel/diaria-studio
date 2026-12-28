/**
 * test/run-agent-eval-label-inicio-17360.test.ts (#17360)
 *
 * `--live` tira a label `agent-eval:passed` no início da rodada. O script roda
 * de verdade com um `gh` falso no PATH; `--editions-dir` vazio faz a rodada
 * abortar antes de qualquer chamada ao modelo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function run(deleteFails: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "agent-eval-label-"));
  try {
    writeFileSync(join(dir, "gh"), FAKE_GH, { mode: 0o755 });
    const log = join(dir, "gh.log");
    const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve("scripts/run-agent-eval-for-pr.ts"), "--pr", "1", "--live", "--editions-dir", join(dir, "vazio")],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, GH_LOG: log, GH_HEAD: head, GH_DELETE_FAILS: deleteFails ? "1" : "" },
      },
    );
    return { status: r.status, stderr: r.stderr, calls: existsSync(log) ? readFileSync(log, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("label antiga no início da rodada --live (#17360)", { skip: process.platform === "win32" }, () => {
  it("sai mesmo quando a rodada aborta antes do modelo", () => {
    const r = run(false);
    assert.equal(r.status, 1);
    assert.match(r.calls, /-X DELETE .*labels\/agent-eval%3Apassed/);
    assert.match(r.stderr, /Nenhuma edição de referência/);
  });

  it("remoção recusada: para ali, sem seguir a rodada", () => {
    const r = run(true);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /continua na PR #1/);
    assert.doesNotMatch(r.stderr, /Nenhuma edição de referência/);
  });
});
