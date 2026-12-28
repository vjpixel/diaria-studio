/**
 * test/eval-model-arms-9003.test.ts (#9003 item 2)
 *
 * O eval de prompt (#8144) descartava o frontmatter do agent: numa PR que só
 * trocava `model:`, baseline e candidato rodavam o mesmo corpo no mesmo modelo
 * e o gate passava sem medir nada. Estes testes travam: (a) model/effort do
 * frontmatter de cada lado chegam ao `claude -p`; (b) `--arms` roda braços
 * extras; (c) parsing.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPromptRegressionEval } from "../scripts/eval-prompt-regression.ts";
import { parseAgentModelSpec, parseArms, runAgentRepetitions } from "../scripts/lib/prompt-regression-eval.ts";

function withTmpDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeReferenceEdition(editionsRootDir: string, aammdd: string): void {
  const dir = join(editionsRootDir, aammdd, "_internal");
  mkdirSync(dir, { recursive: true });
  const approved = {
    highlights: [
      { article: { url: "https://x.com/1", title: "Título Um", category: "mercado", summary: "resumo 1" } },
      { article: { url: "https://x.com/2", title: "Título Dois", category: "pesquisa", summary: "resumo 2" } },
      { article: { url: "https://x.com/3", title: "Título Três", category: "brasil", summary: "resumo 3" } },
    ],
  };
  writeFileSync(join(dir, "01-approved.json"), JSON.stringify(approved), "utf8");
  writeFileSync(join(editionsRootDir, aammdd, "01-categorized.md"), "# pool\n", "utf8");
}

const OK = JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 }, result: "ok" });

describe("runPromptRegressionEval — model/effort do frontmatter e --arms (#9003)", () => {
  it("mudança só de `model:` gera chamadas com modelos diferentes em baseline e candidato", () => {
    withTmpDir("eval-model-9003-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260406");
      const calls: Array<{ model?: string; effort?: string }> = [];

      runPromptRegressionEval({
        agent: "social-writer",
        referenceEditions: ["260406"],
        editionsRootDir,
        baselineRef: "origin/master",
        repetitions: 1,
        dryRun: false,
        rootDir: root,
        // corpo IDÊNTICO nos dois lados: só o frontmatter difere
        readAgentBodyFromDiskFn: () => "mesmo corpo",
        readAgentBodyAtGitRefFn: () => "mesmo corpo",
        readAgentModelSpecFromDiskFn: () => ({ model: "claude-sonnet-5-5", effort: "low", tools: ["Read", "Write"] }),
        readAgentModelSpecAtGitRefFn: () => ({ model: "claude-sonnet-5", effort: "medium", tools: ["Read", "Write"] }),
        callClaudeCliFn: (_prompt, opts) => {
          calls.push({ model: opts.model, effort: opts.effort });
          return OK;
        },
      });

      assert.equal(calls.length, 2);
      assert.deepEqual(
        calls.map((c) => `${c.model}:${c.effort}`).sort(),
        ["claude-sonnet-5-5:low", "claude-sonnet-5:medium"],
      );
    });
  });

  it("--arms roda o corpo do candidato em cada braço com model/effort próprio", () => {
    withTmpDir("eval-model-9003-arms-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260407");
      const calls: string[] = [];

      const report = runPromptRegressionEval({
        agent: "social-writer",
        referenceEditions: ["260407"],
        editionsRootDir,
        baselineRef: "origin/master",
        repetitions: 1,
        dryRun: false,
        rootDir: root,
        readAgentBodyFromDiskFn: () => "corpo candidato",
        readAgentBodyAtGitRefFn: () => "corpo baseline",
        readAgentModelSpecFromDiskFn: () => ({ model: "claude-opus-5-5", effort: "low", tools: ["Read", "Write"] }),
        readAgentModelSpecAtGitRefFn: () => ({ model: "claude-sonnet-5", effort: "medium", tools: ["Read", "Write"] }),
        arms: parseArms("claude-sonnet-5:medium,claude-opus-5-5:low,claude-sonnet-5-5"),
        callClaudeCliFn: (_p, opts) => {
          calls.push(`${opts.model}:${opts.effort ?? "-"}`);
          return OK;
        },
      });

      // baseline + candidato + 3 braços
      assert.equal(calls.length, 5);
      assert.ok(calls.includes("claude-sonnet-5:medium"));
      assert.ok(calls.includes("claude-opus-5-5:low"));
      assert.ok(calls.includes("claude-sonnet-5-5:-"));
      assert.equal(report.editions[0].arms.length, 3);
      assert.equal(report.editions[0].arms[1].outcome.side, "arm:claude-opus-5-5:low");
    });
  });

  it("dry-run com --arms nunca chama o CLI", () => {
    withTmpDir("eval-model-9003-dry-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260408");
      const report = runPromptRegressionEval({
        agent: "social-writer",
        referenceEditions: ["260408"],
        editionsRootDir,
        baselineRef: "origin/master",
        repetitions: 2,
        dryRun: true,
        rootDir: root,
        readAgentBodyFromDiskFn: () => "c",
        readAgentBodyAtGitRefFn: () => "b",
        arms: [{ model: "claude-opus-5-5", effort: "low" }],
        callClaudeCliFn: () => {
          throw new Error("não deveria chamar");
        },
      });
      assert.equal(report.editions[0].arms[0].outcome.outcomes.length, 2);
    });
  });
});

describe("modelo vazio no eval nunca cai em default silencioso (#9043 item 6)", () => {
  it("execução real com só os leitores de CORPO injetados (spec vazio) lança antes de chamar o CLI", () => {
    withTmpDir("eval-model-9043-empty-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260409");
      let calls = 0;
      assert.throws(
        () =>
          runPromptRegressionEval({
            agent: "social-writer",
            referenceEditions: ["260409"],
            editionsRootDir,
            baselineRef: "origin/master",
            repetitions: 1,
            dryRun: false,
            rootDir: root,
            readAgentBodyFromDiskFn: () => "c",
            readAgentBodyAtGitRefFn: () => "b",
            callClaudeCliFn: () => {
              calls++;
              return OK;
            },
          }),
        /modelo não resolvido.*candidato.*baseline/,
      );
      assert.equal(calls, 0, "nenhuma chamada ao CLI com modelo não escolhido");
    });
  });

  it("frontmatter sem `model:` num só lado também lança, nomeando o lado", () => {
    withTmpDir("eval-model-9043-oneside-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260410");
      assert.throws(
        () =>
          runPromptRegressionEval({
            agent: "social-writer",
            referenceEditions: ["260410"],
            editionsRootDir,
            baselineRef: "origin/master",
            repetitions: 1,
            dryRun: false,
            rootDir: root,
            readAgentBodyFromDiskFn: () => "c",
            readAgentBodyAtGitRefFn: () => "b",
            readAgentModelSpecFromDiskFn: () => ({ model: "claude-sonnet-5-5", effort: "low", tools: ["Read", "Write"] }),
            readAgentModelSpecAtGitRefFn: () => ({ effort: "low" }),
            callClaudeCliFn: () => OK,
          }),
        (err: Error) => /baseline \(origin\/master\)/.test(err.message) && !/candidato/.test(err.message),
      );
    });
  });

  it("runAgentRepetitions em execução real sem `model` lança; nunca repassa o alias \"sonnet\" ao CLI", () => {
    withTmpDir("eval-model-9043-rep-", (dir) => {
      const seen: Array<string | undefined> = [];
      assert.throws(
        () =>
          runAgentRepetitions({
            agent: "social-writer",
            agentBody: "corpo",
            input: {},
            cwd: dir,
            producedFileAbsPath: join(dir, "out.md"),
            editionDirForGrading: dir,
            rootDir: dir,
            repetitions: 1,
            dryRun: false,
            callClaudeCliFn: (_p, opts) => {
              seen.push(opts.model);
              return OK;
            },
          }),
        /sem modelo resolvido/,
      );
      assert.deepEqual(seen, []);
    });
  });

  it("dry-run segue aceitando spec vazio (não chama o CLI)", () => {
    withTmpDir("eval-model-9043-dry-", (root) => {
      const editionsRootDir = join(root, "data", "editions");
      writeReferenceEdition(editionsRootDir, "260411");
      const report = runPromptRegressionEval({
        agent: "social-writer",
        referenceEditions: ["260411"],
        editionsRootDir,
        baselineRef: "origin/master",
        repetitions: 1,
        dryRun: true,
        rootDir: root,
        readAgentBodyFromDiskFn: () => "c",
        readAgentBodyAtGitRefFn: () => "b",
      });
      assert.equal(report.editions[0].baseline.model, undefined);
    });
  });
});

describe("parseAgentModelSpec / parseArms (#9003)", () => {
  it("lê model e effort do frontmatter; ausentes ficam undefined", () => {
    assert.deepEqual(parseAgentModelSpec("---\nname: x\nmodel: claude-opus-5-5\neffort: low\n---\ncorpo"), {
      model: "claude-opus-5-5",
      effort: "low",
    });
    assert.deepEqual(parseAgentModelSpec("---\nname: x\n---\nmodel: no-corpo"), {});
    assert.deepEqual(parseAgentModelSpec("sem frontmatter"), {});
  });

  it("parseArms aceita effort opcional e rejeita malformado", () => {
    assert.deepEqual(parseArms("a:low,b"), [{ model: "a", effort: "low" }, { model: "b" }]);
    assert.throws(() => parseArms("a:"), /malformado/);
    assert.throws(() => parseArms("a:b:c"), /malformado/);
    assert.throws(() => parseArms(" , "), /vazio/);
  });
});
