import { describe, it } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error hook em .mjs sem .d.ts
import { commandRunsTsxTest, runHook } from "../.claude/hooks/block-tsx-test-direct.mjs";

describe("#17805: tsx --test direto é barrado", () => {
  for (const c of [
    "npx tsx --test test/a.test.ts",
    "cd x && NODE_TEST_SNAPSHOTS=1 npx tsx --test test/a.test.ts 2>&1 | tail -5",
    "timeout 100 npx -y tsx --test test/a.test.ts",
    "node --import tsx --test test/a.test.ts",
    "node_modules/.bin/tsx --test test/a.test.ts",
    'bash -c "npx tsx --test test/a.test.ts"',
  ]) {
    it(`barra: ${c}`, () => assert.equal(commandRunsTsxTest(c), true));
  }
  for (const c of [
    "npm run test:file -- test/a.test.ts",
    "npx tsx scripts/x.ts --test",
    "npx tsc --noEmit",
    'gh issue comment 1 --body "npx tsx --test"',
    "cat <<'EOF'\nnpx tsx --test x\nEOF",
  ]) {
    it(`deixa passar: ${c.split("\n")[0]}`, () => assert.equal(commandRunsTsxTest(c), false));
  }
  it("responde deny com o comando a usar", () => {
    let out = "";
    runHook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "npx tsx --test a" } }), (s: string) => (out += s));
    assert.match(out, /"deny".*test:file/);
  });
});
