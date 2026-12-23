/**
 * memory-sync-state.ts (#16525) — trava e último resultado da sincronização
 * de memória. Os dois arquivos vivem dentro do `.git/` do repo de memória:
 * locais à máquina e nunca sincronizados. O guard de início de sessão lê o
 * resultado para avisar que a última tentativa falhou.
 */

import { closeSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { MemorySyncOutcome, MemorySyncStep } from "./memory-sync.ts";

export const LOCK_FILE = "memory-sync.lock";
export const STATUS_FILE = "memory-sync-status.json";
/** Trava mais velha que isto é de processo morto (o teto de uma execução é bem menor). */
export const LOCK_STALE_MS = 10 * 60 * 1000;
/** Falha de rede só vira alarme depois de persistir por este tempo. */
export const TRANSIENT_ALARM_AFTER_MS = 2 * 24 * 60 * 60 * 1000;

export interface MemorySyncStatus {
  at: string;
  step: MemorySyncStep;
  ok: boolean;
  transient?: boolean;
  lastOkAt?: string;
  failingSince?: string;
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}

/** Devolve a função que solta a trava, ou `null` se outra execução a segura. */
export function acquireMemorySyncLock(memoryDir: string, nowMs: number = Date.now()): (() => void) | null {
  const path = join(memoryDir, ".git", LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return () => unlinkIfPresent(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (nowMs - statSync(path).mtimeMs < LOCK_STALE_MS) return null;
        unlinkIfPresent(path);
      } catch (inner) {
        // sumiu entre as duas chamadas: tentar de novo
        if ((inner as NodeJS.ErrnoException).code !== "ENOENT") throw inner;
      }
    }
  }
  return null;
}

export function readMemorySyncStatus(memoryDir: string): MemorySyncStatus | null {
  try {
    const raw = JSON.parse(readFileSync(join(memoryDir, ".git", STATUS_FILE), "utf8"));
    return typeof raw?.step === "string" && typeof raw?.ok === "boolean" ? raw : null;
  } catch {
    return null;
  }
}

export function nextMemorySyncStatus(
  previous: MemorySyncStatus | null,
  last: MemorySyncOutcome,
  now: Date,
): MemorySyncStatus {
  const at = now.toISOString();
  const ok = last.step === "pushed";
  const status: MemorySyncStatus = { at, step: last.step, ok };
  if (last.transient) status.transient = true;
  status.lastOkAt = ok ? at : previous?.lastOkAt;
  if (!ok) {
    const since = Date.parse(previous?.failingSince ?? "");
    status.failingSince = since <= now.getTime() ? previous!.failingSince : at;
  }
  return status;
}

export function writeMemorySyncStatus(memoryDir: string, status: MemorySyncStatus): void {
  writeFileSync(join(memoryDir, ".git", STATUS_FILE), `${JSON.stringify(status, null, 2)}\n`);
}

/** Falha que merece alarme agora. */
export function shouldAlarmMemorySync(status: MemorySyncStatus, now: Date): boolean {
  if (status.ok) return false;
  if (!status.transient) return true;
  return now.getTime() - Date.parse(status.failingSince ?? status.at) >= TRANSIENT_ALARM_AFTER_MS;
}
