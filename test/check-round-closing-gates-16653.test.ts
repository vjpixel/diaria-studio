import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { FAKE_GH_SKIP_WIN32, fakeGhEnv, writeFakeGh } from "./_helpers/fake-gh.ts";
import {
  GATES,
  NOT_CHECKED,
  classifyGate,
  gateScriptPath,
  gatesFor,
  main,
  makeSpawnExecutor,
  runGates,
  type ExecResult,
  type Executor,
  type GateDef,
} from "../scripts/check-round-closing-gates.ts";

const ok: ExecResult = { status: 0, stdout: "ok — tudo certo\n", stderr: "" };

const gate = (id: string): GateDef => GATES.find((g) => g.id === id)!;

/** Executor falso: `ok` para todos, menos os scripts sobrescritos. */
function fakeExec(overrides: Record<string, ExecResult> = {}, calls: string[] = []): Executor {
  return (scriptPath) => {
    calls.push(basename(scriptPath));
    return overrides[basename(scriptPath)] ?? ok;
  };
}

describe("check-round-closing-gates (#16653)", () => {
  let dir: string;
  let plan: string;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "closing-gates-"));
    plan = join(dir, "plan.json");
    writeFileSync(plan, JSON.stringify({ issues: [] }));
    mkdirSync(join(dir, "data", "sessions"), { recursive: true });
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const run = (argv: string[], exec: Executor) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(argv, exec, (s) => out.push(s), (s) => err.push(s), dir);
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  it("todo script da lista existe no disco, com timeout", () => {
    for (const g of GATES) {
      assert.ok(existsSync(gateScriptPath(g)), g.script);
      assert.ok(g.timeoutMs > 0, g.id);
    }
  });

  it("todos ok: exit 0 e resumo completo", () => {
    const r = run(["--plan", plan, "--kind", "develop"], fakeExec());
    assert.equal(r.code, 0);
    assert.match(r.out, /resumo: 11 ok, 0 falta, 0 aviso, 0 não verificado/);
    assert.doesNotMatch(r.out, /ATENÇÃO/);
  });

  it("gate de um kind não roda no outro", () => {
    const overnight: string[] = [];
    const develop: string[] = [];
    runGates(plan, "overnight", fakeExec({}, overnight));
    runGates(plan, "develop", fakeExec({}, develop));
    assert.deepEqual(overnight, gatesFor("overnight").map((g) => g.script));
    assert.ok(overnight.includes("check-overnight-plan-briefing.ts"));
    assert.ok(!overnight.includes("check-surfaced-live.ts"));
    assert.ok(develop.includes("check-surfaced-live.ts"));
    assert.ok(!develop.includes("check-overnight-plan-motivo.ts"));
  });

  it("gate reprovado: exit 1, lista as issues, e os seguintes rodam", () => {
    const calls: string[] = [];
    const exec = fakeExec(
      {
        "check-overnight-comment-coverage.ts": {
          status: 1,
          stdout: "",
          stderr:
            'cobertura de comentário faltando: #12 (pulada), #13 (PR #14 REFS-NÃO-CLOSES) — comente na issue\ncobertura de label faltando (#5844): #15 (motivo "x" → label "y" ausente) — aplique\n',
        },
      },
      calls,
    );
    const report = runGates(plan, "develop", exec, dir);
    assert.equal(report.exitCode, 1);
    const g = report.gates.find((x) => x.id === "cobertura-de-comentário")!;
    assert.equal(g.status, "falta");
    assert.deepEqual(g.items, ["#12", "#13", "PR #14", "#15"]);
    assert.equal(calls.length, gatesFor("develop").length);
  });

  it("PR sem estado terminal: itens só das linhas reprovadas, não das candidatas", () => {
    const r = classifyGate(gate("estado-terminal-de-pr"), {
      status: 1,
      stdout: "",
      stderr: [
        "[check-pr-terminal-state] PR(s) registrado(s) em plan.json ainda aberto(s) sem status terminal:",
        "  PR #20 — issue(s) #21, status atual: (sem status)",
        "  o/r PR #50 — issue(s) o/r#51",
        "  PR #30 — branch develop/fix-31",
      ].join("\n"),
    });
    assert.deepEqual(r.items, ["PR #20", "#21"]);
  });

  it("aviso de PR candidata lista a PR e ignora a alheia confirmada", () => {
    const r = classifyGate(gate("estado-terminal-de-pr"), {
      status: 0,
      stdout: "  PR #40 — branch develop/fix-41 (claim)\nok — nenhuma divergência confirmada\n",
      stderr: "[check-pr-terminal-state] aviso (não reprova, #10430): PR(s)\n  PR #30 — branch develop/fix-31\n",
    });
    assert.equal(r.status, "aviso");
    assert.deepEqual(r.items, ["PR #30"]);
    assert.match(r.message, /nunca mergear nem fechar/);
  });

  it("repo extra fora do ar: a candidata segue nos itens, com a marca e a ressalva de autoria", () => {
    const r = classifyGate(gate("estado-terminal-de-pr"), {
      status: 0,
      stdout: "ok PARCIAL — nenhuma divergência confirmada\n",
      stderr: [
        "[check-pr-terminal-state] aviso (#10618): PRs de o/r NÃO avaliados — gh falhou",
        "[check-pr-terminal-state] aviso (não reprova, #10430): PR(s)",
        "  PR #30 — branch develop/fix-31 (retida para o editor)",
      ].join("\n"),
    });
    assert.equal(r.status, "não verificado");
    assert.deepEqual(r.items, ["PR #30 (retida para o editor)"]);
    assert.match(r.message, /nunca mergear/);
    assert.ok(r.detail.some((l) => l.includes("o/r")));
  });

  it("aviso nunca usa a ação do falta", () => {
    for (const g of GATES.filter((x) => x.warning)) {
      assert.ok(g.warningAction, g.id);
      assert.notEqual(g.warningAction, g.action, g.id);
    }
    const drift = classifyGate(gate("drift-de-label-de-decisão"), {
      status: 0,
      stdout: "ok — nenhum drift\n",
      stderr: "[check-decision-label-drift-gate] 1 achado(s) SUPRIMIDO(S) por route-issue posterior\n",
    });
    assert.equal(drift.status, "aviso");
    assert.match(drift.message, /Não reaplicar/);
  });

  it("detail: problema do briefing no falta, linha do erro no crash, no texto e no --json", () => {
    const exec = fakeExec({
      "check-overnight-plan-briefing.ts": {
        status: 1,
        stdout: "",
        stderr: "[check-overnight-plan-briefing] briefing inválido:\n  reason fora do vocabulário\n",
      },
      "check-overnight-plan-motivo.ts": {
        status: 1,
        stdout: "",
        stderr: "/a.ts:3\n  throw x\n  ^\n\nTypeError: quebrou aqui\n    at main (file:///a.ts:1:2)\nNode.js v24.0.0\n",
      },
    });
    const json = JSON.parse(run(["--plan", plan, "--kind", "overnight", "--json"], exec).out);
    const by = (id: string) => json.gates.find((g: { id: string }) => g.id === id);
    assert.ok(by("formato-do-briefing").detail.includes("  reason fora do vocabulário"));
    assert.deepEqual(by("vocabulário-de-motivo").detail, ["TypeError: quebrou aqui"]);
    assert.match(run(["--plan", plan, "--kind", "overnight"], exec).out, /\| {3}reason fora do vocabulário/);
  });

  it("sem data/sessions no diretório de trabalho: avisa e a cobertura sai incompleta", () => {
    const report = runGates(plan, "develop", fakeExec(), join(dir, "sem-data"));
    assert.equal(report.complete, false);
    assert.equal(report.exitCode, 0);
    assert.match(report.warnings[0]!, /data\/sessions/);
  });

  it("cada frase de degradação é reconhecida (uma amostra por alternativa)", () => {
    const samples = [
      "[g] pulando checagem",
      "ok PARCIAL — x",
      "[g] re-varredura NÃO executada",
      "[g] repos NÃO avaliados",
      "[g] 2 issue(s) NÃO verificáveis",
      "[g] repo NÃO consultado",
      "[g] exceto nos repos NÃO varridos",
      "[g] 1 entrada(s) FORA desta checagem",
      "[g] 1 entrada(s) FORA deste gate",
      "[g] 1 entrada(s) FORA da checagem",
      "[g] o gate não rodou",
      "[g] gh indisponível",
      "[g] session-registry ilegível — sem cruzamento",
      "[g] não foi possível confirmar comentário",
      "[g] falha ao buscar PR #1",
      "[g] nenhuma issue pôde ser consultada",
      "[g] 1 issue(s) não consultada(s)",
      "[g] NÃO é um veredito",
      "[issue-repos] AVISO (#10618): x — usando só o que foi legível (o repo default sempre entra).",
    ];
    for (const s of samples) assert.match(s, NOT_CHECKED, s);
    const r = classifyGate(gate("estado-terminal-de-pr"), {
      status: 0,
      stdout: "ok — nada\n",
      stderr: `${samples.at(-1)}\n`,
    });
    assert.equal(r.status, "não verificado");
  });

  it("cada gate recebe os argumentos certos", () => {
    for (const kind of ["overnight", "develop"] as const) {
      const seen = new Map<string, string[]>();
      runGates(plan, kind, (script, args) => (seen.set(basename(script), args), ok), dir);
      assert.equal(seen.size, gatesFor(kind).length);
      for (const [script, args] of seen) {
        const expected =
          script === "check-dependency-prose-lint.ts"
            ? ["--repos", "all"]
            : script === "check-state-changed-pending.ts"
              ? ["--plan", plan, "--kind", kind]
              : ["--plan", plan];
        assert.deepEqual(args, expected, `${kind} ${script}`);
      }
    }
  });

  /** Citados na Fase 2 que ficam fora do agregador de propósito. */
  const COMMON_EXCEPTIONS: Record<string, string> = {
    "check-overnight-token-instrumentation.ts": "roda depois do emissor, na montagem do relatório",
    "check-pre-dispatch-claim.ts": "libera claim no encerramento",
    "cleanup-merged-worktrees.ts": "limpeza, não é gate",
    "lib/alarm-issues.ts": "citado como mecanismo do alarme de diff",
    "lib/session-registry.ts": "encerramento da sessão",
    "measure-round-diff-stats.ts": "medição do relatório",
    "register-report.ts": "registra o relatório pronto",
    "render-overnight-timeline.ts": "gera trecho do relatório",
    "round-diff-stats-report.ts": "medição do relatório",
    "subagent-usage-metrics.ts": "emissor de métricas",
  };
  const EXCEPTIONS: Record<"overnight" | "develop", Record<string, string>> = {
    develop: {
      ...COMMON_EXCEPTIONS,
      "lib/gh-pr-safe-edit.ts": "ação corretiva do estado terminal",
      "route-issue.ts": "ação corretiva da saída do track",
    },
    overnight: {
      ...COMMON_EXCEPTIONS,
      "backfill-overnight-timeline.ts": "preenche a timeline do relatório",
      "check-session-background-processes.ts": "encerramento, depois do relatório",
      "cleanup-round-tmp.ts": "limpeza, não é gate",
      "lib/block-staleness.ts": "citado como racional",
      "lib/claim-staleness.ts": "citado como racional",
      "lib/overnight-plan-briefing.ts": "citado como vocabulário",
      "lib/overnight-plan-motivo.ts": "citado como vocabulário",
      "overnight-session-marker.ts": "encerramento da sessão",
      "reconcile-overnight-report.ts": "precisa do relatório escrito",
      "report-overnight-waves.ts": "trecho do relatório",
    },
  };

  for (const kind of ["overnight", "develop"] as const) {
    it(`lista do ${kind} bate com a Fase 2 do SKILL.md`, () => {
      const path = join(import.meta.dirname, "..", ".claude", "skills", `diaria-${kind}`, "SKILL.md");
      const phase = readFileSync(path, "utf8").split(/^## Fase 2/m)[1]!.split(/^## /m)[0]!;
      const cited = new Set([...phase.matchAll(/scripts\/([\w./-]+?\.ts)\b/g)].map((m) => m[1]!));
      cited.delete("check-round-closing-gates.ts");
      const covered = [...gatesFor(kind).map((g) => g.script), ...Object.keys(EXCEPTIONS[kind])];
      assert.deepEqual([...cited].sort(), covered.sort());
    });
  }

  it("com os gates reais e um gh que falha, nenhum gate que depende do gh sai ok", { skip: FAKE_GH_SKIP_WIN32 }, () => {
    const work = mkdtempSync(join(dir, "gh-"));
    const log = join(work, "gh-calls.log");
    writeFakeGh(work, `#!/bin/sh\necho "$@" >> "${log}"\necho "HTTP 401: Bad credentials" >&2\nexit 1\n`);
    const synthetic = join(work, "plan.json");
    writeFileSync(
      synthetic,
      JSON.stringify({
        issues: [
          { number: 101, status: "pulada", motivo: "pr-em-voo", pr: 201 },
          { number: 102, status: "mergeada", pr: 202, exec_track_painel: "develop" },
        ],
      }),
    );
    const exec = makeSpawnExecutor({ cwd: work, env: fakeGhEnv(work) });
    const needGh = [
      "re-triagem",
      "cobertura-de-comentário",
      "estado-terminal-de-pr",
      "drift-de-label-de-decisão",
      "prosa-de-dependência",
      "saída-do-track-develop",
      "bloqueio-caducado",
    ];
    for (const kind of ["overnight", "develop"] as const) {
      const report = runGates(synthetic, kind, exec, work);
      for (const g of report.gates.filter((x) => needGh.includes(x.id))) {
        assert.equal(g.status, "não verificado", `${kind} ${g.id}: ${g.status} ${g.detail.join(" / ")}`);
      }
    }
    assert.ok(existsSync(log), "o gh falso não foi chamado");
  });

  it("gate que só audita não reprova, com achado ou com exit inesperado", () => {
    const found = classifyGate(gate("prosa-de-dependência"), {
      status: 0,
      stdout:
        "check-dependency-prose-lint: 1 issue(s) citam prosa de dependência sem marcador depends-on: (auditoria, não bloqueia).\n\nissue\tpadrão\tdescrição\ttrecho\n#7\tp\td\tdepende da #8\n",
      stderr: "",
    });
    assert.equal(found.status, "aviso");
    assert.deepEqual(found.items, ["#7"]);
    const odd = classifyGate(gate("prosa-de-dependência"), { status: 1, stdout: "x", stderr: "" });
    assert.equal(odd.status, "não verificado");
  });

  it("aviso que não reprova: briefing suspeito", () => {
    const r = classifyGate(gate("formato-do-briefing"), {
      status: 0,
      stdout: "ok (com aviso) — briefing.asked=false\n",
      stderr: "",
    });
    assert.equal(r.status, "aviso");
  });

  it("timeout, exit inesperado, crash e exceção viram não verificado", () => {
    const cases: ExecResult[] = [
      { status: null, stdout: "", stderr: "", error: "timeout de 60 s" },
      { status: 2, stdout: "", stderr: "uso: --plan" },
      { status: 1, stdout: "", stderr: "TypeError: x\n    at main (file:///a.ts:1:2)\nNode.js v24.0.0\n" },
      { status: 1, stdout: "", stderr: "" },
      { status: null, stdout: "", stderr: "" },
    ];
    for (const c of cases) assert.equal(classifyGate(gate("re-triagem"), c).status, "não verificado", JSON.stringify(c));
    const report = runGates(plan, "overnight", () => {
      throw new Error("boom");
    });
    assert.equal(report.counts["não verificado"], report.gates.length);
  });

  it("exit 0 do fail-soft não é ok, e não muda o exit do agregador", () => {
    const exec = fakeExec({
      "check-pr-terminal-state.ts": {
        status: 0,
        stdout: "",
        stderr: "[check-pr-terminal-state] gh indisponível — pulando checagem (fail-soft, #738): x\n",
      },
      "check-block-staleness.ts": {
        status: 0,
        stdout: "ok PARCIAL — nenhum bloqueio (exceto 2 não verificáveis, listadas acima)\n",
        stderr: "",
      },
    });
    const r = run(["--plan", plan, "--kind", "overnight"], exec);
    assert.equal(r.code, 0);
    assert.match(r.out, /2 não verificado/);
    assert.match(r.out, /ATENÇÃO: cobertura incompleta/);
  });

  it("falta com cobertura parcial continua falta e marca a ressalva", () => {
    const r = classifyGate(gate("re-triagem"), {
      status: 1,
      stdout: "",
      stderr:
        "[check-state-changed-pending] gh indisponível — pulando re-varredura de convergência\npendências de re-triagem: #5, vjpixel/diaria-design#6 — reavalie\n",
    });
    assert.equal(r.status, "falta");
    assert.equal(r.partial, true);
    assert.deepEqual(r.items, ["#5", "vjpixel/diaria-design#6"]);
  });

  it("--json imprime o relatório em objeto", () => {
    const r = run(["--plan", plan, "--kind", "overnight", "--json"], fakeExec());
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.gates.length, gatesFor("overnight").length);
    assert.equal(parsed.complete, true);
    assert.equal(parsed.exitCode, 0);
  });

  it("plano ausente, ilegível ou uso errado: exit 2 sem rodar gate", () => {
    const calls: string[] = [];
    const exec = fakeExec({}, calls);
    const broken = join(dir, "broken.json");
    writeFileSync(broken, "{");
    assert.equal(run(["--plan", join(dir, "nao-existe.json"), "--kind", "develop"], exec).code, 2);
    assert.equal(run(["--plan", broken, "--kind", "develop"], exec).code, 2);
    assert.equal(run(["--plan", plan, "--kind", "continuo"], exec).code, 2);
    assert.equal(run(["--kind", "develop"], exec).code, 2);
    assert.deepEqual(calls, []);
  });
});
