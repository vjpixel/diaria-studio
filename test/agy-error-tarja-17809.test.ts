// #17809: `error` e o `response` de falha do `agy` saem tarjados; `--h` é ajuda. O `agy` nunca é chamado.
// Forma fabricada: as capturas reais do `agy` 1.6.5 não trazem `error`.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { execFileSync } from "node:child_process";
import { createAgyStageExec, toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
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
