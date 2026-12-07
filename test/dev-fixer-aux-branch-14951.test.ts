// #14951: o dev-fixer e as regras do coordenador documentam a branch auxiliar
// quando a branch da PR está presa ao worktree do implementador.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readCoordinatorRules, readSubagentRules } from "./_helpers/dispatch-rules-text.ts";
import { commandHasBareGitPush } from "../.claude/hooks/block-worktree-bare-push.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const fixer = readFileSync(resolve(ROOT, ".claude/agents/dev-fixer.md"), "utf8");
const coord = readCoordinatorRules();
const sub = readSubagentRules();

const section = (text: string, heading: string) => {
  const start = text.indexOf(heading);
  assert.ok(start >= 0, `seção ${heading} ausente`);
  const next = text.indexOf("\n## ", start + 1);
  return text.slice(start, next < 0 ? undefined : next);
};

const fixerSection = section(fixer, "## Branch da PR em uso por outro worktree (#14951)");
const coordSection = section(coord, "## 38. Fixer com o worktree do implementador ainda vivo (#14951)");

/** Extrai o primeiro `git push ...` em crase da seção. */
const pushCommand = (text: string) => {
  const m = text.replace(/\n\s*/g, " ").match(/`(git push origin [^`]+)`/);
  assert.ok(m, "comando de push documentado ausente");
  return m[1];
};

test("dev-fixer documenta branch auxiliar, claim e push nomeado para a branch da PR", () => {
  assert.match(fixerSection, /already used by worktree/);
  assert.match(fixerSection, /git checkout -b fixer-<N> origin\/<branch da PR>/);
  assert.match(fixerSection, /claim-worktree --rebind/);
  assert.match(fixerSection, /git push origin fixer-<N>:<branch da PR>/);
  assert.match(fixerSection, /check-pr-open-for-push\.ts/);
  assert.doesNotMatch(fixerSection, /git push origin HEAD:/);
});

test("regras do coordenador: item 38 com push nomeado, liberação segura e limpeza da branch", () => {
  assert.match(coordSection, /-b fixer-\{PR\} origin\/\{branch da PR\}/);
  assert.match(coordSection, /git push origin\s+fixer-\{PR\}:\{branch da PR\}/);
  assert.match(coordSection, /já retornou/);
  assert.match(coordSection, /fetch origin/);
  assert.match(coordSection, /git worktree remove \{worktree\}/);
  assert.match(coordSection, /item 9/);
  assert.match(coordSection, /git branch -D \{nome que o fixer informou/);
  assert.doesNotMatch(coordSection, /não os encontra|não a acha/);
});

test("item 3 das regras do subagente aceita a branch auxiliar do fixer", () => {
  assert.match(sub, /fixer: a branch da PR ou a auxiliar `fixer-<N>`/);
});

test("os comandos de push documentados não são push bare (block-worktree-bare-push)", () => {
  const fixerCmd = pushCommand(fixerSection);
  const coordCmd = pushCommand(coordSection);
  assert.equal(commandHasBareGitPush(fixerCmd), false, fixerCmd);
  assert.equal(commandHasBareGitPush(coordCmd), false, coordCmd);
  // controle: a forma antiga seria negada pelo hook
  assert.equal(commandHasBareGitPush("git push origin HEAD:develop/fix-1"), true);
});
