/**
 * #15724: o Kit é usado só pela API v4 (#15273). O conector MCP do Kit exige
 * plano pago e recusa, então `.mcp.json` não pode declará-lo e nenhum agent,
 * skill ou hook pode depender de `mcp__kit__*` (ferramenta chamável).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

describe("#15724 conector MCP do Kit fora do projeto", () => {
  it(".mcp.json não declara o servidor kit nem o host app.kit.com/mcp", () => {
    const raw = readFileSync(join(ROOT, ".mcp.json"), "utf8");
    const servers = Object.keys(JSON.parse(raw).mcpServers);
    assert.ok(!servers.includes("kit"), `servidores: ${servers.join(", ")}`);
    assert.ok(!raw.includes("app.kit.com/mcp"));
  });

  it("nenhum agent ou skill concede mcp__kit__ em tools/allowed-tools", () => {
    const files = [
      ...walk(join(ROOT, ".claude", "agents")),
      ...walk(join(ROOT, ".claude", "skills")),
    ].filter((f) => f.endsWith(".md"));
    // Só a concessão de ferramenta (frontmatter); prosa histórica pode citar.
    const grant = /^\s*(tools|allowed-tools)\s*:.*mcp__kit__/m;
    const hits = files.filter((f) => grant.test(readFileSync(f, "utf8")));
    assert.deepEqual(hits, []);
  });
});
