/**
 * #14849 — Clarice REST devolvendo 0 sugestões até para texto com erro.
 *
 * Pacote semanal 26w49 (05/12/2026): o REST respondeu HTTP 200 com zero
 * sugestões para todos os textos, inclusive para uma sonda com erro proposital
 * feita à mão. Sem a sonda, `clarice-correct.ts` saía com exit 0 e
 * `suggestions_count: 0` (o lote passava como "texto limpo") e o `--rest` da
 * retro semanal registrava a Clarice como `ok`.
 *
 * Cobre: a sonda com erro conhecido antes do lote; 0 sugestões nela vira falha
 * explícita (exit 3, `kind: "probe_empty"`, nada gravado em --out) no CLI e
 * `clarice: "falhou"` na retro; sonda que detecta deixa o lote zerado legítimo
 * passar; sonda que nem responde não cria modo de falha novo.
 * A Clarice nunca é chamada ao vivo (fetch mockado).
 */

import "./_helpers/clarice-probe-on.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLARICE_PROBE_TEXT,
  ClariceProbeEmptyError,
  assertClariceProbeDetects,
  classifyClariceError,
  clariceProbeSwitch,
  resolveClariceProbeSwitch,
  main,
  probeClariceDetects,
} from "../scripts/clarice-correct.ts";
import { markHumanized, runClariceRest, snapshotRaw } from "../scripts/weekly-summaries-passes.ts";
import type { WeeklySummariesFile } from "../scripts/lib/weekly-summaries.ts";

const SUGGESTION = [{ from: "excessão", to: "exceção" }];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function bodyText(init: RequestInit | undefined): string {
  const parsed = JSON.parse(String(init?.body)) as { paragraphs: { description: string }[] };
  return parsed.paragraphs[0].description;
}

/** fetch que responde a sonda com `probe` e o resto do lote com `batch`; registra os textos enviados. */
function routedFetch(probe: () => Response, batch: () => Response, sent: string[]): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const text = bodyText(init);
    sent.push(text);
    return text === CLARICE_PROBE_TEXT ? probe() : batch();
  }) as typeof fetch;
}

describe("sonda de erro conhecido (#14849)", () => {
  it("o texto da sonda carrega erros de ortografia e concordância", () => {
    assert.match(CLARICE_PROBE_TEXT, /excessão/);
    assert.match(CLARICE_PROBE_TEXT, /concerteza/);
    assert.match(CLARICE_PROBE_TEXT, /Os aluno chegou/);
  });

  it("sugestão na sonda → detected, e o texto enviado é o da sonda", async () => {
    const sent: string[] = [];
    const r = await probeClariceDetects({
      apiKey: "k",
      fetchImpl: routedFetch(() => jsonResponse(SUGGESTION), () => jsonResponse([]), sent),
    });
    assert.equal(r.status, "detected");
    assert.equal(r.status === "detected" && r.suggestionsCount, 1);
    assert.deepEqual(sent, [CLARICE_PROBE_TEXT]);
  });

  it("HTTP 200 com 0 sugestões → empty; assert lança ClariceProbeEmptyError (kind probe_empty)", async () => {
    const fetchImpl = (async () => jsonResponse({ paragraphs: [{ suggestions: [] }] })) as unknown as typeof fetch;
    assert.equal((await probeClariceDetects({ apiKey: "k", fetchImpl })).status, "empty");
    await assert.rejects(
      () => assertClariceProbeDetects({ apiKey: "k", fetchImpl }),
      (e: unknown) => e instanceof ClariceProbeEmptyError && classifyClariceError(e).kind === "probe_empty",
    );
  });

  it("sonda sem resposta válida (HTTP 500) → error, sem lançar", async () => {
    const fetchImpl = (async () => new Response("boom", { status: 500 })) as unknown as typeof fetch;
    const r = await assertClariceProbeDetects({ apiKey: "k", fetchImpl });
    assert.equal(r.status, "error");
    assert.equal(r.status === "error" && r.reason.kind, "http");
  });
});

/** Roda o `main()` do clarice-correct.ts num tmpDir com fetch mockado. */
async function runMain(
  fetchImpl: typeof fetch,
  extraArgs: string[] = [],
): Promise<{ code: number; stdout: string[]; outPath: string; events: Record<string, unknown>[] }> {
  const tmpDir = mkdtempSync(join(tmpdir(), "clarice-14849-cli-"));
  const inPath = join(tmpDir, "in.md");
  const outPath = join(tmpDir, "out.json");
  writeFileSync(inPath, "Um parágrafo de teste que a Clarice deveria revisar.\n");
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  const originalArgv = process.argv;
  const originalApiKey = process.env.CLARICE_API_KEY;
  const originalExit = process.exit;
  const originalLog = console.log;
  const originalError = console.error;
  const stdout: string[] = [];
  let code = 0;
  globalThis.fetch = fetchImpl;
  process.env.CLARICE_API_KEY = "test-key";
  process.chdir(tmpDir);
  process.argv = ["node", "clarice-correct.ts", "--in", inPath, "--out", outPath, "--edition", "999999", ...extraArgs];
  console.log = (...a: unknown[]) => { stdout.push(a.join(" ")); };
  console.error = () => {};
  (process as { exit: (c?: number) => never }).exit = (c?: number): never => {
    code = c ?? 0;
    throw Object.assign(new Error("__mock_exit__"), { __mockExit: true });
  };
  try {
    await main().catch((e: { __mockExit?: boolean }) => { if (!e.__mockExit) throw e; });
    const logPath = join(tmpDir, "data", "run-log.jsonl");
    const events = existsSync(logPath)
      ? readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
      : [];
    const outExists = existsSync(outPath);
    return { code, stdout, outPath: outExists ? readFileSync(outPath, "utf8") : "", events };
  } finally {
    console.log = originalLog;
    console.error = originalError;
    process.exit = originalExit;
    globalThis.fetch = originalFetch;
    process.chdir(originalCwd);
    process.argv = originalArgv;
    if (originalApiKey === undefined) delete process.env.CLARICE_API_KEY;
    else process.env.CLARICE_API_KEY = originalApiKey;
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("clarice-correct.ts CLI com a sonda (#14849)", () => {
  it("regressão: serviço zerando TUDO → exit 3 probe_empty, nada gravado, lote não enviado", async () => {
    const sent: string[] = [];
    const r = await runMain(routedFetch(() => jsonResponse([]), () => jsonResponse([]), sent));
    assert.equal(r.code, 3, "0 sugestões na sonda é falha, nunca exit 0 com suggestions_count 0");
    const failure = JSON.parse(r.stdout[r.stdout.length - 1]) as { failure: { kind: string } };
    assert.equal(failure.failure.kind, "probe_empty");
    assert.equal(r.outPath, "", "nada gravado em --out");
    assert.deepEqual(sent, [CLARICE_PROBE_TEXT], "só a sonda: o lote nem é enviado");
    const probe = r.events.filter((e) => e.message === "clarice_probe");
    assert.equal(probe.length, 1);
    assert.equal((probe[0].details as { status: string }).status, "empty");
    const failed = r.events.filter((e) => e.message === "clarice_rest_failed");
    assert.equal((failed[0].details as { kind: string }).kind, "probe_empty");
  });

  it("sonda detecta e o lote volta zerado → exit 0 (texto limpo de verdade)", async () => {
    const sent: string[] = [];
    const r = await runMain(routedFetch(() => jsonResponse(SUGGESTION), () => jsonResponse([]), sent));
    assert.equal(r.code, 0);
    assert.equal(JSON.parse(r.outPath).length, 0);
    assert.equal(sent[0], CLARICE_PROBE_TEXT, "a sonda vai ANTES do lote");
    assert.equal(sent.length, 2);
    const probe = r.events.filter((e) => e.message === "clarice_probe");
    assert.equal((probe[0].details as { status: string }).status, "detected");
  });

  it("sonda sem resposta válida → warn e o lote segue", async () => {
    const sent: string[] = [];
    const r = await runMain(
      routedFetch(() => new Response("boom", { status: 503 }), () => jsonResponse([{ from: "a", to: "b" }]), sent),
    );
    assert.equal(r.code, 0);
    assert.equal(sent.length, 2);
    const probe = r.events.filter((e) => e.message === "clarice_probe");
    assert.equal(probe[0].level, "warn");
  });

  it("regressão (review da PR #14892): env CLARICE_PROBE=off desliga a sonda sem a flag (cobre Stage 2 e clarice-pending)", async () => {
    const prev = process.env.CLARICE_PROBE;
    process.env.CLARICE_PROBE = "off";
    try {
      const sent: string[] = [];
      const r = await runMain(routedFetch(() => jsonResponse([]), () => jsonResponse([]), sent));
      assert.equal(r.code, 0, "sonda desligada: o lote zerado não para o pipeline");
      assert.equal(sent.length, 1);
      assert.notEqual(sent[0], CLARICE_PROBE_TEXT);
      const probe = r.events.filter((e) => e.message === "clarice_probe");
      assert.deepEqual(probe[0].details, { status: "disabled", source: "env" });
    } finally {
      if (prev === undefined) delete process.env.CLARICE_PROBE;
      else process.env.CLARICE_PROBE = prev;
    }
  });

  it("probe_empty sai como error UMA vez (clarice_rest_failed); o clarice_probe fica warn", async () => {
    const r = await runMain(routedFetch(() => jsonResponse([]), () => jsonResponse([]), []));
    assert.equal(r.code, 3);
    assert.equal(r.events.filter((e) => e.level === "error").length, 1);
  });

  it("--no-probe desliga a sonda", async () => {
    const sent: string[] = [];
    const r = await runMain(routedFetch(() => jsonResponse([]), () => jsonResponse([]), sent), ["--no-probe"]);
    assert.equal(r.code, 0);
    assert.equal(sent.length, 1);
    assert.notEqual(sent[0], CLARICE_PROBE_TEXT);
  });
});

function summaries(): WeeklySummariesFile {
  const d: WeeklySummariesFile = {
    carouselKey: "261205-clicked",
    items: [
      { url: "https://example.com/a", title: "Título A sobre um modelo", summary: "Resumo curto do primeiro item da semana." },
      { url: "https://example.com/b", title: "Título B sobre uma regra", summary: "Resumo curto do segundo item da semana." },
    ],
  };
  snapshotRaw(d);
  markHumanized(d);
  return d;
}

const FAST = { maxAttempts: 1, timeoutMs: 1000, baseBackoffMs: 0 };

describe("weekly-summaries-passes --rest com a sonda (#14849)", () => {
  it("regressão: serviço zerando tudo → clarice falhou, nunca ok com 0 sugestões", async () => {
    const d = summaries();
    const sent: string[] = [];
    const r = await runClariceRest(d, {
      apiKey: "k",
      fetchImpl: routedFetch(() => jsonResponse([]), () => jsonResponse([]), sent),
      policy: FAST,
    });
    assert.equal(r.ok, false);
    assert.match(r.ok ? "" : r.reason, /sonda/);
    assert.equal(d.passes?.clarice, "falhou");
    assert.deepEqual(sent, [CLARICE_PROBE_TEXT]);
  });

  it("sonda detecta → os resumos zerados passam como ok", async () => {
    const d = summaries();
    const sent: string[] = [];
    const r = await runClariceRest(d, {
      apiKey: "k",
      fetchImpl: routedFetch(() => jsonResponse(SUGGESTION), () => jsonResponse([]), sent),
      policy: FAST,
    });
    assert.equal(r.ok, true);
    assert.equal(sent.length, 3, "sonda + 1 chamada por resumo");
    assert.equal(d.passes?.clarice, "ok");
  });
});


describe("kill switch da sonda (#14849, review da PR #14892)", () => {
  it("default (nada configurado) = ligada", () => {
    assert.deepEqual(resolveClariceProbeSwitch({}), { enabled: true });
    assert.deepEqual(resolveClariceProbeSwitch({ config: { clarice_probe: { enabled: true } } }), { enabled: true });
  });

  it("flag --no-probe, env e config desligam, nessa precedência", () => {
    assert.deepEqual(resolveClariceProbeSwitch({ noProbeFlag: true, envValue: "off" }), { enabled: false, source: "flag" });
    for (const v of ["off", "OFF", "0", "false", "no", " off "]) {
      assert.deepEqual(resolveClariceProbeSwitch({ envValue: v }), { enabled: false, source: "env" }, v);
    }
    assert.deepEqual(
      resolveClariceProbeSwitch({ config: { clarice_probe: { enabled: false } } }),
      { enabled: false, source: "config" },
    );
  });

  it("env com outro valor e config malformado deixam a sonda ligada", () => {
    assert.deepEqual(resolveClariceProbeSwitch({ envValue: "on" }), { enabled: true });
    assert.deepEqual(resolveClariceProbeSwitch({ config: { clarice_probe: "off" } }), { enabled: true });
    assert.deepEqual(resolveClariceProbeSwitch({ config: { clarice_probe: { enabled: "false" } } }), { enabled: true });
    assert.deepEqual(resolveClariceProbeSwitch({ config: null }), { enabled: true });
  });

  it("clariceProbeSwitch lê o platform.config.json (enabled: false desliga; arquivo ilegível = ligada)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "clarice-14849-switch-"));
    try {
      const cfg = join(tmp, "platform.config.json");
      writeFileSync(cfg, JSON.stringify({ clarice_probe: { enabled: false } }));
      assert.deepEqual(clariceProbeSwitch({ env: {}, configPath: cfg }), { enabled: false, source: "config" });
      writeFileSync(cfg, "{ não é json");
      assert.deepEqual(clariceProbeSwitch({ env: {}, configPath: cfg }), { enabled: true });
      assert.deepEqual(clariceProbeSwitch({ env: {}, configPath: join(tmp, "ausente.json") }), { enabled: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("o platform.config.json do repo declara clarice_probe com enabled booleano", () => {
    // Ligada ou desligada é escolha do editor; o CI não trava o kill switch.
    const cfg = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
    assert.equal(typeof cfg.clarice_probe?.enabled, "boolean");
  });

  it("runClariceRest da retro respeita o switch quando probe é omitido", async () => {
    const prev = process.env.CLARICE_PROBE;
    process.env.CLARICE_PROBE = "off";
    try {
      const d = summaries();
      const sent: string[] = [];
      const r = await runClariceRest(d, {
        apiKey: "k",
        fetchImpl: routedFetch(() => jsonResponse([]), () => jsonResponse([]), sent),
        policy: FAST,
      });
      assert.equal(r.ok, true);
      assert.ok(!sent.includes(CLARICE_PROBE_TEXT), "a sonda não foi enviada");
    } finally {
      if (prev === undefined) delete process.env.CLARICE_PROBE;
      else process.env.CLARICE_PROBE = prev;
    }
  });
});
