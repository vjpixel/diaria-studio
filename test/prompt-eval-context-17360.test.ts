/**
 * test/prompt-eval-context-17360.test.ts (#17360)
 *
 * O replay dos writers rodava sem o texto da fonte e sem os arquivos de
 * contexto da produção, e o relatório não dizia. Nenhum teste chama `claude`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { REQUIRED_READS } from "../.claude/hooks/require-writer-context-reads.mjs";
import { findSourceText, materializeContext } from "../scripts/lib/prompt-eval-context.ts";
import { extractAgentWarnings, readAgentModelSpecFromDisk, runAgentRepetitions } from "../scripts/lib/prompt-regression-eval.ts";
import { ClaudeCliError, type ClaudeCliCallOptions } from "../scripts/lib/claude-cli-subprocess.ts";
import { collectSideFailures, exitCodeFor, runPromptRegressionEval, summaryLines } from "../scripts/eval-prompt-regression.ts";
import { agentEvalGateProblems, publishAgentEvalResult, removeLabelIfPresent, renderAgentEvalPrReport } from "../scripts/run-agent-eval-for-pr.ts";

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

/**
 * Envelope de `claude --print --output-format json` com o `result` na forma
 * real "frase + cerca + JSON". Trechos copiados de `usage.resultText` de
 * `data/prompt-eval/17240-writer-destaque.json` (edição 261215: baseline com a
 * frase; braço Sonnet com `written: false`), com os `warnings` cortados.
 */
const realResult = (written: boolean, warning: string): string =>
  JSON.stringify({
    usage: { input_tokens: 1, output_tokens: 1 },
    result: `Os dois arquivos estão gravados, mas o corpo do D1 ficou pendente por falta de fonte; segue o JSON final.\n\n\`\`\`json\n{\n  "out_path": "_internal/02-d1-draft.md",\n  "image_prompt_path": "_internal/02-d1-prompt.md",\n  "destaque_n": 1,\n  "char_count": 74,\n  "written": ${written},\n  "warnings": [\n    ${JSON.stringify(warning)}\n  ]\n}\n\`\`\``,
  });

const OK = realResult(true, "peer repetido");

const TOOLS = ["Read", "Write"];

function evaluate(
  root: string,
  agent: "writer-destaque" | "social-writer",
  call: (prompt: string, cwd: string, opts: ClaudeCliCallOptions) => string,
  extra: Partial<Parameters<typeof runPromptRegressionEval>[0]> = {},
) {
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
    readAgentModelSpecFromDiskFn: () => ({ model: "m", tools: TOOLS }),
    readAgentModelSpecAtGitRefFn: () => ({ model: "m", tools: TOOLS }),
    callClaudeCliFn: (prompt, opts) => call(prompt, opts.cwd, opts),
    ...extra,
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
      assert.deepEqual(report.summary?.comparisons.map((c) => [c.label, c.editions]), [["candidato x baseline", 0]]);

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
        tools: ["Read", "Write"],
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
  it("lê a forma real (frase + cerca + JSON) e posts[]; sem JSON é null, não lista vazia", () => {
    assert.deepEqual(extractAgentWarnings(JSON.parse(realResult(true, "a")).result), ["a"]);
    // Forma de `posts[]` de `data/prompt-eval/17240-social-writer.json`.
    assert.deepEqual(
      extractAgentWarnings('{"path":"_internal/03-social.tmp.md","written":true,"posts":[{"destaque":"d2","char_count":712,"warnings":["b"]}]}'),
      ["d2: b"],
    );
    assert.deepEqual(extractAgentWarnings('{"warnings":[]}'), []);
    assert.equal(extractAgentWarnings("feito"), null);
    assert.equal(extractAgentWarnings(null), null);
  });
});

/** Grava a saída do writer-destaque pedida no input. */
function produce(prompt: string, cwd: string, files: { out?: string; image?: string } = {}): string {
  const input = replayInput(prompt);
  write(join(cwd, input.out_path as string), files.out ?? "**DESTAQUE 1 | X**\n\ntexto\n");
  const image = files.image ?? "prompt de imagem";
  if (image) write(join(cwd, input.image_prompt_out_path as string), image);
  return OK;
}

function withEdition(fn: (root: string, dir: string) => void): void {
  withRoot((root) => {
    writeContext(root);
    const dir = writeEdition(root, "261210");
    writeManifest(dir, URLS.map((url, i) => [i + 1, url, text(`fonte-${i}`)]));
    fn(root, dir);
  });
}

/** Ordem diferente do approved: o rótulo tem de casar pela URL, não pela posição. */
const REVIEWED = [
  "**DESTAQUE 1 | 📈 MERCADO**",
  "",
  `**[Publicado do dois](${URLS[1]})**`,
  "",
  "Corpo que só o harness pode ler.",
  "",
  "**DESTAQUE 2 | 🇧🇷 BRASIL**",
  "",
  `**[Publicado do um](${URLS[0]})**  `,
  "",
  "Outro corpo.",
].join("\n");

const triggering = [
  { agent: "writer-destaque" as const, verdict: { agent: "writer-destaque" as const, bodyChanged: true, modelChanged: false, triggers: true, reason: "r" } },
];

describe("ferramentas do replay (#17360)", () => {
  it("lê tools: do frontmatter dos agents reais e passa ao CLI por lado, sem MCP", () => {
    const repo = join(import.meta.dirname, "..");
    for (const agent of ["writer-destaque", "social-writer"] as const) {
      assert.deepEqual(readAgentModelSpecFromDisk(repo, agent).tools, TOOLS);
    }
    withEdition((root) => {
      const seen: unknown[] = [];
      evaluate(
        root,
        "writer-destaque",
        (prompt, cwd, opts) => {
          seen.push([opts.tools, opts.strictMcpConfig]);
          return produce(prompt, cwd);
        },
        { readAgentModelSpecAtGitRefFn: () => ({ model: "m", tools: ["Read"] }), arms: [{ model: "b" }] },
      );
      // baseline (ref), candidato (disco), braço (ferramentas do candidato)
      assert.deepEqual(seen, [[["Read"], true], [TOOLS, true], [TOOLS, true]]);
    });
  });

  it("frontmatter sem tools: é erro, nunca liberação total", () => {
    withEdition((root) => {
      let calls = 0;
      assert.throws(
        () =>
          evaluate(root, "writer-destaque", () => (calls++, OK), {
            readAgentModelSpecFromDiskFn: () => ({ model: "m" }),
            readAgentModelSpecAtGitRefFn: () => ({ model: "m" }),
          }),
        /sem `tools:`/,
      );
      assert.equal(calls, 0);
    });
  });
});

describe("payload igual ao da produção (#17360)", () => {
  it("article inteiro, source_url, rótulo publicado casado pela URL e pesquisa do YouTube", () => {
    withEdition((root, dir) => {
      const approved = JSON.parse(readFileSync(join(dir, "_internal", "01-approved.json"), "utf8"));
      approved.highlights[0].article.published_at = "2026-12-09";
      write(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved));
      write(join(dir, "02-reviewed.md"), REVIEWED);
      write(join(dir, "_internal", "youtube-title-research.json"), JSON.stringify({ status: "ok", d1: { url: URLS[0] }, videos: [] }));
      let calls = 0;
      const report = evaluate(root, "writer-destaque", (prompt, cwd) => {
        calls++;
        const input = replayInput(prompt);
        assert.equal((input.destaque as Record<string, unknown>).published_at, "2026-12-09");
        assert.equal(input.source_url, URLS[0]);
        assert.equal(input.category_label, "BRASIL");
        assert.equal(input.youtube_title_research_path, "_internal/youtube-title-research.json");
        assert.ok(existsSync(join(cwd, input.youtube_title_research_path as string)));
        assert.ok(!existsSync(join(cwd, "02-reviewed.md")));
        assert.doesNotMatch(prompt, /Publicado do|só o harness/);
        return produce(prompt, cwd);
      });
      // asserção que lança dentro do mock vira "não executado"
      assert.deepEqual([calls, report.summary?.not_executed], [2, 0]);
    });
  });

  it("sem rótulo publicado e com d1.url de outra história: omite e avisa", () => {
    withEdition((root, dir) => {
      write(join(dir, "_internal", "youtube-title-research.json"), JSON.stringify({ status: "ok", d1: { url: URLS[2] } }));
      const report = evaluate(root, "writer-destaque", (prompt, cwd) => {
        assert.equal(replayInput(prompt).youtube_title_research_path, undefined);
        assert.equal(replayInput(prompt).category_label, "NOTÍCIAS");
        return produce(prompt, cwd);
      });
      assert.equal(report.summary?.not_executed, 0);
      const notes = report.editions[0].context_notes.join("\n");
      assert.match(notes, /category_label: rótulo publicado não encontrado/);
      assert.match(notes, /youtube_title_research_path omitido \(d1\.url não casa/);
    });
  });

  it("02-reviewed ausente na cópia de --editions-dir sai de data/editions", () => {
    withEdition((root, dir) => {
      const copy = join(root, "copia", "261210");
      cpSync(dir, copy, { recursive: true });
      write(join(dir, "02-reviewed.md"), REVIEWED);
      const labels: unknown[] = [];
      evaluate(
        root,
        "writer-destaque",
        (prompt, cwd) => {
          labels.push(replayInput(prompt).category_label);
          return produce(prompt, cwd);
        },
        { editionsRootDir: join(root, "copia") },
      );
      assert.deepEqual(labels, ["BRASIL", "BRASIL"]);
    });
  });

  it("social-writer recebe use_melhor_post_path e a fonte um", () => {
    withEdition((root, dir) => {
      write(
        join(dir, "_internal", "use-melhor-post.json"),
        JSON.stringify({ enabled: true, item: { source_text_path: "_internal/use-melhor-source.txt" } }),
      );
      write(join(dir, "_internal", "use-melhor-source.txt"), text("um"));
      const report = evaluate(root, "social-writer", (prompt, cwd) => {
        const input = replayInput(prompt);
        assert.equal(input.use_melhor_post_path, "_internal/use-melhor-post.json");
        assert.equal((input.source_text_paths as Record<string, string>).um, "_internal/use-melhor-source.txt");
        assert.equal(input.approved_json_path, "_internal/01-approved-capped.json");
        assert.ok(existsSync(join(cwd, "_internal", "use-melhor-source.txt")));
        return OK;
      });
      assert.equal(report.summary?.not_executed, 0);
    });
  });
});

describe("erro do CLI (#17360)", () => {
  // Forma do envelope: https://code.claude.com/docs/en/headless#get-structured-output
  // ("If an API error such as a failed sign-in or a rate limit ends the run, is_error
  // is true. The subtype field is still success."). `error_max_turns`: #8405, em
  // claude-cli-subprocess.ts.
  const cliError = (maxTurnsExhausted: boolean): ClaudeCliError =>
    new ClaudeCliError(maxTurnsExhausted ? "max-turns esgotado" : "claude CLI falhou (status 1)", {
      status: 1,
      stdout: "",
      stderr: maxTurnsExhausted ? "" : "limite de uso",
      command: "claude",
      maxTurnsExhausted,
    });

  it("max-turns é falha do lado; o resto é não executado; a rodada continua e grava o parcial", () => {
    withEdition((root, dir) => {
      cpSync(dir, join(root, "data", "editions", "261211"), { recursive: true });
      const partials: number[] = [];
      let calls = 0;
      const report = evaluate(
        root,
        "writer-destaque",
        (prompt, cwd) => {
          calls++;
          if (calls === 1) throw cliError(true);
          if (calls === 2) throw cliError(false);
          return produce(prompt, cwd);
        },
        { referenceEditions: ["261210", "261211"], onEdition: (p) => partials.push(p.editions.length) },
      );
      assert.equal(calls, 4);
      assert.deepEqual(partials, [1, 2]);
      const [first] = report.editions;
      assert.equal(first.baseline.outcomes[0].failure?.kind, "max-turns");
      assert.match(first.candidate.outcomes[0].notExecuted ?? "", /limite de uso/);
      assert.equal(first.candidate.outcomes[0].failure, undefined);
      assert.equal(report.summary?.not_executed, 1);
      assert.equal(exitCodeFor(report), 1);
      // a edição com não executado fica fora dos deltas
      assert.equal(report.summary?.comparisons[0].editions, 1);
      const lines = summaryLines(report.summary!).join("\n");
      assert.match(lines, /NÃO EXECUTADO \(candidate\): 1 de 2/);
      assert.match(lines, /sem arquivo gravado \(baseline\): 1 de 2/);
    });
  });
});

describe("material idêntico entre os lados (#17360)", () => {
  it("edição alterada no meio da rodada não chega ao candidato", () => {
    withEdition((root, dir) => {
      const seen: string[] = [];
      evaluate(root, "writer-destaque", (prompt, cwd) => {
        seen.push(readFileSync(join(cwd, replayInput(prompt).source_text_path as string), "utf8"));
        seen.push(readFileSync(join(cwd, "context", "editorial-rules.md"), "utf8"));
        writeManifest(dir, [[1, URLS[0], text("mudou")]]);
        write(join(root, "context", "editorial-rules.md"), "mudou\n");
        return produce(prompt, cwd);
      });
      assert.equal(seen.length, 4);
      assert.equal(seen[2], seen[0]);
      assert.equal(seen[3], seen[1]);
    });
  });
});

describe("resumo por lado (#17360)", () => {
  it("uma linha de deltas para o candidato e uma para cada braço", () => {
    withEdition((root) => {
      const report = evaluate(root, "writer-destaque", (p, c) => produce(p, c), { arms: [{ model: "claude-sonnet-5-6", effort: "medium" }] });
      const lines = summaryLines(report.summary!).join("\n");
      assert.match(lines, /deltas candidato x baseline \(1 edição/);
      assert.match(lines, /deltas claude-sonnet-5-6:medium x baseline \(1 edição/);
    });
  });
});

describe("saída inválida (#17360)", () => {
  const cases: Array<[string, (p: string, c: string) => string, RegExp]> = [
    ["arquivo vazio", (p, c) => produce(p, c, { out: "  \n" }), /arquivo de saída vazio/],
    ["prompt de imagem ausente", (p, c) => produce(p, c, { image: "" }), /02-d1-prompt\.md ausente/],
    ["written: false", (p, c) => (produce(p, c), realResult(false, "Nenhum arquivo gravado: o destaque não tem base factual.")), /written: false/],
  ];
  for (const [name, call, reason] of cases) {
    it(name, () => {
      withEdition((root) => {
        const report = evaluate(root, "writer-destaque", call);
        const [o] = report.editions[0].candidate.outcomes;
        assert.equal(o.failure?.kind, "invalid-output");
        assert.match(o.failure!.reason, reason);
        assert.ok(o.verdicts.every((v) => !v.evaluable));
        assert.match(summaryLines(report.summary!).join("\n"), /saída inválida \(candidate\): 1 de 1/);
      });
    });
  }
});

describe("título publicado no material (#17360)", () => {
  // Caso real da 261224: o título publicado está em context/editorial-rules.md.
  const title = "Agentes da Anthropic poderiam sabotá-la sem ser pegos";
  const reviewed = `**DESTAQUE 1 | 🛡️ SEGURANÇA**\n\n**[${title}](${URLS[0]})**\n\nCorpo.\n`;

  it("no contexto copiado ou no corpo do agent: não comparável, com o motivo", () => {
    withEdition((root, dir) => {
      write(join(dir, "02-reviewed.md"), reviewed);
      write(join(root, "context", "editorial-rules.md"), `  | Teste burla a vigilância | ${title} |\n`);
      const report = evaluate(root, "writer-destaque", (p, c) => produce(p, c), { readAgentBodyFromDiskFn: () => `ex: ${title}` });
      assert.equal(report.editions[0].comparable, false);
      assert.deepEqual(
        report.editions[0].missing.map((m) => [m.kind, m.what]),
        [
          ["leak", "context/editorial-rules.md"],
          ["leak", ".claude/agents/writer-destaque.md"],
        ],
      );
    });
  });
});

describe("selo agent-eval:passed (#17360)", () => {
  // Endpoints e status das labels: https://docs.github.com/en/rest/issues/labels
  // (DELETE responde 200; 404 se a label não está na issue).
  /** `deleteStatus` != 0 simula a remoção recusada: a label continua lá. */
  function fakeRunner(
    calls: string[],
    deleteStatus = 0,
    opts: { absent?: boolean; readFails?: boolean; deleteKeeps?: boolean; deletedElsewhere?: boolean } = {},
  ) {
    let labeled = !opts.absent;
    return (_cmd: string, args: string[]) => {
      calls.push(args.join(" "));
      if (args.includes("DELETE")) {
        if (opts.deletedElsewhere) {
          labeled = false;
          return { status: 1, stdout: "", stderr: "gh: Label does not exist (HTTP 404)" };
        }
        if (deleteStatus === 0 && !opts.deleteKeeps) labeled = false;
        return { status: deleteStatus, stdout: "", stderr: deleteStatus ? "HTTP 500" : "" };
      }
      if (opts.readFails && args[0] === "api" && !args.includes("POST")) {
        return { status: 1, stdout: "", stderr: "HTTP 502" };
      }
      if (args.includes("POST")) labeled = true;
      return { status: 0, stdout: labeled ? "agent-eval:passed\n" : "", stderr: "" };
    };
  }

  it("sem edição comparável com saída nos dois lados: publica sem a label", () => {
    withEdition((root) => {
      // candidato nunca grava
      let calls = 0;
      const report = evaluate(root, "writer-destaque", (p, c) => (++calls === 1 ? produce(p, c) : OK));
      const problems = agentEvalGateProblems(triggering, { "writer-destaque": report });
      assert.equal(problems.length, 1);
      const reportPath = join(root, "pr-1.md");
      write(reportPath, "relatório");
      const gh: string[] = [];
      assert.deepEqual(publishAgentEvalResult({ prNumber: "1", reportPath, problems, runner: fakeRunner(gh) }), { labeled: false });
      assert.match(gh[1], /-X DELETE .*labels\/agent-eval%3Apassed/);
      assert.match(gh.at(-1)!, /^pr comment 1/);
      assert.ok(!gh.some((c) => c.includes("POST")));
      assert.throws(
        () => publishAgentEvalResult({ prNumber: "1", reportPath, problems, runner: fakeRunner([], 1) }),
        /continua na PR #1.*HTTP 500/,
      );
    });
  });

  it("remoção: label ausente, leitura falhando, DELETE sem efeito e 404 concorrente", () => {
    const gh: string[] = [];
    removeLabelIfPresent("1", "agent-eval:passed", fakeRunner(gh, 0, { absent: true }));
    assert.ok(!gh.some((c) => c.includes("DELETE")));
    assert.throws(() => removeLabelIfPresent("1", "agent-eval:passed", fakeRunner([], 0, { readFails: true })), /não li as labels.*HTTP 502/);
    assert.throws(() => removeLabelIfPresent("1", "agent-eval:passed", fakeRunner([], 0, { deleteKeeps: true })), /continua na PR #1/);
    const race: string[] = [];
    removeLabelIfPresent("1", "agent-eval:passed", fakeRunner(race, 0, { deletedElsewhere: true }));
    assert.equal(race.length, 3); // leitura, DELETE, releitura
  });

  it("falha ao remover a label: o comentário é postado antes do erro", () => {
    withRoot((root) => {
      const reportPath = join(root, "pr-1.md");
      write(reportPath, "relatório");
      const gh: string[] = [];
      assert.throws(
        () => publishAgentEvalResult({ prNumber: "1", reportPath, problems: ["x"], runner: fakeRunner(gh, 1) }),
        /continua na PR #1/,
      );
      assert.match(gh.at(-1)!, /^pr comment 1/);
    });
  });

  it("remoção e comentário falhando: o erro leva os dois", () => {
    withRoot((root) => {
      const reportPath = join(root, "pr-1.md");
      write(reportPath, "relatório");
      const runner = () => ({ status: 1, stdout: "", stderr: "HTTP 502" });
      assert.throws(
        () => publishAgentEvalResult({ prNumber: "1", reportPath, problems: ["x"], runner }),
        (err: Error) => /não li as labels.*HTTP 502/.test(err.message) && /gh pr comment 1 falhou: HTTP 502/.test(err.message),
      );
    });
  });

  it("com medição nos dois lados aplica a label; comentário acima do teto é cortado", () => {
    withEdition((root) => {
      const report = evaluate(root, "writer-destaque", (p, c) => produce(p, c));
      assert.deepEqual(agentEvalGateProblems(triggering, { "writer-destaque": report }), []);
      assert.equal(agentEvalGateProblems(triggering, {}).length, 1);
      const reportPath = join(root, "pr-1.md");
      write(reportPath, "x".repeat(70_000));
      const gh: string[] = [];
      assert.deepEqual(publishAgentEvalResult({ prNumber: "1", reportPath, problems: [], runner: fakeRunner(gh) }), { labeled: true });
      assert.match(gh.at(-1)!, /pr-1\.comment\.md$/);
      assert.ok(readFileSync(join(root, "pr-1.comment.md"), "utf8").length <= 65_536);
    });
  });
});

describe("faltas que antes saíam caladas (#17360)", () => {
  it("fonte do history[] do registro", () => {
    withRoot((root) => {
      const dir = writeEdition(root, "261210");
      writeInputs(dir, [[1, URLS[0], text("antiga")]]);
      const path = join(dir, "_internal", "02-writer-inputs.json");
      const old = JSON.parse(readFileSync(path, "utf8"));
      write(path, JSON.stringify({ schema_version: 1, destaques: [], history: [old] }));
      const found = findSourceText(dir, URLS[0]);
      assert.ok(found.ok);
      assert.equal(found.text.toString(), text("antiga"));
    });
  });

  it("fonte bloqueada dá o motivo, entrada null não derruba, approved sem destaques não é comparável", () => {
    withRoot((root) => {
      writeContext(root);
      const dir = writeEdition(root, "261210");
      write(
        join(dir, "_internal", "fact-check-sources", "manifest.json"),
        JSON.stringify([null, { destaque: 1, url: URLS[0], status: "blocked", erro: "403" }]),
      );
      const found = findSourceText(dir, URLS[0]);
      assert.ok(!found.ok);
      assert.match(found.reason, /blocked \(403\)/);
      write(join(dir, "_internal", "01-approved.json"), JSON.stringify({ highlights: [] }));
      assert.equal(evaluate(root, "social-writer", () => OK).editions[0].comparable, false);
    });
  });
});

describe("achados do 2º review (#17360)", () => {
  const title = "Agentes da Anthropic poderiam sabotá-la sem ser pegos";
  const reviewed = `**DESTAQUE 1 | 🛡️ SEGURANÇA**\n\n**[${title}](${URLS[0]})**\n\nCorpo.\n`;
  const setD1 = (dir: string, file: string, article: Record<string, unknown>): void => {
    const highlights = URLS.map((url, i) => ({ article: { url, title: `Título ${i + 1}`, ...(i === 0 ? article : {}) } }));
    write(join(dir, "_internal", file), JSON.stringify({ highlights }));
  };
  const comparable = (approved: Record<string, unknown>, gate1?: Record<string, unknown>): boolean => {
    let out = false;
    withEdition((root, dir) => {
      write(join(dir, "02-reviewed.md"), reviewed);
      setD1(dir, "01-approved.json", approved);
      if (gate1) setD1(dir, "01-approved.gate1.json", gate1);
      out = evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions[0].comparable;
    });
    return out;
  };

  it("título publicado no payload: title_options (261111) ou title mudado desde o gate 1", () => {
    assert.equal(comparable({ title, title_options: [title] }), false);
    assert.equal(comparable({ title }, { title: "Manchete original" }), false);
    assert.equal(comparable({ title }, { title }), true);
    assert.equal(comparable({ title }), true);
  });

  it("variação de acento, aspas e pontuação não esconde o título", () => {
    withEdition((root, dir) => {
      write(join(dir, "02-reviewed.md"), reviewed);
      write(join(root, "context", "editorial-rules.md"), 'ex: "Agentes da Anthropic poderiam sabota-la, sem ser pegos!"\n');
      assert.equal(evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions[0].comparable, false);
    });
  });

  it("destaque sai do approved com caps, como na produção", () => {
    withEdition((root, dir) => {
      const path = join(dir, "_internal", "01-approved.json");
      const approved = JSON.parse(readFileSync(path, "utf8"));
      // espelho do mesmo anúncio, que o caps tira do `cluster_sources` (#9384)
      approved.highlights[0].article.cluster_sources = [{ url: "https://y.com/espelho", title: "Título 1" }];
      write(path, JSON.stringify(approved));
      const report = evaluate(root, "writer-destaque", (p, c) => {
        assert.equal((replayInput(p).destaque as Record<string, unknown>).cluster_sources, undefined);
        return produce(p, c);
      });
      assert.equal(report.summary?.not_executed, 0);
    });
  });

  it("is_error com saída 0 é não executado; a causa vem antes do comando no motivo", () => {
    withEdition((root) => {
      const envelope = JSON.stringify({ is_error: true, subtype: "success", result: "Claude usage limit reached" });
      let calls = 0;
      const report = evaluate(root, "writer-destaque", (p, c) => {
        if (++calls === 1) return envelope;
        throw new ClaudeCliError(`claude CLI falhou (status 1): ${"x".repeat(800)}`, {
          status: 1,
          stdout: envelope,
          stderr: "",
          command: "claude",
          maxTurnsExhausted: false,
        });
      });
      const [edition] = report.editions;
      assert.equal(report.summary?.not_executed, 2);
      assert.equal(edition.baseline.outcomes[0].failure, undefined);
      assert.match(collectSideFailures(edition.candidate)[0], /usage limit reached/);
      assert.deepEqual(edition.deltas, []);
    });
  });

  it("1 de 2 repetições não executada só no candidato: nenhum delta", () => {
    withEdition((root) => {
      let calls = 0;
      const report = evaluate(
        root,
        "writer-destaque",
        (p, c) => {
          if (++calls === 4) throw new Error("rede");
          return produce(p, c);
        },
        { repetitions: 2 },
      );
      assert.equal(report.summary?.not_executed, 1);
      assert.equal(report.editions[0].baseline.outcomes.filter((o) => o.notExecuted).length, 0);
      assert.deepEqual(report.editions[0].deltas, []);
    });
  });

  it("is_error sem result: o motivo leva errors[] e o stderr", () => {
    withEdition((root) => {
      // `errors[]`: https://code.claude.com/docs/en/agent-sdk/typescript#sdkresultmessage
      const stdout = JSON.stringify({ is_error: true, subtype: "error_during_execution", errors: ["API 529", "sem retry"] });
      const report = evaluate(root, "writer-destaque", () => {
        throw new ClaudeCliError("claude CLI falhou (status 1)", {
          status: 1,
          stdout,
          stderr: "proxy caiu",
          command: "claude",
          maxTurnsExhausted: false,
        });
      });
      assert.match(report.editions[0].candidate.outcomes[0].notExecuted!, /API 529; sem retry \| stderr: proxy caiu/);
    });
  });

  it("writer-destaque: título publicado de outro destaque no material não descarta a edição", () => {
    withEdition((root, dir) => {
      const other = "Outra manchete publicada no segundo destaque";
      write(join(dir, "02-reviewed.md"), `${reviewed}\n**DESTAQUE 2 | 🚀 LANÇAMENTO**\n\n**[${other}](${URLS[1]})**\n\nCorpo.\n`);
      write(join(root, "context", "editorial-rules.md"), `ex: ${other}\n`);
      assert.equal(evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions[0].comparable, true);
      assert.equal(evaluate(root, "social-writer", () => OK).editions[0].comparable, false);
    });
  });

  it("writer-destaque: URL do D1 trocada com o título publicado no material: não comparável", () => {
    withEdition((root, dir) => {
      write(join(dir, "02-reviewed.md"), reviewed.replace(URLS[0], "https://y.com/trocada"));
      write(join(root, "context", "editorial-rules.md"), `ex: ${title}\n`);
      assert.equal(evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions[0].comparable, false);
    });
  });

  it("writer-destaque: D1 casa e o D2 teve a URL trocada: o título do D2 não descarta", () => {
    withEdition((root, dir) => {
      const other = "Outra manchete publicada no segundo destaque";
      write(join(dir, "02-reviewed.md"), `${reviewed}\n**DESTAQUE 2 | 🚀 LANÇAMENTO**\n\n**[${other}](https://y.com/trocada)**\n\nCorpo.\n`);
      write(join(root, "context", "editorial-rules.md"), `ex: ${other}\n`);
      assert.equal(evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions[0].comparable, true);
    });
  });

  it("URL fora do gate 1, ou gate 1 ilegível: segue com nota", () => {
    const editionWith = (gate1: string): string => {
      let out = "";
      withEdition((root, dir) => {
        write(join(dir, "02-reviewed.md"), reviewed);
        setD1(dir, "01-approved.json", { title });
        write(join(dir, "_internal", "01-approved.gate1.json"), gate1);
        const [edition] = evaluate(root, "writer-destaque", (p, c) => produce(p, c)).editions;
        assert.equal(edition.comparable, true);
        out = JSON.stringify(edition);
      });
      return out;
    };
    const elsewhere = JSON.stringify({ highlights: [{ article: { url: "https://y.com/fora", title: "Outra" } }] });
    assert.match(editionWith(elsewhere), /URL do destaque fora do 01-approved\.gate1\.json/);
    assert.match(editionWith("{quebrado"), /01-approved\.gate1\.json ilegível/);
  });

  it("baseline só precisa ter executado, e braço não bloqueia o selo", () => {
    withEdition((root) => {
      let calls = 0;
      const report = evaluate(
        root,
        "writer-destaque",
        (p, c) => {
          calls++;
          if (calls === 3) throw new Error("rede");
          return calls === 1 ? OK : produce(p, c);
        },
        { arms: [{ model: "b" }] },
      );
      assert.equal(report.editions[0].baseline.outcomes[0].failure?.kind, "no-file");
      assert.deepEqual(agentEvalGateProblems(triggering, { "writer-destaque": report }), []);
    });
  });

  it("diretório de trabalho não diz o lado", () => {
    withEdition((root) => {
      const cwds: string[] = [];
      const report = evaluate(
        root,
        "writer-destaque",
        (p, c) => {
          cwds.push(basename(c));
          assert.doesNotMatch(readFileSync(join(c, "_internal", "replay-manifest.json"), "utf8"), /baseline|candidate|arm/);
          return produce(p, c);
        },
        { arms: [{ model: "b" }] },
      );
      assert.deepEqual(cwds, ["a", "b", "c"].map((s) => `replay-writer-destaque-261210-${s}`));
      assert.equal(report.summary?.not_executed, 0);
    });
  });

  it("nenhuma edição comparável sai com código diferente de 0", () => {
    withEdition((root) => {
      rmSync(join(root, "context", "audience-profile.md"));
      assert.equal(exitCodeFor(evaluate(root, "writer-destaque", (p, c) => produce(p, c))), 1);
    });
  });
});
