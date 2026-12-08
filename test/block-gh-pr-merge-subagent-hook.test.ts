import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { withIsolatedGhConfig } from "./_helpers/isolated-gh-config.ts";
import { fileURLToPath } from "node:url";
import {
  isGhPrMergeCommand,
  extractGhPrMergeTargetPr,
  shouldBlockGhPrMerge,
  classifyMergeBlockCause,
  readActiveCoordinatorSessionIds,
  readActiveCoordinatorScan,
  readMergeLockHolder,
  readLiveMergeGrantFor,
  readConsumedGrantFor,
  resolveGrantWasConsumed,
  onlyUnreachableCoordinatorsActive,
  readLiveSelfAuthorizationFor,
  isCallerInLinkedWorktree,
  LOCK_HOLDER_CORRUPTED,
  sessionsDir,
  machineTag,
  BLOCK_REASON,
  SCOPED_GRANT_HINT,
  LOCK_CONTENTION_HINT,
  CONSUMED_GRANT_HINT,
  buildBlockReason,
  buildReturnToMainCheckoutHint,
  formatCdPathForShell,
} from "../.claude/hooks/block-gh-pr-merge-subagent.mjs";

// #5716: guard MECÂNICO contra subagente implementador mergeando o próprio
// PR — 2ª ocorrência do incidente #4740 (a Regra 11 de
// context/overnight-dispatch-rules.md era só prosa, sem enforcement). Este
// hook nega `gh pr merge` quando a chamada não pertence à sessão
// coordenadora registrada de uma rodada overnight/develop/continuo ativa.

describe("isGhPrMergeCommand (#5716)", () => {
  it("detecta 'gh pr merge' standalone", () => {
    assert.equal(isGhPrMergeCommand("gh pr merge 5713"), true);
  });

  it("detecta com flags (--squash, --auto, --delete-branch)", () => {
    assert.equal(isGhPrMergeCommand("gh pr merge 5713 --squash --delete-branch"), true);
    assert.equal(isGhPrMergeCommand("gh pr merge --auto 5713"), true);
  });

  it("detecta mesmo dentro de comando encadeado", () => {
    assert.equal(isGhPrMergeCommand("cd worktree && gh pr merge 5713 --squash"), true);
    assert.equal(isGhPrMergeCommand("gh pr checks 5713 --watch; gh pr merge 5713"), true);
    assert.equal(isGhPrMergeCommand("gh pr checks 5713 --watch | gh pr merge 5713"), true);
  });

  it("não detecta 'gh pr create'/'gh pr view'/'gh pr list'", () => {
    assert.equal(isGhPrMergeCommand("gh pr create --title x --body y"), false);
    assert.equal(isGhPrMergeCommand("gh pr view 5713 --json mergedBy"), false);
    assert.equal(isGhPrMergeCommand("gh pr list"), false);
  });

  it("não detecta 'merge' fora do contexto 'gh pr' (ex: git merge)", () => {
    assert.equal(isGhPrMergeCommand("git merge origin/master"), false);
  });

  it("não detecta 'gh pr merge' citado dentro de um argumento (#5787 Defeito 3)", () => {
    // O erro antigo: `gh issue create --body "...gh pr merge bloqueado pelo guard..."` era negado.
    assert.equal(
      isGhPrMergeCommand('gh issue create --body "gh pr merge bloqueado pelo guard do overnight"'),
      false,
    );
    assert.equal(
      isGhPrMergeCommand('echo "o comando gh pr merge foi bloqueado"'),
      false,
    );
    assert.equal(
      isGhPrMergeCommand('grep "gh pr merge" .claude/hooks/block-gh-pr-merge-subagent.mjs'),
      false,
    );
  });

  it("não detecta 'gh pr merge' no meio de um --body em linha de comando (#5787)", () => {
    assert.equal(
      isGhPrMergeCommand(
        'gh issue create --title "Teste" --body "Comando: gh pr merge 5713 --squash" --label bug',
      ),
      false,
    );
  });

  it("não lança em input não-string", () => {
    assert.equal(isGhPrMergeCommand(undefined), false);
    assert.equal(isGhPrMergeCommand(null), false);
    assert.equal(isGhPrMergeCommand(42), false);
  });

  it("detecta 'gh pr merge' depois de separador newline puro (#5805)", () => {
    // Regressão: o regex antigo não incluía \n na alternação de separadores
    // (só && ; | ||), então um comando Bash multi-linha cuja 1ª linha não é
    // `gh pr merge` mas contém a chamada numa linha posterior passava direto.
    assert.equal(isGhPrMergeCommand("git fetch\ngh pr merge 123 --squash"), true);
    assert.equal(
      isGhPrMergeCommand("cd worktree\ngit fetch origin\ngh pr merge 5713 --squash --delete-branch"),
      true,
    );
  });

  it("não reabre o Defeito 3 (#5787) em variante multi-linha: 'gh pr merge' citado dentro de aspas com newline literal", () => {
    // Se o fix do #5805 tivesse adicionado \n à alternação de separadores
    // sem tratar quoting, um --body multi-linha com a citação numa linha
    // posterior (mas ainda DENTRO das aspas) voltaria a ser negado por
    // engano — exatamente o falso-positivo que o #5787 Defeito 3 corrigiu.
    assert.equal(
      isGhPrMergeCommand(
        'gh issue create --title "Teste" --body "Comando:\ngh pr merge 5713 --squash\nfoi bloqueado" --label bug',
      ),
      false,
    );
    assert.equal(
      isGhPrMergeCommand(
        "gh pr comment 5805 --body 'linha 1\ngh pr merge citado aqui\nlinha 3'",
      ),
      false,
    );
  });
});

describe("shouldBlockGhPrMerge (#5716)", () => {
  it("nenhuma rodada coordenadora ativa → false (permite — sessão interativa comum, #5251)", () => {
    assert.equal(shouldBlockGhPrMerge(new Set(), "sessao-interativa-1"), false);
  });

  it("rodada ativa + session_id da chamada BATE com o coordenador registrado → false (permite — é o próprio coordenador)", () => {
    const active = new Set(["sessao-coordenador-abc"]);
    assert.equal(shouldBlockGhPrMerge(active, "sessao-coordenador-abc"), false);
  });

  it("rodada ativa + session_id da chamada NÃO bate com nenhum coordenador → true (bloqueia — subagente implementador)", () => {
    const active = new Set(["sessao-coordenador-abc"]);
    assert.equal(shouldBlockGhPrMerge(active, "sessao-subagente-xyz"), true);
  });

  it("múltiplas rodadas ativas (overnight + develop simultâneos) — bate com QUALQUER uma delas → permite", () => {
    const active = new Set(["sessao-overnight-1", "sessao-develop-2"]);
    assert.equal(shouldBlockGhPrMerge(active, "sessao-develop-2"), false);
    assert.equal(shouldBlockGhPrMerge(active, "sessao-overnight-1"), false);
    assert.equal(shouldBlockGhPrMerge(active, "sessao-outra-3"), true);
  });

  it("session_id da chamada ausente → false (fail-open — não dá pra comparar contra nada)", () => {
    const active = new Set(["sessao-coordenador-abc"]);
    assert.equal(shouldBlockGhPrMerge(active, undefined), false);
    assert.equal(shouldBlockGhPrMerge(active, null), false);
    assert.equal(shouldBlockGhPrMerge(active, ""), false);
  });

  it("activeCoordinatorSessionIds ausente/null → false (fail-open)", () => {
    assert.equal(shouldBlockGhPrMerge(null, "sessao-x"), false);
    assert.equal(shouldBlockGhPrMerge(undefined, "sessao-x"), false);
  });
});

describe("readActiveCoordinatorSessionIds (#5716)", () => {
  const roots: string[] = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(
      tmpdir(),
      `block-gh-pr-merge-hook-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    return root;
  }

  function writeSession(root: string, filename: string, record: Record<string, unknown>) {
    const dir = sessionsDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), JSON.stringify(record), "utf8");
  }

  const NOW = Date.parse("2026-08-19T12:00:00.000Z");
  const ONE_HOUR_MS = 60 * 60 * 1000;

  it("diretório data/sessions/ ausente → Set vazio", () => {
    assert.deepEqual(readActiveCoordinatorSessionIds(freshRoot(), NOW), new Set());
  });

  it("sessão kind=overnight fresca → incluída", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-sess1.json", {
      kind: "overnight",
      sessionId: "sess1",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set(["sess1"]));
  });

  it("sessão kind=develop e kind=continuo também contam", () => {
    const root = freshRoot();
    writeSession(root, "develop-300-sess2.json", {
      kind: "develop",
      sessionId: "sess2",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    writeSession(root, "continuo-300-sess3.json", {
      kind: "continuo",
      sessionId: "sess3",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set(["sess2", "sess3"]));
  });

  it("kind desconhecido/irrelevante é ignorado", () => {
    const root = freshRoot();
    writeSession(root, "outro-host-a-sess4.json", {
      kind: "algo-nao-reconhecido",
      sessionId: "sess4",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });

  it("sessão de OUTRA máquina é ignorada — data/sessions/ é compartilhado via OneDrive (#5787 Defeito 2)", () => {
    const root = freshRoot();
    writeSession(root, "overnight-outra-maquina-sess-outra.json", {
      kind: "overnight",
      sessionId: "sess-outra-maquina",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: "outra-maquina-diferente",
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });

  it("sessão mais velha que MAX_SESSION_AGE_MS (24h) é ignorada — rodada abandonada não trava o guard pra sempre", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-sess5.json", {
      kind: "overnight",
      sessionId: "sess5",
      startedAt: new Date(NOW - 25 * ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });

  it("timestamp no futuro é ignorado (clock skew/corrupção nunca vira sessão ativa)", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-sess6.json", {
      kind: "overnight",
      sessionId: "sess6",
      startedAt: new Date(NOW + 10 * ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });

  it("JSON malformado em uma entrada não derruba a leitura das demais", () => {
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(join(sessionsDir(root), "overnight-300-broken.json"), "{not valid json", "utf8");
    writeSession(root, "overnight-300-sess7.json", {
      kind: "overnight",
      sessionId: "sess7",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set(["sess7"]));
  });

  it("ignora .merge-lock.json e dotfiles", () => {
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(
      join(sessionsDir(root), ".merge-lock.json"),
      JSON.stringify({ heldBy: "x", acquiredAt: new Date(NOW).toISOString() }),
      "utf8",
    );
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });

  it("ignora cópias de conflito do OneDrive (-safeBackup-)", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-sess8-safeBackup-0001.json", {
      kind: "overnight",
      sessionId: "sess8",
      startedAt: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: machineTag(),
    });
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });
});

describe("BLOCK_REASON (#5716, reescrito no #6303 Finding K)", () => {
  it("menciona a Regra 11 e como o subagente deve proceder (retornar ao coordenador)", () => {
    assert.match(BLOCK_REASON, /[Rr]egra 11/);
    assert.match(BLOCK_REASON, /coordenador/);
    assert.match(BLOCK_REASON, /self-review/);
  });

  it("distingue coordenadora expirada (register renova) de não-coordenadora (nunca register)", () => {
    // #6303 Finding K: a versão anterior recomendava `register` incondicional,
    // que é o antipadrão exato que o guard #6296 existe pra fechar (uma
    // sessão interativa "virando" coordenadora fabricando o próprio registro).
    assert.match(BLOCK_REASON, /RENOVAR o registro que já era seu/);
    assert.match(BLOCK_REASON, /NUNCA rode `register`/);
    assert.match(BLOCK_REASON, /grant-merge/);
    assert.match(BLOCK_REASON, /check-merge-grant/);
  });

  it("#6497 defeito 1: menciona o merge lock e o comando de aquisição/liberação", () => {
    assert.match(BLOCK_REASON, /merge lock/i);
    assert.match(BLOCK_REASON, /merge-lock-acquire/);
    assert.match(BLOCK_REASON, /merge-lock-release/);
  });

  it("#6497 defeito 2: nunca afirma 'nesta máquina' — data/sessions/ é compartilhado via OneDrive", () => {
    assert.doesNotMatch(BLOCK_REASON, /ativa nesta máquina/);
    assert.match(BLOCK_REASON, /compartilhado entre máquinas/i);
  });

  it("#6497 defeito 3: o exemplo de grant-merge nomeia de quem é o --kind (a concedente)", () => {
    assert.match(BLOCK_REASON, /grant-merge --kind \{kind DELA, a concedente\}/);
  });
});

describe("classifyMergeBlockCause (#6497) — motivo nomeado por trás de shouldBlockGhPrMerge", () => {
  it("sem coordenadora nenhuma e varredura confiável → null (não bloqueia)", () => {
    assert.equal(classifyMergeBlockCause(new Set(), "sessao-interativa-1"), null);
  });

  it("varredura degradada e vazia → 'scan-degraded'", () => {
    assert.equal(
      classifyMergeBlockCause(new Set(), "sessao-x", { scanDegraded: true }),
      "scan-degraded",
    );
  });

  it("chamador sem identidade nenhuma (não-coordenadora, sem grant) → 'not-authorized'", () => {
    const coords = new Set(["sessao-coordenadora"]);
    assert.equal(classifyMergeBlockCause(coords, "sessao-alheia"), "not-authorized");
  });

  it("lock preso por OUTRA sessão → 'lock-held-other', mesmo pra coordenadora", () => {
    const coords = new Set(["sessao-coordenadora"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sessao-coordenadora", { mergeLockHolder: "outra-sessao" }),
      "lock-held-other",
    );
  });

  it("2+ coordenadoras ativas, lock livre → 'contention-multi-coordinator'", () => {
    const coords = new Set(["coord-a", "coord-b"]);
    assert.equal(
      classifyMergeBlockCause(coords, "coord-a", { mergeLockHolder: null }),
      "contention-multi-coordinator",
    );
  });

  it("1 coordenadora ativa, chamador é a BENEFICIADA da concessão (não a coordenadora) → 'contention-grantee'", () => {
    const coords = new Set(["coord-a"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sessao-interativa", {
        hasLiveGrant: true,
        mergeLockHolder: null,
      }),
      "contention-grantee",
    );
  });

  it("1 coordenadora ativa, é ela mesma chamando, lock livre → null (caso solo comum, não bloqueia)", () => {
    const coords = new Set(["coord-a"]);
    assert.equal(classifyMergeBlockCause(coords, "coord-a", { mergeLockHolder: null }), null);
  });

  // #7712 — regressão do incidente de origem (#5716/#4740/#5713): um subagente
  // despachado via `Agent` com `isolation: "worktree"` herda o `session_id`
  // do coordenador (medido diretamente, ver docblock de
  // `isCallerInLinkedWorktree`), então `session_id` sozinho não discrimina
  // "é a coordenadora" de "é o subagente dela". `callerInLinkedWorktree` é o
  // segundo sinal que fecha esse furo.
  describe("#7712 — callerInLinkedWorktree veta a identidade de coordenadora mesmo com session_id batendo", () => {
    it("session_id bate com a coordenadora, mas a chamada vem de um worktree vinculado → 'not-authorized' (é um subagente, não a coordenadora)", () => {
      const coords = new Set(["coord-a"]);
      assert.equal(
        classifyMergeBlockCause(coords, "coord-a", {
          mergeLockHolder: null,
          callerInLinkedWorktree: true,
        }),
        "not-authorized",
      );
    });

    it("session_id bate com a coordenadora, chamada do checkout principal (não-worktree) → null (é de fato a coordenadora)", () => {
      const coords = new Set(["coord-a"]);
      assert.equal(
        classifyMergeBlockCause(coords, "coord-a", {
          mergeLockHolder: null,
          callerInLinkedWorktree: false,
        }),
        null,
      );
    });

    it("session_id bate com a coordenadora, sinal de worktree INDETERMINADO (null) → null (fail-open, mesmo comportamento pré-#7712)", () => {
      const coords = new Set(["coord-a"]);
      assert.equal(
        classifyMergeBlockCause(coords, "coord-a", {
          mergeLockHolder: null,
          callerInLinkedWorktree: null,
        }),
        null,
      );
    });

    it("session_id bate com a coordenadora, ctx sem callerInLinkedWorktree nenhum (undefined) → null (retrocompat, comportamento pré-#7712)", () => {
      const coords = new Set(["coord-a"]);
      assert.equal(
        classifyMergeBlockCause(coords, "coord-a", { mergeLockHolder: null }),
        null,
      );
    });

    it("callerInLinkedWorktree true mas session_id NÃO bate com nenhuma coordenadora → 'not-authorized' de qualquer forma (sem grant/lenientInteractive)", () => {
      const coords = new Set(["coord-a"]);
      assert.equal(
        classifyMergeBlockCause(coords, "sessao-alheia", {
          mergeLockHolder: null,
          callerInLinkedWorktree: true,
        }),
        "not-authorized",
      );
    });
  });
});

describe("isCallerInLinkedWorktree (#7712)", () => {
  it("cwd ausente/vazio → null (indeterminado, sem tentar git)", () => {
    assert.equal(isCallerInLinkedWorktree(undefined), null);
    assert.equal(isCallerInLinkedWorktree(""), null);
    assert.equal(isCallerInLinkedWorktree("   "), null);
  });

  type ExecFn = (bin: string, args: string[], opts?: { encoding?: string; timeout?: number; cwd?: string }) => string;

  it("--git-dir e --git-common-dir resolvem pro MESMO path → false (checkout principal)", () => {
    const execFn: ExecFn = (_bin, args) => {
      if (args.includes("--git-dir")) return "/repo/.git\n";
      if (args.includes("--git-common-dir")) return "/repo/.git\n";
      throw new Error("comando git inesperado: " + args.join(" "));
    };
    assert.equal(isCallerInLinkedWorktree("/repo", execFn), false);
  });

  it("--git-dir e --git-common-dir DIVERGEM → true (worktree vinculado)", () => {
    const execFn: ExecFn = (_bin, args) => {
      if (args.includes("--git-dir")) return "/repo/.git/worktrees/agent-x\n";
      if (args.includes("--git-common-dir")) return "/repo/.git\n";
      throw new Error("comando git inesperado: " + args.join(" "));
    };
    assert.equal(isCallerInLinkedWorktree("/repo/.claude/worktrees/agent-x", execFn), true);
  });

  it("git rev-parse lança (não é repo git, ou git ausente) → null (fail-open)", () => {
    const execFn: ExecFn = () => {
      throw new Error("not a git repository");
    };
    assert.equal(isCallerInLinkedWorktree("/tmp/nao-e-repo", execFn), null);
  });

  it("usa `cwd` explícito passado ao execFn — nunca o cwd do processo do hook (opts.cwd presente)", () => {
    let sawCwdOpt: string | undefined = undefined;
    const execFn: ExecFn = (_bin, args, opts) => {
      sawCwdOpt = opts?.cwd;
      if (args.includes("--git-dir")) return "/wt/.git/worktrees/x\n";
      return "/wt/.git\n";
    };
    isCallerInLinkedWorktree("/wt", execFn);
    assert.equal(sawCwdOpt, "/wt");
  });
});

describe("buildBlockReason (#6322 achado 2 — concessão escopada bloqueia sem explicar por quê)", () => {
  it("sem concessão nenhuma → só o BLOCK_REASON genérico, sem o hint", () => {
    assert.equal(buildBlockReason({}), BLOCK_REASON);
  });

  it("concessão GENÉRICA (sem --pr) → sem o hint, cobre qualquer alvo por definição", () => {
    assert.equal(
      buildBlockReason({ hasLiveGrant: true, grantPr: undefined, targetPr: 200 }),
      BLOCK_REASON,
    );
  });

  it("concessão ESCOPADA que BATE com o alvo → sem o hint (não é o caso de bloqueio confuso)", () => {
    assert.equal(
      buildBlockReason({ hasLiveGrant: true, grantPr: 100, targetPr: 100 }),
      BLOCK_REASON,
    );
  });

  it("concessão ESCOPADA + alvo INDETERMINADO (gh pr merge sem número) → acrescenta o hint", () => {
    const reason = buildBlockReason({ hasLiveGrant: true, grantPr: 100, targetPr: undefined });
    assert.ok(reason.startsWith(BLOCK_REASON));
    assert.match(reason, /concessão de merge ATIVA/);
    assert.match(reason, /ESCOPADA a um PR específico/);
    assert.equal(reason, `${BLOCK_REASON} ${SCOPED_GRANT_HINT}`);
  });

  it("concessão ESCOPADA + alvo DIFERENTE (número explícito, mas de outro PR) → acrescenta o hint", () => {
    const reason = buildBlockReason({ hasLiveGrant: true, grantPr: 100, targetPr: 200 });
    assert.equal(reason, `${BLOCK_REASON} ${SCOPED_GRANT_HINT}`);
  });
});

describe("buildBlockReason — veto por worktree indica o cd standalone (#11449, rodada 261027e)", () => {
  it("com a raiz do checkout principal → cita `cd <raiz>` standalone e o motivo (cwd de antes do comando)", () => {
    const reason = buildBlockReason({
      blockCause: "not-authorized",
      callerInLinkedWorktree: true,
      mainCheckoutRoot: "/home/x/diaria-studio",
    });
    assert.match(reason, /worktree vinculado/);
    assert.ok(reason.includes("`cd '/home/x/diaria-studio'`"), reason);
    assert.match(reason, /standalone/);
    assert.match(reason, /sem `&&`/);
    assert.match(reason, /Não remova worktrees/);
  });

  it("sem raiz resolvida → orientação genérica, sem caminho inventado", () => {
    const reason = buildBlockReason({ blockCause: "not-authorized", callerInLinkedWorktree: true });
    assert.match(reason, /cd` para o checkout principal como comando standalone/);
    assert.ok(!reason.includes("undefined"), reason);
    assert.equal(buildReturnToMainCheckoutHint("  ").includes("`cd   `"), false);
  });

  it("#15076: raiz Windows → caminho com barras normais e entre aspas (o Git Bash come a `\\` crua)", () => {
    const reason = buildBlockReason({
      blockCause: "not-authorized",
      callerInLinkedWorktree: true,
      mainCheckoutRoot: "C:\\Users\\pixel\\Projects\\diaria-studio",
    });
    assert.ok(reason.includes("`cd 'C:/Users/pixel/Projects/diaria-studio'`"), reason);
    assert.ok(!reason.includes("\\"), reason);
    // A forma do bug: `cd C:\...` sem aspas.
    assert.ok(!/cd C:[\\/]/.test(reason), reason);
  });

  it("#15076: formatCdPathForShell — aspas simples por padrão; aspas duplas se o caminho tem `'`", () => {
    assert.equal(formatCdPathForShell("C:\\a b\\c"), "'C:/a b/c'");
    assert.equal(formatCdPathForShell("  /home/x  "), "'/home/x'");
    assert.equal(formatCdPathForShell("C:\\Users\\O'Brien\\repo"), "\"C:/Users/O'Brien/repo\"");
  });

  it("fora do veto por worktree → mensagem inalterada (sem a dica de cd)", () => {
    const reason = buildBlockReason({ blockCause: "not-authorized", mainCheckoutRoot: "/home/x/diaria-studio" });
    assert.equal(reason, BLOCK_REASON);
  });
});

describe("buildBlockReason — LOCK_CONTENTION_HINT (#6497, cenário do incidente relatado na issue)", () => {
  it("sem blockCause → nunca acrescenta o hint de lock", () => {
    assert.equal(buildBlockReason({}), BLOCK_REASON);
  });

  it("blockCause 'contention-grantee' — sessão interativa com concessão bloqueada por outra coordenadora ativa → menciona merge lock/merge-lock-acquire", () => {
    // Cenário exato do #6497: a beneficiada de um grant confirma
    // `check-merge-grant: granted: true` e é bloqueada mesmo assim, porque
    // há outra coordenadora ativa e o lock ainda serializa.
    const reason = buildBlockReason({
      hasLiveGrant: true,
      grantPr: undefined,
      targetPr: 105,
      blockCause: "contention-grantee",
    });
    assert.match(reason, /merge lock/i);
    assert.match(reason, /merge-lock-acquire/);
    assert.equal(reason, `${BLOCK_REASON} ${LOCK_CONTENTION_HINT}`);
  });

  it("blockCause 'contention-multi-coordinator' → mesmo hint de lock", () => {
    const reason = buildBlockReason({ blockCause: "contention-multi-coordinator" });
    assert.equal(reason, `${BLOCK_REASON} ${LOCK_CONTENTION_HINT}`);
  });

  it("blockCause 'lock-held-other' → mesmo hint de lock, mesmo pra uma coordenadora registrada", () => {
    const reason = buildBlockReason({ blockCause: "lock-held-other" });
    assert.equal(reason, `${BLOCK_REASON} ${LOCK_CONTENTION_HINT}`);
  });

  it("blockCause 'not-authorized'/'scan-degraded' → NÃO acrescenta o hint de lock (causa não é o lock)", () => {
    assert.equal(buildBlockReason({ blockCause: "not-authorized" }), BLOCK_REASON);
    assert.match(buildBlockReason({ blockCause: "scan-degraded" }), /varredura de sessões degradada/);
  });

  it("concessão ESCOPADA que não bate + blockCause de lock → acrescenta OS DOIS hints", () => {
    const reason = buildBlockReason({
      hasLiveGrant: true,
      grantPr: 100,
      targetPr: 200,
      blockCause: "contention-grantee",
    });
    assert.equal(reason, `${BLOCK_REASON} ${SCOPED_GRANT_HINT} ${LOCK_CONTENTION_HINT}`);
  });
});

describe("buildBlockReason — CONSUMED_GRANT_HINT (#7171, reprodução ao vivo do PR #7157)", () => {
  it("blockCause 'not-authorized' + grantWasConsumed:true → acrescenta o hint de janela auto-consumida", () => {
    const reason = buildBlockReason({ blockCause: "not-authorized", grantWasConsumed: true });
    assert.match(reason, /já está CONSUMIDA/);
    assert.match(reason, /consume-merge-grant` rodado à mão antes do merge/);
    // #8793: o hint lista causas conhecidas, nunca afirma uma como a provável.
    assert.doesNotMatch(reason, /muito provavelmente/);
    assert.match(reason, /`check-merge-grant` e `merge-lock-acquire` nunca o escrevem/);
    assert.equal(reason, `${BLOCK_REASON} ${CONSUMED_GRANT_HINT}`);
  });

  it("blockCause 'not-authorized' + grantWasConsumed:false (nunca teve concessão) → SEM o hint — não inventa um diagnóstico que não é o caso", () => {
    assert.equal(buildBlockReason({ blockCause: "not-authorized", grantWasConsumed: false }), BLOCK_REASON);
  });

  it("grantWasConsumed:true mas blockCause NÃO é 'not-authorized' (ex: contenção de lock) → não acrescenta o hint de consumo (a causa real é outra)", () => {
    const reason = buildBlockReason({ blockCause: "contention-grantee", grantWasConsumed: true });
    assert.equal(reason, `${BLOCK_REASON} ${LOCK_CONTENTION_HINT}`);
    assert.doesNotMatch(reason, /já está CONSUMIDA/);
  });

  it("concessão ESCOPADA que não bate + not-authorized nunca coexistem (not-authorized é 'sem concessão' por construção) — mas se grantWasConsumed:true e hasLiveGrant:true (dado inconsistente), o hint de consumo ainda entra sem quebrar o de escopo", () => {
    // Cenário só de robustez de composição: os dois hints são aditivos e
    // independentes por desenho (mesmo que este ctx específico nunca ocorra
    // em produção — `grantWasConsumed` só é computado quando `hasLiveGrant`
    // é false, ver o entrypoint CLI).
    const reason = buildBlockReason({
      blockCause: "not-authorized",
      grantWasConsumed: true,
      hasLiveGrant: true,
      grantPr: 100,
      targetPr: 200,
    });
    assert.equal(reason, `${BLOCK_REASON} ${SCOPED_GRANT_HINT} ${CONSUMED_GRANT_HINT}`);
  });
});

// ─── extractGhPrMergeTargetPr (#6303 Finding S) ────────────────────────────

describe("extractGhPrMergeTargetPr (#6303 Finding S)", () => {
  it("extrai o número quando vem logo após 'merge'", () => {
    assert.equal(extractGhPrMergeTargetPr("gh pr merge 6303 --squash"), 6303);
  });

  it("extrai o número quando vem DEPOIS das flags", () => {
    assert.equal(extractGhPrMergeTargetPr("gh pr merge --squash --auto 6303"), 6303);
  });

  it("sem número (gh infere pela branch corrente) → undefined, indeterminado", () => {
    assert.equal(extractGhPrMergeTargetPr("gh pr merge --squash"), undefined);
  });

  it("número dentro de uma string entre aspas nunca é confundido com o alvo", () => {
    assert.equal(
      extractGhPrMergeTargetPr('gh pr merge --body "encerrado depois de 100 dias" 6303'),
      6303,
    );
  });

  it("comando que não é gh pr merge → undefined", () => {
    assert.equal(extractGhPrMergeTargetPr("gh pr view 6303"), undefined);
    assert.equal(extractGhPrMergeTargetPr(undefined), undefined);
    assert.equal(extractGhPrMergeTargetPr(null), undefined);
  });

  it("pega o número da invocação REAL, depois de um separador", () => {
    assert.equal(extractGhPrMergeTargetPr("cd worktree && gh pr merge 42 --squash"), 42);
  });
});

// ─── shouldBlockGhPrMerge com concessão ESCOPADA a um PR (#6303 Finding S) ─

describe("shouldBlockGhPrMerge — concessão escopada ao PR (#6303 Finding S)", () => {
  const coords = new Set(["coord-a"]);

  it("grant pra #100 + merge de #100 → permite", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "interativa", { hasLiveGrant: true, grantPr: 100, targetPr: 100 }),
      false,
    );
  });

  it("grant pra #100 + merge de #200 → BLOQUEIA (permissão em branco fechada)", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "interativa", { hasLiveGrant: true, grantPr: 100, targetPr: 200 }),
      true,
    );
  });

  it("grant SEM pr (genérico) → permite pra qualquer alvo (retrocompat)", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "interativa", { hasLiveGrant: true, grantPr: undefined, targetPr: 200 }),
      false,
    );
  });

  it("grant pra #100 + alvo INDETERMINADO → BLOQUEIA (a dúvida fecha, não abre)", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "interativa", { hasLiveGrant: true, grantPr: 100, targetPr: undefined }),
      true,
    );
  });
});

// ─── readActiveCoordinatorScan — sinal de degradação (#6303 Finding B) ─────

describe("readActiveCoordinatorScan (#6303 Finding B)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `scan-degraded-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    return root;
  }
  const NOW = Date.parse("2026-08-26T12:00:00.000Z");
  const ONE_HOUR_MS = 60 * 60 * 1000;

  it("diretório ausente → ids vazio, degraded FALSE (estado conhecido, não incerteza)", () => {
    const scan = readActiveCoordinatorScan(freshRoot(), NOW);
    assert.deepEqual(scan.ids, new Set());
    assert.equal(scan.degraded, false);
  });

  it("varredura limpa (uma sessão válida) → degraded FALSE", () => {
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(
      join(sessionsDir(root), "overnight-300-s1.json"),
      JSON.stringify({
        kind: "overnight",
        sessionId: "s1",
        lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
        machineTag: machineTag(),
      }),
      "utf8",
    );
    const scan = readActiveCoordinatorScan(root, NOW);
    assert.deepEqual(scan.ids, new Set(["s1"]));
    assert.equal(scan.degraded, false);
  });

  it("JSON malformado numa entrada → degraded TRUE, mas as demais entram normalmente", () => {
    // #6303 Finding B: é exatamente o cenário que anula a leniência "solo" —
    // uma 2ª coordenadora real cuja entrada falhou ao ler não pode fazer a
    // sobrevivente se achar sozinha.
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(join(sessionsDir(root), "overnight-300-broken.json"), "{not valid json", "utf8");
    writeFileSync(
      join(sessionsDir(root), "overnight-300-s2.json"),
      JSON.stringify({
        kind: "overnight",
        sessionId: "s2",
        lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
        machineTag: machineTag(),
      }),
      "utf8",
    );
    const scan = readActiveCoordinatorScan(root, NOW);
    assert.deepEqual(scan.ids, new Set(["s2"]));
    assert.equal(scan.degraded, true);
  });

  it("readActiveCoordinatorSessionIds (wrapper) continua devolvendo só o Set, ignorando degraded", () => {
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(join(sessionsDir(root), "overnight-300-broken.json"), "{not valid json", "utf8");
    assert.deepEqual(readActiveCoordinatorSessionIds(root, NOW), new Set());
  });
});

// ─── crossMachine (#6621) — leniência de merge não pode subcontar coordenadora
// de outra máquina ────────────────────────────────────────────────────────

describe("readActiveCoordinatorScan opts.crossMachine (#6621)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `scan-crossmachine-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    return root;
  }
  function writeSession(root: string, filename: string, record: Record<string, unknown>) {
    const dir = sessionsDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), JSON.stringify(record), "utf8");
  }
  const NOW = Date.parse("2026-08-28T18:14:00.000Z");
  const ONE_HOUR_MS = 60 * 60 * 1000;

  it("default (crossMachine ausente/false) preserva o filtro por máquina — sessão de outra máquina excluída", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-eXXX.json", {
      kind: "overnight",
      sessionId: "coordenadora-300",
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: "outra-maquina-qualquer",
    });
    const scan = readActiveCoordinatorScan(root, NOW);
    assert.deepEqual(scan.ids, new Set());
  });

  it("crossMachine: true inclui coordenadora de OUTRA máquina", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-eXXX.json", {
      kind: "overnight",
      sessionId: "coordenadora-300",
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: "outra-maquina-qualquer",
    });
    const scan = readActiveCoordinatorScan(root, NOW, { crossMachine: true });
    assert.deepEqual(scan.ids, new Set(["coordenadora-300"]));
  });

  it("crossMachine: true soma coordenadoras da máquina local E de outra — size reflete o total global", () => {
    const root = freshRoot();
    writeSession(root, "overnight-300-eXXX.json", {
      kind: "overnight",
      sessionId: "coordenadora-300",
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: "outra-maquina-qualquer",
    });
    writeSession(root, "develop-neo-eYYY.json", {
      kind: "develop",
      sessionId: "coordenadora-neo",
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS).toISOString(),
      machineTag: "neo",
    });
    const scan = readActiveCoordinatorScan(root, NOW, { crossMachine: true });
    assert.equal(scan.ids.size, 2);
  });
});

describe("classifyMergeBlockCause com scan crossMachine (#6621, incidente PR #6614)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `classify-crossmachine-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    return root;
  }
  function writeSession(root: string, filename: string, record: Record<string, unknown>) {
    const dir = sessionsDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), JSON.stringify(record), "utf8");
  }
  const NOW = Date.parse("2026-08-28T18:14:00.000Z");
  const ONE_HOUR_MS = 60 * 60 * 1000;

  it("coordenadora VIVA só em outra máquina: sessão interativa local sem grant/identidade é BLOQUEADA (regressão do incidente #6621)", () => {
    // Reproduz o incidente literal do #6621: overnight vivo em 300,
    // sessão interativa em Neo sem concessão nenhuma tenta `gh pr merge`. Com
    // o scan LOCAL (sem crossMachine), a coordenadora de 300 não entra no
    // Set em Neo, `coordinators.size` vale 0, e `classifyMergeBlockCause`
    // permitia (retornava null) — o merge sem lock que o guard existe pra
    // barrar. Com `crossMachine: true` alimentando a função (o que o
    // entrypoint CLI agora faz), a coordenadora de 300 entra na contagem
    // e o caller sem identidade é bloqueado.
    const root = freshRoot();
    writeSession(root, "overnight-300-eXXX.json", {
      kind: "overnight",
      sessionId: "coordenadora-300",
      lastHeartbeat: new Date(NOW - ONE_HOUR_MS / 6).toISOString(), // 10min atrás
      machineTag: "outra-maquina-qualquer",
    });

    const localScan = readActiveCoordinatorScan(root, NOW); // sem crossMachine
    assert.equal(localScan.ids.size, 0, "scan local não vê a coordenadora de 300");
    assert.equal(
      classifyMergeBlockCause(localScan.ids, "sessao-interativa-neo", { mergeLockHolder: null, scanDegraded: false }),
      null,
      "com o scan LOCAL (comportamento pré-fix), o bug se reproduz: permite",
    );

    const crossScan = readActiveCoordinatorScan(root, NOW, { crossMachine: true });
    assert.equal(crossScan.ids.size, 1, "scan cross-máquina vê a coordenadora de 300");
    assert.equal(
      classifyMergeBlockCause(crossScan.ids, "sessao-interativa-neo", { mergeLockHolder: null, scanDegraded: false }),
      "not-authorized",
      "com o scan CROSS-MÁQUINA (fix), o caller sem identidade/grant é bloqueado",
    );
  });
});

describe("shouldBlockGhPrMerge — varredura degradada anula a leniência solo (#6303 Finding B)", () => {
  const coords = new Set(["coord-a"]);

  it("varredura DEGRADADA + lock ausente + 1 coordenadora → BLOQUEIA (não confia na contagem)", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "coord-a", { mergeLockHolder: null, scanDegraded: true }),
      true,
    );
  });

  it("varredura CONFIRMADA + mesma situação → permite (comportamento normal preservado)", () => {
    assert.equal(
      shouldBlockGhPrMerge(coords, "coord-a", { mergeLockHolder: null, scanDegraded: false }),
      false,
    );
  });
});

// ─── readMergeLockHolder — os 4 estados (#6303 Finding C/G) ────────────────

describe("readMergeLockHolder — os 4 estados (#6303 Finding C, coberto por teste no Finding G)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `merge-lock-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    mkdirSync(sessionsDir(root), { recursive: true });
    return root;
  }
  const NOW = Date.parse("2026-08-26T12:00:00.000Z");

  it("ausente → null", () => {
    assert.equal(readMergeLockHolder(freshRoot(), NOW), null);
  });

  it("válido e fresco → sessionId de quem segura", () => {
    const root = freshRoot();
    writeFileSync(
      join(sessionsDir(root), ".merge-lock.json"),
      JSON.stringify({ heldBy: "coord-a", acquiredAt: new Date(NOW - 1000).toISOString() }),
      "utf8",
    );
    assert.equal(readMergeLockHolder(root, NOW), "coord-a");
  });

  it("expirado pelo TTL → null (abandonado, ninguém segura de fato)", () => {
    const root = freshRoot();
    writeFileSync(
      join(sessionsDir(root), ".merge-lock.json"),
      JSON.stringify({ heldBy: "coord-a", acquiredAt: new Date(NOW - 3 * 60 * 1000).toISOString() }),
      "utf8",
    );
    assert.equal(readMergeLockHolder(root, NOW), null);
  });

  it("JSON malformado (existe, ilegível) → LOCK_HOLDER_CORRUPTED (POSSE, não 'livre')", () => {
    const root = freshRoot();
    writeFileSync(join(sessionsDir(root), ".merge-lock.json"), "{not valid json", "utf8");
    assert.equal(readMergeLockHolder(root, NOW), LOCK_HOLDER_CORRUPTED);
  });

  it("shape inválido (sem heldBy) → LOCK_HOLDER_CORRUPTED, mesmo tratamento", () => {
    const root = freshRoot();
    writeFileSync(join(sessionsDir(root), ".merge-lock.json"), JSON.stringify({ foo: "bar" }), "utf8");
    assert.equal(readMergeLockHolder(root, NOW), LOCK_HOLDER_CORRUPTED);
  });

  it("acquiredAt ilegível → LOCK_HOLDER_CORRUPTED, mesmo tratamento", () => {
    const root = freshRoot();
    writeFileSync(
      join(sessionsDir(root), ".merge-lock.json"),
      JSON.stringify({ heldBy: "coord-a", acquiredAt: "não-é-data" }),
      "utf8",
    );
    assert.equal(readMergeLockHolder(root, NOW), LOCK_HOLDER_CORRUPTED);
  });

  it("LOCK_HOLDER_CORRUPTED faz o guard BLOQUEAR — é o ponto do fix", () => {
    const coords = new Set(["coord-a"]);
    assert.equal(
      shouldBlockGhPrMerge(coords, "coord-a", { mergeLockHolder: LOCK_HOLDER_CORRUPTED }),
      true,
    );
  });
});

// ─── readLiveMergeGrantFor via arquivos reais (#6303 Finding G) ────────────

describe("readLiveMergeGrantFor — arquivos reais (#6303 Finding G, clock skew do Finding A)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `live-grant-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    mkdirSync(sessionsDir(root), { recursive: true });
    return root;
  }
  function writeCoordinator(root: string, filename: string, record: Record<string, unknown>) {
    writeFileSync(join(sessionsDir(root), filename), JSON.stringify(record), "utf8");
  }
  const NOW = Date.parse("2026-08-26T12:00:00.000Z");
  const base = (overrides: Record<string, unknown>) => ({
    kind: "overnight",
    sessionId: "coord-a",
    lastHeartbeat: new Date(NOW).toISOString(),
    machineTag: machineTag(),
    ...overrides,
  });

  it("grant válido → retorna o grant", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: { grantedTo: "interativa", grantedBy: "coord-a", grantedAt: new Date(NOW).toISOString() },
    }));
    const found = readLiveMergeGrantFor(root, "interativa", NOW);
    assert.ok(found);
    assert.equal(found.grantedTo, "interativa");
  });

  it("grant expirado pelo TTL → null", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW - 11 * 60 * 1000).toISOString(),
      },
    }));
    assert.equal(readLiveMergeGrantFor(root, "interativa", NOW), null);
  });

  it("grant consumido → null (uso único)", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW).toISOString(),
        consumedAt: new Date(NOW).toISOString(),
      },
    }));
    assert.equal(readLiveMergeGrantFor(root, "interativa", NOW), null);
  });

  it("auto-concessão (grantedTo === grantedBy) → null, mesmo gravada à mão", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: { grantedTo: "coord-a", grantedBy: "coord-a", grantedAt: new Date(NOW).toISOString() },
    }));
    assert.equal(readLiveMergeGrantFor(root, "coord-a", NOW), null);
  });

  it("grant de OUTRA sessão → null pra quem pergunta", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: { grantedTo: "outra-sessao", grantedBy: "coord-a", grantedAt: new Date(NOW).toISOString() },
    }));
    assert.equal(readLiveMergeGrantFor(root, "interativa", NOW), null);
  });

  it("grantedAt poucos segundos NO FUTURO, dentro da tolerância de skew → AINDA VALE (#6303 Finding A, o bug real)", () => {
    // Reproduz o cenário exato do Finding A: uma coordenadora com o relógio
    // levemente adiantado concede a janela — o timestamp parece "no futuro"
    // pra quem lê. Antes do fix (`ageMs < 0` puro) isto era descartado em
    // silêncio, anulando a #6296 no cenário cross-máquina que ela existe pra
    // cobrir.
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW + 5_000).toISOString(), // 5s no futuro — dentro dos 60s de tolerância
      },
    }));
    const found = readLiveMergeGrantFor(root, "interativa", NOW);
    assert.ok(found, "concessão poucos segundos no futuro deveria continuar valendo (clock skew normal)");
  });

  it("grantedAt MUITO no futuro, além da tolerância → null (não é mais jitter normal)", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW + 5 * 60 * 1000).toISOString(), // 5min no futuro
      },
    }));
    assert.equal(readLiveMergeGrantFor(root, "interativa", NOW), null);
  });

  it("coordenadora concedente STALE (heartbeat morto há mais de 90min) → concessão não vale (defesa em profundidade)", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      lastHeartbeat: new Date(NOW - 91 * 60 * 1000).toISOString(),
      merge_grant: { grantedTo: "interativa", grantedBy: "coord-a", grantedAt: new Date(NOW).toISOString() },
    }));
    assert.equal(readLiveMergeGrantFor(root, "interativa", NOW), null);
  });
});

// ─── readConsumedGrantFor (#7171) ───────────────────────────────────────────

describe("readConsumedGrantFor — espelho invertido de readLiveMergeGrantFor (#7171)", () => {
  const roots: string[] = [];
  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });
  function freshRoot() {
    const root = join(tmpdir(), `consumed-grant-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    roots.push(root);
    mkdirSync(sessionsDir(root), { recursive: true });
    return root;
  }
  function writeCoordinator(root: string, filename: string, record: Record<string, unknown>) {
    writeFileSync(join(sessionsDir(root), filename), JSON.stringify(record), "utf8");
  }
  const NOW = Date.parse("2026-09-02T23:00:00.000Z");
  const base = (overrides: Record<string, unknown>) => ({
    kind: "overnight",
    sessionId: "coord-a",
    lastHeartbeat: new Date(NOW).toISOString(),
    machineTag: machineTag(),
    ...overrides,
  });

  it("grant VIVO (não consumido) → null — é o caso que readLiveMergeGrantFor cobre, não este", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: { grantedTo: "interativa", grantedBy: "coord-a", grantedAt: new Date(NOW).toISOString() },
    }));
    assert.equal(readConsumedGrantFor(root, "interativa", NOW), null);
  });

  it("grant CONSUMIDO → retorna o grant (é exatamente o cenário do #7171: consume-merge-grant chamado antes do merge)", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW).toISOString(),
        consumedAt: new Date(NOW).toISOString(),
      },
    }));
    const found = readConsumedGrantFor(root, "interativa", NOW);
    assert.ok(found);
    assert.equal(found.grantedTo, "interativa");
    assert.ok(found.consumedAt);
  });

  it("grant consumido de OUTRA sessão → null pra quem pergunta", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "outra-sessao",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW).toISOString(),
        consumedAt: new Date(NOW).toISOString(),
      },
    }));
    assert.equal(readConsumedGrantFor(root, "interativa", NOW), null);
  });

  it("grant consumido, mas grantedAt expirado pelo TTL → null (não fica sinalizando pra sempre)", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({
      merge_grant: {
        grantedTo: "interativa",
        grantedBy: "coord-a",
        grantedAt: new Date(NOW - 11 * 60 * 1000).toISOString(),
        consumedAt: new Date(NOW - 10 * 60 * 1000).toISOString(),
      },
    }));
    assert.equal(readConsumedGrantFor(root, "interativa", NOW), null);
  });

  it("nenhum grant registrado → null", () => {
    const root = freshRoot();
    writeCoordinator(root, "overnight-x-coord-a.json", base({}));
    assert.equal(readConsumedGrantFor(root, "interativa", NOW), null);
  });
});

// ─── resolveGrantWasConsumed (#7171 parte 2, achado do review do PR #7223) ──
//
// `readConsumedGrantFor` sozinho não compara o PR da concessão consumida
// contra o PR sendo mergeado agora — quem faz essa comparação é
// `resolveGrantWasConsumed`, no mesmo critério de escopo que
// `grantCoversTarget` usa dentro de `classifyMergeBlockCause`.

describe("resolveGrantWasConsumed (#7223) — o hint de janela auto-consumida só vale pro PR CERTO", () => {
  it("consumedGrant null → false (não há o que diagnosticar)", () => {
    assert.equal(resolveGrantWasConsumed(null, 100), false);
  });

  it("concessão consumida GENÉRICA (pr undefined, retrocompat) → true pra qualquer targetPr", () => {
    assert.equal(resolveGrantWasConsumed({ pr: undefined }, 100), true);
    assert.equal(resolveGrantWasConsumed({ pr: undefined }, undefined), true);
  });

  it("concessão consumida ESCOPADA que bate com o PR sendo mergeado agora → true", () => {
    assert.equal(resolveGrantWasConsumed({ pr: 7171 }, 7171), true);
  });

  it("cenário #7223 — consumida a janela do PR A, mergeando o PR B agora → false (nunca houve concessão pra B)", () => {
    // A sessão mergeou legitimamente o PR A (consumindo a concessão dele) e,
    // minutos depois, tenta mergear o PR B — sem concessão nenhuma pra B. O
    // bloqueio 'not-authorized' continua correto; o que este teste trava é
    // que o HINT não minta "você já tinha concessão pra este PR e a
    // queimou" — nunca houve.
    assert.equal(resolveGrantWasConsumed({ pr: 7100 }, 7200), false);
  });

  it("targetPr INDETERMINADO (undefined) contra concessão consumida ESCOPADA → false — a dúvida fecha, não abre", () => {
    assert.equal(resolveGrantWasConsumed({ pr: 7171 }, undefined), false);
  });
});

// #7303: guard #5716 bloqueava `gh pr merge` de uma sessão sem escape hatch
// quando toda coordenadora ativa é INALCANÇÁVEL (`grant-merge` normal é
// estruturalmente impossível). `onlyUnreachableCoordinatorsActive`
// é o discriminador puro; `readLiveSelfAuthorizationFor` lê o registro que
// `selfAuthorizeMerge` (scripts/lib/session-registry.ts) grava no PRÓPRIO
// arquivo da sessão bloqueada; `classifyMergeBlockCause` compõe os dois com
// o merge lock exatamente como já compõe `merge_grant` (a auto-autorização
// destrava IDENTIDADE, nunca TEMPO — o lock continua obrigatório).
//
// #7546: o discriminador deixou de ser o KIND (`!== "continuo"`) e passou a
// ser a ALCANÇABILIDADE (`attended !== false`, com fallback pra kind quando
// o record é anterior ao #7546 e não traz o campo). Sem esta metade, o
// `selfAuthorizeMerge` corrigido concedia a auto-autorização e o `gh pr
// merge` real continuava bloqueado aqui — as duas cópias precisam concordar.

describe("onlyUnreachableCoordinatorsActive (#7303, #7546)", () => {
  it("nenhuma coordenadora (Map vazio) → false", () => {
    assert.equal(onlyUnreachableCoordinatorsActive({ kinds: new Map() }), false);
  });

  it("uma única coordenadora continuo → true", () => {
    assert.equal(onlyUnreachableCoordinatorsActive({ kinds: new Map([["sess-continuo", "continuo"]]) }), true);
  });

  it("duas coordenadoras, ambas continuo → true", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([
          ["sess-c1", "continuo"],
          ["sess-c2", "continuo"],
        ]),
      }),
      true,
    );
  });

  it("uma coordenadora continuo + uma overnight → false (há interlocutor)", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([
          ["sess-continuo", "continuo"],
          ["sess-overnight", "overnight"],
        ]),
      }),
      false,
    );
  });

  it("uma coordenadora develop sozinha → false", () => {
    assert.equal(onlyUnreachableCoordinatorsActive({ kinds: new Map([["sess-develop", "develop"]]) }), false);
  });

  it("não é um Map → false (fail-safe)", () => {
    assert.equal(onlyUnreachableCoordinatorsActive(undefined), false);
    assert.equal(onlyUnreachableCoordinatorsActive(null), false);
    assert.equal(onlyUnreachableCoordinatorsActive({ kinds: undefined }), false);
  });

  // #7546 — o cenário da issue: overnight ATIVA, mas registrada
  // `--unattended` (task agendada/dispatched, sem quem leia SendMessage).
  it("overnight com attended:false → true (inalcançável, mesmo tratamento que continuo)", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([["sess-overnight", "overnight"]]),
        attended: new Map([["sess-overnight", false]]),
      }),
      true,
    );
  });

  it("overnight attended:false + continuo → true (as duas inalcançáveis)", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([
          ["sess-overnight", "overnight"],
          ["sess-continuo", "continuo"],
        ]),
        attended: new Map([["sess-overnight", false]]),
      }),
      true,
    );
  });

  it("overnight attended:false + develop ALCANÇÁVEL → false (há interlocutor, pede a janela a ela)", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([
          ["sess-overnight", "overnight"],
          ["sess-develop", "develop"],
        ]),
        attended: new Map([
          ["sess-overnight", false],
          ["sess-develop", true],
        ]),
      }),
      false,
    );
  });

  it("continuo com attended:true explícito → false (o sinal explícito vence o kind)", () => {
    assert.equal(
      onlyUnreachableCoordinatorsActive({
        kinds: new Map([["sess-continuo", "continuo"]]),
        attended: new Map([["sess-continuo", true]]),
      }),
      false,
    );
  });

  it("campo ausente (record anterior ao #7546) mantém a leitura antiga por kind", () => {
    // continuo sem o campo continua inalcançável…
    assert.equal(
      onlyUnreachableCoordinatorsActive({ kinds: new Map([["c", "continuo"]]), attended: new Map() }),
      true,
    );
    // …e overnight sem o campo continua alcançável (comportamento pré-#7546).
    assert.equal(
      onlyUnreachableCoordinatorsActive({ kinds: new Map([["o", "overnight"]]), attended: new Map() }),
      false,
    );
  });
});

describe("readLiveSelfAuthorizationFor (#7303)", () => {
  const roots: string[] = [];

  after(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  function freshRoot() {
    const root = join(
      tmpdir(),
      `block-gh-pr-merge-hook-selfauth-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    return root;
  }

  function writeSession(root: string, filename: string, record: Record<string, unknown>) {
    const dir = sessionsDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), JSON.stringify(record), "utf8");
  }

  const NOW = Date.parse("2026-09-03T12:00:00.000Z");
  const ONE_MIN_MS = 60 * 1000;

  it("sem registro nenhum → null", () => {
    assert.equal(readLiveSelfAuthorizationFor(freshRoot(), "sess-bloqueada", NOW), null);
  });

  it("registro com self_authorized_merge VIVO (dentro do TTL) → devolve o record", () => {
    const root = freshRoot();
    writeSession(root, "interactive-300-sess-bloqueada.json", {
      kind: "interactive",
      sessionId: "sess-bloqueada",
      machineTag: machineTag(),
      startedAt: new Date(NOW - ONE_MIN_MS).toISOString(),
      lastHeartbeat: new Date(NOW - ONE_MIN_MS).toISOString(),
      self_authorized_merge: {
        reason: "única coordenadora ativa é continuo",
        pr: 7273,
        authorizedAt: new Date(NOW - ONE_MIN_MS).toISOString(),
      },
    });
    const found = readLiveSelfAuthorizationFor(root, "sess-bloqueada", NOW);
    assert.ok(found);
    assert.equal(found.pr, 7273);
    assert.equal(found.reason, "única coordenadora ativa é continuo");
  });

  it("registro EXPIRADO (além do TTL de 10min) → null", () => {
    const root = freshRoot();
    writeSession(root, "interactive-300-sess-velha.json", {
      kind: "interactive",
      sessionId: "sess-velha",
      machineTag: machineTag(),
      self_authorized_merge: {
        reason: "expirado",
        authorizedAt: new Date(NOW - 11 * ONE_MIN_MS).toISOString(),
      },
    });
    assert.equal(readLiveSelfAuthorizationFor(root, "sess-velha", NOW), null);
  });

  it("registro de OUTRA sessão não é encontrado — casa por sufixo -{sessionId}.json", () => {
    const root = freshRoot();
    writeSession(root, "interactive-300-sess-outra.json", {
      kind: "interactive",
      sessionId: "sess-outra",
      machineTag: machineTag(),
      self_authorized_merge: { reason: "x", authorizedAt: new Date(NOW - ONE_MIN_MS).toISOString() },
    });
    assert.equal(readLiveSelfAuthorizationFor(root, "sess-bloqueada", NOW), null);
  });

  it("cópia de conflito do OneDrive (-safeBackup-) é ignorada", () => {
    const root = freshRoot();
    writeSession(root, "interactive-300-sess-bkp-safeBackup-0001.json", {
      kind: "interactive",
      sessionId: "sess-bkp",
      machineTag: machineTag(),
      self_authorized_merge: { reason: "x", authorizedAt: new Date(NOW - ONE_MIN_MS).toISOString() },
    });
    assert.equal(readLiveSelfAuthorizationFor(root, "sess-bkp", NOW), null);
  });

  it("JSON malformado numa entrada não derruba a busca — segue pras demais", () => {
    const root = freshRoot();
    mkdirSync(sessionsDir(root), { recursive: true });
    writeFileSync(join(sessionsDir(root), "interactive-300-sess-bloqueada.json"), "{not valid json", "utf8");
    assert.equal(readLiveSelfAuthorizationFor(root, "sess-bloqueada", NOW), null);
  });
});

describe("classifyMergeBlockCause — auto-autorização (#7303)", () => {
  it("hasSelfAuthorization=true, sem grant, não-coordenadora, lock livre, 1 coordenadora → 'contention-grantee' (não 'not-authorized': identidade destravada, lock ainda exigido)", () => {
    const coords = new Set(["sess-continuo"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", {
        hasSelfAuthorization: true,
        mergeLockHolder: null,
      }),
      "contention-grantee",
    );
  });

  it("sem auto-autorização, mesmo cenário → 'not-authorized' (comportamento inalterado pro caso comum)", () => {
    const coords = new Set(["sess-continuo"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", { mergeLockHolder: null }),
      "not-authorized",
    );
  });

  it("auto-autorização ESCOPADA que bate com o PR sendo mergeado → destrava identidade", () => {
    const coords = new Set(["sess-continuo"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", {
        hasSelfAuthorization: true,
        selfAuthPr: 7273,
        targetPr: 7273,
        mergeLockHolder: null,
      }),
      "contention-grantee",
    );
  });

  it("auto-autorização ESCOPADA que NÃO bate com o PR sendo mergeado → continua 'not-authorized'", () => {
    const coords = new Set(["sess-continuo"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", {
        hasSelfAuthorization: true,
        selfAuthPr: 7273,
        targetPr: 9999,
        mergeLockHolder: null,
      }),
      "not-authorized",
    );
  });

  it("lock preso por OUTRA sessão → 'lock-held-other' MESMO com auto-autorização viva (identidade não destrava tempo)", () => {
    const coords = new Set(["sess-continuo"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", {
        hasSelfAuthorization: true,
        mergeLockHolder: "sess-continuo",
      }),
      "lock-held-other",
    );
  });

  it("auto-autorização não afeta o caso NORMAL (coordenadora chamando por si, sem auto-autorização) — continua null", () => {
    const coords = new Set(["coord-a"]);
    assert.equal(classifyMergeBlockCause(coords, "coord-a", { mergeLockHolder: null }), null);
  });

  it("auto-autorização não afeta o caso de MÚLTIPLAS coordenadoras não-continuo — continua bloqueando normalmente sem ela", () => {
    // Regressão de segurança: uma sessão bloqueada por uma rodada
    // overnight/develop normal não pode se auto-autorizar só porque o ctx
    // teria o campo — é responsabilidade do CHAMADOR (entrypoint CLI/
    // selfAuthorizeMerge) nunca setar hasSelfAuthorization=true nesse caso;
    // este teste documenta que, se REALMENTE setado, o guard ainda assim só
    // destrava identidade (comportamento idêntico a merge_grant) — a
    // proteção real de "nunca deveria estar true aqui" vive em
    // `selfAuthorizeMerge`/`onlyUnreachableCoordinatorsActive` no entrypoint,
    // não neste classificador puro.
    const coords = new Set(["coord-overnight", "coord-develop"]);
    assert.equal(
      classifyMergeBlockCause(coords, "sess-bloqueada", {
        hasSelfAuthorization: true,
        mergeLockHolder: null,
      }),
      "contention-multi-coordinator",
    );
  });
});

// #7353 fleet review Finding 1: `selfAuthStillValid` no entrypoint CLI
// (`scripts/lib/block-gh-pr-merge-subagent.mjs`, não exportado — só
// testável via stdin real) precisa exigir `!scan.degraded`, não só
// `onlyUnreachableCoordinatorsActive(scan)`. Sem isso, uma varredura
// DEGRADADA (uma entrada `overnight`/`develop` que falhou ao ler/parsear)
// podia deixar `scan.kinds` só com `continuo` por SUBCONTAGEM — a auto-
// autorização "confirmava" um estado que a varredura não confirmou de
// verdade. `classifyMergeBlockCause` já bloqueava de qualquer forma via
// `ctx.scanDegraded` (não dependia de `hasSelfAuthorization`), então nunca
// foi um bypass real — mas o teste end-to-end abaixo prova o COMPORTAMENTO
// final do hook (nunca permite `gh pr merge` com varredura degradada),
// não só a composição interna de `ctx`.
describe("#7353 Finding 1 — entrypoint CLI: varredura degradada NUNCA permite gh pr merge, mesmo com auto-autorização viva", () => {
  const HOOK_PATH = fileURLToPath(new URL("../.claude/hooks/block-gh-pr-merge-subagent.mjs", import.meta.url));
  const roots: string[] = [];

  after(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });

  function makeRoot(): string {
    const root = join(
      tmpdir(),
      `block-gh-pr-merge-hook-e2e-degraded-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    roots.push(root);
    mkdirSync(sessionsDir(root), { recursive: true });
    // `resolveMainRepoRoot` (dentro do hook) roda `git rev-parse
    // --git-common-dir` no cwd — sem `.git`, o comando falha e o hook cai no
    // fallback de path relativo ao PRÓPRIO arquivo do hook (não a este
    // root), então os arquivos de sessão escritos abaixo nunca seriam lidos.
    // Mesmo padrão de `makeGitRepo()` em test/session-conflicts-and-merge-grant.test.ts.
    spawnSync("git", ["init", "-q"], { cwd: root });
    return root;
  }

  function runHook(root: string, payload: Record<string, unknown>) {
    const r = spawnSync(process.execPath, [HOOK_PATH], {
      cwd: root,
      input: JSON.stringify(payload),
      encoding: "utf8",
      timeout: 10_000,
      env: withIsolatedGhConfig(),
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  it("continuo ativo (JSON válido) + overnight CORROMPIDO (varredura degradada) + auto-autorização viva pra este session_id → BLOQUEIA, nunca permite", () => {
    const root = makeRoot();
    const dir = sessionsDir(root);
    const tag = machineTag();
    const now = new Date().toISOString();

    // Coordenadora continuo, saudável.
    writeFileSync(
      join(dir, `continuo-${tag}-cron-1.json`),
      JSON.stringify({ kind: "continuo", sessionId: "cron-1", machineTag: tag, lastHeartbeat: now }),
      "utf8",
    );
    // Coordenadora overnight, mas o ARQUIVO está corrompido — simula a
    // falha de leitura/parse que degrada a varredura (`readActiveCoordinatorScan`
    // marca `degraded: true` quando uma entrada não parseia como JSON).
    writeFileSync(join(dir, `overnight-${tag}-coord-real.json`), "{isto não é json válido", "utf8");
    // A sessão bloqueada tem uma auto-autorização viva (dentro do TTL).
    writeFileSync(
      join(dir, `interactive-${tag}-sess-bloqueada.json`),
      JSON.stringify({
        kind: "interactive",
        sessionId: "sess-bloqueada",
        machineTag: tag,
        lastHeartbeat: now,
        self_authorized_merge: { reason: "teste #7353", authorizedAt: now },
      }),
      "utf8",
    );

    const payload = {
      session_id: "sess-bloqueada",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 7353 --squash" },
    };
    const res = runHook(root, payload);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    assert.ok(res.stdout.trim() !== "", "esperava um bloqueio (hookSpecificOutput) — varredura degradada nunca permite");
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
  });

  it("mesmo cenário SEM o arquivo overnight corrompido + merge lock JÁ adquirido pela própria chamadora → PERMITE via auto-autorização", () => {
    // #7303 é explícito: a auto-autorização destrava IDENTIDADE, nunca
    // TEMPO — sem o merge lock adquirido pela PRÓPRIA chamadora, o cenário
    // "1 coordenadora ativa (continuo), chamador NÃO é ela" ainda bloqueia
    // como 'contention-grantee' (mesmo comportamento de `merge_grant`,
    // testado em `classifyMergeBlockCause — auto-autorização`). Este teste
    // reproduz o fluxo COMPLETO documentado no BLOCK_REASON/self-authorize-merge:
    // self-authorize-merge → merge-lock-acquire --pr N → gh pr merge.
    const root = makeRoot();
    const dir = sessionsDir(root);
    const tag = machineTag();
    const now = new Date().toISOString();

    writeFileSync(
      join(dir, `continuo-${tag}-cron-1.json`),
      JSON.stringify({ kind: "continuo", sessionId: "cron-1", machineTag: tag, lastHeartbeat: now }),
      "utf8",
    );
    writeFileSync(
      join(dir, `interactive-${tag}-sess-bloqueada.json`),
      JSON.stringify({
        kind: "interactive",
        sessionId: "sess-bloqueada",
        machineTag: tag,
        lastHeartbeat: now,
        self_authorized_merge: { reason: "teste #7353", authorizedAt: now },
      }),
      "utf8",
    );
    // merge-lock-acquire --pr 7353, já feito pela própria "sess-bloqueada".
    writeFileSync(
      join(dir, ".merge-lock.json"),
      JSON.stringify({ heldBy: "sess-bloqueada", acquiredAt: now, pr: 7353 }),
      "utf8",
    );

    const payload = {
      session_id: "sess-bloqueada",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 7353 --squash" },
    };
    const res = runHook(root, payload);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    assert.equal(
      res.stdout.trim(),
      "",
      "sem varredura degradada, com o lock em mãos da própria chamadora, a auto-autorização deveria destravar identidade — sem bloqueio",
    );
  });

  it("MESMO cenário, mas SEM adquirir o merge lock antes → continua bloqueando ('contention-grantee') — identidade não destrava tempo", () => {
    const root = makeRoot();
    const dir = sessionsDir(root);
    const tag = machineTag();
    const now = new Date().toISOString();

    writeFileSync(
      join(dir, `continuo-${tag}-cron-1.json`),
      JSON.stringify({ kind: "continuo", sessionId: "cron-1", machineTag: tag, lastHeartbeat: now }),
      "utf8",
    );
    writeFileSync(
      join(dir, `interactive-${tag}-sess-bloqueada.json`),
      JSON.stringify({
        kind: "interactive",
        sessionId: "sess-bloqueada",
        machineTag: tag,
        lastHeartbeat: now,
        self_authorized_merge: { reason: "teste #7353", authorizedAt: now },
      }),
      "utf8",
    );
    // Nenhum .merge-lock.json — a chamadora nunca adquiriu o lock.

    const payload = {
      session_id: "sess-bloqueada",
      tool_name: "Bash",
      tool_input: { command: "gh pr merge 7353 --squash" },
    };
    const res = runHook(root, payload);
    assert.equal(res.status, 0);
    assert.equal(res.stderr, "");
    assert.ok(res.stdout.trim() !== "", "auto-autorização sem o lock adquirido ainda deveria bloquear");
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.hookSpecificOutput.permissionDecision, "deny");
    assert.match(parsed.hookSpecificOutput.permissionDecisionReason, /MERGE LOCK/);
  });
});
