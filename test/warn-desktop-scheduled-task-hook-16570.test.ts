import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { WARNING, scheduledTaskWarning } from "../.claude/hooks/warn-desktop-scheduled-task.mjs";
import { postPublishTaskId } from "../scripts/lib/linkedin-weekly-postpublish.ts";

const HOOK = fileURLToPath(new URL("../.claude/hooks/warn-desktop-scheduled-task.mjs", import.meta.url));
const TOOL = "mcp__scheduled-tasks__create_scheduled_task";
const payload = (taskId: string) => ({ tool_name: TOOL, tool_input: { taskId } });
const run = (input: string) =>
  spawnSync(process.execPath, [HOOK], { input, encoding: "utf8", windowsHide: true });

describe("warn-desktop-scheduled-task (#16570)", () => {
  it("avisa e não decide permissão", () => {
    const res = run(JSON.stringify(payload("diaria-lembrete-entrevistas-270104")));
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout);
    assert.equal(out.systemMessage, WARNING);
    assert.deepEqual(out.hookSpecificOutput, { hookEventName: "PreToolUse", additionalContext: WARNING });
  });

  it("passa calado nas tarefas das skills que dependem do Chrome", () => {
    for (const id of [
      postPublishTaskId("2612-w4"),
      "diaria-linkedin-collab-meu-corte",
      "diaria-linkedin-collab-meu-corte-r2",
      "diaria-capa-yt-meu-corte",
      "diaria-capa-yt-meu-corte-r3",
    ]) {
      assert.equal(scheduledTaskWarning(payload(id)), null, id);
    }
    assert.equal(run(JSON.stringify(payload("diaria-capa-yt-x"))).stdout, "");
  });

  it("payload inválido não bloqueia nem imprime", () => {
    for (const input of ["", "null", "[]"]) {
      const res = run(input);
      assert.equal(res.status, 0, input);
      assert.equal(res.stdout, "", input);
    }
  });

  it("entrada que não é JSON não bloqueia, mas avisa (#17625)", () => {
    const res = run("não é json");
    assert.equal(res.status, 0);
    assert.deepEqual(Object.keys(JSON.parse(res.stdout)), ["systemMessage"]);
  });

  it("está registrado no settings.json com o matcher da ferramenta", () => {
    const settings = JSON.parse(readFileSync(new URL("../.claude/settings.json", import.meta.url), "utf8"));
    const entry = settings.hooks.PreToolUse.find((e: { matcher?: string }) => e.matcher === TOOL);
    assert.match(entry?.hooks[0].args[0] ?? "", /warn-desktop-scheduled-task\.mjs$/);
  });
});
