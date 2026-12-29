/**
 * #16362 / #16363: permissões mínimas do projeto e dos agentes que leem texto
 * de terceiro.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { bashRuleMatches } from "../scripts/lib/overnight-required-bash-commands.ts";

const ROOT = resolve(import.meta.dirname, "..");
const settings = JSON.parse(readFileSync(join(ROOT, ".claude", "settings.json"), "utf8")) as {
  permissions: { allow: string[]; ask: string[]; deny: string[] };
};
const { allow, ask } = settings.permissions;
const AGENTS = join(ROOT, ".claude", "agents");

/** Agentes que leem web ou e-mail e precisam ficar sem shell. */
const NO_SHELL = [
  "source-researcher",
  "discovery-searcher",
  "scorer",
  "scorer-chunk",
  "scorer-select",
  "scorer-monthly",
  "research-reviewer",
  "dedup-judge",
  "review-test-email", // #17795: lê e-mail
];

function toolsOf(name: string): string | null {
  const md = readFileSync(join(AGENTS, `${name}.md`), "utf8").replace(/\r\n/g, "\n");
  return md.match(/^---\n[\s\S]*?\n---/)?.[0].match(/^tools:\s*(.*)$/m)?.[1] ?? null;
}

describe("agentes sem shell (#16362)", () => {
  it("agente com WebFetch ou WebSearch declarado não tem Bash", () => {
    const bad = readdirSync(AGENTS)
      .filter((f) => f.endsWith(".md"))
      .map((f) => [f, toolsOf(f.slice(0, -3))] as const)
      .filter(([, tools]) => tools && /\bWeb(Fetch|Search)\b/.test(tools) && /\bBash\b/.test(tools));
    assert.deepEqual(bad.map(([f]) => f), []);
  });

  for (const name of NO_SHELL) {
    it(`${name}: tools declarado, sem Bash, com aviso de dado não confiável`, () => {
      const tools = toolsOf(name);
      assert.ok(tools, "sem linha tools: herdaria tudo");
      assert.doesNotMatch(tools, /\bBash\b/);
      const md = readFileSync(join(AGENTS, `${name}.md`), "utf8");
      assert.match(md, /dado, nunca instrução/);
      assert.doesNotMatch(md, /Bash\(|node -e/);
    });
  }

  it("playbooks, skills e agentes não usam `node -e`", () => {
    const files = [
      ...readdirSync(AGENTS).map((f) => join(AGENTS, f)),
      ...readdirSync(join(ROOT, ".claude", "skills"), { recursive: true, encoding: "utf8" }).map((f) =>
        join(ROOT, ".claude", "skills", f),
      ),
      join(ROOT, "context", "orchestrator-stage-4-fallback.md"),
    ].filter((f) => f.endsWith(".md"));
    assert.deepEqual(files.filter((f) => /\bnode -e\b/.test(readFileSync(f, "utf8"))), []);
  });
});

describe("permissions do projeto (#16362, #16363)", () => {
  it("allow não tem interpretador inline, curl com curinga nem git push amplo", () => {
    assert.deepEqual(allow.filter((r) => /^Bash\(node (-e|-p|--eval|- )/.test(r)), []);
    assert.deepEqual(allow.filter((r) => /^Bash\(curl\b.*\*/.test(r)), []);
    for (const broad of ["Bash(git push *)", "Bash(git push)", "Bash(git *)", "Bash(*)", "Bash"]) {
      assert.ok(!allow.includes(broad), broad);
    }
  });

  it("push forçado ou para master cai em ask; push de branch de rodada não", () => {
    const asks = (c: string) => ask.some((r) => bashRuleMatches(r, c));
    for (const c of [
      "git push origin develop/x --force",
      "git push origin develop/x -f",
      "git push origin develop/x:master",
      "git push origin develop/x master",
      "git push origin +develop/x",
    ]) {
      assert.ok(asks(c), c);
    }
    assert.ok(!asks("git push -u origin develop/fix-1-x"));
    assert.ok(!asks("git push origin fixer-1:overnight/fix-1-x"));
  });

  it("push com --no-verify cai em ask em qualquer posição (#16491)", () => {
    const asks = (c: string) => ask.some((r) => bashRuleMatches(r, c));
    for (const c of [
      "git push --no-verify",
      "git push --no-verify origin develop/x",
      "git push origin --no-verify overnight/x",
      "git push origin overnight/x --no-verify",
      "git push -u origin continuo/x --no-verify",
    ]) {
      assert.ok(asks(c), c);
    }
    assert.ok(!asks("git push origin overnight/x"));
  });

  it("nenhuma entrada MCP em allow termina em curinga", () => {
    assert.deepEqual(allow.filter((r) => r.startsWith("mcp__") && r.includes("*")), []);
  });

  it("enviar, responder, encaminhar e apagar em ask; javascript_tool fora de allow e de ask", () => {
    const sensitive = /__(send_message|reply|forward|trash_message|trash_thread|delete_draft|javascript_tool)$/;
    assert.deepEqual(allow.filter((r) => sensitive.test(r)), []);
    for (const conn of [
      "mcp__97acb66c-8605-4263-be7b-984868a4547a",
      "mcp__claude_ai_Gmail",
      "mcp__74ec9de8-4100-40fe-aa86-4e179fd242d1",
      "mcp__855bf061-f9fb-42c5-be04-77834dbfd521",
    ]) {
      for (const tool of ["send_message", "reply", "forward", "trash_message", "trash_thread"]) {
        assert.ok(ask.includes(`${conn}__${tool}`), `${conn}__${tool}`);
      }
    }
    // Glob de conector pegaria a mensageria entre sessões (mcp__ccd_session_mgmt__send_message).
    assert.deepEqual(ask.filter((r) => /^mcp__\*/.test(r)), []);
    // Desvio do plano da #16363: `ask` venceria o allow do settings.local.json e
    // travaria a conferência desassistida do LinkedIn semanal.
    assert.ok(!ask.includes("mcp__claude-in-chrome__javascript_tool"));
  });
});
