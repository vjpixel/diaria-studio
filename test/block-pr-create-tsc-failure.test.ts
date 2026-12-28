import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  TSC_PR_GUARD_BYPASS_ENV,
  checkTscAvailable,
  isSpawnTimeout,
  TSC_PROBE_TIMEOUT,
  runTypecheck,
  truncateTscOutput,
  buildTscDenyMessage,
  buildTscUnavailableDenyMessage,
  logTscGuardEvent,
  applyTscGuardBypass,
  bypassSource,
  commandHasBypassAssignment,
  isEnvPrefixedGhPrCreate,
  isTscGuardedPrCreate,
  handlePayload,
  hasTsconfig,
  isTypecheckRelevantPath,
  prCreateBaseFlag,
  prDiffTouchesTypecheck,
} from "../.claude/hooks/block-pr-create-tsc-failure.mjs";

// #8482: guard mecânico que bloqueia `gh pr create` quando `npx tsc --noEmit`
// falha na branch — reconstitui o cenário real (#8478/#8456: 2 PRs do
// `continuo` chegaram ao CI com TS2304 que um `tsc --noEmit` local pegaria
// na hora) travando as duas direções: branch com erro de tipo recusa,
// branch limpa passa.

describe("checkTscAvailable (#8482)", () => {
  it("true quando 'npx --no-install tsc --version' resolve (status 0)", () => {
    const fakeSpawn = () => ({ status: 0, stdout: "Version 5.x\n", stderr: "", error: null });
    assert.equal(checkTscAvailable("/wt", fakeSpawn as never), true);
  });

  it("false quando npx --no-install falha (sem node_modules local nem ancestral com typescript)", () => {
    const fakeSpawn = () => ({ status: 1, stdout: "", stderr: "npm ERR! could not determine executable to run\n", error: null });
    assert.equal(checkTscAvailable("/wt", fakeSpawn as never), false);
  });

  it("false quando o spawn falha (npx ausente do PATH)", () => {
    const fakeSpawn = () => ({ error: new Error("spawnSync npx ENOENT") });
    assert.equal(checkTscAvailable("/wt", fakeSpawn as never), false);
  });

  // #8482 achado ao vivo: um worktree ANINHADO dentro do checkout principal
  // não tem node_modules PRÓPRIO, mas `npx --no-install tsc --version`
  // resolve via o node_modules ANCESTRAL — esse é o caso comum (worktree
  // recém-criado, ainda sem `npm ci`) e não pode virar deny.
  it("true simula o caso real de worktree aninhado sem node_modules local (resolução ancestral)", () => {
    const fakeSpawn = (_cmd: string, args: string[]) => {
      assert.deepEqual(args, ["--no-install", "tsc", "--version"]);
      return { status: 0, stdout: "Version 5.7.2\n", stderr: "", error: null };
    };
    assert.equal(checkTscAvailable("/repo/.claude/worktrees/agent-x", fakeSpawn as never), true);
  });

  // #15051: no Neo sob carga a sonda de 15 s estourou com o tsc instalado e o
  // guard recusou como "tsc não resolvível". Timeout tem retorno próprio.
  it("TSC_PROBE_TIMEOUT (não false) quando o spawnSync estoura o prazo (ETIMEDOUT)", () => {
    const err = Object.assign(new Error("spawnSync /bin/sh ETIMEDOUT"), { code: "ETIMEDOUT" });
    const fakeSpawn = () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "", error: err });
    assert.equal(checkTscAvailable("/wt", fakeSpawn as never), TSC_PROBE_TIMEOUT);
  });

  it("TSC_PROBE_TIMEOUT quando o processo morre por sinal sem error (status null)", () => {
    const fakeSpawn = () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "", error: null });
    assert.equal(checkTscAvailable("/wt", fakeSpawn as never), TSC_PROBE_TIMEOUT);
  });

  it("isSpawnTimeout: ENOENT não é timeout; ETIMEDOUT e status null são", () => {
    assert.equal(isSpawnTimeout({ error: Object.assign(new Error("x"), { code: "ENOENT" }) }), false);
    assert.equal(isSpawnTimeout({ error: Object.assign(new Error("x"), { code: "ETIMEDOUT" }) }), true);
    assert.equal(isSpawnTimeout({ status: null, error: null }), true);
    assert.equal(isSpawnTimeout({ status: 1, error: null }), false);
  });
});

describe("sonda que estourou o tempo no fluxo do hook (#15051)", () => {
  function deps(overrides: Record<string, unknown>) {
    const logs: string[] = [];
    let typecheckCalls = 0;
    const d = {
      env: {},
      hookDir: "/studio/.claude/hooks",
      resolveRepoRoot: () => "/studio",
      isForeignRepo: () => false,
      isStudio: () => true,
      resolveLogRoot: () => "/studio",
      hasTsconfigFn: () => true,
      diffTouchesTypecheckFn: () => true,
      warnFn: () => {},
      checkTscAvailableFn: () => TSC_PROBE_TIMEOUT,
      runTypecheckFn: () => {
        typecheckCalls++;
        return { infra: false, ok: true, output: "" };
      },
      logFn: (message: string) => {
        logs.push(message);
      },
      ...overrides,
    };
    return { d, logs, typecheckCalls: () => typecheckCalls };
  }
  const payload = { tool_name: "Bash", tool_input: { command: "gh pr create --fill" } };
  type Out = { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } } | undefined;

  it("sonda estourou + typecheck limpo → PR liberada (o caso do Neo), com log próprio", () => {
    const { d, logs, typecheckCalls } = deps({});
    assert.equal(handlePayload(payload, d as never), undefined);
    assert.equal(typecheckCalls(), 1);
    assert.ok(logs.includes("tsc_pr_guard_probe_timeout"));
  });

  it("sonda estourou + typecheck com erro de tipo → deny de erro de tipo", () => {
    const { d } = deps({
      runTypecheckFn: () => ({ infra: false, ok: false, output: "scripts/x.ts(1,1): error TS2304: Cannot find name 'y'." }),
    });
    const out = handlePayload(payload, d as never) as Out;
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(out?.hookSpecificOutput?.permissionDecisionReason ?? "", /TS2304/);
  });

  it("sonda estourou + npx não acha o tsc → deny de 'não resolvível', nunca de erro de tipo", () => {
    const { d } = deps({
      runTypecheckFn: () => ({ infra: false, ok: false, output: "npm error could not determine executable to run\n" }),
    });
    const out = handlePayload(payload, d as never) as Out;
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
    assert.match(out?.hookSpecificOutput?.permissionDecisionReason ?? "", /não foi possível resolver `tsc`/);
  });

  it("sonda respondeu false (tsc ausente de fato) → deny sem rodar o typecheck", () => {
    const { d, typecheckCalls } = deps({ checkTscAvailableFn: () => false });
    const out = handlePayload(payload, d as never) as Out;
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(typecheckCalls(), 0);
  });

  it("runTypecheck usa --no-install (não baixa o pacote `tsc` do registry depois de uma sonda lenta)", () => {
    let seen: string[] = [];
    runTypecheck("/wt", ((_cmd: string, args: string[]) => {
      seen = args;
      return { status: 0, stdout: "", stderr: "", error: null };
    }) as never);
    assert.deepEqual(seen, ["--no-install", "tsc", "--noEmit"]);
  });
});

describe("runTypecheck (#8482)", () => {
  it("ok:true quando tsc sai com status 0 (typecheck limpo)", () => {
    const fakeSpawn = () => ({ status: 0, stdout: "", stderr: "", error: null });
    const result = runTypecheck("/wt", fakeSpawn as never);
    assert.equal(result.infra, false);
    assert.equal(result.ok, true);
  });

  it("ok:false + output com o erro quando tsc encontra erro de tipo (caso #8478/#8456)", () => {
    const tscOutput = "scripts/lib/ads-campaign-economics.ts(388,7): error TS2304: Cannot find name 'excluded'.\n";
    const fakeSpawn = () => ({ status: 2, stdout: tscOutput, stderr: "", error: null });
    const result = runTypecheck("/wt", fakeSpawn as never);
    assert.equal(result.infra, false);
    assert.equal(result.ok, false);
    assert.match(result.output, /TS2304/);
    assert.match(result.output, /excluded/);
  });

  it("infra:true quando o spawn falha (binário ausente) — nunca tratado como erro de tipo", () => {
    const fakeSpawn = () => ({ error: new Error("spawnSync npx ENOENT") });
    const result = runTypecheck("/wt", fakeSpawn as never);
    assert.equal(result.infra, true);
    assert.equal(result.ok, false);
    assert.match(result.output, /ENOENT/);
  });

  it("infra:true quando tsc não termina (status null — timeout/sinal)", () => {
    const fakeSpawn = () => ({ status: null, stdout: "", stderr: "", error: null });
    const result = runTypecheck("/wt", fakeSpawn as never);
    assert.equal(result.infra, true);
  });

  it("combina stdout+stderr no output", () => {
    const fakeSpawn = () => ({ status: 1, stdout: "linha-stdout\n", stderr: "linha-stderr\n", error: null });
    const result = runTypecheck("/wt", fakeSpawn as never);
    assert.match(result.output, /linha-stdout/);
    assert.match(result.output, /linha-stderr/);
  });
});

describe("truncateTscOutput (#8482)", () => {
  it("devolve o texto intacto quando cabe no limite", () => {
    assert.equal(truncateTscOutput("erro curto", 100), "erro curto");
  });

  it("trunca e sinaliza quanto sobrou quando excede o limite", () => {
    const big = "x".repeat(50);
    const out = truncateTscOutput(big, 10);
    assert.equal(out.startsWith("x".repeat(10)), true);
    assert.match(out, /truncado/);
  });

  it("não-string vira string vazia", () => {
    assert.equal(truncateTscOutput(undefined as never), "");
  });
});

describe("buildTscDenyMessage / buildMissingNodeModulesDenyMessage (#8482)", () => {
  it("mensagem de deny cita o erro do tsc e o escape hatch explícito", () => {
    const msg = buildTscDenyMessage("error TS2304: Cannot find name 'excluded'.");
    assert.match(msg, /#8482/);
    assert.match(msg, /TS2304/);
    assert.match(msg, new RegExp(TSC_PR_GUARD_BYPASS_ENV));
  });

  it("mensagem de tsc indisponível nunca finge ser erro de tipo — é clara sobre o bootstrap", () => {
    const msg = buildTscUnavailableDenyMessage("/wt");
    assert.match(msg, /npm ci/);
    assert.doesNotMatch(msg, /TS\d{4}/);
  });
});

describe("logTscGuardEvent (#8482) — fail-soft e nunca silencioso quando usado", () => {
  it("grava 1 linha JSONL em data/run-log.jsonl sob repoRoot", () => {
    const writes: Array<{ path: string; content: string }> = [];
    const mkdirs: string[] = [];
    logTscGuardEvent(
      "tsc_pr_guard_bypassed",
      { command: "gh pr create --title x" },
      {
        repoRoot: "/wt",
        appendFn: (path: string, content: string) => writes.push({ path, content }),
        mkdirFn: (dir: string) => mkdirs.push(dir),
      } as never,
    );
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, join("/wt", "data", "run-log.jsonl")); // `join`: separador do SO (#11243)
    const parsed = JSON.parse(writes[0].content.trim());
    assert.equal(parsed.message, "tsc_pr_guard_bypassed");
    assert.equal(parsed.agent, "pr-create-tsc-guard");
    assert.equal(parsed.details.command, "gh pr create --title x");
  });

  it("nunca lança quando appendFn falha (fail-soft, mesmo contrato dos outros hooks)", () => {
    assert.doesNotThrow(() => {
      logTscGuardEvent(
        "x",
        {},
        {
          repoRoot: "/wt",
          appendFn: () => {
            throw new Error("disco cheio");
          },
        } as never,
      );
    });
  });

  it("repoRoot ausente/vazio não tenta escrever", () => {
    let called = false;
    logTscGuardEvent(
      "x",
      {},
      {
        repoRoot: "",
        appendFn: () => {
          called = true;
        },
      } as never,
    );
    assert.equal(called, false);
  });
});

// #13539: o escape hatch documentado é `DIARIA_ALLOW_PR_WITH_TSC_ERRORS=1 gh pr
// create ...`, mas o hook roda no processo do harness — a atribuição inline
// nunca chega ao `process.env` dele. Antes do fix o prefixo nem era lido como
// `gh pr create` (o hook saía sem typecheck e sem log), então o bypass passava
// em silêncio e `tsc_pr_guard_bypassed` nunca era registrado.
describe("escape hatch inline (#13539)", () => {
  const BYPASS = `${TSC_PR_GUARD_BYPASS_ENV}=1`;

  function captureLog() {
    const calls: Array<{ message: string; details: Record<string, unknown>; repoRoot: unknown }> = [];
    const logFn = (message: string, details: Record<string, unknown>, opts: { repoRoot?: unknown }) => {
      calls.push({ message, details, repoRoot: opts?.repoRoot });
    };
    return { calls, logFn };
  }

  it("(a) prefixo inline passa o guard e registra tsc_pr_guard_bypassed com source=inline", () => {
    const command = `${BYPASS} gh pr create --title "x" --body-file /tmp/pr-body-13539-1.md`;
    assert.equal(isTscGuardedPrCreate(command), true, "o comando prefixado tem que entrar no guard");
    const { calls, logFn } = captureLog();
    const bypassed = applyTscGuardBypass(command, { env: {}, logRoot: "/repo", logFn } as never);
    assert.equal(bypassed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, "tsc_pr_guard_bypassed");
    assert.equal(calls[0].details.source, "inline");
    assert.equal(calls[0].repoRoot, "/repo");
  });

  it("(a) prefixo depois de cd/&&, de ; e de outras atribuições também conta", () => {
    for (const command of [
      `cd /c/repo/wt && ${BYPASS} gh pr create --fill`,
      `true; ${BYPASS} gh pr create --fill`,
      `GH_REPO=vjpixel/diaria-studio ${BYPASS} gh pr create --fill`,
      `${BYPASS} GH_PROMPT_DISABLED=1 gh pr create --fill`,
    ]) {
      assert.equal(commandHasBypassAssignment(command), true, command);
      assert.equal(bypassSource(command, {}), "inline", command);
    }
  });

  it("(b) a string só dentro do --body NÃO faz bypass", () => {
    const command = `gh pr create --title "x" --body "use ${BYPASS} gh pr create em falso positivo"`;
    assert.equal(commandHasBypassAssignment(command), false);
    const { calls, logFn } = captureLog();
    assert.equal(applyTscGuardBypass(command, { env: {}, logRoot: "/repo", logFn } as never), false);
    assert.equal(calls.length, 0);
  });

  it("(b) a string só dentro de corpo de heredoc NÃO faz bypass", () => {
    const command = [
      "gh pr create --title x --body-file - <<'EOF'",
      `${BYPASS} gh pr create --fill`,
      "EOF",
    ].join("\n");
    assert.equal(isTscGuardedPrCreate(command), true);
    assert.equal(commandHasBypassAssignment(command), false);
    assert.equal(bypassSource(command, {}), null);
  });

  it("(b) valor diferente de 1, ou a var citada fora de posição de atribuição, não faz bypass", () => {
    for (const command of [
      `${TSC_PR_GUARD_BYPASS_ENV}=0 gh pr create --fill`,
      `${TSC_PR_GUARD_BYPASS_ENV}=10 gh pr create --fill`,
      `echo ${BYPASS} gh pr create`,
      `${BYPASS} echo ok && gh pr create --fill`,
    ]) {
      assert.equal(commandHasBypassAssignment(command), false, command);
    }
  });

  it("(c) process.env continua funcionando, com source=env", () => {
    const command = "gh pr create --fill";
    const { calls, logFn } = captureLog();
    const bypassed = applyTscGuardBypass(command, {
      env: { [TSC_PR_GUARD_BYPASS_ENV]: "1" },
      logRoot: "/repo",
      logFn,
    } as never);
    assert.equal(bypassed, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, "tsc_pr_guard_bypassed");
    assert.equal(calls[0].details.source, "env");
  });

  it("sem bypass nenhum, nada é logado e o guard segue", () => {
    const { calls, logFn } = captureLog();
    assert.equal(applyTscGuardBypass("gh pr create --fill", { env: {}, logRoot: "/repo", logFn } as never), false);
    assert.equal(calls.length, 0);
  });

  it("outra atribuição na frente do gh pr create agora entra no guard (antes saía sem typecheck)", () => {
    assert.equal(isEnvPrefixedGhPrCreate("GH_TOKEN=abc gh pr create --fill"), true);
    assert.equal(isTscGuardedPrCreate("GH_TOKEN=abc gh pr create --fill"), true);
    assert.equal(isTscGuardedPrCreate('git commit -m "FOO=1 gh pr create"'), false);
    assert.equal(isTscGuardedPrCreate("gh pr view 1"), false);
  });
});

// #13539 (review do PR #13549, F1): o fluxo real do hook, via handlePayload,
// com tudo que toca processo/disco injetado. Reverter o uso de
// isTscGuardedPrCreate ou a leitura inline do bypass faz estes testes falharem.
describe("handlePayload (#13539) — fluxo do hook", () => {
  function makeDeps(overrides: Record<string, unknown> = {}) {
    const logs: Array<{ message: string; details: Record<string, unknown> }> = [];
    let typecheckCalls = 0;
    const deps = {
      env: {},
      hookDir: "/studio/.claude/hooks",
      resolveRepoRoot: () => "/studio",
      isForeignRepo: () => false,
      isStudio: () => true,
      resolveLogRoot: () => "/studio",
      checkTscAvailableFn: () => true,
      hasTsconfigFn: () => true,
      diffTouchesTypecheckFn: () => true,
      warnFn: () => {},
      runTypecheckFn: () => {
        typecheckCalls++;
        return { infra: false, ok: false, output: "scripts/x.ts(1,1): error TS2304: Cannot find name 'y'." };
      },
      logFn: (message: string, details: Record<string, unknown>) => {
        logs.push({ message, details });
      },
      ...overrides,
    };
    return { deps, logs, typecheckCalls: () => typecheckCalls };
  }
  const payload = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

  it("(a) GH_TOKEN=x gh pr create --fill com typecheck falhando → deny", () => {
    const { deps, typecheckCalls } = makeDeps();
    const out = handlePayload(payload("GH_TOKEN=x gh pr create --fill"), deps as never) as {
      hookSpecificOutput?: { permissionDecision?: string };
    } | undefined;
    assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(typecheckCalls(), 1);
  });

  it("(b) prefixo inline com env vazio → sem typecheck e log tsc_pr_guard_bypassed source=inline", () => {
    const { deps, logs, typecheckCalls } = makeDeps();
    const out = handlePayload(payload(`${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create --fill`), deps as never);
    assert.equal(out, undefined);
    assert.equal(typecheckCalls(), 0);
    assert.deepEqual(
      logs.map((l) => [l.message, l.details.source]),
      [["tsc_pr_guard_bypassed", "inline"]],
    );
  });

  it("sem prefixo, typecheck limpo → null (fluxo normal)", () => {
    const { deps } = makeDeps({ runTypecheckFn: () => ({ infra: false, ok: true, output: "" }) });
    assert.equal(handlePayload(payload("gh pr create --fill"), deps as never), undefined);
  });

  it("ferramenta que não é Bash, ou comando que não é gh pr create → null sem typecheck", () => {
    const { deps, typecheckCalls } = makeDeps();
    assert.equal(handlePayload({ tool_name: "Edit", tool_input: { command: "gh pr create" } }, deps as never), undefined);
    assert.equal(handlePayload(payload("gh pr view 1"), deps as never), undefined);
    assert.equal(typecheckCalls(), 0);
  });
});

describe("liveCommandText — comentário e escape (#13539, F3/F4)", () => {
  it("F3: bypass citado só em comentário de shell não conta", () => {
    const command = `gh pr create --fill  # se falhar: ; ${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create`;
    assert.equal(commandHasBypassAssignment(command), false);
  });

  it("F3: comentário em linha própria não conta; # no meio de palavra não é comentário", () => {
    assert.equal(
      commandHasBypassAssignment(`gh pr create --fill\n# ${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create`),
      false,
    );
    assert.equal(commandHasBypassAssignment(`X=a#b ${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create --fill`), true);
  });

  it("F4: \\; escapado não é separador", () => {
    const command = `gh pr create --body x\\;${TSC_PR_GUARD_BYPASS_ENV}=1 gh pr create`;
    assert.equal(commandHasBypassAssignment(command), false);
  });
});

// #14418: o guard recusava PR em repo sem TypeScript (vjpixel/edicao-video,
// PR só de README): mandava rodar `npm ci`, e depois dele seguia recusando,
// porque o repo não declara `typescript`. Os testes abaixo usam git e disco
// REAIS (repo temporário); só a disponibilidade do `tsc` e o log são
// injetados, para o veredito não depender de um `tsc` global na máquina.
describe("repo sem TypeScript e PR sem TS no diff (#14418)", () => {
  function git(args: string[], cwd: string) {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  }

  /** Repo com `main` publicado como `origin/main` e uma branch `feat` com `files`. */
  function makeRepo(opts: { tsconfig: boolean; files: Record<string, string> }) {
    const repo = mkdtempSync(join(tmpdir(), "tsc-guard-14418-"));
    git(["init", "-q", "-b", "main"], repo);
    git(["config", "user.email", "t@exemplo-teste.invalid"], repo);
    git(["config", "user.name", "t"], repo);
    writeFileSync(join(repo, "package.json"), '{"name":"x","private":true}\n');
    if (opts.tsconfig) writeFileSync(join(repo, "tsconfig.json"), "{}\n");
    git(["add", "."], repo);
    git(["commit", "-q", "-m", "base"], repo);
    git(["update-ref", "refs/remotes/origin/main", "HEAD"], repo);
    git(["checkout", "-q", "-b", "feat"], repo);
    for (const [name, content] of Object.entries(opts.files)) writeFileSync(join(repo, name), content);
    git(["add", "."], repo);
    git(["commit", "-q", "-m", "feat"], repo);
    return repo;
  }

  function run(repo: string, command = "gh pr create --title t --body b") {
    const logs: string[] = [];
    const warnings: string[] = [];
    let typecheckCalls = 0;
    const out = handlePayload({ tool_name: "Bash", tool_input: { command }, cwd: repo }, {
      env: {},
      hookDir: "/studio/.claude/hooks",
      resolveRepoRoot: () => repo,
      isForeignRepo: () => false,
      isStudio: () => true,
      resolveLogRoot: () => "/studio",
      checkTscAvailableFn: () => false, // o `tsc` não resolve, como no edicao-video
      runTypecheckFn: () => {
        typecheckCalls++;
        return { infra: false, ok: true, output: "" };
      },
      logFn: (message: string) => {
        logs.push(message);
      },
      warnFn: (m: string) => {
        warnings.push(m);
      },
    } as never) as { hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }; systemMessage?: string } | undefined;
    return { out, logs, warnings, typecheckCalls };
  }

  it("repo sem tsconfig.json e sem typescript, PR só de README → liberada com aviso", () => {
    const repo = makeRepo({ tsconfig: false, files: { "README.md": "# x\n" } });
    try {
      const { out, logs, warnings, typecheckCalls } = run(repo);
      assert.notEqual(out?.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out?.systemMessage ?? "", /tsconfig\.json/);
      assert.equal(warnings.length, 1);
      assert.deepEqual(logs, ["tsc_pr_guard_skipped"]);
      assert.equal(typecheckCalls, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("repo sem tsconfig.json liberado mesmo com .ts no diff (não há projeto para checar)", () => {
    const repo = makeRepo({ tsconfig: false, files: { "x.ts": "export const a = 1;\n" } });
    try {
      assert.notEqual(run(repo).out?.hookSpecificOutput?.permissionDecision, "deny");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("repo com tsconfig.json, sem tsc e com .ts no diff → continua bloqueado (worktree sem npm ci)", () => {
    const repo = makeRepo({ tsconfig: true, files: { "x.ts": "export const a = 1;\n" } });
    try {
      const { out, warnings } = run(repo);
      assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out?.hookSpecificOutput?.permissionDecisionReason ?? "", /npm ci/);
      assert.equal(warnings.length, 0);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("repo com tsconfig.json e PR só de docs → liberada com aviso (diff sem TS)", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n" } });
    try {
      const { out, logs } = run(repo);
      assert.notEqual(out?.hookSpecificOutput?.permissionDecision, "deny");
      assert.match(out?.systemMessage ?? "", /não toca arquivo TypeScript/);
      assert.deepEqual(logs, ["tsc_pr_guard_skipped"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("repo com tsconfig.json e package.json mudado → checa (bloqueia sem tsc)", () => {
    const repo = makeRepo({ tsconfig: true, files: { "package.json": '{"name":"y"}\n' } });
    try {
      assert.equal(run(repo).out?.hookSpecificOutput?.permissionDecision, "deny");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("diff incalculável (sem origin) → não pula, segue checando", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n" } });
    try {
      git(["update-ref", "-d", "refs/remotes/origin/main"], repo);
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), null);
      assert.equal(run(repo).out?.hookSpecificOutput?.permissionDecision, "deny");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  for (const command of [
    "gh pr create --head feat --base main",
    "gh pr create --head=feat",
    'gh pr create --head "feat"',
    "gh pr create -H feat",
    "gh pr create -Hfeat",
    "gh -R vjpixel/diaria-studio pr create --head feat",
    "git switch feat && gh pr create",
    "git checkout feat && gh pr create",
  ]) {
    it(`HEAD local limpo não autoriza pular typecheck: ${command} (#14450)`, () => {
      const repo = makeRepo({ tsconfig: true, files: { "x.ts": "export const a = 1;\n" } });
      try {
        git(["update-ref", "refs/remotes/origin/feat", "HEAD"], repo);
        git(["checkout", "-q", "main"], repo);
        assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), false);
        assert.equal(prDiffTouchesTypecheck(repo, command), null);
        const { out, logs } = run(repo, command);
        assert.equal(out?.hookSpecificOutput?.permissionDecision, "deny");
        // #16798: --head de outro commit que não o checkout ainda ganha a recusa própria.
        const otherHead = /(?:--head|-H)/.test(command);
        assert.deepEqual(logs, ["tsc_pr_guard_diff_indeterminate", ...(otherHead ? ["tsc_pr_guard_head_mismatch"] : [])]);
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    });
  }

  it("--head dentro do body não muda a determinação do diff", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n" } });
    try {
      assert.equal(prDiffTouchesTypecheck(repo, 'gh pr create --body "--head feat; git switch feat"'), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("--base do comando define a base do diff", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n" } });
    try {
      // Base `feat` (o próprio HEAD) → diff vazio → nada de TS.
      git(["update-ref", "refs/remotes/origin/feat", "HEAD"], repo);
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create --base feat"), false);
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("hasTsconfig olha a raiz do checkout", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n" } });
    try {
      assert.equal(hasTsconfig(repo), true);
      assert.equal(hasTsconfig(join(repo, "nao-existe")), false);
      assert.equal(hasTsconfig(""), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("repo com tsconfig.json e PR só de .json de dado → checa (resolveJsonModule, bloqueia sem tsc)", () => {
    const repo = makeRepo({ tsconfig: true, files: { "platform.config.json": '{"a":1}\n' } });
    try {
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), true);
      assert.equal(run(repo).out?.hookSpecificOutput?.permissionDecision, "deny");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  // Review da PR #14423, F1: o hook roda ANTES do comando inteiro, então num
  // `git commit ... && gh pr create` o `.ts` que vai entrar ainda não está no
  // HEAD. O working tree entra no conjunto.
  it("`.ts` rastreado modificado e não commitado (git commit && gh pr create) → checa e bloqueia sem tsc", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n", "a.ts": "export const a = 1;\n" } });
    try {
      git(["reset", "-q", "--soft", "HEAD~1"], repo); // a.ts e README voltam a staged
      git(["commit", "-q", "-m", "so-readme", "--", "README.md"], repo);
      writeFileSync(join(repo, "a.ts"), "export const a = 2;\n"); // staged + unstaged
      const cmd = 'git commit -am "ts" && gh pr create --title t --body b';
      assert.equal(prDiffTouchesTypecheck(repo, cmd), true);
      assert.equal(run(repo, cmd).out?.hookSpecificOutput?.permissionDecision, "deny");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("`.ts` não rastreado (fora do .gitignore) conta; ignorado não conta", () => {
    const repo = makeRepo({ tsconfig: true, files: { "README.md": "# x\n", ".gitignore": "ign/\n" } });
    try {
      mkdirSync(join(repo, "ign"));
      writeFileSync(join(repo, "ign", "x.ts"), "export {};\n");
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), false);
      writeFileSync(join(repo, "novo.ts"), "export {};\n");
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("rename de .ts para .md conta (--no-renames mostra as duas pontas)", () => {
    const repo = makeRepo({ tsconfig: true, files: { "velho.ts": "export {};\n" } });
    try {
      git(["update-ref", "refs/remotes/origin/main", "HEAD"], repo);
      git(["mv", "velho.ts", "velho.md"], repo);
      git(["commit", "-q", "-m", "rename"], repo);
      assert.equal(prDiffTouchesTypecheck(repo, "gh pr create"), true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("isTypecheckRelevantPath: fonte TS e qualquer .json (resolveJsonModule)", () => {
    for (const p of ["a.ts", "src/b.tsx", "c.mts", "d.cts", "types/e.d.ts", "tsconfig.json", "pkg/tsconfig.test.json", "package.json", "package-lock.json", "docs/x.json", "platform.config.json", "seed/X.JSON"]) {
      assert.equal(isTypecheckRelevantPath(p), true, p);
    }
    for (const p of ["README.md", "a.mjs", "x.jsonl", "", "ts", "x.tsv"]) {
      assert.equal(isTypecheckRelevantPath(p), false, p);
    }
  });

  it("prCreateBaseFlag: --base, --base= e -B; ignora texto entre aspas", () => {
    assert.equal(prCreateBaseFlag("gh pr create --base main --fill"), "main");
    assert.equal(prCreateBaseFlag("gh pr create --base=develop"), "develop");
    assert.equal(prCreateBaseFlag("gh pr create -B master"), "master");
    assert.equal(prCreateBaseFlag('gh pr create --body "use --base x"'), null);
    assert.equal(prCreateBaseFlag("gh pr create --fill"), null);
    // Review da PR #14423, F4: só o segmento do `gh pr create` conta.
    assert.equal(prCreateBaseFlag("git checkout -B x && gh pr create --fill"), null);
    assert.equal(prCreateBaseFlag("git checkout -B x && gh pr create -B main"), "main");
    assert.equal(prCreateBaseFlag("gh pr create --fill && git branch -B y"), null);
    assert.equal(prCreateBaseFlag("git log --base z"), null);
  });
});
