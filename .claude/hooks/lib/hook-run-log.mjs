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
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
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
 * filho preso não pode segurar a remoção de um worktree. Devolve o pid, ou
 * `null` se o filho não subiu: ENOENT/EAGAIN/EMFILE chegam depois, por evento, e
 * só a falta de `pid` os denuncia na hora. Nunca lança.
 */
export function spawnDetachedNode(args, { execPath = process.execPath } = {}) {
  try {
    const child = spawn(execPath, args, {
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
    return child.pid ?? null;
  } catch {
    return null;
  }
}

/** Teto de filhos de um mesmo tipo em voo na máquina: com o Drive travado eles não saem. */
export const MAX_IN_FLIGHT = 16;
/** Marcador ainda sem pid (quem o criou morreu antes de gravá-lo) deixa de contar. */
const NO_PID_GRACE_MS = 60 * 1000;
/** Reserva contra reuso de pid: só então um marcador com pid "vivo" é recolhido. */
const PID_REUSE_MS = 7 * 24 * 60 * 60 * 1000;

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * Reserva uma vaga num diretório LOCAL. O marcador guarda o pid do filho; só é
 * recolhido com o filho morto. Devolve o caminho do marcador (o filho apaga ao
 * terminar), `null` no teto, ou `""` quando não dá para controlar.
 */
export function acquireInflightSlot(dir, nowMs = Date.now()) {
  try {
    mkdirSync(dir, { recursive: true });
    let live = 0;
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      try {
        const age = nowMs - statSync(file).mtimeMs;
        const pid = Number(readFileSync(file, "utf8"));
        const counts = pid > 0 ? age <= PID_REUSE_MS && pidAlive(pid) : age <= NO_PID_GRACE_MS;
        if (counts) live++;
        else unlinkSync(file);
      } catch {
        // o dono apagou entre o readdir e a leitura
      }
    }
    if (live >= MAX_IN_FLIGHT) return null;
    const marker = join(dir, `${nowMs}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    writeFileSync(marker, "");
    return marker;
  } catch {
    return "";
  }
}

/**
 * Lança um filho contado no teto de `dir`. `argsFor` recebe o marcador, que o
 * filho apaga ao sair. Devolve `null` se subiu, `"cap"` ou `"spawn"` se não.
 */
export function spawnInSlot(argsFor, { dir, nowMs = Date.now(), launch = spawnDetachedNode }) {
  const marker = acquireInflightSlot(dir, nowMs);
  if (marker === null) return "cap";
  const pid = launch(argsFor(marker));
  try {
    if (marker && !pid) unlinkSync(marker);
    // `r+`: se o filho já terminou e apagou o marcador, não o recria.
    else if (marker) writeFileSync(marker, String(pid), { flag: "r+" });
  } catch {
    // já recolhido
  }
  return pid ? null : "spawn";
}

/** Onde os filhos que só registram no run-log são contados. */
export function runLogInflightDir() {
  return join(tmpdir(), "diaria-runlog-inflight");
}

/** Grava de fato, neste processo. Só filhos destacados e testes chegam aqui. */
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

/**
 * Entrega um evento já montado. `appendFn`/`mkdirFn` injetados gravam aqui mesmo
 * (testes); `direct` é para quem já é um filho destacado.
 */
export function persistHookRunLog(repoRoot, event, { appendFn, mkdirFn, env = process.env, direct = false } = {}) {
  try {
    if (typeof repoRoot !== "string" || repoRoot === "") return;
    if (direct || appendFn || mkdirFn || hookDataSyncMode(env)) {
      writeHookRunLogLine(repoRoot, event, { appendFn, mkdirFn });
      return;
    }
    spawnInSlot((marker) => [WRITER, repoRoot, JSON.stringify(event), marker], { dir: runLogInflightDir() });
  } catch {
    // Swallow — mesmo contrato do resto deste diretório.
  }
}

/** O evento no formato do run-log. */
export function hookRunLogEvent(agent, level, message, details) {
  return { timestamp: new Date().toISOString(), edition: null, stage: null, agent, level, message, details };
}

export function appendHookRunLog(repoRoot, agent, level, message, details, deps = {}) {
  persistHookRunLog(repoRoot, hookRunLogEvent(agent, level, message, details), deps);
}
