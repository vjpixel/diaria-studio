/**
 * test/meta-capi-cannot-verify-16625.test.ts (#16625)
 *
 * O alarme da CAPI passou 104 execuções sem conseguir verificar nada, saindo 0
 * em silêncio. Três leituras seguidas com 400 abrem uma issue; uma leitura boa
 * zera a contagem e a issue fecha. Meta, `gh` e e-mail são injetados.
 *
 * Fixtures: erro no formato de
 * https://developers.facebook.com/docs/graph-api/guides/error-handling/
 * (`error.message`/`code`), com o texto observado na #16625; `/stats` conforme
 * as fontes citadas em `meta-capi-staleness-7776.test.ts`.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { main, type MainDeps } from "../scripts/meta-capi-staleness-alarm.ts";
import type { GhRunFn } from "../scripts/lib/alarm-issues.ts";

const NOW = new Date("2026-12-23T23:05:00Z");

const forbidden = (async () =>
  new Response(JSON.stringify({ error: { code: 100, message: "(#100) Missing Permission" } }), {
    status: 400,
  })) as unknown as typeof fetch;
const unavailable = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
const healthy = (async () =>
  new Response(
    JSON.stringify({
      data: [{ aggregation: "event", start_time: NOW.toISOString(), data: [{ value: "CompleteRegistration", count: 1 }] }],
    }),
    { status: 200 },
  )) as unknown as typeof fetch;

describe("#16625 — 'não foi possível verificar' vira issue na 3ª vez", () => {
  let dataDir: string;
  let calls: string[][];
  let exitBefore: typeof process.exitCode;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), "capi-blind-16625-"));
    calls = [];
    exitBefore = process.exitCode;
  });
  afterEach(() => {
    process.exitCode = exitBefore;
    rmSync(dataDir, { recursive: true, force: true });
  });

  const run: GhRunFn = (args) => {
    calls.push(args);
    const stdout =
      args[1] === "create"
        ? "https://github.com/x/y/issues/901\n"
        : args[1] === "view"
          ? JSON.stringify({ state: "OPEN", labels: [] })
          : "[]";
    return { status: 0, stdout, stderr: "" } as ReturnType<GhRunFn>;
  };
  const exec = (fetchImpl: typeof fetch, over: Partial<MainDeps> = {}) =>
    main({
      argv: [],
      env: { META_CAPI_READ_TOKEN: "tok" },
      checkVersion: async () => [],
      now: NOW,
      dataDir,
      fetchImpl,
      run,
      notify: (async () => ({ qualifying: [], emailSent: false, emailPolicy: "urgent_only" })) as never,
      ...over,
    });
  const of = (verb: string) => calls.filter((a) => a[0] === "issue" && a[1] === verb);
  const streak = () =>
    JSON.parse(readFileSync(join(dataDir, "aquisicao", ".meta-capi-cannot-verify.json"), "utf8")).streak;

  it("abre na 3ª, com o motivo da Meta; a 4ª reusa", async () => {
    await exec(forbidden);
    await exec(forbidden);
    assert.equal(calls.length, 0);
    await exec(forbidden);
    assert.equal(of("create").length, 1);
    const text = of("create")[0]!.join("\n");
    assert.match(text, /código 100/);
    assert.match(text, /Missing Permission/);
    assert.match(text, /Falha permanente/);
    assert.doesNotMatch(text, /Bearer|access_token/);
    await exec(forbidden);
    assert.equal(of("create").length, 1);
  });

  it("um 5xx no meio não troca o diagnóstico nem abre outra issue", async () => {
    await exec(forbidden);
    await exec(forbidden);
    await exec(unavailable);
    await exec(unavailable);
    assert.equal(of("create").length, 1);
    assert.match(of("create")[0]!.join("\n"), /Falha permanente/);
  });

  it("400 ×3 seguido de vazio ×3: a mesma issue passa a dizer que o envio pode estar parado", async () => {
    const empty = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as unknown as typeof fetch;
    for (let i = 0; i < 3; i++) await exec(forbidden);
    for (let i = 0; i < 3; i++) await exec(empty);
    assert.equal(of("create").length, 1);
    const comments = of("comment").map((a) => a.join("\n"));
    assert.equal(comments.length, 1, "um comentário na mudança, nenhum por execução");
    assert.match(comments[0]!, /envio pode estar parado/);
    assert.doesNotMatch(comments[0]!, /não quer dizer que o envio esteja parado/);
  });

  it("leitura com último evento antigo abre a issue de envio parado", async () => {
    const old = (async () =>
      new Response(
        JSON.stringify({
          data: [{ aggregation: "event", start_time: "2026-12-18T19:00:00+0000", data: [{ value: "CompleteRegistration", count: 2 }] }],
        }),
        { status: 200 },
      )) as unknown as typeof fetch;
    await exec(old);
    assert.equal(of("create").length, 1);
    assert.match(of("create")[0]!.join("\n"), /Meta Conversions API parada/);
    assert.match(of("create")[0]!.join("\n"), /há 5 dia/);
  });

  it("três falhas passageiras também contam, e a issue diz que é passageira", async () => {
    for (let i = 0; i < 3; i++) await exec(unavailable);
    assert.match(of("create")[0]!.join("\n"), /Falha passageira/);
  });

  it("leitura boa zera a contagem e fecha na 2ª", async () => {
    for (let i = 0; i < 3; i++) await exec(forbidden);
    await exec(healthy);
    assert.equal(streak(), 0);
    assert.equal(of("close").length, 0);
    await exec(healthy);
    assert.equal(of("close").length, 1);
  });

  it("falha isolada depois de uma leitura boa não conta para fechar", async () => {
    for (let i = 0; i < 3; i++) await exec(forbidden);
    await exec(healthy);
    await exec(forbidden);
    await exec(forbidden);
    assert.equal(of("close").length, 0);
    assert.equal(streak(), 2);
  });

  it("not_configured conta onde a task roda", async () => {
    for (let i = 0; i < 3; i++) await exec(healthy, { env: {} });
    assert.equal(of("create").length, 1);
    assert.match(of("create")[0]!.join("\n"), /META_CAPI_READ_TOKEN/);
  });

  it("CI, --dry-run e clone sem data/ não abrem nem gravam", async () => {
    const missing = join(dataDir, "nao-existe");
    for (let i = 0; i < 3; i++) {
      await exec(forbidden, { env: { CI: "true" } });
      await exec(forbidden, { argv: ["--dry-run"] });
      await exec(forbidden, { dataDir: missing });
    }
    assert.equal(calls.length, 0);
    assert.equal(existsSync(join(dataDir, "aquisicao")), false);
    assert.equal(existsSync(missing), false);
  });

  it("gh falhando sai 1", async () => {
    mkdirSync(join(dataDir, "aquisicao"), { recursive: true });
    const failing = (() => ({ status: 1, stdout: "", stderr: "boom" })) as unknown as GhRunFn;
    for (let i = 0; i < 3; i++) await exec(forbidden, { run: failing });
    assert.equal(process.exitCode, 1);
  });
});
