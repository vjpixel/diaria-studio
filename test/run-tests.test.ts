/**
 * test/run-tests.test.ts (#6495)
 *
 * Cobre o wrapper de descoberta explícita de `scripts/run-tests.ts`: batching
 * puro (`chunk`) e a agregação de exit code em `runTestBatches` (com
 * `spawn` injetado — nunca dispara um `node --test` real dentro do teste).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  chunk,
  runTestBatches,
  shouldRetryBatch,
  parseFailCount,
  parsePassCount,
  formatAggregateSummary,
  hasTestSummary,
  bisectHangingBatch,
  formatBisectResult,
  splitIntoWorkerGroups,
  finalizeExitCode,
  runTestBatchesParallel,
  cleanChildEnv,
  DEFAULT_WORKER_COUNT,
  BATCH_SIZE,
  DEFAULT_BATCH_TIMEOUT_MS,
  DEFAULT_BISECT_BUDGET_MS,
  computeWorkerTimeoutMs,
  pipeWorkerStream,
  killProcessTree,
  wasKilledByTimeout,
  sleepSync,
  DEFAULT_RETRY_DELAY_MS,
  resolvePriority,
  lowerOwnPriority,
  batchSpawnIsolation,
  resolveConcurrencyPlan,
  LOCAL_PROCS_PER_CPU,
  type RunTestBatchesParallelOptions,
} from "../scripts/run-tests.ts";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";

/** Sumário mínimo válido do node:test (reporter tap, o default sem TTY —
 *  mas `parseFailCount`/`hasTestSummary` reconhecem os dois prefixos). Os
 *  testes que simulam um batch "passando de verdade" (#6822: um `status: 0`
 *  sozinho não basta mais) usam esta constante para não duplicar a string
 *  em cada mock. */
const OK_SUMMARY = "# tests 1\n# pass 1\n# fail 0\n";

/** #11447: sinks mudos pros testes que não inspecionam o log do runner.
 *  Sem eles, `runTestBatches`/`finalizeExitCode` caem no `process.stdout`/
 *  `process.stderr` reais e as mensagens dos FIXTURES ("cobertura incompleta
 *  — 0/4 arquivos", "falha ao spawnar ... ETIMEDOUT", "sem sumário") saem no
 *  log do CI com a mesma cara de um travamento real. Na PR #11407 isso foi
 *  lido como "workers pendurados, 0/4 arquivos", quando a falha era 1 teste
 *  comum. Teste que quer ler o log passa o próprio sink DEPOIS do spread, e
 *  o dele vence. */
const QUIET_STREAMS = {
  stdout: { write: (_chunk: string) => true },
  stderr: { write: (_chunk: string) => true },
};

/** #7753: `process.kill(pid, 0)` não manda sinal nenhum — só testa se o
 *  processo existe e é alcançável (mesma convenção POSIX que `kill -0`).
 *  `true` = ainda vivo; `false` = morto (ESRCH) — usado pelo teste de
 *  regressão de vazamento de processo pra confirmar que o neto não ficou
 *  órfão depois do timeout. */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("chunk (#6495)", () => {
  it("parte em batches do tamanho pedido, último batch menor sobra", () => {
    const items = Array.from({ length: 7 }, (_, i) => i);
    assert.deepEqual(chunk(items, 3), [
      [0, 1, 2],
      [3, 4, 5],
      [6],
    ]);
  });

  it("lista vazia produz zero batches", () => {
    assert.deepEqual(chunk([], 10), []);
  });

  it("size maior que a lista produz 1 batch só", () => {
    assert.deepEqual(chunk([1, 2], 100), [[1, 2]]);
  });

  it("size <= 0 lança (guard contra loop infinito)", () => {
    assert.throws(() => chunk([1], 0), /size deve ser > 0/);
    assert.throws(() => chunk([1], -1), /size deve ser > 0/);
  });

  it("BATCH_SIZE é positivo e finito (sanity do valor exportado)", () => {
    assert.ok(BATCH_SIZE > 0 && Number.isFinite(BATCH_SIZE));
  });
});

describe("runTestBatches (#6495) — spawn injetado, nunca roda node --test real", () => {
  it("lista vazia: retorna 0 sem chamar spawn (guard anti-vacuidade é o pretest, não este wrapper)", () => {
    let calls = 0;
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: [],
      spawn: (() => {
        calls++;
        return { status: 0 } as ReturnType<typeof import("node:child_process").spawnSync>;
      }) as typeof import("node:child_process").spawnSync,
    });
    assert.equal(exit, 0);
    assert.equal(calls, 0);
  });

  it("1 batch, spawn retorna status 0 + sumário válido → exit 0", () => {
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 10,
      spawn: (() => ({ status: 0, stdout: OK_SUMMARY, stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
    });
    assert.equal(exit, 0);
  });

  // #7094 — sumário VÁLIDO com `fail 0` + status não-zero era a única
  // atribuição de `exitCode = 1` do arquivo sem nenhuma escrita. O log
  // terminava com `ℹ fail 0` seguido de `exit code 1` e NADA entre os dois,
  // enquanto os dois caminhos vizinhos (batch sem sumário, cobertura parcial
  // do #6822) já gritavam e nomeavam. O exit code sempre esteve certo; o
  // defeito era o silêncio, que treina o re-run reflexivo.
  it("#7094: sumário válido com fail 0 + status != 0 → exit 1 E mensagem nomeada no stderr", () => {
    const written: string[] = [];
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts"],
      batchSize: 10,
      spawn: (() => ({
        status: 1,
        stdout: OK_SUMMARY,
        stderr: "Uncaught Error: boom\n    at algum-lugar\n",
      })) as unknown as typeof import("node:child_process").spawnSync,
      stderr: { write: (c: string) => written.push(c) },
    });
    assert.equal(exit, 1);
    const out = written.join("");
    assert.match(out, /sumário VÁLIDO \(fail 0\) mas exit status 1/);
    assert.match(out, /SEM contabilizar falha/);
    // O tail do stderr do filho é o que distingue as causas possíveis —
    // sem ele a mensagem seria só mais uma afirmação sem evidência.
    assert.match(out, /Uncaught Error: boom/);
  });

  it("#7094: sumário válido com fail 0 e status 0 → exit 0, SEM a mensagem (não vira ruído por batch)", () => {
    const written: string[] = [];
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts"],
      batchSize: 10,
      spawn: (() => ({ status: 0, stdout: OK_SUMMARY, stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
      stderr: { write: (c: string) => written.push(c) },
    });
    assert.equal(exit, 0);
    assert.doesNotMatch(written.join(""), /sumário VÁLIDO/);
  });

  it("2 batches, 1º falha e 2º passa → exit agregado 1, AMBOS batches rodam (nunca aborta cedo)", () => {
    const seenBatches: number[][] = [];
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: [1, 2, 3, 4] as unknown as string[],
      batchSize: 2,
      // Mock deliberadamente sem sumário do node:test — este teste exerce
      // "status != 0 é sempre falha", não a bisecção do #6822 Defeito B.
      // bisectBudgetMs:0 evita que a ausência de sumário (também presente
      // no batch que "passa" aqui) dispare spawns extras e infle a contagem
      // que este teste mede.
      bisectBudgetMs: 0,
      spawn: ((_cmd, args) => {
        const batch = (args as string[]).slice(3); // pula --import tsx --test
        seenBatches.push(batch.map(Number));
        const status = Number(batch[0]) === 1 ? 1 : 0;
        return { status } as ReturnType<typeof import("node:child_process").spawnSync>;
      }) as typeof import("node:child_process").spawnSync,
    });
    assert.equal(exit, 1, "1 batch falhou → agregado deve ser 1");
    assert.equal(seenBatches.length, 2, "os 2 batches devem ter rodado, mesmo após o 1º falhar");
  });

  it("spawn retorna result.error (falha de spawn, não do teste) → tratado como falha, sem lançar", () => {
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts"],
      spawn: (() => ({ error: new Error("ENOENT: spawn boom"), status: null })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
    });
    assert.equal(exit, 1);
  });

  it("args extras (--test-name-pattern) são repassados a cada batch", () => {
    const invocations: string[][] = [];
    runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts", "/c.test.ts"],
      batchSize: 1,
      extraArgs: ["--test-name-pattern", "foo"],
      // Mock sem sumário do node:test — este teste exerce só o repasse de
      // extraArgs, não a bisecção do #6822 Defeito B.
      bisectBudgetMs: 0,
      spawn: ((_cmd, args) => {
        invocations.push(args as string[]);
        return { status: 0 } as ReturnType<typeof import("node:child_process").spawnSync>;
      }) as typeof import("node:child_process").spawnSync,
    });
    assert.equal(invocations.length, 3);
    for (const args of invocations) {
      assert.deepEqual(args.slice(0, 3), ["--import", "tsx", "--test"]);
      assert.ok(args.includes("--test-name-pattern"));
      assert.ok(args.includes("foo"));
    }
  });

  it("todos os batches passam (com sumário válido) → exit 0", () => {
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts", "/c.test.ts", "/d.test.ts"],
      batchSize: 2,
      spawn: (() => ({ status: 0, stdout: OK_SUMMARY, stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
    });
    assert.equal(exit, 0);
  });

  it("passa maxBuffer generoso pro spawn (#6807, review P1) — sem isso, um batch de 150 arquivos " +
    "com stdio:pipe estoura o default de 1 MB do Node e vira falha de spawn falsa ANTES do retry " +
    "de #6495 ter chance de rodar", () => {
    let seenOptions: Record<string, unknown> | undefined;
    runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts"],
      spawn: ((_cmd: unknown, _args: unknown, options: unknown) => {
        seenOptions = options as Record<string, unknown>;
        return { status: 0 } as ReturnType<typeof import("node:child_process").spawnSync>;
      }) as typeof import("node:child_process").spawnSync,
    });
    assert.ok(seenOptions, "spawn não foi chamado");
    const maxBuffer = seenOptions?.maxBuffer;
    assert.ok(
      typeof maxBuffer === "number" && maxBuffer > 1024 * 1024,
      `maxBuffer precisa ser bem acima do default de 1 MB do Node, veio: ${maxBuffer}`,
    );
  });
});

// --- sumário agregado (#7337) ----------------------------------------------

describe("parsePassCount (#7337)", () => {
  it("reconhece o sumário do reporter spec (prefixo ℹ, local/TTY)", () => {
    const output = "ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ duration_ms 12\n";
    assert.equal(parsePassCount(output), 5);
  });

  it("reconhece o sumário do reporter tap (prefixo #, CI/sem TTY)", () => {
    const output = "# tests 5\n# pass 4\n# fail 1\n";
    assert.equal(parsePassCount(output), 4);
  });

  it("nenhum sumário reconhecível → null", () => {
    assert.equal(parsePassCount("output qualquer sem sumário do node:test"), null);
  });
});

describe("formatAggregateSummary (#7337) — pura, distinta do sumário nativo do node:test", () => {
  it("nenhum batch falhou → linha nomeia 'nenhum batch falhou', soma pass/fail de todos", () => {
    const line = formatAggregateSummary({ totalPass: 10, totalFail: 0, failedBatches: [] }, 3);
    assert.match(line, /RESUMO AGREGADO/);
    assert.match(line, /todos os 3 batch\(es\)/);
    assert.match(line, /pass 10, fail 0/);
    assert.match(line, /nenhum batch falhou/);
  });

  it("1 dos N batches falhou → nomeia o batch, não só o total", () => {
    const line = formatAggregateSummary(
      { totalPass: 9, totalFail: 1, failedBatches: ["batch 2/3"] },
      3,
    );
    assert.match(line, /pass 9, fail 1/);
    assert.match(line, /1\/3 batch\(es\) FALHARAM: batch 2\/3/);
  });

  it("vários batches falharam → todos os rótulos aparecem, na ordem", () => {
    const line = formatAggregateSummary(
      { totalPass: 5, totalFail: 3, failedBatches: ["batch 1/4", "batch 3/4"] },
      4,
    );
    assert.match(line, /2\/4 batch\(es\) FALHARAM: batch 1\/4, batch 3\/4/);
  });
});

describe("runTestBatches — sumário agregado reflete TODOS os batches, não só o último (#7337)", () => {
  // Regressão direta do achado da PR #7333: um batch ANTERIOR falha (fail 1),
  // o ÚLTIMO batch passa (fail 0) — o sumário nativo do node:test que
  // aparece no rodapé do log é só o do último, "fail 0", mesmo com exit 1.
  // O sumário AGREGADO precisa refletir a falha real, sempre.
  it("1º batch falha (fail 1), 2º batch (último) passa (fail 0) → agregado soma fail 1 e nomeia o batch 1", () => {
    const written: string[] = [];
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 1,
      bisectBudgetMs: 0,
      spawn: ((_cmd, args) => {
        const batch = (args as string[]).slice(3);
        const isFirstBatch = batch[0] === "/a.test.ts";
        return isFirstBatch
          ? { status: 1, stdout: "# tests 1\n# pass 0\n# fail 1\n", stderr: "" }
          : { status: 0, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
      }) as typeof import("node:child_process").spawnSync,
      stderr: { write: (c: string) => written.push(c) },
    });
    assert.equal(exit, 1, "exit code precisa refletir a falha do 1º batch");
    const out = written.join("");
    // A ÚLTIMA linha de sumário nativo do node:test no log seria a do 2º
    // batch ("fail 0") — é exatamente essa a leitura enganosa que motivou a
    // issue. O agregado precisa aparecer DEPOIS, com o total real.
    assert.match(out, /RESUMO AGREGADO \(todos os 2 batch\(es\)\) — pass 1, fail 1/);
    assert.match(out, /1\/2 batch\(es\) FALHARAM: batch 1\/2/);
  });

  it("todos os batches passam → agregado soma pass corretamente, nenhum batch nomeado como falho", () => {
    const written: string[] = [];
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts", "/c.test.ts"],
      batchSize: 1,
      spawn: (() => ({
        status: 0,
        stdout: "# tests 2\n# pass 2\n# fail 0\n",
        stderr: "",
      })) as unknown as typeof import("node:child_process").spawnSync,
      stderr: { write: (c: string) => written.push(c) },
    });
    assert.equal(exit, 0);
    const out = written.join("");
    assert.match(out, /RESUMO AGREGADO \(todos os 3 batch\(es\)\) — pass 6, fail 0 — nenhum batch falhou/);
  });
});

// --- retry de ERR_MODULE_NOT_FOUND (#6495) --------------------------------

describe("parseFailCount (#6495)", () => {
  it("reconhece o sumário do reporter spec (prefixo ℹ, local/TTY)", () => {
    const output = "ℹ tests 5\nℹ pass 5\nℹ fail 0\nℹ duration_ms 12\n";
    assert.equal(parseFailCount(output), 0);
  });

  it("reconhece o sumário do reporter tap (prefixo #, CI/sem TTY)", () => {
    const output = "# tests 5\n# pass 4\n# fail 1\n";
    assert.equal(parseFailCount(output), 1);
  });

  it("pega a ÚLTIMA ocorrência (nunca uma linha de teste cujo NOME contenha 'fail')", () => {
    const output = "ℹ fail em algum outro lugar não deveria casar\nℹ tests 3\nℹ fail 0\n";
    assert.equal(parseFailCount(output), 0);
  });

  it("nenhum sumário reconhecível → null (não sei, nunca assume fail 0)", () => {
    assert.equal(parseFailCount("output qualquer sem sumário do node:test"), null);
  });
});

describe("shouldRetryBatch (#6495, alargado pelo #6857) — status != 0 + ERR_MODULE_NOT_FOUND, sem gate de fail count", () => {
  const ERR = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/test/foo.test.ts'";

  it("status != 0 + ERR_MODULE_NOT_FOUND + fail 0 → retry", () => {
    const output = `${ERR}\nℹ fail 0\n`;
    assert.equal(shouldRetryBatch(output, 1), true);
  });

  it("status 0 (sucesso) → nunca retry, mesmo com o texto do erro presente em algum log", () => {
    const output = `${ERR}\nℹ fail 0\n`;
    assert.equal(shouldRetryBatch(output, 0), false);
  });

  it("falha SEM ERR_MODULE_NOT_FOUND → nunca retry (falha comum de teste)", () => {
    const output = "AssertionError: expected true to be false\nℹ fail 1\n";
    assert.equal(shouldRetryBatch(output, 1), false);
  });

  it("#6857 (achado ao vivo, PR #6855): ERR_MODULE_NOT_FOUND presente com fail 1 (o próprio crash contado como 1 falha, não uma asserção real) → AGORA retry", () => {
    const output = `${ERR}\nℹ fail 1\n`;
    assert.equal(shouldRetryBatch(output, 1), true, "o crash de módulo não é uma asserção real; gate por fail 0 escondia esse retry");
  });

  it("ERR_MODULE_NOT_FOUND presente com fail > 1 → também retry (a assinatura sozinha já basta, #6857)", () => {
    const output = `${ERR}\nℹ fail 2\n`;
    assert.equal(shouldRetryBatch(output, 1), true);
  });

  it("ERR_MODULE_NOT_FOUND presente mas sumário ilegível (fail count desconhecido) → também retry (#6857)", () => {
    const output = `${ERR}\nsem linha de sumário reconhecível\n`;
    assert.equal(shouldRetryBatch(output, 1), true);
  });
});

describe("shouldRetryBatch (#7736) — assinatura colateral: ENOENT ao LER um .test.ts que sumiu do disco", () => {
  // Evidência real (PR #7735, comentário da issue #7736): na MESMA run,
  // `test/spawn-npx-windows-guard.test.ts` enumerou `test/use-melhor-body-
  // prefetch-7668.test.ts` via readdirSync e falhou ao lê-lo com ENOENT —
  // sintoma diferente de ERR_MODULE_NOT_FOUND (é leitura de dado, não
  // import de módulo), mas mesma causa de fundo suspeita.
  const VANISHED = "Error: ENOENT: no such file or directory, open '/repo/test/use-melhor-body-prefetch-7668.test.ts'";

  it("status != 0 + assinatura de arquivo .test.ts sumido → retry", () => {
    const output = `${VANISHED}\nℹ fail 1\n`;
    assert.equal(shouldRetryBatch(output, 1), true);
  });

  it("status 0 → nunca retry, mesmo com o texto presente em algum log", () => {
    const output = `${VANISHED}\nℹ fail 0\n`;
    assert.equal(shouldRetryBatch(output, 0), false);
  });

  it("ENOENT genérico (não .test.ts, não a frase completa) → NÃO retry — assinatura estreita de propósito", () => {
    const output = "Error: ENOENT: no such file or directory, open '/repo/data/fixture.json'\nℹ fail 1\n";
    assert.equal(shouldRetryBatch(output, 1), false);
  });

  it("fixture legítima que só cita a palavra ENOENT (sem a frase completa + path .test.ts) → NÃO retry", () => {
    const output = 'throw new Error("ENOENT: no such file or directory");\nℹ fail 1\n';
    assert.equal(shouldRetryBatch(output, 1), false);
  });
});

describe("runTestBatches — retry automático (#6495)", () => {
  const ERR_OUTPUT = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/test/foo.test.ts'\nℹ fail 0\n";

  it("1ª tentativa bate a assinatura do #6495, 2ª tentativa (retry) passa → exit 0, spawn chamado 2×", () => {
    let calls = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 0, // #7736: sem isso o teste pagaria o DEFAULT_RETRY_DELAY_MS real (Atomics.wait)
      spawn: (() => {
        calls++;
        if (calls === 1) return { status: 1, stdout: ERR_OUTPUT, stderr: "" };
        return { status: 0, stdout: "ℹ fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 0, "retry passou → exit agregado deve ser 0");
    assert.equal(calls, 2, "spawn deve ter sido chamado 2× (tentativa original + 1 retry)");
  });

  it("retry TAMBÉM falha → conta como falha definitiva, exit 1, só 1 retry (nunca 2+)", () => {
    let calls = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 0,
      spawn: (() => {
        calls++;
        return { status: 1, stdout: ERR_OUTPUT, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 1);
    assert.equal(calls, 2, "exatamente 1 retry — nunca insiste indefinidamente");
  });

  it("falha comum (sem ERR_MODULE_NOT_FOUND) → NUNCA retry, spawn chamado só 1×", () => {
    let calls = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => {
        calls++;
        return { status: 1, stdout: "AssertionError: boom\nℹ fail 1\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 1);
    assert.equal(calls, 1, "falha de teste real nunca dispara retry");
  });

  it("output capturado (stdout/stderr do batch) é repassado ao sink injetado — visibilidade preservada", () => {
    const written: string[] = [];
    runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => ({
        status: 0,
        stdout: "conteudo do stdout do batch\n",
        stderr: "conteudo do stderr do batch\n",
      })) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: (s: string) => written.push(`OUT:${s}`) },
      stderr: { write: (s: string) => written.push(`ERR:${s}`) },
    });
    assert.ok(written.some((s) => s.includes("conteudo do stdout do batch")));
    assert.ok(written.some((s) => s.includes("conteudo do stderr do batch")));
  });

  it("multi-batch com 1 retry no meio: todos os batches ainda rodam até o fim", () => {
    const seen: number[] = [];
    let attemptForBatch2 = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 1,
      retryDelayMs: 0,
      spawn: ((_cmd: unknown, args: unknown) => {
        const file = (args as string[]).slice(3)[0];
        seen.push(file === "/a.test.ts" ? 1 : 2);
        if (file === "/b.test.ts") {
          attemptForBatch2++;
          if (attemptForBatch2 === 1) return { status: 1, stdout: ERR_OUTPUT, stderr: "" };
          return { status: 0, stdout: "ℹ fail 0\n", stderr: "" };
        }
        return { status: 0, stdout: "ℹ fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 0);
    assert.equal(attemptForBatch2, 2, "batch 2 rodou original + retry");
    assert.deepEqual(seen, [1, 2, 2], "batch 1 rodou 1×, batch 2 rodou 2× (original + retry)");
  });
});

describe("runTestBatches — espera antes do retry (#7736)", () => {
  // Evidência da issue: o retry IMEDIATO (#6495) já existia e, medido ao
  // vivo, falhou de novo 2 de 3 vezes com o mesmo sintoma — "é corrida, não
  // defeito determinístico". A mitigação é dar um respiro antes do retry;
  // estes testes travam SÓ o mecanismo de injeção (nunca esperam o tempo
  // real), porque provar timing real de Atomics.wait dentro da suíte seria
  // lento e flaky por definição.
  const ERR_OUTPUT = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/test/foo.test.ts'\nℹ fail 0\n";

  it("sleepFn injetado é chamado com retryDelayMs ANTES do 2º spawn, quando o retry dispara", () => {
    const sleeps: number[] = [];
    let calls = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 1234,
      sleepFn: (ms: number) => sleeps.push(ms),
      spawn: (() => {
        calls++;
        if (calls === 1) return { status: 1, stdout: ERR_OUTPUT, stderr: "" };
        return { status: 0, stdout: "ℹ fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 0);
    assert.deepEqual(sleeps, [1234], "sleepFn deve ter sido chamado exatamente 1× com o retryDelayMs configurado");
  });

  it("sem retry (batch verde) → sleepFn NUNCA é chamado", () => {
    const sleeps: number[] = [];
    runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 1234,
      sleepFn: (ms: number) => sleeps.push(ms),
      spawn: (() => ({ status: 0, stdout: "ℹ fail 0\n", stderr: "" })) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.deepEqual(sleeps, [], "batch que nunca falhou não tem motivo pra esperar nada");
  });

  it("falha comum (sem assinatura de flake) → sleepFn NUNCA é chamado, mesmo com retryDelayMs > 0", () => {
    const sleeps: number[] = [];
    runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 1234,
      sleepFn: (ms: number) => sleeps.push(ms),
      spawn: (() => ({ status: 1, stdout: "AssertionError: boom\nℹ fail 1\n", stderr: "" })) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.deepEqual(sleeps, [], "falha real nunca dispara retry, logo nunca espera");
  });

  it("DEFAULT_RETRY_DELAY_MS é o default de fábrica (2s) quando nada override", () => {
    assert.equal(DEFAULT_RETRY_DELAY_MS, 2000);
  });

  it("sleepSync com ms <= 0 retorna imediatamente (não chama Atomics.wait de verdade)", () => {
    const inicio = Date.now();
    sleepSync(0);
    sleepSync(-5);
    assert.ok(Date.now() - inicio < 100, "ms <= 0 não deve pausar de verdade");
  });
});

// --- #6822: resultado ausente nunca conta como bom -------------------------

describe("hasTestSummary (#6822)", () => {
  it("reconhece sumário reporter spec (ℹ) e tap (#) — reusa parseFailCount", () => {
    assert.equal(hasTestSummary("ℹ tests 5\nℹ pass 5\nℹ fail 0\n"), true);
    assert.equal(hasTestSummary("# tests 5\n# pass 4\n# fail 1\n"), true);
  });

  it("output vazio ou sem sumário reconhecível → false", () => {
    assert.equal(hasTestSummary(""), false);
    assert.equal(hasTestSummary("\n"), false);
    assert.equal(hasTestSummary("qualquer coisa sem o formato do node:test"), false);
  });
});

describe("runTestBatches — batch que TRAVA/MORRE produz exit != 0 (#6822, Defeito A)", () => {
  it("status 0 MAS sem sumário do node:test → FALHA DURA (resultado ausente nunca conta como bom)", () => {
    // Cenário exato medido ao vivo na PR #6830 (SHA d559013d): o job `test`
    // saiu `conclusion: success` com 2 asserções genuinamente quebradas,
    // porque o arquivo que continha essas asserções nunca rodou (o batch
    // morreu antes de chegar nele) — e nada no output confirmava isso além
    // da ausência do sumário final.
    const written: string[] = [];
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => ({ status: 0, stdout: "output qualquer, sem sumário final\n", stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
      stdout: { write: (s: string) => written.push(s) },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.equal(exit, 1, "status 0 sem sumário não é sucesso — é resultado ausente");
    assert.ok(
      written.some((s) => s.includes("NÃO produziu sumário reconhecível")),
      "mensagem deve explicar que o sumário está ausente",
    );
  });

  it("processo morto por sinal (timeout do spawnSync) → FALHA DURA, mensagem nomeia os arquivos do batch", () => {
    const written: string[] = [];
    const exit = runTestBatches({
      files: ["/hang.test.ts", "/depois-do-hang.test.ts"],
      batchSize: 10,
      spawn: (() => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
      stdout: { write: (s: string) => written.push(s) },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.equal(exit, 1, "batch morto por sinal nunca pode sair 0");
    assert.ok(
      written.some((s) => s.includes("MORTO por sinal") && s.includes("/hang.test.ts") && s.includes("/depois-do-hang.test.ts")),
      "mensagem deve nomear os arquivos candidatos ao hang deste batch",
    );
  });

  it("batch com summary presente mas status 0 E signal setado (kill concorrente ao fim) → ainda falha (signal vence)", () => {
    // Defesa contra uma corrida improvável (processo termina e é morto quase
    // ao mesmo tempo) — `signal` não-nulo é sinal de morte forçada e deve
    // sempre prevalecer sobre um `status` que por acaso volte 0.
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => ({ status: 0, signal: "SIGTERM", stdout: OK_SUMMARY, stderr: "" })) as unknown as typeof import(
        "node:child_process"
      ).spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 1);
  });

  it("cobertura incompleta é reportada explicitamente no stderr (contagem batida contra files.length, mesma fonte do pretest)", () => {
    const written: string[] = [];
    runTestBatches({
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 1,
      spawn: ((_cmd: unknown, args: unknown) => {
        const file = (args as string[]).slice(3)[0];
        // /a.test.ts trava (sem sumário); /b.test.ts roda normal.
        if (file === "/a.test.ts") return { status: 0, stdout: "sem sumário\n", stderr: "" };
        return { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.ok(
      written.some((s) => s.includes("cobertura incompleta") && s.includes("1/2")),
      "deve reportar 1/2 arquivos confirmados",
    );
  });

  it("timeout/killSignal são passados pro spawn (teto por batch de verdade, não só cosmético)", () => {
    let seenOptions: Record<string, unknown> | undefined;
    runTestBatches({
      files: ["/a.test.ts"],
      batchTimeoutMs: 12345,
      spawn: ((_cmd: unknown, _args: unknown, options: unknown) => {
        seenOptions = options as Record<string, unknown>;
        return { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(seenOptions?.timeout, 12345);
    assert.equal(seenOptions?.killSignal, "SIGKILL");
    // #7753: sem isto, o SIGKILL do timeout mata só o processo direto
    // (`node --test`) — os netos do `--test-isolation=process` (1 processo
    // por arquivo do batch) sobrevivem, reparentados pro init/systemd, e
    // ficam rodando pra sempre (11 órfãos de ~4,7 dias medidos ao vivo).
    // #7934: `detached` só no POSIX — no Windows ele abria uma janela de
    // console por batch, e `taskkill /T` já alcança a árvore por PID.
    assert.equal(
      seenOptions?.detached,
      process.platform !== "win32",
      "POSIX: spawn precisa virar líder de um novo grupo de processos pro kill de grupo alcançar os netos; Windows: nunca detached",
    );
    assert.equal(seenOptions?.windowsHide, true, "#7934: sem windowsHide o batch abre janela de terminal no Windows");
  });

  describe("batchSpawnIsolation (#7934)", () => {
    it("Windows: nunca detached (abria uma janela por batch), sempre windowsHide", () => {
      assert.deepEqual(batchSpawnIsolation("win32"), { detached: false, windowsHide: true });
    });
    it("POSIX: detached continua ligado — é o grupo que o killProcessTree mata (#7753)", () => {
      assert.deepEqual(batchSpawnIsolation("linux"), { detached: true, windowsHide: true });
      assert.deepEqual(batchSpawnIsolation("darwin"), { detached: true, windowsHide: true });
    });
  });

  it("DEFAULT_BATCH_TIMEOUT_MS é positivo e finito, generoso o bastante pra não disparar em batch normal (>60s)", () => {
    assert.ok(Number.isFinite(DEFAULT_BATCH_TIMEOUT_MS));
    assert.ok(DEFAULT_BATCH_TIMEOUT_MS > 60_000);
  });

  it("spawnSync mata por ETIMEDOUT (caminho real do Node, não só result.signal) → mensagem nomeia os arquivos e o timeout usado", () => {
    const logs: string[] = [];
    // #11447: o log vai pelo `stderr` injetado; `console.error` vira espião que
    // não pode ser chamado (ele vazava as mensagens do fixture pro log do CI).
    const consoleCalls: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => void consoleCalls.push(args.join(" "));
    try {
      const exit = runTestBatches({
        files: ["/hang.test.ts"],
        batchTimeoutMs: 9999,
        spawn: (() => ({
          error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }),
          status: null,
        })) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      });
      assert.equal(exit, 1);
      assert.ok(
        logs.some((s) => s.includes("/hang.test.ts") && s.includes("9999") && s.includes("timeout")),
        `mensagem deve nomear arquivo + timeout usado, veio: ${JSON.stringify(logs)}`,
      );
      assert.deepEqual(consoleCalls, [], "nada pode sair por console.error com stderr injetado (#11447)");
    } finally {
      console.error = origError;
    }
  });

  it("review #6833 P2: output PARCIAL do batch é emitido mesmo quando spawnSync mata por ETIMEDOUT (não descartado)", () => {
    // Antes do fix pós-review: `emit(result)` só rodava DEPOIS do branch
    // `if (result.error) { ...; return; }` — qualquer stdout/stderr que o
    // batch tenha produzido antes do kill (o dado mais valioso pra bissecar
    // o Defeito B, ver docstring do módulo) era jogado fora.
    const written: string[] = [];
    runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => ({
        error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }),
        status: null,
        // partial: o Node ainda captura o que o processo escreveu antes do
        // kill — este é o dado que a PR #6833 (pré-fix) descartava.
        stdout: "▶ suite-x\n  ✔ teste que rodou antes do hang\n",
        stderr: "",
      })) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: (s: string) => written.push(s) },
      stderr: { write: () => {} },
    });
    assert.ok(
      written.some((s) => s.includes("teste que rodou antes do hang")),
      "output parcial do batch morto deve chegar ao stdout injetado, não ser descartado",
    );
  });

  it("review #6833 P3: timeout detectado via error.code === 'ETIMEDOUT' (estruturado), não regex sobre error.message", () => {
    // error.message NÃO contém a string "ETIMEDOUT" — só error.code contém.
    // Se o código regredisse pra checar a mensagem, este teste pegaria.
    const logs: string[] = [];
    // #11447: o log vai pelo `stderr` injetado; `console.error` vira espião que
    // não pode ser chamado (ele vazava as mensagens do fixture pro log do CI).
    const consoleCalls: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => void consoleCalls.push(args.join(" "));
    try {
      const exit = runTestBatches({
        files: ["/hang.test.ts"],
        batchTimeoutMs: 4242,
        spawn: (() => ({
          error: Object.assign(new Error("mensagem genérica sem menção a timeout"), { code: "ETIMEDOUT" }),
          status: null,
        })) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      });
      assert.equal(exit, 1);
      assert.ok(
        logs.some((s) => s.includes("/hang.test.ts") && s.includes("4242") && s.includes("timeout")),
        `deve reconhecer timeout via error.code mesmo sem a palavra na mensagem, veio: ${JSON.stringify(logs)}`,
      );
      assert.deepEqual(consoleCalls, [], "nada pode sair por console.error com stderr injetado (#11447)");
    } finally {
      console.error = origError;
    }
  });

  it("#7387: spawn ETIMEDOUT seguido de retry LIMPO → batch conta como sucesso, sem falha dura nem rerun manual", () => {
    // Achado ao vivo (#7387: ≥5 PRs na mesma rodada overnight 260903,
    // recorrência confirmada via #7416/#7455): o 1º spawnSync ETIMEDOUT
    // sempre foi resolvido por 1 `gh run rerun --failed` manual — nunca uma
    // falha de teste real. Este teste finge exatamente esse padrão: a 1ª
    // chamada de spawn mata por ETIMEDOUT, a 2ª (o retry automático) sai
    // limpa com sumário válido — o batch deve contar como sucesso, não
    // como falha dura.
    let calls = 0;
    const exit = runTestBatches({
      files: ["/hang-depois-passa.test.ts"],
      spawn: (() => {
        calls += 1;
        if (calls === 1) {
          return { error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null };
        }
        return { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 0, "retry limpo deve zerar o exit code — batch não deve contar como falha dura");
    assert.equal(calls, 2, "deve ter tentado exatamente 2 vezes (tentativa original + 1 retry)");
  });

  it("#7387: spawn ETIMEDOUT nas DUAS tentativas (original + retry) → falha dura, mensagem nomeia o retry esgotado", () => {
    const logs: string[] = [];
    // #11447: o log vai pelo `stderr` injetado; `console.error` vira espião que
    // não pode ser chamado (ele vazava as mensagens do fixture pro log do CI).
    const consoleCalls: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => void consoleCalls.push(args.join(" "));
    let calls = 0;
    try {
      const exit = runTestBatches({
        files: ["/hang-sempre.test.ts"],
        batchTimeoutMs: 7777,
        spawn: (() => {
          calls += 1;
          return { error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null };
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      });
      assert.equal(exit, 1);
      assert.ok(calls >= 2, `retry deve ter sido tentado (>=2 chamadas de spawn na tentativa principal), veio calls=${calls}`);
      assert.ok(
        logs.some((s) => s.includes("/hang-sempre.test.ts") && s.includes("mesmo após retry") && s.includes("7777")),
        `mensagem deve nomear o arquivo, indicar que o retry também esgotou, e citar o timeout, veio: ${JSON.stringify(logs)}`,
      );
      assert.deepEqual(consoleCalls, [], "nada pode sair por console.error com stderr injetado (#11447)");
    } finally {
      console.error = origError;
    }
  });

  it("#7387: sem orçamento de bisecção sobrando (bisectBudgetMs=0) → NÃO tenta retry, mantém o caminho antigo (1 chamada só)", () => {
    let calls = 0;
    const exit = runTestBatches({
      files: ["/hang.test.ts"],
      bisectBudgetMs: 0,
      spawn: (() => {
        calls += 1;
        return { error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(exit, 1);
    assert.equal(calls, 1, "sem orçamento de bisecção sobrando, não deve gastar uma chamada extra tentando o retry");
  });

  // #14816: no CI o teto por batch (900s, escalado pelo #7934) passa do
  // orçamento de bisecção (600s). Com o orçamento contado como PRAZO desde o
  // início da chamada, o 1º batch que estourava o teto já o encontrava
  // vencido e o retry do #7387 nunca rodava ("falha ao spawnar" com 0 testes
  // falhos, PR #14779). O relógio falso avança o tempo que cada spawn levaria
  // de verdade (o teto inteiro quando dá ETIMEDOUT).
  function withFakeClock<T>(fn: (advance: (ms: number) => void) => T): T {
    const realNow = Date.now;
    let now = 1_000_000;
    Date.now = () => now;
    try {
      return fn((ms) => {
        now += ms;
      });
    } finally {
      Date.now = realNow;
    }
  }
  const etimedout = () => ({ error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null });

  it("#14816: batch que estoura um teto MAIOR que o orçamento de bisecção ainda ganha o retry do #7387 (CI: 900s × 600s)", () => {
    const timeouts: number[] = [];
    const logs: string[] = [];
    const exit = withFakeClock((advance) =>
      runTestBatches({
        files: ["/lento-sob-contencao.test.ts"],
        batchTimeoutMs: 900_000,
        bisectBudgetMs: 600_000,
        spawn: ((_cmd: string, _args: string[], opts: { timeout: number }) => {
          timeouts.push(opts.timeout);
          if (timeouts.length === 1) {
            advance(opts.timeout);
            return etimedout();
          }
          advance(120_000);
          return { status: 0, stdout: OK_SUMMARY, stderr: "" };
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      }),
    );
    assert.equal(exit, 0, `retry limpo deve zerar o exit code, veio logs=${JSON.stringify(logs)}`);
    assert.deepEqual(timeouts, [900_000, 600_000], "retry roda, com teto limitado pelo saldo do orçamento");
    assert.ok(logs.some((s) => s.includes("retentando UMA vez") && s.includes("600000ms")));
    assert.ok(!logs.some((s) => s.includes("falha ao spawnar")), "nada de 'falha ao spawnar' quando o retry passa");
  });

  it("#14816: o saldo do orçamento é consumido pelo retry — o retry do batch seguinte recebe só o que sobrou", () => {
    const timeouts: number[] = [];
    const exit = withFakeClock((advance) =>
      runTestBatches({
        files: ["/a.test.ts", "/b.test.ts"],
        batchSize: 1,
        batchTimeoutMs: 900_000,
        bisectBudgetMs: 600_000,
        spawn: ((_cmd: string, _args: string[], opts: { timeout: number }) => {
          timeouts.push(opts.timeout);
          const n = timeouts.length;
          if (n === 1 || n === 3) {
            advance(opts.timeout); // os dois batches estouram o teto na 1ª tentativa
            return etimedout();
          }
          advance(n === 2 ? 400_000 : 50_000); // o 1º retry gasta 400s do saldo de 600s
          return { status: 0, stdout: OK_SUMMARY, stderr: "" };
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      }),
    );
    assert.equal(exit, 0);
    assert.deepEqual(timeouts, [900_000, 600_000, 900_000, 200_000]);
  });

  it("#14816: saldo esgotado por um retry que também estourou → o batch seguinte não tenta retry (teto do worker preservado)", () => {
    const timeouts: number[] = [];
    const logs: string[] = [];
    const exit = withFakeClock((advance) =>
      runTestBatches({
        files: ["/a.test.ts", "/b.test.ts"],
        batchSize: 1,
        batchTimeoutMs: 900_000,
        bisectBudgetMs: 600_000,
        spawn: ((_cmd: string, _args: string[], opts: { timeout: number }) => {
          timeouts.push(opts.timeout);
          advance(opts.timeout);
          return etimedout();
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      }),
    );
    assert.equal(exit, 1);
    // batch 1: original + retry (gasta os 600s inteiros); bisecção sem saldo
    // não spawna; batch 2: só a tentativa original.
    assert.deepEqual(timeouts, [900_000, 600_000, 900_000]);
    assert.ok(logs.some((s) => s.includes("mesmo após retry")));
  });

  it("loga os arquivos do batch ANTES de despachar (#6822 Defeito B: instrumentação pra bissecar hang futuro)", () => {
    const written: string[] = [];
    let spawnCalled = false;
    runTestBatches({
      files: ["/x.test.ts", "/y.test.ts"],
      batchSize: 10,
      spawn: (() => {
        spawnCalled = true;
        return { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: {
        write: (s: string) => {
          // No momento em que a linha "despachando" é escrita, o spawn
          // ainda não deve ter sido chamado — prova que a lista de
          // arquivos é conhecida ANTES do dispatch, não reconstruída
          // depois a partir do resultado.
          if (s.includes("despachando")) assert.equal(spawnCalled, false);
          written.push(s);
        },
      },
      stderr: { write: () => {} },
    });
    assert.ok(written.some((s) => s.includes("/x.test.ts") && s.includes("/y.test.ts") && s.includes("despachando")));
  });
});

describe("bisectHangingBatch (#6822 Defeito B)", () => {
  const okResult = { status: 0, stdout: OK_SUMMARY, stderr: "" } as ReturnType<
    typeof import("node:child_process").spawnSync
  >;
  const hangResult = { status: null, signal: "SIGKILL", stdout: "", stderr: "" } as ReturnType<
    typeof import("node:child_process").spawnSync
  >;

  it("batch inteiro roda limpo dentro do subTimeout → tudo 'clean', nenhum spawn extra além do 1º", () => {
    let calls = 0;
    const result = bisectHangingBatch(
      ["/a.test.ts", "/b.test.ts", "/c.test.ts"],
      (() => {
        calls++;
        return okResult;
      }) as typeof import("node:child_process").spawnSync,
      [],
      1000,
      Date.now() + 60_000,
    );
    assert.deepEqual(result, { clean: ["/a.test.ts", "/b.test.ts", "/c.test.ts"], hanging: [], inconclusive: [] });
    assert.equal(calls, 1, "batch saudável não precisa bissecar — 1 spawn só");
  });

  it("1 arquivo específico trava sozinho mesmo isolado → isolado corretamente em 'hanging', o resto em 'clean'", () => {
    const result = bisectHangingBatch(
      ["/a.test.ts", "/b.test.ts", "/culpado.test.ts", "/d.test.ts"],
      ((_cmd, args) => {
        const batch = (args as string[]).slice(3);
        return batch.includes("/culpado.test.ts") ? hangResult : okResult;
      }) as typeof import("node:child_process").spawnSync,
      [],
      1000,
      Date.now() + 60_000,
    );
    assert.deepEqual(result.hanging, ["/culpado.test.ts"]);
    assert.deepEqual(result.inconclusive, []);
    assert.ok(!result.clean.includes("/culpado.test.ts"));
    assert.ok(
      ["/a.test.ts", "/b.test.ts", "/d.test.ts"].every((f) => result.clean.includes(f)),
      "os 3 arquivos inocentes devem sair como clean",
    );
  });

  it("nenhuma sub-lista reproduz isolada (contenção de recurso — só trava com vizinhos concorrentes) → tudo 'clean', nunca reportado como culpado", () => {
    // Simula o cenário em que o hang depende de CONCORRÊNCIA entre arquivos
    // — bissecar reduz o paralelismo junto com o tamanho, então nada
    // reproduz isolado. `formatBisectResult` deve refletir isso como
    // "não reproduziu", não como "está tudo bem".
    const result = bisectHangingBatch(
      ["/a.test.ts", "/b.test.ts"],
      (() => okResult) as typeof import("node:child_process").spawnSync,
      [],
      1000,
      Date.now() + 60_000,
    );
    assert.deepEqual(result, { clean: ["/a.test.ts", "/b.test.ts"], hanging: [], inconclusive: [] });
    assert.ok(formatBisectResult(result).includes("não reproduziu"));
  });

  it("orçamento total esgotado no meio da bisecção → arquivos restantes ficam 'inconclusive', NUNCA promovidos a 'clean' por falta de tempo", () => {
    const result = bisectHangingBatch(["/a.test.ts", "/b.test.ts", "/c.test.ts"], (() => hangResult) as typeof import(
      "node:child_process"
    ).spawnSync, [], 1000, Date.now() - 1 /* deadline já vencido antes da 1ª chamada */);
    assert.deepEqual(result, { clean: [], hanging: [], inconclusive: ["/a.test.ts", "/b.test.ts", "/c.test.ts"] });
  });

  it("batch de 1 arquivo que trava → 'hanging' direto, sem tentar recursar abaixo de 1", () => {
    const result = bisectHangingBatch(
      ["/sozinho.test.ts"],
      (() => hangResult) as typeof import("node:child_process").spawnSync,
      [],
      1000,
      Date.now() + 60_000,
    );
    assert.deepEqual(result, { clean: [], hanging: ["/sozinho.test.ts"], inconclusive: [] });
  });

  it("passa timeout reduzido (subTimeoutMs) pro spawn, não o batchTimeoutMs original", () => {
    let seenTimeout: unknown;
    bisectHangingBatch(
      ["/a.test.ts"],
      ((_cmd, _args, options) => {
        seenTimeout = (options as Record<string, unknown>).timeout;
        return okResult;
      }) as typeof import("node:child_process").spawnSync,
      [],
      4242,
      Date.now() + 60_000,
    );
    assert.equal(seenTimeout, 4242);
  });
});

describe("formatBisectResult (#6822 Defeito B)", () => {
  it("hanging não-vazio → rotula 'candidato(s) forte(s)', nunca 'causa comprovada'", () => {
    const msg = formatBisectResult({ clean: [], hanging: ["/x.test.ts"], inconclusive: [] });
    assert.ok(msg.includes("candidato"));
    assert.ok(msg.includes("/x.test.ts"));
    assert.ok(!msg.toLowerCase().includes("causa comprovada"));
  });

  it("inconclusive não-vazio → menciona contenção de recurso, nunca declara 'limpo'", () => {
    const msg = formatBisectResult({ clean: [], hanging: [], inconclusive: ["/y.test.ts"] });
    assert.ok(msg.includes("/y.test.ts"));
    assert.ok(msg.toLowerCase().includes("contenção") || msg.toLowerCase().includes("concorrente"));
  });

  it("tudo clean (não reproduziu em nenhuma sub-lista) → mensagem honesta de 'não reproduziu', não 'está tudo bem'", () => {
    const msg = formatBisectResult({ clean: ["/a.test.ts"], hanging: [], inconclusive: [] });
    assert.ok(msg.includes("não reproduziu"));
  });
});

describe("runTestBatches — bisecção automática no caminho de falha (#6822 Defeito B)", () => {
  it("batch morto por sinal aciona bisecção e reporta o(s) arquivo(s) isolado(s), não só a lista crua do batch inteiro", () => {
    const written: string[] = [];
    runTestBatches({
      files: ["/inocente.test.ts", "/culpado.test.ts"],
      batchSize: 10,
      bisectTimeoutMs: 1000,
      spawn: ((_cmd, args) => {
        const batch = (args as string[]).slice(3);
        if (batch.length > 1) return { status: null, signal: "SIGKILL", stdout: "", stderr: "" };
        return batch[0] === "/culpado.test.ts"
          ? { status: null, signal: "SIGKILL", stdout: "", stderr: "" }
          : { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.ok(
      written.some((s) => s.includes("bisecção") && s.includes("/culpado.test.ts") && !s.includes("/inocente.test.ts")),
      `deve isolar o culpado sem incluir o inocente na mensagem de bisecção, veio: ${JSON.stringify(written)}`,
    );
  });

  it("bisectBudgetMs: 0 desliga a bisecção — mensagem cai de volta na lista crua do batch, sem spawns extras", () => {
    let calls = 0;
    const written: string[] = [];
    runTestBatches({
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 10,
      bisectBudgetMs: 0,
      spawn: (() => {
        calls++;
        return { status: null, signal: "SIGKILL", stdout: "", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.equal(calls, 1, "bisecção desligada não deve gastar spawn extra");
    assert.ok(written.some((s) => s.includes("bisecção desligada")));
  });

  it("spawnSync mata por ETIMEDOUT também aciona bisecção (não só o caminho de result.signal)", () => {
    const logs: string[] = [];
    // #11447: o log vai pelo `stderr` injetado; `console.error` vira espião que
    // não pode ser chamado (ele vazava as mensagens do fixture pro log do CI).
    const consoleCalls: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => void consoleCalls.push(args.join(" "));
    try {
      runTestBatches({
        files: ["/inocente.test.ts", "/culpado.test.ts"],
        batchSize: 10,
        bisectTimeoutMs: 1000,
        spawn: ((_cmd: unknown, args: unknown) => {
          const batch = (args as string[]).slice(3);
          if (batch.length > 1) {
            return { error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }), status: null };
          }
          return batch[0] === "/culpado.test.ts"
            ? { status: null, signal: "SIGKILL", stdout: "", stderr: "" }
            : { status: 0, stdout: OK_SUMMARY, stderr: "" };
        }) as unknown as typeof import("node:child_process").spawnSync,
        stdout: { write: () => {} },
        stderr: { write: (s: string) => void logs.push(s) },
      });
      assert.ok(
        logs.some((s) => s.includes("candidato") && s.includes("/culpado.test.ts") && !s.includes("/inocente.test.ts")),
        `deve isolar o culpado via bisecção mesmo no caminho de ETIMEDOUT, veio: ${JSON.stringify(logs)}`,
      );
      assert.deepEqual(consoleCalls, [], "nada pode sair por console.error com stderr injetado (#11447)");
    } finally {
      console.error = origError;
    }
  });

  it("batch sem sumário do node:test (status 0, Defeito A) também aciona bisecção e isola o culpado", () => {
    const written: string[] = [];
    runTestBatches({
      files: ["/inocente.test.ts", "/culpado.test.ts"],
      batchSize: 10,
      bisectTimeoutMs: 1000,
      spawn: ((_cmd, args) => {
        const batch = (args as string[]).slice(3);
        if (batch.length > 1) return { status: 0, stdout: "sem sumário nenhum aqui\n", stderr: "" };
        return batch[0] === "/culpado.test.ts"
          ? { status: 0, stdout: "sem sumário nenhum aqui\n", stderr: "" }
          : { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => written.push(s) },
    });
    assert.ok(
      written.some((s) => s.includes("bisecção") && s.includes("/culpado.test.ts") && !s.includes("/inocente.test.ts")),
      `deve isolar o culpado via bisecção no caminho de sumário ausente, veio: ${JSON.stringify(written)}`,
    );
  });
});

// --- #6877: paralelismo de batches ----------------------------------------

describe("splitIntoWorkerGroups (#6877)", () => {
  it("distribui por ROUND-ROBIN (item i vai pro grupo i % groupCount), não contíguo", () => {
    const batches = ["b1", "b2", "b3", "b4", "b5"];
    assert.deepEqual(splitIntoWorkerGroups(batches, 2), [
      ["b1", "b3", "b5"],
      ["b2", "b4"],
    ]);
  });

  it("mais grupos que itens → grupos vazios são REMOVIDOS do resultado", () => {
    assert.deepEqual(splitIntoWorkerGroups(["b1", "b2"], 5), [["b1"], ["b2"]]);
  });

  it("groupCount igual ao número de itens → 1 item por grupo", () => {
    assert.deepEqual(splitIntoWorkerGroups(["b1", "b2", "b3"], 3), [["b1"], ["b2"], ["b3"]]);
  });

  it("lista vazia → array vazio, nenhum grupo (nem vazio)", () => {
    assert.deepEqual(splitIntoWorkerGroups([], 4), []);
  });

  it("groupCount <= 0 lança (mesmo guard de chunk)", () => {
    assert.throws(() => splitIntoWorkerGroups(["b1"], 0), /groupCount deve ser > 0/);
    assert.throws(() => splitIntoWorkerGroups(["b1"], -1), /groupCount deve ser > 0/);
  });

  it("todos os itens preservados, nenhum duplicado, em QUALQUER groupCount", () => {
    const batches = Array.from({ length: 17 }, (_, i) => `b${i}`);
    for (const groupCount of [1, 2, 3, 4, 5, 20]) {
      const groups = splitIntoWorkerGroups(batches, groupCount);
      const flat = groups.flat().sort();
      assert.deepEqual(flat, [...batches].sort(), `groupCount=${groupCount} perdeu ou duplicou item`);
    }
  });
});

describe("finalizeExitCode (#6877, extraído do check final de #6822)", () => {
  it("completedFiles === totalFiles → devolve o exitCode recebido, sem mexer", () => {
    assert.equal(finalizeExitCode(0, 10, 10, QUIET_STREAMS.stderr), 0);
    assert.equal(finalizeExitCode(1, 10, 10, QUIET_STREAMS.stderr), 1, "exitCode 1 de falha real de teste não é mascarado");
  });

  it("completedFiles !== totalFiles → SEMPRE 1, mesmo se exitCode recebido fosse 0 (#6822: nunca cobertura parcial vira sucesso)", () => {
    assert.equal(finalizeExitCode(0, 8, 10, QUIET_STREAMS.stderr), 1);
  });

  it("cobertura incompleta escreve mensagem diagnóstica no stderr injetado, citando a contagem real", () => {
    const written: string[] = [];
    finalizeExitCode(0, 8, 10, { write: (s: string) => written.push(s) });
    assert.ok(written.some((s) => s.includes("8/10") && s.includes("cobertura incompleta")));
  });
});

// --- #6991: worker morto vira shard AUSENTE, não teste falhando ------------
//
// A issue #6991 descreve uma leitura enganosa: comparar duas rodadas pelo
// "conjunto de arquivos que falharam" é cego a um shard que nunca chegou a
// rodar — ele nunca produz uma linha de falha, então some da comparação sem
// deixar rastro NESSA leitura específica. O mecanismo que fecha essa lacuna
// (`finalizeExitCode`, acima) já existe desde o #6822/#6877/#6939 — este
// bloco fixa, em nome da própria issue, o cenário exato que ela descreve:
// N-1 batches com sumário GENUÍNO e LIMPO (fail 0 — "conjunto de falhas"
// vazio, a leitura que engana) e 1 batch que nunca produz sumário nenhum
// (morto por ETIMEDOUT, igual ao "spawnSync node ETIMEDOUT" citado na
// issue). O exit agregado precisa refletir o shard ausente, não o conjunto
// de falhas visível — nunca 0 por "todo mundo que respondeu está limpo".
describe("REGRESSÃO (#6991): shard morto não pode virar 'conjunto de falhas idêntico' silencioso", () => {
  it("3 de 4 shards saem com sumário limpo (fail 0) e 1 morre por ETIMEDOUT sem sumário → exit agregado é 1, nunca 0", () => {
    const deadShard = "/c.test.ts";
    const exit = runTestBatches({
      ...QUIET_STREAMS, // #11447: fixture nunca escreve no log real do CI
      files: ["/a.test.ts", "/b.test.ts", deadShard, "/d.test.ts"],
      batchSize: 1,
      // Isola o resultado agregado sem o custo extra de bisecção — o alvo
      // deste teste é o exit code final, não o diagnóstico de qual arquivo
      // travou (já coberto pelos testes de bisecção acima).
      bisectBudgetMs: 0,
      spawn: ((_cmd: unknown, args: unknown) => {
        const batch = (args as string[]).slice(3); // pula --import tsx --test
        if (batch[0] === deadShard) {
          // Mesma assinatura da issue: spawnSync mata o processo por timeout
          // antes de qualquer sumário do node:test ser produzido.
          return {
            error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }),
            status: null,
          };
        }
        return { status: 0, stdout: OK_SUMMARY, stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    });
    assert.equal(
      exit,
      1,
      "a leitura ingênua do 'conjunto de falhas' veria só shards limpos (fail 0) — o shard morto nunca " +
        "reportou um arquivo falhando, mas também nunca completou; o exit agregado precisa ser 1 mesmo assim",
    );
  });
});

// `spawn` não está no tipo público de `RunTestBatchesParallelOptions`
// (produção nunca injeta — o caminho `fork()` não tem como cruzar uma
// função pela fronteira de IPC) — mas o fallback sequencial (`workerCount
// <= 1`/1 batch só) delega em `runTestBatches`, que aceita normalmente via
// duck typing em runtime. Tipo local, mais estreito que `as never` (achado
// do review da PR #6909, P3: `as never` desligava a checagem de tipo do
// objeto INTEIRO, não só de `spawn` — um typo em `workerCont`/`batchSize`
// no mesmo literal não seria pego).
type ParallelOptionsWithSpawn = RunTestBatchesParallelOptions & {
  spawn: typeof import("node:child_process").spawnSync;
};

describe("runTestBatchesParallel (#6877) — roteamento pro caminho sequencial", () => {
  it("workerCount <= 1 → cai no runTestBatches de sempre (spawn injetado é respeitado, sem fork nenhum)", async () => {
    let calls = 0;
    const exit = await runTestBatchesParallel({
      files: ["/a.test.ts", "/b.test.ts"],
      batchSize: 10,
      workerCount: 1,
      spawn: (() => {
        calls++;
        return { status: 0, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    } as ParallelOptionsWithSpawn);
    assert.equal(exit, 0);
    assert.equal(calls, 1, "1 batch só (batchSize=10, 2 arquivos) → 1 chamada de spawn, caminho sequencial de sempre");
  });

  it("1 batch só (mesmo com workerCount > 1) → cai no caminho sequencial, sem overhead de fork", async () => {
    let calls = 0;
    const exit = await runTestBatchesParallel({
      files: ["/a.test.ts"],
      batchSize: 150,
      workerCount: 4,
      spawn: (() => {
        calls++;
        return { status: 0, stdout: "# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
    } as ParallelOptionsWithSpawn);
    assert.equal(exit, 0);
    assert.equal(calls, 1);
  });

  it("lista vazia → 0 sem chamar spawn, mesmo guard de sempre", async () => {
    let calls = 0;
    const exit = await runTestBatchesParallel({
      files: [],
      spawn: (() => {
        calls++;
        return { status: 0 } as ReturnType<typeof import("node:child_process").spawnSync>;
      }) as unknown as typeof import("node:child_process").spawnSync,
    } as ParallelOptionsWithSpawn);
    assert.equal(exit, 0);
    assert.equal(calls, 0);
  });

  it("DEFAULT_WORKER_COUNT é um inteiro positivo (nunca 0, nunca fracionário)", () => {
    assert.ok(Number.isInteger(DEFAULT_WORKER_COUNT) && DEFAULT_WORKER_COUNT > 0);
  });
});

describe("computeWorkerTimeoutMs (#6939) — teto do worker soma o orçamento de bisecção", () => {
  it("REGRESSÃO (#6939): cenário da issue — grupo de 2 batches de 5min + bisecção de 10min cabia no teto ANTES do fix (12min < 16min de gasto real) e não cabe mais", () => {
    const batchTimeoutMs = 5 * 60 * 1000;
    const bisectBudgetMs = 10 * 60 * 1000;
    const payload = { batches: [["a.test.ts"], ["b.test.ts"]], batchTimeoutMs, bisectBudgetMs };

    const timeoutMs = computeWorkerTimeoutMs(payload);

    // Teto ANTES do fix (#6939): só somava batches + margem — 2*5min+2min=12min.
    const legacyTimeoutMs = payload.batches.length * batchTimeoutMs + 2 * 60 * 1000;
    assert.equal(legacyTimeoutMs, 12 * 60 * 1000);

    // Gasto real possível no pior caso descrito na issue: 1 batch travado até
    // o SIGKILL (5min) + bisecção inteira (10min) + o outro batch saudável
    // (~1min) — até 16min, que estourava o teto legado de 12min.
    const worstCaseRealMs = batchTimeoutMs + bisectBudgetMs + 60 * 1000;
    assert.ok(
      legacyTimeoutMs < worstCaseRealMs,
      "pré-condição da regressão: o teto legado cabia menos que o pior caso real — é isso que matava o worker no meio da bisecção",
    );

    // Teto CORRIGIDO cobre o pior caso real inteiro (com folga da própria
    // margem de startup).
    assert.ok(
      timeoutMs >= worstCaseRealMs,
      `teto corrigido (${timeoutMs}ms) deveria cobrir o pior caso real (${worstCaseRealMs}ms) — sem isso o worker ainda morre no meio da bisecção`,
    );
    assert.equal(timeoutMs, 2 * batchTimeoutMs + bisectBudgetMs + 2 * 60 * 1000);
  });

  it("bisecção desligada (bisectBudgetMs=0) → teto idêntico ao comportamento pré-#6939 (só batches + margem)", () => {
    const batchTimeoutMs = 5 * 60 * 1000;
    const timeoutMs = computeWorkerTimeoutMs({
      batches: [["a.test.ts"], ["b.test.ts"], ["c.test.ts"]],
      batchTimeoutMs,
      bisectBudgetMs: 0,
    });
    assert.equal(timeoutMs, 3 * batchTimeoutMs + 2 * 60 * 1000);
  });

  it("grupo com 1 batch só → teto = 1 batch + bisecção + margem", () => {
    const timeoutMs = computeWorkerTimeoutMs({
      batches: [["a.test.ts"]],
      batchTimeoutMs: 5 * 60 * 1000,
      bisectBudgetMs: 10 * 60 * 1000,
    });
    assert.equal(timeoutMs, 5 * 60 * 1000 + 10 * 60 * 1000 + 2 * 60 * 1000);
  });
});

/** Constantes de prioridade nos testes — alias explícito pra não confundir
 *  com o `osConstants` que `scripts/run-tests.ts` importa. */
const osConstantsTest = os.constants;

/** #7883 (achado do review): distingue "este ambiente NEGA renice" de "o fix
 *  quebrou". Sem isso, um early-return por permissão faz o teste passar com
 *  zero asserção e parecer verde. Mede num processo filho pra não mutar o
 *  runner. Memoizado — spawn não é barato e a resposta não muda na rodada. */
let podeRebaixarCache: boolean | null = null;
function podeRebaixar(): boolean {
  if (podeRebaixarCache !== null) return podeRebaixarCache;
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      "const os=require('node:os');try{os.setPriority(0,os.constants.priority.PRIORITY_BELOW_NORMAL);process.exit(os.getPriority()>0?0:1)}catch{process.exit(1)}",
    ],
    { encoding: "utf8" },
  );
  podeRebaixarCache = r.status === 0;
  return podeRebaixarCache;
}

describe("teto de processos em voo fora do CI (#7934)", () => {
  // Decisão do editor (10/09/2026): menos CPU vale mais que suíte local
  // rápida. O que o #7875 mediu de ruim ao cortar concorrência foi batch
  // estourando teto de tempo FIXO — por isso o plano também escala o teto.
  it("default local = LOCAL_PROCS_PER_CPU × nCPU dividido pelos workers", () => {
    const plan = resolveConcurrencyPlan({}, 20, 4);
    assert.equal(plan.perWorker, Math.floor((LOCAL_PROCS_PER_CPU * 20) / 4));
    assert.equal(plan.total, plan.perWorker! * 4);
    assert.ok(plan.total! < 4 * 19, "precisa ficar abaixo do regime anterior (4 × (nCPU-1))");
  });

  it("máquina fraca (300: 8 CPUs) cai bem abaixo do regime anterior de 28", () => {
    const plan = resolveConcurrencyPlan({}, 8, 4);
    assert.equal(plan.perWorker, 1);
    assert.equal(plan.total, 4);
  });

  it("máquina minúscula (2 CPUs): nunca zero processos — 1 por worker é o piso", () => {
    const plan = resolveConcurrencyPlan({}, 2, 2);
    assert.equal(plan.perWorker, null, "com 2 CPUs o default do Node já é 1 por worker — nada a cortar");
    assert.equal(resolveConcurrencyPlan({}, 1, 1).perWorker, null);
  });

  it("teto de tempo escala na mesma razão da concorrência cortada — nunca menor que o antigo", () => {
    const plan = resolveConcurrencyPlan({}, 20, 4);
    assert.equal(plan.timeoutScale, 19 / plan.perWorker!);
    assert.ok(plan.timeoutScale > 1);
  });

  it("CI sem override: nada muda (runner dedicado)", () => {
    assert.deepEqual(resolveConcurrencyPlan({ CI: "true" }, 4, 4), { perWorker: null, timeoutScale: 1, total: null });
  });

  it("CI=false / CI=0 contam como local — o teto continua valendo", () => {
    assert.deepEqual(resolveConcurrencyPlan({ CI: "false" }, 20, 4), resolveConcurrencyPlan({}, 20, 4));
    assert.deepEqual(resolveConcurrencyPlan({ CI: "0" }, 20, 4), resolveConcurrencyPlan({}, 20, 4));
  });

  it("REGRESSÃO: o taskkill do killProcessTree também leva windowsHide (senão o kill abre janela)", () => {
    const fonte = readFileSync(fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url)), "utf8");
    assert.match(fonte, /spawnSync\("taskkill",.*windowsHide: true/);
  });

  it("REGRESSÃO: o plano usa os workers que de fato rodam e escala a bisecção junto", () => {
    const fonte = readFileSync(fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url)), "utf8");
    const entrypoint = fonte.slice(fonte.lastIndexOf("if (isMainModule(import.meta.url))"));
    assert.match(entrypoint, /resolveConcurrencyPlan\(process\.env, cpus, workersInUse/);
    assert.match(entrypoint, /runTestBatchesParallel\(\{[^}]*bisectTimeoutMs/);
  });

  it("RUN_TESTS_MAX_PROCS vale inclusive no CI e nunca dá menos de 1 por worker", () => {
    assert.equal(resolveConcurrencyPlan({ CI: "true", RUN_TESTS_MAX_PROCS: "8" }, 20, 4).perWorker, 2);
    assert.equal(resolveConcurrencyPlan({ RUN_TESTS_MAX_PROCS: "1" }, 20, 4).perWorker, 1);
  });

  it("RUN_TESTS_MAX_PROCS inválido cai no default local, nunca lança", () => {
    assert.deepEqual(resolveConcurrencyPlan({ RUN_TESTS_MAX_PROCS: "banana" }, 8, 4), resolveConcurrencyPlan({}, 8, 4));
  });

  it("--test-concurrency já nos args: quem chamou decidiu, o plano não sobrepõe", () => {
    assert.equal(resolveConcurrencyPlan({}, 20, 4, ["--test-concurrency=3"]).perWorker, null);
  });

  it("teto que não fica abaixo do default do Node devolve plano vazio (não passa flag à toa)", () => {
    assert.equal(resolveConcurrencyPlan({ RUN_TESTS_MAX_PROCS: "1000" }, 8, 4).perWorker, null);
  });

  it("REGRESSÃO: o entrypoint aplica o plano — flag e teto de tempo chegam no runTestBatchesParallel", () => {
    const fonte = readFileSync(fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url)), "utf8");
    const entrypoint = fonte.slice(fonte.lastIndexOf("if (isMainModule(import.meta.url))"));
    const posPlano = entrypoint.indexOf("resolveConcurrencyPlan(");
    const posDespacho = entrypoint.indexOf("runTestBatchesParallel(");
    assert.ok(posPlano !== -1 && posPlano < posDespacho, "o entrypoint precisa calcular o plano antes de despachar");
    assert.match(entrypoint, /runTestBatchesParallel\(\{[^}]*planArgs[^}]*batchTimeoutMs/, "plano calculado e descartado seria no-op");
  });
});

describe("prioridade de CPU (#7875)", () => {
  // CONTEXTO (o que este bloco protege contra): a 1ª tentativa de fix pro
  // #7875 foi reduzir a concorrência (teto de `--test-concurrency` pra que
  // `workers × concorrência` não passasse do hardware). MEDIDO e REPROVADO —
  // 80 → 40 processos em voo deixou a rodada 2,5× mais lenta (236s → >600s,
  // nem terminou) e fez 4 batches estourarem o timeout de 300s. A suíte é
  // I/O-bound: oversubscrever compra sobreposição real. Estes testes travam
  // o mecanismo que de fato resolve (ceder CPU, não reduzir trabalho) pra
  // que ninguém "conserte" isto de volta pro caminho que já reprovou.
  // (#7934: o teto de processos que entrou depois é escolha do editor, não
  // otimização — ver o describe do #7934 acima.)
  it("default é below-normal — a suíte cede CPU sem precisar de env nenhuma", () => {
    assert.equal(resolvePriority(undefined), os.constants.priority.PRIORITY_BELOW_NORMAL);
    assert.equal(resolvePriority(""), os.constants.priority.PRIORITY_BELOW_NORMAL);
    assert.equal(resolvePriority("below-normal"), os.constants.priority.PRIORITY_BELOW_NORMAL);
  });

  it("RUN_TESTS_PRIORITY=normal desliga (null = não mexe na prioridade herdada)", () => {
    assert.equal(resolvePriority("normal"), null);
    assert.equal(resolvePriority("NORMAL"), null, "case-insensitive");
    assert.equal(resolvePriority(" normal "), null, "tolera espaço");
  });

  it("RUN_TESTS_PRIORITY=low desce mais que o default", () => {
    assert.equal(resolvePriority("low"), os.constants.priority.PRIORITY_LOW);
    assert.ok(
      os.constants.priority.PRIORITY_LOW > os.constants.priority.PRIORITY_BELOW_NORMAL,
      "no Node, número MAIOR = prioridade menor",
    );
  });

  it("valor inválido cai no default seguro, nunca lança nem desliga", () => {
    assert.equal(resolvePriority("banana"), os.constants.priority.PRIORITY_BELOW_NORMAL);
  });

  it("lowerOwnPriority respeita o desligamento e não toca no processo", () => {
    // Único caminho seguro de exercitar no processo ATUAL: o que por
    // definição não muta nada.
    const antes = os.getPriority();
    assert.equal(lowerOwnPriority({ RUN_TESTS_PRIORITY: "normal" }), false);
    assert.equal(os.getPriority(), antes, "com 'normal' a prioridade do processo fica intacta");
  });

  // A mutação real fica CONTIDA num processo filho. Chamar `lowerOwnPriority`
  // no processo de teste rebaixaria o próprio runner — e no Windows *subir*
  // prioridade de volta exige privilégio que normalmente não se tem, então o
  // "restaura no final" falha calado e o rebaixamento vaza pro resto da
  // rodada (medido ao vivo: o arquivo saiu de ~8 s pra >400 s). Não mutar o
  // que se está verificando.
  it("lowerOwnPriority de fato baixa a prioridade — verificado em processo filho isolado", () => {
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        [
          "const os = require('node:os');",
          "const antes = os.getPriority();",
          "try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { process.exit(42); }",
          "console.log(JSON.stringify({ antes, depois: os.getPriority() }));",
        ].join(""),
      ],
      { encoding: "utf8" },
    );
    if (child.status === 42) {
      assert.ok(!podeRebaixar(), "filho falhou ao renice num ambiente que PERMITE renice — isso é defeito, não ambiente");
      return;
    }
    assert.equal(child.status, 0, `filho falhou: ${child.stderr}`);
    const { antes, depois } = JSON.parse(child.stdout.trim()) as { antes: number; depois: number };
    // NÃO assertar `depois > antes`. Quando a suíte roda pelo `run-tests.ts`
    // (produção e CI), este processo já é descendente do entrypoint que
    // rebaixou a árvore: o filho NASCE em BELOW_NORMAL e a chamada vira
    // no-op. A asserção de "diminuiu" quebrou no CI com `antes=10 depois=10`
    // enquanto o fix estava correto — e esse fato é, ele próprio, a prova
    // e2e de que a herança do entrypoint chega até aqui (o que o hang do
    // #7885 impede de medir localmente).
    //
    // O invariante real são as duas coisas abaixo: termina NO ALVO, e nunca
    // SOBE (subir seria o oposto do que o fix quer, e exigiria privilégio).
    assert.equal(
      depois,
      os.constants.priority.PRIORITY_BELOW_NORMAL,
      `esperado terminar em BELOW_NORMAL: antes=${antes} depois=${depois}`,
    );
    assert.ok(depois >= antes, `lowerOwnPriority nunca pode SUBIR prioridade: antes=${antes} depois=${depois}`);
  });

  // REGRESSÃO do achado do review da PR #7883 (confiança alta): os testes de
  // herança abaixo provam que o SO propaga prioridade, mas NÃO que a produção
  // está LIGADA — apagar a chamada `lowerOwnPriority()` do entrypoint (que é
  // o fix inteiro do #7875) passaria por eles sem acusar nada.
  //
  // O teste ideal seria end-to-end (rodar o CLI real e deixar um arquivo de
  // teste reportar a prioridade herdada). Foi escrito e NÃO entrou: nesta
  // máquina qualquer `node --test` spawnado trava em `spawn ETIMEDOUT`
  // (pré-existente, reproduzido em master limpo — ver a seção de limite de
  // validação no PR #7883), então ele custava 120 s de timeout e degradava a
  // suíte local. Enquanto esse hang não for resolvido, este guard estrutural
  // cobre a regressão concreta que o review apontou: a chamada sumir.
  it("REGRESSÃO: o entrypoint CHAMA lowerOwnPriority antes de qualquer fork/spawn", () => {
    const fonte = readFileSync(fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url)), "utf8");
    const entrypoint = fonte.slice(fonte.lastIndexOf("if (isMainModule(import.meta.url))"));
    assert.ok(
      entrypoint.length > 0,
      "não achei o bloco de entrypoint em scripts/run-tests.ts — este guard precisa ser reescrito",
    );
    const posChamada = entrypoint.indexOf("lowerOwnPriority()");
    assert.ok(
      posChamada !== -1,
      "o entrypoint não chama mais lowerOwnPriority() — o fix do #7875 virou no-op: a suíte volta a " +
        "disputar CPU de igual pra igual com o trabalho interativo",
    );
    // Precisa vir ANTES do despacho: a árvore herda no fork/spawn, então
    // rebaixar depois não alcança quem já nasceu.
    for (const depois of ["runAsWorker(", "runTestBatchesParallel("]) {
      const posDepois = entrypoint.indexOf(depois);
      assert.ok(posDepois !== -1, `esperava achar ${depois} no entrypoint`);
      assert.ok(
        posChamada < posDepois,
        `lowerOwnPriority() precisa vir ANTES de ${depois} — depois do fork/spawn os filhos já nasceram ` +
          "em prioridade normal e não herdam mais nada",
      );
    }
  });

  it("o filho HERDA a prioridade — é o que faz 1 chamada no entrypoint cobrir a árvore toda", () => {
    // Invariante central do fix: `lowerOwnPriority` roda uma vez, antes de
    // qualquer fork/spawn, e todo `node --test` + todo neto por arquivo
    // nascem já rebaixados. Se a herança parar de valer, o fix vira no-op
    // para os processos que de fato consomem a CPU.
    const child = spawnSync(
      process.execPath,
      [
        "-e",
        [
          "const os = require('node:os');",
          "const { spawnSync } = require('node:child_process');",
          "try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { process.exit(42); }",
          "const neto = spawnSync(process.execPath, ['-e', \"console.log(require('node:os').getPriority())\"], { encoding: 'utf8' });",
          "console.log(JSON.stringify({ pai: os.getPriority(), neto: Number(neto.stdout.trim()) }));",
        ].join(""),
      ],
      { encoding: "utf8" },
    );
    if (child.status === 42) {
      assert.ok(!podeRebaixar(), "filho falhou ao renice num ambiente que PERMITE renice — isso é defeito, não ambiente");
      return;
    }
    assert.equal(child.status, 0, `filho falhou: ${child.stderr}`);
    const { pai, neto } = JSON.parse(child.stdout.trim()) as { pai: number; neto: number };
    assert.equal(neto, pai, "neto tem que herdar a prioridade do pai — senão o fix não alcança quem gasta CPU");
  });
});

describe("runTestBatchesParallel (#6877) — integração REAL com fork() (sem spawn injetado)", () => {
  // #7885: os 3 testes `it()` deste describe que rodam `fork()`/`spawnSync`
  // real nunca passavam `batchTimeoutMs`/`bisectBudgetMs` — herdavam os
  // defaults de PRODUÇÃO (`DEFAULT_BATCH_TIMEOUT_MS` 5min +
  // `DEFAULT_BISECT_BUDGET_MS` 10min), dimensionados pra batches REAIS de
  // ~150 arquivos levando 40-90s. As fixtures aqui são arquivos de 1 linha
  // que sempre completaram em <1s em toda medição feita (isolado, arquivo
  // inteiro, spawnSync aninhado replicando a produção, e sob contenção real
  // de CPU — 40 processos concorrentes num 20-core, ver issue). Resultado:
  // `computeWorkerTimeoutMs` somava os dois defaults + margem fixa e
  // chegava a ~17-22min de teto ANTES do próprio mecanismo interno de
  // SIGKILL+killProcessTree deste módulo ter chance de rodar — bem acima do
  // teto de qualquer harness externo com paciência menor (a issue cita
  // timeout de Bash de 120s/600s), que aborta a árvore de processos por
  // FORA do controle deste script, sem o cleanup de `killProcessTree` — a
  // causa mais provável dos órfãos "de 3 gerações" relatados na issue.
  // Nenhuma tentativa de reprodução do hang em si (isolado, arquivo
  // inteiro, camada extra de spawnSync aninhado, sob 40 processos de carga
  // real) reproduziu um travamento GENUÍNO nesta máquina (Neo, 20 cores —
  // mesma da issue) — ver comentário da issue #7885 com o que foi
  // descartado. Isto não afirma ter corrigido a causa do hang (que segue
  // não reproduzida/não confirmada); bound explicitamente o teto pra um
  // valor proporcional à fixture — reduz o pior caso de "5-22min de espera
  // + janela de órfãos" pra POUCOS MINUTOS (o `WORKER_TIMEOUT_MARGIN_MS` de
  // 2min fixo de `scripts/run-tests.ts` não é overridável e domina o piso
  // — não "segundos"), independente da causa raiz.
  const TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS = 20_000;

  // REGRESSÃO (#7885): documenta e trava a PROPRIEDADE da constante — com
  // `TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS` e bisect desligado, o teto de pior
  // caso de um worker fica em poucos minutos, contra ~17min dos defaults de
  // produção. NÃO trava o fio: se alguém remover `batchTimeoutMs`/
  // `bisectBudgetMs` dos `it()`s abaixo, este teste continua passando (o
  // guard disso seria instrumentar `runTestBatchesParallel`, fora de escopo
  // aqui). `computeWorkerTimeoutMs` é a MESMA função que `runWorker` usa em
  // produção — este teste não reimplementa a conta.
  it("REGRESSÃO (#7885): teto do worker pra fixtures triviais fica em minutos, não nos ~17min dos defaults de produção", () => {
    const worstCaseWithFixtureTimeout = computeWorkerTimeoutMs({
      batches: [["a.test.ts"]],
      batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
      bisectBudgetMs: 0,
    });
    const worstCaseWithProductionDefaults = computeWorkerTimeoutMs({
      batches: [["a.test.ts"]],
      batchTimeoutMs: DEFAULT_BATCH_TIMEOUT_MS,
      bisectBudgetMs: DEFAULT_BISECT_BUDGET_MS,
    });
    assert.ok(
      worstCaseWithFixtureTimeout < 3 * 60 * 1000,
      `teto do worker com timeout de fixture deveria ficar bem abaixo de 3min, ficou em ${worstCaseWithFixtureTimeout}ms`,
    );
    assert.ok(
      worstCaseWithFixtureTimeout < worstCaseWithProductionDefaults / 5,
      "o teto com timeout de fixture precisa ser uma fração pequena do teto com defaults de produção — senão a fixture não está mais bounded",
    );
  });

  it("2 batches distribuídos em 2 workers reais (fork + IPC) → exit 0, ambos completam", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-parallel-it-"));
    try {
      const okTest = (name: string) =>
        `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("${name}", () => { assert.equal(1, 1); });\n`;
      const fileA = join(dir, "a.test.ts");
      const fileB = join(dir, "b.test.ts");
      writeFileSync(fileA, okTest("a"));
      writeFileSync(fileB, okTest("b"));
      const scriptPath = fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url));

      const exit = await runTestBatchesParallel({
        files: [fileA, fileB],
        batchSize: 1, // força 2 batches → 2 workers reais em paralelo
        workerCount: 2,
        scriptPath,
        // #7885: ver comentário acima do describe.
        batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
        bisectBudgetMs: 0,
      });
      assert.equal(exit, 0, "2 arquivos de teste genuinamente OK, rodados via fork() real → exit 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("1 dos 2 batches falha de verdade → exit agregado 1 (falha real de um worker não é engolida)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-parallel-it-fail-"));
    try {
      const okTest = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n`;
      const failTest = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("fail", () => { assert.equal(1, 2); });\n`;
      const fileOk = join(dir, "ok.test.ts");
      const fileFail = join(dir, "fail.test.ts");
      writeFileSync(fileOk, okTest);
      writeFileSync(fileFail, failTest);
      const scriptPath = fileURLToPath(new URL("../scripts/run-tests.ts", import.meta.url));

      const exit = await runTestBatchesParallel({
        files: [fileOk, fileFail],
        batchSize: 1,
        workerCount: 2,
        scriptPath,
        // #7885: ver comentário acima do describe.
        batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
        bisectBudgetMs: 0,
      });
      assert.equal(exit, 1, "1 worker com falha real de asserção → agregado nunca vira 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // REGRESSÃO (achado do fleet review da PR #6909, P1/P2 confiança alta,
  // reportado por 3 dos 5 agentes independentemente): nenhum teste forçava
  // um worker a morrer SEM mandar o resultado via IPC — exatamente o
  // cenário que o `child.on("exit")` de `runWorker` existe pra cobrir
  // (docstring do módulo: "nunca deixa resultado ausente virar sucesso,
  // mesmo princípio do #6822 aplicado ao nível de worker"). `scriptPath`
  // aponta pra um script REAL, minúsculo, que sai com `process.exit(1)`
  // SEM NUNCA chamar `process.send` — simula um crash puro (SIGSEGV, OOM,
  // exceção não-tratada antes do `runAsWorker` terminar).
  it("REGRESSÃO (#6909): worker morre SEM enviar resultado via IPC → exit 1, nunca mascarado como sucesso", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-parallel-it-crash-"));
    try {
      const crashingScript = join(dir, "crashing-worker.mjs");
      // Nunca chama process.send — simula um crash antes do runAsWorker
      // conseguir mandar o resultado (o `fork()` real ainda estabelece o
      // canal IPC normalmente; o que falta é o PROCESSO usá-lo).
      writeFileSync(crashingScript, "process.exit(1);\n");
      const okTest = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n`;
      const fileA = join(dir, "a.test.ts");
      const fileB = join(dir, "b.test.ts");
      writeFileSync(fileA, okTest);
      writeFileSync(fileB, okTest);

      const exit = await runTestBatchesParallel({
        // #6877: `batches.length <= 1` cai no fallback sequencial mesmo com
        // `workerCount > 1` — 2 arquivos/batchSize 1 força 2 batches, então
        // o caminho `fork()` real (que é o que este teste precisa exercitar)
        // realmente dispara em vez de silenciosamente cair pro sequencial
        // (que ignoraria `scriptPath` — nunca chamaria o script crashado).
        files: [fileA, fileB],
        batchSize: 1,
        workerCount: 2,
        scriptPath: crashingScript,
        // #7885: ver comentário acima do describe. `crashingScript` sai
        // (`process.exit(1)`) antes de chegar em qualquer `spawnSync` real,
        // então na prática o teto do worker nunca é exercitado aqui — mas o
        // MESMO `computeWorkerTimeoutMs` de produção ainda é quem decide o
        // teto do `setTimeout` de `runWorker` pra este payload, então sem
        // este bound ele herdaria o mesmo pior caso de ~17-22min dos outros
        // 2 testes deste describe se o comportamento do fixture mudasse.
        batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
        bisectBudgetMs: 0,
      });
      assert.equal(exit, 1, "worker crashado sem IPC nunca pode sair como sucesso — mesmo princípio do #6822");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // REGRESSÃO (#7430): `runWorker` não pode resolver a Promise antes dos
  // stdio (`stdout`/`stderr`) do filho terminarem de drenar pro pai — era
  // exatamente essa janela (resolver em `'exit'`/na chegada da mensagem IPC,
  // que dispara ANTES do stream terminar de encanar) que a hipótese
  // remanescente da issue aponta como causa de "pass N, fail 0, exit 1":
  // com 3 níveis de aninhamento (`test/run-tests.test.ts` — ELE MESMO um dos
  // arquivos de um batch real — fazendo `fork()` genuíno pros seus próprios
  // testes de integração), um worker de nível 1 podia reportar resultado via
  // IPC e a Promise resolver ANTES de todo o stdout/stderr do filho (nível
  // 2) já ter sido encanado — perdendo dados/derrubando escrita tardia.
  //
  // Este teste usa um script REAL (fork() genuíno, não mock) que manda a
  // mensagem IPC IMEDIATAMENTE e só escreve no stdout + sai DEPOIS de um
  // delay — reproduzindo deterministicamente a ordem de eventos que causava
  // o vazamento (mensagem chega antes do stream terminar). Se `runWorker`
  // resolvesse cedo demais (código pré-#7430, baseado em `'message'`/`'exit'`),
  // este teste capturaria a saída do `runTestBatchesParallel` SEM o marcador
  // tardio já escrito. Depois do fix (resolve em `'close'`, que só dispara
  // depois que o stdio do filho fecha), o marcador SEMPRE está presente no
  // stdout capturado no momento em que a Promise resolve.
  it("REGRESSÃO (#7430): resultado só é aceito depois que stdout do worker termina de drenar (nunca antes, mesmo com IPC chegando cedo)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-parallel-it-drain-"));
    try {
      // Script forkado real: manda o resultado via IPC de imediato, mas só
      // escreve no stdout e sai 150ms depois — simula o stdout do filho
      // ainda "em trânsito" quando a mensagem IPC já chegou.
      const delayedScript = join(dir, "delayed-drain-worker.mjs");
      writeFileSync(
        delayedScript,
        [
          "process.send({ exitCode: 0, completedFiles: 1, totalPass: 1, totalFail: 0, failedBatches: [] });",
          "setTimeout(() => {",
          '  process.stdout.write("TRAILING_MARKER_AFTER_MESSAGE\\n");',
          "  process.exit(0);",
          "}, 150);",
        ].join("\n"),
      );
      const okTest = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n`;
      const fileA = join(dir, "a.test.ts");
      const fileB = join(dir, "b.test.ts");
      writeFileSync(fileA, okTest);
      writeFileSync(fileB, okTest);

      const originalWrite = process.stdout.write.bind(process.stdout);
      const captured: string[] = [];
      process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        captured.push(String(chunk));
        return (originalWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write;

      let exit: number;
      try {
        exit = await runTestBatchesParallel({
          files: [fileA, fileB],
          batchSize: 1,
          workerCount: 2,
          scriptPath: delayedScript,
          batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
          bisectBudgetMs: 0,
        });
      } finally {
        process.stdout.write = originalWrite;
      }

      assert.equal(exit, 0, "os 2 workers reportaram sucesso — o resultado real nunca deveria virar falha");
      assert.ok(
        captured.some((c) => c.includes("TRAILING_MARKER_AFTER_MESSAGE")),
        `o marcador escrito DEPOIS da mensagem IPC precisa ter sido drenado ANTES da Promise de runTestBatchesParallel resolver — capturado: ${JSON.stringify(captured)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // REGRESSÃO (#8549): "npm test sai exit code 1 com 'fail 0' — o rodapé do
  // log mente por STREAM, não por bug de contagem". Achado ao vivo (PRs
  // #8545/#8546, overnight 260920b): o `RESUMO AGREGADO` (com o fail count
  // e o batch culpado CORRETOS) já era escrito minutos antes do fim real do
  // log — só que em `process.stderr`, uma stream/fd DISTINTA de
  // `process.stdout` (onde todo o ruído dos workers concorrentes vai via
  // `emit()`/`pipeWorkerStream`). Sem ordenação garantida entre 2 streams
  // independentes, um consumidor externo (log do CI) via o sumário CRU de
  // QUALQUER batch que por acaso fosse o último a drenar seu `stdout`
  // (quase sempre `fail 0`, a maioria dos batches passa) DEPOIS do
  // `RESUMO AGREGADO` correto — dando a falsa impressão de "0 falhas,
  // exit 1 inexplicável". O exit code sempre esteve certo; só a ÚLTIMA
  // LINHA VISÍVEL enganava.
  //
  // Este teste reusa o fixture do teste de drenagem do #7430 logo acima
  // (delayedScript que manda IPC IMEDIATO mas só escreve no stdout depois
  // de um delay) — mas em vez de só confirmar que o marcador tardio foi
  // drenado, confirma que a linha final (`RESUMO AGREGADO`) sai na MESMA
  // stream (`stdout`) que o marcador, e nessa ordem: marcador ANTES,
  // agregado DEPOIS. Antes do fix (#8549), o agregado ia pra `process.
  // stderr` — capturado num balde separado, sem relação de ordem alguma com
  // o `stdout` mockado aqui. **Escopo do que este teste PROVA vs. não
  // prova**: a garantia estrutural (mesma stream ⇒ FIFO garantido pelo
  // Node) é o que elimina a classe do bug — não uma reprodução do timing
  // exato de buffer/flush assíncrono do SO sob carga real de CI (múltiplos
  // workers concorrentes disputando o mesmo pipe), que é impraticável de
  // reproduzir de forma determinística num teste rápido (a própria issue
  // #8549 autoriza essa limitação quando genuinamente não reproduzível).
  it("REGRESSÃO (#8549): RESUMO AGREGADO sai em stdout (mesma stream dos workers), nunca em stderr — nunca aparece 'antes' de output tardio ainda em trânsito", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-parallel-it-stream-order-"));
    try {
      // Mesmo fixture do teste de drenagem do #7430: manda o resultado via
      // IPC de imediato, escreve no stdout só 150ms depois. Aqui o
      // `exitCode: 1`/`totalFail: 1` simula o cenário real da issue — um
      // batch com falha genuína, cujo diagnóstico correto (`RESUMO
      // AGREGADO ... fail 1`) não pode ficar "escondido" atrás de output
      // tardio de outro worker saudável.
      const delayedScript = join(dir, "delayed-drain-worker.mjs");
      writeFileSync(
        delayedScript,
        [
          "process.send({ exitCode: 1, completedFiles: 1, totalPass: 0, totalFail: 1, failedBatches: ['grupo-fake'] });",
          "setTimeout(() => {",
          '  process.stdout.write("TRAILING_MARKER_AFTER_MESSAGE\\n");',
          "  process.exit(0);",
          "}, 150);",
        ].join("\n"),
      );
      const okTest = `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("ok", () => { assert.equal(1, 1); });\n`;
      const fileA = join(dir, "a.test.ts");
      const fileB = join(dir, "b.test.ts");
      writeFileSync(fileA, okTest);
      writeFileSync(fileB, okTest);

      const originalStdoutWrite = process.stdout.write.bind(process.stdout);
      const originalStderrWrite = process.stderr.write.bind(process.stderr);
      // Ordem de chegada preservada NUM SÓ array, com o rótulo da stream —
      // é essa ordem combinada que um log de CI real também produz (ambas
      // as streams intercaladas por ordem de chegada).
      const captured: Array<{ stream: "stdout" | "stderr"; text: string }> = [];
      process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        captured.push({ stream: "stdout", text: String(chunk) });
        return (originalStdoutWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
        captured.push({ stream: "stderr", text: String(chunk) });
        return (originalStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
      }) as typeof process.stderr.write;

      let exit: number;
      try {
        exit = await runTestBatchesParallel({
          files: [fileA, fileB],
          batchSize: 1,
          workerCount: 2,
          scriptPath: delayedScript,
          batchTimeoutMs: TRIVIAL_FIXTURE_BATCH_TIMEOUT_MS,
          bisectBudgetMs: 0,
        });
      } finally {
        process.stdout.write = originalStdoutWrite;
        process.stderr.write = originalStderrWrite;
      }

      assert.equal(exit, 1, "os 2 workers reportaram falha (fake) — precisa propagar como exit 1");

      const markerIndex = captured.findIndex((c) => c.text.includes("TRAILING_MARKER_AFTER_MESSAGE"));
      const aggregateIndex = captured.findIndex((c) => c.text.includes("RESUMO AGREGADO"));
      assert.ok(markerIndex >= 0, `marcador tardio precisa ter sido capturado — capturado: ${JSON.stringify(captured)}`);
      assert.ok(aggregateIndex >= 0, `RESUMO AGREGADO precisa ter sido escrito — capturado: ${JSON.stringify(captured)}`);
      assert.equal(
        captured[aggregateIndex]!.stream,
        "stdout",
        "RESUMO AGREGADO precisa sair em stdout — nunca stderr (#8549): é a MESMA stream que carrega o ruído dos workers, a única forma de garantir ordem FIFO relativa a ele",
      );
      assert.ok(
        aggregateIndex > markerIndex,
        `RESUMO AGREGADO (índice ${aggregateIndex}) precisa aparecer DEPOIS do output tardio do worker (índice ${markerIndex}) — senão o rodapé do log volta a mentir por ordem (#8549). Capturado: ${JSON.stringify(captured)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Teste direto de `cleanChildEnv` (achado do review, P3: só era exercitada
  // indiretamente pelos 2 testes de integração real acima — uma regressão
  // aqui apareceria como "exit code errado" sem nomear a causa real).
  it("REGRESSÃO (#6909): cleanChildEnv remove NODE_TEST_CONTEXT/NODE_TEST_WORKER_ID, preserva o resto do env", () => {
    const fakeEnv = {
      NODE_TEST_CONTEXT: "1",
      NODE_TEST_WORKER_ID: "3",
      PATH: "/usr/bin",
      HOME: "/home/x",
    };
    const cleaned = cleanChildEnv(fakeEnv as NodeJS.ProcessEnv);
    assert.equal("NODE_TEST_CONTEXT" in cleaned, false);
    assert.equal("NODE_TEST_WORKER_ID" in cleaned, false);
    assert.equal(cleaned.PATH, "/usr/bin");
    assert.equal(cleaned.HOME, "/home/x");
  });

  it("cleanChildEnv: env sem as chaves NODE_TEST_* não lança, devolve intacto", () => {
    const fakeEnv = { PATH: "/usr/bin" };
    assert.deepEqual(cleanChildEnv(fakeEnv as NodeJS.ProcessEnv), fakeEnv);
  });
});

describe("wasKilledByTimeout / killProcessTree (#7753) — unit, sem processo real", () => {
  it("wasKilledByTimeout: true quando error.code === ETIMEDOUT", () => {
    const result = {
      status: null,
      signal: null,
      pid: 42,
      stdout: "",
      stderr: "",
      output: [],
      error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }),
    } as unknown as ReturnType<typeof import("node:child_process").spawnSync>;
    assert.equal(wasKilledByTimeout(result, "SIGKILL"), true);
  });

  it("wasKilledByTimeout: true quando result.signal bate com o killSignal (sem error.code)", () => {
    const result = {
      status: null,
      signal: "SIGKILL",
      pid: 42,
      stdout: "",
      stderr: "",
      output: [],
    } as unknown as ReturnType<typeof import("node:child_process").spawnSync>;
    assert.equal(wasKilledByTimeout(result, "SIGKILL"), true);
  });

  it("wasKilledByTimeout: false no caminho feliz (status 0, sem error, sem signal) — nunca dispara em batch saudável", () => {
    const result = {
      status: 0,
      signal: null,
      pid: 42,
      stdout: OK_SUMMARY,
      stderr: "",
      output: [],
    } as unknown as ReturnType<typeof import("node:child_process").spawnSync>;
    assert.equal(wasKilledByTimeout(result, "SIGKILL"), false);
  });

  it("killProcessTree (POSIX): manda o sinal pro GRUPO (-pid), nunca pro PID isolado", (t) => {
    if (process.platform === "win32") return; // caminho POSIX só — ver teste Windows abaixo
    const calls: Array<{ pid: number; signal: string }> = [];
    t.mock.method(process, "kill", (pid: number, signal: string) => {
      calls.push({ pid, signal });
      return true;
    });
    killProcessTree(4242, "SIGKILL");
    assert.deepEqual(calls, [{ pid: -4242, signal: "SIGKILL" }], "pid negativo é a convenção do kernel pra 'grupo inteiro', não o PID isolado");
  });

  it("killProcessTree: ESRCH (grupo já não existe) é engolido, nunca lança — best-effort", (t) => {
    if (process.platform === "win32") return;
    t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    assert.doesNotThrow(() => killProcessTree(4242, "SIGKILL"));
  });

  it("killProcessTree: pid ausente/inválido (undefined, 0, negativo, NaN) nunca chama process.kill", (t) => {
    if (process.platform === "win32") return;
    const calls: unknown[] = [];
    t.mock.method(process, "kill", (...args: unknown[]) => {
      calls.push(args);
      return true;
    });
    killProcessTree(undefined, "SIGKILL");
    killProcessTree(0, "SIGKILL");
    killProcessTree(-1, "SIGKILL");
    killProcessTree(NaN, "SIGKILL");
    assert.deepEqual(calls, [], "sem PID válido não há grupo pra alcançar — nunca chama process.kill(-0)/(-NaN)/etc.");
  });
});

// REGRESSÃO (#7753, issue original): "várias sessões node.js começam em
// paralelo" — 11 órfãos de ~4,7 dias medidos ao vivo no `300` (`load
// average` 2,6× o número de cores). Causa: `spawnSync` com `timeout` mata só
// o processo DIRETO (`node --test <batch>`); o runner nativo roda com
// `--test-isolation=process` (default), spawnando 1 processo NETO por
// arquivo — o SIGKILL do timeout nunca alcançava esse neto, que sobrevivia
// reparentado pro init/systemd.
//
// Este teste dispara `runTestBatches` de VERDADE (spawnSync real, nunca
// injetado) sobre um arquivo-fixture que trava de propósito, com
// `batchTimeoutMs` bem curto — reproduz o cenário exato da issue (medido ao
// vivo antes do fix, ver PR): o processo `node --test` do batch spawna um
// neto isolado pro único arquivo, o neto escreve o PRÓPRIO pid num arquivo
// (prova de que ele de fato rodou e ficou vivo o suficiente pra travar), e
// nunca retorna. Depois do timeout, assere que o neto NÃO sobreviveu —
// antes do fix (detached:true + killProcessTree no grupo), este teste FALHA
// (o pid continua respondendo a `process.kill(pid, 0)`).
describe("runOne mata a árvore inteira no timeout — integração REAL (#7753, sem spawn injetado)", () => {
  it("batch travado + timeout curto → o processo NETO (isolamento por processo) morre junto, não fica órfão", async () => {
    const dir = mkdtempSync(join(tmpdir(), "run-tests-orphan-it-"));
    const pidFile = join(dir, "grandchild.pid");
    try {
      // Escreve o próprio PID assim que o processo isolado do arquivo sobe
      // (topo do módulo — roda antes de qualquer `test()`), depois trava
      // pra sempre. `--test-isolation=process` garante que ESTE processo
      // (o que executa este arquivo) é um filho do `node --test` que
      // `runTestBatches` spawna — o "neto" da perspectiva deste script de
      // teste, exatamente como na issue.
      const hangFile = join(dir, "hang.test.ts");
      writeFileSync(
        hangFile,
        [
          `import { writeFileSync } from "node:fs";`,
          `import { test } from "node:test";`,
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          // Segura o event loop com um timer ATIVO, não com uma promise que
          // nunca resolve: o runner do Node cancela a promise ociosa sozinho
          // (~400ms no Node 20), e aí o batch termina ANTES do timeout — o
          // teste passaria com e sem o fix. Um `setInterval` mantém o handle
          // vivo em qualquer versão, então o timeout dispara de verdade e o
          // neto só morre se `killProcessTree` matar o grupo (achado
          // alta/P2 do review da PR #7764).
          `test("trava de propósito (#7753 fixture)", async () => { setInterval(() => {}, 1000); await new Promise(() => {}); });`,
        ].join("\n"),
      );

      const exit = runTestBatches({
        files: [hangFile],
        batchTimeoutMs: 5000,
        bisectBudgetMs: 0, // desliga a bisecção (#6822) — não é o que este teste cobre, e cada rodada extra é mais um spawn real
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });

      assert.equal(exit, 1, "batch travado é falha dura (#6822) — nunca sai 0");

      // O neto precisa ter chegado a rodar (senão o teste não prova nada —
      // teria "passado" só porque o processo nunca subiu).
      assert.ok(existsSync(pidFile), "o processo isolado do arquivo precisa ter subido e escrito o próprio pid antes de travar");
      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `pid do neto inválido: ${grandchildPid}`);

      // `runTestBatches` já retornou (spawnSync é síncrono) — o kill do
      // grupo já foi enviado antes do retorno. Pequena folga só pro kernel
      // processar o SIGKILL e reparentar/liberar o pid.
      await new Promise((resolve) => setTimeout(resolve, 300));

      const grandchildAlive = isPidAlive(grandchildPid);
      assert.equal(
        grandchildAlive,
        false,
        `REGRESSÃO #7753: neto (pid ${grandchildPid}) sobreviveu ao timeout do batch — vira órfão de vida longa (era exatamente o padrão medido ao vivo: 11 processos com ~4,7 dias de idade, PPID reparentado pro init/systemd)`,
      );
    } finally {
      // Rede de segurança: se o teste falhar ANTES do fix (ou por algum
      // motivo o kill não alcançar), garante que este teste não deixa pra
      // trás o mesmo tipo de órfão que está testando — nunca confia que a
      // asserção acima já limpou.
      if (existsSync(pidFile)) {
        const leftoverPid = Number(readFileSync(pidFile, "utf8").trim());
        if (Number.isInteger(leftoverPid) && leftoverPid > 0 && isPidAlive(leftoverPid)) {
          try {
            process.kill(leftoverPid, "SIGKILL");
          } catch {
            // já morto entre o assert e aqui — ok.
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#6783 — marcador contável do flake de módulo", () => {
  // A issue #6783 registra o 2º data point do flake e pede "mais dados". O
  // gargalo não era o flake ser raro — era cada ocorrência exigir que alguém
  // reparasse num log de CI e escrevesse uma issue à mão. Duas em meses.
  // O marcador torna a contagem um `grep`; estes casos travam o formato,
  // porque marcador que muda de forma silenciosamente não é contável.

  const MARKER = "RUN_TESTS_MODULE_FLAKE";
  it("o marcador SAI no stderr quando o retry dispara, com batch, contagem e módulo", () => {
    // Review do PR #7335 (P2): a 1ª versão deste teste lia o ARQUIVO-FONTE por
    // substring e conferia que os literais estavam lá. Isso trava a forma do
    // texto, não o comportamento — interpolação na ordem errada, `culprit`
    // calculado sobre a variável errada, ou o marcador emitido fora do branch
    // de retry passariam. E o requisito da #6783 é sobre o que SAI em runtime:
    // se o grep não achar a linha certa no log do CI, o marcador não serve.
    // Reescrito no molde do `runTestBatches — retry automático (#6495)` acima,
    // que já injeta spawn fake e captura o stderr.
    const escrito: string[] = [];
    let calls = 0;
    const exit = runTestBatches({
      files: ["/a.test.ts"],
      retryDelayMs: 0,
      spawn: (() => {
        calls++;
        if (calls === 1) {
          return {
            status: 1,
            stdout: "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/test/novo.test.ts'\nℹ fail 0\n",
            stderr: "",
          };
        }
        return { status: 0, stdout: "ℹ fail 0\n", stderr: "" };
      }) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => void escrito.push(s) },
    });

    assert.equal(exit, 0, "retry passou — o cenário é o do flake, não o de falha real");
    const marcador = escrito.join("").split("\n").find((l) => l.startsWith("RUN_TESTS_MODULE_FLAKE"));
    assert.ok(marcador, `nenhuma linha começando com ${MARKER} no stderr capturado`);
    assert.match(marcador, /batch=/);
    assert.match(marcador, /arquivos=1\b/, "a contagem tem de ser a do batch que falhou");
    assert.match(marcador, /modulo=\/repo\/test\/novo\.test\.ts/, "o módulo extraído tem de vir do output real");
  });

  it("sem retry (batch verde), o marcador NÃO aparece — senão a contagem infla", () => {
    const escrito: string[] = [];
    runTestBatches({
      files: ["/a.test.ts"],
      spawn: (() => ({ status: 0, stdout: "ℹ fail 0\n", stderr: "" })) as unknown as typeof import("node:child_process").spawnSync,
      stdout: { write: () => {} },
      stderr: { write: (s: string) => void escrito.push(s) },
    });
    assert.ok(!escrito.join("").includes(MARKER), "marcador só pode sair quando o retry de fato dispara");
  });

  it("o regex de extração acha o módulo nas duas formas que o Node emite", () => {
    // Node varia entre aspas e sem, conforme a versão/caminho do erro.
    const comAspas = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/test/novo.test.ts' imported from /repo/";
    const semAspas = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module /repo/test/novo.test.ts imported from /repo/";
    const RE = /Cannot find module '?([^'\s]+)'?/;
    assert.equal(RE.exec(comAspas)?.[1], "/repo/test/novo.test.ts");
    assert.equal(RE.exec(semAspas)?.[1], "/repo/test/novo.test.ts");
  });

  it("output sem a mensagem de módulo não quebra a extração (cai no fallback)", () => {
    const RE = /Cannot find module '?([^'\s]+)'?/;
    assert.equal(RE.exec("qualquer outra falha")?.[1] ?? "(arquivo não identificado no output)", "(arquivo não identificado no output)");
  });
});

describe("pipeWorkerStream (#7448) — erro de escrita no DESTINO do pipe é logado, não silenciado", () => {
  it("registra o pipe (dados fluem da origem pro destino)", () => {
    const source = new PassThrough();
    const destination = new PassThrough();
    pipeWorkerStream(source, destination, "stdout", "worker-1");

    const recebido: string[] = [];
    destination.on("data", (chunk) => recebido.push(String(chunk)));
    source.write("linha de teste\n");
    source.end();

    assert.equal(recebido.join(""), "linha de teste\n", "pipe tem de continuar entregando dados normalmente");
  });

  it("erro no DESTINO do pipe é logado, nunca silenciado (sem atribuir a um worker — destino é compartilhado)", () => {
    const source = new PassThrough();
    const destination = new PassThrough();
    const originalError = console.error;
    const logs: string[] = [];
    console.error = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      pipeWorkerStream(source, destination, "stdout", "worker-3");
      // Simula um erro de escrita (ex: EPIPE) emitido pelo stream de DESTINO
      // — o cenário que a origem por si só (child.stdout) nunca enxerga.
      destination.emit("error", new Error("EPIPE simulado"));
    } finally {
      console.error = originalError;
    }
    const linha = logs.find((l) => l.includes("erro de escrita em stdout"));
    assert.ok(linha, `esperava uma linha de log sobre erro de escrita; logs capturados: ${JSON.stringify(logs)}`);
    assert.match(linha, /EPIPE simulado/, "a mensagem original do erro precisa aparecer no log");
    // #7448 (review PR #7472, P2): o destino é COMPARTILHADO entre workers —
    // não dá pra atribuir corretamente a um worker específico, então o
    // label NÃO aparece nesta mensagem (diferente da mensagem de erro na
    // origem, que É por worker — ver teste seguinte).
    assert.ok(!linha.includes("worker-3"), "mensagem de erro no DESTINO não deve fingir saber qual worker causou");
  });

  it("REGRESSÃO (#7448, review PR #7472 P2): 2 workers concorrentes no MESMO destino compartilhado — 1 erro gera 1 log, não N", () => {
    const sourceA = new PassThrough();
    const sourceB = new PassThrough();
    const destinationCompartilhado = new PassThrough();
    const originalError = console.error;
    const logs: string[] = [];
    console.error = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      // Antes do fix: cada chamada anexava um listener de erro NOVO no
      // mesmo destino — 1 erro disparava em TODOS os listeners, cada um
      // "culpando" o worker errado. Depois do fix: só o 1º listener é
      // anexado (guarda de idempotência por objeto de stream).
      pipeWorkerStream(sourceA, destinationCompartilhado, "stdout", "worker-A");
      pipeWorkerStream(sourceB, destinationCompartilhado, "stdout", "worker-B");
      destinationCompartilhado.emit("error", new Error("EPIPE simulado — destino compartilhado"));
    } finally {
      console.error = originalError;
    }
    const linhas = logs.filter((l) => l.includes("erro de escrita em stdout"));
    assert.equal(
      linhas.length,
      1,
      `1 erro no destino compartilhado deve gerar exatamente 1 linha de log, não uma por worker anexado; logs: ${JSON.stringify(logs)}`,
    );
  });

  it("erro na ORIGEM do stream continua logado (comportamento pré-existente preservado)", () => {
    const source = new PassThrough();
    const destination = new PassThrough();
    const originalError = console.error;
    const logs: string[] = [];
    console.error = (...args: unknown[]) => void logs.push(args.join(" "));
    try {
      pipeWorkerStream(source, destination, "stderr", "worker-2");
      source.emit("error", new Error("falha na origem"));
    } finally {
      console.error = originalError;
    }
    const linha = logs.find((l) => l.includes("erro no stream"));
    assert.ok(linha, `esperava log de erro na origem; logs capturados: ${JSON.stringify(logs)}`);
    assert.match(linha, /worker-2/);
    assert.match(linha, /falha na origem/);
  });

  it("source ausente (null) não quebra — no-op seguro", () => {
    const destination = new PassThrough();
    assert.doesNotThrow(() => pipeWorkerStream(null, destination, "stdout", "worker-4"));
  });

  // REGRESSÃO (#7430): causa raiz do flake "pass N, fail 0, exit 1" —
  // `.pipe()` do Node chama `destination.end()` por padrão quando a ORIGEM
  // termina. Como `destination` aqui é sempre `process.stdout`/`process.stderr`
  // (singleton do processo, compartilhado por todos os workers concorrentes
  // + pelo próprio `node:test` reportando este arquivo), um worker terminar
  // não pode jamais fechar esse stream — senão qualquer escrita POSTERIOR de
  // outro worker (ou do próprio reporter) derruba o processo com exit
  // não-zero mesmo com todas as asserções passando. Ver docstring de
  // `pipeWorkerStream` pro mecanismo completo.
  // `.pipe()` só chama `destination.end()` DEPOIS do evento `'end'` da
  // origem se propagar — que é assíncrono (confirmado ao vivo: falso-verde
  // na 1ª versão deste teste, que checava `writableEnded` na MESMA
  // tick de `source.end()` e passava mesmo sem o fix `{ end: false }`,
  // porque o `.end()` do destino ainda não tinha acontecido). Por isso os 2
  // testes abaixo são `async` e esperam um `setImmediate` — tempo de sobra
  // pro `'end'`/`.end()` encadeados se propagarem antes de checar o estado.
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("REGRESSÃO (#7430): source terminar NÃO fecha o destino compartilhado — destino continua escrevível", async () => {
    const source = new PassThrough();
    const destination = new PassThrough();
    // Consome os dados do destino pra ele não travar em backpressure (o
    // teste quer só checar writableEnded/writes subsequentes, não os bytes).
    destination.on("data", () => {});
    pipeWorkerStream(source, destination, "stdout", "worker-1");

    source.write("dados do worker 1\n");
    source.end();
    await tick();

    assert.equal(destination.writableEnded, false, "worker 1 terminar não pode encerrar o stream compartilhado");
    assert.doesNotThrow(
      () => destination.write("dados do worker 2 (ainda vivo)\n"),
      "escrita de outro worker/do próprio node:test depois do fim do 1º worker precisa continuar funcionando",
    );
  });

  it("REGRESSÃO (#7430): 2 workers no MESMO destino — o 1º terminar não corta a escrita do 2º", async () => {
    const sourceA = new PassThrough();
    const sourceB = new PassThrough();
    const destinationCompartilhado = new PassThrough();
    const recebido: string[] = [];
    destinationCompartilhado.on("data", (chunk) => recebido.push(String(chunk)));

    pipeWorkerStream(sourceA, destinationCompartilhado, "stdout", "worker-A");
    pipeWorkerStream(sourceB, destinationCompartilhado, "stdout", "worker-B");

    sourceA.write("A termina primeiro\n");
    sourceA.end();
    await tick();
    assert.equal(destinationCompartilhado.writableEnded, false, "worker A terminar não pode fechar o destino compartilhado");

    sourceB.write("B ainda escreve depois\n");
    sourceB.end();
    await tick();

    assert.ok(
      recebido.join("").includes("B ainda escreve depois"),
      "dado do worker B (que terminou DEPOIS de A) tem de chegar ao destino inteiro",
    );
  });
});

// --- #11447: fixture do runner nunca escreve no log real do CI -------------
//
// Na PR #11407 o log do job `test` trazia "cobertura incompleta — 0/4
// arquivos", "falha ao spawnar ... ETIMEDOUT" e "NÃO produziu sumário", e a
// rodada leu isso como workers do CI pendurados. Eram as mensagens dos
// FIXTURES deste arquivo: chamadas sem sink caíam no process.stdout/stderr
// reais, e 3 caminhos de `processChunkedBatches` usavam `console.error`,
// ignorando o sink injetado. A falha real da run era 1 teste comum
// ("RESUMO AGREGADO ... fail 1 — grupo 1/4 batch 3/5").
describe("REGRESSÃO (#11447): mensagens de fixture do runner não vazam pro log real", () => {
  const etimedout = () => ({
    error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }),
    status: null,
  });
  const cenarios: Array<{ nome: string; spawn: () => unknown; bisectBudgetMs?: number }> = [
    { nome: "ETIMEDOUT sem orçamento de retry", spawn: etimedout, bisectBudgetMs: 0 },
    { nome: "ETIMEDOUT nas duas tentativas", spawn: etimedout },
    { nome: "falha de spawn não-timeout", spawn: () => ({ error: new Error("ENOENT: spawn boom"), status: null }) },
    { nome: "batch sem sumário", spawn: () => ({ status: 0, stdout: "sem sumário\n", stderr: "" }), bisectBudgetMs: 0 },
    {
      nome: "batch morto por sinal",
      spawn: () => ({ status: null, signal: "SIGKILL", stdout: "", stderr: "" }),
      bisectBudgetMs: 0,
    },
  ];

  for (const c of cenarios) {
    it(`${c.nome}: tudo vai pro sink injetado, nada pro process.stdout/stderr nem console.error`, () => {
      const vazou: string[] = [];
      const captado: string[] = [];
      const origOut = process.stdout.write;
      const origErr = process.stderr.write;
      const origConsoleError = console.error;
      // `runTestBatches` é síncrono: nenhum tick do event loop roda entre o
      // stub e o restore, então o reporter do node:test não escreve no meio.
      process.stdout.write = ((chunk: unknown) => (vazou.push(`OUT:${String(chunk)}`), true)) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => (vazou.push(`ERR:${String(chunk)}`), true)) as typeof process.stderr.write;
      console.error = (...args: unknown[]) => void vazou.push(`CONSOLE:${args.join(" ")}`);
      let exit: number;
      try {
        exit = runTestBatches({
          files: ["/x.test.ts", "/y.test.ts"],
          batchSize: 1,
          batchTimeoutMs: 1234,
          bisectTimeoutMs: 10,
          ...(c.bisectBudgetMs === undefined ? {} : { bisectBudgetMs: c.bisectBudgetMs }),
          retryDelayMs: 0,
          spawn: c.spawn as unknown as typeof import("node:child_process").spawnSync,
          stdout: { write: (s: string) => void captado.push(s) },
          stderr: { write: (s: string) => void captado.push(s) },
        });
      } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
        console.error = origConsoleError;
      }
      assert.equal(exit, 1, "todos os cenários são falha");
      assert.deepEqual(vazou, [], `nada pode escapar do sink injetado, vazou: ${JSON.stringify(vazou)}`);
      assert.ok(captado.join("").includes("RESUMO AGREGADO"), "o sink injetado recebe o log completo, inclusive o agregado");
    });
  }

  it("toda chamada sequencial do runner neste arquivo passa sink (próprio ou QUIET_STREAMS)", () => {
    const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
    const sem: number[] = [];
    const re = /\b(runTestBatches|finalizeExitCode)\(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      let i = m.index + m[0].length;
      let depth = 1;
      while (depth > 0 && i < src.length) {
        const ch = src[i++];
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
      }
      const call = src.slice(m.index, i);
      // Ignora esta própria regex e menções em prosa sem argumentos.
      if (!/\(\s*[{0-9]/.test(call.slice(m[0].length - 1, m[0].length + 2))) continue;
      const temSink =
        call.includes("QUIET_STREAMS") ||
        (m[1] === "finalizeExitCode"
          ? /\{\s*write/.test(call)
          : /\bstdout:\s*\{/.test(call) && /\bstderr:\s*\{/.test(call));
      if (!temSink) sem.push(src.slice(0, m.index).split("\n").length);
    }
    assert.deepEqual(sem, [], `chamadas sem sink nas linhas ${sem.join(", ")} — use ...QUIET_STREAMS`);
  });
});
