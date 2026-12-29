/**
 * scripts/lib/diaria/one-shot-timer.ts (#17717)
 *
 * Timer one-shot que roda um `npx tsx scripts/...` do checkout num horário
 * marcado, com alarme de falha e sobrevivendo a reboot. CLI em
 * `scripts/one-shot-timer.ts`. As primitivas de unidade persistente
 * (`buildTimerUnits`, `armTimerUnits`, `disarmTimerUnits`) também servem o
 * comentário do YouTube (`scripts/youtube-post-comment.ts`, #17802).
 *
 * Armadilhas que o desenho cobre:
 * - `systemd-run` cria unidade transitória em `$XDG_RUNTIME_DIR/systemd/transient`
 *   (tmpfs): some no reboot, mesmo com `Persistent=true`. Por isso as unidades
 *   vão para o disco e são apagadas no fim.
 * - `OnStartupSec=` faz o job rodar também depois de cada boot, para o horário
 *   perdido ou a execução interrompida virarem alarme (antes da hora, não faz nada).
 * - Comando que PODE ter rodado nunca é repetido: publicação que falha depois de
 *   postar não dá para distinguir da que falhou antes. Só há retry quando o
 *   processo nem chegou a nascer.
 * - Publicador sai 0 sem tudo ter saído: o `summary` do stdout decide (`hasIncompleteSend`).
 * - O filho tem teto de tempo. Netos sobrevivem a ele até o wrapper sair, quando
 *   o `KillMode=control-group` do serviço os mata (num `--run` à mão, não).
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join, sep } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import { redactDenialSecrets } from "../redact-secrets.ts";
import { YT_COMMENT_RETRY_INTERVAL_MS, YT_COMMENT_WINDOW_MS, scheduledAtError, systemdOnCalendarUtc, utcStamp } from "./youtube-comment.ts";

export const ONE_SHOT_RETRY_INTERVAL_MS = YT_COMMENT_RETRY_INTERVAL_MS;
/** Atraso máximo tolerado (reboot): depois disso o comando não roda mais. */
export const ONE_SHOT_WINDOW_MS = YT_COMMENT_WINDOW_MS;
/** Teto do filho: folgado para um upload, maior que a janela. */
export const ONE_SHOT_CHILD_TIMEOUT_MS = 2 * ONE_SHOT_WINDOW_MS;
export const ONE_SHOT_ALARM_ATTEMPTS = 3;
export const ONE_SHOT_PREFIX = "diaria-oneshot-";
export const ONE_SHOT_JOB_FILE = "job.json";
/** Criado antes da execução: se existe, o comando pode ter rodado. */
export const ONE_SHOT_CLAIM_FILE = "claimed";
/** Desfecho já entregue (sucesso ou alarme): o job não faz mais nada. */
export const ONE_SHOT_CLOSED_FILE = "closed";
/** `claimed` vazio mais novo que isto é de quem ainda está gravando, não de dono morto (#17802). */
export const CLAIM_WRITING_GRACE_MS = 60_000;

const UNIT_RE = /^diaria-oneshot-[a-z0-9][a-z0-9_-]{0,59}-\d{8}-\d{6}Z$/;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,59}$/;

export interface OneShotJob {
  version: 1;
  unit: string;
  /** `["scripts/x.ts", ...args]`, sempre em lista (nunca passa por shell). */
  command: string[];
  at: string;
  deadline: string;
  created_at: string;
}

/** Valida `npx tsx scripts/x.ts args...` contra o checkout. Devolve o comando sem o `npx tsx`. */
export function parseOneShotCommand(argv: readonly string[], root: string): { ok: true; command: string[] } | { ok: false; error: string } {
  const [npx, tsx, ...rest] = argv;
  if (npx !== "npx" || tsx !== "tsx" || rest.length === 0) {
    return { ok: false, error: "o comando depois de `--` precisa ser `npx tsx scripts/....ts [args]`" };
  }
  return checkScriptCommand(rest, root);
}

function checkScriptCommand(command: string[], root: string): { ok: true; command: string[] } | { ok: false; error: string } {
  const [script, ...args] = command;
  if (!/^scripts\/[A-Za-z0-9_./-]+\.ts$/.test(script ?? "") || script.split("/").includes("..")) {
    return { ok: false, error: `só script de scripts/ do checkout, recebeu ${JSON.stringify(script)}` };
  }
  if (script === "scripts/one-shot-timer.ts") return { ok: false, error: "o timer não agenda a si mesmo" };
  let real: string;
  try {
    real = realpathSync(join(root, script));
  } catch {
    return { ok: false, error: `${script} não existe neste checkout` };
  }
  if (!real.startsWith(realpathSync(join(root, "scripts")) + sep)) return { ok: false, error: `${script} aponta para fora de scripts/` };
  // O comando vai para o job.json e para o corpo do alarme (issue pública).
  const secret = args.find((a) => /^--?[\w-]*(token|secret|password|api-?key)([-_=]|$)/i.test(a));
  if (secret) return { ok: false, error: `credencial não entra em argumento (${secret.split("=")[0]}): o script lê do .env` };
  return { ok: true, command };
}

export function buildOneShotJob(input: { name: string; at: string; command: string[]; now: Date }): { ok: true; job: OneShotJob } | { ok: false; error: string } {
  if (!NAME_RE.test(input.name)) return { ok: false, error: `--name espera [a-z0-9_-] (até 60), recebeu ${JSON.stringify(input.name)}` };
  const atError = scheduledAtError(input.at, input.now, "rode o comando agora, sem timer");
  if (atError) return { ok: false, error: atError };
  const atMs = Date.parse(input.at);
  const at = new Date(atMs).toISOString();
  return {
    ok: true,
    job: {
      version: 1,
      unit: `${ONE_SHOT_PREFIX}${input.name}-${utcStamp(at)}`,
      command: input.command,
      at,
      deadline: new Date(atMs + ONE_SHOT_WINDOW_MS).toISOString(),
      created_at: input.now.toISOString(),
    },
  };
}

export function parseOneShotJob(raw: string, root: string): OneShotJob {
  const d = JSON.parse(raw) as Partial<OneShotJob>;
  const iso = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
  if (d?.version !== 1 || !UNIT_RE.test(d.unit ?? "") || !iso(d.at) || !iso(d.deadline) || !Array.isArray(d.command) || d.command.some((a) => typeof a !== "string")) {
    throw new Error("job.json com campos inválidos");
  }
  const c = checkScriptCommand(d.command, root);
  if (!c.ok) throw new Error(c.error);
  return d as OneShotJob;
}

/** Aspas de `ExecStart=`/`Environment=`: escapa `\`, `"`, `%` (especificador) e, no Exec, `$`. */
function unitQuote(value: string, exec: boolean): string {
  if (/[\n\r]/.test(value)) throw new Error("quebra de linha não entra em arquivo de unidade");
  const v = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${exec ? v.replaceAll("$", "$$$$") : v}"`;
}

/** Pure: as duas unidades de um timer one-shot persistente (`--user`). */
export function buildTimerUnits(input: { description: string; at: string; root: string; exec: string[]; path?: string }): { service: string; timer: string } {
  const path = input.path?.trim();
  return {
    service: [
      "[Unit]",
      `Description=${input.description}`,
      "",
      "[Service]",
      "Type=oneshot",
      // Rede atrás do teto do filho: `oneshot` não tem timeout por padrão.
      "TimeoutStartSec=4h",
      "KillMode=control-group",
      `WorkingDirectory=${input.root.replaceAll("%", "%%")}`,
      // O gerenciador `--user` sobe com PATH mínimo e o alarme chama o `gh` (#15246).
      ...(path ? [`Environment=${unitQuote(`PATH=${path}`, false)}`] : []),
      `ExecStart=${input.exec.map((a) => unitQuote(a, true)).join(" ")}`,
      "",
    ].join("\n"),
    timer: [
      "[Unit]",
      `Description=${input.description} (timer)`,
      "",
      "[Timer]",
      `OnCalendar=${systemdOnCalendarUtc(input.at)}`,
      "OnStartupSec=2min",
      "AccuracySec=30s",
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n"),
  };
}

/** Pure: as duas unidades. O comando agendado fica só no job.json, nunca aqui. */
export function buildOneShotUnits(input: { job: OneShotJob; jobDir: string; root: string; nodePath: string; path?: string }): { service: string; timer: string } {
  const { job } = input;
  return buildTimerUnits({
    description: `diar.ia.br: one-shot ${job.unit.slice(ONE_SHOT_PREFIX.length)} (#17717)`,
    at: job.at,
    root: input.root,
    path: input.path,
    exec: [input.nodePath, "--import", "tsx", `${input.root}/scripts/one-shot-timer.ts`, "--run", "--job", input.jobDir],
  });
}

export interface SystemctlResult {
  ok: boolean;
  error?: string;
}

export interface OneShotUnitDeps {
  unitsDir: string;
  /** `~/.local/share/systemd/timers`: onde o `Persistent=true` deixa o carimbo. */
  stampDir: string;
  systemctl: (args: string[]) => SystemctlResult;
  log: (line: string) => void;
  /** Só para teste; default `rmSync` recursivo. */
  removeTree?: (dir: string) => void;
}

/** O que os timers usam da máquina. */
export interface TimerHostDeps extends OneShotUnitDeps {
  platform: NodeJS.Platform;
  nodePath: string;
  path?: string;
  /** `false` = o gerenciador `--user` morre no logout e não volta no boot. */
  lingerEnabled: () => boolean;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pid: number;
  bootId: () => string;
  pidAlive: (pid: number) => boolean;
}

export function defaultTimerHostDeps(log: (line: string) => void = (l) => console.error(l)): TimerHostDeps {
  return {
    platform: process.platform,
    unitsDir: join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user"),
    stampDir: join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "systemd", "timers"),
    nodePath: process.execPath,
    path: process.env.PATH,
    log,
    now: () => new Date(),
    sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
    systemctl: (args) => {
      const r = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8" });
      return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.error?.message || `exit ${r.status}`).trim() };
    },
    lingerEnabled: () => spawnSync("loginctl", ["show-user", userInfo().username, "-p", "Linger"], { encoding: "utf8" }).stdout?.trim() === "Linger=yes",
    pid: process.pid,
    bootId: () => {
      try {
        return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      } catch {
        return "";
      }
    },
    pidAlive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
      }
    },
  };
}

/**
 * Apaga a pasta do job. Renomeia antes: o `rm` recursivo apaga arquivo a
 * arquivo, e um 2º `--run` que visse o `job.json` sem o `claimed`/`closed`
 * executaria de novo (#17802).
 */
export function removeJobDir(jobDir: string, deps: Pick<OneShotUnitDeps, "removeTree" | "log">): void {
  const remove = deps.removeTree ?? ((d: string) => rmSync(d, { recursive: true, force: true }));
  let target = jobDir;
  try {
    renameSync(jobDir, `${jobDir}.removendo`);
    target = `${jobDir}.removendo`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    deps.log(`[aviso] não renomeei ${jobDir}: ${(e as Error).message}`);
  }
  try {
    remove(target);
  } catch (e) {
    deps.log(`[aviso] não apaguei ${target}: ${(e as Error).message}`);
  }
}

/** Desarma e apaga as unidades. Fail-soft: sobra é barrada pelo `closed`/`claimed` do job. */
export function disarmOneShot(unit: string, deps: OneShotUnitDeps): void {
  if (!UNIT_RE.test(unit)) return;
  disarmTimerUnits(unit, deps);
}

/** Desarmar sem a trava de nome do one-shot: quem chama valida o `unit`. */
export function disarmTimerUnits(unit: string, deps: OneShotUnitDeps): void {
  const off = deps.systemctl(["disable", "--now", `${unit}.timer`]);
  if (!off.ok) deps.log(`[aviso] não desativei ${unit}.timer: ${off.error ?? "?"}`);
  for (const f of [join(deps.unitsDir, `${unit}.timer`), join(deps.unitsDir, `${unit}.service`), join(deps.stampDir, `stamp-${unit}.timer`)]) {
    try {
      rmSync(f, { force: true });
    } catch (e) {
      deps.log(`[aviso] não apaguei ${f}: ${(e as Error).message}`);
    }
  }
  const reload = deps.systemctl(["daemon-reload"]);
  if (!reload.ok) deps.log(`[aviso] daemon-reload falhou: ${reload.error ?? "?"}`);
}

/** Grava job e unidades e ativa o timer. Em falha, desfaz tudo. */
export function armOneShot(
  input: { job: OneShotJob; jobDir: string; units: { service: string; timer: string } },
  deps: OneShotUnitDeps,
): { ok: true } | { ok: false; error: string } {
  return armTimerUnits({ ...input, unit: input.job.unit, jobFile: ONE_SHOT_JOB_FILE }, deps);
}

export function armTimerUnits(
  input: { unit: string; jobDir: string; jobFile: string; job: object; units: { service: string; timer: string } },
  deps: OneShotUnitDeps,
): { ok: true } | { ok: false; error: string } {
  const { unit, jobDir, units } = input;
  if (existsSync(jobDir)) return { ok: false, error: `já há job com este nome e horário em ${jobDir} (nada armado)` };
  try {
    mkdirSync(jobDir, { recursive: true });
    mkdirSync(deps.unitsDir, { recursive: true });
    // O job vem antes: `OnStartupSec` dispara o serviço já na ativação.
    writeFileAtomic(join(jobDir, input.jobFile), JSON.stringify(input.job, null, 2) + "\n");
    writeFileAtomic(join(deps.unitsDir, `${unit}.service`), units.service);
    writeFileAtomic(join(deps.unitsDir, `${unit}.timer`), units.timer);
    for (const args of [["daemon-reload"], ["enable", "--now", `${unit}.timer`]]) {
      const r = deps.systemctl(args);
      if (!r.ok) throw new Error(`systemctl --user ${args.join(" ")}: ${r.error ?? "falhou"}`);
    }
    return { ok: true };
  } catch (e) {
    disarmTimerUnits(unit, deps);
    rmSync(jobDir, { recursive: true, force: true });
    return { ok: false, error: (e as Error).message };
  }
}

/** `started: false` = o processo nem nasceu (nada pode ter saído). */
export interface ChildResult {
  started: boolean;
  code: number | null;
  error?: string;
  /** Exit 0 sem tudo ter saído (`hasIncompleteSend`). */
  unconfirmed?: boolean;
  /** Morto pelo teto de tempo: iniciou e o desfecho é desconhecido. */
  timedOut?: boolean;
}

/**
 * Contadores do `summary` que não alarmam: os que significam "saiu" e o `total`
 * dos publicadores de redes (#17802), que soma os demais. `draft` alarma;
 * `rescheduled` é o "agendado" do `publish-facebook.ts --reschedule`.
 */
const SENT_SUMMARY_KEYS = new Set(["published", "scheduled", "rescheduled", "total"]);

/** Publicadores que sempre imprimem `summary` ao publicar. */
const SUMMARY_SCRIPTS = new Set(["facebook", "instagram", "linkedin", "threads", "shorts"].map((n) => `scripts/publish-${n}.ts`));
/** Modos do `publish-shorts.ts` que não publicam e não imprimem `summary`. */
const NO_SUMMARY_FLAGS = /^--(cancel|reschedule|mark|mark-replaced|mark-not-sent|update-published)(=|$)/;

/**
 * `publish-shorts.ts` sai 0 com `send_unknown`, destino pulado, pendente, guiado
 * ou só entregue à Buffer; o sinal é o `summary` (plano) no stdout e, para o
 * `send_unknown` de rodada anterior, o array do topo (`hasRequestedSendUnknown`).
 * Publicador sem `summary` é resultado desconhecido (#17820), nunca sucesso;
 * os outros scripts não precisam imprimir um.
 */
export function hasIncompleteSend(stdout: string, command: readonly string[] = []): boolean {
  if (hasRequestedSendUnknown(stdout)) return true;
  const last = [...stdout.matchAll(/"summary":\s*(\{[^{}]*\})/g)].pop();
  if (!last) return SUMMARY_SCRIPTS.has(command[0] ?? "") && !command.some((a) => NO_SUMMARY_FLAGS.test(a));
  try {
    const summary = JSON.parse(last[1]) as Record<string, unknown>;
    return Object.entries(summary).some(([k, v]) => !SENT_SUMMARY_KEYS.has(k) && typeof v === "number" && v > 0);
  } catch {
    return true;
  }
}

/**
 * `send_unknown` do topo do JSON em destino pedido nesta execução (`items`, já
 * filtrado pelo `--only`). O de rodada anterior vira `skip_done` e não entra no
 * `summary` (#17863). O array lista o registro inteiro, daí o cruzamento.
 * Saída que não dá para ler conta qualquer ambíguo.
 */
function hasRequestedSendUnknown(stdout: string): boolean {
  if (!/"send_unknown":\s*\[\s*"/.test(stdout)) return false;
  try {
    // `{` na coluna 0 só abre o documento; o aninhado vem indentado.
    const start = [...stdout.matchAll(/^\{\r?$/gm)].pop()?.index;
    const doc = JSON.parse(stdout.slice(start, stdout.lastIndexOf("}") + 1)) as { send_unknown?: unknown[]; items?: { destination?: unknown }[] };
    if (!Array.isArray(doc.send_unknown) || !Array.isArray(doc.items)) return true;
    const requested = new Set(doc.items.map((i) => i.destination));
    return doc.send_unknown.some((d) => requested.has(d));
  } catch {
    return true;
  }
}

/** Conteúdo do `claimed`: distingue execução em andamento de interrompida. */
export interface OneShotClaim {
  pid: number;
  boot: string;
}

export function claimOwnerAlive(jobDir: string, deps: Pick<RunOneShotDeps, "bootId" | "pidAlive" | "now">): boolean {
  try {
    const path = join(jobDir, ONE_SHOT_CLAIM_FILE);
    const raw = readFileSync(path, "utf8");
    // `wx` cria o arquivo e só depois escreve: vazio e recente é dono gravando.
    if (!raw.trim()) return Math.abs(deps.now().getTime() - statSync(path).mtimeMs) < CLAIM_WRITING_GRACE_MS;
    const c = JSON.parse(raw) as Partial<OneShotClaim>;
    // O boot entra porque o PID se repete depois de um reboot.
    return typeof c.pid === "number" && c.boot === deps.bootId() && deps.pidAlive(c.pid);
  } catch {
    return false;
  }
}

export interface RunOneShotDeps extends OneShotUnitDeps {
  root: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  run: (command: string[]) => ChildResult;
  /** Entrega o alarme ao editor; `false` = não chegou por canal nenhum. */
  alarm: (a: { fingerprint: string; subject: string; body: string }) => Promise<boolean>;
  pid: number;
  bootId: () => string;
  pidAlive: (pid: number) => boolean;
}

export function displayCommand(command: readonly string[]): string {
  return ["npx", "tsx", ...command].map((a) => (/^[A-Za-z0-9_./:=,+-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(" ");
}

/** Exit 0 com o alarme entregue: a unidade `failed` abriria uma 2ª issue pelo sweep de units. */
async function fail(jobDir: string, job: Pick<OneShotJob, "unit">, motivo: string, detail: string, deps: RunOneShotDeps): Promise<number> {
  deps.log(`[erro] ${detail}`);
  const alarm = {
    fingerprint: `${job.unit}:${motivo}`,
    subject: `Timer one-shot precisa de você: ${job.unit}`,
    body: `${detail}\n\nUnidade: ${job.unit}. Log: journalctl --user -u ${job.unit}.service`,
  };
  let delivered = false;
  for (let attempt = 1; !delivered && attempt <= ONE_SHOT_ALARM_ATTEMPTS; attempt++) {
    if (attempt > 1) await deps.sleep(ONE_SHOT_RETRY_INTERVAL_MS);
    delivered = await deps.alarm(alarm);
  }
  // Sem entrega, as unidades ficam: o próximo boot tenta avisar de novo (sem re-executar).
  if (!delivered) {
    deps.log("[erro] o alarme não chegou ao editor por canal nenhum");
    return 1;
  }
  writeFileSync(join(jobDir, ONE_SHOT_CLOSED_FILE), `${motivo}\n`);
  disarmOneShot(job.unit, deps);
  return 0;
}

/** Exceção que derrubaria o wrapper sem o alarme próprio (#17802). Devolve o exit code. */
export async function failOneShotOnException(jobDir: string, error: unknown, deps: RunOneShotDeps): Promise<number> {
  const unit = basename(jobDir);
  const message = redactDenialSecrets(error instanceof Error ? error.message : String(error));
  if (!UNIT_RE.test(unit)) {
    deps.log(`[erro] ${message}`);
    return 1;
  }
  try {
    return await fail(jobDir, { unit }, "excecao", `O timer quebrou antes de registrar o desfecho (${message}). Não se sabe se o comando rodou: confira o que saiu antes de rodar de novo.`, deps);
  } catch (e) {
    deps.log(`[erro] não fechei o job depois da exceção: ${(e as Error).message}`);
    return 1;
  }
}

/** O que o timer roda. Devolve o exit code do serviço. */
export async function runOneShotJob(jobDir: string, deps: RunOneShotDeps): Promise<number> {
  const unit = basename(jobDir);
  if (!UNIT_RE.test(unit)) {
    deps.log(`[erro] ${jobDir} não é pasta de job`);
    return 2;
  }
  const jobPath = join(jobDir, ONE_SHOT_JOB_FILE);
  if (!existsSync(jobPath)) {
    deps.log(`[aviso] ${jobPath} não existe (job concluído ou cancelado); desarmando`);
    disarmOneShot(unit, deps);
    return 0;
  }
  if (existsSync(join(jobDir, ONE_SHOT_CLOSED_FILE))) {
    disarmOneShot(unit, deps);
    return 0;
  }
  let job: OneShotJob;
  try {
    job = parseOneShotJob(readFileSync(jobPath, "utf8"), deps.root);
    if (job.unit !== unit) throw new Error("job.json de outra unidade");
  } catch (e) {
    return fail(jobDir, { unit }, "job-invalido", `O job ${jobPath} não pôde ser lido (${(e as Error).message}); nada foi executado.`, deps);
  }
  const cmd = displayCommand(job.command);
  if (deps.now().getTime() < Date.parse(job.at)) return 0;
  const claimed = async (): Promise<number> => {
    // Dono vivo: sem alarme e sem desarmar, quem decide é a execução em andamento.
    if (claimOwnerAlive(jobDir, deps)) {
      deps.log(`[aviso] ${unit} já está em execução; nada a fazer`);
      return 0;
    }
    return fail(jobDir, job, "desfecho-desconhecido", `Uma execução anterior deste comando começou e não registrou sucesso (reboot ou queda no meio). NÃO foi repetido: confira o que saiu antes de rodar de novo.\n\nComando: ${cmd}`, deps);
  };
  if (existsSync(join(jobDir, ONE_SHOT_CLAIM_FILE))) return claimed();
  if (deps.now().getTime() > Date.parse(job.deadline)) {
    return fail(jobDir, job, "horario-perdido", `O horário ${job.at} passou há mais de ${ONE_SHOT_WINDOW_MS / 60_000} min (máquina desligada?); o comando NÃO foi executado. Se ainda fizer sentido, rode à mão.\n\nComando: ${cmd}`, deps);
  }
  try {
    writeFileSync(join(jobDir, ONE_SHOT_CLAIM_FILE), JSON.stringify({ pid: deps.pid, boot: deps.bootId() } satisfies OneShotClaim), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return claimed();
    // Pasta renomeada pela limpeza de outra execução que acabou de concluir.
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !existsSync(jobDir)) return 0;
    return fail(jobDir, job, "nao-iniciou", `Não gravei a marca de execução (${(e as Error).message}); o comando NÃO foi executado.\n\nComando: ${cmd}`, deps);
  }
  for (;;) {
    const r = deps.run(job.command);
    if (r.started && r.timedOut) {
      return fail(jobDir, job, "tempo-esgotado", `O comando iniciou, passou de ${ONE_SHOT_CHILD_TIMEOUT_MS / 3_600_000} h e foi encerrado: não se sabe o que saiu. NÃO foi repetido. Subprocessos dele morrem quando o serviço termina (num --run à mão, podem seguir rodando).\n\nComando: ${cmd}`, deps);
    }
    if (r.started && r.code === 0 && r.unconfirmed) {
      return fail(jobDir, job, "envio-incompleto", `O comando terminou sem tudo ter saído (envio sem confirmação, destino pulado, pendente ou guiado, post só entregue à Buffer, ou saída sem summary: resultado desconhecido): veja a saída no log e confira a conta antes de qualquer novo envio.\n\nComando: ${cmd}`, deps);
    }
    if (r.started && r.code === 0) {
      writeFileSync(join(jobDir, ONE_SHOT_CLOSED_FILE), "ok\n");
      disarmOneShot(unit, deps);
      removeJobDir(jobDir, deps);
      deps.log(`[ok] ${cmd}`);
      return 0;
    }
    if (r.started) {
      return fail(jobDir, job, "falhou", `O comando terminou com ${r.code === null ? "um sinal" : `exit ${r.code}`}. NÃO foi repetido, porque pode ter publicado antes de falhar: confira o que saiu antes de rodar de novo.\n\nComando: ${cmd}`, deps);
    }
    if (deps.now().getTime() + ONE_SHOT_RETRY_INTERVAL_MS > Date.parse(job.deadline)) {
      return fail(jobDir, job, "nao-iniciou", `O processo não chegou a iniciar (${r.error ?? "?"}) e a janela acabou; nada foi executado.\n\nComando: ${cmd}`, deps);
    }
    deps.log(`[aviso] o processo não iniciou (${r.error ?? "?"}); nova tentativa em ${ONE_SHOT_RETRY_INTERVAL_MS / 60_000} min`);
    await deps.sleep(ONE_SHOT_RETRY_INTERVAL_MS);
  }
}
