/**
 * test/geo-codex-auth-alarm-14555.test.ts (#14555)
 *
 * Regressão do teste em paralelo openai × codex: nos domingos 06 e 13/12/2026
 * o provedor `codex` falhou em 96 de 96 consultas com
 * `workspace routing discovery unauthorized (401)` (login ChatGPT recusado).
 * As falhas viraram `errorKind: "provider"` e só o AVISO de falha total por
 * rodada saiu no log; nenhum alarme chegou ao editor e o comparativo (passo 3)
 * ficou sem dado.
 *
 * Trava:
 *   1. `classifyCodexFailure` reconhece login recusado como `"auth"` (cota
 *      continua `"quota"`, o resto `"provider"`).
 *   2. O histórico gravado antes do fix é reclassificado na LEITURA
 *      (`effectiveCodexErrorKind`), sem tocar outros providers.
 *   3. `detectPersistentErrorKindProviders(…, "auth")` pega rodadas seguidas.
 *   4. CLI: 2 rodadas seguidas de 401 no codex imprimem o ERRO com a ação
 *      (`codex login`); 1 rodada só não imprime.
 *
 * Nunca chama o `codex` real nem rede: runner injetado, sem API keys.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyCodexFailure, queryCodex, CODEX_GEO_DEFAULTS, type CodexRunner } from "../scripts/lib/geo-codex-provider.ts";
import { detectPersistentErrorKindProviders, GEO_PROVIDERS, type GeoProviderId } from "../scripts/lib/geo-citation-monitor.ts";
import { effectiveCodexErrorKind, main, setCodexRunnerForTest } from "../scripts/geo-citation-monitor.ts";

/** Texto real gravado no `history.jsonl` em 06 e 13/12/2026. */
const REAL_401 =
  "codex: exit 1: ting... 3/5 (workspace routing discovery unauthorized (401)) | Reconnecting... 4/5 (workspace routing discovery unauthorized (401)) | Reconnecting... 5/5 (workspace routing discovery unauthorized (401)) | workspace routing discovery unauthorized (401) | workspace routing discovery unauthorized (401)";

const STDERR_401 =
  "Reconnecting... 1/5 (workspace routing discovery unauthorized (401))\nworkspace routing discovery unauthorized (401)\n";

function failingRunner(stderr: string, onCall?: () => void): CodexRunner {
  return async () => {
    onCall?.();
    return { status: 1, stdout: "", stderr };
  };
}

describe("#14555 — login ChatGPT recusado vira errorKind auth", () => {
  it("classifica o 401 real e as variantes de sessão expirada", () => {
    assert.equal(classifyCodexFailure(REAL_401), "auth");
    assert.equal(classifyCodexFailure("Not logged in. Please run `codex login`."), "auth");
    assert.equal(classifyCodexFailure("Your access token could not be refreshed: refresh_token expired"), "auth");
    assert.equal(classifyCodexFailure("API key login is disabled. Use ChatGPT login instead."), "auth");
  });

  it("cota segue quota e falha genérica segue provider", () => {
    assert.equal(classifyCodexFailure("You've hit your usage limit. Try again later."), "quota");
    assert.equal(classifyCodexFailure("model not supported"), "provider");
    assert.equal(classifyCodexFailure("stream disconnected before completion"), "provider");
  });

  it("queryCodex com exit 1 e o 401 no stderr devolve auth, nunca 'não citado'", async () => {
    const r = await queryCodex("pergunta", CODEX_GEO_DEFAULTS, failingRunner(STDERR_401));
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.errorKind, "auth");
  });
});

describe("#14555 — reclassificação na leitura do histórico", () => {
  it("codex gravado como provider com 401 vira auth", () => {
    assert.equal(effectiveCodexErrorKind({ provider: "codex", error: REAL_401, errorKind: "provider" }), "auth");
  });

  it("não toca outros providers, outros kinds nem registro sem erro", () => {
    assert.equal(effectiveCodexErrorKind({ provider: "openai", error: "HTTP 401: unauthorized", errorKind: "http" }), "http");
    assert.equal(effectiveCodexErrorKind({ provider: "codex", error: REAL_401, errorKind: "network" }), "network");
    assert.equal(effectiveCodexErrorKind({ provider: "codex", error: "model not supported", errorKind: "provider" }), "provider");
    assert.equal(effectiveCodexErrorKind({ provider: "codex", errorKind: undefined }), undefined);
  });
});

describe("#14555 — detector de rodadas seguidas por errorKind", () => {
  const rec = (date: string, provider: GeoProviderId, errorKind?: "auth" | "quota") => ({
    date,
    provider,
    error: errorKind ? "x" : undefined,
    errorKind,
  });

  it("2 rodadas 100% auth alarmam; 1 rodada não", () => {
    const two = [rec("2026-12-06", "codex", "auth"), rec("2026-12-13", "codex", "auth")];
    assert.deepEqual(detectPersistentErrorKindProviders(two, "auth"), ["codex"]);
    assert.deepEqual(detectPersistentErrorKindProviders(two.slice(1), "auth"), []);
  });

  it("rodada com 1 resposta válida quebra a sequência; quota não conta como auth", () => {
    const partial = [rec("2026-12-06", "codex", "auth"), rec("2026-12-13", "codex", "auth"), rec("2026-12-13", "codex")];
    assert.deepEqual(detectPersistentErrorKindProviders(partial, "auth"), []);
    const quota = [rec("2026-12-06", "codex", "quota"), rec("2026-12-13", "codex", "quota")];
    assert.deepEqual(detectPersistentErrorKindProviders(quota, "auth"), []);
  });
});

describe("#14555 — CLI alarma login recusado persistente", () => {
  const KEYS = GEO_PROVIDERS.map((p) => p.envKey);
  let saved: Record<string, string | undefined> = {};
  let originalArgv: string[] = [];
  let originalLog: typeof console.log;
  let originalWarn: typeof console.warn;
  let originalError: typeof console.error;
  let errors: string[] = [];
  let tmp = "";

  beforeEach(() => {
    saved = {};
    for (const k of KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    originalArgv = process.argv;
    originalLog = console.log;
    originalWarn = console.warn;
    originalError = console.error;
    errors = [];
    console.log = () => {};
    console.warn = () => {};
    console.error = (...a: unknown[]) => errors.push(a.map(String).join(" "));
    tmp = mkdtempSync(join(tmpdir(), "geo-codex-auth-"));
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] !== undefined) process.env[k] = saved[k];
      else delete process.env[k];
    }
    process.argv = originalArgv;
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
    setCodexRunnerForTest(undefined);
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Uma rodada anterior do codex como foi gravada em produção antes do fix
   * (`errorKind: "provider"`, painel geral sem o campo). */
  function writePriorRound(path: string, date: string): void {
    const lines = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({
        date,
        ts: `${date}T10:00:00.000Z`,
        provider: "codex",
        model: "codex:gpt-5.6-luna",
        question: `q${i}`,
        cited: false,
        domain: "diar.ia.br",
        snippet: null,
        error: REAL_401,
        errorKind: "provider",
      }),
    );
    writeFileSync(path, lines.join("\n") + "\n", "utf8");
  }

  it("histórico com 1 rodada de 401 + rodada atual de 401 → ERRO com a ação codex login, exit 1", async () => {
    const out = join(tmp, "history.jsonl");
    writePriorRound(out, "2000-01-02");
    setCodexRunnerForTest(failingRunner(STDERR_401));
    process.argv = ["node", "geo-citation-monitor.ts", "--with-codex", "--strict", "--out", out];
    const code = await main();
    assert.equal(code, 1);
    assert.ok(
      errors.some((e) => e.includes("login recusado") && e.includes("codex login")),
      `esperava o ERRO de login persistente, veio: ${errors.join(" || ")}`,
    );
  });

  it("só a rodada atual de 401 (sem histórico) não imprime o alarme persistente", async () => {
    const out = join(tmp, "history.jsonl");
    setCodexRunnerForTest(failingRunner(STDERR_401));
    process.argv = ["node", "geo-citation-monitor.ts", "--with-codex", "--strict", "--out", out];
    await main();
    assert.ok(!errors.some((e) => e.includes("login recusado")), errors.join(" || "));
  });
});
