/**
 * tmux-oom-journal.ts (#16803, passo 4)
 *
 * OOM em `tmux-spawn-<uuid>.scope` (painel do tmux onde a sessão do Claude
 * roda) lido do journal do usuário. Só parsing e leitura: o alerta fica em
 * `scripts/overnight-watchdog.ts`, e nada aqui reinicia sessão.
 *
 * O mesmo estouro sai em até duas linhas do `systemd --user`: a do kill (o
 * texto muda com a versão e com quem matou) e, sem `OOMPolicy=continue`, o
 * "Failed with result 'oom-kill'" depois que o scope encerra. Cada uma sozinha
 * conta.
 *
 * Fontes dos textos: systemd v255 `src/core/cgroup.c` ("systemd-oomd killed
 * ... process(es)" e "A process of this unit has been killed by the OOM
 * killer."); journal do 300 (systemd 259) para "The kernel OOM killer ..." e
 * "Failed with result".
 */
import { spawnSync } from "node:child_process";

/**
 * Até quanto depois do kill o "Failed with result" ainda é o mesmo estouro: o
 * systemd espera até 90 s para encerrar o scope antes de logar essa linha.
 */
export const OOM_FAILED_WINDOW_MS = 2 * 60_000;

/** Um aviso: tudo que ainda não foi avisado de um scope numa passada. */
export interface TmuxOomEvent {
  unit: string;
  /** Instante da 1ª linha ainda não avisada; com `unit`, identifica o aviso. */
  firstMs: number;
  /** Instante da última linha coberta. */
  lastMs: number;
  /** Estouros cobertos (o par kill + "Failed" conta um). */
  count: number;
}

export const oomEventKey = (e: Pick<TmuxOomEvent, "unit" | "firstMs">): string => `${e.unit}@${e.firstMs}`;

// Exige o prefixo `systemd[PID]:`: texto igual ecoado por outro processo no
// journal (ex.: um serviço que loga o corpo de uma issue) não é OOM.
const OOM_LINE =
  /^(?<when>\d+(?:\.\d+)?|[A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d) \S+ systemd\[\d+\]: (?<unit>tmux-spawn-[0-9a-f-]+\.scope): (?:(?<failed>Failed with result 'oom-kill'\.)|The kernel OOM killer killed some processes in this unit\.|systemd-oomd killed (?:\d+|some) process\(es\) in this unit\.|A process of this unit has been killed by the OOM killer\.)\s*$/;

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

/**
 * Pure: OOM em `tmux-spawn-*` ainda não avisado, um item por scope (uma rajada
 * vira um aviso só), do mais antigo ao mais novo. As linhas de `delivered`
 * saem ANTES de agrupar, para um OOM posterior no mesmo scope (que sobrevive
 * com `OOMPolicy=continue`) não ser absorvido.
 */
export function parseTmuxOomEvents(
  journal: string,
  nowMs: number,
  delivered: readonly TmuxOomEvent[] = [],
): TmuxOomEvent[] {
  const lines: { unit: string; ms: number; failed: boolean }[] = [];
  for (const line of journal.split(/\r?\n/)) {
    const g = OOM_LINE.exec(line)?.groups;
    if (!g) continue;
    const l = { unit: g.unit, ms: parseWhen(g.when, nowMs), failed: g.failed !== undefined };
    const covered = delivered.some(
      (d) =>
        d.unit === l.unit &&
        ((l.ms >= d.firstMs && l.ms <= d.lastMs) ||
          // O "Failed" do par pode só aparecer na passada seguinte.
          (l.failed && l.ms > d.lastMs && l.ms - d.lastMs <= OOM_FAILED_WINDOW_MS)),
    );
    if (!covered) lines.push(l);
  }
  lines.sort((a, b) => a.ms - b.ms);
  const byUnit = new Map<string, TmuxOomEvent>();
  /** Instante do kill ainda sem "Failed", por scope. */
  const unpaired = new Map<string, number>();
  for (const { unit, ms, failed } of lines) {
    const killMs = unpaired.get(unit);
    unpaired.delete(unit);
    if (!failed) unpaired.set(unit, ms);
    const pair = failed && killMs !== undefined && ms - killMs <= OOM_FAILED_WINDOW_MS;
    const event = byUnit.get(unit);
    if (!event) {
      byUnit.set(unit, { unit, firstMs: ms, lastMs: ms, count: 1 });
      continue;
    }
    event.lastMs = ms;
    if (!pair) event.count++;
  }
  return [...byUnit.values()];
}

export type JournalRead =
  /** `warning`: stderr não vazio de uma leitura que ainda assim vale. */
  | { status: "ok"; text: string; warning?: string }
  /** Plataforma sem journalctl: OOM não verificado. */
  | { status: "unsupported"; reason: string }
  /**
   * Leitura falhou ou veio incompleta: nunca equivale a "nenhum OOM". `text`
   * traz o que saiu, para um OOM presente nele ainda ser avisado.
   */
  | { status: "error"; reason: string; text?: string };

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
  // `--grep` minúsculo casa sem diferenciar caixa e cobre todas as linhas de
  // `OOM_LINE`; sem ele a janela parada cresce até estourar o timeout.
  const r = run(["--user", "--no-pager", "-o", "short-unix", "--since", `@${Math.floor(sinceMs / 1000)}`, "--grep=oom"]);
  if (r.error) return { status: "error", reason: r.error.message };
  const stderr = r.stderr.trim();
  // Como o grep, journalctl sai 1 quando nada casa (systemd v255
  // `journalctl.c`; conferido no 300, systemd 259). Só a linha "-- No entries
  // --" prova que foi isso; sem ela, exit 1 é falha.
  const out = r.stdout.split(/\r?\n/);
  const noMatch = r.status === 1 && out.includes("-- No entries --") && out.every((l) => l === "" || l.startsWith("-- "));
  if (r.status !== 0 && !noMatch) {
    return { status: "error", reason: `journalctl saiu ${r.status}: ${stderr}`, text: r.stdout };
  }
  // journalctl pode sair 0 sem enxergar (parte d)o journal; só o stderr denuncia.
  if (/No journal files|insufficient permissions|ignoring file|corrupt|truncat/i.test(stderr)) {
    return { status: "error", reason: stderr, text: r.stdout };
  }
  return stderr ? { status: "ok", text: r.stdout, warning: stderr } : { status: "ok", text: r.stdout };
}
