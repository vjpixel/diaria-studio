import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  evaluateDispatchAttribution,
  extractClaudeCoAuthors,
  modelDisplayName,
  pinnedModelFromFrontmatter,
  readPinnedModel,
  sameModel,
} from "../scripts/lib/dispatch-attribution.mjs";
// @ts-expect-error -- hook .mjs sem .d.mts (TS7016), mesmo padrão de block-writer-destaque-write-path-hook.test.ts.
import { decideDispatchAttribution } from "../.claude/hooks/block-dispatch-dictated-attribution.mjs";

// #15088 — o coordenador (Sonnet) ditou `Co-Authored-By: Claude Sonnet 5.5`
// no prompt de dispatch e o dev-fixer (pinado em Opus) commitou com ele
// (`57c09215c`, PR #14970). O guard nega o dispatch antes de o subagente nascer.

const ROOT = process.cwd();
const HOOK = join(ROOT, ".claude/hooks/block-dispatch-dictated-attribution.mjs");

// Prompt no formato do incidente (rodada 261206d): o coordenador cola a
// atribuição da própria sessão.
const INCIDENT_PROMPT = [
  "Leia `context/overnight-dispatch-rules.md` antes de tudo.",
  "Aplique os findings da PR #14970.",
  "Commits terminam com:",
  "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>",
  "Claude-Session: https://claude.ai/code/session_x",
].join("\n");

const fakeAgents: Record<string, string> = {
  "dev-fixer": "---\nname: dev-fixer\nmodel: claude-opus-5-5\neffort: medium\n---\n# x\n",
  "dev-implementador": "---\nname: dev-implementador\nmodel: claude-opus-5-5\neffort: medium\n---\n",
};
const fakeRead = (p: string) => {
  const name = p.replaceAll("\\", "/").split("/").pop()!.replace(/\.md$/, "");
  if (!(name in fakeAgents)) throw new Error("ENOENT");
  return fakeAgents[name];
};

describe("dispatch-attribution: nomes de modelo (#15088)", () => {
  it("ID pinado vira o nome que o Claude Code põe no trailer", () => {
    assert.equal(modelDisplayName("claude-opus-5-5"), "Claude Opus 5.5");
    assert.equal(modelDisplayName("claude-sonnet-5-5"), "Claude Sonnet 5.5");
    assert.equal(modelDisplayName("claude-haiku-4-5-20251001"), "Claude Haiku 4.5");
    assert.equal(modelDisplayName("claude-fable-5"), "Claude Fable 5");
    assert.equal(modelDisplayName("opus"), "Claude Opus");
    assert.equal(modelDisplayName("gpt-5"), null);
  });

  it("sameModel compara família e versão", () => {
    assert.equal(sameModel("Claude Opus 5.5", "Claude Opus 5.5"), true);
    assert.equal(sameModel("Claude Sonnet 5.5", "Claude Opus 5.5"), false);
    assert.equal(sameModel("Claude Opus 5", "Claude Opus 5.5"), false);
    assert.equal(sameModel("Claude Opus", "Claude Opus 5.5"), true);
  });

  it("extrai as assinaturas Claude do texto, case-insensitive", () => {
    assert.deepEqual(extractClaudeCoAuthors(INCIDENT_PROMPT), ["Claude Sonnet 5.5"]);
    assert.deepEqual(extractClaudeCoAuthors("co-authored-by: claude opus 5.5 <x>"), ["claude opus 5.5"]);
    assert.deepEqual(extractClaudeCoAuthors("Co-Authored-By: Fulano <f@x>"), []);
    assert.deepEqual(extractClaudeCoAuthors("sem nada"), []);
  });

  it("lê o model: do frontmatter", () => {
    assert.equal(pinnedModelFromFrontmatter(fakeAgents["dev-fixer"]), "claude-opus-5-5");
    assert.equal(pinnedModelFromFrontmatter("---\nmodel: \"claude-sonnet-5-5\"\n---\n"), "claude-sonnet-5-5");
    assert.equal(pinnedModelFromFrontmatter("# sem frontmatter"), null);
  });

  it("os dev-* reais do repo têm model: legível", () => {
    for (const a of ["dev-implementador", "dev-fixer", "dev-revisor"]) {
      const m = readPinnedModel(ROOT, a);
      assert.ok(m && modelDisplayName(m), `${a}: ${m}`);
    }
  });
});

describe("evaluateDispatchAttribution (#15088)", () => {
  it("cenário do incidente: Sonnet ditado a dev-fixer pinado em Opus → bloqueia", () => {
    const v = evaluateDispatchAttribution({
      subagentType: "dev-fixer",
      prompt: INCIDENT_PROMPT,
      pinnedModel: "claude-opus-5-5",
    });
    assert.equal(v.block, true);
    if (v.block) {
      assert.deepEqual(v.dictated, ["Claude Sonnet 5.5"]);
      assert.equal(v.expected, "Claude Opus 5.5");
      assert.match(v.reason, /#15088/);
    }
  });

  it("citar a assinatura do PRÓPRIO modelo do agent passa", () => {
    const prompt = "Assine `Co-Authored-By: Claude Opus 5.5` como manda o item 9.";
    assert.equal(
      evaluateDispatchAttribution({ subagentType: "dev-implementador", prompt, pinnedModel: "claude-opus-5-5" }).block,
      false,
    );
  });

  it("prompt sem assinatura passa", () => {
    assert.equal(
      evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt: "Aplique os findings.", pinnedModel: "claude-opus-5-5" })
        .block,
      false,
    );
  });

  it("agent que não é dev-* não é olhado", () => {
    for (const t of ["general-purpose", "writer", "adhoc-opus-low", undefined]) {
      assert.equal(
        evaluateDispatchAttribution({ subagentType: t, prompt: INCIDENT_PROMPT, pinnedModel: "claude-opus-5-5" }).block,
        false,
        String(t),
      );
    }
  });

  it("dev-* sem model: legível → qualquer assinatura ditada bloqueia", () => {
    const v = evaluateDispatchAttribution({ subagentType: "dev-novo", prompt: INCIDENT_PROMPT, pinnedModel: null });
    assert.equal(v.block, true);
  });

  it("mistura de certa e errada bloqueia só pela errada", () => {
    const prompt = "Co-Authored-By: Claude Opus 5.5\nCo-Authored-By: Claude Sonnet 5.5";
    const v = evaluateDispatchAttribution({ subagentType: "dev-fixer", prompt, pinnedModel: "claude-opus-5-5" });
    assert.equal(v.block, true);
    if (v.block) assert.deepEqual(v.dictated, ["Claude Sonnet 5.5"]);
  });
});

describe("hook block-dispatch-dictated-attribution (#15088)", () => {
  const payload = (subagent_type: string, prompt: string, tool_name = "Agent") => ({
    tool_name,
    tool_input: { subagent_type, prompt, description: "x" },
  });

  it("decide pelo frontmatter do agent (leitura injetada)", () => {
    assert.equal(decideDispatchAttribution(payload("dev-fixer", INCIDENT_PROMPT), { readFile: fakeRead }).block, true);
    assert.equal(decideDispatchAttribution(payload("dev-fixer", INCIDENT_PROMPT, "Task"), { readFile: fakeRead }).block, true);
    assert.equal(decideDispatchAttribution(payload("dev-fixer", INCIDENT_PROMPT, "Bash"), { readFile: fakeRead }).block, false);
    assert.equal(decideDispatchAttribution({}, { readFile: fakeRead }).block, false);
  });

  it("processo: nega com JSON de PreToolUse e cala quando passa", () => {
    // O dev-fixer real do repo: assinatura de outra família sempre diverge.
    const pinned = readPinnedModel(ROOT, "dev-fixer")!;
    const other = /sonnet/.test(pinned) ? "Claude Opus 5.5" : "Claude Sonnet 5.5";
    const run = (p: unknown) =>
      spawnSync(process.execPath, [HOOK], { input: JSON.stringify(p), encoding: "utf8" });

    const denied = run(payload("dev-fixer", `Co-Authored-By: ${other} <noreply@anthropic.com>`));
    assert.equal(denied.status, 0);
    const out = JSON.parse(denied.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, "PreToolUse");
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");

    const ok = run(payload("dev-fixer", "Aplique os findings."));
    assert.equal(ok.status, 0);
    assert.equal(ok.stdout, "");

    const garbage = spawnSync(process.execPath, [HOOK], { input: "{nao json", encoding: "utf8" });
    assert.equal(garbage.status, 0);
    assert.match(JSON.parse(garbage.stdout).systemMessage, /fail-open/);
  });

  it("registrado no settings.json como PreToolUse Agent|Task", () => {
    const settings = JSON.parse(readFileSync(join(ROOT, ".claude/settings.json"), "utf8"));
    const entry = settings.hooks.PreToolUse.find((e: { matcher: string; hooks: { args?: string[] }[] }) =>
      e.hooks.some((h) => h.args?.some((a) => a.endsWith("block-dispatch-dictated-attribution.mjs"))),
    );
    assert.ok(entry, "hook não registrado");
    assert.equal(entry.matcher, "Agent|Task");
  });
});
