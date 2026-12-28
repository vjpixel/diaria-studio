/**
 * test/eval-writers-17388.test.ts (#17388)
 *
 * Itens menores do eval dos writers. Nenhum teste chama `claude`.
 * Campos do envelope (`subtype`, `stop_reason`, `is_error`, `usage`):
 * https://code.claude.com/docs/en/agent-sdk/agent-loop#handle-the-result
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REQUIRED_READS } from "../.claude/hooks/require-writer-context-reads.mjs";
import { findApprovedTitleLeaks, findSourceText, findTitleLeaks } from "../scripts/lib/prompt-eval-context.ts";
import {
  checkRepetitionConsistency,
  compareBaselineVsCandidate,
  parseAgentResultJson,
  runAgentRepetitions,
  runMechanicalGraders,
} from "../scripts/lib/prompt-regression-eval.ts";
import { EXTRAS_MANIFEST } from "../scripts/lib/fact-check-extra-sources.ts";
import { ClaudeCliError } from "../scripts/lib/claude-cli-subprocess.ts";
import {
  collectSideFailures,
  exitCodeFor,
  incompleteRunMessage,
  readFileAtGitRef,
  runPromptRegressionEval,
  summaryLines,
} from "../scripts/eval-prompt-regression.ts";
import {
  agentEvalGateProblems,
  assertSpecsRunnable,
  runEvalsForTriggering,
  writePartialReports,
} from "../scripts/run-agent-eval-for-pr.ts";

const URLS = ["https://x.com/um", "https://x.com/dois", "https://x.com/tres"];
const text = (tag: string): string => `${tag} `.repeat(1200);
const TOOLS = ["Read", "Write"];

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function withRoot<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "eval-writers-17388-"));
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeEdition(root: string, aammdd: string): string {
  const dir = join(root, "data", "editions", aammdd);
  const highlights = URLS.map((url, i) => ({ article: { url, title: `Título ${i + 1}`, summary: "resumo" } }));
  write(join(dir, "_internal", "01-approved.json"), JSON.stringify({ highlights }));
  write(join(dir, "01-categorized.md"), "# pool\n");
  const sources = join(dir, "_internal", "fact-check-sources");
  write(join(sources, "manifest.json"), JSON.stringify(URLS.map((url, i) => ({ destaque: i + 1, url, status: "ok" }))));
  URLS.forEach((_, i) => write(join(sources, `d${i + 1}.txt`), text(`fonte${i + 1}`)));
  return dir;
}

function writeContext(root: string): void {
  for (const rel of REQUIRED_READS["writer-destaque"]) {
    if (rel !== "data/past-editions-recent.md") write(join(root, rel), `disco ${rel}\n`);
  }
  write(join(root, "data", "past-editions.md"), '## 2026-12-09 — "a"\n\n- https://x.com/a\n\n---\n');
}

/** Grava o que o agent gravaria e devolve o envelope. */
function fakeWrite(cwd: string, envelope: Record<string, unknown> = {}): string {
  write(join(cwd, "_internal", "02-d1-draft.md"), "texto do destaque\n");
  write(join(cwd, "_internal", "02-d1-prompt.md"), "prompt\n");
  return JSON.stringify({ subtype: "success", result: '{"written": true}', usage: { input_tokens: 3, output_tokens: 4 }, ...envelope });
}

function evaluate(
  root: string,
  call: (prompt: string, cwd: string) => string,
  extra: Partial<Parameters<typeof runPromptRegressionEval>[0]> = {},
) {
  return runPromptRegressionEval({
    agent: "writer-destaque",
    referenceEditions: ["261210"],
    editionsRootDir: join(root, "data", "editions"),
    fixtureRootDir: join(root, "fixtures"),
    baselineRef: "origin/master",
    repetitions: 1,
    dryRun: false,
    rootDir: root,
    readAgentBodyFromDiskFn: () => "candidato",
    readAgentBodyAtGitRefFn: () => "baseline",
    readAgentModelSpecFromDiskFn: () => ({ model: "m", tools: TOOLS }),
    readAgentModelSpecAtGitRefFn: () => ({ model: "m", tools: TOOLS }),
    callClaudeCliFn: (prompt, opts) => call(prompt, opts.cwd),
    ...extra,
  });
}

function oneRun(root: string, call: (cwd: string) => string) {
  return runAgentRepetitions({
    agent: "writer-destaque",
    agentBody: "corpo",
    input: {},
    cwd: root,
    producedFileAbsPath: join(root, "_internal", "02-d1-draft.md"),
    editionDirForGrading: root,
    rootDir: root,
    repetitions: 1,
    dryRun: false,
    model: "m",
    tools: TOOLS,
    callClaudeCliFn: () => call(root),
  })[0];
}

const triggering = [{ agent: "writer-destaque" as const }] as unknown as Parameters<typeof agentEvalGateProblems>[0];

describe("item 1: grader que não se aplica não é inconclusive", () => {
  it("writer-destaque: o do carrossel sai como not-applicable, mesmo sem saída", () => {
    withRoot((root) => {
      for (const raw of ["texto", null]) {
        const side = checkRepetitionConsistency([runMechanicalGraders("writer-destaque", raw, root, root)]);
        const deltas = compareBaselineVsCandidate(side, side);
        assert.equal(deltas.find((d) => d.name === "carousel-text-overflow")?.verdict, "not-applicable");
        if (raw === null) assert.equal(deltas.find((d) => d.name === "banned-lexicon")?.verdict, "inconclusive");
      }
    });
  });

  it("social-writer: título e lint não se aplicam", () => {
    withRoot((root) => {
      const side = checkRepetitionConsistency([runMechanicalGraders("social-writer", "## d1\n\ntexto\n", root, root)]);
      const na = compareBaselineVsCandidate(side, side).filter((d) => d.verdict === "not-applicable");
      assert.deepEqual(na.map((d) => d.name), ["newsletter-lint-gate-blocking", "title-length-52-chars"]);
    });
  });

  it("o resumo conta à parte", () => {
    withRoot((root) => {
      writeEdition(root, "261210");
      writeContext(root);
      const report = evaluate(root, (_p, cwd) => fakeWrite(cwd));
      assert.match(summaryLines(report.summary!)[0], /, 1 não se aplica\(m\)$/);
    });
  });
});

describe("item 2: fonte equivalente da produção (#15207)", () => {
  const equivalent = "https://y.com/mesma-historia";
  function setup(root: string, opts: { extraFile?: boolean; pageWords?: number } = {}): string {
    const dir = writeEdition(root, "261210");
    const sources = join(dir, "_internal", "fact-check-sources");
    if (opts.pageWords !== undefined) {
      write(join(sources, "manifest.json"), JSON.stringify([{ destaque: 1, url: URLS[0], status: "ok", words: opts.pageWords }]));
    }
    write(
      join(dir, "_internal", "02-unreadable-highlights.json"),
      JSON.stringify({
        events: [{ action: "equivalent_source", destaque: 1, url: URLS[0], reason: "casca", equivalent_url: equivalent, equivalent_path: "C:/outra/maquina/d1-extra-1.txt" }],
      }),
    );
    if (opts.extraFile !== false) {
      const manifest = [{ destaque: 1, k: 1, url: equivalent, primary_url: URLS[0], status: "ok" }];
      write(join(sources, EXTRAS_MANIFEST), JSON.stringify(manifest));
      write(join(sources, "d1-extra-1.txt"), text("equivalente"));
    }
    return dir;
  }

  it("entrega a equivalente, não a casca da página", () => {
    withRoot((root) => {
      const found = findSourceText(setup(root), URLS[0]);
      assert.ok(found.ok);
      assert.equal(found.text.toString(), text("equivalente"));
      assert.match(found.notes[0], /fonte equivalente/);
    });
  });

  it("equivalente indisponível: não comparável, nunca a casca", () => {
    withRoot((root) => {
      const found = findSourceText(setup(root, { extraFile: false }), URLS[0]);
      assert.equal(found.ok, false);
    });
  });

  it("evento antigo não vale se o manifest mostra a página lida", () => {
    withRoot((root) => {
      const found = findSourceText(setup(root, { extraFile: false, pageWords: 900 }), URLS[0]);
      assert.ok(found.ok);
      assert.equal(found.text.toString(), text("fonte1"));
    });
  });
});

describe("item 3: context/ do baseline vem de baselineRef", () => {
  const rel = "context/editorial-rules.md";

  it("cada lado lê a sua versão, e o relatório avisa", () => {
    withRoot((root) => {
      writeEdition(root, "261210");
      writeContext(root);
      const seen: string[] = [];
      const report = evaluate(
        root,
        (prompt, cwd) => {
          seen.push(`${prompt.split("\n")[0]}:${readFileSync(join(cwd, rel), "utf8").trim()}`);
          return fakeWrite(cwd);
        },
        { readFileAtRefFn: (_r, path) => (path === rel ? "versão do ref" : null) },
      );
      assert.deepEqual(seen, ["baseline:versão do ref", `candidato:disco ${rel}`]);
      assert.ok(report.editions[0].context_notes.some((n) => n.startsWith(`${rel}: difere`)));
    });
  });

  it("CRLF não é diferença, e arquivo ausente no disco não derruba a rodada", () => {
    withRoot((root) => {
      writeEdition(root, "261210");
      writeContext(root);
      rmSync(join(root, "context", "templates"), { recursive: true });
      const report = evaluate(root, (_p, cwd) => fakeWrite(cwd), {
        readFileAtRefFn: (_r, path) => (path === rel ? `disco ${rel}\r\n` : "do ref\n"),
      });
      assert.ok(!report.editions[0].context_notes.some((n) => n.startsWith(`${rel}: difere`)));
      assert.equal(report.editions[0].comparable, false);
    });
  });

  it("readFileAtGitRef: null só para arquivo que não existe no ref", () => {
    assert.equal(readFileAtGitRef(process.cwd(), "context/nao-existe-17388.md", "HEAD"), null);
    assert.ok(readFileAtGitRef(process.cwd(), rel, "HEAD"));
    assert.throws(() => readFileAtGitRef(process.cwd(), rel, "ref-inexistente-17388"), /git show/);
  });
});

describe("item 4: o medido sobrevive a uma exceção", () => {
  it("o parcial é entregue antes da exceção e vai para o disco", () => {
    withRoot((root) => {
      const path = join(root, "r", "pr-1.partial.json");
      const report = { editions: [] } as never;
      assert.throws(() =>
        runEvalsForTriggering({
          triggering: [{ agent: "writer-destaque" }, { agent: "social-writer" }],
          referenceEditions: ["261210"],
          editionsRootDir: root,
          baselineRef: "HEAD",
          repetitions: 1,
          live: true,
          rootDir: root,
          onPartial: (r) => writePartialReports(path, r),
          runEvalFn: (p) => {
            if (p.agent === "social-writer") throw new Error("boom");
            p.onEdition!(report);
            return report;
          },
        }),
      );
      assert.deepEqual(Object.keys(JSON.parse(readFileSync(path, "utf8"))), ["writer-destaque"]);
    });
  });
});

describe("item 5: custo de execução não feita", () => {
  it("guarda o usage quando a resposta traz, e nunca inventa zero", () => {
    withRoot((root) => {
      const env = (usage: unknown) => JSON.stringify({ is_error: true, subtype: "success", result: "limite", usage });
      const withUsage = oneRun(root, () => env({ input_tokens: 5, output_tokens: 2 }));
      assert.ok(withUsage.notExecuted);
      assert.equal(withUsage.usage?.subagent_tokens, 7);
      assert.equal(oneRun(root, () => env(undefined)).usage, null);
      const exited = oneRun(root, () => {
        throw new ClaudeCliError("falhou", { status: 1, stdout: env({ input_tokens: 9 }), stderr: "", command: "claude" });
      });
      assert.equal(exited.usage?.subagent_tokens, 9);
    });
  });
});

describe("itens 6 e 7: falha do modelo declarada no envelope", () => {
  for (const [stop_reason, is_error] of [["refusal", true], ["max_tokens", false]] as const) {
    it(`${stop_reason} (is_error ${is_error}) é falha do lado, mesmo com arquivo gravado`, () => {
      withRoot((root) => {
        const o = oneRun(root, (cwd) => fakeWrite(cwd, { stop_reason, is_error }));
        assert.equal(o.failure?.kind, "stop-reason");
        assert.equal(o.notExecuted, undefined);
        assert.ok(o.verdicts.every((v) => !v.evaluable));
      });
    });
  }

  it("a mesma resposta com saída diferente de 0 também", () => {
    withRoot((root) => {
      const o = oneRun(root, () => {
        throw new ClaudeCliError("falhou", { status: 1, stdout: JSON.stringify({ is_error: true, stop_reason: "refusal" }), stderr: "", command: "claude" });
      });
      assert.equal(o.failure?.kind, "stop-reason");
    });
  });

  it("resposta cortada do candidato nunca aprova, nem com outra edição boa", () => {
    withRoot((root) => {
      writeEdition(root, "261210");
      writeEdition(root, "261211");
      writeContext(root);
      let n = 0;
      const report = evaluate(root, (_p, cwd) => fakeWrite(cwd, ++n === 2 ? { stop_reason: "refusal" } : {}), {
        referenceEditions: ["261210", "261211"],
      });
      assert.match(agentEvalGateProblems(triggering, { "writer-destaque": report }).join(), /cortada\(s\) ou recusada/);
    });
  });

  it("error_max_turns com saída 0 vira falha por turnos esgotados", () => {
    withRoot((root) => {
      const o = oneRun(root, (cwd) => fakeWrite(cwd, { subtype: "error_max_turns", is_error: true }));
      assert.equal(o.failure?.kind, "max-turns");
    });
  });
});

describe("item 9: mensagem do dry-run sem edição comparável", () => {
  it("não fala em medição", () => {
    const summary = { editions_comparable: 0, not_executed: 0, errored: [] } as never;
    assert.doesNotMatch(incompleteRunMessage({ summary, dry_run: true }), /medição/);
    assert.match(incompleteRunMessage({ summary, dry_run: false }), /sem medição completa/);
  });
});

describe("item 11: título inteiro", () => {
  const leaks = (material: string) => findTitleLeaks(["OpenAI lança GPT-5"], [{ what: "m", text: material }]).length;

  it("não casa pedaço de versão nem de número", () => {
    assert.equal(leaks("OpenAI lança GPT-5.5 hoje"), 0);
    assert.equal(leaks("OpenAI lança GPT-50"), 0);
    assert.equal(leaks("Ontem: **OpenAI lança GPT-5.**"), 1);
    assert.equal(leaks("_OpenAI lança GPT-5_"), 1);
    assert.equal(leaks('{"t":"a\\nOpenAI lança GPT-5"}'), 1);
  });
});

describe("item 12: motivo do não executado", () => {
  it("errors[] longo não engole o stderr, nem no corte do relatório", () => {
    withRoot((root) => {
      const stdout = JSON.stringify({ is_error: true, subtype: "error_during_execution", errors: ["e".repeat(2000)] });
      const o = oneRun(root, () => {
        throw new ClaudeCliError("falhou", { status: 1, stdout, stderr: "proxy caiu", command: "claude" });
      });
      assert.match(collectSideFailures({ side: "baseline", outcomes: [o] })[0], /stderr: proxy caiu/);
    });
  });
});

describe("item 15: tools: conferido antes de tirar a label", () => {
  it("lado sem tools: ou sem model: aborta", () => {
    const ok = { model: "m", tools: TOOLS };
    assert.doesNotThrow(() => assertSpecsRunnable("writer-destaque", [ok, ok], "origin/master"));
    assert.throws(() => assertSpecsRunnable("writer-destaque", [{ model: "m" }, ok], "origin/master"), /sem `tools:`/);
    assert.throws(() => assertSpecsRunnable("writer-destaque", [ok, { tools: TOOLS }], "origin/master"), /sem `model:`/);
  });
});

describe("item 16: JSON dentro da cerca", () => {
  it("chave na frase antes da cerca não esconde written: false", () => {
    const answer = 'Gravei as seções d{N} como pedido.\n\n```json\n{"written": false}\n```';
    assert.equal(parseAgentResultJson(answer)?.written, false);
  });

  it("sem cerca, ou cerca sem JSON, segue o recorte antigo", () => {
    assert.equal(parseAgentResultJson('fim {"written": true}')?.written, true);
    assert.equal(parseAgentResultJson('```\nls\n```\n{"written": true}')?.written, true);
  });
});

describe("item 17: material de uma edição quebrado", () => {
  it("segue para as próximas, não deixa o -material e não aprova", () => {
    withRoot((root) => {
      const broken = writeEdition(root, "261209");
      writeFileSync(join(broken, "_internal", "01-approved.json"), "{ quebrado");
      writeEdition(root, "261210");
      writeContext(root);
      const report = evaluate(root, (_p, cwd) => fakeWrite(cwd), { referenceEditions: ["261209", "261210"] });
      assert.deepEqual(report.editions.map((e) => [e.edition, e.comparable]), [["261209", false], ["261210", true]]);
      assert.equal(report.editions[0].missing[0].kind, "error");
      const fixtures = join(root, "fixtures");
      assert.ok(existsSync(fixtures));
      assert.deepEqual(readdirSync(fixtures).filter((d) => d.includes("-material")), []);
      assert.equal(exitCodeFor(report), 1);
      assert.match(agentEvalGateProblems(triggering, { "writer-destaque": report }).join(), /material não montado.*261209/);
    });
  });
});

describe("item 18: itens sem URL não casam entre si", () => {
  it("title_options de um não marca o title de outro", () => {
    const approved = { highlights: [{ title: "Manchete original", title_options: ["Outra"] }, { title: "Título publicado" }] };
    const { missing } = findApprovedTitleLeaks(["Título publicado"], "a", approved, null);
    assert.deepEqual(missing, []);
  });
});
