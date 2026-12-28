/**
 * test/run-agent-eval-for-pr.test.ts (#8144)
 *
 * Cobre a parte pura + as chamadas `gh` (mockadas via CommandRunner
 * injetável, nunca rede real) de scripts/run-agent-eval-for-pr.ts:
 * descoberta de agents tocados por uma PR, derivação de edições de
 * referência default, detecção de tools MCP, cálculo de delta de custo, e
 * as funções de fetch/gh (fetchPrMeta, fetchFileContentAtRef, addLabel,
 * postComment) com um runner falso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  findTriggeringAgents,
  pickDefaultReferenceEditions,
  agentDeclaresMcpTools,
  computeCostDelta,
  renderAgentEvalPrReport,
  fetchPrMeta,
  fetchPrBaseSha,
  fetchFileContentAtRef,
  addLabel,
  checkHeadMatchesPr,
  postComment,
  runEvalsForTriggering,
  resolveReportsRoot,
  deriveReferenceEditions,
  deriveReferenceEditionsDetailed,
  findUnreadableReferenceEditions,
  formatUnreadableEditionsMessage,
  probeEditionReadable,
  resolveEditionsRootDir,
  type CommandRunner,
  type CommandRunnerResult,
} from "../scripts/run-agent-eval-for-pr.ts";
import { PROMPT_EVAL_AGENTS } from "../scripts/lib/agent-eval-trigger-allowlist.ts";
import type { PromptRegressionEvalReport } from "../scripts/eval-prompt-regression.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const SAMPLE_MD = (model: string, body: string) => ["---", "name: fake", `model: ${model}`, "---", "", body].join("\n");

describe("findTriggeringAgents (#8144)", () => {
  it("só entram agents MAPEADOS cujo corpo/model mudou", () => {
    const agent = PROMPT_EVAL_AGENTS[0];
    const path = `.claude/agents/${agent}.md`;
    const out = findTriggeringAgents(
      [path, ".claude/agents/scorer.md", "README.md"],
      (p) => (p === path ? SAMPLE_MD("claude-sonnet-5", "antigo") : SAMPLE_MD("claude-sonnet-5", "antigo")),
      (p) => (p === path ? SAMPLE_MD("claude-sonnet-5", "NOVO") : SAMPLE_MD("claude-sonnet-5", "antigo")),
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].agent, agent);
    assert.equal(out[0].verdict.bodyChanged, true);
  });

  it("nenhum arquivo de agent no diff: array vazio", () => {
    const out = findTriggeringAgents(["scripts/x.ts"], () => null, () => null);
    assert.deepEqual(out, []);
  });
});

describe("pickDefaultReferenceEditions (#8144)", () => {
  it("filtra por padrão AAMMDD, filtra por hasApprovedJson, ordena ASCENDENTE, corta pro limite", () => {
    const dirNames = ["260101", "260103", "260102", "not-a-date", "260099"];
    const withFixture = new Set(["260101", "260102", "260103"]);
    const out = pickDefaultReferenceEditions(dirNames, (d) => withFixture.has(d), 2);
    assert.deepEqual(out, ["260102", "260103"]);
  });

  it("menos candidatos que o limite: devolve todos os disponíveis", () => {
    const out = pickDefaultReferenceEditions(["260101"], () => true, 3);
    assert.deepEqual(out, ["260101"]);
  });

  it("nenhum candidato: array vazio", () => {
    const out = pickDefaultReferenceEditions(["260101"], () => false, 3);
    assert.deepEqual(out, []);
  });
});

describe("agentDeclaresMcpTools (#8144)", () => {
  it("tools: sem mcp__: false", () => {
    const md = ["---", "tools: Read, Write", "---", "corpo"].join("\n");
    assert.equal(agentDeclaresMcpTools(md), false);
  });

  it("tools: com mcp__: true", () => {
    const md = ["---", "tools: Read, mcp__clarice__correct_text", "---", "corpo"].join("\n");
    assert.equal(agentDeclaresMcpTools(md), true);
  });

  it("content null: false", () => {
    assert.equal(agentDeclaresMcpTools(null), false);
  });

  it("sem frontmatter: false", () => {
    assert.equal(agentDeclaresMcpTools("corpo qualquer"), false);
  });

  it("canário (#8144 self-review, item P3) — writer-destaque e social-writer HOJE não declaram ferramenta MCP, protegendo a afirmação em prosa do módulo ('não aplicável hoje') contra apodrecimento silencioso caso um dos 2 ganhe uma tool mcp__* no futuro sem ninguém revisitar o grader anti-fabricação", () => {
    for (const agentName of ["writer-destaque", "social-writer"]) {
      const content = readFileSync(join(ROOT, ".claude", "agents", `${agentName}.md`), "utf8");
      assert.equal(agentDeclaresMcpTools(content), false, `${agentName}.md passou a declarar mcp__* — revisitar o TODO do grader anti-fabricação de MCP na docstring de run-agent-eval-for-pr.ts`);
    }
  });
});

describe("computeCostDelta (#8144)", () => {
  const agent = PROMPT_EVAL_AGENTS[0];

  it("ambos os lados presentes: delta é candidato - baseline", () => {
    const d = computeCostDelta(agent, "260101", 1000, 1500);
    assert.equal(d.deltaTokens, 500);
  });

  it("baseline ausente: delta null, nunca fabricado", () => {
    const d = computeCostDelta(agent, "260101", null, 1500);
    assert.equal(d.deltaTokens, null);
  });

  it("candidato ausente: delta null", () => {
    const d = computeCostDelta(agent, "260101", 1000, null);
    assert.equal(d.deltaTokens, null);
  });

  it("delta negativo (custo caiu): representado como número negativo, não string mascarada", () => {
    const d = computeCostDelta(agent, "260101", 2000, 1200);
    assert.equal(d.deltaTokens, -800);
  });
});

describe("renderAgentEvalPrReport (#8144)", () => {
  const agent = PROMPT_EVAL_AGENTS[0];
  const baseReport: PromptRegressionEvalReport = {
    agent,
    baseline_ref: "origin/master",
    repetitions: 3,
    dry_run: false,
    editions: [
      {
        edition: "260101",
        baseline: { side: "baseline", edition: "260101", testDirName: "test-baseline", outcomes: [] },
        candidate: { side: "candidate", edition: "260101", testDirName: "test-candidate", outcomes: [] },
        deltas: [{ name: "banned-lexicon", baseline: null, candidate: null, verdict: "unchanged" }],
        arms: [],
        comparable: true,
        missing: [],
        context_notes: [],
      },
    ],
  };

  it("modo dry-run aparece no cabeçalho", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 8200,
      prUrl: "https://github.com/vjpixel/diaria-studio/pull/8200",
      prTitle: "fix: algo",
      triggering: [{ agent, verdict: { agent, bodyChanged: true, modelChanged: false, triggers: true, reason: "corpo mudou" } }],
      reports: {},
      costDeltas: [],
      mcpApplicable: false,
      live: false,
    });
    assert.match(md, /DRY-RUN/);
    assert.match(md, /PR #8200/);
  });

  it("agent sem report registrado (ex: erro de execução) aparece com aviso explícito, não silêncio", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: true, modelChanged: false, triggers: true, reason: "corpo mudou" } }],
      reports: {},
      costDeltas: [],
      mcpApplicable: false,
      live: true,
    });
    assert.match(md, /eval não rodou/);
  });

  it("com report: lista o veredito por grader/edição", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: true, modelChanged: false, triggers: true, reason: "corpo mudou" } }],
      reports: { [agent]: baseReport },
      costDeltas: [],
      mcpApplicable: false,
      live: true,
    });
    assert.match(md, /banned-lexicon: \*\*unchanged\*\*/);
    assert.match(md, /edição 260101/);
  });

  it("MCP não aplicável: nota explícita de 'não aplicável', nunca omitida", () => {
    const md = renderAgentEvalPrReport({ prNumber: 1, prUrl: "u", prTitle: "t", triggering: [], reports: {}, costDeltas: [], mcpApplicable: false, live: true });
    assert.match(md, /não aplicável hoje/);
  });

  it("MCP aplicável: nota de TODO/follow-up, nunca um grader inventado", () => {
    const md = renderAgentEvalPrReport({ prNumber: 1, prUrl: "u", prTitle: "t", triggering: [], reports: {}, costDeltas: [], mcpApplicable: true, live: true });
    assert.match(md, /TODO de follow-up/);
  });

  it("aviso agregado 'NÃO significa sem regressão' aparece no TOPO do comentário, antes da lista detalhada por agent, com a contagem de vereditos (#8144 fix, achado silent-failure-hunter na PR #8173)", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: true, modelChanged: false, triggers: true, reason: "corpo mudou" } }],
      reports: { [agent]: baseReport },
      costDeltas: [],
      mcpApplicable: false,
      live: true,
    });
    assert.match(md, /NÃO significa "sem regressão"/);
    assert.match(md, /0 regressão\(ões\) \/ 0 melhoria\(s\) \/ 1 inconclusive\/unchanged encontrada\(s\)/);
    const warningIdx = md.indexOf('NÃO significa "sem regressão"');
    const agentSectionIdx = md.indexOf(`## ${agent}`);
    assert.ok(warningIdx >= 0 && agentSectionIdx >= 0 && warningIdx < agentSectionIdx, "o aviso agregado precisa vir ANTES da seção detalhada por agent");
  });

  it("aviso agregado aparece mesmo sem report registrado (dry-run/sem dados) — mas sem contagem fabricada", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: true, modelChanged: false, triggers: true, reason: "corpo mudou" } }],
      reports: {},
      costDeltas: [],
      mcpApplicable: false,
      live: false,
    });
    assert.match(md, /NÃO significa "sem regressão"/);
    assert.doesNotMatch(md, /regressão\(ões\)/);
  });

  it("delta de custo com model: mudado é destacado explicitamente", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: false, modelChanged: true, triggers: true, reason: "model: mudou" } }],
      reports: { [agent]: baseReport },
      costDeltas: [{ agent, edition: "260101", baselineTokens: 1000, candidateTokens: 1500, deltaTokens: 500 }],
      mcpApplicable: false,
      live: true,
    });
    assert.match(md, /delta=\+500 tokens \(model: mudou/);
  });
});

// ---------------------------------------------------------------------------
// Funções que chamam `gh` — CommandRunner falso, nunca rede real.
// ---------------------------------------------------------------------------

function mockRunner(handlers: Record<string, CommandRunnerResult>): CommandRunner {
  return (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`;
    for (const [pattern, result] of Object.entries(handlers)) {
      if (key.includes(pattern)) return result;
    }
    throw new Error(`mockRunner: comando não mockado: ${key}`);
  };
}

describe("fetchPrMeta (#8144)", () => {
  it("parseia o JSON de gh pr view", () => {
    const runner = mockRunner({
      "pr view 8200": {
        status: 0,
        stdout: JSON.stringify({
          number: 8200,
          url: "https://github.com/vjpixel/diaria-studio/pull/8200",
          title: "fix: X",
          headRefOid: "bbb",
          files: [{ path: ".claude/agents/social-writer.md" }, { path: "README.md" }],
        }),
        stderr: "",
      },
      // #8403: o SHA base não vem mais do `pr view` (campo inexistente no gh
      // 2.46.0) e sim do REST — o mock precisa cobrir as duas chamadas.
      "api repos/{owner}/{repo}/pulls/8200": {
        status: 0,
        stdout: "0e75860935c1a56ca712f733ab25cd65e9c11de7\n",
        stderr: "",
      },
    });
    const meta = fetchPrMeta("8200", runner);
    assert.equal(meta.number, 8200);
    assert.deepEqual(meta.files, [".claude/agents/social-writer.md", "README.md"]);
    assert.equal(meta.baseRefOid, "0e75860935c1a56ca712f733ab25cd65e9c11de7");
  });

  it("gh falha: lança erro claro em vez de devolver meta parcial", () => {
    const runner = mockRunner({ "pr view 8200": { status: 1, stdout: "", stderr: "not found" } });
    assert.throws(() => fetchPrMeta("8200", runner), /gh pr view 8200 falhou/);
  });
});

describe("fetchFileContentAtRef (#8144)", () => {
  it("decodifica base64 de .content", () => {
    const b64 = Buffer.from("conteúdo do agent", "utf8").toString("base64");
    const runner = mockRunner({ "contents/.claude/agents/x.md": { status: 0, stdout: `${b64}\n`, stderr: "" } });
    const content = fetchFileContentAtRef(".claude/agents/x.md", "sha1", runner);
    assert.equal(content, "conteúdo do agent");
  });

  it("gh api falha (404 confirmado no stderr, arquivo ausente naquele ref): null", () => {
    const runner = mockRunner({ "contents/.claude/agents/x.md": { status: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" } });
    assert.equal(fetchFileContentAtRef(".claude/agents/x.md", "sha1", runner), null);
  });

  it("jq devolve 'null' textual (campo ausente): tratado como null, não a string 'null'", () => {
    const runner = mockRunner({ "contents/.claude/agents/x.md": { status: 0, stdout: "null\n", stderr: "" } });
    assert.equal(fetchFileContentAtRef(".claude/agents/x.md", "sha1", runner), null);
  });

  it("gh api falha por motivo que NÃO é 404 (ex: rate limit 403): LANÇA, nunca devolve null (#8144 fix — CRÍTICO, confirmado independentemente por pr-test-analyzer e silent-failure-hunter no fleet review da PR #8173). Antes desta correção, falha de infra virava o MESMO null que 'arquivo ausente', fazendo evaluateAgentEvalTrigger(agent, null, null) concluir triggers=false quando na verdade era uma falha de rede/auth escondendo uma mudança real de prompt.", () => {
    const runner = mockRunner({ "contents/.claude/agents/x.md": { status: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded" } });
    assert.throws(() => fetchFileContentAtRef(".claude/agents/x.md", "sha1", runner), /não é 404/);
  });

  it("gh api falha sem stderr nenhum (timeout/sinal): também LANÇA — ausência de stderr não é evidência de 404", () => {
    const runner = mockRunner({ "contents/.claude/agents/x.md": { status: null, stdout: "", stderr: "" } });
    assert.throws(() => fetchFileContentAtRef(".claude/agents/x.md", "sha1", runner), /não é 404/);
  });
});

describe("addLabel / postComment (#8144)", () => {
  it("addLabel: POST REST + releitura com a label → não lança, nunca usa gh pr edit (#9339)", () => {
    const calls: string[] = [];
    const runner: CommandRunner = (cmd, args) => {
      const key = `${cmd} ${args.join(" ")}`;
      calls.push(key);
      if (key.includes("pr edit")) throw new Error("não deveria usar gh pr edit");
      if (key.includes("-X POST")) return { status: 0, stdout: "", stderr: "" };
      return { status: 0, stdout: "outra\nagent-eval:passed\n", stderr: "" };
    };
    assert.doesNotThrow(() => addLabel("42", "agent-eval:passed", runner));
    assert.ok(calls.some((c) => c.includes("issues/42/labels") && c.includes("labels[]=agent-eval:passed")));
    assert.ok(calls.some((c) => !c.includes("-X POST") && c.includes("--jq")), "releitura deve ser chamada");
  });

  it("addLabel: regressão #9339 — falha do POST lança com a label no erro", () => {
    const runner = mockRunner({ "-X POST": { status: 1, stdout: "", stderr: "GraphQL: Projects (classic) is being deprecated" } });
    assert.throws(() => addLabel("42", "agent-eval:passed", runner), /agent-eval:passed/);
  });

  it("addLabel: POST ok mas label ausente na releitura lança (#9339)", () => {
    const runner = mockRunner({
      "-X POST": { status: 0, stdout: "", stderr: "" },
      "labels?per_page=100 --jq": { status: 0, stdout: "bug\n", stderr: "" },
    });
    assert.throws(() => addLabel("42", "agent-eval:passed", runner), /releitura/);
  });

  it("addLabel: releitura falhando lança (#9339)", () => {
    const runner = mockRunner({
      "-X POST": { status: 0, stdout: "", stderr: "" },
      "labels?per_page=100 --jq": { status: 1, stdout: "", stderr: "5xx" },
    });
    assert.throws(() => addLabel("42", "agent-eval:passed", runner), /5xx/);
  });

  it("postComment: status 0 não lança", () => {
    const runner = mockRunner({ "pr comment 42": { status: 0, stdout: "", stderr: "" } });
    assert.doesNotThrow(() => postComment("42", "/tmp/x.md", runner));
  });

  it("postComment: status != 0 lança", () => {
    const runner = mockRunner({ "pr comment 42": { status: 1, stdout: "", stderr: "rate limited" } });
    assert.throws(() => postComment("42", "/tmp/x.md", runner), /rate limited/);
  });
});

// ---------------------------------------------------------------------------
// #8403 — regressão: gh 2.46.0 (o do servidor `300`) não conhece o campo
// `baseRefOid` em `gh pr view --json`. O runner abaixo emula a versão REAL:
// qualquer `pr view --json` que peça `baseRefOid` sai com o mesmo
// `Unknown JSON field` que o gh 2.46.0 imprime. Antes do fix, fetchPrMeta
// batia exatamente nisso e o script inteiro abortava antes de qualquer eval.
// ---------------------------------------------------------------------------

/** Saída literal do gh 2.46.0 ao receber um campo --json que ele não conhece. */
const GH_246_UNKNOWN_FIELD_STDERR =
  'Unknown JSON field: "baseRefOid"\nAvailable fields:\n  additions\n  assignees\n  author\n  baseRefName\n  body\n';

function gh246Runner(opts: { baseSha?: string; baseShaStatus?: number; baseShaStderr?: string } = {}): {
  runner: CommandRunner;
  calls: string[];
} {
  const calls: string[] = [];
  const runner: CommandRunner = (cmd, args) => {
    const key = `${cmd} ${args.join(" ")}`;
    calls.push(key);
    if (args[0] === "pr" && args[1] === "view") {
      const fields = args[args.indexOf("--json") + 1] ?? "";
      if (fields.split(",").includes("baseRefOid")) {
        return { status: 1, stdout: "", stderr: GH_246_UNKNOWN_FIELD_STDERR };
      }
      return {
        status: 0,
        stdout: JSON.stringify({
          number: 8401,
          url: "https://github.com/vjpixel/diaria-studio/pull/8401",
          title: "feat: X",
          headRefOid: "2c8a32bb830adee1c310d14aee8824820643b015",
          files: [{ path: ".claude/agents/writer-destaque.md" }],
        }),
        stderr: "",
      };
    }
    if (args[0] === "api" && /\/pulls\/\d+$/.test(args[1] ?? "")) {
      return {
        status: opts.baseShaStatus ?? 0,
        stdout: opts.baseSha ?? "0e75860935c1a56ca712f733ab25cd65e9c11de7\n",
        stderr: opts.baseShaStderr ?? "",
      };
    }
    throw new Error(`gh246Runner: comando não mockado: ${key}`);
  };
  return { runner, calls };
}

describe("fetchPrBaseSha / gh 2.46.0 (#8403)", () => {
  it("fetchPrMeta resolve o SHA base sem pedir baseRefOid ao gh pr view", () => {
    const { runner, calls } = gh246Runner();
    const meta = fetchPrMeta("8401", runner);
    assert.equal(meta.baseRefOid, "0e75860935c1a56ca712f733ab25cd65e9c11de7");
    assert.equal(meta.headRefOid, "2c8a32bb830adee1c310d14aee8824820643b015");
    assert.deepEqual(meta.files, [".claude/agents/writer-destaque.md"]);
    // O cenário que falhava: nenhuma chamada pode pedir baseRefOid ao pr view.
    assert.ok(!calls.some((c) => c.includes("pr view") && c.includes("baseRefOid")), calls.join(" | "));
    assert.ok(calls.some((c) => c.includes("api repos/{owner}/{repo}/pulls/8401")), calls.join(" | "));
  });

  it("gh api falhando: lança alto, nunca devolve SHA vazio", () => {
    const { runner } = gh246Runner({ baseShaStatus: 1, baseShaStderr: "gh: rate limit (HTTP 403)" });
    assert.throws(() => fetchPrBaseSha("8401", runner), /\.base\.sha\) falhou.*rate limit/s);
    assert.throws(() => fetchPrMeta("8401", runner), /\.base\.sha\) falhou/);
  });

  it("saída que não é SHA de 40 hex (vazio, 'null', ref simbólico): lança em vez de degradar", () => {
    for (const bad of ["", "\n", "null\n", "master\n", "0e75860\n"]) {
      const { runner } = gh246Runner({ baseSha: bad });
      assert.throws(() => fetchPrBaseSha("8401", runner), /não é um SHA de 40 hex/, `deveria rejeitar ${JSON.stringify(bad)}`);
    }
  });
});

describe("--arms no run-agent-eval-for-pr (#9043 item 3)", () => {
  const agent = PROMPT_EVAL_AGENTS[0];
  const fakeReport = (arms: PromptRegressionEvalReport["editions"][number]["arms"]): PromptRegressionEvalReport => ({
    agent,
    baseline_ref: "origin/master",
    repetitions: 1,
    dry_run: false,
    editions: [
      {
        edition: "260101",
        baseline: { side: "baseline", edition: "260101", testDirName: "b", outcomes: [] },
        candidate: { side: "candidate", edition: "260101", testDirName: "c", outcomes: [] },
        deltas: [],
        arms,
        comparable: true,
        missing: [],
        context_notes: [],
      },
    ],
  });

  it("runEvalsForTriggering repassa `arms` a cada runPromptRegressionEval (antes descartava a flag)", () => {
    const seen: Array<unknown> = [];
    const arms = [{ model: "claude-sonnet-5-5", effort: "low" }, { model: "claude-opus-5-5" }];
    const reports = runEvalsForTriggering({
      triggering: PROMPT_EVAL_AGENTS.map((a) => ({ agent: a })),
      referenceEditions: ["260101"],
      editionsRootDir: "/nao/usado",
      baselineRef: "origin/master",
      repetitions: 2,
      live: true,
      rootDir: "/nao/usado",
      arms,
      runEvalFn: (params) => {
        seen.push(params);
        return fakeReport([]);
      },
    });
    assert.equal(seen.length, PROMPT_EVAL_AGENTS.length);
    for (const p of seen as Array<{ arms?: unknown; dryRun: boolean; repetitions: number }>) {
      assert.deepEqual(p.arms, arms);
      assert.equal(p.dryRun, false);
      assert.equal(p.repetitions, 2);
    }
    assert.equal(Object.keys(reports).length, PROMPT_EVAL_AGENTS.length);
  });

  it("sem --arms, nenhum braço é passado (comportamento anterior preservado)", () => {
    const seen: Array<{ arms?: unknown; dryRun: boolean }> = [];
    runEvalsForTriggering({
      triggering: [{ agent }],
      referenceEditions: ["260101"],
      editionsRootDir: "/x",
      baselineRef: "origin/master",
      repetitions: 1,
      live: false,
      rootDir: "/x",
      runEvalFn: (params) => {
        seen.push(params);
        return fakeReport([]);
      },
    });
    assert.equal(seen[0].arms, undefined);
    assert.equal(seen[0].dryRun, true);
  });

  it("o relatório lista o veredito de cada braço (vs baseline)", () => {
    const md = renderAgentEvalPrReport({
      prNumber: 1,
      prUrl: "u",
      prTitle: "t",
      triggering: [{ agent, verdict: { agent, bodyChanged: false, modelChanged: true, triggers: true, reason: "model mudou" } }],
      reports: {
        [agent]: fakeReport([
          {
            arm: { model: "claude-opus-5-5", effort: "low" },
            outcome: { side: "arm:claude-opus-5-5:low", edition: "260101", testDirName: "a", outcomes: [] },
            deltas: [{ name: "banned-lexicon", baseline: null, candidate: null, verdict: "improved" }],
          },
        ]),
      },
      costDeltas: [],
      mcpApplicable: false,
      live: true,
    });
    assert.match(md, /braço claude-opus-5-5:low \(vs baseline\)/);
    assert.match(md, /  - banned-lexicon: \*\*improved\*\*/);
  });

  it("main() lê --arms via parseArms e rejeita --arms sem valor (guard de fonte)", () => {
    const src = readFileSync(join(ROOT, "scripts", "run-agent-eval-for-pr.ts"), "utf8");
    assert.match(src, /parseArms\(values\["arms"\]\)/);
    assert.match(src, /flags\.has\("arms"\)/);
    assert.match(src, /runEvalsForTriggering\(\{[\s\S]*?\barms,[\s\S]*?\}\)/);
  });
});

describe("checkHeadMatchesPr (#9338)", () => {
  it("regressão: --live com HEAD ≠ headRefOid aborta", () => {
    const r = checkHeadMatchesPr("92670d06aaaa", "cb1f11a3bbbb", true);
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /ABORTANDO/);
  });
  it("--live com HEAD ilegível aborta", () => {
    assert.equal(checkHeadMatchesPr("", "cb1f11a3bbbb", true).ok, false);
  });
  it("dry-run com HEAD ≠ headRefOid só avisa", () => {
    const r = checkHeadMatchesPr("92670d06aaaa", "cb1f11a3bbbb", false);
    assert.equal(r.ok, true);
    if (r.ok) assert.match(r.warning ?? "", /AVISO/);
  });
  it("HEAD igual passa sem aviso, em live e dry-run", () => {
    for (const live of [true, false]) assert.deepEqual(checkHeadMatchesPr("abc123", "abc123", live), { ok: true });
  });
});

// ── #11462: relatório vai pro checkout principal, não pro worktree ──
describe("resolveReportsRoot (#11462)", () => {
  it("--reports-root explícito vence", () => {
    const r = resolveReportsRoot({ override: "/tmp/x", worktreeRoot: "/wt", resolveMainRoot: () => "/main" });
    assert.equal(r.root, resolve("/tmp/x"));
    assert.equal(r.warning, undefined);
  });
  it("sem override, usa o checkout principal resolvido a partir do worktree", () => {
    const seen: string[] = [];
    const r = resolveReportsRoot({ worktreeRoot: "/wt", resolveMainRoot: (cwd) => { seen.push(cwd); return "/main"; } });
    assert.equal(r.root, "/main");
    assert.deepEqual(seen, ["/wt"]);
  });
  it("override vazio não conta como override", () => {
    assert.equal(resolveReportsRoot({ override: "  ", worktreeRoot: "/wt", resolveMainRoot: () => "/main" }).root, "/main");
  });
  it("falha ao resolver cai no worktree com warning, nunca lança", () => {
    const r = resolveReportsRoot({ worktreeRoot: "/wt", resolveMainRoot: () => { throw new Error("sem git"); } });
    assert.equal(r.root, "/wt");
    assert.match(r.warning ?? "", /#11462.*sem git.*--reports-root/);
  });
  it("cenário real: num worktree git vinculado, resolve pro checkout principal", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "eval-reports-root-")));
    try {
      const main = join(base, "main");
      const git = (cwd: string, ...args: string[]) => {
        const res = spawnSync("git", args, { cwd, encoding: "utf8" });
        assert.equal(res.status, 0, res.stderr);
      };
      git(base, "init", "-q", "main");
      git(main, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
      const wt = join(main, ".claude", "worktrees", "agent-x");
      git(main, "worktree", "add", "-q", "-b", "wt-x", wt);
      // #12544: o git devolve `C:/...` no Windows; o que importa é o diretório.
      assert.equal(resolve(resolveReportsRoot({ worktreeRoot: wt }).root), main);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  it("main() grava e registra o relatório na raiz resolvida, não em ROOT", () => {
    const src = readFileSync(join(ROOT, "scripts", "run-agent-eval-for-pr.ts"), "utf8");
    assert.match(src, /const outDir = resolve\(reportsRoot\.root, "data", "reports", "agent-eval"\)/);
    assert.match(src, /registerReport\(\s*reportsRoot\.root,/);
    assert.doesNotMatch(src, /resolve\(ROOT, "data", "reports"/);
  });
});

describe("deriveReferenceEditions (#11616 — layout nested)", () => {
  it("acha edições no layout nested data/editions/AAMM/AAMMDD (antes devolvia nenhuma)", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-eval-editions-"));
    try {
      for (const d of ["261024", "261025", "261026"]) {
        mkdirSync(join(root, "2610", d, "_internal"), { recursive: true });
        writeFileSync(join(root, "2610", d, "_internal", "01-approved.json"), "{}");
      }
      // Sem 01-approved.json: não entra.
      mkdirSync(join(root, "2610", "261027"), { recursive: true });
      // Layout flat legado convive com o nested.
      mkdirSync(join(root, "260901", "_internal"), { recursive: true });
      writeFileSync(join(root, "260901", "_internal", "01-approved.json"), "{}");
      assert.deepEqual(deriveReferenceEditions(root, 3), ["261024", "261025", "261026"]);
      assert.deepEqual(deriveReferenceEditions(root, 5), ["260901", "261024", "261025", "261026"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("diretório inexistente: array vazio, sem lançar", () => {
    assert.deepEqual(deriveReferenceEditions(join(tmpdir(), "nao-existe-11616-xyz"), 3), []);
  });
});

describe("edição de referência ilegível — placeholder OneDrive (#12534)", () => {
  // Reproduz a rodada 261108b: 261106/261109 existem em disco (existsSync
  // true), mas a leitura falha como num placeholder só-na-nuvem.
  function seed(root: string, editions: string[]): void {
    for (const d of editions) {
      mkdirSync(join(root, d.slice(0, 4), d, "_internal"), { recursive: true });
      writeFileSync(join(root, d.slice(0, 4), d, "_internal", "01-approved.json"), "{}");
    }
  }
  const cloudOnly = (names: string[]) => (p: string): string => {
    if (names.some((n) => p.includes(n))) {
      const err = new Error("The cloud file provider is not running.") as NodeJS.ErrnoException;
      err.code = "EIO";
      throw err;
    }
    return readFileSync(p, "utf8");
  };

  it("derivação automática pula as ilegíveis e segue para as próximas legíveis", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-eval-12534-"));
    try {
      seed(root, ["261103", "261104", "261105", "261106", "261109"]);
      const probe = (dir: string) => probeEditionReadable(dir, cloudOnly(["261106", "261109"]));
      const out = deriveReferenceEditionsDetailed(root, 3, undefined, probe);
      assert.deepEqual(out.editions, ["261103", "261104", "261105"]);
      assert.deepEqual(out.skipped.map((s) => s.edition), ["261109", "261106"]);
      assert.match(out.skipped[0].reason, /EIO/);
      assert.deepEqual(deriveReferenceEditions(root, 3, undefined, probe), ["261103", "261104", "261105"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("para de sondar ao juntar o limite (não força hidratar edição antiga)", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-eval-12534-"));
    try {
      seed(root, ["261101", "261102", "261103", "261104"]);
      const probed: string[] = [];
      const probe = (dir: string) => {
        probed.push(dir.slice(-6));
        return { ok: true } as const;
      };
      assert.deepEqual(deriveReferenceEditionsDetailed(root, 2, undefined, probe).editions, ["261103", "261104"]);
      assert.deepEqual(probed, ["261104", "261103"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("probeEditionReadable: vazio e JSON inválido contam como ilegível; ausente não vira 'pulada'", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-eval-12534-"));
    try {
      const dir = join(root, "261107");
      mkdirSync(join(dir, "_internal"), { recursive: true });
      assert.equal(probeEditionReadable(dir).ok, false);
      writeFileSync(join(dir, "_internal", "01-approved.json"), "");
      const empty = probeEditionReadable(dir);
      assert.ok(!empty.ok && /vazio/.test(empty.reason));
      writeFileSync(join(dir, "_internal", "01-approved.json"), "{trunc");
      const bad = probeEditionReadable(dir);
      assert.ok(!bad.ok && /JSON/.test(bad.reason));
      writeFileSync(join(dir, "_internal", "01-approved.json"), "{}");
      assert.deepEqual(probeEditionReadable(dir), { ok: true });
      writeFileSync(join(dir, "01-categorized.md"), "x");
      const catFail = probeEditionReadable(dir, (p) => {
        if (p.endsWith("01-categorized.md")) throw Object.assign(new Error("x"), { code: "EIO" });
        return readFileSync(p, "utf8");
      });
      assert.ok(!catFail.ok && /01-categorized\.md/.test(catFail.reason));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--reference-editions explícito: lista ilegíveis e ausentes; mensagem acionável sugere legíveis", () => {
    const root = mkdtempSync(join(tmpdir(), "agent-eval-12534-"));
    try {
      seed(root, ["261104", "261105", "261106"]);
      const probe = (dir: string) => probeEditionReadable(dir, cloudOnly(["261106"]));
      const bad = findUnreadableReferenceEditions(root, ["261105", "261106", "261199"], undefined, probe);
      assert.deepEqual(bad.map((b) => b.edition), ["261106", "261199"]);
      assert.match(bad[1].reason, /não encontrada/);
      const msg = formatUnreadableEditionsMessage(bad, ["261104", "261105"]);
      assert.match(msg, /261106 \(/);
      // #12837: pós-virada do data/ (#12359) a causa provável é o Drive, não o OneDrive.
      assert.match(msg, /Drive for desktop/);
      assert.doesNotMatch(msg, /OneDrive/);
      // #12838 review: no 300 o bisync grava cópia completa — a dica cobre
      // corrupção/conflito e não manda só "aguardar o bisync".
      assert.match(msg, /corrompido\/em conflito no bisync/);
      assert.doesNotMatch(msg, /aguarde o bisync/);
      assert.match(msg, /--reference-editions 261104,261105/);
      assert.match(formatUnreadableEditionsMessage(bad, []), /Nenhuma outra edição legível/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("main() checa a lista explícita e usa a derivação que pula ilegíveis", () => {
    const src = readFileSync(join(ROOT, "scripts", "run-agent-eval-for-pr.ts"), "utf8");
    assert.match(src, /findUnreadableReferenceEditions\(editionsRootDir, referenceEditions\)/);
    assert.match(src, /deriveReferenceEditionsDetailed\(editionsRootDir, numEditions\)/);
  });
});

describe("resolveEditionsRootDir (#11616)", () => {
  const exists = (set: string[]) => (p: string) => set.includes(p);

  it("--editions-dir explícito vence, resolvido contra o worktree", () => {
    const r = resolveEditionsRootDir({ override: "x/ed", worktreeRoot: "/wt", resolveMainRoot: () => "/main", dirExists: () => true });
    assert.equal(r.dir, resolve("/wt", "x/ed"));
    assert.equal(r.note, undefined);
  });

  it("worktree com data/editions: usa o local", () => {
    const r = resolveEditionsRootDir({ worktreeRoot: "/wt", resolveMainRoot: () => "/main", dirExists: exists([join("/wt", "data", "editions"), join("/main", "data", "editions")]) });
    assert.equal(r.dir, join("/wt", "data", "editions"));
  });

  it("worktree SEM a junction data/: cai no checkout principal e avisa (cenário do overnight 261029)", () => {
    const r = resolveEditionsRootDir({ worktreeRoot: "/wt", resolveMainRoot: () => "/main", dirExists: exists([join("/main", "data", "editions")]) });
    assert.equal(r.dir, join("/main", "data", "editions"));
    assert.match(r.note ?? "", /checkout principal/);
  });

  it("nenhum dos dois existe, ou o principal não resolve: devolve o path do worktree (caller aborta)", () => {
    assert.equal(resolveEditionsRootDir({ worktreeRoot: "/wt", resolveMainRoot: () => "/main", dirExists: () => false }).dir, join("/wt", "data", "editions"));
    const r = resolveEditionsRootDir({ worktreeRoot: "/wt", resolveMainRoot: () => { throw new Error("repo ausente"); }, dirExists: () => false });
    assert.equal(r.dir, join("/wt", "data", "editions"));
  });
});
