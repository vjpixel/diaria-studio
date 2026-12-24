#!/usr/bin/env node
/**
 * scripts/check-session-background-processes.ts (#16795)
 *
 * Lista os comandos da ferramenta Bash ainda vivos sob o `claude` desta sessão
 * há mais de 10 minutos (laço de espera que nunca termina, teste pendurado).
 * Usado por `session-close-check.ts` e pela Fase 2 do overnight antes do `end`.
 *
 * Recorte: só o que descende de um shell da ferramenta Bash (cmdline com
 * `shell-snapshots/snapshot-`). Servidor MCP e afins também são filhos do
 * `claude` e vivem a sessão inteira, mas não passam por esse shell. Limite
 * conhecido: processo reparentado (shell pai já morto) sai da árvore.
 *
 * Se o próprio ramo da conferência não tem o marcador (snapshot não carregado,
 * ou rodada fora da ferramenta Bash), o recorte não é confiável e a saída é
 * "não verificado", nunca "ok".
 *
 * Só Linux (`ps -o etimes`). Exit 0 nada preso ou não verificado (aviso);
 * 1 há processo preso, ou não deu para verificar dentro de uma sessão.
 */
import { execFileSync } from "node:child_process";
import { loadEnvSecrets } from "../.claude/hooks/lib/env-secrets.mjs";
import { redactSecrets } from "../.claude/hooks/lib/secret-patterns.mjs";
import { isMainModule } from "./lib/cli-args.ts";

export const BACKGROUND_MIN_AGE_SECONDS = 600;
const BASH_TOOL_MARKER = "shell-snapshots/snapshot-";

export interface ProcRow {
  pid: number;
  ppid: number;
  ageSeconds: number;
  comm: string;
  args: string;
}

export function parsePsRows(raw: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of raw.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), ageSeconds: Number(m[3]), comm: m[4], args: m[5] });
  }
  return rows;
}

function ancestorsOf(rows: Map<number, ProcRow>, pid: number): ProcRow[] {
  const chain: ProcRow[] = [];
  const seen = new Set<number>();
  for (let row = rows.get(pid); row && !seen.has(row.pid); row = rows.get(row.ppid)) {
    seen.add(row.pid);
    chain.push(row);
  }
  return chain;
}

/** PID do `claude` mais próximo acima de `selfPid`, ou `null`. */
export function findSessionClaudePid(rows: ProcRow[], selfPid: number): number | null {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const isClaude = (r: ProcRow): boolean =>
    r.comm === "claude" || r.comm === "claude.exe" || /^(\S*\/)?claude(\.exe)?(\s|$)/.test(r.args);
  return ancestorsOf(byPid, selfPid).find(isClaude)?.pid ?? null;
}

/** Trecho legível: o que foi passado ao `eval` do shell da ferramenta. */
export function describeCommand(args: string): string {
  const at = args.indexOf(" eval ");
  const command = at >= 0 ? args.slice(at + 6) : args;
  // A saída vai para transcript e relatório: mascarar antes de truncar.
  return redactSecrets(command, loadEnvSecrets()).replace(/\s+/g, " ").slice(0, 200);
}

/**
 * Um item por comando: o shell da ferramenta mais alto de cada ramo sob
 * `claudePid`, com idade acima de `minAge`. O ramo que contém `selfPid` (a
 * própria conferência) fica de fora.
 */
export function findStaleBackground(
  rows: ProcRow[], claudePid: number, selfPid: number, minAge = BACKGROUND_MIN_AGE_SECONDS,
): ProcRow[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const own = new Set(ancestorsOf(byPid, selfPid).map((r) => r.pid));
  return rows.filter((row) => {
    if (own.has(row.pid) || row.ageSeconds <= minAge || !row.args.includes(BASH_TOOL_MARKER)) return false;
    const up = ancestorsOf(byPid, row.ppid);
    const claudeAt = up.findIndex((r) => r.pid === claudePid);
    return claudeAt >= 0 && !up.slice(0, claudeAt).some((r) => r.args.includes(BASH_TOOL_MARKER));
  });
}

export interface BackgroundCheck {
  stale: string[];
  /** Falha que impede a conferência dentro de uma sessão: bloqueia. */
  error?: string;
  /** Plataforma ou contexto sem conferência: só avisa. */
  unverified?: string;
}

const readPs = (): string =>
  execFileSync("ps", ["-eo", "pid=,ppid=,etimes=,comm=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });

export function checkBackgroundProcesses(
  platform: NodeJS.Platform = process.platform,
  ps: () => string = readPs,
  selfPid: number = process.pid,
  insideClaude: boolean = process.env.CLAUDECODE === "1",
): BackgroundCheck {
  if (platform !== "linux") return { stale: [], unverified: `processos em segundo plano não conferidos em ${platform}` };
  let rows: ProcRow[];
  try {
    rows = parsePsRows(ps());
  } catch (err) {
    return { stale: [], error: `ps falhou: ${String(err)}` };
  }
  const claudePid = findSessionClaudePid(rows, selfPid);
  if (claudePid === null) {
    const msg = "processo `claude` da sessão não encontrado; processos em segundo plano não conferidos";
    return insideClaude ? { stale: [], error: msg } : { stale: [], unverified: msg };
  }
  const stale = findStaleBackground(rows, claudePid, selfPid).map(
    (r) => `PID ${r.pid}, há ${Math.round(r.ageSeconds / 60)} min: ${describeCommand(r.args)}`,
  );
  const own = ancestorsOf(new Map(rows.map((r) => [r.pid, r])), selfPid);
  if (!own.some((r) => r.args.includes(BASH_TOOL_MARKER))) {
    return { stale, unverified: `shell da ferramenta sem \`${BASH_TOOL_MARKER}\`; processos em segundo plano não conferidos` };
  }
  return { stale };
}

if (isMainModule(import.meta.url)) {
  const check = checkBackgroundProcesses();
  if (check.unverified) console.log(`aviso: ${check.unverified}`);
  if (check.error) console.error(check.error);
  if (check.stale.length) {
    console.log("Processos em segundo plano há mais de 10 min (parar pelo TaskStop, ou kill no PID):");
    for (const line of check.stale) console.log(`- ${line}`);
  } else if (!check.error && !check.unverified) console.log("ok: nenhum processo em segundo plano há mais de 10 min");
  process.exitCode = check.stale.length || check.error ? 1 : 0;
}
