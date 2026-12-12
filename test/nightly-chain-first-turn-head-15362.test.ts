/**
 * test/nightly-chain-first-turn-head-15362.test.ts (#15362)
 *
 * Regressão: o guard do 1º turno do overnight agendado lia o `stdout` que o
 * spawn devolve, que desde o #10748 é só a CAUDA de 1 MiB do arquivo
 * persistido. Num overnight real (stream de vários MiB) a cauda começa no
 * meio da sessão, e o guard media o 1º `assistant` depois de um `system/init`
 * qualquer do fim (ou nenhum init: `mcp=0 tools=?`). O alarme #15362 (133.394
 * tokens) era um turno do fim; o 1º turno real da mesma noite foi 166.863.
 *
 * Trava: (1) com o spawn real de `spawnWithPersistentOutput` e um stream de
 * mais de 1 MiB, a cauda NÃO tem o 1º turno e a cabeça lida por
 * `defaultReadOvernightStdoutHead` tem; (2) `main` mede pela cabeça quando
 * ela existe e cai no `stdout` em memória quando ela vem vazia ou lança.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OVERNIGHT_FIRST_TURN_CEILING, parseFirstTurnContext } from "../scripts/lib/headless-context-trim.ts";
import {
  DAILY_REVIEW_SCRIPT,
  PERSISTED_OUTPUT_TAIL_BYTES,
  defaultReadOvernightStdoutHead,
  main,
  spawnWithPersistentOutput,
  type NightlyChainDeps,
} from "../scripts/overnight/run-nightly-chain.ts";

const ev = (o: unknown) => JSON.stringify(o);
const init = (mcp: string[]) =>
  ev({ type: "system", subtype: "init", mcp_servers: mcp.map((name) => ({ name })), plugins: [], tools: new Array(123).fill("T") });
const assistant = (tokens: number) =>
  ev({ type: "assistant", message: { usage: { input_tokens: 2, cache_creation_input_tokens: tokens - 2, cache_read_input_tokens: 0 } } });
const result = ev({ type: "result", subtype: "success", is_error: false, num_turns: 42, duration_ms: 1000, result: "Rodada encerrada." });

const FIRST_TURN = 166_863;
const LATE_TURN = 133_394;
/** Turnos do meio da sessão: o que a cauda passa a medir quando começa antes do re-init. */
const MID_TURN = 150_000;

/** Stream no formato do overnight: 1º turno, muito trabalho, re-init no fim (como em 12/12/2026). */
function longStream(): string {
  const lines = [init(["clarice", "kit", "google-ads", "doppler"]), assistant(FIRST_TURN)];
  let size = lines.join("\n").length;
  while (size < PERSISTED_OUTPUT_TAIL_BYTES + 256 * 1024) {
    const l = assistant(MID_TURN);
    lines.push(l);
    size += l.length + 1;
  }
  lines.push(init(["clarice", "kit", "google-ads", "doppler"]), assistant(LATE_TURN), result);
  return lines.join("\n") + "\n";
}

describe("#15362 — o guard do 1º turno lê a cabeça do stdout persistido", () => {
  it("spawn real: a cauda devolvida não tem o 1º turno, a cabeça do arquivo tem", () => {
    const root = mkdtempSync(join(tmpdir(), "nightly-chain-15362-"));
    mkdirSync(join(root, "data"), { recursive: true });
    const payload = join(root, "stream.jsonl");
    writeFileSync(payload, longStream());
    const r = spawnWithPersistentOutput(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1]))", payload], {
      cwd: root,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, String(r.stderr));
    // O bug: a cauda começa no meio da sessão e mede um turno de lá.
    const tailCtx = parseFirstTurnContext(String(r.stdout));
    assert.equal(tailCtx.tokens, MID_TURN);
    assert.notEqual(tailCtx.tokens, FIRST_TURN);
    // O fix: a cabeça mede o 1º turno, com o init da sessão.
    const head = parseFirstTurnContext(defaultReadOvernightStdoutHead(root));
    assert.equal(head.tokens, FIRST_TURN);
    assert.equal(head.toolCount, 123);
    assert.deepEqual(head.mcpServers, ["clarice", "kit", "google-ads", "doppler"]);
  });

  it("sem o arquivo persistido a cabeça vem vazia", () => {
    const root = mkdtempSync(join(tmpdir(), "nightly-chain-15362-"));
    assert.equal(defaultReadOvernightStdoutHead(root), "");
  });

  function runChain(tailStdout: string, readHead?: NightlyChainDeps["readOvernightStdoutHead"]) {
    const root = mkdtempSync(join(tmpdir(), "nightly-chain-15362-"));
    mkdirSync(join(root, "hermes", "scripts"), { recursive: true });
    writeFileSync(join(root, DAILY_REVIEW_SCRIPT), "#!/usr/bin/env bash\nexit 0\n");
    const logs: string[] = [];
    const reconciled: string[][] = [];
    const deps: NightlyChainDeps = {
      spawn: ((cmd: string) => {
        if (cmd === "bash") return { pid: 1, output: [], stdout: "", stderr: "[daily-review] concluído", status: 0, signal: null };
        return { pid: 1, output: [], stdout: tailStdout, stderr: "", status: 0, signal: null };
      }) as unknown as NightlyChainDeps["spawn"],
      resolveClaudeBin: () => "/opt/claude",
      hasActiveOvernight: () => false,
      env: { PATH: "/usr/bin:/bin" },
      log: (l) => logs.push(l),
      reconcileFirstTurnAlarm: (_root, findings) => {
        reconciled.push(findings.map((f) => f.fingerprint));
        return [];
      },
      ...(readHead ? { readOvernightStdoutHead: readHead } : {}),
    };
    const code = main(root, deps);
    return { code, logs, reconciled };
  }

  // Cauda como a de 12/12/2026: re-init no fim e um turno acima do teto antigo.
  const tail = [init(["clarice", "kit", "google-ads", "doppler"]), assistant(LATE_TURN), result].join("\n");
  const headText = [init(["clarice", "kit", "google-ads", "doppler"]), assistant(FIRST_TURN)].join("\n");

  it("main mede pela cabeça: a linha do log traz o 1º turno real, sem achado `teto`", () => {
    assert.ok(FIRST_TURN < OVERNIGHT_FIRST_TURN_CEILING);
    const r = runChain(tail, () => headText);
    assert.ok(r.logs.some((l) => l.includes(`contexto 1º turno=${FIRST_TURN} tokens`)), r.logs.join("\n"));
    assert.ok(!r.logs.some((l) => l.includes(`contexto 1º turno=${LATE_TURN}`)));
    assert.deepEqual(r.reconciled, [[]]);
  });

  it("cabeça vazia ou que lança: cai no stdout em memória", () => {
    for (const readHead of [() => "", () => { throw new Error("EIO"); }]) {
      const r = runChain(tail, readHead);
      assert.ok(r.logs.some((l) => l.includes(`contexto 1º turno=${LATE_TURN} tokens`)), r.logs.join("\n"));
    }
  });
});
