// #15083: no overnight agendado o dev-fixer, despachado sem `isolation` para o
// worktree do implementador, aplicava a correção e não conseguia commitar nem
// dar push. Trava (1) a conferência mecânica do coordenador antes do Gate 2 e
// (2) a prosa que manda despachar o fixer com `isolation: "worktree"`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { evaluateFixerPush } from "../scripts/check-fixer-pushed.ts";
import { readCoordinatorRules } from "./_helpers/dispatch-rules-text.ts";

const ROOT = resolve(import.meta.dirname, "..");
const A = "a".repeat(40);
const B = "b".repeat(40);

test("cenário da rodada 261208: findings aplicados, HEAD da PR inalterado e worktree sujo reprovam", () => {
  const v = evaluateFixerPush({
    applied: 2,
    headBefore: A,
    remoteHead: A,
    worktree: { dirty: [" M scripts/x.ts"], localHead: A, localContainedInRemote: true },
  });
  assert.equal(v.ok, false);
  assert.equal(v.reasons.length, 2);
  assert.match(v.reasons.join("\n"), /sem commit/);
  assert.match(v.reasons.join("\n"), /HEAD da PR não mudou/);
});

test("commit local sem push reprova mesmo com worktree limpo", () => {
  const v = evaluateFixerPush({
    applied: 1,
    headBefore: A,
    remoteHead: A,
    worktree: { dirty: [], localHead: B, localContainedInRemote: false },
  });
  assert.equal(v.ok, false);
  assert.match(v.reasons.join("\n"), /commit sem push/);
});

test("HEAD da PR inalterado reprova sem worktree informado, se houve finding aplicado", () => {
  assert.equal(evaluateFixerPush({ applied: 1, headBefore: A, remoteHead: A.toUpperCase() }).ok, false);
});

test("correção enviada passa", () => {
  const v = evaluateFixerPush({
    applied: 3,
    headBefore: A,
    remoteHead: B,
    worktree: { dirty: [], localHead: B, localContainedInRemote: true },
  });
  assert.deepEqual(v, { ok: true, reasons: [] });
});

test("fixer sem finding aplicado (todos recusados) não exige HEAD novo", () => {
  assert.equal(evaluateFixerPush({ applied: 0, headBefore: A, remoteHead: A }).ok, true);
});

test("skill do overnight: fixer com isolation worktree e conferência antes do Gate 2", () => {
  const skill = readFileSync(resolve(ROOT, ".claude/skills/diaria-overnight/SKILL.md"), "utf8");
  const start = skill.indexOf("**Agente fixer (fluxo de 2 agentes por unidade)**");
  assert.ok(start >= 0, "bloco do fixer ausente");
  const block = skill.slice(start, skill.indexOf("**Review leve antes do merge**", start));
  assert.match(block, /isolation: "worktree"` \(#15083\)/);
  assert.match(block, /npx tsx scripts\/check-fixer-pushed\.ts --pr \{N\} --head-before \{head_before\}/);
  assert.match(block, /Nunca seguir ao Gate 2 com `exit 1`/);
  assert.doesNotMatch(block, /mesmo worktree do implementador/);
});

test("item 38 do coordenador e dev-fixer citam o caminho do #15083", () => {
  assert.match(readCoordinatorRules(), /isolation: "worktree"` e branch auxiliar\s+\(#15083\)/);
  const fixer = readFileSync(resolve(ROOT, ".claude/agents/dev-fixer.md"), "utf8");
  assert.match(fixer, /CORREÇÃO NÃO ENVIADA À PR/);
});
