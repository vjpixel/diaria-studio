// .claude/hooks/lib/hook-run-log.mjs (#9280)
//
// Append de um evento em `{repoRoot}/data/run-log.jsonl`. Fail-soft: logar
// nunca pode propagar nem bloquear o hook. Não grave valores sensíveis em
// `details`.
//
// #17681: `data/` é link para o Google Drive, e abrir um arquivo ali pode nunca
// voltar. Por isso o processo do hook não abre `data/` para registrar: um filho
// `detached` (`hook-run-log-writer.mjs`) grava e ninguém espera por ele.

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WRITER = join(dirname(fileURLToPath(import.meta.url)), "hook-run-log-writer.mjs");

/**
 * Sob o test runner a gravação fica no próprio processo: os testes leem o
 * arquivo logo depois de o hook sair. Nada fora da suíte define estas variáveis.
 */
export function hookDataSyncMode(env = process.env) {
  return Boolean(env.NODE_TEST_CONTEXT || env.DIARIA_TEST_SUITE === "1");
}

/**
 * `node <args>` que sobrevive ao hook e que ninguém espera. `cwd` no tmpdir: um
 * filho preso não pode segurar a remoção de um worktree. Nunca lança.
 */
export function spawnDetachedNode(args) {
  try {
    const child = spawn(process.execPath, args, {
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Grava de fato, neste processo. Só o writer e os testes chegam aqui. */
export function writeHookRunLogLine(
  repoRoot, event,
  { appendFn = appendFileSync, mkdirFn = mkdirSync } = {},
) {
  try {
    const logPath = join(repoRoot, "data", "run-log.jsonl");
    mkdirFn(dirname(logPath), { recursive: true });
    appendFn(logPath, JSON.stringify(event) + "\n", "utf8");
  } catch {
    // Swallow — mesmo contrato do resto deste diretório.
  }
}

/** Entrega um evento já montado. `appendFn`/`mkdirFn` injetados gravam aqui mesmo (testes). */
export function persistHookRunLog(repoRoot, event, { appendFn, mkdirFn, env = process.env } = {}) {
  try {
    if (typeof repoRoot !== "string" || repoRoot === "") return;
    if (appendFn || mkdirFn || hookDataSyncMode(env)) {
      writeHookRunLogLine(repoRoot, event, { appendFn, mkdirFn });
      return;
    }
    spawnDetachedNode([WRITER, repoRoot, JSON.stringify(event)]);
  } catch {
    // Swallow — mesmo contrato do resto deste diretório.
  }
}

export function appendHookRunLog(repoRoot, agent, level, message, details, deps = {}) {
  persistHookRunLog(
    repoRoot,
    { timestamp: new Date().toISOString(), edition: null, stage: null, agent, level, message, details },
    deps,
  );
}
