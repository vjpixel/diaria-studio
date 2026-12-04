import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  annotationsApiPath,
  exitCodeFor,
  failedSteps,
  formatFallback,
  jobApiPath,
  parseAnnotations,
  parseSingleJob,
  selectFailedJobs,
} from "../scripts/gh-failed-job-logs.ts";

// #14769: na rodada 261203b o download do log (redirect para o blob storage do
// Actions) falhou com `no route to host` em 4 PRs, com a API respondendo, e o
// fixer ficou adivinhando a causa do vermelho. O job sem log passa a sair com
// os steps que falharam e as annotations do check run.

describe("caminhos da API do fallback (#14769)", () => {
  it("annotations pelo id do job (= id do check run no Actions)", () => {
    assert.equal(
      annotationsApiPath(130034489377, undefined),
      "repos/{owner}/{repo}/check-runs/130034489377/annotations?per_page=100",
    );
  });
  it("job único com --repo", () => {
    assert.equal(jobApiPath(7, "vjpixel/diaria-design"), "repos/vjpixel/diaria-design/actions/jobs/7");
  });
});

describe("steps do job (#14769)", () => {
  const jobsJson = JSON.stringify({
    jobs: [
      {
        id: 1,
        name: "Unit tests",
        conclusion: "failure",
        steps: [
          { number: 1, name: "Set up job", conclusion: "success" },
          { number: 4, name: "npm test", conclusion: "failure" },
          { number: 5, name: "Post checkout", conclusion: "skipped" },
        ],
      },
    ],
  });
  it("selectFailedJobs preserva os steps da resposta", () => {
    const [job] = selectFailedJobs(jobsJson);
    assert.equal(job.steps?.length, 3);
    assert.deepEqual(
      failedSteps(job.steps).map((s) => s.name),
      ["npm test"],
    );
  });
  it("parseSingleJob (caminho do --job) lê os steps", () => {
    const job = parseSingleJob(
      JSON.stringify({ id: 9, name: "Typecheck", conclusion: "timed_out", steps: [{ number: 2, name: "tsc", conclusion: "timed_out" }] }),
    );
    assert.equal(job.conclusion, "timed_out");
    assert.deepEqual(failedSteps(job.steps), [{ number: 2, name: "tsc", conclusion: "timed_out" }]);
  });
  it("parseSingleJob sem id é erro", () => {
    assert.throws(() => parseSingleJob('{"message":"Not Found"}'), /id/);
  });
});

describe("parseAnnotations (#14769)", () => {
  it("lê path, linha, nível e mensagem", () => {
    const anns = parseAnnotations(
      JSON.stringify([
        { path: "test/x.test.ts", start_line: 12, annotation_level: "failure", title: "", message: "expected 1 to equal 2" },
        { path: ".github", start_line: null, annotation_level: "failure", title: "", message: "Process completed with exit code 1." },
      ]),
    );
    assert.equal(anns.length, 2);
    assert.equal(anns[0].start_line, 12);
    assert.equal(anns[1].start_line, null);
  });
  it("resposta que não é lista (erro da API) lança, nunca vira 'nenhuma annotation'", () => {
    assert.throws(() => parseAnnotations('{"message":"Not Found"}'), /lista/);
  });
});

describe("formatFallback (#14769)", () => {
  const job = {
    id: 1,
    name: "Unit tests",
    conclusion: "failure",
    steps: [
      { number: 3, name: "npm ci", conclusion: "success" },
      { number: 4, name: "npm test", conclusion: "failure" },
    ],
  };
  it("cenário da issue: log indisponível, steps + annotations aparecem", () => {
    const text = formatFallback(job, [
      { path: "test/x.test.ts", start_line: 12, annotation_level: "failure", title: "x", message: "expected\n1 to equal 2" },
    ]);
    assert.ok(text);
    assert.match(text, /\[fallback #14769\] log indisponível/);
    assert.match(text, /step 4: npm test \(failure\)/);
    assert.doesNotMatch(text, /npm ci/);
    assert.match(text, /\[failure\] test\/x\.test\.ts:12 x: expected 1 to equal 2/);
  });
  it("annotations que falharam viram aviso, os steps ainda saem", () => {
    const text = formatFallback(job, null);
    assert.ok(text);
    assert.match(text, /step 4: npm test/);
    assert.match(text, /annotations: \(consulta falhou\)/);
  });
  it("sem steps conhecidos e sem annotations não há fallback (o job conta como erro)", () => {
    assert.equal(formatFallback({ id: 2, name: "x", conclusion: "failure" }, []), null);
    assert.equal(formatFallback({ id: 2, name: "x", conclusion: "failure" }, null), null);
  });
  it("só annotations, sem steps, já basta", () => {
    const text = formatFallback({ id: 2, name: "x", conclusion: "failure" }, [
      { path: "", start_line: null, annotation_level: "failure", title: "", message: "boom" },
    ]);
    assert.ok(text);
    assert.match(text, /steps com falha: \(não informados\)/);
    assert.match(text, /\(sem arquivo\) boom/);
  });
});

describe("exitCodeFor (#14769)", () => {
  it("todos os logs: 0", () => assert.equal(exitCodeFor(0, 0), 0));
  it("algum job só pelo fallback: 2", () => assert.equal(exitCodeFor(0, 1), 2));
  it("algum job sem log e sem fallback: 3, mesmo com outros pelo fallback", () => assert.equal(exitCodeFor(1, 2), 3));
});
