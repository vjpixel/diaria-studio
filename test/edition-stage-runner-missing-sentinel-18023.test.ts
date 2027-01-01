/**
 * #18023: stage que sai 0 sem gravar a sentinela guarda o fim da saída e repete
 * uma vez, sozinho.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MIN_RETRY_BUDGET_MS,
  MISSING_SENTINEL_TAIL_CHARS,
  RETRY_DEADLINE_MARGIN_MS,
  runEditionStages,
  saveMissingSentinelTail,
  STAGE_PLAN,
} from "../scripts/lib/edition-stage-runner.ts";
import { createAgyStageExec } from "../scripts/lib/agy-stage-exec.ts";

describe("#18023 saída 0 sem sentinela", () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  function run(completesOnCall: number) {
    const editionDir = mkdtempSync(join(tmpdir(), "stage-18023-"));
    dirs.push(editionDir);
    let calls = 0;
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      execFn: (() => {
        calls++;
        return `parei aguardando inspecao de link-verify-all.json (chamada ${calls})`;
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: () =>
        calls >= completesOnCall ? { ok: true } : { ok: false, reason: "sentinel_missing" },
      onProgress: () => {},
    });
    const log = readFileSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log"), "utf8");
    return { result, calls, log };
  }

  it("repete uma vez, guarda o fim da 1ª saída e conclui", () => {
    const { result, calls, log } = run(2);
    assert.equal(calls, 2);
    assert.equal(result.exitCode, 0);
    assert.equal(result.outcomes[0].status, "ok");
    assert.match(log, /tentativa 1 ===\nparei aguardando inspecao de link-verify-all\.json \(chamada 1\)/);
    assert.doesNotMatch(log, /chamada 2/);
  });

  it("se a repetição também não conclui, falha como antes", () => {
    const { result, calls, log } = run(Number.POSITIVE_INFINITY);
    assert.equal(calls, 2);
    assert.equal(result.exitCode, 1);
    assert.equal(result.failedStage, 2);
    assert.match(result.outcomes[0].failureTail ?? "", /sentinela não foi escrita/);
    assert.match(log, /chamada 1[\s\S]*chamada 2/);
  });

  for (const reason of ["outputs_missing", "sentinel_malformed"] as const) {
    it(`${reason} (sentinela em disco) não repete nem grava o log`, () => {
      const editionDir = mkdtempSync(join(tmpdir(), "stage-18023-"));
      dirs.push(editionDir);
      let calls = 0;
      const result = runEditionStages({
        aammdd: "261231",
        repoRootAbs: editionDir,
        editionDir,
        env: {},
        resolveClaudeBin: () => "/fake/bin/claude",
        plan: STAGE_PLAN.filter((s) => s.stage === 2),
        execFn: (() => {
          calls++;
          return "fim";
        }) as unknown as typeof import("node:child_process").execFileSync,
        assertSentinelFn: () =>
          reason === "outputs_missing"
            ? { ok: false, reason, missingOutputs: ["02-reviewed.md"] }
            : { ok: false, reason, path: join(editionDir, "_internal", ".step-2-done.json"), detail: "json inválido" },
        onProgress: () => {},
      });
      assert.equal(calls, 1);
      assert.equal(result.exitCode, 1);
      assert.equal(existsSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log")), false);
    });
  }

  function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), "stage-18023-"));
    dirs.push(dir);
    return dir;
  }

  it("segredo atravessando a fronteira do corte não deixa pedaço no arquivo", () => {
    const dir = tmp();
    // Falso e montado em partes: não é credencial de lugar nenhum.
    const body = "FalsoNaoReal0123456789QWERTYuiop";
    const secret = ["sk", body].join("-");
    // O corte cru cairia a 15 caracteres do fim do segredo.
    const text = `inicio ${secret}` + " .".repeat(MISSING_SENTINEL_TAIL_CHARS).slice(0, MISSING_SENTINEL_TAIL_CHARS - 15);
    assert.ok(text.slice(-MISSING_SENTINEL_TAIL_CHARS).startsWith(body.slice(-15)));
    const rel = saveMissingSentinelTail(dir, 2, 1, text);
    const saved = readFileSync(join(dir, rel!), "utf8");
    for (let i = 0; i + 5 <= body.length; i++) assert.ok(!saved.includes(body.slice(i, i + 5)), body.slice(i, i + 5));
    assert.match(saved, /DACTED\]/);
  });

  it("falha de gravação devolve null", () => {
    const file = join(tmp(), "nao-e-pasta");
    writeFileSync(file, "x");
    assert.equal(saveMissingSentinelTail(file, 2, 1, "fim"), null);
  });

  it("falha de gravação não impede a repetição", () => {
    const editionDir = tmp();
    mkdirSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log"), { recursive: true });
    let calls = 0;
    const progress: string[] = [];
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      execFn: (() => {
        calls++;
        return "fim";
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: () => (calls >= 2 ? { ok: true } : { ok: false, reason: "sentinel_missing" }),
      onProgress: (m) => progress.push(m),
    });
    assert.equal(calls, 2);
    assert.equal(result.exitCode, 0);
    assert.ok(progress.some((m) => m.includes("não consegui gravar")));
  });

  /** Relógio falso: cada tentativa consome `firstMs`/`retryMs` antes de devolver. */
  function runWithDeadline(opts: { deadlineMin: number; firstMin: number; retry?: "timeout" | "background" }) {
    const editionDir = tmp();
    let now = 0;
    const timeouts: (number | undefined)[] = [];
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      nowMs: () => now,
      deadlineMs: opts.deadlineMin * 60_000,
      execFn: ((_bin: string, args: string[]) => {
        // Na repetição o comando passa pelo supervisor, e o prazo é o 2º argumento dele.
        const limit = args[0]?.endsWith("tree-kill-exec.mjs") ? Number(args[1]) : undefined;
        timeouts.push(limit);
        if (timeouts.length === 1) {
          now += opts.firstMin * 60_000;
          return "fim da primeira";
        }
        now += limit ?? 0;
        throw Object.assign(new Error("spawnSync claude ETIMEDOUT"), { code: "ETIMEDOUT", status: null });
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: () => ({ ok: false, reason: "sentinel_missing" }),
      onProgress: () => {},
    });
    const log = readFileSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log"), "utf8");
    return { result, timeouts, log, tail: result.outcomes[0].failureTail ?? "" };
  }

  it("1ª tentativa longa (5403 s) ainda repete, com o tempo que resta", () => {
    const { timeouts, tail, result, log } = runWithDeadline({ deadlineMin: 120, firstMin: 5403 / 60 });
    assert.equal(timeouts.length, 2);
    assert.equal(timeouts[0], undefined);
    assert.equal(timeouts[1], 120 * 60_000 - 5_403_000 - RETRY_DEADLINE_MARGIN_MS);
    assert.equal(result.exitCode, 1);
    assert.match(tail, /repetição interrompida no prazo de quem chama/);
    assert.match(tail, /fim da saída em _internal\/stage-2-sem-sentinela\.log/);
    assert.match(log, /tentativa 1 ===\nfim da primeira[\s\S]*tentativa 2 ===[\s\S]*ETIMEDOUT/);
  });

  it("abaixo do mínimo até o prazo: não repete e cita o arquivo", () => {
    const { timeouts, tail, result } = runWithDeadline({ deadlineMin: 100, firstMin: 100 - MIN_RETRY_BUDGET_MS / 60_000 + 1 });
    assert.equal(timeouts.length, 1);
    assert.equal(result.exitCode, 1);
    assert.match(tail, /sem repetição: restam 6 min/);
    assert.match(tail, /fim da saída em _internal\/stage-2-sem-sentinela\.log/);
  });

  it("exceção background-wait com pouco prazo: não repete e grava a saída", () => {
    const editionDir = tmp();
    let now = 0;
    let calls = 0;
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      nowMs: () => now,
      deadlineMs: 60 * 60_000,
      execFn: (() => {
        calls++;
        now += 55 * 60_000;
        throw Object.assign(new Error("saiu 1"), { status: 1, stderr: "waiting for the background task" });
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: () => ({ ok: false, reason: "sentinel_missing" }),
      onProgress: () => {},
    });
    assert.equal(calls, 1);
    const tail = result.outcomes[0].failureTail ?? "";
    assert.match(tail, /sem repetição: restam 5 min/);
    assert.match(tail, /fim da saída em _internal/);
    assert.match(readFileSync(join(editionDir, "_internal", "stage-2-sem-sentinela.log"), "utf8"), /background task/);
  });

  it("caso da #18023: Etapa 1 antes na mesma chamada e 5403 s na Etapa 2 ainda repete", () => {
    // 261231: runner por volta de 15:41:40 UTC, fim da Etapa 1 às 16:02:18 (stage-status.json).
    const stage1Ms = 1_238_000;
    const editionDir = tmp();
    let now = 0;
    const calls: string[] = [];
    let stage1Done = false;
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => "/fake/bin/claude",
      plan: STAGE_PLAN.filter((s) => s.stage <= 2),
      nowMs: () => now,
      deadlineMs: 120 * 60_000,
      execFn: ((_bin: string, args: string[]) => {
        const prompt = args[args.length - 1];
        calls.push(prompt.split(" ")[0]);
        if (prompt.startsWith("/diaria-1-pesquisa")) {
          now += stage1Ms;
          stage1Done = true;
        } else {
          now += calls.length === 2 ? 5_403_000 : 279_000;
        }
        return "fim";
      }) as unknown as typeof import("node:child_process").execFileSync,
      assertSentinelFn: (_dir, stage) =>
        (stage === 1 ? stage1Done : calls.length >= 3) ? { ok: true } : { ok: false, reason: "sentinel_missing" },
      onProgress: () => {},
    });
    assert.deepEqual(calls, ["/diaria-1-pesquisa", "/diaria-2-escrita", "/diaria-2-escrita"]);
    assert.equal(result.exitCode, 0);
  });

  it("repetição com claude: o prazo encerra também o neto do processo", { skip: process.platform === "win32" }, async () => {
    const editionDir = tmp();
    const first = join(editionDir, "primeira");
    const orphan = join(editionDir, "neto-sobreviveu");
    const bin = join(editionDir, "claude-falso.sh");
    writeFileSync(
      bin,
      `#!/bin/sh\n[ -f '${first}' ] || { : > '${first}'; exit 0; }\n( /bin/sleep 4; : > '${orphan}' ) &\nwait\n`,
      { mode: 0o755 },
    );
    let now = 0;
    const deadlineMs = 60 * 60_000;
    const result = runEditionStages({
      aammdd: "261231",
      repoRootAbs: editionDir,
      editionDir,
      env: {},
      resolveClaudeBin: () => bin,
      plan: STAGE_PLAN.filter((s) => s.stage === 2),
      nowMs: () => now,
      deadlineMs,
      assertSentinelFn: () => ({ ok: false, reason: "sentinel_missing" }),
      // O relógio avança depois da decisão de repetir: sobra 1,5 s de prazo real.
      onProgress: (m) => {
        if (m.includes("retry")) now = deadlineMs - RETRY_DEADLINE_MARGIN_MS - 1_500;
      },
    });
    assert.match(result.outcomes[0].failureTail ?? "", /repetição interrompida no prazo de quem chama/);
    await new Promise((done) => setTimeout(done, 4_000));
    assert.equal(existsSync(orphan), false);
  });

  it("o backend agy respeita um prazo menor que o teto próprio", () => {
    const seen: number[] = [];
    const exec = createAgyStageExec(
      ((_c: string, _a: string[], o: { timeout: number }) => {
        seen.push(o.timeout);
        // Forma `stream-json` que `findAgyResult` lê, como na captura real do agy (#17652).
        return JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "ok" } });
      }) as unknown as typeof import("node:child_process").execFileSync,
      () => true,
    );
    const call = (timeout?: number) =>
      exec("claude", ["--print", "--", "/diaria-2-escrita 261231"], { ...(timeout ? { timeout } : {}) });
    call(60_000);
    call();
    assert.deepEqual(seen, [60_000, 92 * 60_000]);
  });
});
