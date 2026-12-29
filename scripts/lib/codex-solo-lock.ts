/**
 * codex-solo-lock.ts (#17649): a repetição do Codex que antecede a API paga roda
 * sozinha na máquina, porque uma falha com outras gerações em voo pode ser só
 * limite de concorrência. A 1ª tentativa usa uma vaga compartilhada; a repetição
 * segura o portão e espera as vagas esvaziarem. Dono morto ou trava velha contam
 * como livre (`file-lock.ts`).
 *
 * O que a falha autoriza depende de quem chama (#17794, decisão do editor):
 * - imagem da edição (CLI do `codex-image.js`): a edição tem prioridade. Depois
 *   da última tentativa a API paga é liberada, mesmo sem a trava ou com outra
 *   geração em voo.
 * - carrossel (`withCodexSlot`/`withCodexSolo`): sem a trava no prazo, ou com
 *   falha enquanto há outra geração em voo, o erro leva `noLastResort`.
 *
 * #17783: quem pega a trava é o processo que roda o Codex (`codex-image.js` no
 * CLI, `carrossel-narrativo.ts` no mesmo processo), nunca o pai que o lançou: um
 * pai com a trava solo esperaria a vaga do próprio filho.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { acquireLock, releaseLock, tryStealOrphan } from "./file-lock.ts";
import { blocksLastResort, withoutLastResort } from "./image-backends.ts";

export interface CodexLockOptions {
  dir?: string;
  waitMs?: number;
  pollMs?: number;
  /** Chamado a cada volta da espera (sinal de vida). */
  onWait?: () => void;
}

// Teto de idade para qualquer dono: PID reaproveitado após reboot, ou outro
// namespace de PID, pareceria vivo para sempre. A vaga dura no máximo um
// `codex exec` (600 s no carrossel); o portão, a espera das vagas mais a
// repetição (carrossel: 30 min + 600 s).
export const SLOT_MAX_AGE_MS = 12 * 60_000;
export const GATE_MAX_AGE_MS = 45 * 60_000;

const lockDir = (o: CodexLockOptions) => o.dir ?? join(homedir(), ".cache", "diaria-codex-lock");
const slotsDir = (o: CodexLockOptions) => join(lockDir(o), "slots");
const newSlotPath = (o: CodexLockOptions) => join(slotsDir(o), `${process.pid}-${randomBytes(4).toString("hex")}.lock`);

/** Nenhuma geração registrada em `slots/` (vaga órfã é removida no caminho). */
function slotsFree(o: CodexLockOptions): boolean {
  return readdirSync(slotsDir(o)).filter((n) => n.endsWith(".lock")).every((n) => {
    const path = join(slotsDir(o), n);
    tryStealOrphan(path, SLOT_MAX_AGE_MS, Date.now(), null, SLOT_MAX_AGE_MS);
    return !existsSync(path);
  });
}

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

function tryLock(path: string, maxAgeMs: number): boolean {
  try {
    acquireLock(path, 0, { maxAgeMs });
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
    return tryLock(gate, GATE_MAX_AGE_MS);
  }, o, deadline, "portão ocupado");
  return gate;
}

/** Geração comum: roda em paralelo com as outras, mas não durante uma repetição solo. */
export async function withCodexSlot<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  const gate = await acquireGate(o, Date.now() + (o.waitMs ?? 30 * 60_000));
  const slot = newSlotPath(o);
  try {
    if (!tryLock(slot, SLOT_MAX_AGE_MS)) throw withoutLastResort(new Error(`vaga do Codex já ocupada: ${slot}`));
  } finally {
    releaseLock(gate);
  }
  try {
    return await fn();
  } finally {
    releaseLock(slot);
  }
}

/** Segura o portão, espera as vagas esvaziarem e roda `fn`. */
async function holdingGate<T>(fn: () => Promise<T>, o: CodexLockOptions): Promise<T> {
  const deadline = Date.now() + (o.waitMs ?? 30 * 60_000);
  const gate = await acquireGate(o, deadline);
  try {
    await waitFor(() => slotsFree(o), o, deadline, "outra geração em voo");
    return await fn();
  } finally {
    releaseLock(gate);
  }
}

/**
 * Repetição sozinha na máquina, com a regra rígida (carrossel): sem a trava, ou
 * falhando com outra geração em voo, a API paga não é autorizada.
 */
export async function withCodexSolo<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  return holdingGate(async () => {
    try {
      return await fn();
    } catch (e) {
      // #17783: quem gerou sem passar pelo portão pode ter causado a falha.
      let alone = false;
      try {
        alone = slotsFree(o);
      } catch {
        /* sem como conferir: não autoriza a API */
      }
      throw alone ? e : withoutLastResort(e);
    }
  }, o);
}

/** Roda `locked(fn)`; separa a falha da trava (antes de `fn`) da falha de `fn`. */
async function lockedOr<T>(
  locked: (run: () => Promise<T>) => Promise<T>,
  fn: () => Promise<T>,
  unlocked: (e: Error) => Promise<T>,
): Promise<T> {
  let started = false;
  try {
    return await locked(() => {
      started = true;
      return fn();
    });
  } catch (e) {
    if (started) throw e;
    return unlocked(e as Error);
  }
}

/**
 * #17783: gera sem o portão, mas registra a vaga: a repetição solo seguinte
 * precisa enxergar esta geração. Falha ao registrar só avisa.
 */
async function registeredWithoutGate<T>(fn: () => Promise<T>, o: CodexLockOptions): Promise<T> {
  const slot = newSlotPath(o);
  let registered = false;
  try {
    mkdirSync(slotsDir(o), { recursive: true });
    registered = tryLock(slot, SLOT_MAX_AGE_MS);
  } catch (e) {
    console.warn(`aviso: vaga do Codex não registrada (${(e as Error).message})`);
  }
  try {
    return await fn();
  } finally {
    if (registered) releaseLock(slot);
  }
}

/**
 * #17783: geração cuja falha não leva direto à API paga. A vaga só avisa as
 * repetições solo de que há geração em voo: sem ela, gera assim mesmo.
 */
export async function withCodexSlotIfAvailable<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  return lockedOr((run) => withCodexSlot(run, o), fn, (e) => {
    console.warn(`aviso: gerando sem passar pelo portão do Codex (${e.message.split(";")[0]})`);
    return registeredWithoutGate(fn, o);
  });
}

/**
 * #17783: tentativa que antecede a API paga numa imagem da edição, sozinha na
 * máquina quando dá. Sem a trava (prazo vencido ou pasta inacessível), gera
 * assim mesmo. #17794: a falha autoriza a API mesmo com outra geração em voo.
 */
export async function withCodexSoloOrUnlocked<T>(fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  return lockedOr((run) => holdingGate(run, o), fn, (e) => {
    console.warn(`aviso: gerando sem trava solo do Codex (${e.message.split(";")[0]})`);
    return registeredWithoutGate(fn, o);
  });
}

/**
 * #17783: 1ª tentativa em paralelo e, se ela falhar em menos de `maxFailureMs`
 * (falha demorada não cabe no prazo de quem chama), repetição solo.
 */
export async function withCodexSoloRetry<T>(
  fn: () => Promise<T>,
  o: CodexLockOptions = {},
  { maxFailureMs = Infinity, now = Date.now }: { maxFailureMs?: number; now?: () => number } = {},
): Promise<T> {
  let t0 = now();
  try {
    return await withCodexSlotIfAvailable(() => {
      t0 = now();
      return fn();
    }, { ...o, waitMs: Math.min(o.waitMs ?? SHORT_SLOT_WAIT_MS, SHORT_SLOT_WAIT_MS) });
  } catch (e) {
    if (blocksLastResort(e) || now() - t0 >= maxFailureMs) throw e;
    console.warn(`${(e as Error).message}; repetindo uma vez, sozinho, antes da API paga`);
    return withCodexSoloOrUnlocked(fn, o);
  }
}

// ── CLI do `codex-image.js` (#17783) ──────────────────────────────────────

/** `solo`: repetição em série da Etapa 3. `retry-solo`: tenta em paralelo e repete solo. */
export type CodexLockMode = "slot" | "solo" | "retry-solo";

// Cabem no teto de 15 min do job da Etapa 3 (`IMAGE_JOB_TIMEOUT_MS`), que
// também paga o `agy` (255 s), o Codex (300 s, e no `retry-solo` mais 30 s da
// 1ª tentativa) e a API (120 s por pedido).
export const CODEX_SLOT_WAIT_S = 120;
export const CODEX_SOLO_WAIT_S = 150;
export const CODEX_SHORT_SLOT_WAIT_S = 15;
const SHORT_SLOT_WAIT_MS = CODEX_SHORT_SLOT_WAIT_S * 1000;
/** `retry-solo`: só repete falha rápida, como limite de concorrência (a demorada não cabe no prazo). */
export const RETRY_SOLO_MAX_FAILURE_MS = 30_000;

/** Flags de trava para o script de geração; só o `codex-image.js` as entende. */
export function codexLockArgs(script: string, mode: Exclude<CodexLockMode, "slot"> | undefined, waitS?: number): string[] {
  if (!script.endsWith("codex-image.js")) return [];
  return [...(mode ? [`--${mode}`] : []), ...(waitS === undefined ? [] : ["--lock-wait", String(waitS)])];
}

/** Separa `--solo`, `--retry-solo` e `--lock-wait N` dos demais argumentos. */
export function parseCodexLockArgs(argv: string[]): { rest: string[]; mode: CodexLockMode; waitS?: number } {
  const rest: string[] = [];
  let mode: CodexLockMode = "slot";
  let waitS: number | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--solo") mode = "solo";
    else if (argv[i] === "--retry-solo") mode = "retry-solo";
    else if (argv[i] === "--lock-wait") {
      waitS = Number(argv[++i]);
      if (!Number.isFinite(waitS) || waitS < 0) throw new Error("--lock-wait exige segundos (número >= 0)");
    } else rest.push(argv[i]!);
  }
  return { rest, mode, waitS };
}

export function runCodexLocked<T>(mode: CodexLockMode, waitS: number | undefined, fn: () => Promise<T>, o: CodexLockOptions = {}): Promise<T> {
  const waitMs = (waitS ?? (mode === "slot" ? CODEX_SLOT_WAIT_S : CODEX_SOLO_WAIT_S)) * 1000;
  const lock = { ...o, waitMs };
  if (mode === "solo") return withCodexSoloOrUnlocked(fn, lock);
  if (mode === "retry-solo") return withCodexSoloRetry(fn, lock, { maxFailureMs: RETRY_SOLO_MAX_FAILURE_MS });
  return withCodexSlotIfAvailable(fn, lock);
}
