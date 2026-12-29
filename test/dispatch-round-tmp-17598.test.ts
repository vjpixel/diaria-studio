// #17598 — com rodada ativa, o coordenador mandava revisores extrair o repo no
// scratchpad (/tmp) e nada avisava; a cota estourou. Cobre a lógica do
// dispatch e a conferência do /tmp nos guards de onda.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { evaluateDispatchRoundTmp, findTmpCopyInstruction, hasOwnActiveRound } from "../scripts/lib/dispatch-round-tmp.mjs";
import { runMemoryGuard, type MemoryGuardDeps } from "../scripts/check-memory-guard.ts";
import { withWaveMemoryCheck } from "../scripts/record-overnight-wave.ts";

const ROUND = "Pasta temporária da rodada: `/home/u/.cache/diaria-rodadas/261229`.";

const root = mkdtempSync(join(tmpdir(), "round-tmp-17598-"));
after(() => rmSync(root, { recursive: true, force: true }));
mkdirSync(join(root, "data", "sessions"), { recursive: true });
mkdirSync(join(root, "data", "overnight"), { recursive: true });
const nowIso = new Date().toISOString();
writeFileSync(join(root, "data", "sessions", "develop-300-sess-dev.json"), JSON.stringify({ lastHeartbeat: nowIso }));
writeFileSync(join(root, "data", "sessions", "interactive-300-sess-int.json"), JSON.stringify({ lastHeartbeat: nowIso }));
writeFileSync(join(root, "data", "sessions", "overnight-300-sess-old.json"), JSON.stringify({ lastHeartbeat: "2020-01-01T00:00:00Z" }));
writeFileSync(join(root, "data", "overnight", ".active-session-300.sess-night.json"), JSON.stringify({ started_at: nowIso }));

describe("findTmpCopyInstruction (#17598)", () => {
  for (const prompt of [
    "Extraia o commit abc123 para o seu scratchpad e rode os testes.",
    "Clone o repo em /tmp/rev-1.",
    "Faça uma cópia do repo em `/tmp/pr-12`.",
    "Copie a árvore para /tmp antes de testar.",
    "Rode `git clone . /tmp/rev` e teste lá.",
    "git worktree add /tmp/wt-17598 abc123",
    "git archive HEAD | tar -x -C /tmp/rev",
    "cp -r . /tmp/rev-2",
    "Você pode clonar em /tmp se precisar.",
    "Não use o checkout principal; clone em /tmp/x.",
    "Extraia o commit no\nscratchpad.",
    "Não precisa de rede: clone em /tmp/x.",
  ]) {
    it(`recusa: ${JSON.stringify(prompt)}`, () => assert.notEqual(findTmpCopyInstruction(prompt), null));
  }

  for (const prompt of [
    "Cópias do repo, clones e caches vão para lá, nunca para `/tmp`.",
    "Não clone o repo em /tmp.",
    "NUNCA extraia o commit no scratchpad.",
    "Nunca\nclone em /tmp.",
    "Clone em /tmp é proibido.",
    "Copie o repo para a pasta da rodada, não para /tmp.",
    "O coordenador mandou os revisores extrair o commit para o scratchpad, em /tmp.",
    "O clone em /tmp ficou velho.",
    "Grave o corpo da PR no scratchpad (/tmp).",
    "git show abc123:scripts/x.ts > /tmp/x.ts",
    "git clone /tmp/bare.git /home/u/.cache/diaria-rodadas/261229/c",
    "> Clone o repo em /tmp.",
    "```\nExtraia o commit para /tmp.\n```",
    "Extraia a lista de arquivos do commit e grave em /tmp/lista.txt.",
    "Copie o código de erro para o scratchpad.",
    'O teste cobre a frase "Clone o repo em /tmp." como caso de recusa.',
  ]) {
    it(`não recusa: ${JSON.stringify(prompt)}`, () => assert.equal(findTmpCopyInstruction(prompt), null));
  }
});

describe("rodada da própria sessão (#17598)", () => {
  it("registro develop e marker overnight contam; interativa, alheia e velha não", () => {
    assert.equal(hasOwnActiveRound(root, "sess-dev"), true);
    assert.equal(hasOwnActiveRound(root, "sess-night"), true);
    assert.equal(hasOwnActiveRound(root, "sess-int"), false);
    assert.equal(hasOwnActiveRound(root, "sess-outra"), false);
    assert.equal(hasOwnActiveRound(root, "sess-old"), false);
    assert.equal(hasOwnActiveRound(root, undefined), false);
  });

  it("sem a pasta avisa, com a pasta cala, ordem de /tmp recusa", () => {
    const active = () => true;
    const semPasta = evaluateDispatchRoundTmp({ prompt: "Revise a PR #1.", isActiveRound: active });
    assert.equal(semPasta.block, false);
    assert.match((semPasta as { warn?: string }).warn ?? "", /diaria-rodadas/);
    assert.deepEqual(evaluateDispatchRoundTmp({ prompt: ROUND, isActiveRound: active }), { block: false });
    assert.equal(evaluateDispatchRoundTmp({ prompt: `${ROUND}\nClone o repo em /tmp.`, isActiveRound: active }).block, true);
  });
});

describe("/tmp nos guards de onda (#17598)", () => {
  const deps = (availableBlocks: number, lines: string[], warns: string[]): MemoryGuardDeps => ({
    readMeminfo: () => "MemTotal: 67108864 kB\nMemAvailable: 33554432 kB\n",
    readHeavyScopes: () => "",
    log: (m) => lines.push(m),
    warn: (m) => warns.push(m),
    readTmpUsage: () => ({ totalBlocks: 100, availableBlocks }),
    listTmpOccupants: () => [{ path: "/tmp/claude-1000/s/1", bytes: 3 * 1024 ** 3, hasGit: true }],
  });

  it("acima do limiar avisa com os ocupantes, sem mudar o exit", () => {
    const lines: string[] = [];
    const warns: string[] = [];
    assert.equal(runMemoryGuard({}, {}, deps(21, lines, warns)), 0);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.tmp_occupancy_pct, 79);
    assert.equal(entry.tmp_alarm, true);
    assert.ok(warns.some((w) => w.includes("/tmp em 79%")));
    assert.ok(warns.some((w) => w.includes("/tmp/claude-1000/s/1")));
  });

  it("falha ao listar os ocupantes mantém a porcentagem e o alarme", () => {
    const lines: string[] = [];
    const warns: string[] = [];
    const listTmpOccupants = () => {
      throw new Error("EACCES");
    };
    assert.equal(runMemoryGuard({}, {}, { ...deps(21, lines, warns), listTmpOccupants }), 0);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.tmp_occupancy_pct, 79);
    assert.equal(entry.tmp_alarm, true);
    assert.ok(warns.some((w) => w.includes("não listei os ocupantes")));
  });

  it("abaixo do limiar só registra", () => {
    const lines: string[] = [];
    const warns: string[] = [];
    runMemoryGuard({}, {}, deps(80, lines, warns));
    assert.equal(JSON.parse(lines[0]).tmp_alarm, false);
    assert.ok(!warns.some((w) => w.includes("/tmp")));
  });

  it("a gravação da onda avisa mesmo com o guard mudo", (t) => {
    const errors: string[] = [];
    t.mock.method(console, "error", (m: string) => errors.push(m));
    const plan = withWaveMemoryCheck({}, deps(21, [], [])) as { memory_checks: Array<{ tmp_alarm: boolean }> };
    assert.equal(plan.memory_checks[0].tmp_alarm, true);
    assert.ok(errors.some((m) => m.includes("AVISO: /tmp em 79%")));
  });
});
