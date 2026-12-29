/**
 * test/review-test-email-prefetch.test.ts (#9000)
 *
 * O conector Gmail pode aparecer com prefixo UUID, fora da allowlist `tools:`
 * do agent review-test-email (#8902/#8953 nao resolveram). Fix: o top-level
 * (orchestrator-stage-5 §5f passo 0) busca o e-mail e passa `email_file`.
 * Desde o #17795 esse é o único modo: o agent não tem Gmail nem shell.
 * Guard de spec/wiring (grep).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const agent = readFileSync(resolve(ROOT, ".claude/agents/review-test-email.md"), "utf8");
const orch = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-5.md"), "utf8");

describe("review-test-email pre-fetch pelo top-level (#9000)", () => {
  it("agent declara inputs email_file e email_subject", () => {
    assert.match(agent, /- `email_file` \(obrigatório, #9000\)/);
    assert.match(agent, /- `email_subject` \(obrigatório, #9000\)/);
  });

  it("#17795: o agente só lê arquivo — sem busca própria, sem Gmail e sem shell", () => {
    assert.match(agent, /^tools: Read$/m);
    assert.doesNotMatch(agent, /mcp__claude_ai_Gmail|Bash\(|npx tsx|sleep \d/);
  });

  it("#17795: sem email_file é inconclusive, nunca checked", () => {
    const i = agent.indexOf("## Insumos");
    assert.ok(i !== -1);
    const sec = agent.slice(i, agent.indexOf("\n## ", i + 1));
    assert.match(sec, /não foi passado, não existe ou está vazio/);
    assert.match(sec, /"status": "inconclusive"/);
  });

  it("busca Beehiiv arquivada (#14041, secao 1) segue mandando pular com email_file", () => {
    const archived = readFileSync(resolve(ROOT, "docs/archive/review-test-email-beehiiv.md"), "utf8");
    const beehiiv = archived.slice(archived.indexOf("### 1. Buscar o email"), archived.indexOf("### 1c."));
    assert.match(beehiiv, /Com `email_file` \(#9000\): pular/);
  });

  it("orchestrator-stage-5 §5f pre-busca no top-level e repassa email_file", () => {
    assert.match(orch, /Pré-buscar o e-mail de teste no top-level \(#9000\)/);
    assert.match(orch, /ToolSearch/);
    assert.match(orch, /`email_file` e `email_subject`/);
    assert.ok(orch.indexOf("Pré-buscar o e-mail") < orch.indexOf("Verificar email de teste."));
  });
});
