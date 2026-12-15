import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// @ts-expect-error -- hook .mjs sem .d.mts (TS7016), mesmo padrão de dispatch-dictated-attribution-15088.test.ts.
import { decideDispatchAttribution } from "../.claude/hooks/block-dispatch-dictated-attribution.mjs";

// #15123 — a lib (`evaluateDispatchAttribution`) já aceitava `modelOverride`
// desde a PR #15146, mas o hook não repassava `tool_input.model`: um dispatch
// `dev-fixer` com `model: "sonnet"` e a assinatura Sonnet certa era negado, e
// um com `model: "sonnet"` ditando Opus (a do frontmatter, errada para a sessão
// que de fato roda) passava. O hook agora entrega o `model` do dispatch à lib.

const ROOT = process.cwd();
const HOOK = join(ROOT, ".claude/hooks/block-dispatch-dictated-attribution.mjs");

const fakeRead = (p: string) => {
  const name = p.replaceAll("\\", "/").split("/").pop()!.replace(/\.md$/, "");
  if (name !== "dev-fixer") throw new Error("ENOENT");
  return "---\nname: dev-fixer\nmodel: claude-opus-5-5\neffort: medium\n---\n";
};

const prompt = (sig: string) =>
  ["Aplique os findings da PR #1.", "Commits terminam com:", `Co-Authored-By: ${sig} <noreply@anthropic.com>`].join("\n");

const payload = (sig: string, model?: string, agent = "dev-fixer") => ({
  tool_name: "Agent",
  tool_input: { subagent_type: agent, prompt: prompt(sig), ...(model === undefined ? {} : { model }) },
});

describe("hook block-dispatch-dictated-attribution: model do dispatch (#15123)", () => {
  it("model: sonnet no dispatch + assinatura Sonnet passa (antes: negado pelo frontmatter Opus)", () => {
    assert.equal(decideDispatchAttribution(payload("Claude Sonnet 5.5", "sonnet"), { readFile: fakeRead }).block, false);
  });

  it("model: sonnet no dispatch + assinatura Opus é ditada e bloqueia (antes: passava)", () => {
    const v = decideDispatchAttribution(payload("Claude Opus 5.5", "sonnet"), { readFile: fakeRead });
    assert.equal(v.block, true);
    assert.match(v.reason, /do dispatch/);
  });

  it("sem model no dispatch segue comparando com o frontmatter", () => {
    assert.equal(decideDispatchAttribution(payload("Claude Opus 5.5"), { readFile: fakeRead }).block, false);
    assert.equal(decideDispatchAttribution(payload("Claude Sonnet 5.5"), { readFile: fakeRead }).block, true);
  });

  it("model ilegível no dispatch cai no frontmatter", () => {
    assert.equal(decideDispatchAttribution(payload("Claude Sonnet 5.5", "gpt-5"), { readFile: fakeRead }).block, true);
    assert.equal(decideDispatchAttribution(payload("Claude Opus 5.5", "gpt-5"), { readFile: fakeRead }).block, false);
  });

  // Processo real com o frontmatter do repo: `dev-implementador` é pinado em
  // Sonnet desde o teste do #15242 (era Opus), então o dispatch usa `model:
  // opus` e só ele explica o veredito.
  it("processo real (dev-implementador, Sonnet no frontmatter): model: opus com assinatura Opus não nega", () => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload("Claude Opus 5.5", "opus", "dev-implementador")),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), "");
  });

  it("processo real (dev-implementador): model: opus com assinatura Sonnet nega", () => {
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify(payload("Claude Sonnet 5.5", "opus", "dev-implementador")),
      encoding: "utf8",
    });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  });
});
