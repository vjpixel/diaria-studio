/**
 * test/stage-1-run.test.ts (#5415, incremento 3/3)
 *
 * Cobre `scripts/stage-1-run.ts` — o orquestrador determinístico do GLUE do
 * Stage 1 (Pesquisa) do orchestrator diar.ia.br, dividido em 5 fases. Mesmo
 * padrão de `test/stage-0-run.test.ts`/`test/stage-3-run.test.ts`: `exec`/
 * `spawnDetached` são fakes injetados (nenhum spawn real, nenhuma rede real,
 * nenhum `data/` real tocado) — fases com I/O intenso de arquivo usam um
 * diretório temporário real (`mkdtempSync`) em vez de mockar `readFile`/
 * `writeFile` linha a linha, mesmo padrão do bloco "0h.2" de
 * `test/stage-0-run.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync as nodeMkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync as nodeExistsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  runStage1,
  parseStage1RunArgs,
  editionIsoFromAammdd,
  isoDateOnly,
  subtractDaysIso,
  computePrevEditionFromPastRaw,
  mergeJsonArrays,
  applyLinkVerifyAnnotations,
  promoteRunnersUpToSix,
  computeMinSectionWarnings,
  assembleFinalCategorized,
  parseStepJson,
  formatHighlightSourceNotes,
  formatOfficialSwapNotes,
  Stage1Abort,
  type Stage1RunDeps,
  type ExecFn,
  type SpawnDetachedFn,
  type StepResult,
  stage1ValidatorWarningLines,
} from "../scripts/stage-1-run.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function ok(stdout = "{}"): StepResult {
  return { code: 0, stdout, stderr: "" };
}
function fail(code = 1, stderr = "erro"): StepResult {
  return { code, stdout: "", stderr };
}

/** Fake exec dispatcher — casa pelo NOME DO ARQUIVO (basename), como
 * stage-0-run.test.ts/stage-3-run.test.ts. Handlers recebem `args` inteiro
 * pra poder branchar por subcomando (ex: pipeline-sentinel.ts
 * assert-marker vs write). Handlers ausentes caem no default (sucesso, `{}`). */
function makeFakeExec(handlers: Record<string, (args: string[]) => StepResult> = {}) {
  const calls: Array<{ script: string; args: string[] }> = [];
  const exec: ExecFn = (script, args) => {
    calls.push({ script, args });
    const base = script.split("/").pop() ?? script;
    const handler = handlers[base];
    return handler ? handler(args) : ok("{}");
  };
  return { exec, calls };
}

function noopSpawnDetached(): { spawnDetached: SpawnDetachedFn; calls: Array<{ script: string; args: string[] }> } {
  const calls: Array<{ script: string; args: string[] }> = [];
  return {
    spawnDetached: (script, args) => {
      calls.push({ script, args });
    },
    calls,
  };
}

function baseDeps(overrides: Partial<Stage1RunDeps> = {}): Stage1RunDeps {
  const { exec } = makeFakeExec();
  const { spawnDetached } = noopSpawnDetached();
  return {
    rootDir: "/fake-root",
    now: () => new Date("2026-04-23T08:00:00Z"),
    exec,
    spawnDetached,
    existsSync: () => false,
    mkdirSync: () => {},
    readFile: (p) => {
      throw new Error(`readFile não mockado: ${p}`);
    },
    writeFile: () => {},
    renameFile: () => {},
    hasEnv: () => undefined,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// parseStepJson (sanity — implementação idêntica aos outros runners)
// ---------------------------------------------------------------------------

describe("parseStepJson", () => {
  it("parseia JSON puro", () => {
    assert.deepEqual(parseStepJson('{"a":1}'), { a: 1 });
  });
  it("stdout vazio -> undefined", () => {
    assert.equal(parseStepJson(""), undefined);
  });
  it("array puro", () => {
    assert.deepEqual(parseStepJson("[1,2,3]"), [1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Datas (mesmos helpers de stage-0-run.ts, duplicados aqui — sanity)
// ---------------------------------------------------------------------------

describe("editionIsoFromAammdd / isoDateOnly / subtractDaysIso", () => {
  it("editionIsoFromAammdd converte AAMMDD -> YYYY-MM-DD", () => {
    assert.equal(editionIsoFromAammdd("260423"), "2026-04-23");
  });
  it("editionIsoFromAammdd rejeita formato inválido", () => {
    assert.throws(() => editionIsoFromAammdd("abc"), Stage1Abort);
  });
  it("isoDateOnly extrai a data", () => {
    assert.equal(isoDateOnly(new Date("2026-04-23T08:00:00Z")), "2026-04-23");
  });
  it("subtractDaysIso subtrai dias em UTC", () => {
    assert.equal(subtractDaysIso("2026-04-23", 4), "2026-04-19");
  });
});

// ---------------------------------------------------------------------------
// computePrevEditionFromPastRaw (§1c)
// ---------------------------------------------------------------------------

describe("computePrevEditionFromPastRaw", () => {
  it("extrai AAMMDD do primeiro item", () => {
    const raw = JSON.stringify([{ published_at: "2026-04-22T10:00:00Z" }]);
    assert.equal(computePrevEditionFromPastRaw(raw), "260422");
  });
  it("array vazio -> null", () => {
    assert.equal(computePrevEditionFromPastRaw("[]"), null);
  });
  it("JSON inválido -> null, nunca lança", () => {
    assert.equal(computePrevEditionFromPastRaw("{not json"), null);
  });
  it("published_at ausente -> null", () => {
    assert.equal(computePrevEditionFromPastRaw(JSON.stringify([{}])), null);
  });
  it("published_at inválido -> null", () => {
    assert.equal(computePrevEditionFromPastRaw(JSON.stringify([{ published_at: "not-a-date" }])), null);
  });
  it("não-array -> null", () => {
    assert.equal(computePrevEditionFromPastRaw(JSON.stringify({ foo: "bar" })), null);
  });
});

// ---------------------------------------------------------------------------
// mergeJsonArrays (§1f Path A merge)
// ---------------------------------------------------------------------------

describe("mergeJsonArrays", () => {
  it("concatena dois arrays", () => {
    assert.deepEqual(mergeJsonArrays([1, 2], [3, 4]), [1, 2, 3, 4]);
  });
  it("trata não-array como vazio", () => {
    assert.deepEqual(mergeJsonArrays(null, [1]), [1]);
    assert.deepEqual(mergeJsonArrays([1], undefined), [1]);
  });
});

// ---------------------------------------------------------------------------
// applyLinkVerifyAnnotations (§1i)
// ---------------------------------------------------------------------------

describe("applyLinkVerifyAnnotations", () => {
  it("artigo sem verdict correspondente passa intacto", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], []);
    assert.equal(out.length, 1);
    assert.equal(out[0].url, "https://a.com");
  });

  it("#12537: paywall não-inbox fica só como candidato a destaque (highlight_only)", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "paywall" }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].highlight_only, true);
  });

  it("remove artigo não-inbox com verdict blocked", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "blocked" }]);
    assert.equal(out.length, 0);
  });

  it("remove artigo não-inbox com verdict aggregator sem resolvedFrom", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "aggregator" }]);
    assert.equal(out.length, 0);
  });

  it("MANTÉM aggregator COM resolvedFrom (expandido) e troca a URL", () => {
    const out = applyLinkVerifyAnnotations(
      [{ url: "https://agg.com" }],
      [{ url: "https://agg.com", verdict: "aggregator", resolvedFrom: "https://agg.com", finalUrl: "https://real.com" }],
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].url, "https://real.com");
    assert.equal(out[0].resolvedFrom, "https://agg.com");
  });

  it("editor_submitted NUNCA é removido por verdict de acessibilidade — só anotado (#778)", () => {
    const out = applyLinkVerifyAnnotations(
      [{ url: "https://a.com", flag: "editor_submitted" }],
      [{ url: "https://a.com", verdict: "paywall" }],
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].verify_verdict, "paywall");
  });

  it("source: inbox também é isento da remoção", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com", source: "inbox" }], [{ url: "https://a.com", verdict: "blocked" }]);
    assert.equal(out.length, 1);
  });

  it("verdict anti_bot -> access_uncertain: true, mantido", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "anti_bot" }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].access_uncertain, true);
  });

  it("verdict uncertain -> date_unverified: true, mantido", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "uncertain" }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].date_unverified, true);
  });

  it("verdict accessible -> só anota verify_verdict, mantido", () => {
    const out = applyLinkVerifyAnnotations([{ url: "https://a.com" }], [{ url: "https://a.com", verdict: "accessible" }]);
    assert.equal(out.length, 1);
    assert.equal(out[0].verify_verdict, "accessible");
  });
});

// ---------------------------------------------------------------------------
// promoteRunnersUpToSix (§1r)
// ---------------------------------------------------------------------------

describe("promoteRunnersUpToSix", () => {
  it("já tem 6 highlights -> no-op", () => {
    const highlights = Array.from({ length: 6 }, (_, i) => ({ score: i }));
    const r = promoteRunnersUpToSix({ highlights, runners_up: [{ score: 99 }] });
    assert.equal(r.promoted, 0);
    assert.equal(r.highlights.length, 6);
    assert.equal(r.runnersUp.length, 1);
  });

  it("promove do runners_up (ordenado por score desc) até completar 6", () => {
    const highlights = [{ score: 90 }, { score: 80 }];
    const runnersUp = [{ score: 50 }, { score: 70 }, { score: 60 }];
    const r = promoteRunnersUpToSix({ highlights, runners_up: runnersUp });
    assert.equal(r.promoted, 3);
    assert.equal(r.highlights.length, 5);
    assert.deepEqual(
      r.highlights.map((h) => h.score),
      [90, 80, 70, 60, 50],
    );
    assert.equal(r.runnersUp.length, 0);
  });

  it("renumera rank 1..N após promoção", () => {
    const r = promoteRunnersUpToSix({ highlights: [{ score: 90 }], runners_up: [{ score: 50 }] });
    assert.deepEqual(
      r.highlights.map((h) => h.rank),
      [1, 2],
    );
  });

  it("runners_up insuficiente -> promove o que houver, sem lançar", () => {
    const r = promoteRunnersUpToSix({ highlights: [{ score: 90 }], runners_up: [] });
    assert.equal(r.promoted, 0);
    assert.equal(r.highlights.length, 1);
  });

  it("highlights/runners_up ausentes -> trata como []", () => {
    const r = promoteRunnersUpToSix({});
    assert.equal(r.promoted, 0);
    assert.deepEqual(r.highlights, []);
  });
});

// ---------------------------------------------------------------------------
// computeMinSectionWarnings (§1t)
// ---------------------------------------------------------------------------

describe("computeMinSectionWarnings", () => {
  it("todos os mínimos cumpridos -> sem warnings", () => {
    const warnings = computeMinSectionWarnings({
      lancamento: [1, 2, 3],
      radar: Array(8).fill(0),
      use_melhor: [1, 2, 3],
    });
    assert.deepEqual(warnings, []);
  });

  it("lancamento abaixo do mínimo -> warning", () => {
    const warnings = computeMinSectionWarnings({ lancamento: [1], radar: Array(8).fill(0), use_melhor: [1, 2, 3] });
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes("lançamento"));
  });

  it("radar abaixo do mínimo -> warning", () => {
    const warnings = computeMinSectionWarnings({ lancamento: [1, 2, 3], radar: [1], use_melhor: [1, 2, 3] });
    assert.ok(warnings.some((w) => w.includes("RADAR")));
  });

  it("buckets ausentes -> tratados como 0, todos os 3 warnings", () => {
    const warnings = computeMinSectionWarnings({});
    assert.equal(warnings.length, 3);
  });
});

// ---------------------------------------------------------------------------
// assembleFinalCategorized (§1u)
// ---------------------------------------------------------------------------

describe("assembleFinalCategorized", () => {
  it("remove o campo verifier de cada artigo", () => {
    const out = assembleFinalCategorized({
      highlights: [{ url: "https://a.com", verifier: { note: "x" } }],
      radar: [{ url: "https://b.com", verifier: "y" }],
    });
    assert.deepEqual(out.highlights, [{ url: "https://a.com" }]);
    assert.deepEqual(out.radar, [{ url: "https://b.com" }]);
  });

  it("buckets ausentes viram []", () => {
    const out = assembleFinalCategorized({});
    assert.deepEqual(out, { highlights: [], runners_up: [], lancamento: [], radar: [], use_melhor: [], video: [], clusters: [] });
  });

  it("preserva clusters como veio (sem strip, já que não é artigo)", () => {
    const out = assembleFinalCategorized({ clusters: [{ id: "c1" }] });
    assert.deepEqual(out.clusters, [{ id: "c1" }]);
  });
});

// ---------------------------------------------------------------------------
// parseStage1RunArgs
// ---------------------------------------------------------------------------

describe("parseStage1RunArgs", () => {
  it("--phase obrigatório e validado", () => {
    assert.throws(() => parseStage1RunArgs(["--edition", "260423"]), Stage1Abort);
    assert.throws(() => parseStage1RunArgs(["--phase", "nao-existe", "--edition", "260423"]), Stage1Abort);
  });

  it("--edition obrigatório e validado", () => {
    assert.throws(() => parseStage1RunArgs(["--phase", "pre-research"]), Stage1Abort);
    assert.throws(() => parseStage1RunArgs(["--phase", "pre-research", "--edition", "abc"]), Stage1Abort);
  });

  it("pre-research: parse básico ok", () => {
    const o = parseStage1RunArgs(["--phase", "pre-research", "--edition", "260423"]);
    assert.equal(o.phase, "pre-research");
    assert.equal(o.edition, "260423");
    assert.equal(o.auto, false);
  });

  it("--window-days inválido -> Stage1Abort", () => {
    assert.throws(() => parseStage1RunArgs(["--phase", "pre-research", "--edition", "260423", "--window-days", "0"]), Stage1Abort);
    assert.throws(() => parseStage1RunArgs(["--phase", "pre-research", "--edition", "260423", "--window-days", "abc"]), Stage1Abort);
  });

  it("post-score exige --chunk-count >= 2", () => {
    assert.throws(() => parseStage1RunArgs(["--phase", "post-score", "--edition", "260423"]), Stage1Abort);
    assert.throws(() => parseStage1RunArgs(["--phase", "post-score", "--edition", "260423", "--chunk-count", "1"]), Stage1Abort);
    const o = parseStage1RunArgs(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"]);
    assert.equal(o.chunkCount, 3);
  });

  it("post-select-render exige --selection-json OU --fallback-scored-json, não ambos, não nenhum", () => {
    assert.throws(() => parseStage1RunArgs(["--phase", "post-select-render", "--edition", "260423"]), Stage1Abort);
    assert.throws(
      () =>
        parseStage1RunArgs([
          "--phase",
          "post-select-render",
          "--edition",
          "260423",
          "--selection-json",
          "a.json",
          "--fallback-scored-json",
          "b.json",
        ]),
      Stage1Abort,
    );
    const o1 = parseStage1RunArgs(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "a.json"]);
    assert.equal(o1.selectionJson, "a.json");
    const o2 = parseStage1RunArgs(["--phase", "post-select-render", "--edition", "260423", "--fallback-scored-json", "b.json"]);
    assert.equal(o2.fallbackScoredJson, "b.json");
  });

  it("post-gate exige --md OU --auto, não ambos, não nenhum", () => {
    assert.throws(() => parseStage1RunArgs(["--phase", "post-gate", "--edition", "260423"]), Stage1Abort);
    assert.throws(() => parseStage1RunArgs(["--phase", "post-gate", "--edition", "260423", "--md", "x.md", "--auto"]), Stage1Abort);
    const o1 = parseStage1RunArgs(["--phase", "post-gate", "--edition", "260423", "--auto"]);
    assert.equal(o1.auto, true);
    const o2 = parseStage1RunArgs(["--phase", "post-gate", "--edition", "260423", "--md", "x.md"]);
    assert.equal(o2.md, "x.md");
  });
});

// ---------------------------------------------------------------------------
// Fixture helper: diretório temporário real (mesmo padrão do bloco "0h.2"
// de test/stage-0-run.test.ts) — usado pelas fases com I/O de arquivo
// intenso (post-research-pre-score, post-select-render, post-gate).
// ---------------------------------------------------------------------------

async function withTmpRoot<T>(prefix: string, fn: (root: string, editionDir: string) => T | Promise<T>): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const editionDir = "data/editions/2604/260423";
  nodeMkdirSync(resolve(root, editionDir, "_internal", "scoring-chunks"), { recursive: true });
  nodeMkdirSync(resolve(root, "data"), { recursive: true });
  try {
    return await fn(root, editionDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function tmpDeps(root: string, editionDir: string, overrides: Partial<Stage1RunDeps> = {}): Partial<Stage1RunDeps> {
  return {
    rootDir: root,
    existsSync: (p) => nodeExistsSync(p),
    mkdirSync: (p) => nodeMkdirSync(p, { recursive: true }),
    readFile: (p) => readFileSync(p, "utf8"),
    writeFile: (p, c) => writeFileSync(p, c, "utf8"),
    renameFile: (from, to) => renameSync(from, to),
    ...overrides,
  };
}

function writeJson(root: string, relPath: string, data: unknown): void {
  const abs = resolve(root, relPath);
  nodeMkdirSync(resolve(abs, ".."), { recursive: true });
  writeFileSync(abs, JSON.stringify(data), "utf8");
}

// ---------------------------------------------------------------------------
// FASE pre-research
// ---------------------------------------------------------------------------

describe("runStage1 --phase pre-research", () => {
  function happyHandlers(overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
    return {
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "inbox-drain.ts": () => ok(JSON.stringify({ new_entries: 0, urls: [], topics: [], skipped: false })),
      "fetch-poll-stats.ts": () => ok("{}"),
      "list-active-sources.ts": () => ok(JSON.stringify([])),
      "fetch-rss-batch.ts": () => ok(JSON.stringify({ articles_total: 0 })),
      "extract-inbox-topics.ts": () => ok(JSON.stringify([])),
      "fetch-websearch-batch.ts": () => ok(JSON.stringify({ ok: true })),
      "eia-dispatch-state.ts": () => ok("{}"),
      "log-event.ts": () => ok("{}"),
      ...overrides,
    };
  }

  it("Path A roda com sucesso -> researchPathA true, pendingAgentDispatch vazio", async () => {
    const deps = baseDeps({
      exec: makeFakeExec(happyHandlers()).exec,
      readFile: (p) => {
        if (p.endsWith("websearch-results.json")) return JSON.stringify([{ source: "a" }]);
        if (p.endsWith("researcher-results.json")) return JSON.stringify([]);
        throw new Error(`readFile não mockado: ${p}`);
      },
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.researchPathA, true);
    assert.equal(result.pendingAgentDispatch.length, 0);
    assert.equal(result.editionDir, "data/editions/2604/260423");
  });

  it("BRAVE_API_KEY ausente (exit 3) -> Path B, pendingAgentDispatch com manifest", async () => {
    const writes: Record<string, string> = {};
    const deps = baseDeps({
      exec: makeFakeExec(
        happyHandlers({
          "fetch-websearch-batch.ts": () => fail(3, "BRAVE_API_KEY ausente"),
          "check-source-blocklist.ts": () => ok(JSON.stringify({ kept: [{ name: "A" }], skipped: [{ name: "B" }] })),
        }),
      ).exec,
      readFile: (p) => {
        if (p.endsWith("inbox-topics.json")) return JSON.stringify(["tópico do editor"]);
        throw new Error(`readFile não mockado: ${p}`);
      },
      writeFile: (p, c) => {
        writes[p] = c;
      },
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.researchPathA, false);
    assert.equal(result.pendingAgentDispatch.length, 1);
    assert.equal(result.pendingAgentDispatch[0].step, "1f-path-b");
    assert.equal(result.pendingAgentDispatch[0].agent, "source-researcher + discovery-searcher");
    assert.ok(result.pendingAgentDispatch[0].manifestPath?.includes("stage-1-path-b-manifest.json"));
    // manifest foi escrito com sourcesKept/discoveryQueriesDeterministic
    const manifestKey = Object.keys(writes).find((k) => k.includes("stage-1-path-b-manifest.json"));
    assert.ok(manifestKey);
    const manifest = JSON.parse(writes[manifestKey as string]);
    assert.deepEqual(manifest.sourcesKept, [{ name: "A" }]);
    assert.ok(manifest.discoveryQueriesDeterministic.includes("tópico do editor"));
  });

  // #5891 (validação ao vivo 260821): mesmo contrato do dedup —
  // check-source-blocklist.ts com `--out` escreve o JSON só no arquivo e
  // deixa stdout vazio. Ler do ARQUIVO; stdout vazio não pode zerar sourcesKept.
  it("check-source-blocklist com --out (stdout vazio) -> sourcesKept lido do arquivo", async () => {
    const writes: Record<string, string> = {};
    const deps = baseDeps({
      exec: makeFakeExec(
        happyHandlers({
          "fetch-websearch-batch.ts": () => fail(3, "BRAVE_API_KEY ausente"),
          "check-source-blocklist.ts": () => ok(""), // contrato real: stdout vazio
        }),
      ).exec,
      existsSync: (p) => p.includes("sources-kept-skipped.json"),
      readFile: (p) => {
        if (p.endsWith("sources-kept-skipped.json")) return JSON.stringify({ kept: [{ name: "A" }], skipped: [{ name: "B" }] });
        if (p.endsWith("inbox-topics.json")) return "[]";
        throw new Error(`readFile não mockado: ${p}`);
      },
      writeFile: (p, c) => {
        writes[p] = c;
      },
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.researchPathA, false);
    assert.equal(result.pendingAgentDispatch.length, 1);
    const manifestKey = Object.keys(writes).find((k) => k.includes("stage-1-path-b-manifest.json"));
    assert.ok(manifestKey);
    const manifest = JSON.parse(writes[manifestKey as string]) as { sourcesKept: unknown[] };
    assert.deepEqual(manifest.sourcesKept, [{ name: "A" }]);
  });

  it("WEBSEARCH_BACKEND=agents força Path B mesmo com key presente (sem chamar fetch-websearch-batch)", async () => {
    const { exec, calls } = makeFakeExec(
      happyHandlers({
        "check-source-blocklist.ts": () => ok(JSON.stringify({ kept: [], skipped: [] })),
      }),
    );
    const deps = baseDeps({
      exec,
      hasEnv: (name) => (name === "WEBSEARCH_BACKEND" ? "agents" : undefined),
      readFile: (p) => {
        if (p.endsWith("inbox-topics.json")) return "[]";
        throw new Error(`readFile não mockado: ${p}`);
      },
      writeFile: () => {},
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.researchPathA, false);
    assert.equal(
      calls.some((c) => c.script.endsWith("fetch-websearch-batch.ts")),
      false,
    );
  });

  it("erro inesperado do Path A (exit != 0,3) -> Stage1Abort, code 1", async () => {
    const deps = baseDeps({
      exec: makeFakeExec(happyHandlers({ "fetch-websearch-batch.ts": () => fail(9, "boom") })).exec,
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 1);
  });

  it("01-eia.md já existe -> não dispatcha eia-compose (resume)", async () => {
    const { spawnDetached, calls: spawnCalls } = noopSpawnDetached();
    const deps = baseDeps({
      exec: makeFakeExec(happyHandlers()).exec,
      spawnDetached,
      existsSync: (p) => p.endsWith("01-eia.md"),
      readFile: (p) => {
        if (p.endsWith("websearch-results.json")) return "[]";
        if (p.endsWith("researcher-results.json")) return "[]";
        throw new Error(`readFile não mockado: ${p}`);
      },
    });
    await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(
      spawnCalls.some((c) => c.script.endsWith("eia-compose.ts")),
      false,
    );
  });

  it("01-eia.md ausente -> dispatcha eia-compose detached + grava eia-dispatch-state", async () => {
    const { spawnDetached, calls: spawnCalls } = noopSpawnDetached();
    const { exec, calls: execCalls } = makeFakeExec(happyHandlers());
    const deps = baseDeps({
      exec,
      spawnDetached,
      existsSync: () => false,
      readFile: (p) => {
        if (p.endsWith("websearch-results.json")) return "[]";
        if (p.endsWith("researcher-results.json")) return "[]";
        throw new Error(`readFile não mockado: ${p}`);
      },
    });
    await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.ok(spawnCalls.some((c) => c.script.endsWith("eia-compose.ts")));
    assert.ok(execCalls.some((c) => c.script.endsWith("eia-dispatch-state.ts")));
  });

  it("inbox-drain skipped -> nunca aborta, apenas nota warn", async () => {
    const deps = baseDeps({
      exec: makeFakeExec(
        happyHandlers({ "inbox-drain.ts": () => ok(JSON.stringify({ skipped: true, reason: "auth_expired" })) }),
      ).exec,
      readFile: (p) => {
        if (p.endsWith("websearch-results.json")) return "[]";
        if (p.endsWith("researcher-results.json")) return "[]";
        throw new Error(`readFile não mockado: ${p}`);
      },
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 0);
    assert.ok(result.notes.some((n) => n.includes("auth_expired")));
  });
});

// ---------------------------------------------------------------------------
// FASE post-research-pre-score
// ---------------------------------------------------------------------------

describe("runStage1 --phase post-research-pre-score", () => {
  function seedFixtures(root: string, editionDir: string): void {
    writeJson(root, `${editionDir}/_internal/researcher-results.json`, []);
    writeJson(root, `${editionDir}/_internal/tmp-articles-raw.json`, [{ url: "https://a.com" }, { url: "https://b.com" }]);
    writeJson(root, `${editionDir}/_internal/link-verify-all.json`, [
      { url: "https://a.com", verdict: "accessible" },
      { url: "https://b.com", verdict: "paywall" },
    ]);
  }

  function happyHandlers(chunkCount: number, overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
    return {
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "record-source-runs.ts": () => ok(JSON.stringify({ summary: { sources_with_consecutive_failures_ge3: [] } })),
      "assemble-research-pool.ts": () => ok("{}"),
      "load-carry-over.ts": () => ok(JSON.stringify({ prev: null })),
      "inject-inbox-urls.ts": () => ok("{}"),
      "validate-stage-1-injection.ts": () => ok("{}"),
      "pipeline-sentinel.ts": (args) => (args[0] === "assert-marker" ? ok("{}") : ok("{}")),
      "verify-accessibility.ts": () => ok("{}"),
      "expand-inbox-aggregators.ts": () => ok("{}"),
      "enrich-inbox-articles.ts": () => ok("{}"),
      "dedup.ts": () => ok(JSON.stringify({ kept: [{ url: "https://a.com" }], editorSubmittedLost: [] })),
      "categorize.ts": () => ok("{}"),
      "enrich-primary-source.ts": () => ok("{}"),
      "verify-summary-integrity.ts": () => ok(JSON.stringify({ ok: true })),
      "check-promoted-dedup.ts": () => ok(JSON.stringify({ demoted: [], checked: 0 })),
      "measure-type-hint-divergence.ts": () => ok("{}"),
      "topic-cluster.ts": () => ok("{}"),
      "filter-date-window.ts": () => ok("{}"),
      "research-review-dates.ts": () => ok(JSON.stringify({ stats: {} })),
      "split-articles-for-scoring.ts": () => ok(JSON.stringify({ chunk_count: chunkCount, chunk_files: [] })),
      "log-event.ts": () => ok("{}"),
      "render-halt-banner.ts": () => ok("HALT BANNER"),
      ...overrides,
    };
  }

  it("caminho chunked: chunk_count > 1 -> pendingAgentDispatch pro scorer-chunk", async () => {
    return withTmpRoot("stage-1-run-p2-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(happyHandlers(3));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.equal(result.needsScorerFallback, false);
        assert.equal(result.chunkCount, 3);
        assert.equal(result.pendingAgentDispatch.length, 1);
        assert.equal(result.pendingAgentDispatch[0].step, "1q.2");
      });
    });
  });

  it("pool pequeno: chunk_count <= 1 -> needsScorerFallback true, pendingAgentDispatch pro scorer", async () => {
    return withTmpRoot("stage-1-run-p2-fb-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(happyHandlers(1));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.equal(result.needsScorerFallback, true);
        assert.equal(result.pendingAgentDispatch[0].step, "1q-fallback");
        assert.equal(result.pendingAgentDispatch[0].agent, "scorer");
      });
    });
  });

  it("#9368 — newsletters capturadas e 0 artigos gravados: linha ❌ no relatório + error no run-log, sem bloquear", async () => {
    return withTmpRoot("stage-1-run-p2-capyield-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      writeJson(root, `${editionDir}/_internal/captured-newsletters.json`, [{ thread_id: "a" }, { thread_id: "b" }]);
      writeJson(root, `${editionDir}/_internal/captured-newsletter-articles.json`, []);
      const { exec, calls } = makeFakeExec(happyHandlers(3));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 0, "guard não bloqueia a etapa");
        assert.ok(result.notes.some((n) => n.startsWith("❌ 1h: 2 ") && n.includes("0 artigos gravados")), JSON.stringify(result.notes));
        const errLog = calls.find((c) => c.script.includes("log-event") && c.args.includes("error") && c.args.some((a) => a.includes("0 artigos gravados")));
        assert.ok(errLog, "esperava log-event error");
      });
    });
  });

  it("#9368 — com artigos de newsletter gravados o guard fica quieto", async () => {
    return withTmpRoot("stage-1-run-p2-capyield-ok-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      writeJson(root, `${editionDir}/_internal/captured-newsletters.json`, [{ thread_id: "a" }]);
      writeJson(root, `${editionDir}/_internal/captured-newsletter-articles.json`, [{ url: "https://x.ai/news" }]);
      const { exec } = makeFakeExec(happyHandlers(3));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.ok(!result.notes.some((n) => n.includes("0 artigos gravados")));
      });
    });
  });

  it("marker inject-inbox-urls ausente -> HALT (code 2)", async () => {
    return withTmpRoot("stage-1-run-p2-marker-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(
        happyHandlers(3, { "pipeline-sentinel.ts": (args) => (args[0] === "assert-marker" ? fail(1, "marker ausente") : ok("{}")) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 2);
        assert.ok(result.haltRequired);
        assert.ok(result.haltRequired!.reason.includes("marker"));
      });
    });
  });

  it("validate-stage-1-injection exit 1 -> Stage1Abort (code 1)", async () => {
    return withTmpRoot("stage-1-run-p2-inj-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(happyHandlers(3, { "validate-stage-1-injection.ts": () => fail(1, "skip detectado") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 1);
      });
    });
  });

  it("verify-summary-integrity exit 1 (tmp-categorized.json) -> Stage1Abort", async () => {
    return withTmpRoot("stage-1-run-p2-integrity-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(happyHandlers(3, { "verify-summary-integrity.ts": () => fail(1, "regressão") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 1);
      });
    });
  });

  it("--agent-research-results é mergeado em researcher-results.json antes de seguir", async () => {
    return withTmpRoot("stage-1-run-p2-merge-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      writeJson(root, "agent-results.json", [{ source: "discovery:x", outcome: "ok", articles: [] }]);
      const { exec } = makeFakeExec(happyHandlers(3));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423", "--agent-research-results", "agent-results.json"], deps).then(
        (result) => {
          assert.equal(result.code, 0);
          const merged = JSON.parse(readFileSync(resolve(root, editionDir, "_internal", "researcher-results.json"), "utf8"));
          assert.equal(merged.length, 1);
          assert.equal(merged[0].source, "discovery:x");
        },
      );
    });
  });

  it("editorSubmittedLost não-vazio -> nota de warning no report", async () => {
    return withTmpRoot("stage-1-run-p2-lost-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(
        happyHandlers(3, { "dedup.ts": () => ok(JSON.stringify({ kept: [], editorSubmittedLost: [{ title: "X", dedup_note: "dup" }] })) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("submissão(ões) do editor removida")));
      });
    });
  });

  // #5891 (validação ao vivo 260821): contrato REAL do dedup.ts com `--out` —
  // escreve o JSON no arquivo e deixa o stdout VAZIO (a nota vai pra stderr).
  // O mock antigo devolvia JSON no stdout e escondia o bug: `tmp-kept.json`
  // saía `[]` e o pool inteiro (categorize → score → render) zerava sem erro.
  it("dedup com --out (stdout vazio, JSON só no arquivo) -> tmp-kept.json populado do arquivo", async () => {
    return withTmpRoot("stage-1-run-p2-dedupfile-", (root, editionDir) => {
      seedFixtures(root, editionDir);
      const { exec } = makeFakeExec(
        happyHandlers(3, {
          "dedup.ts": (args) => {
            const outIdx = args.indexOf("--out");
            assert.ok(outIdx >= 0, "dedup.ts deve ser invocado com --out");
            writeJson(root, args[outIdx + 1], { kept: [{ url: "https://a.com" }, { url: "https://c.com" }], editorSubmittedLost: [] });
            return ok(""); // contrato real: stdout vazio
          },
        }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-research-pre-score", "--edition", "260423"], deps).then((result) => {
        assert.equal(result.code, 0);
        const keptRaw = readFileSync(resolve(root, `${editionDir}/_internal/tmp-kept.json`), "utf8");
        const kept = JSON.parse(keptRaw) as Array<{ url: string }>;
        assert.equal(kept.length, 2, "tmp-kept.json deve conter os itens lidos do ARQUIVO de saída do dedup, não do stdout vazio");
        assert.equal(kept[0].url, "https://a.com");
      });
    });
  });
});

// ---------------------------------------------------------------------------
// FASE post-score
// ---------------------------------------------------------------------------

describe("runStage1 --phase post-score", () => {
  it("merge ok -> pendingAgentDispatch pro scorer-select", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
        "merge-scored-chunks.ts": () => ok(JSON.stringify({ pool_size: 10, scored_count: 10, finalists_count: 6, incomplete: false })),
        "verify-summary-integrity.ts": () => ok(JSON.stringify({ ok: true })),
      }).exec,
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], deps);
    assert.equal(result.code, 0);
    assert.equal(result.pendingAgentDispatch.length, 1);
    assert.equal(result.pendingAgentDispatch[0].step, "1q.4");
    assert.equal(result.pendingAgentDispatch[0].agent, "scorer-select");
  });

  it("merge incomplete: true -> segue com warn (código 0)", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
        "merge-scored-chunks.ts": () => ok(JSON.stringify({ incomplete: true })),
        "verify-summary-integrity.ts": () => ok(JSON.stringify({ ok: true })),
      }).exec,
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], deps);
    assert.equal(result.code, 0);
    assert.ok(result.notes.some((n) => n.includes("incomplete")));
  });

  it("merge catastrófico (exit 2) -> code 1, NÃO segue, sem pendingAgentDispatch", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
        "merge-scored-chunks.ts": () => fail(2, "catastrophic"),
      }).exec,
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], deps);
    assert.equal(result.code, 1);
    assert.equal(result.pendingAgentDispatch.length, 0);
    assert.equal(result.mergeCatastrophic, true);
  });

  // #11749: o Agent voltou assíncrono e o merge leu um chunk válido ainda em
  // correção. O runner passa --require-done; chunk sem marcador → exit 3.
  it("#11749: merge passa --require-done; exit 3 (chunk pendente) -> code 1, mergePending, sem scorer-select", async () => {
    const pending = [{ path: "x/scored-chunk-2.json", reason: "reescrito-depois-do-marcador" }];
    const { exec, calls } = makeFakeExec({
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "merge-scored-chunks.ts": () => ({ code: 3, stdout: JSON.stringify({ pending: true, pending_chunks: pending }), stderr: "WARN pendente" }),
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], baseDeps({ exec }));
    const mergeCall = calls.find((c) => c.script.endsWith("merge-scored-chunks.ts"));
    assert.ok(mergeCall!.args.includes("--require-done"), "o runner exige o marcador de conclusão de cada chunk");
    assert.equal(result.code, 1);
    assert.equal(result.mergePending, true);
    assert.deepEqual(result.pendingChunks, pending);
    assert.equal(result.pendingAgentDispatch.length, 0);
    assert.equal(calls.some((c) => c.script.endsWith("verify-summary-integrity.ts")), false);
    assert.ok(result.notes.some((n) => n.includes("scored-chunk-2.json")));
  });

  it("merge exit 1 (erro de invocação) -> Stage1Abort, code 1", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
        "merge-scored-chunks.ts": () => fail(1, "args malformados"),
      }).exec,
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], deps);
    assert.equal(result.code, 1);
  });

  it("verify-summary-integrity exit 1 (tmp-finalists.json) -> Stage1Abort", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
        "merge-scored-chunks.ts": () => ok(JSON.stringify({ incomplete: false })),
        "verify-summary-integrity.ts": () => fail(1, "regressão"),
      }).exec,
    });
    const result = await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "3"], deps);
    assert.equal(result.code, 1);
  });

  it("chunk-scores passados com os paths canônicos scored-chunk-{i}.json", async () => {
    const { exec, calls } = makeFakeExec({
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "merge-scored-chunks.ts": () => ok(JSON.stringify({ incomplete: false })),
      "verify-summary-integrity.ts": () => ok(JSON.stringify({ ok: true })),
    });
    const deps = baseDeps({ exec });
    await runStage1(["--phase", "post-score", "--edition", "260423", "--chunk-count", "2"], deps);
    const mergeCall = calls.find((c) => c.script.endsWith("merge-scored-chunks.ts"));
    const chunkScoresArg = mergeCall!.args[mergeCall!.args.indexOf("--chunk-scores") + 1];
    assert.ok(chunkScoresArg.includes("scored-chunk-0.json"));
    assert.ok(chunkScoresArg.includes("scored-chunk-1.json"));
  });
});

// ---------------------------------------------------------------------------
// FASE post-select-render
// ---------------------------------------------------------------------------

describe("runStage1 --phase post-select-render", () => {
  function happyHandlers(overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
    return {
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "assemble-scored.ts": () => ok("{}"),
      "finalize-stage1.ts": () => ok("{}"),
      "dedup-intra-edition.ts": () => ok("{}"),
      "dedup-evergreen-buckets.ts": () => ok("{}"),
      "render-categorized-md.ts": () => ok("{}"),
      "validate-lancamentos.ts": () => ok("{}"),
      "review-use-melhor.ts": () => ok(JSON.stringify({ suspicious: [] })),
      "review-highlight-source.ts": () => ok(JSON.stringify({ flagged: [] })),
      "review-highlight-official-swap.ts": () => ok(JSON.stringify({ suggestions: [] })),
      "validate-stage-1-completeness.ts": () => ok("{}"),
      "validate-stage-1-output.ts": () => ok(JSON.stringify({ assertions: [], blocking_count: 0, warning_count: 0 })),
      "check-invariants.ts": () => ok(JSON.stringify({ passed: true })),
      "log-stage-1-payload-sizes.ts": () => ok("{}"),
      "check-highlight-themes.ts": () => ok("{}"),
      "log-event.ts": () => ok("{}"),
      "render-halt-banner.ts": () => ok("HALT"),
      ...overrides,
    };
  }

  function seedScored(root: string, editionDir: string, opts: { highlightsCount?: number } = {}): void {
    const n = opts.highlightsCount ?? 6;
    writeJson(
      root,
      `${editionDir}/_internal/tmp-scored.json`,
      { highlights: Array.from({ length: n }, (_, i) => ({ url: `https://h${i}.com`, score: 100 - i })), runners_up: [{ url: "https://r1.com", score: 50 }] },
    );
    writeJson(root, `${editionDir}/_internal/tmp-finalized.json`, {
      highlights: [{ url: "https://h0.com", verifier: "x" }],
      runners_up: [],
      lancamento: [1, 2, 3],
      radar: Array(8).fill(0),
      use_melhor: [1, 2, 3],
      video: [],
      clusters: [],
    });
  }

  // #8370 Peça 2: sem `--edition`, assemble-scored não consegue dizer em que
  // SEMANA debitar o slot da cota de exploração e pula a cota inteira com um
  // aviso. Um typo no nome da flag só apareceria numa rodada real de Stage 1.
  it("passa --edition pro assemble-scored (cota semanal de exploração, #8370)", async () => {
    return withTmpRoot("stage-1-run-p4-edition-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", { highlights: [], runners_up: [] });
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then(() => {
        const assembleCall = calls.find((c) => c.script.endsWith("assemble-scored.ts"));
        assert.ok(assembleCall, "assemble-scored deve ter sido chamado");
        const idx = assembleCall!.args.indexOf("--edition");
        assert.ok(idx >= 0, "assemble-scored precisa receber --edition");
        assert.equal(assembleCall!.args[idx + 1], "260423");
      });
    });
  });

  it("caminho chunked (--selection-json): assemble + finalize + render, code 0", async () => {
    return withTmpRoot("stage-1-run-p4-sel-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", { highlights: [], runners_up: [] });
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.categorizedPath);
        assert.ok(result.mdPath);
      });
    });
  });

  // #16604: o gate precisa saber que o dedup por tópico está sem embeddings/agy.
  for (const [method, warns] of [["jaccard", true], [undefined, true], ["agy", false]] as const) {
    it(`#16604: topic_method=${method ?? "ausente"} ${warns ? "avisa" : "não avisa"} no resultado e nas notas`, async () => {
      return withTmpRoot("stage-1-run-p4-weak-", (root, editionDir) => {
        seedScored(root, editionDir);
        if (method) writeJson(root, `${editionDir}/_internal/tmp-clustered.json`, { topic_method: method });
        writeJson(root, "selection.json", { highlights: [], runners_up: [] });
        const { exec } = makeFakeExec(happyHandlers());
        const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
        return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
          assert.equal(result.code, 0);
          assert.equal(result.topicDedupWarning !== null, warns);
          assert.equal(result.notes.some((n) => n.includes("modo mais fraco")), warns);
        });
      });
    });
  }

  // Achado ao vivo 260824 (edição 260824): finalize-stage1.ts real só escreve
  // os 4 buckets em tmp-finalized.json — nunca `highlights`/`runners_up`
  // (bypassam join de score e domain cap por design, docstring do próprio
  // script). O mock `seedScored` acima pré-semeava tmp-finalized.json JÁ com
  // highlights, mascarando o gap: em produção o merge nunca acontecia e toda
  // edição saía com 0 destaques. Este teste reproduz o shape REAL (sem
  // highlights/runners_up em tmp-finalized.json) e garante que
  // 01-categorized.json final carrega os highlights de tmp-scored.json.
  it("tmp-finalized.json sem highlights/runners_up (shape real do finalize-stage1.ts) -> categorized.json carrega de tmp-scored.json (#5952-bug)", async () => {
    return withTmpRoot("stage-1-run-p4-nohl-", (root, editionDir) => {
      writeJson(root, `${editionDir}/_internal/tmp-scored.json`, {
        highlights: Array.from({ length: 6 }, (_, i) => ({ url: `https://h${i}.com`, score: 100 - i })),
        runners_up: [{ url: "https://r1.com", score: 50 }],
      });
      // Shape real de finalize-stage1.ts: só os 4 buckets, sem highlights/runners_up.
      writeJson(root, `${editionDir}/_internal/tmp-finalized.json`, {
        lancamento: [1, 2, 3],
        radar: Array(8).fill(0),
        use_melhor: [1, 2, 3],
        video: [],
      });
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const categorized = JSON.parse(readFileSync(resolve(root, result.categorizedPath as string), "utf8"));
        assert.equal(categorized.highlights.length, 6);
        assert.equal(categorized.runners_up.length, 1);
      });
    });
  });

  it("caminho fallback (--fallback-scored-json): pula assemble-scored, code 0", async () => {
    return withTmpRoot("stage-1-run-p4-fb-", (root, editionDir) => {
      writeJson(root, "fallback-scored.json", { highlights: Array.from({ length: 6 }, (_, i) => ({ url: `https://h${i}.com`, score: 100 - i })), runners_up: [] });
      writeJson(root, `${editionDir}/_internal/tmp-finalized.json`, {
        highlights: [],
        runners_up: [],
        lancamento: [1, 2, 3],
        radar: Array(8).fill(0),
        use_melhor: [1, 2, 3],
        video: [],
        clusters: [],
      });
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--fallback-scored-json", "fallback-scored.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.equal(
          calls.some((c) => c.script.endsWith("assemble-scored.ts")),
          false,
        );
      });
    });
  });

  it("scorer produziu < 6 highlights -> promoção de runners_up registrada (§1r)", async () => {
    return withTmpRoot("stage-1-run-p4-promo-", (root, editionDir) => {
      seedScored(root, editionDir, { highlightsCount: 4 });
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("promovi")));
      });
    });
  });

  // Achado do review da PR #5961 (finding 1, alta confiança, repro empírico
  // do reviewer): o fix acima ("#5952-bug") lia `scored.highlights` no
  // fallback — mas `scored` é lida do disco ANTES da promoção §1r (linha
  // anterior a esta) e NUNCA reatribuída depois; só a cópia em disco reflete
  // a promoção. Combinado com o shape real de tmp-finalized.json (sem
  // highlights/runners_up — mesmo gap do teste "#5952-bug" acima), isso
  // reintroduzia exatamente o bug original sempre que o scorer produz <6
  // highlights: o `01-categorized.json` final saía com a contagem
  // PRÉ-promoção (4, não 6) e `runners_up` sem o trim pós-promoção. Nenhum
  // teste existente cobria essa combinação — "#5952-bug" acima nunca aciona
  // promoção (semeia 6 highlights de cara) e "§1r" acima usa `seedScored()`,
  // que semeia tmp-finalized.json JÁ com highlights (mascarando o gap, como
  // o próprio "#5952-bug" documenta). Este teste combina as duas condições.
  it("shape real + promoção §1r simultâneas -> categorized.json usa a contagem PÓS-promoção (#5961-finding-1)", async () => {
    return withTmpRoot("stage-1-run-p4-promo-real-", (root, editionDir) => {
      writeJson(root, `${editionDir}/_internal/tmp-scored.json`, {
        highlights: Array.from({ length: 4 }, (_, i) => ({ url: `https://h${i}.com`, score: 100 - i })),
        runners_up: [
          { url: "https://r1.com", score: 50 },
          { url: "https://r2.com", score: 40 },
          { url: "https://r3.com", score: 30 },
        ],
      });
      // Shape real de finalize-stage1.ts: só os 4 buckets, sem highlights/runners_up.
      writeJson(root, `${editionDir}/_internal/tmp-finalized.json`, {
        lancamento: [1, 2, 3],
        radar: Array(8).fill(0),
        use_melhor: [1, 2, 3],
        video: [],
      });
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("promovi")));
        const categorized = JSON.parse(readFileSync(resolve(root, result.categorizedPath as string), "utf8"));
        // 4 highlights originais + 2 runners-up promovidos (r1, r2 — os 2 de
        // maior score) pra completar 6; r3 (menor score) segue como runner-up.
        assert.equal(categorized.highlights.length, 6);
        assert.equal(categorized.runners_up.length, 1);
        assert.equal(categorized.runners_up[0].url, "https://r3.com");
      });
    });
  });

  // Regressão #7980 (medido 18/09/2026): o passo §1v-scoring-features existia
  // SÓ na prosa do playbook (`orchestrator-stage-1-research.md`, adicionado
  // pelo #7986) e nunca entrou neste runner — que é o que de fato executa o
  // Stage 1. Consequência silenciosa: as 5 edições posteriores ao backfill
  // histórico de 11/09 (260914..260918) saíram TODAS sem
  // `_internal/scoring-features.json`, tirando 30 eventos Track A (~29% das
  // edições com evento) da população de calibração da #7972, com o número
  // crescendo 6/dia. Nenhum erro foi emitido: o passo simplesmente não rodou.
  // Antes do fix este teste falha (o script nunca aparece em `calls`).
  it("§1v-scoring-features: backfill-scoring-features.ts roda sempre, com a edição corrente (#7980)", async () => {
    return withTmpRoot("stage-1-run-p4-scoring-features-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const call = calls.find((c) => c.script.endsWith("backfill-scoring-features.ts"));
        assert.ok(call, "backfill-scoring-features.ts não foi chamado no post-select-render");
        assert.deepEqual(call.args, ["--edition", "260423", "--editions-dir", "data/editions"]);
      });
    });
  });

  // Fail-soft: o feature store atrasa a calibração, nunca bloqueia a edição
  // (mesma decisão registrada no playbook). Um exit != 0 aqui vira nota de
  // aviso, jamais HALT nem code 2.
  it("§1v-scoring-features falhando NÃO bloqueia o Stage 1 (fail-soft, #7980)", async () => {
    return withTmpRoot("stage-1-run-p4-scoring-features-soft-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "backfill-scoring-features.ts": () => fail(1, "disco cheio") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(!result.haltRequired);
        assert.ok(result.notes.some((n) => n.includes("backfill-scoring-features") && n.includes("fail-soft")));
      });
    });
  });

  // #9462 (review da PR #9667): a penalidade de estudo/case genérico roda
  // DEPOIS do MESMO FATO (§1u-quater — nunca re-promove item rebaixado por
  // ele) e ANTES do render (§1v — o MD tem que refletir o top-3 reordenado).
  it("§1u-quinquies: demote-generic-study roda entre §1u-quater e §1v, com --out-log, e repassa as notas (#9462)", async () => {
    return withTmpRoot("stage-1-run-p4-generic-study-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(
        happyHandlers({ "demote-generic-study-highlights.ts": () => ok(JSON.stringify({ applied: false, demoted: 1, kept: 0, notes: ["🔎 nota-9462"] })) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const idx = (name: string) => calls.findIndex((c) => c.script.endsWith(name));
        const sameFact = idx("demote-same-fact-highlights.ts");
        const generic = idx("demote-generic-study-highlights.ts");
        const render = idx("render-categorized-md.ts");
        assert.ok(sameFact >= 0 && generic >= 0 && render >= 0, `same-fact=${sameFact} generic=${generic} render=${render}`);
        assert.ok(sameFact < generic, "penalidade genérica tem que vir DEPOIS do MESMO FATO");
        assert.ok(generic < render, "penalidade genérica tem que vir ANTES do render do MD");
        const args = calls[generic].args;
        assert.ok(args[args.indexOf("--categorized") + 1].endsWith("_internal/01-categorized.json"));
        assert.equal(args[args.indexOf("--edition") + 1], "260423");
        assert.ok(args[args.indexOf("--out-log") + 1].endsWith("_internal/01-generic-study-demoted.json"));
        assert.ok(result.notes.includes("🔎 nota-9462"), "notas do passo vão pro relatório do Stage 1");
      });
    });
  });

  // Regressão #9750: o dedup intra-edição (§1u-bis) compara os buckets só com
  // o top-3 por rank do MOMENTO em que roda (#2397). Rodando antes dos
  // rebaixamentos, o novo D3 (quem subiu no lugar do rebaixado) nunca era
  // comparado: a mesma história saía como D3 e de novo no RADAR. Antes do fix
  // dedup-intra-edition era chamado ANTES de demote-same-fact.
  it("§1u-bis: dedup intra-edição roda DEPOIS dos rebaixamentos §1u-quater/§1u-quinquies (#9750)", async () => {
    return withTmpRoot("stage-1-run-p4-dedup-after-demote-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const idx = (name: string) => calls.findIndex((c) => c.script.endsWith(name));
        const sameFact = idx("demote-same-fact-highlights.ts");
        const generic = idx("demote-generic-study-highlights.ts");
        const dedup = idx("dedup-intra-edition.ts");
        const evergreen = idx("dedup-evergreen-buckets.ts");
        const render = idx("render-categorized-md.ts");
        assert.ok(
          [sameFact, generic, dedup, evergreen, render].every((i) => i >= 0),
          `same-fact=${sameFact} generic=${generic} dedup=${dedup} evergreen=${evergreen} render=${render}`,
        );
        assert.ok(sameFact < dedup, "dedup intra-edição tem que ver o top-3 já rebaixado por MESMO FATO");
        assert.ok(generic < dedup, "dedup intra-edição tem que ver o top-3 já rebaixado por estudo genérico");
        assert.ok(dedup < evergreen && evergreen < render, "dedup → evergreen → render");
      });
    });
  });

  // #13341: antes, nenhum passo do Stage 1 lia a data declarada na página de
  // um destaque com date_unverified; o D2 velho de 261117 só foi acusado no
  // gate 4.
  it("§1u-quinquies-b: demote-stale-date roda depois dos rebaixamentos e antes da fonte primária/dedup/render (#13341)", async () => {
    return withTmpRoot("stage-1-run-p4-stale-date-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(
        happyHandlers({ "demote-stale-date-highlights.ts": () => ok(JSON.stringify({ examined: 1, resolved: 1, demoted: 1, kept: 0, notes: ["⬇️ nota-13341"] })) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const idx = (name: string) => calls.findIndex((c) => c.script.endsWith(name));
        const generic = idx("demote-generic-study-highlights.ts");
        const stale = idx("demote-stale-date-highlights.ts");
        const lookup = idx("primary-source-active-lookup.ts");
        const dedup = idx("dedup-intra-edition.ts");
        const render = idx("render-categorized-md.ts");
        assert.ok(stale >= 0, "demote-stale-date-highlights.ts tem que ser executado pelo runner");
        assert.ok(generic < stale, "depois da penalidade de estudo genérico");
        assert.ok(stale < lookup && stale < dedup && stale < render, "antes da fonte primária, do dedup intra-edição e do render");
        const args = calls[stale].args;
        assert.ok(args[args.indexOf("--categorized") + 1].endsWith("_internal/01-categorized.json"));
        assert.equal(args[args.indexOf("--edition") + 1], "260423");
        assert.ok(args[args.indexOf("--bodies-dir") + 1].endsWith("_internal/_forensic/link-verify-bodies"));
        assert.ok(args[args.indexOf("--out-log") + 1].endsWith("_internal/01-stale-date-demoted.json"));
        assert.ok(result.notes.includes("⬇️ nota-13341"), "notas do passo vão pro relatório do Stage 1");
      });
    });
  });

  it("§1u-quinquies-b falhando NÃO bloqueia o Stage 1 (fail-soft, #13341)", async () => {
    return withTmpRoot("stage-1-run-p4-stale-date-soft-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(happyHandlers({ "demote-stale-date-highlights.ts": () => fail(1, "boom") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(!result.haltRequired);
        assert.ok(result.notes.some((n) => n.includes("demote-stale-date-highlights") && n.includes("fail-soft")));
        assert.ok(calls.some((c) => c.script.endsWith("render-categorized-md.ts")), "render segue depois da falha");
      });
    });
  });

  // Regressão #10137: §1m-ter/§1y ficaram em DELEGATED_STEPS (#5415) e nada
  // os executava — zero `primary_source_substituted` desde 260818. Antes do
  // fix, primary-source-active-lookup.ts nunca era chamado pelo runner.
  it("§1u-sexies: busca ativa de fonte primária roda depois dos rebaixamentos e antes do dedup intra-edição/render (#10137)", async () => {
    return withTmpRoot("stage-1-run-p4-primary-source-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(
        happyHandlers({ "primary-source-active-lookup.ts": () => ok(JSON.stringify({ attempted: 1, replaced: 1, notes: ["🔗 nota-10137"] })) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        const idx = (name: string) => calls.findIndex((c) => c.script.endsWith(name));
        const generic = idx("demote-generic-study-highlights.ts");
        const lookup = idx("primary-source-active-lookup.ts");
        const dedup = idx("dedup-intra-edition.ts");
        const render = idx("render-categorized-md.ts");
        assert.ok(lookup >= 0, "primary-source-active-lookup.ts tem que ser executado pelo runner");
        assert.ok(generic < lookup, "roda com o top-3 já final (depois dos rebaixamentos)");
        assert.ok(lookup < dedup && lookup < render, "roda antes do dedup intra-edição e do render do MD");
        const args = calls[lookup].args;
        assert.ok(args[args.indexOf("--categorized") + 1].endsWith("_internal/01-categorized.json"));
        assert.equal(args[args.indexOf("--edition") + 1], "260423");
        assert.ok(args[args.indexOf("--out-log") + 1].endsWith("_internal/01-primary-source-lookup.json"));
        assert.ok(result.notes.includes("🔗 nota-10137"), "notas do passo vão pro relatório do Stage 1");
      });
    });
  });

  // Regressão #10137 (resíduo): review-highlight-source/-official-swap rodavam
  // como softStep mas o JSON era descartado — `flagged[]`/`suggestions[]`
  // (destaque de imprensa com a URL oficial já no pool, caso 261007) nunca
  // chegavam ao relatório nem ao gate.
  it("§1v-quater/quinquies: flagged[] e suggestions[] viram notas do relatório (#10137)", async () => {
    return withTmpRoot("stage-1-run-p4-official-swap-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(
        happyHandlers({
          "review-highlight-source.ts": () =>
            ok(JSON.stringify({ total: 3, flagged: [{ url: "https://venturebeat.com/haiku", title: "Claude Haiku 5.5 launches", suggested_domain: "anthropic.com" }] })),
          // Pretty-print multi-linha, como o script real imprime.
          "review-highlight-official-swap.ts": () =>
            ok(
              JSON.stringify(
                {
                  total: 3,
                  suggestions: [
                    {
                      highlight_url: "https://canaltech.com.br/chatgpt-carimbar",
                      highlight_title: "ChatGPT começa a carimbar textos",
                      official_url: "https://openai.com/index/eu-text-provenance",
                      match_type: "entity",
                      score: 0.5,
                      source: "pool",
                    },
                  ],
                },
                null,
                2,
              ),
            ),
        }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(
          result.notes.some((n) => n.includes("https://canaltech.com.br/chatgpt-carimbar") && n.includes("https://openai.com/index/eu-text-provenance")),
          "sugestão de troca pela URL oficial do pool tem que chegar ao relatório",
        );
        assert.ok(
          result.notes.some((n) => n.includes("https://venturebeat.com/haiku") && n.includes("anthropic.com")),
          "destaque de lançamento com URL de imprensa tem que chegar ao relatório",
        );
      });
    });
  });

  it("§1u-sexies falhando NÃO bloqueia o Stage 1 (fail-soft, #10137)", async () => {
    return withTmpRoot("stage-1-run-p4-primary-source-soft-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(happyHandlers({ "primary-source-active-lookup.ts": () => fail(1, "boom") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(!result.haltRequired);
        assert.ok(result.notes.some((n) => n.includes("primary-source-active-lookup") && n.includes("fail-soft")));
        assert.ok(calls.some((c) => c.script.endsWith("render-categorized-md.ts")), "render segue depois da falha");
      });
    });
  });

  it("§1u-quinquies falhando NÃO bloqueia o Stage 1 (fail-soft, #9462)", async () => {
    return withTmpRoot("stage-1-run-p4-generic-study-soft-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec, calls } = makeFakeExec(happyHandlers({ "demote-generic-study-highlights.ts": () => fail(1, "boom") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(!result.haltRequired);
        assert.ok(result.notes.some((n) => n.includes("demote-generic-study-highlights") && n.includes("fail-soft")));
        assert.ok(calls.some((c) => c.script.endsWith("render-categorized-md.ts")), "render segue depois da falha");
      });
    });
  });

  it("validate-stage-1-completeness exit 1 -> HALT (code 2)", async () => {
    return withTmpRoot("stage-1-run-p4-completeness-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "validate-stage-1-completeness.ts": () => fail(1, "1f skipado") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 2);
        assert.ok(result.haltRequired);
      });
    });
  });

  it("validate-stage-1-output blocker (exit 2) -> HALT (code 2)", async () => {
    return withTmpRoot("stage-1-run-p4-blocker-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "validate-stage-1-output.ts": () => fail(2, "blocker") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 2);
      });
    });
  });

  it("validate-stage-1-output erro de uso (exit 3) -> Stage1Abort, code 1", async () => {
    return withTmpRoot("stage-1-run-p4-usage-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "validate-stage-1-output.ts": () => fail(3, "args inválidos") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 1);
      });
    });
  });

  it("#10792: mérito fora do top-3 aparece antes do gate sem bloquear", async () => {
    return withTmpRoot("stage-1-run-top3-merit-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({
        "check-invariants.ts": (args) => args.includes("top3-merit-warning")
          ? ok(JSON.stringify({ passed: true, violations: [{ message: "Item fora do top-3: pesquisa (92)" }] }))
          : ok(),
      }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some(n => n.includes("Item fora do top-3: pesquisa (92)")));
      });
    });
  });

  it("check-invariants categorized-has-eia-section exit 1 -> HALT (code 2)", async () => {
    return withTmpRoot("stage-1-run-p4-invariants-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "check-invariants.ts": () => fail(1, "sem seção É IA?") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 2);
      });
    });
  });

  it("validate-lancamentos falha -> warning coletado, NÃO bloqueia (code 0)", async () => {
    return withTmpRoot("stage-1-run-p4-lanc-", (root, editionDir) => {
      seedScored(root, editionDir);
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers({ "validate-lancamentos.ts": () => fail(1, "URL não oficial") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.equal((result.lancamentosWarnings as string[]).length, 1);
      });
    });
  });

  it("minSectionWarnings expostos a partir do tmp-finalized.json", async () => {
    return withTmpRoot("stage-1-run-p4-minsec-", (root, editionDir) => {
      writeJson(root, `${editionDir}/_internal/tmp-scored.json`, { highlights: Array.from({ length: 6 }, (_, i) => ({ score: 100 - i })), runners_up: [] });
      writeJson(root, `${editionDir}/_internal/tmp-finalized.json`, {
        highlights: [],
        runners_up: [],
        lancamento: [1],
        radar: [1],
        use_melhor: [],
        video: [],
        clusters: [],
      });
      writeJson(root, "selection.json", {});
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-select-render", "--edition", "260423", "--selection-json", "selection.json"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.equal((result.minSectionWarnings as string[]).length, 3);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// FASE post-gate
// ---------------------------------------------------------------------------

describe("runStage1 --phase post-gate", () => {
  function happyHandlers(overrides: Record<string, (args: string[]) => StepResult> = {}): Record<string, (args: string[]) => StepResult> {
    return {
      "find-current-edition.ts": () => ok("data/editions/2604/260423\n"),
      "apply-gate-edits.ts": () => ok("{}"),
      "render-categorized-md.ts": () => ok("{}"),
      "validate-lancamentos.ts": () => ok("{}"),
      "check-invariants.ts": () => ok(JSON.stringify({ passed: true })),
      "pipeline-sentinel.ts": (args) => (args[0] === "write" ? ok("sentinel escrito") : ok("{}")),
      "update-stage-status.ts": () => ok("{}"),
      "capture-stage-usage.ts": () => ok(JSON.stringify({ source: "transcript" })),
      "log-event.ts": () => ok("{}"),
      ...overrides,
    };
  }

  it("#12537 post-gate: link pago sai do pool mesmo sem flags; destaque e lançamento gratuito ficam", async () => {
    return withTmpRoot("stage-1-paywall-pool-12537-", async (root, editionDir) => {
      const paid = { url: "https://unknown-publisher.test/paid" };
      const free = { url: "https://openai.com/news" };
      writeJson(root, `${editionDir}/_internal/01-approved.json`, {
        highlights: [{ article: paid }], radar: [paid, free], use_melhor: [paid, free], lancamento: [free],
      });
      writeJson(root, `${editionDir}/_internal/link-verify-all.json`, [{ ...paid, verdict: "paywall" }]);
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      const result = await runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps);
      assert.equal(result.code, 0);
      const approved = JSON.parse(readFileSync(resolve(root, editionDir, "_internal/01-approved.json"), "utf8"));
      assert.deepEqual(approved.radar, [free]);
      assert.deepEqual(approved.use_melhor, [free]);
      assert.deepEqual(approved.highlights, [{ article: paid }]);
      assert.deepEqual(approved.lancamento, [free]);
    });
  });

  it("#18004 --auto: pares de repetição viram pendingAgentDispatch do dedup-judge", async () => {
    return withTmpRoot("stage-1-repeat-judge-18004-", async (root, editionDir) => {
      const { exec, calls } = makeFakeExec(happyHandlers({
        "stage1-repeat-judge.ts": () => ok(JSON.stringify({ needs_agent: true, pairs: 2, pairs_path: "p.json", out_path: "v.json" })),
      }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      const result = await runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps);
      assert.deepEqual(result.pendingAgentDispatch.map((d) => d.agent), ["dedup-judge"]);
      assert.match(result.pendingAgentDispatch[0].detail, /--phase post-judge/);
      const wrote = (c: { script: string; args: string[] }) => c.script.endsWith("pipeline-sentinel.ts") && c.args[0] === "write";
      assert.equal(calls.some(wrote), false, "sentinel só depois do julgamento");

      const after = await runStage1(["--phase", "post-judge", "--edition", "260423"], deps);
      assert.equal(after.code, 0);
      assert.ok(calls.findIndex((c) => c.args[0] === "apply" && c.script.endsWith("stage1-repeat-judge.ts")) < calls.findIndex(wrote));
    });
  });

  it("#18004: sem --auto não há julgamento; --started-at segue para o post-judge", async () => {
    return withTmpRoot("stage-1-repeat-judge-18004-b-", async (root, editionDir) => {
      const { exec, calls } = makeFakeExec(happyHandlers({
        "stage1-repeat-judge.ts": () => ok(JSON.stringify({ needs_agent: true, pairs: 1, pairs_path: "p.json", out_path: "v.json" })),
      }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      const manual = await runStage1(["--phase", "post-gate", "--edition", "260423"], deps);
      assert.deepEqual(manual.pendingAgentDispatch, []);
      assert.equal(calls.some((c) => c.script.endsWith("stage1-repeat-judge.ts")), false);
      const auto = await runStage1(["--phase", "post-gate", "--edition", "260423", "--auto", "--started-at", "2026-04-23T08:00:00Z"], deps);
      assert.match(auto.pendingAgentDispatch[0].detail, /--started-at 2026-04-23T08:00:00Z/);
    });
  });

  it("--auto: aplica gate sem edição humana, pula re-render/validate-lancamentos", async () => {
    return withTmpRoot("stage-1-run-p5-auto-", (root, editionDir) => {
      writeFileSync(resolve(root, "data", "inbox.md"), "conteúdo do inbox", "utf8");
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec, now: () => new Date("2026-04-23T08:00:00Z") }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps).then((result) => {
        assert.equal(result.code, 0);
        const repeatCall = calls.find(c => c.script.endsWith("apply-same-fact-removal.ts") && c.args.includes("--current-edition"));
        assert.ok(repeatCall, "#13844: final highlights compared in both gate modes");
        assert.ok(repeatCall.args.includes("260423"));
        assert.ok(calls.indexOf(repeatCall) > calls.findIndex(c => c.script.endsWith("apply-gate-edits.ts")));

        const applyCall = calls.find((c) => c.script.endsWith("apply-gate-edits.ts"));
        assert.ok(applyCall!.args.includes("--auto"));
        assert.equal(
          calls.some((c) => c.script.endsWith("render-categorized-md.ts")),
          false,
        );
        // inbox arquivado
        assert.ok(nodeExistsSync(resolve(root, "data", "inbox-archive", "2026-04-23.md")));
        assert.equal(readFileSync(resolve(root, "data", "inbox.md"), "utf8"), "# Inbox Editorial — diar.ia.br\n\n<!-- entries abaixo -->\n");
      });
    });
  });

  it("#16428: 2º arquivamento no mesmo dia ganha sufixo, nunca sobrescreve", async () => {
    return withTmpRoot("stage-1-run-p5-archive-", async (root, editionDir) => {
      nodeMkdirSync(resolve(root, "data", "inbox-archive"), { recursive: true });
      writeFileSync(resolve(root, "data", "inbox-archive", "2026-04-23.md"), "primeiro", "utf8");
      writeFileSync(resolve(root, "data", "inbox.md"), "segundo", "utf8");
      const { exec } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec, now: () => new Date("2026-04-23T08:00:00Z") }) } as Stage1RunDeps;
      const result = await runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps);
      assert.equal(result.code, 0);
      assert.equal(readFileSync(resolve(root, "data", "inbox-archive", "2026-04-23.md"), "utf8"), "primeiro");
      assert.equal(readFileSync(resolve(root, "data", "inbox-archive", "2026-04-23-2.md"), "utf8"), "segundo");
    });
  });

  it("#9595 --auto: MESMO FATO em destaque aprovado sobe pro relatório do Stage 1", async () => {
    return withTmpRoot("stage-1-run-p5-samefact-", (root, editionDir) => {
      const url = "https://www.bra1.com.br/tecnologia/id-702240/deepfakes";
      writeJson(root, `${editionDir}/_internal/01-highlight-theme-check.json`, {
        same_fact_warnings: [
          { kind: "highlight", rank: 1, item_title: "Deepfakes com IA explodem", item_url: url, matched_edition: "261002", matched_title: "VigIA: 1º turno", shared_products: [], matched_bucket: "highlight", evidence: "numbers", shared_numbers: ["190", "379"] },
        ],
      });
      writeJson(root, `${editionDir}/_internal/01-approved.json`, { highlights: [{ url, article: { url, title: "Deepfakes com IA explodem" } }] });
      const { exec } = makeFakeExec(happyHandlers({ "apply-same-fact-removal.ts": () => ok("{}") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("MESMO FATO — D1") && n.includes("261002") && n.includes("190, 379")));
      });
    });
  });

  it("#16602 --md --origem agente: repassa a flag e anota trocas e avisos", () => {
    return withTmpRoot("stage-1-run-p5-origem-", (root, editionDir) => {
      writeFileSync(resolve(root, "data", "inbox.md"), "conteúdo do inbox", "utf8");
      const gate_provenance = {
        trocas_repetidas: [{ removido: "https://a.example.com/x", substituto: null, motivo: "m" }],
        avisos_troca: ["sem destaque negativo"],
      };
      const { exec, calls } = makeFakeExec({
        ...happyHandlers(),
        "apply-gate-edits.ts": () => ({ code: 0, stdout: JSON.stringify({ gate_provenance }), stderr: "" }),
      });
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec, now: () => new Date("2026-04-23T08:00:00Z") }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--md", "x.md", "--origem", "agente"], deps).then((result) => {
        assert.equal(result.code, 0);
        const call = calls.find((c) => c.script.endsWith("apply-gate-edits.ts"))!;
        assert.deepEqual(call.args.slice(-2), ["--origem", "agente"]);
        const notes = result.notes.join("\n");
        assert.match(notes, /a\.example\.com\/x → sem substituto/);
        assert.match(notes, /sem destaque negativo/);
      });
    });
  });

  it("--md: aplica gate + re-renderiza MD + valida lançamentos", async () => {
    return withTmpRoot("stage-1-run-p5-md-", (root, editionDir) => {
      writeFileSync(resolve(root, "data", "inbox.md"), "conteúdo", "utf8");
      const { exec, calls } = makeFakeExec(happyHandlers());
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec, now: () => new Date("2026-04-23T08:00:00Z") }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--md", `${editionDir}/01-categorized.md`], deps).then((result) => {
        assert.equal(result.code, 0);
        const repeatCall = calls.find(c => c.script.endsWith("apply-same-fact-removal.ts") && c.args.includes("--current-edition"));
        assert.ok(repeatCall, "#13844: final highlights compared in both gate modes");
        assert.ok(repeatCall.args.includes("260423"));
        assert.ok(calls.indexOf(repeatCall) > calls.findIndex(c => c.script.endsWith("apply-gate-edits.ts")));

        assert.ok(calls.some((c) => c.script.endsWith("render-categorized-md.ts")));
        assert.ok(calls.some((c) => c.script.endsWith("validate-lancamentos.ts")));
      });
    });
  });

  // #14030: derive-stage1 só existia na prosa do §1y; o runner nunca rodava,
  // e uma sessão headless que saía logo depois do post-gate perdia a derivação.
  for (const mode of ["--auto", "--md"] as const) {
    it(`#14030 ${mode}: roda derive-editor-requests derive-stage1 antes do sentinel; falha não bloqueia`, async () => {
      return withTmpRoot(`stage-1-run-p5-derive-${mode.slice(2)}-`, (root, editionDir) => {
        const { exec, calls } = makeFakeExec(happyHandlers({ "derive-editor-requests.ts": () => fail(1, "boom") }));
        const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
        const argv = ["--phase", "post-gate", "--edition", "260423", ...(mode === "--auto" ? ["--auto"] : ["--md", `${editionDir}/01-categorized.md`])];
        return runStage1(argv, deps).then((result) => {
          assert.equal(result.code, 0);
          const deriveIdx = calls.findIndex((c) => c.script.endsWith("derive-editor-requests.ts"));
          assert.ok(deriveIdx > -1, "derive-stage1 não foi chamado");
          assert.deepEqual(calls[deriveIdx].args, ["derive-stage1", "--edition", "260423"]);
          const sentinelIdx = calls.findIndex((c) => c.script.endsWith("pipeline-sentinel.ts") && c.args[0] === "write");
          assert.ok(sentinelIdx > deriveIdx, "derive-stage1 deve vir antes do sentinel");
          assert.ok(deriveIdx > calls.findIndex((c) => c.script.endsWith("apply-gate-edits.ts")));
        });
      });
    });
  }

  it("check-invariants pós-gate falha -> warn, NÃO bloqueia (sentinel ainda escrito)", async () => {
    return withTmpRoot("stage-1-run-p5-inv-", (root, editionDir) => {
      const { exec, calls } = makeFakeExec(happyHandlers({ "check-invariants.ts": () => fail(1, "bug downstream") }));
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(calls.some((c) => c.script.endsWith("pipeline-sentinel.ts") && c.args[0] === "write"));
      });
    });
  });

  // #11748: lançamento sem sinal de produto virou warning (não trava o
  // sentinel); o aviso sobe pro relatório do post-gate.
  it("#11748 --auto: warning lancamento-has-product-signal vira nota e o sentinel é escrito", async () => {
    return withTmpRoot("stage-1-run-p5-lanc-signal-", (root, editionDir) => {
      const { exec, calls } = makeFakeExec(
        happyHandlers({
          "check-invariants.ts": () =>
            ok(
              JSON.stringify(
                {
                  passed: true,
                  violations: [
                    { rule: "lancamento-has-product-signal", severity: "warning", message: "1 item(ns) em lancamento[] sem sinal POSITIVO — https://blog.google/x" },
                    { rule: "pool-story-twice-in-edition", severity: "warning", message: "G1 e Wired repetem Google nas escolas" },
                  ],
                },
                null,
                2,
              ),
            ),
        }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("https://blog.google/x") && n.includes("#11748")));
        assert.ok(result.notes.some(n => n.includes("G1 e Wired") && n.includes("#12327")));
        assert.ok(calls.some((c) => c.script.endsWith("pipeline-sentinel.ts") && c.args[0] === "write"));
      });
    });
  });

  it("sentinel write falha -> warn, não bloqueia", async () => {
    return withTmpRoot("stage-1-run-p5-sentinel-", (root, editionDir) => {
      const { exec } = makeFakeExec(
        happyHandlers({ "pipeline-sentinel.ts": (args) => (args[0] === "write" ? fail(1, "erro") : ok("{}")) }),
      );
      const deps = { ...baseDeps(), ...tmpDeps(root, editionDir, { exec }) } as Stage1RunDeps;
      return runStage1(["--phase", "post-gate", "--edition", "260423", "--auto"], deps).then((result) => {
        assert.equal(result.code, 0);
        assert.ok(result.notes.some((n) => n.includes("sentinel_write_failed")));
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Erro inesperado — fase indeterminada não trava o result shape
// ---------------------------------------------------------------------------

describe("runStage1 — erro inesperado", () => {
  it("exceção não-Stage1Abort é convertida (code 1, mensagem preservada)", async () => {
    const deps = baseDeps({
      exec: makeFakeExec({
        "find-current-edition.ts": () => {
          throw new Error("boom inesperado");
        },
      }).exec,
    });
    const result = await runStage1(["--phase", "pre-research", "--edition", "260423"], deps);
    assert.equal(result.code, 1);
    assert.ok(result.notes.some((n) => n.includes("boom inesperado")));
  });
});

describe("formatOfficialSwapNotes / formatHighlightSourceNotes (#10137)", () => {
  it("sem sugestões ou shape inválido → nenhuma nota", () => {
    assert.deepEqual(formatOfficialSwapNotes(undefined), []);
    assert.deepEqual(formatOfficialSwapNotes({ suggestions: [] }), []);
    assert.deepEqual(formatOfficialSwapNotes({ suggestions: "x" }), []);
    assert.deepEqual(formatOfficialSwapNotes({ suggestions: [{ highlight_url: "https://a.com" }] }), []);
    assert.deepEqual(formatHighlightSourceNotes(undefined), []);
    assert.deepEqual(formatHighlightSourceNotes({ flagged: [null, { title: "sem url" }] }), []);
  });

  it("uma nota por item, com as duas URLs", () => {
    const notes = formatOfficialSwapNotes({
      suggestions: [
        { highlight_url: "https://a.com/x", official_url: "https://openai.com/y", match_type: "jaccard" },
        { highlight_url: "https://b.com/x", official_url: "https://google.com/y" },
      ],
    });
    assert.equal(notes.length, 2);
    assert.ok(notes[0].includes("https://a.com/x → https://openai.com/y [jaccard]"));
    assert.ok(!notes[1].includes("["));
    const src = formatHighlightSourceNotes({ flagged: [{ url: "https://c.com/z" }] });
    assert.equal(src.length, 1);
    assert.ok(src[0].includes("https://c.com/z") && !src[0].includes("fonte primária provável"));
  });
});

describe("stage1ValidatorWarningLines (#10448) — texto do warning no relatório", () => {
  it("lista name: message só das assertions warn", () => {
    const lines = stage1ValidatorWarningLines({
      assertions: [
        { name: "outputs_present", status: "ok", message: "ok" },
        { name: "warn_assertion", status: "warn", message: "causa real do aviso" },
        { name: "x", status: "block", message: "bloqueio" },
      ],
    });
    assert.deepEqual(lines, ["warn_assertion: causa real do aviso"]);
  });
  it("shape inesperado → []", () => {
    assert.deepEqual(stage1ValidatorWarningLines(undefined), []);
    assert.deepEqual(stage1ValidatorWarningLines({ assertions: "x" }), []);
  });
});
