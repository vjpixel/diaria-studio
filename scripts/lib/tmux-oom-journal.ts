/**
 * tmux-oom-journal.ts (#16803, passo 4)
 *
 * OOM em `tmux-spawn-<uuid>.scope` (painel do tmux onde a sessão do Claude
 * roda) lido do journal do usuário. Só parsing e leitura: o alerta fica em
 * `scripts/overnight-watchdog.ts`, e nada aqui reinicia sessão.
 *
 * Duas linhas do `systemd --user` descrevem o mesmo OOM ("killed some
 * processes" e "Failed with result 'oom-kill'"). Com `OOMPolicy=continue`
 * (drop-in em `scripts/systemd/tmux-spawn-.scope.d/`) o scope não falha e só
 * a primeira sai, então cada uma sozinha conta.
 */
import { spawnSync } from "node:child_process";

/** Linhas do mesmo scope a menos disto uma da outra são o mesmo OOM. */
export const OOM_SAME_EVENT_WINDOW_MS = 5 * 60_000;

export interface TmuxOomEvent {
  unit: string;
  /** Instante da 1ª linha do evento. */
  firstMs: number;
  /** Instante da última linha do evento. */
  lastMs: number;
}

// Exige o prefixo `systemd[PID]:`: texto igual ecoado por outro processo no
// journal (ex.: um serviço que loga o corpo de uma issue) não é OOM.
const OOM_LINE =
  /^(?<when>\d+(?:\.\d+)?|[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d) \S+ systemd\[\d+\]: (?<unit>tmux-spawn-[0-9a-f-]+\.scope): (?:The kernel OOM killer killed some processes in this unit\.|Failed with result 'oom-kill'\.)\s*$/;

/**
 * Aceita `-o short-unix` (o que a leitura pede) e o formato `short` default,
 * sem ano: assume o de `nowMs`, ou o anterior se a data cair no futuro.
 */
function parseWhen(when: string, nowMs: number): number {
  if (/^\d/.test(when)) return Math.round(Number(when) * 1000);
  const year = new Date(nowMs).getFullYear();
  const ts = Date.parse(`${when.slice(0, 6)} ${year} ${when.slice(7)}`);
  if (Number.isNaN(ts)) return nowMs;
  if (ts <= nowMs + 24 * 60 * 60_000) return ts;
  return Date.parse(`${when.slice(0, 6)} ${year - 1} ${when.slice(7)}`);
}

/** Pure: eventos de OOM em `tmux-spawn-*`, do mais antigo ao mais novo. */
export function parseTmuxOomEvents(journal: string, nowMs: number): TmuxOomEvent[] {
  const lines: { unit: string; ms: number }[] = [];
  for (const line of journal.split(/\r?\n/)) {
    const g = OOM_LINE.exec(line)?.groups;
    if (g) lines.push({ unit: g.unit, ms: parseWhen(g.when, nowMs) });
  }
  lines.sort((a, b) => a.ms - b.ms);
  const events: TmuxOomEvent[] = [];
  const open = new Map<string, TmuxOomEvent>();
  for (const { unit, ms } of lines) {
    const current = open.get(unit);
    if (current && ms - current.lastMs <= OOM_SAME_EVENT_WINDOW_MS) {
      current.lastMs = ms;
      continue;
    }
    const event = { unit, firstMs: ms, lastMs: ms };
    open.set(unit, event);
    events.push(event);
  }
  return events;
}

/**
 * Pure: tira o que já foi avisado. `alerted` = por scope, o instante da última
 * linha já entregue ao editor.
 */
export function newTmuxOomEvents(
  events: readonly TmuxOomEvent[],
  alerted: Readonly<Record<string, number>>,
): TmuxOomEvent[] {
  return events.filter((e) => {
    const last = alerted[e.unit];
    return last === undefined || e.firstMs > last + OOM_SAME_EVENT_WINDOW_MS;
  });
}

export type JournalRead =
  | { status: "ok"; text: string }
  /** Plataforma sem journalctl: OOM não verificado. */
  | { status: "unsupported"; reason: string }
  /** Leitura falhou: nunca equivale a "nenhum OOM". */
  | { status: "error"; reason: string };

export interface JournalSpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type JournalRunner = (args: string[]) => JournalSpawnResult;

function defaultRunner(args: string[]): JournalSpawnResult {
  const r = spawnSync("journalctl", args, { encoding: "utf8", timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

export function readUserJournalSince(
  sinceMs: number,
  run: JournalRunner = defaultRunner,
  platform: NodeJS.Platform = process.platform,
): JournalRead {
  if (platform !== "linux") return { status: "unsupported", reason: `sem journalctl em ${platform}` };
  const r = run(["--user", "--no-pager", "-o", "short-unix", "--since", `@${Math.floor(sinceMs / 1000)}`]);
  if (r.error) return { status: "error", reason: r.error.message };
  if (r.status !== 0) return { status: "error", reason: `journalctl saiu ${r.status}: ${r.stderr.trim()}` };
  // journalctl sai 0 sem enxergar journal nenhum; só o stderr denuncia.
  if (/No journal files|insufficient permissions/i.test(r.stderr)) return { status: "error", reason: r.stderr.trim() };
  return { status: "ok", text: r.stdout };
}
