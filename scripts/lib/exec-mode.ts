/**
 * exec-mode.ts (#2643)
 *
 * Detecta o modo de execução da sessão: `'local'` (máquina do editor, com
 * todos os recursos locais disponíveis) ou `'cloud'` (container efêmero, clone
 * fresco sem junction `data/` nem ComfyUI nem credenciais locais).
 *
 * Sinal canônico: presença + resolução do junction `data/` como diretório
 * acessível. O link aponta para a pasta `diaria-studio-data` do Google Drive
 * da diaria.editor (até a virada de 11/11/2026, #12359, era
 * `~/OneDrive/Documentos/diaria-studio-data`) e só existe localmente — num
 * clone fresco de cloud o path `data/` simplesmente não existe. O alvo é a pasta do Drive
 * (`/mnt/hd-sata/GoogleDrive-diaria/diaria-studio-data` no `300`, mantida
 * pelo bisync dedicado `diaria-gdrive-data-bisync`, #12478); o sinal não
 * olha o caminho, só se ele resolve, e vale igual pros dois backends. Qual
 * backend é: `detectDataSyncBackend` abaixo (#12357).
 *
 * Por que este sinal?
 * - É o pré-requisito explícito de TODA skill (`data/` é criado 1x por máquina
 *   antes de qualquer skill rodar — CLAUDE.md § Setup).
 * - É binário e determinístico: `statSync('data').isDirectory()` retorna true
 *   (local) ou lança (cloud). Não depende de env vars de runtime, que variam
 *   por provider e são mutable.
 * - Já é o bloqueio real: issues com label `local` tipicamente precisam de
 *   `data/`, ComfyUI, ou credenciais que também dependem de `data/`.
 *
 * O helper é testável com fs mockado (ver `test/exec-mode.test.ts`) —
 * injeta-se a função stat pelas params opcionais.
 *
 * Uso em runtime (skills/orchestrator):
 *   ```ts
 *   import { detectExecMode } from '../scripts/lib/exec-mode.ts';
 *   const mode = detectExecMode();
 *   // 'local' | 'cloud'
 *   ```
 *
 * Uso como CLI (para shell scripts / Fase 0 das skills):
 *   ```bash
 *   npx tsx scripts/lib/exec-mode.ts
 *   # → imprime "local" ou "cloud" em stdout (exit 0 sempre)
 *   ```
 *
 * @see .claude/skills/diaria-overnight/SKILL.md § Fase 0 passo 4
 * @see .claude/skills/diaria-develop/SKILL.md § Fase 0
 * @see CLAUDE.md § Label `local` — critério e comportamento das skills
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { execFileSync } from "node:child_process";
import { isMainModule } from "./cli-args.ts";

export type ExecMode = "local" | "cloud";

/**
 * Opções de injeção para tornar a função testável sem depender do fs real.
 * Em runtime, omitir — usa `statSync` de `node:fs` e o cwd real.
 */
export interface ExecModeOptions {
  /** Substituto de `fs.statSync` para testes (mock). */
  statFn?: (path: string) => { isDirectory(): boolean };
  /** Diretório raiz do projeto (default: cwd). */
  projectRoot?: string;
}

/**
 * Detecta se a sessão é local (editor na máquina) ou cloud (container efêmero).
 *
 * Retorna `'local'` se o junction `data/` existe e resolve como diretório;
 * retorna `'cloud'` caso contrário (path inexistente, ENOENT, ou não-diretório).
 */
export function detectExecMode(opts: ExecModeOptions = {}): ExecMode {
  const { statFn = statSync, projectRoot = process.cwd() } = opts;
  const dataPath = join(projectRoot, "data");
  try {
    return statFn(dataPath).isDirectory() ? "local" : "cloud";
  } catch {
    // ENOENT (clone fresco), EACCES, junction quebrada → cloud
    return "cloud";
  }
}

// ---------------------------------------------------------------------------
// Backend de sync de `data/` (#12357)
// ---------------------------------------------------------------------------

/**
 * Qual cliente de sync mantém o `data/` desta máquina. Eixo separado de
 * `ExecMode`: `detectExecMode` só pergunta se `data/` resolve como diretório
 * (e por isso já aceita qualquer alvo, sem olhar o backend);
 * este responde ONDE o alvo mora, pelo caminho real do symlink/junction.
 *
 * Nasceu na transição OneDrive → Google Drive (épica #12353, virada na #12359);
 * o backend vigente é o Google Drive, e `onedrive` abaixo só detecta um link
 * antigo que sobrou numa máquina. O alarme de sync do Drive
 * (`scripts/gdrive-sync-alarm.ts`) usa este eixo pra saber se o sync parado
 * derruba o `data/` (prioridade maior) ou só a cópia do Drive no HD.
 *
 * - `onedrive`: um segmento do caminho é `OneDrive` (`~/OneDrive/...`,
 *   `C:\Users\x\OneDrive\...`), `OneDrive - {org}` ou `OneDrive-{conta}`
 *   (`~/Library/CloudStorage/OneDrive-Personal`).
 * - `gdrive`: `/mnt/hd-sata/GoogleDrive/...` (rclone bisync do `300`,
 *   #12356) ou qualquer segmento `GoogleDrive`/`Google Drive`/
 *   `GoogleDrive-{conta}` (`~/GoogleDrive`, macOS
 *   `~/Library/CloudStorage/GoogleDrive-{email}/...`), ou a unidade do
 *   Drive for desktop no Windows (no Neo, `I:\Meu Drive\...`; também `My Drive`/
 *   `Mi unidad` em qualquer letra de unidade).
 * - `gdrive-unreachable`: `data/` é um symlink/junction cujo ALVO LITERAL é
 *   do Google Drive, mas o alvo não resolve (o HD `/mnt/hd-sata` desmontado
 *   depois do cutover, a pasta apagada). Achado do review da #12357: sem
 *   isto o link quebrado virava `absent`, e o alarme do Drive saía P2 dizendo
 *   "data/ ainda não está no Google Drive" justo no pior caso — o `data/`
 *   desta máquina fora do ar. Quem prioriza trata como `gdrive`
 *   (`isDataOnGdrive`).
 * - `unsynced`: `data/` existe mas o alvo não é de nenhum dos dois (clone
 *   com `data/` criado à mão, container de cloud).
 * - `absent`: `data/` não existe, ou não resolve e não é um link pro Drive
 *   (link quebrado pra OneDrive ou outro lugar segue `absent`).
 */
export type DataSyncBackend = "onedrive" | "gdrive" | "gdrive-unreachable" | "unsynced" | "absent";

/** `true` quando o `data/` desta máquina mora no Google Drive, alcançável ou
 * não (`gdrive-unreachable` é o caso mais grave, não o menos). */
export function isDataOnGdrive(backend: DataSyncBackend): boolean {
  return backend === "gdrive" || backend === "gdrive-unreachable";
}

const ONEDRIVE_SEGMENT_RE = /^OneDrive(?:$| - |-)/i;
const GDRIVE_SEGMENT_RE = /^(?:GoogleDrive(?:$|-)|Google Drive$)/i;
const GDRIVE_MY_DRIVE_SEGMENT_RE = /^(?:My Drive|Meu Drive|Mi unidad)$/i;

/** Pura — classifica o caminho REAL (já resolvido) do `data/`. */
export function classifyDataSyncBackend(realPath: string): Exclude<DataSyncBackend, "absent" | "gdrive-unreachable"> {
  const norm = realPath.replace(/\\/g, "/");
  const segments = norm.split("/").filter((s) => s.length > 0);
  if (segments.some((s) => ONEDRIVE_SEGMENT_RE.test(s))) return "onedrive";
  if (/^G:(\/|$)/i.test(norm)) return "gdrive";
  if (segments.some((s) => GDRIVE_SEGMENT_RE.test(s) || GDRIVE_MY_DRIVE_SEGMENT_RE.test(s))) return "gdrive";
  return "unsynced";
}

export interface DataSyncBackendOptions {
  /** Substituto de `fs.realpathSync` para testes. */
  realpathFn?: (path: string) => string;
  /** Substituto de "é symlink? então qual o alvo literal?" para testes:
   * devolve o alvo do link (`fs.readlinkSync`) ou `null` se `data/` não é
   * link (ou nem existe). */
  readLinkTargetFn?: (path: string) => string | null;
  projectRoot?: string;
}

function defaultReadLinkTarget(path: string): string | null {
  try {
    if (!lstatSync(path).isSymbolicLink()) return null;
    return readlinkSync(path);
  } catch {
    return null;
  }
}

/** Resolve o `data/` do projeto e classifica o backend. Nunca lança.
 *
 * Quando o caminho real não resolve, cai no alvo LITERAL do link (sem
 * seguir): se ele aponta pro Google Drive, é `gdrive-unreachable` — o
 * `data/` mora no Drive e está fora do ar —, nunca `absent`. */
export function detectDataSyncBackend(opts: DataSyncBackendOptions = {}): DataSyncBackend {
  const { realpathFn = realpathSync, readLinkTargetFn = defaultReadLinkTarget, projectRoot = process.cwd() } = opts;
  const dataPath = join(projectRoot, "data");
  try {
    return classifyDataSyncBackend(realpathFn(dataPath));
  } catch {
    let target: string | null;
    try {
      target = readLinkTargetFn(dataPath);
    } catch {
      target = null;
    }
    if (target === null || target.length === 0) return "absent";
    // Alvo relativo é relativo ao diretório do link, não ao cwd.
    const literal = isAbsolute(target) || /^[A-Za-z]:[\\/]/.test(target) ? target : resolvePath(projectRoot, target);
    return classifyDataSyncBackend(literal) === "gdrive" ? "gdrive-unreachable" : "absent";
  }
}

// ---------------------------------------------------------------------------
// Eixo do agendador de tarefas (#4800)
// ---------------------------------------------------------------------------

/**
 * Qual agendador de tarefas do sistema operacional está disponível nesta
 * máquina. **Eixo separado de `ExecMode`** — não confundir os dois:
 *
 *   - `ExecMode` (`detectExecMode` acima) responde "tenho os recursos locais
 *     (junction `data/`, credenciais, ComfyUI)?" — sinal correto, usado por
 *     várias skills, **não alterado por este bloco**.
 *   - `TaskSchedulerKind` responde uma pergunta DIFERENTE: "qual agendador de
 *     sistema esta máquina roda?" — derivado da PLATAFORMA
 *     (`process.platform`) e da presença do binário correspondente no PATH,
 *     nunca de `data/`.
 *
 * A confusão dos dois eixos era a causa raiz do #4800: numa máquina Linux
 * com `data/` presente (symlink do sync; no #4800, o do OneDrive), `detectExecMode()` responde
 * `'local'` corretamente, mas `check-watchdog-armed.ts` inferia dali "então
 * é Windows" e tentava `schtasks`, que não existe lá — dando um falso
 * negativo ("watchdog não armado") quando a verdade era "não foi possível
 * verificar nesta plataforma". `pending-scheduled-tasks.ts` (`Get-ScheduledTask`,
 * módulo removido no #5115, junto com os `.ps1` que consumia)
 * **não** tinha esse bug de falso-negativo — seu fail-soft já distinguia
 * "consulta falhou" (`pending: null`) de "0 pendências" (`pending: []`, #738)
 * antes deste eixo existir. Ele não usa `detectTaskScheduler()` pelo mesmo
 * motivo que nunca precisou dele: ganho é só de paridade de MENSAGEM (dizer
 * "esta máquina roda systemd" em vez de um genérico "PowerShell
 * indisponível"), não correção de um bug de correção que não existia lá.
 */
export type TaskSchedulerKind = "windows-task-scheduler" | "systemd" | "none";

/** Opções de injeção para tornar `detectTaskScheduler` testável sem depender
 * da plataforma real nem de spawnar processos. Em runtime, omitir. */
export interface TaskSchedulerOptions {
  /** Substituto de `process.platform` para testes (mock). */
  platform?: NodeJS.Platform;
  /** Substituto da checagem "o comando `cmd` existe no PATH?" para testes (mock). */
  hasCommand?: (cmd: string) => boolean;
}

/** Argumento de sondagem "sem efeito colateral" por comando — só serve para
 * confirmar que o binário existe e responde; o exit code em si é ignorado
 * (só `ENOENT` importa, ver `commandExistsSync`). */
const COMMAND_PROBE_ARGS: Record<string, string[]> = {
  schtasks: ["/?"],
  systemctl: ["--version"],
};

/** Substituto injetável de `execFileSync` para testar `commandExistsSync`
 * sem spawnar processos reais. Em runtime, omitir (usa
 * `realCommandProbeExec`). Nome próprio desde o #13592 (era `ExecFileSyncFn`,
 * homônimo do tipo de `publish-edition-site-page.ts` com outro rigor). */
export type CommandProbeExecFn = (cmd: string, args: string[], opts: { stdio: "ignore"; windowsHide: true }) => unknown;

/** Default de `commandExistsSync`: wrapper tipado sobre o `execFileSync` real
 * (#13592). Antes o default era `execFileSync as unknown as …`, cast que
 * apagava a checagem de tipo; aqui o compilador confere a assinatura e a
 * flag fica literal na chamada (o guard de `test/claude-hooks-windowshide.test.ts`
 * lê a chamada, não o tipo). */
export const realCommandProbeExec: CommandProbeExecFn = (cmd, args, opts) =>
  execFileSync(cmd, args, { ...opts, windowsHide: true });

/**
 * Checa se `cmd` existe no PATH tentando executá-lo com um argumento de
 * sondagem inofensivo. `ENOENT` (comando não encontrado) → `false`; qualquer
 * outro resultado (sucesso, ou erro de exit code != 0 por argumento
 * inesperado) → `true`, porque nesse caso o binário FOI encontrado e
 * executado — só a sondagem em si não necessariamente retornou 0.
 *
 * `execFn`/`warnFn` são injetáveis só para teste (ver `test/exec-mode.test.ts`
 * — cobre o branch não-ENOENT, #4811); em runtime, omitir ambos.
 */
export function commandExistsSync(
  cmd: string,
  execFn: CommandProbeExecFn = realCommandProbeExec,
  warnFn: (message: string) => void = console.warn,
): boolean {
  try {
    // #13575: windowsHide porque este módulo roda também dentro de processos
    // destacados (sem console); lá o `schtasks /?` abriria uma janela.
    execFn(cmd, COMMAND_PROBE_ARGS[cmd] ?? [], { stdio: "ignore", windowsHide: true });
    return true;
  } catch (e: unknown) {
    const err = e as { code?: string };
    if (err.code === "ENOENT") return false;
    // Encontrado no PATH mas a sondagem falhou por outro motivo (EACCES,
    // EPERM de política de execução restrita, binário corrompido, exit code
    // != 0 inesperado). Ainda conta como "comando existe" — só não deixar o
    // erro passar em silêncio, porque um probe assim pode mascarar um
    // agendador reportado incorretamente como disponível (ver #4800).
    warnFn(
      `[exec-mode] sondagem de '${cmd}' falhou por motivo não-ENOENT (${err.code ?? "desconhecido"}) — tratando como "comando existe" (encontrado, mas não invocável de forma limpa).`,
    );
    return true;
  }
}

/**
 * Detecta qual agendador de tarefas está disponível nesta máquina, derivado
 * da plataforma + presença do binário correspondente — nunca de `data/`.
 *
 * - `win32` + `schtasks` no PATH → `'windows-task-scheduler'`.
 * - `linux` + `systemctl` no PATH → `'systemd'`.
 * - Qualquer outra combinação (plataforma sem suporte, ou binário ausente
 *   mesmo na plataforma certa — ex: Windows Server Core sem `schtasks`
 *   habilitado) → `'none'`, tratado por quem consome como "não sei
 *   verificar", nunca como "não armado" (ver #4800).
 */
export function detectTaskScheduler(opts: TaskSchedulerOptions = {}): TaskSchedulerKind {
  const { platform = process.platform, hasCommand = commandExistsSync } = opts;
  if (platform === "win32") {
    return hasCommand("schtasks") ? "windows-task-scheduler" : "none";
  }
  if (platform === "linux") {
    return hasCommand("systemctl") ? "systemd" : "none";
  }
  return "none";
}

// ---------------------------------------------------------------------------
// Preflight do registro compartilhado de issues (#12307, #15198)
// ---------------------------------------------------------------------------

/**
 * Diagnóstico do preflight, mais fino que `ExecMode` (#15198):
 *
 * - `local`: `data/` resolve como diretório.
 * - `cloud`: sinal explícito do harness remoto (`CLAUDE_CODE_REMOTE=true`), ou
 *   `data/` não existe nem como entrada (sem symlink/junction), ou existe e
 *   não é diretório.
 * - `data-unavailable`: a ENTRADA `data/` existe (symlink/junction, ou pasta
 *   real) mas `stat` falha mesmo depois dos retries. É o mount do Drive
 *   (`H:`/`I:` no Windows, `/mnt/hd-sata` no `300`) fora do ar por instantes,
 *   não uma sessão de cloud: a mensagem manda verificar o Drive e tentar de
 *   novo, nunca "deixe a fila para o 300".
 *
 * `detectExecMode` segue binário (`local`/`cloud`) de propósito: os outros
 * consumidores (`serve-preview`, alarmes de ads, guard da Clarice) tratam
 * `data/` inacessível como "não rodar aqui", e isso continua correto pra eles.
 */
export type SharedRegistryDiagnosis = "local" | "cloud" | "data-unavailable";

export interface SharedRegistryOptions extends ExecModeOptions {
  /** Substituto de `fs.lstatSync` para testes: só importa se LANÇA (entrada
   * `data/` ausente) ou não (entrada presente, mesmo com alvo quebrado). */
  lstatFn?: (path: string) => unknown;
  /** Tentativas extras de `stat` quando a entrada existe mas não resolve
   * (default 2: 3 tentativas no total). */
  retries?: number;
  /** Espera entre tentativas, em ms (default 1000). */
  retryDelayMs?: number;
  /** Substituto do sleep síncrono para testes. */
  sleepFn?: (ms: number) => void;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Classifica o ambiente para o preflight. Nunca lança. */
export function diagnoseSharedIssueRegistry(
  opts: SharedRegistryOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): SharedRegistryDiagnosis {
  if (env.CLAUDE_CODE_REMOTE === "true") return "cloud";
  const {
    statFn = statSync,
    lstatFn = lstatSync,
    projectRoot = process.cwd(),
    retries = 2,
    retryDelayMs = 1000,
    sleepFn = sleepSync,
  } = opts;
  const dataPath = join(projectRoot, "data");
  for (let attempt = 0; ; attempt++) {
    try {
      return statFn(dataPath).isDirectory() ? "local" : "cloud";
    } catch {
      // `stat` falhou: a entrada existe (link com alvo fora do ar)?
    }
    try {
      lstatFn(dataPath);
    } catch {
      return "cloud"; // nem a entrada existe: clone fresco de cloud
    }
    if (attempt >= retries) return "data-unavailable";
    sleepFn(retryDelayMs);
  }
}

export const CLOUD_BLOCKED_MESSAGE =
  "Execução bloqueada no cloud (#12307): data/sessions/ não é compartilhado com o 300; " +
  "claims locais não evitam trabalho duplicado com a continuo. " +
  "Rode a skill numa sessão local com data/ sincronizado ou deixe a fila para o 300. " +
  "Não criar data/ para liberar o guard nem substituir a triagem manualmente por REST: " +
  "REST não resolve a exclusão mútua e o GraphQL é indisponível nesse ambiente.";

export const DATA_UNAVAILABLE_MESSAGE =
  "data/ indisponível agora (#15198): o link data/ existe nesta máquina, mas o alvo não " +
  "resolveu depois de algumas tentativas. Não é sessão de cloud. Verifique se o Google " +
  "Drive (unidade do Drive for desktop no Windows, /mnt/hd-sata no 300) está montado e " +
  "sincronizando e rode o preflight de novo. Não recriar data/ nem trocar o link para " +
  "liberar o guard.";

/** #12307: um data/ criado no container não torna claims visíveis ao 300.
 * O sinal explícito do harness remoto vence a detecção por diretório.
 * #15198: link `data/` presente com alvo momentaneamente fora do ar tem
 * mensagem própria (e retries curtos antes), nunca o diagnóstico de cloud. */
export function requireSharedIssueRegistry(
  opts: SharedRegistryOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): void {
  const diagnosis = diagnoseSharedIssueRegistry(opts, env);
  if (diagnosis === "cloud") throw new Error(CLOUD_BLOCKED_MESSAGE);
  if (diagnosis === "data-unavailable") throw new Error(DATA_UNAVAILABLE_MESSAGE);
}

// CLI guard: só executa como main module, importável sem efeito colateral.
if (isMainModule(import.meta.url)) {
  try {
    if (process.argv.includes("--require-shared-issue-registry")) {
      // Passou o preflight = `data/` resolveu; não re-stat (#15198: um 2º
      // stat podia pegar o mount fora do ar e imprimir "cloud" com exit 0).
      requireSharedIssueRegistry();
      console.log("local");
    } else {
      console.log(detectExecMode());
    }
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
