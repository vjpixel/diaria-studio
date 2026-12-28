/**
 * test/prompt-eval-context-17360.test.ts (#17360)
 *
 * O replay dos writers rodava sem o texto da fonte e sem os arquivos de
 * contexto da produção, e o relatório não dizia. Nenhum teste chama `claude`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REQUIRED_READS } from "../.claude/hooks/require-writer-context-reads.mjs";
import { findSourceText, materializeContext } from "../scripts/lib/prompt-eval-context.ts";
import { extractAgentWarnings, runAgentRepetitions } from "../scripts/lib/prompt-regression-eval.ts";
import { runPromptRegressionEval } from "../scripts/eval-prompt-regression.ts";
import { renderAgentEvalPrReport } from "../scripts/run-agent-eval-for-pr.ts";

const URLS = ["https://x.com/um", "https://x.com/dois", "https://x.com/tres"];
const text = (tag: string): string => `${tag} `.repeat(1200);

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
}

function withRoot<T>(fn: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "prompt-eval-17360-"));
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
  return dir;
}

/** Registro do Stage 2: `[posição na época, url, texto]`. */
function writeInputs(editionDir: string, entries: Array<[number, string, string]>): void {
  const destaques = entries.map(([destaque, url, body]) => {
    const sha256 = createHash("sha256").update(body).digest("hex");
    const snapshot_path = `_internal/02-writer-inputs/d${destaque}-${sha256.slice(0, 12)}.txt`;
    write(join(editionDir, snapshot_path), body);
    return { destaque, url, snapshot_path, sha256, bytes: body.length, status: "ok" };
  });
  write(join(editionDir, "_internal", "02-writer-inputs.json"), JSON.stringify({ schema_version: 1, destaques }));
}

function writeManifest(editionDir: string, entries: Array<[number, string, string]>): void {
  const dir = join(editionDir, "_internal", "fact-check-sources");
  write(join(dir, "manifest.json"), JSON.stringify(entries.map(([destaque, url]) => ({ destaque, url, status: "ok" }))));
  for (const [destaque, , body] of entries) write(join(dir, `d${destaque}.txt`), body);
}

const PAST = ["2026-12-09", "2026-12-10", "2026-12-11"]
  .map((d) => `## ${d} — "edição de ${d}"\n\n- https://x.com/${d}\n\n---\n`)
  .join("\n");

function writeContext(root: string): void {
  for (const rel of [...REQUIRED_READS["writer-destaque"], ...REQUIRED_READS["social-writer"]]) {
    if (rel !== "data/past-editions-recent.md") write(join(root, rel), `conteúdo de ${rel}\n`);
  }
  write(join(root, "data", "past-editions.md"), PAST);
  // O recorte de hoje contém a edição refeita: não pode ser copiado.
  write(join(root, "data", "past-editions-recent.md"), PAST);
}

const OK = JSON.stringify({ usage: { input_tokens: 1, output_tokens: 1 }, result: '{"warnings":["peer repetido"]}' });

function evaluate(root: string, agent: "writer-destaque" | "social-writer", call: (prompt: string, cwd: string) => string) {
  return runPromptRegressionEval({
    agent,
    referenceEditions: ["261210"],
    editionsRootDir: join(root, "data", "editions"),
    fixtureRootDir: join(root, "fixtures"),
    baselineRef: "origin/master",
    repetitions: 1,
    dryRun: false,
    rootDir: root,
    readAgentBodyFromDiskFn: () => "candidato",
    readAgentBodyAtGitRefFn: () => "baseline",
    readAgentModelSpecFromDiskFn: () => ({ model: "m" }),
    readAgentModelSpecAtGitRefFn: () => ({ model: "m" }),
    callClaudeCliFn: (prompt, opts) => call(prompt, opts.cwd!),
  });
}

const replayInput = (prompt: string): Record<string, unknown> => JSON.parse(prompt.split("```json\n")[1].split("\n```")[0]);

describe("findSourceText (#17360)", () => {
  it("casa pela URL, não pela posição: destaque trocado e reordenado depois da escrita", () => {
    withRoot((root) => {
      const dir = writeEdition(root, "261210");
      writeInputs(dir, [
        [1, "https://x.com/trocado", text("saiu")],
        [3, URLS[1], text("do-dois")],
      ]);
      const found = findSourceText(dir, URLS[1]);
      assert.ok(found.ok);
      assert.equal(found.text.toString(), text("do-dois"));
      assert.equal(findSourceText(dir, URLS[0]).ok, false);
    });
  });

  it("cai em fact-check-sources quando o registro não tem a URL", () => {
    withRoot((root) => {
      const dir = writeEdition(root, "261210");
      writeInputs(dir, [[1, "https://x.com/trocado", text("saiu")]]);
      writeManifest(dir, [[1, URLS[0], text("do-manifest")]]);
      const found = findSourceText(dir, URLS[0]);
      assert.ok(found.ok);
      assert.equal(found.text.toString(), text("do-manifest"));
    });
  });

  it("texto curto demais não conta, e o motivo diz por quê", () => {
    withRoot((root) => {
      const dir = writeEdition(root, "261210");
      writeManifest(dir, [[1, URLS[0], "cookie wall"]]);
      const found = findSourceText(dir, URLS[0]);
      assert.ok(!found.ok);
      assert.match(found.reason, /curto demais/);
    });
  });
});

describe("materializeContext (#17360)", () => {
  it("põe no diretório todos os arquivos que o hook exige de cada agent", () => {
    for (const agent of ["writer-destaque", "social-writer"] as const) {
      withRoot((root) => {
        writeContext(root);
        const testDir = join(root, "replay");
        const result = materializeContext({ agent, rootDir: root, testDir, edition: "261210" });
        assert.deepEqual(result.missing, []);
        for (const rel of REQUIRED_READS[agent]) assert.ok(existsSync(join(testDir, rel)), rel);
      });
    }
  });

  it("recorte de edições sem a edição refeita nem posteriores", () => {
    withRoot((root) => {
      writeContext(root);
      const testDir = join(root, "replay");
      const { notes } = materializeContext({ agent: "writer-destaque", rootDir: root, testDir, edition: "261210" });
      const excerpt = readFileSync(join(testDir, "data", "past-editions-recent.md"), "utf8");
      assert.match(excerpt, /## 2026-12-09/);
      assert.doesNotMatch(excerpt, /2026-12-1[01]/);
      assert.match(notes.join(), /só 1 edição/);
    });
  });

  it("sem edição anterior, ou sem audience-profile, fica em missing", () => {
    withRoot((root) => {
      writeContext(root);
      rmSync(join(root, "context", "audience-profile.md"));
      const { missing } = materializeContext({
        agent: "writer-destaque",
        rootDir: root,
        testDir: join(root, "replay"),
        edition: "261209",
      });
      assert.deepEqual(missing.map((m) => m.what).sort(), ["context/audience-profile.md", "data/past-editions-recent.md"]);
    });
  });

  it("arquivo ausente no worktree sai do checkout principal", () => {
    withRoot((root) => {
      const main = join(root, "main");
      writeContext(main);
      const testDir = join(root, "replay");
      const { missing } = materializeContext({
        agent: "writer-destaque",
        rootDir: join(root, "worktree"),
        testDir,
        edition: "261210",
        resolveMainRoot: () => main,
      });
      assert.deepEqual(missing, []);
      assert.ok(existsSync(join(testDir, "context", "audience-profile.md")));
    });
  });
});

describe("runPromptRegressionEval com fonte e contexto (#17360)", () => {
  it("writer-destaque recebe source_text_path com o arquivo no replay e a data da edição", () => {
    withRoot((root) => {
      writeContext(root);
      writeInputs(writeEdition(root, "261210"), [[2, URLS[0], text("fonte-um")]]);
      let calls = 0;
      const report = evaluate(root, "writer-destaque", (prompt, cwd) => {
        calls++;
        const input = replayInput(prompt);
        assert.equal(input.source_text_path, "_internal/fact-check-sources/d1.txt");
        assert.equal(input.edition_date, "261210");
        assert.equal(readFileSync(join(cwd, input.source_text_path as string), "utf8"), text("fonte-um"));
        return OK;
      });
      assert.equal(calls, 2);
      assert.equal(report.editions[0].comparable, true);
      assert.deepEqual(report.editions[0].candidate.outcomes[0].agentWarnings, ["peer repetido"]);
    });
  });

  it("edição sem fonte sai como não comparável, sem o campo e fora do resumo dos deltas", () => {
    withRoot((root) => {
      writeContext(root);
      writeManifest(writeEdition(root, "261210"), [
        [1, URLS[0], text("a")],
        [2, URLS[1], text("b")],
      ]);
      const report = evaluate(root, "social-writer", (prompt) => {
        assert.deepEqual(Object.keys(replayInput(prompt).source_text_paths as object), ["d1", "d2"]);
        return OK;
      });
      const [edition] = report.editions;
      assert.equal(edition.comparable, false);
      assert.deepEqual(edition.missing.map((m) => m.what), ["d3"]);
      assert.deepEqual(report.summary?.not_comparable, ["261210"]);
      assert.deepEqual(report.summary?.deltas, { regressed: 0, improved: 0, unchanged: 0, inconclusive: 0 });

      const md = renderAgentEvalPrReport({
        prNumber: 1,
        prUrl: "u",
        prTitle: "t",
        triggering: [
          { agent: "social-writer", verdict: { agent: "social-writer", bodyChanged: true, modelChanged: false, triggers: true, reason: "r" } },
        ],
        reports: { "social-writer": report },
        costDeltas: [],
        mcpApplicable: false,
        live: true,
      });
      assert.match(md, /NÃO COMPARÁVEL/);
      assert.match(md, /Edições comparáveis: 0 de 1/);
      assert.match(md, /sem arquivo gravado \(candidate\): 1 de 1/);
      assert.match(md, /warning \(baseline, 1x\): peer repetido/);
      assert.doesNotMatch(md, /banned-lexicon/);
    });
  });
});

describe("execução sem arquivo gravado (#17360)", () => {
  it("a saída da repetição anterior não conta como desta", () => {
    withRoot((root) => {
      const out = join(root, "out.md");
      let calls = 0;
      const outcomes = runAgentRepetitions({
        agent: "social-writer",
        agentBody: "corpo",
        input: {},
        cwd: root,
        producedFileAbsPath: out,
        editionDirForGrading: root,
        rootDir: root,
        repetitions: 2,
        dryRun: false,
        model: "m",
        callClaudeCliFn: () => {
          if (calls++ === 0) writeFileSync(out, "## d1\n\ntexto\n", "utf8");
          return OK;
        },
      });
      assert.deepEqual(outcomes.map((o) => o.producedOutput), [true, false]);
    });
  });
});

describe("extractAgentWarnings (#17360)", () => {
  it("lê topo e posts[], com ou sem cerca; resposta sem JSON é null, não lista vazia", () => {
    assert.deepEqual(extractAgentWarnings('```json\n{"warnings":["a"]}\n```'), ["a"]);
    assert.deepEqual(extractAgentWarnings('{"posts":[{"destaque":"d2","warnings":["b"]}]}'), ["d2: b"]);
    assert.deepEqual(extractAgentWarnings('{"warnings":[]}'), []);
    assert.equal(extractAgentWarnings("feito"), null);
    assert.equal(extractAgentWarnings(null), null);
  });
});
