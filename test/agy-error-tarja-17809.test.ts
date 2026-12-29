// #17809: `error` e o `response` de falha do `agy` saem tarjados; `--h` é ajuda. O `agy` nunca é chamado.
// Forma fabricada: as capturas reais do `agy` 1.6.5 não trazem `error`.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyStageExec, execWithTreeKill, toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
import { parseAgentRun } from "../scripts/lib/agy-agent-call.ts";
import { runEditionStages, summarizeFailure } from "../scripts/lib/edition-stage-runner.ts";
import { authFailureHint } from "../scripts/run-edition-stages.ts";
import { applyCliAction, resolveCliAction } from "../scripts/lib/cli-args.ts";

const SECRET = "valorFalsoDeTeste17809";
const COMMAND = `curl https://exemplo.invalid/?token=${SECRET}`;
const stream = (result: object) => JSON.stringify({ event: "result", result });

test("error e response de uma chamada que falhou não carregam o segredo", () => {
  for (const result of [{ status: "ERROR", error: COMMAND }, { status: "ERROR", error: { cmd: COMMAND } }, { status: "ERROR", response: `falhei em ${COMMAND}` }]) {
    const { envelope, reason } = toClaudeEnvelope(stream(result));
    assert.ok(!envelope.includes(SECRET), envelope);
    assert.ok(!reason.includes(SECRET), reason);
  }
});

test("o segredo partido pelo corte de 600 caracteres também não sobra", () => {
  const { reason } = toClaudeEnvelope(stream({ status: "ERROR", error: `${"x ".repeat(280)}token=${SECRET}` }));
  assert.ok(!reason.includes(SECRET.slice(0, 8)), reason);
});

test("sucesso passa o response como veio", () => {
  assert.equal(JSON.parse(toClaudeEnvelope(stream({ status: "SUCCESS", response: COMMAND })).envelope).result, COMMAND);
});

test("mensagem e stderr do erro lançado também saem tarjados", () => {
  const exec = createAgyStageExec(
    (() => {
      throw Object.assign(new Error(`agy saiu 1: ${COMMAND}`), { status: 1, stdout: "", stderr: COMMAND });
    }) as unknown as typeof execFileSync,
    () => true,
  );
  assert.throws(
    () => exec("claude", ["--", "/diaria-1-pesquisa 261231"], {}),
    (e: Error & { stderr?: string }) => !e.message.includes(SECRET) && !String(e.stderr).includes(SECRET),
  );
});

test("--h mostra a ajuda em vez de rodar", () => {
  const spec = { script: "scripts/x.ts", booleans: ["push"] };
  assert.deepEqual(resolveCliAction(["--push", "--h"], spec), { kind: "help" });
  assert.equal(applyCliAction(["--push", "--h"], spec, { out: () => {}, err: () => {} }), 0);
});

test("stderr do agy é tarjado antes do corte de 600 caracteres", () => {
  // O corte cai dentro do segredo: sem o `token=` na frente, a tarja não o reconheceria.
  const stderr = `token=${SECRET}${" z".repeat(291)}`;
  const exec = execWithTreeKill((() => {
    throw Object.assign(new Error("x"), { status: 1, stderr });
  }) as unknown as typeof execFileSync);
  assert.throws(() => exec("agy", [], { timeout: 1000 }), (e: Error) => !e.message.includes(SECRET.slice(4)));
});

test("resumo da falha da etapa tarja a saída crua (response com SUCCESS e exit != 0)", () => {
  assert.ok(!summarizeFailure(`ok\nfalhei em ${COMMAND}`).includes(SECRET));
});

test("erro da chamada de agente único também sai tarjado", () => {
  assert.throws(
    () => parseAgentRun({ status: 1, stdout: stream({ status: "ERROR", error: COMMAND }), stderr: COMMAND }),
    (e: Error) => !e.message.includes(SECRET),
  );
});

test("dica de login é decidida no texto cru; o resumo gravado segue tarjado", () => {
  const raw = "Error: refresh token: invalid_grant";
  const root = mkdtempSync(join(tmpdir(), "auth-hint-17809-"));
  const before = process.env.DIARIA_RUN_LOG_PATH;
  process.env.DIARIA_RUN_LOG_PATH = join(root, "run-log.jsonl");
  try {
    const { outcomes } = runEditionStages({
      aammdd: "261231",
      editionDir: join(root, "data", "editions", "261231"),
      repoRootAbs: root,
      plan: [{ stage: 1, skill: "diaria-1-pesquisa", prompt: "/diaria-1-pesquisa 261231" }],
      resolveClaudeBin: () => "claude",
      env: {},
      syncedPlugins: [],
      assertSentinelFn: () => ({ ok: false, reason: "missing" }) as never,
      execFn: (() => {
        throw Object.assign(new Error("x"), { status: 1, stdout: "", stderr: raw });
      }) as unknown as typeof execFileSync,
    });
    assert.ok(!outcomes[0].failureTail?.includes("invalid_grant"), outcomes[0].failureTail);
    assert.match(authFailureHint(outcomes, "claude") ?? "", /login/);
  } finally {
    if (before === undefined) delete process.env.DIARIA_RUN_LOG_PATH;
    else process.env.DIARIA_RUN_LOG_PATH = before;
    rmSync(root, { recursive: true, force: true });
  }
});
