/**
 * codex-solo-lock.ts (#17649): a repetição do Codex que antecede a API paga roda
 * sozinha na máquina. Uma falha com outras gerações em voo pode ser só limite de
 * concorrência, que não autoriza gasto. A 1ª tentativa usa uma vaga
 * compartilhada; a repetição segura o portão e espera as vagas esvaziarem.
 * Dono morto ou trava velha contam como livre (`file-lock.ts`). Sem a trava no
 * prazo, o erro leva `noLastResort`: a imagem falha e não vai para a API.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock, tryStealOrphan } from "./file-lock.ts";
import { withoutLastResort } from "./image-backends.ts";

export interface CodexLockOptions {
  dir?: string;
  waitMs?: number;
  pollMs?: number;
  /** Chamado a cada volta da espera (sinal de vida). */
  onWait?: () => void;
}

// Lock de outro host/namespace de PID (sandbox) só é livre por idade: a vaga dura
// no máximo um `codex exec` (600 s); o portão, a espera das vagas mais a repetição.
const SLOT_STALE_MS = 11 * 60_000;
const GATE_STALE_MS = 25 * 60_000;

const lockDir = (o: CodexLockOptions) => o.dir ?? join(homedir(), ".cache", "diaria-codex-lock");

async function waitFor(tryOnce: () => boolean, o: CodexLockOptions, deadline: number, what: string): Promise<void> {
  for (;;) {
    let ok: boolean;
    try {
      ok = tryOnce();
    } catch (e) {
      throw withoutLastResort(new Error(`trava do Codex inacessível (${(e as Error).message}); imagem não gerada e a API paga não é usada`));
    }
    if (ok) return;
    if (Date.now() >= deadline) {
      throw withoutLastResort(new Error(`trava do Codex não veio no prazo (${what}, ${lockDir(o)}); imagem não gerada e a API paga não é usada`));
    }
    o.onWait?.();
    await new Promise((r) => setTimeout(r, o.pollMs ?? 500));
  }
}

function tryLock(path: string, foreignHostStaleMs: number): boolean {
  try {
    acquireLock(path, 0, { foreignHostStaleMs });
    return true;
  } catch (e) {
    if (/lock timeout/.test((e as Error).message)) return false;
    throw e;
  }
}

async function acquireGate(o: CodexLockOptions, deadline: number): Promise<string> {
  const gate = join(lockDir(o), "gate.lock");
  await waitFor(() => {
    mkdirSync(join(lockDir(o), "slots"), { recursive: true });
    return tryLock(gate, GATE_STALE_MS);
  }, o, deadline, "portão ocupado");
  return gate;
}

/** Geração comum: roda em paralelo com as outras, mas não durante uma repetição solo. */
export async function withCodexSlot<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  const gate = await acquireGate(o, Date.now() + (o.waitMs ?? 30 * 60_000));
  const slot = join(lockDir(o), "slots", `${process.pid}-${randomBytes(4).toString("hex")}.lock`);
  try {
    if (!tryLock(slot, SLOT_STALE_MS)) throw withoutLastResort(new Error(`vaga do Codex já ocupada: ${slot}`));
  } finally {
    releaseLock(gate);
  }
  try {
    return await fn();
  } finally {
    releaseLock(slot);
  }
}

/** Repetição sozinha na máquina: nenhuma outra geração do Codex em voo. */
export async function withCodexSolo<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  const deadline = Date.now() + (o.waitMs ?? 30 * 60_000);
  const gate = await acquireGate(o, deadline);
  try {
    const slots = join(lockDir(o), "slots");
    await waitFor(() => readdirSync(slots).filter((n) => n.endsWith(".lock")).every((n) => {
      const path = join(slots, n);
      tryStealOrphan(path, SLOT_STALE_MS, Date.now(), SLOT_STALE_MS);
      return !existsSync(path);
    }), o, deadline, "outra geração em voo");
    return await fn();
  } finally {
    releaseLock(gate);
  }
}
