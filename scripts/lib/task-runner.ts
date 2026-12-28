/**
 * scripts/lib/task-runner.ts (#4805 Fase 2, épica #4798)
 *
 * Executor TS único das tasks declaradas em `scripts/lib/scheduled-tasks.ts`
 * — sucessor dos antigos wrappers `scripts/run-*.ps1` do Task Scheduler
 * (removidos no #5115, cutover final — nenhuma máquina Windows roda mais
 * tasks `Diaria-*`).
 *
 * Preserva os 5 comportamentos que os `.ps1` acumularam por incidente, um a
 * um:
 *
 *   1. **Guard de spawn "falso exit 0" (#4343).** Os wrappers `.ps1`
 *      pré-inicializavam `$LASTEXITCODE = $null` porque `npx` resolvido via
 *      PATH podia falhar a SPAWNAR sob o contexto de serviço do Task
 *      Scheduler (PATH não herdado corretamente), e sob `Set-StrictMode`
 *      isso silenciava pra exit 0 sem o guard. Este runner invoca cada passo
 *      via `process.execPath` (o path ABSOLUTO do binário Node atual) com
 *      `--import tsx`, nunca um `npx`/`node` bare resolvido via PATH — isso
 *      elimina ESTRUTURALMENTE a classe de falha que motivou o #4343
 *      originalmente. O guard genérico (`result.error` / `result.status ===
 *      null`) continua como defesa em profundidade contra qualquer OUTRA
 *      falha de spawn (cwd inválido, ulimit, etc.) — nunca retorna exit 0
 *      quando o processo do passo não chegou a rodar.
 *
 *   2. **Log fora de `data/`, anexado com retry 3× (#4047).** O texto anexado
 *      vem da memória; o arquivo temporário é cópia (#17453). Cada passo
 *      escreve no log TEMPORÁRIO primeiro (fora de `data/`, via
 *      `os.tmpdir()`) — só no final o conteúdo acumulado é anexado ao log
 *      final dentro de `data/` (que no cliente Windows é um *directory
 *      junction* pro Google Drive, sujeito a lock intermitente), com retry
 *      curto (3×, backoff 300ms×tentativa). **Herdado do comportamento do
 *      cliente Windows — ainda NÃO medido se o mesmo lock transitório se
 *      aplica ao cliente Linux/rclone/onedriver do `data/` (ver
 *      CLAUDE.md #2b); o mecanismo é mantido por precaução até essa
 *      medição acontecer, não porque o Linux tenha o mesmo bug confirmado.**
 *
 *   3. **Exit code honesto.** Falha ao persistir o log final reprova a run
 *      (`code = 1`) mesmo que todo passo tenha ido bem — sem isso, o Task
 *      Scheduler/watchdog não teria como saber que nenhum log da run foi
 *      persistido.
 *
 *   4. **Sequenciamento multi-passo.** Passos rodam SEMPRE em sequência —
 *      nenhum passo cancela os seguintes, mesmo que falhe (mesmo
 *      comportamento de `run-clarice-sync-daily.ps1`: o passo 2
 *      `extract-opens-catchup-status.ts` lê o log acumulado do passo 1 ANTES
 *      do passo 3 `clarice-db-summary.ts` escrever mais linhas — por isso o
 *      token `"{tempLogPath}"` nos `args` de um step é substituído pelo path
 *      do log temporário **desta run**, não o log final histórico). O exit
 *      code final é o do primeiro passo NÃO best-effort que falhar (não um
 *      "1" genérico) — `run-seo-weekly.ps1` era o único wrapper SEM o guard
 *      #4343 entre os 14 originais; este runner fecha esse gap por
 *      construção, uniformemente, pra TODA task migrada.
 *
 *   5. **Guard de pré-condição (`Diaria-Brevo-Diaria-Evaluate`, achado do
 *      review #4552).** Quando `ScheduledTaskDefinition.guard` está
 *      presente, checado ANTES de qualquer passo — se o arquivo requerido
 *      não existe (ex: `data/brevo-diaria/contacts.json`, sinal de que o
 *      junction `data/` do Google Drive ainda não montou), a run aborta sem
 *      invocar nenhum script, loga um "AVISO: " com a mensagem do guard, e
 *      sai com exit 1 — evita que `--push` sobrescreva um store real com um
 *      resultado vazio.
 *
 *   6. **Falha só de rede reagenda a unit (#13017).** Task com
 *      `retryOnTransientNetwork: true` cuja rodada falhou apenas por rede
 *      (todo passo obrigatório que falhou traz assinatura de DNS/conexão na
 *      saída) sai com `TRANSIENT_NETWORK_EXIT_CODE`, que o `.service`
 *      gerado reagenda. Ver `scripts/lib/transient-network-failure.ts`.
 *
 * @see scripts/lib/scheduled-tasks.ts (registro declarativo consumido aqui)
 * @see scripts/run-task.ts (entrypoint CLI)
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { ScheduledTaskDefinition } from "./scheduled-tasks.ts";
import { unitBaseName } from "./systemd-units.ts";
import { fallbackTmpDir, useWritableTmpDir } from "./writable-tmpdir.ts";
import { syncCode as syncCodeFn, type GitSyncResult, type GitSyncOutcome } from "./git-sync.ts";
import {
  resolveStepDeclaredExitCode,
  resolveTransientNetworkExitCode,
  TRANSIENT_NETWORK_EXIT_CODE,
  type ClassifiableStep,
} from "./transient-network-failure.ts";

/** Resultado de rodar um único passo (`execStep`). */
export interface StepExecResult {
  code: number;
  /** stdout + stderr combinados, na ordem em que chegaram do processo. */
  output: string;
}

/** Assinatura injetável do executor de passo — default `execTsxStep`. Testes
 * injetam uma versão fake pra simular sucesso/falha/falha-de-spawn sem
 * credenciais reais, rede, ou o junction `data/`. */
export type ExecStepFn = (scriptAbsPath: string, args: string[], cwd: string) => StepExecResult;

/**
 * Roda `node --import tsx <script> <args...>` (mesmo padrão de invocação de
 * `scripts/lib/run-tsx.ts`, usado por outros scripts do repo pra spawnar
 * `.ts` a partir de `.ts`). `process.execPath` é um path ABSOLUTO — nunca
 * resolvido via PATH — ver ponto 1 da docstring do módulo pro porquê disso
 * eliminar a classe de falha do #4343 por construção.
 */
export function execTsxStep(
  scriptAbsPath: string,
  args: string[],
  cwd: string,
  maxBuffer: number = STEP_MAX_BUFFER_BYTES,
  /** Env do passo (#12982: a run do Neo passa o `.env` parseado). Default: herda `process.env`. */
  env?: NodeJS.ProcessEnv,
): StepExecResult {
  const result = spawnSync(process.execPath, ["--import", "tsx", scriptAbsPath, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer,
    ...(env ? { env } : {}),
  });
  const output = (result.stdout ?? "") + (result.stderr ?? "");

  // Guard genérico de spawn (defesa em profundidade — ver ponto 1 acima):
  // nunca deixar `code` indefinido/null virar um exit 0 implícito em quem lê
  // este resultado.
  if (result.error || result.status === null) {
    return { code: 1, output: output + `\nERRO: ${abnormalStepExitReason(result)}\n` };
  }
  return { code: result.status, output };
}

/**
 * Teto de saída (stdout e stderr, cada um) de um passo (#10071). O default do
 * `spawnSync` é 1 MiB — um passo verboso estourava, era morto com SIGTERM e
 * falhava. 64 MiB cobre qualquer passo real com folga.
 */
export const STEP_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * Texto do motivo quando `spawnSync` não devolve exit code (#10063). Antes,
 * todo `status === null` era rotulado "falha de spawn antes do processo
 * iniciar" — inclusive quando o processo RODOU por 2 minutos e morreu por
 * sinal (`SIGABRT` do OOM do heap V8 em `cleanup-tmp-300.ts`), o que mandava
 * quem lia o log investigar o spawn em vez do consumo de memória do script.
 *
 * @pure
 */
export function abnormalStepExitReason(result: {
  error?: Error | undefined;
  status: number | null;
  signal: NodeJS.Signals | null;
}): string {
  // ENOBUFS/ETIMEDOUT (#10071): o processo RODOU e foi morto pelo próprio
  // spawnSync (saída acima do maxBuffer / timeout) — nunca "falha de spawn".
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (result.error && errCode === "ENOBUFS") {
    return `o processo do passo foi encerrado (sinal ${result.signal ?? "?"}) por exceder o limite de saida (maxBuffer): ${result.error.message}`;
  }
  if (result.error && errCode === "ETIMEDOUT") {
    return `o processo do passo foi encerrado (sinal ${result.signal ?? "?"}) por timeout: ${result.error.message}`;
  }
  if (result.error) {
    return `o passo nao executou (falha de spawn antes do processo iniciar): ${result.error.message}`;
  }
  if (result.signal) {
    const hint =
      result.signal === "SIGABRT"
        ? " — tipico de OOM do heap V8 (procure 'JavaScript heap out of memory' na saida acima)"
        : result.signal === "SIGKILL"
          ? " — tipico do OOM killer do kernel/cgroup ou de kill externo"
          : "";
    return `o processo do passo foi encerrado pelo sinal ${result.signal}${hint}`;
  }
  return "o passo nao executou (falha de spawn antes do processo iniciar): status null";
}

/** Quantas linhas finais da saída de um passo que falhou vão pro stderr
 *  (journal do systemd), #10063. */
export const FAILED_STEP_STDERR_TAIL_LINES = 20;

/**
 * Resumo de passo falho pro stderr (#10063). A saída dos passos vai só pro
 * log em `data/` — o journal do systemd (`journalctl --user -u ...`) ficava
 * só com "status=1/FAILURE", sem nenhuma pista do motivo (foi assim que o
 * OOM diário do `diaria-tmp-cleanup` passou dias invisível no journal).
 *
 * @pure
 */
export function formatFailedStepReport(taskName: string, stepKey: string, code: number, output: string, logPath: string): string {
  const lines = output.replace(/\s+$/, "").split("\n");
  const tail = lines.slice(-FAILED_STEP_STDERR_TAIL_LINES).join("\n");
  return (
    `[task-runner] ${taskName}: passo '${stepKey}' falhou (code ${code}). ` +
    `Ultimas ${Math.min(lines.length, FAILED_STEP_STDERR_TAIL_LINES)} linha(s):\n${tail}\n` +
    `[task-runner] log completo: ${logPath}`
  );
}

/** Resultado de um passo individual dentro de uma run. */
export interface StepRunResult {
  key: string;
  code: number;
  bestEffort: boolean;
}

export interface ScheduledTaskRunResult {
  /** Exit code final — 0 só quando todo passo não-best-effort saiu 0 E o log
   * final foi persistido com sucesso. */
  code: number;
  /** Resultado por passo, na ordem de execução. Vazio quando um guard
   * abortou a run antes de qualquer passo rodar. */
  steps: StepRunResult[];
  /** `true` quando um `guard` presente na definição abortou a run. */
  guardAborted: boolean;
  /** `true` quando o log final foi anexado com sucesso (após até 3
   * tentativas). */
  logAppendOk: boolean;
  /** Path absoluto do log final. */
  logPath: string;
  /** Path absoluto do log temporário (só permanece em disco quando o anexo
   * final falhou — apagado em caso de sucesso). */
  tempLogPath: string;
}

export interface RunScheduledTaskOptions {
  /** Raiz do repo — cwd de cada passo e base pra resolver `guard.requiredFile`
   * e o log final. Default: `process.cwd()`. */
  rootDir?: string;
  /** Injeção de relógio pro cabeçalho do log. Default: `() => new Date()`. */
  now?: () => Date;
  /** Override do path do log final (testes). Default:
   * `join(rootDir, "data", ...def.logPath.split("/"))`. */
  logPathOverride?: string;
  /** Override do path do log temporário (testes). Default: um path único
   * sob `os.tmpdir()`. */
  tempLogPathOverride?: string;
  /** Diretório de reserva quando o log temporário não grava (testes, #17453). */
  fallbackTmpDirOverride?: string;
  /** Injeção do executor de passo (testes). Default: `execTsxStep`. */
  execStep?: ExecStepFn;
  /** Injeção de UMA tentativa de anexar o log final (testes) — lança pra
   * simular falha transitória (ex: lock do Google Drive) sem depender de
   * condição de corrida em cima do FS real. Default: `defaultAppendLog`
   * (`mkdirSync` + `appendFileSync` reais). O retry 3× (ponto 2 da docstring
   * do módulo) sempre chama esta função — sucesso na 1ª tentativa nunca
   * distingue "sempre funcionou" de "não precisou retry". */
  appendLog?: AppendLogFn;
  /** Injeção de syncCode antes dos passos (testes). Default: `syncCode` real de `./git-sync.ts`.
   * **Obrigatório sob `node:test` (#7736)** — omitir lança, ver guard no corpo de `runScheduledTask`. */
  syncCode?: () => GitSyncResult;
  /** Destino do resumo de passo falho (#10063). Default: `console.error`
   * (stderr → journal do systemd). Testes injetam pra capturar. */
  reportFailure?: (message: string) => void;
  /** Injeção do sleep síncrono usado no retry/espera do sync (testes, #11914).
   * Default: `sleepSync` real (`Atomics.wait`). */
  sleep?: (ms: number) => void;
  /** Ajuste da espera pelo dono do lock de sync (testes, #11914). Default:
   * `SYNC_CONTENTION_POLL_MS` / `SYNC_CONTENTION_MAX_WAIT_MS`. */
  syncContention?: { pollMs?: number; maxWaitMs?: number };
}

/**
 * #11914 — espera pelo dono do lock de sync em vez de desistir.
 *
 * Nas horas cheias vários timers `*-catchup` e alarmes do 300 disparam juntos:
 * um pega `.git/diaria-sync.lock` e os outros recebiam `sync_in_progress`.
 * Com só 3 tentativas curtas (2s/5s, #6800), ~35% das rodadas (953 de 2.699,
 * 30/10–02/11) desistiam sem confirmar o checkout em dia. O sync do dono leva
 * mais que 7s (o `git fetch` sozinho pode passar disso), então o retry curto
 * vencia antes do lock ser liberado.
 *
 * Agora `sync_in_progress` não gasta as 3 tentativas de falha: o runner
 * espera o dono terminar (sondando o lock a cada `SYNC_CONTENTION_POLL_MS`,
 * com jitter pra não reacender a disputa todos no mesmo instante) e roda o
 * próprio sync em seguida. O checkout é o mesmo, então depois que o dono
 * sincronizou o sync deste processo costuma sair `already_up_to_date` em
 * poucos segundos (só fetch + comparação). Cada sondagem é um `acquire()`
 * (mkdir + stat), sem comando git enquanto o lock está com outro processo
 * (invariante do #3423 preservado).
 *
 * Teto de espera finito (`SYNC_CONTENTION_MAX_WAIT_MS`): esgotado, a task segue
 * com o código local, como sempre (fail-soft invariável, #2686), e o log ganha
 * a linha `[git-sync] WARN: sync_in_progress esgotado` — greppável, para o
 * resíduo não voltar a ficar silencioso.
 */
export const SYNC_CONTENTION_POLL_MS = 3_000;
export const SYNC_CONTENTION_MAX_WAIT_MS = 180_000;

/** Assinatura injetável de UMA tentativa de anexar `content` a `logPath` —
 * default `defaultAppendLog`. Lança em caso de falha (o chamador decide
 * retry). */
export type AppendLogFn = (logPath: string, content: string) => void;

function defaultAppendLog(logPath: string, content: string): void {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, content, "utf8");
}

/** Sleep síncrono — usado só pro backoff do retry de log (300ms×tentativa),
 * mesma cadência do `.ps1` original. `Atomics.wait` é o único jeito
 * padrão-Node de bloquear sincronamente sem child process/setTimeout
 * assíncrono (que exigiria tornar `runScheduledTask` async — mudança maior
 * de superfície não justificada pelo ganho). */
function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

/**
 * Roda uma `ScheduledTaskDefinition` de ponta a ponta: guard opcional →
 * passos em sequência → log resiliente → exit code honesto. Nunca lança por
 * falha de PASSO — qualquer falha inesperada de um passo (exceção síncrona
 * de `execStep`, não só um exit code ≠ 0) é capturada e tratada como falha
 * desse passo, nunca propagada pra fora (a run inteira tem que terminar e
 * reportar, mesmo quando um passo individual quebra de um jeito
 * imprevisto). **Exceção, de propósito (#7736):** lança IMEDIATAMENTE, antes
 * de qualquer passo, se rodar sob `node:test` (`NODE_TEST_CONTEXT` definido)
 * sem `opts.syncCode` injetado — isso é erro de TESTE (call site que
 * esqueceu de injetar), não falha de produção; nunca dispara fora de
 * `node --test`. Ver o guard logo no início do corpo da função.
 */
export function runScheduledTask(
  def: ScheduledTaskDefinition,
  opts: RunScheduledTaskOptions = {},
): ScheduledTaskRunResult {
  const rootDir = resolve(opts.rootDir ?? process.cwd());
  const now = opts.now ?? (() => new Date());
  const execStep = opts.execStep ?? execTsxStep;
  const appendLog = opts.appendLog ?? defaultAppendLog;

  // #7736 — guard mecânico contra a classe inteira do defeito, não só a
  // ocorrência atual. `NODE_TEST_CONTEXT` é setado pelo PRÓPRIO `node:test`
  // (não uma convenção deste repo, ao contrário de `NODE_ENV` — que este
  // projeto não define em teste) em todo processo rodando sob `node --test`,
  // main thread ou worker. Sem `opts.syncCode` injetado nesse contexto, o
  // default seria o `syncCode()` REAL de `./git-sync.ts` — que roda
  // `checkout`/`fetch`/`merge --ff-only`/`stash` contra `rootDir` — dentro
  // de uma run de teste. Foi exatamente essa lacuna, em 13 call sites de
  // `test/task-runner.test.ts` que não injetavam `syncCode`, que moveu o
  // HEAD do repo durante o `npm test` do CI (#7736: arquivo modificado pela
  // PR lido na versão da base; arquivo adicionado pela PR "não existia").
  // Lançar aqui torna a omissão um erro de teste IMEDIATO (falha alta e
  // óbvia) em vez de um sync silencioso contra o checkout real — nunca
  // dispara em produção, onde `NODE_TEST_CONTEXT` nunca está setado.
  if (!opts.syncCode && process.env.NODE_TEST_CONTEXT) {
    throw new Error(
      "runScheduledTask() chamado sem 'opts.syncCode' enquanto rodava sob node:test " +
        "(NODE_TEST_CONTEXT definido) — sem essa injeção o default seria o syncCode() REAL " +
        "de ./git-sync.ts, rodando checkout/fetch/merge/stash contra rootDir dentro do teste " +
        "(causa raiz do #7736). Injete opts.syncCode (mesmo um no-op) neste call site.",
    );
  }
  const syncCode = opts.syncCode ?? syncCodeFn;

  const logPath = opts.logPathOverride ?? join(rootDir, "data", ...def.logPath.split("/"));
  // Antes de resolver `tmpdir()`: com /tmp na cota, a run e os passos (que
  // herdam o env) passam a usar um diretório em disco (#17453).
  const tmpWarning = opts.tempLogPathOverride ? null : useWritableTmpDir();
  let tempLogPath =
    opts.tempLogPathOverride ?? join(tmpdir(), `diaria-${unitBaseName(def.name)}-${process.pid}-${Date.now()}.log`);

  // O log vive em memória; o arquivo é cópia para os passos (`{tempLogPath}`)
  // e para perícia. Falhar ao gravá-lo nunca derruba a task (#17453).
  let logText = "";
  let tempFileState = "primary" as "primary" | "fallback" | "none";
  const report = (message: string): void => {
    try {
      (opts.reportFailure ?? ((m: string) => console.error(m)))(message);
    } catch {
      // stderr indisponível não muda o resultado da run.
    }
  };
  const appendTemp = (text: string): void => {
    const chunk = text.endsWith("\n") ? text : `${text}\n`;
    logText += chunk;
    if (tempFileState === "none") return;
    try {
      appendFileSync(tempLogPath, chunk, "utf8");
      return;
    } catch (e) {
      report(`[task-runner] ${def.name}: não gravei o log temporário em ${tempLogPath}: ${(e as Error).message}`);
    }
    if (tempFileState === "primary") {
      tempFileState = "fallback";
      // Os passos seguintes também precisam de um diretório que grave.
      const switched = opts.tempLogPathOverride ? null : useWritableTmpDir();
      if (switched) report(`[task-runner] ${def.name}: ${switched}`);
      try {
        const dir = opts.fallbackTmpDirOverride ?? fallbackTmpDir();
        const next = join(dir, basename(tempLogPath));
        mkdirSync(dir, { recursive: true });
        writeFileSync(next, logText, "utf8");
        try {
          if (next !== tempLogPath) rmSync(tempLogPath, { force: true });
        } catch {
          // sobra parcial no diretório cheio: a limpeza de /tmp recolhe.
        }
        tempLogPath = next;
        return;
      } catch (e) {
        report(`[task-runner] ${def.name}: reserva do log temporário também falhou: ${(e as Error).message}`);
      }
    }
    tempFileState = "none";
  };
  if (tmpWarning) {
    report(`[task-runner] ${def.name}: ${tmpWarning}`);
    appendTemp(`AVISO: ${tmpWarning}`);
  }

  // #5639 — task desabilitada via `enabled: false` no registro.
  if (def.enabled === false) {
    appendTemp(`===== ${now().toISOString()} - ${def.description} =====`);
    appendTemp("SKIP: task disabled (enabled: false)");
    appendTemp("===== fim (skip:disabled) =====");
    // Anexa o log temporário ao final (mesmo fluxo de sucesso)
    let logAppendOk = false;
    let lastError: unknown = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        appendLog(logPath, logText);
        logAppendOk = true;
        break;
      } catch (e) {
        lastError = e;
        if (attempt < 3) sleepSync(300 * attempt);
      }
    }
    if (logAppendOk) {
      try { rmSync(tempLogPath, { force: true }); } catch {}
    }
    return { code: 0, steps: [], guardAborted: false, logAppendOk, logPath, tempLogPath: logAppendOk ? "" : tempLogPath };
  }

  appendTemp("");
  appendTemp(`===== ${now().toISOString()} - ${def.description} =====`);

  const steps: StepRunResult[] = [];
  // #13017: saída de cada passo, para classificar falha só de rede no fim.
  const classifiable: ClassifiableStep[] = [];
  let guardAborted = false;
  let failingCode = 0;

  if (def.guard) {
    // `requiredFile` é implicitamente `data/`-relative — MESMA convenção de
    // `def.logPath` logo acima (ver docstring de `ScheduledTaskGuard`).
    const guardPath = join(rootDir, "data", ...def.guard.requiredFile.split("/"));
    if (!existsSync(guardPath)) {
      appendTemp(`AVISO: ${def.guard.abortMessage}`);
      guardAborted = true;
      failingCode = 1;
    }
  }

  if (!guardAborted) {
    // #6431: sync de código antes de executar os passos — mesma disciplina
    // fail-soft do #2686 (Passo 0 de /diaria-edicao). Qualquer falha de sync
    // (offline, divergência, working tree suja) vira warning e a task
    // prossegue com o código local. Nunca bloqueia uma task por falha de sync.
    // O SHA efetivamente usado fica registrado no log da rodada.
    //
    // #6800: o fail-soft original era sem retry — quando o sync falhava
    // (sync_in_progress, stash_failed, etc.), a task prosseguia com código
    // potencialmente defasado e nada retentava até a próxima execução,
    // que frequentemente sofha pelo mesmo motivo. Isso fez com que ~250
    // de ~320 execuções instrumentadas rodassem sem sincronizar, várias
    // com commits_behind=7. O retry com backoff curto (3 tentativas, 2s/5s)
    // cobre o caso comum de contenção de lock (sync_in_progress) sem
    // transformar falha persistente em loop infinita — se todas as
    // tentativas falharem, o warning é gravado e a task segue (fail-soft
    // invariável, #2686). Sempre fail-soft: nenhuma tentativa blocked a task.
    //
    // Review #6844 (P1, confiança alta): a 1ª versão só retentava quando
    // `syncCode()` LANÇAVA exceção — mas `sync_in_progress`/`stash_failed`
    // (os 2 motivos que a issue #6800 cita como causa real dos ~250/320)
    // são valores de RETORNO normais de `syncCode()` (`GitSyncOutcome` é um
    // tipo discriminado por `return`, nunca `throw`, ver git-sync.ts). O
    // `break` incondicional após qualquer retorno sem exceção saía do loop
    // na 1ª tentativa mesmo com outcome de falha — o retry nunca disparava
    // pro cenário que motivou a issue. Corrigido: só considera SUCESSO (e só
    // então `break`) os 3 outcomes terminais de sucesso; qualquer outro
    // outcome (falha, mesmo sem exceção) é tratado como tentativa falha e
    // entra no mesmo backoff.
    // #8719: "synced_stashed" (stash → pull → pop automático) não existe mais
    // — substituído por "synced_stash_preserved" (código sincronizado, stash
    // preservado sem pop automático, decisão do editor 24/09/2026). Ainda
    // conta como SUCESSO de sync aqui: o código FOI atualizado; o stash
    // preservado é assunto de recuperação manual, não motivo pra retentar.
    // #12982: "skipped" é o sync pulado de propósito (run do Neo): não é falha, não retenta.
    const SYNC_SUCCESS_OUTCOMES = new Set<GitSyncOutcome>(["synced", "synced_stash_preserved", "already_up_to_date", "skipped"]);
    let syncResult: GitSyncResult | null = null;
    let syncAttempt = 0;
    const SYNC_MAX_ATTEMPTS = 3;
    const SYNC_BACKOFF_MS = [2000, 5000];
    // #11914: espera pelo dono do lock (ver docstring de SYNC_CONTENTION_POLL_MS).
    const sleep = opts.sleep ?? sleepSync;
    const contentionPollMs = opts.syncContention?.pollMs ?? SYNC_CONTENTION_POLL_MS;
    const contentionMaxWaitMs = opts.syncContention?.maxWaitMs ?? SYNC_CONTENTION_MAX_WAIT_MS;
    let contentionWaitedMs = 0;
    let contentionExhausted = false;
    while (syncAttempt < SYNC_MAX_ATTEMPTS) {
      try {
        const result = syncCode();
        syncResult = result;
        if (SYNC_SUCCESS_OUTCOMES.has(result.outcome)) break;
        if (result.outcome === "sync_in_progress") {
          if (contentionWaitedMs < contentionMaxWaitMs) {
            if (contentionWaitedMs === 0) {
              appendTemp(
                `AVISO: sync-code.ts outcome=sync_in_progress — outro processo está sincronizando este checkout; ` +
                  `aguardando ele terminar (até ${Math.round(contentionMaxWaitMs / 1000)}s, #11914)`,
              );
            }
            const waitMs = contentionPollMs + Math.floor(Math.random() * (contentionPollMs / 3));
            sleep(waitMs);
            contentionWaitedMs += waitMs;
            continue; // espera pelo lock não gasta tentativa de falha
          }
          contentionExhausted = true;
          break; // esperar mais não muda nada: o dono segue com o lock
        }
        appendTemp(
          `AVISO: sync-code.ts outcome=${result.outcome} (tentativa ${syncAttempt + 1}/${SYNC_MAX_ATTEMPTS}) — não é sucesso, retentando`,
        );
      } catch (e) {
        appendTemp(`AVISO: sync-code.ts lançou exceção inesperada (tentativa ${syncAttempt + 1}/${SYNC_MAX_ATTEMPTS}): ${(e as Error).message}`);
      }
      syncAttempt++;
      if (syncAttempt < SYNC_MAX_ATTEMPTS) {
        sleep(SYNC_BACKOFF_MS[syncAttempt - 1] ?? 2000);
      }
    }
    if (contentionWaitedMs > 0 && !contentionExhausted && syncResult && SYNC_SUCCESS_OUTCOMES.has(syncResult.outcome)) {
      appendTemp(`[git-sync] aguardou ${Math.round(contentionWaitedMs / 1000)}s pelo sync concorrente antes de sincronizar (#11914)`);
    }
    if (contentionExhausted) {
      appendTemp(
        `[git-sync] WARN: sync_in_progress esgotado — o lock seguiu com outro processo por ` +
          `${Math.round(contentionWaitedMs / 1000)}s; prosseguindo com código local (#11914)`,
      );
    }
    if (syncResult) {
      appendTemp(`[git-sync] outcome=${syncResult.outcome} up_to_date=${syncResult.up_to_date} commits_behind=${syncResult.commits_behind}`);
      if (syncResult.warnings.length > 0) {
        for (const w of syncResult.warnings) {
          appendTemp(`[git-sync] WARN: ${w}`);
        }
      }
    } else {
      appendTemp(`[git-sync] WARN: sync-code.ts falhou em ${SYNC_MAX_ATTEMPTS} tentativas — prosseguindo com código local (#6800)`);
    }

    for (const step of def.steps) {
      appendTemp(`----- ${step.key} -----`);
      const args = (step.args ?? []).map((a) => (a === "{tempLogPath}" ? tempLogPath : a));
      const scriptAbs = join(rootDir, ...step.script.split("/"));

      let result: StepExecResult;
      try {
        result = execStep(scriptAbs, args, rootDir);
      } catch (e) {
        result = {
          code: 1,
          output: `AVISO: passo '${step.key}' lançou uma exceção inesperada ao rodar: ${(e as Error).message}`,
        };
      }

      appendTemp(result.output);
      steps.push({ key: step.key, code: result.code, bestEffort: !!step.bestEffort });
      classifiable.push({ code: result.code, bestEffort: !!step.bestEffort, output: result.output });

      if (!step.bestEffort && result.code !== 0 && failingCode === 0) {
        failingCode = result.code;
      }
      if (result.code !== 0) {
        try {
          (opts.reportFailure ?? ((m: string) => console.error(m)))(
            formatFailedStepReport(def.name, step.key, result.code, result.output, logPath),
          );
        } catch {
          // stderr indisponível não muda o resultado da run.
        }
      }
    }
  }

  // #13017: falha só de rede vira o código que a unit reagenda
  // (`RestartForceExitStatus=`, ver scripts/lib/transient-network-failure.ts).
  // Guard abortado não é rede (é `data/` sem montar): fica como está.
  if (def.retryOnTransientNetwork && !guardAborted && failingCode !== 0) {
    // "step-declares" (#13098): o script já classificou; o runner só repassa.
    failingCode =
      def.retryOnTransientNetwork === "step-declares"
        ? resolveStepDeclaredExitCode(failingCode, classifiable, def.successExitCodes ?? [])
        : resolveTransientNetworkExitCode(failingCode, classifiable, def.successExitCodes ?? []);
    if (failingCode === TRANSIENT_NETWORK_EXIT_CODE) {
      const msg =
        `[task-runner] ${def.name}: falha só de rede nesta rodada; saindo com ${TRANSIENT_NETWORK_EXIT_CODE} ` +
        `para a unit tentar de novo (#13017)`;
      appendTemp(msg);
      try {
        (opts.reportFailure ?? ((m: string) => console.error(m)))(msg);
      } catch {
        // stderr indisponível não muda o resultado da run.
      }
    }
  }

  const trailer = guardAborted
    ? "guard=skip"
    : steps.length > 0
      ? steps.map((s) => `${s.key}=${s.code}`).join(" ")
      : "noop";
  appendTemp(`===== fim (${trailer}) =====`);

  // Anexa o log temporário (fora de data/) ao log final — ponto 2 da
  // docstring do módulo.
  let logAppendOk = false;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      appendLog(logPath, logText);
      logAppendOk = true;
      break;
    } catch (e) {
      lastError = e;
      if (attempt < 3) sleepSync(300 * attempt);
    }
  }

  if (logAppendOk) {
    try {
      rmSync(tempLogPath, { force: true });
    } catch {
      // best-effort — falha ao limpar o temp não muda o resultado da run.
    }
  } else {
    console.warn(
      `AVISO: falha ao gravar o log final em ${logPath} após 3 tentativas ` +
        `(${(lastError as Error)?.message ?? String(lastError)}). ` +
        (tempFileState === "none" ? `Sem log temporário; segue o log da run:\n${logText}` : `Log temporário preservado em ${tempLogPath}.`),
    );
  }

  // Exit code honesto — ponto 3 da docstring do módulo.
  const code = failingCode !== 0 ? failingCode : logAppendOk ? 0 : 1;

  return { code, steps, guardAborted, logAppendOk, logPath, tempLogPath };
}
