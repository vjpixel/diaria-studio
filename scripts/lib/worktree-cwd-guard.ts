/**
 * scripts/lib/worktree-cwd-guard.ts (#17815)
 *
 * Quem está "dentro" de um worktree agora, para a limpeza não apagar o chão de
 * alguém. Duas fontes, porque nenhuma sozinha cobre:
 *
 *   - `/proc/<pid>/cwd` (só Linux): shell ou script rodando ali.
 *   - arquivos do harness do Claude Code (`~/.claude/sessions/<pid>.json` e o
 *     transcript da sessão): o diretório atual de uma sessão PARADA não é o cwd
 *     de processo nenhum, e o heartbeat dela em `data/sessions/` envelhece
 *     (o beacon não grava a partir de worktree vinculado).
 *
 * Plataforma sem `/proc` degrada para as fontes do harness; harness sem esses
 * arquivos degrada para nada. Só leitura, nunca lança.
 */
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CwdHolder {
  pid: number;
  cwd: string;
  /** `processo` = `/proc`; `sessão` = harness do Claude Code. */
  source: "processo" | "sessão";
  sessionId?: string;
}

export interface CwdGuardOps {
  platform?: NodeJS.Platform;
  procRoot?: string;
  claudeDir?: string;
  isPidAlive?: (pid: number) => boolean;
}

export interface LiveHarnessSession {
  pid: number;
  sessionId: string;
  cwds: string[];
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Campo 22 (`starttime`) de `/proc/<pid>/stat`; `null` se ilegível. */
function procStartTime(procRoot: string, pid: number): string | null {
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    // O `comm` (campo 2) pode ter espaço e parêntese: contar depois do último `)`.
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

/** cwd de todo processo legível. `[]` fora do Linux. */
export function listProcessCwds(ops: CwdGuardOps = {}): CwdHolder[] {
  if ((ops.platform ?? process.platform) !== "linux") return [];
  const procRoot = ops.procRoot ?? "/proc";
  let names: string[];
  try {
    names = readdirSync(procRoot);
  } catch {
    return [];
  }
  const out: CwdHolder[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    try {
      out.push({ pid: Number(name), cwd: readlinkSync(join(procRoot, name, "cwd")), source: "processo" });
    } catch {
      // processo de outro usuário ou já encerrado
    }
  }
  return out;
}

const TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_BYTES = 16 * 1024 * 1024;

/** Último `cwd` gravado no transcript (`.jsonl`), lendo só a cauda. */
export function readLastTranscriptCwd(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    for (let chunk = TRANSCRIPT_TAIL_BYTES; ; chunk *= 4) {
      const length = Math.min(chunk, size);
      const buf = Buffer.alloc(length);
      readSync(fd, buf, 0, length, size - length);
      const lines = buf.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"cwd"')) continue;
        try {
          const cwd = (JSON.parse(lines[i]) as { cwd?: unknown }).cwd;
          if (typeof cwd === "string" && cwd) return cwd;
        } catch {
          // primeira linha da cauda, cortada no meio
        }
      }
      if (length === size || chunk >= TRANSCRIPT_MAX_BYTES) return null;
    }
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Transcript mais recente da sessão, em qualquer projeto. */
function findTranscript(claudeDir: string, sessionId: string): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(sessionId)) return null;
  let best: { file: string; mtime: number } | null = null;
  let projects: string[];
  try {
    projects = readdirSync(join(claudeDir, "projects"));
  } catch {
    return null;
  }
  for (const p of projects) {
    const file = join(claudeDir, "projects", p, `${sessionId}.jsonl`);
    try {
      const mtime = statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { file, mtime };
    } catch {
      // projeto sem transcript desta sessão
    }
  }
  return best?.file ?? null;
}

/** Sessões do Claude Code cujo processo ainda existe NESTA máquina. */
export function listLiveHarnessSessions(ops: CwdGuardOps = {}): LiveHarnessSession[] {
  const claudeDir = ops.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
  const isAlive = ops.isPidAlive ?? defaultIsPidAlive;
  const linux = (ops.platform ?? process.platform) === "linux";
  let names: string[];
  try {
    names = readdirSync(join(claudeDir, "sessions"));
  } catch {
    return [];
  }
  const out: LiveHarnessSession[] = [];
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue;
    try {
      const raw = JSON.parse(readFileSync(join(claudeDir, "sessions", name), "utf8")) as Record<string, unknown>;
      const pid = Number(raw.pid);
      if (!Number.isInteger(pid) || pid <= 0 || typeof raw.sessionId !== "string" || !isAlive(pid)) continue;
      // PID reaproveitado por outro processo não conta como a sessão viva.
      if (linux && typeof raw.procStart === "string") {
        const start = procStartTime(ops.procRoot ?? "/proc", pid);
        if (start !== null && start !== raw.procStart) continue;
      }
      const cwds = new Set<string>();
      if (typeof raw.cwd === "string" && raw.cwd) cwds.add(raw.cwd);
      const transcript = findTranscript(claudeDir, raw.sessionId);
      const last = transcript ? readLastTranscriptCwd(transcript) : null;
      if (last) cwds.add(last);
      out.push({ pid, sessionId: raw.sessionId, cwds: [...cwds] });
    } catch {
      // arquivo do harness ilegível
    }
  }
  return out;
}

export function listCwdHolders(ops: CwdGuardOps = {}): CwdHolder[] {
  const fromSessions = listLiveHarnessSessions(ops).flatMap((s) =>
    s.cwds.map((cwd): CwdHolder => ({ pid: s.pid, cwd, source: "sessão", sessionId: s.sessionId })),
  );
  return [...fromSessions, ...listProcessCwds(ops)];
}

function normalize(path: string): string {
  const p = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(p) ? p.toLowerCase() : p;
}

/** Primeiro holder cujo cwd é o worktree ou algo dentro dele. */
export function findCwdHolder(worktreePath: string, holders: readonly CwdHolder[]): CwdHolder | undefined {
  const roots = [normalize(worktreePath)];
  try {
    roots.push(normalize(realpathSync(worktreePath)));
  } catch {
    // diretório já não existe
  }
  return holders.find((h) => {
    const cwd = normalize(h.cwd);
    return roots.some((r) => cwd === r || cwd.startsWith(`${r}/`));
  });
}

export function describeCwdHolder(h: CwdHolder): string {
  return `é o diretório atual de ${h.source === "sessão" ? `uma sessão viva (${h.sessionId}, PID ${h.pid})` : `um processo vivo (PID ${h.pid})`}`;
}

/** Marca `processAlive` nos registros de `data/sessions/` cuja sessão ainda tem processo aqui. */
export function annotateLiveSessions<T extends { sessionId: string }>(
  records: T[],
  live: readonly LiveHarnessSession[] = listLiveHarnessSessions(),
): (T & { processAlive: boolean })[] {
  const ids = new Set(live.map((s) => s.sessionId));
  return records.map((r) => ({ ...r, processAlive: ids.has(r.sessionId) }));
}
