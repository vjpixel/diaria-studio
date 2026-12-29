import { describe, it } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error hook em .mjs sem .d.ts
import { commandRunsTsxTest, runHook } from "../.claude/hooks/block-tsx-test-direct.mjs";
import { runHook as runOtherShell } from "../.claude/hooks/pretooluse-other-shell-dispatch.mjs";

describe("#17805: tsx --test direto é barrado", () => {
  for (const c of [
    "npx tsx --test test/a.test.ts",
    "cd x && NODE_TEST_SNAPSHOTS=1 npx tsx --test test/a.test.ts 2>&1 | tail -5",
    "timeout 100 npx -y tsx --test test/a.test.ts",
    "node --import tsx --test test/a.test.ts",
    "node_modules/.bin/tsx --test test/a.test.ts",
    'bash -c "npx tsx --test test/a.test.ts"',
    "npx tsx \\\n  --test test/a.test.ts",
    "npx tsx --test-reporter spec --test test/a.test.ts",
    'npx tsx --test-name-pattern "foo bar" --test test/a.test.ts',
    "timeout -s KILL 5 npx tsx --test test/a.test.ts",
    "npx tsx --env-file .env --test test/a.test.ts",
    "if npx tsx --test test/a.test.ts; then echo ok; fi",
    "ls test | xargs -n1 npx tsx --test",
    "env -u FOO npx tsx --test test/a.test.ts",
    "time -p timeout 1.5m npx tsx --test test/a.test.ts",
  ]) {
    it(`barra: ${c}`, () => assert.equal(commandRunsTsxTest(c), true));
  }
  for (const c of [
    "npm run test:file -- test/a.test.ts",
    "npx tsx scripts/x.ts --test",
    'npx tsx --env-file ".env" scripts/x.ts --test',
    "npx tsx --tsconfig 't.json' scripts/x.ts --test",
    "npx tsc --noEmit",
    'gh issue comment 1 --body "npx tsx --test"',
    "cat <<'EOF'\nnpx tsx --test x\nEOF",
  ]) {
    it(`deixa passar: ${c.split("\n")[0]}`, () => assert.equal(commandRunsTsxTest(c), false));
  }
  // Pelo despachante real: chamar só o detector esconde o pré-filtro dele.
  for (const tool_name of ["PowerShell", "mcp__terminal__run_in_terminal", "Monitor"]) {
    it(`barra no ${tool_name}`, async () => {
      const run = (command: string) => runOtherShell(JSON.stringify({ tool_name, tool_input: { command } }), { platform: "win32" });
      assert.match(await run("npx tsx --test test/a.test.ts"), /"deny".*test:file/);
      assert.equal(await run("npx tsx scripts/x.ts --test"), "");
    });
  }
  it("barra as formas do PowerShell", async () => {
    for (const command of [
      "& npx tsx --test a",
      "$env:X='1'; npx tsx --test a",
      "$o = npx tsx --test a",
      "& .\\node_modules\\.bin\\tsx.cmd --test a",
    ]) {
      const out = await runOtherShell(JSON.stringify({ tool_name: "PowerShell", tool_input: { command } }), { platform: "win32" });
      assert.match(out, /"deny"/, command);
    }
  });
  it("responde deny com o comando a usar", () => {
    let out = "";
    runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npx tsx --test a" } }), (s: string) => (out += s));
    assert.match(out, /"deny".*test:file/);
  });
});
