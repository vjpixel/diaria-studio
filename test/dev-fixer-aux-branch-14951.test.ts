// #14951: o dev-fixer e as regras do coordenador documentam a branch auxiliar
// quando a branch da PR está presa ao worktree do implementador.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const fixer = readFileSync(".claude/agents/dev-fixer.md", "utf8");
const coord = readFileSync("context/overnight-coordinator-rules.md", "utf8");

test("dev-fixer documenta branch auxiliar com push explícito para a branch da PR", () => {
  assert.match(fixer, /already used by worktree/);
  assert.match(fixer, /git checkout -b fixer-<N> origin\/<branch da PR>/);
  assert.match(fixer, /git push origin HEAD:<branch da PR>/);
  assert.match(fixer, /check-pr-open-for-push\.ts/);
});

test("regras do coordenador cobrem o dispatch do fixer e a limpeza da branch auxiliar", () => {
  assert.match(coord, /## 38\. Fixer com o worktree do implementador ainda vivo \(#14951\)/);
  assert.match(coord, /-b fixer-\{PR\} origin\/\{branch da PR\}/);
  assert.match(coord, /git branch -D fixer-\{PR\}/);
});
