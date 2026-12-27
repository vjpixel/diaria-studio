import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  GATES,
  classifyGate,
  gateScriptPath,
  gatesFor,
  main,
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
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const run = (argv: string[], exec: Executor) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = main(argv, exec, (s) => out.push(s), (s) => err.push(s));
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
    const report = runGates(plan, "develop", exec);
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
