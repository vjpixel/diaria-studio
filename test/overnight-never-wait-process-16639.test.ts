/**
 * #16639 / #16629 — os dois hooks rodados como processo, com o JSON no stdin.
 * `CLAUDE_PROJECT_DIR` aponta para um repo temporário com o marker de teste.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { localMachineTag } from "../.claude/hooks/lib/overnight-autonomous-session.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SID = "sessao-da-rodada";
const PERMISSION = "deny-permission-overnight-autonomous.mjs";
const STOP = "block-text-question-overnight-autonomous.mjs";

describe("hooks da fase autônoma como processo", () => {
  let project: string;
  before(() => {
    project = mkdtempSync(join(tmpdir(), "never-wait-proc-16639-"));
    execFileSync("git", ["init", "--quiet"], { cwd: project, timeout: 10_000, windowsHide: true });
    mkdirSync(join(project, "data", "overnight"), { recursive: true });
    writeFileSync(
      join(project, "data", "overnight", `.active-session-${localMachineTag()}.${SID}.json`),
      JSON.stringify({ session_id: SID, phase: "autonomous", started_at: new Date().toISOString() }),
    );
  });
  after(() => rmSync(project, { recursive: true, force: true }));

  const run = (hook: string, input: string) =>
    spawnSync(process.execPath, [join(ROOT, ".claude", "hooks", hook)], {
      input,
      cwd: tmpdir(),
      env: { ...process.env, CLAUDE_PROJECT_DIR: project },
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });

  it("PermissionRequest nega a sessão da rodada", () => {
    const result = run(PERMISSION, JSON.stringify({ session_id: SID, tool_name: "Edit" }));
    assert.equal(JSON.parse(result.stdout).hookSpecificOutput.decision.behavior, "deny", result.stderr);
  });

  it("Stop devolve a pergunta", () => {
    const result = run(
      STOP,
      JSON.stringify({ session_id: SID, last_assistant_message: "Posso seguir?", transcript_path: "/nao/existe" }),
    );
    assert.equal(JSON.parse(result.stdout).decision, "block", result.stderr);
  });

  it("outra sessão ou já devolvida: exit 0 sem saída", () => {
    const cases = [
      [PERMISSION, JSON.stringify({ session_id: "outra", tool_name: "Bash" })],
      [STOP, JSON.stringify({ session_id: SID, stop_hook_active: true, last_assistant_message: "Posso?" })],
    ];
    for (const [hook, input] of cases) {
      const result = run(hook, input);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
    }
  });

  it("entrada inválida: exit 0, sem decisão, com aviso (#17625)", () => {
    for (const hook of [PERMISSION, STOP]) {
      const result = run(hook, "{quebrado");
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(Object.keys(JSON.parse(result.stdout)), ["systemMessage"]);
    }
  });

  it("registrados em settings.json, sem mudar o que é permitido", () => {
    const settings = JSON.parse(readFileSync(join(ROOT, ".claude", "settings.json"), "utf8"));
    assert.match(JSON.stringify(settings.hooks.PermissionRequest), /deny-permission-overnight-autonomous/);
    assert.match(JSON.stringify(settings.hooks.Stop), /block-text-question-overnight-autonomous/);
    assert.ok(settings.permissions.ask.includes("Bash(git push *--force*)"));
  });
});
