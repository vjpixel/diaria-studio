#!/usr/bin/env node
/**
 * scripts/edicao-agendada/run-scheduled-edicao.ts (#4998, reativação do #2068/#3259;
 * #5611 tornou este runner o núcleo compartilhado das duas vias)
 *
 * Runner MULTIPLATAFORMA da edição diária agendada — toda a lógica de
 * negócio (cálculo de data D+1, guard de idempotência, invocação do
 * `claude`, logging) vive aqui e só aqui. Duas vias invocam este mesmo
 * script, nunca duplicando a lógica:
 *   - Linux/systemd: timer `diaria-edicao-diaria.timer` (ver
 *     `scripts/lib/edicao-systemd-units.ts`) — desabilitado desde #5611
 *     (via ativa voltou a ser o Windows, que depende do navegador/Claude
 *     in Chrome; o par systemd continua no repo pronto pra reativação).
 *   - Windows: wrapper fino `scripts/edicao-agendada/run-scheduled-edicao.ps1`
 *     (Task Scheduler, VIA ATIVA — restaurado no #5611 revertendo parte
 *     do cutover #5115/#5162, mas como wrapper que delega 100% pra este
 *     runner em vez de reimplementar a lógica em PowerShell).
 * Ver docs/scheduled-edicao-setup.md pro estado operacional completo de
 * cada via.
 *
 * Fluxo:
 *   1. Calcula AAMMDD = amanhã em America/Sao_Paulo (`nextEditionDate`).
 *   2. GUARD DE IDEMPOTÊNCIA (novo na reativação 260811, pedido do editor):
 *      se `data/editions/{AAMMDD}/` já existe — a edição já foi iniciada,
 *      manualmente pelo editor ou por uma run anterior desta mesma task —
 *      loga SKIP e sai sem invocar `claude`. Nunca reprocessa/duplica
 *      trabalho; a resumabilidade normal de `/diaria-edicao` (CLAUDE.md,
 *      "Retomar edição interrompida") já cobre o caso de retomar uma run
 *      que ficou pela metade — esse guard é sobre não DISPARAR de novo
 *      quando não há motivo.
 *   3. Senão, sincroniza o código UMA vez e roda UM `claude --print` POR
 *      STAGE (`STAGE_PLAN`, #5738) — `/diaria-1-pesquisa`,
 *      `/diaria-2-escrita`, `/diaria-3-imagens`, `/diaria-4-revisao`.
 *      Cada spawn é uma sessão nova, portanto contexto limpo: é o efeito
 *      de um `/clear` entre stages, que a própria sessão não consegue
 *      produzir em si mesma. Stage concluído (sentinela em disco) nem
 *      chega a spawnar. Falha em um stage interrompe o laço e o log
 *      registra QUAL stage falhou.
 *   4. Loga resultado em data/overnight-schedule.log (linha simples,
 *      compartilhado com o runner Windows) e data/run-log.jsonl (via
 *      scripts/log-event.ts, agent="scheduled-edicao").
 *
 * BACKEND (#17784): só Claude. `agy` pedido (`DIARIA_EDITION_BACKEND` ou
 * `edition_backend`) é recusado com `FAIL` no schedule log: o `agy` é backup,
 * rodado à mão pelo editor (#17579).
 *
 * GUARD DE PUBLICAÇÃO: este script prepara conteúdo (Stages 0-3) e
 * pré-renderiza o Stage 4, mas NÃO dispatcha nenhum canal — publicação
 * requer ação explícita do editor (/diaria-5-publicacao). Desde #5738 essa
 * garantia é ESTRUTURAL: os Stages 5/6 não estão em `STAGE_PLAN` e nunca
 * são invocados, em vez de depender de um `--skip` respeitado lá dentro.
 *
 * @see scripts/edicao-agendada/setup-edicao-schedule-systemd.ts (gera os units que invocam este script)
 * @see docs/scheduled-edicao-setup.md
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, refuseDryRun } from "../lib/cli-args.ts";
import { nextEditionDate } from "../lib/next-edition-date.ts";
import { resolveClaudeBin } from "../lib/resolve-claude-bin.ts";
import { assertSentinel } from "../lib/pipeline-state.ts";
import { resolveEditionDir } from "../lib/find-current-edition.ts";
import { BACKEND_ENV, resolveEditionBackend, type EditionBackend } from "../lib/agy-stage-exec.ts";
import { STAGE_PLAN as STAGE_PLAN_IMPL, runEditionStages } from "../lib/edition-stage-runner.ts";
import { EDICAO_TIMEOUT_START_SEC } from "../lib/edicao-systemd-units.ts";
import { runTsx } from "../lib/run-tsx.ts";
import {
  EXIT_WORKSPACE_UNTRUSTED,
  checkWorkspaceTrust,
  stderrSaysWorkspaceUntrusted,
  type WorkspaceTrustResult,
} from "../lib/claude-workspace-trust.ts";
import {
  EXIT_AUTH_NOT_SUBSCRIPTION,
  authBlocksScheduledEdicao,
  checkClaudeAuthMethod,
  collectClaudeAuthEvidence,
  formatClaudeAuthEvidence,
  type ClaudeAuthResult,
} from "../lib/claude-auth-method.ts";
import { handleClaudeSignInStderr } from "../lib/claude-login-expiry.ts";
import { loadProjectEnvForCli } from "../lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

/**
 * `STAGE_PLAN` e `HEADLESS_FLAGS` mudaram de casa no #5744.
 *
 * O laço "uma sessão por stage" nasceu aqui (#5738) e passou a ser necessário
 * também no caminho INTERATIVO (`/diaria-edicao`). Duas cópias do mesmo laço
 * divergem na primeira mudança — e a segunda cópia é sempre a que esquece o
 * `--no-gates`, o guard de sentinela ou o `resolveEditionDir`. Então o laço,
 * o plano e as flags moram em `lib/edition-stage-runner.ts` e este runner os
 * consome. Re-exportados para não quebrar quem importava daqui.
 */
export { STAGE_PLAN, HEADLESS_FLAGS } from "../lib/edition-stage-runner.ts";

/**
 * Vars de auth da API que, se presentes no ambiente, o CLI `claude` PREFERE
 * sobre o login claude.ai — e que precisam sair antes do spawn (#5608).
 *
 * O unit systemd faz `EnvironmentFile=-.env` (#5114: credenciais do `.env` no
 * ambiente; o `${CLARICE_API_KEY}` estático do `.mcp.json` resolve daí — o
 * `headersHelper` do #11251 só roda em pasta com trust aceito, que um
 * `claude -p` headless não ganha sozinho, então aqui o estático é quem
 * autentica: não remover nem um nem outro), e o `.env` deste repo tem
 * `ANTHROPIC_API_KEY` legitimamente — `geo-citation-monitor.ts` e
 * `audit-context-tokens.ts` consomem a API direto. O efeito colateral é que a
 * edição agendada herdava a key e o CLI trocava a assinatura por uma conta
 * pay-per-token, com duas consequências fatais, ambas vistas ao vivo em
 * 17/08/2026 na edição 260818:
 *
 *   1. `Credit balance is too low` — a rodada morre com exit 1.
 *   2. `claude.ai connectors are disabled because ANTHROPIC_API_KEY or another
 *      auth source is set and takes precedence over your claude.ai login` —
 *      Beehiiv e Gmail são conectores nativos e o Stage 0 depende dos dois,
 *      então mesmo COM crédito a rodada bateria no fail-fast do #738.
 *
 * O filtro fica aqui, e não no gerador de unit (`edicao-systemd-units.ts`),
 * de propósito: vale pra qualquer caminho de invocação — unit systemd, `npx
 * tsx` à mão, ou um agendador futuro — e é testável sem ler arquivo de unit.
 * `CLAUDE_CODE_OAUTH_TOKEN` **não** entra na lista: esse É o login claude.ai,
 * removê-lo desautenticaria a sessão em vez de consertá-la.
 *
 * **A lista é enumerada, não exaustiva** (achado do review do PR #5609). A
 * própria mensagem do CLI diz "ANTHROPIC_API_KEY **or another auth source**",
 * e a superfície de auth do Claude Code inclui outras vars que roteiam pra
 * um provider diferente do login. As 5 primeiras abaixo cobrem o incidente
 * observado (as 2 de key) mais a base URL (#6714) e o roteamento
 * Bedrock/Vertex; as 3 seguintes (#5791) cobrem identidade de sessão pai —
 * nenhuma delas aparece em `.env.example` hoje, então remover é no-op no
 * ambiente atual e blindagem pra quando alguma entrar no `.env` por outro
 * motivo. `ANTHROPIC_BASE_URL` ficou de FORA na versão original (#5609): não
 * autentica sozinha, e um proxy legítimo configurado no futuro seria quebrado
 * em silêncio por um filtro que ninguém lembraria de estar aqui. O #6714
 * reverte: o par `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` apontando pra
 * gateway de terceiro (OpenRouter — chamadas de Sonnet a preço cheio no log
 * do gateway, 29/08/2026) produz exatamente o shadowing que a lista existe
 * pra impedir, e filtrar só a AUTH_TOKEN não basta — com ela removida, a
 * BASE_URL residual faria o CLI enviar o login claude.ai pro host de
 * terceiro. O risco do proxy legítimo é aceito; se um dia existir, o
 * conserto é REMOVER a var desta lista — com o motivo.
 */
export const CLAUDE_CLI_STRIPPED_ENV_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  // #6714 — não autentica sozinha (exclusão original do #5609), mas em par
  // com ANTHROPIC_AUTH_TOKEN apontando pra gateway de terceiro roteia a
  // sessão inteira pro gateway e desabilita os conectores claude.ai. Ver
  // comentário do docstring acima e regra #5608 no CLAUDE.md.
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  // #5791 — hipótese, não causa raiz confirmada. Achado ao vivo 260821: um
  // `execFileSync` de `claude --print` DENTRO de uma sessão Claude Code já
  // ativa (ex: `/diaria-edicao` rodando `run-edition-stages.ts` a partir do
  // Bash tool da própria sessão) saiu com exit 0 em 62s sem escrever nenhum
  // output; o MESMO comando rodado manualmente num shell puro (sem sessão
  // pai) completou normal em ~13min. As 3 vars abaixo identificam a sessão
  // PAI e nunca foram filtradas — um `claude --print` filho as herdando pode
  // se comportar como se estivesse aninhado na sessão pai (que já teria
  // encerrado seu turno) em vez de abrir uma sessão nova e independente,
  // batendo com um exit rápido e silencioso. Não confirmado via repro
  // controlado (child_process spawnado por automação de navegador não é o
  // mesmo caminho do Bash tool nativo da sessão) — é defensivo: um filho que
  // pede `--no-session-persistence` não deveria herdar identidade de sessão
  // de qualquer forma, então a filtragem é correta mesmo se não for a causa.
  // Se o bug se repetir depois deste fix, é sinal de que a hipótese está
  // errada — não reabrir a filtragem, procurar em outro lugar.
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDECODE",
] as const;

/** Exit da recusa do backend `agy` (#17784). */
export const EXIT_BACKEND_NOT_SUPPORTED = 2;

/** Cópia do ambiente sem as vars acima. Não muta o `process.env` do runner —
 * só o filho vê o ambiente filtrado (outros passos do mesmo processo, se
 * existirem no futuro, continuam enxergando a key). */
export function claudeCliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of CLAUDE_CLI_STRIPPED_ENV_VARS) delete copy[key];
  return copy;
}

function nowIso(): string {
  return new Date().toISOString();
}

function writeScheduleLog(dataDir: string, message: string): void {
  const logFile = join(dataDir, "overnight-schedule.log");
  if (!existsSync(dataDir)) {
    console.warn(`data/ não encontrado. Log de schedule não gravado. Mensagem: ${message}`);
    return;
  }
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(logFile, `${nowIso()} | ${message}\n`, "utf8");
  } catch (e) {
    console.warn(`writeScheduleLog: falha ao gravar em ${logFile} — ${(e as Error).message}`);
  }
}

function writeRunLog(
  repoRootAbs: string,
  dataDir: string,
  aammdd: string,
  level: "info" | "warn" | "error",
  message: string,
  details: string = "{}",
): void {
  if (!existsSync(dataDir)) return;
  const scriptPath = resolve(repoRootAbs, "scripts/log-event.ts");
  // Guard existsSync antes do spawn (não só try/catch em volta): sem isso,
  // um repoRootAbs sem scripts/log-event.ts (repo incompleto/de teste)
  // ainda tenta spawnar `node --import tsx <path-inexistente>`, que imprime
  // um stack trace feio no stderr HERDADO (runTsx stdout:"ignore" só
  // silencia stdout) antes de lançar — engolido do mesmo jeito, mas com
  // ruído evitável.
  if (!existsSync(scriptPath)) return;
  try {
    runTsx(
      scriptPath,
      ["--edition", aammdd, "--agent", "scheduled-edicao", "--level", level, "--message", message, "--details", details],
      { cwd: repoRootAbs, stdout: "ignore" },
    );
  } catch {
    // Log de run-log falhou — não propagar; já temos o schedule log.
  }
}

function log(
  repoRootAbs: string,
  dataDir: string,
  aammdd: string,
  scheduleMsg: string,
  level: "info" | "warn" | "error",
  runMsg: string,
  details: string = "{}",
): void {
  writeScheduleLog(dataDir, scheduleMsg);
  writeRunLog(repoRootAbs, dataDir, aammdd, level, runMsg, details);
}

/**
 * `execFileSync` com o mesmo contrato (devolve stdout no sucesso; lança com
 * `status`/`signal`/`stdout`/`stderr` no exit ≠ 0, timeout ou erro de spawn),
 * mas que entrega o STDERR a `onStderr` em todo caso (#14435). O
 * `execFileSync` com `stdio` explícito descarta o stderr no caminho feliz, e
 * é ali que o CLI imprime o aviso de fim do login. `onStderr` que lança não
 * muda o resultado.
 */
export function createStderrCapturingExecFileSync(onStderr: (stderr: string) => void): typeof execFileSync {
  return ((file: string, args?: readonly string[], options?: Parameters<typeof spawnSync>[2]) => {
    const r = spawnSync(file, args ?? [], { ...options, windowsHide: true });
    const stderr = r.stderr == null ? "" : String(r.stderr);
    try {
      onStderr(stderr);
    } catch { /* captura é best-effort */ }
    if (r.error || r.status !== 0) {
      const err = (r.error ?? new Error(`Command failed: ${file}${stderr ? `\n${stderr}` : ""}`)) as Error & Record<string, unknown>;
      err.status = r.status;
      err.signal = r.signal;
      err.stdout = r.stdout;
      err.stderr = r.stderr;
      err.output = r.output;
      err.pid = r.pid;
      throw err;
    }
    return r.stdout;
  }) as typeof execFileSync;
}

/**
 * Defesa depois da run (#11383, #14454): o CLI disse no stderr de algum stage
 * (sucesso ou falha) ou no tail de falha que ignorou a allowlist.
 */
export function workspaceUntrustedAfterRun(stageStderr: readonly string[], failureTail: string): boolean {
  return stderrSaysWorkspaceUntrusted([...stageStderr, failureTail].join("\n"));
}

/**
 * `aammddOverride` é injetável (default = `nextEditionDate()` real) — mesmo
 * padrão de `exec`/`execFn` injetável usado no resto do repo — para permitir
 * testar o guard de idempotência sem depender da data real do sistema.
 */
export function main(
  repoRootAbs: string,
  // Ausente (produção), cada stage roda pelo `createStderrCapturingExecFileSync`
  // pra o stderr do `claude -p` chegar ao detector do aviso de login (#14435).
  execFn?: typeof execFileSync,
  aammddOverride?: string,
  // Injetável pelo mesmo motivo que `execFn` (#5549): sem isto, os testes que
  // exercitam o caminho de invocação passariam a depender de existir um
  // `claude` de VERDADE no host — o CI (ubuntu-latest, sem o CLI instalado)
  // quebraria, e na máquina do editor passaria por acidente. Justamente a
  // divergência de ambiente que este módulo existe pra blindar.
  resolveClaudeBinFn: typeof resolveClaudeBin = resolveClaudeBin,
  // Injetável pelo mesmo motivo que `execFn` (#5738): permite testar o laço
  // resumível — "stage 2 já concluído, pula direto pro 3" — sem montar uma
  // árvore de sentinelas em disco a cada caso de teste. `assertSentinel` e não
  // `sentinelExists` desde o #5744: sentinela órfã (output apagado) não conta
  // como stage concluído.
  assertSentinelFn: typeof assertSentinel = assertSentinel,
  // Preflight de confiança do workspace (#11383). Injetável: o default lê o
  // `~/.claude.json` real (HOME/CLAUDE_CONFIG_DIR do processo).
  checkTrustFn: (repoRootAbs: string) => WorkspaceTrustResult = (root) => checkWorkspaceTrust(root, { env: process.env }),
  // Preflight de método de auth do CLI (#11887). Injetável; o default roda
  // `claude auth status` no binário resolvido — nos testes ele é um caminho
  // fake, a sondagem dá ENOENT e vira `unknown` (só aviso, nunca bloqueia).
  checkAuthFn: (claudeBin: string, env: NodeJS.ProcessEnv) => ClaudeAuthResult = (bin, env) => checkClaudeAuthMethod(bin, env),
  // Aviso de fim do login no stderr do `claude -p` (#14435). Injetável: o
  // default grava warn no run-log e abre/reusa a issue de alarme via `gh`.
  signInStderrFn?: (stderr: string, aammdd: string) => string | null,
): number {
  const dataDir = join(repoRootAbs, "data");
  // #18177: a unit systemd mata o processo neste instante (TimeoutStartSec).
  const deadlineMs = Date.now() + EDICAO_TIMEOUT_START_SEC * 1000;
  const stageStderr: string[] = [];
  const effectiveExecFn = execFn ?? createStderrCapturingExecFileSync((s) => stageStderr.push(s));
  const aammdd = aammddOverride ?? nextEditionDate();
  const pid = process.pid;

  log(
      repoRootAbs,
    dataDir,
      aammdd,
    `START edition=${aammdd} pid=${pid}`,
    "info",
    "scheduled-edicao: início",
    `{"edition":"${aammdd}","trigger":"systemd-timer"}`,
  );

  // -------------------------------------------------------------------
  // Guard de idempotência (#4998): não disparar se a edição já existe.
  // -------------------------------------------------------------------
  // Layout flat legado E nested (`{AAMM}/{AAMMDD}`, #3025/#3530) — o guard
  // antigo só olhava o flat, o que era inofensivo enquanto ele apenas
  // respondia "existe?". Agora este mesmo path resolve SENTINELAS: no layout
  // nested, um path flat faria `sentinelExists` retornar false para todos os
  // stages, e a retomada re-rodaria trabalho já concluído em silêncio.
  const editionDir = resolveEditionDir(join(dataDir, "editions"), aammdd);
  // O guard mudou de PERGUNTA no #5738, e a diferença importa.
  //
  // Antes: "o diretório da edição existe?" → SKIP. Isso funcionava enquanto
  // uma invocação era tudo-ou-nada. Com um spawn por stage, passou a ser um
  // bug: o Stage 1 cria o diretório assim que começa, então QUALQUER
  // reinvocação (retry após falha no meio do laço, segunda passada da task)
  // batia aqui e saía — a retomada por sentinela nunca era alcançada, e o
  // laço só pulava stages dentro de um mesmo processo, onde nunca há
  // sentinela pré-existente. O mecanismo inteiro era letra morta.
  //
  // Agora: "todos os stages do plano já concluíram?" → SKIP. É a mesma
  // intenção declarada no #4998 ("não DISPARAR quando não há motivo"),
  // só que respondida com precisão: sabemos exatamente o que falta, em vez
  // de inferir a partir da existência de um diretório. Edição pela metade
  // é retomada de onde parou; edição completa não gasta uma sessão para
  // constatar que não há o que fazer.
  const pendingStages = STAGE_PLAN_IMPL.filter(({ stage }) => !assertSentinelFn(editionDir, stage).ok);
  if (existsSync(editionDir) && pendingStages.length === 0) {
    log(
      repoRootAbs,
      dataDir,
      aammdd,
      `SKIP  edition=${aammdd} reason=already-complete end=${nowIso()}`,
      "info",
      "scheduled-edicao: pulado (todos os stages do plano já concluídos)",
      `{"edition":"${aammdd}","reason":"already-complete"}`,
    );
    console.log(`[${nowIso()}] SKIP — todos os stages de STAGE_PLAN já têm sentinela. Nada a fazer.`);
    return 0;
  }
  if (existsSync(editionDir)) {
    console.log(
      `[${nowIso()}] Edição já iniciada — retomando nos stages pendentes: ${pendingStages
        .map((p: { stage: number }) => p.stage)
        .join(", ")}`,
    );
  }

  // -------------------------------------------------------------------
  // Preflight de confiança do workspace (#11383), antes de qualquer spawn.
  //
  // `claude -p` não mostra o diálogo de confiança: sem
  // `hasTrustDialogAccepted` em `~/.claude.json`, a allowlist de
  // `.claude/settings.json` é ignorada inteira e cada stage morre em
  // negações, sem sinal além de uma linha no stderr. `~/.claude.json`
  // ilegível conta como não confiado (nunca fail-soft aqui).
  // -------------------------------------------------------------------
  let trust: WorkspaceTrustResult;
  try {
    trust = checkTrustFn(repoRootAbs);
  } catch (e) {
    trust = { status: "unreadable", configPath: "?", message: `confiança do workspace: erro no preflight (${(e as Error).message})` };
  }
  if (trust.status !== "trusted") {
    console.error(`[${nowIso()}] ${trust.message}`);
    log(
      repoRootAbs,
      dataDir,
      aammdd,
      `FAIL  edition=${aammdd} reason=workspace-${trust.status} exit=${EXIT_WORKSPACE_UNTRUSTED} end=${nowIso()} detail=${trust.message}`,
      "error",
      `scheduled-edicao: workspace sem confiança (${trust.status}) — nenhum stage disparado`,
      JSON.stringify({ edition: aammdd, exit_code: EXIT_WORKSPACE_UNTRUSTED, reason: `workspace-${trust.status}`, config_path: trust.configPath }),
    );
    return EXIT_WORKSPACE_UNTRUSTED;
  }

  // -------------------------------------------------------------------
  // Preflight de auth do CLI (#11887), com o MESMO ambiente que os stages
  // recebem (`claudeCliEnv`). Fora da assinatura claude.ai (#5608) nenhum
  // stage sobe. Rótulo de authMethod DESCONHECIDO (rename possível do CLI)
  // só alerta aqui: parar a edição do dia custa mais que a sessão a
  // verificar; a cadeia noturna segue estrita (`authBlocksRun`).
  // Binário não resolvido: pula o preflight, e o runner falha
  // adiante com a mensagem legível de sempre.
  // -------------------------------------------------------------------
  let authBin: string | null = null;
  try {
    authBin = resolveClaudeBinFn();
  } catch {
    authBin = null;
  }
  if (authBin) {
    const childEnv = claudeCliEnv(process.env);
    let auth: ClaudeAuthResult;
    try {
      auth = checkAuthFn(authBin, childEnv);
    } catch (e) {
      auth = { status: "unknown", fields: {}, message: `auth do CLI NÃO VERIFICÁVEL — erro no preflight (${(e as Error).message}) (#11887)` };
    }
    if (authBlocksScheduledEdicao(auth)) {
      let evidence = "";
      try {
        evidence = formatClaudeAuthEvidence(collectClaudeAuthEvidence({ env: process.env, repoRootAbs }));
      } catch (e) {
        evidence = `evidência de auth indisponível (${(e as Error).message})`;
      }
      console.error(`[${nowIso()}] ${auth.message}`);
      console.error(`[${nowIso()}] ${evidence}`);
      log(
        repoRootAbs,
        dataDir,
        aammdd,
        `FAIL  edition=${aammdd} reason=auth-${auth.status} exit=${EXIT_AUTH_NOT_SUBSCRIPTION} end=${nowIso()} detail=${auth.message} ${evidence}`,
        "error",
        `scheduled-edicao: CLI fora da assinatura claude.ai (${auth.status}) — nenhum stage disparado`,
        JSON.stringify({ edition: aammdd, exit_code: EXIT_AUTH_NOT_SUBSCRIPTION, reason: `auth-${auth.status}`, auth: auth.fields }),
      );
      return EXIT_AUTH_NOT_SUBSCRIPTION;
    }
    if (auth.status === "unknown") console.warn(`[${nowIso()}] AVISO: ${auth.message}`);
    if (auth.unrecognizedAuthMethod) {
      console.warn(`[${nowIso()}] AVISO: ${auth.message} — edição segue (rótulo desconhecido só alerta)`);
      log(
        repoRootAbs,
        dataDir,
        aammdd,
        `WARN  edition=${aammdd} reason=auth-unrecognized-method detail=${auth.message}`,
        "warn",
        `scheduled-edicao: authMethod desconhecido (${auth.fields.authMethod ?? "?"}) — edição segue, conferir o rótulo`,
        JSON.stringify({ edition: aammdd, reason: "auth-unrecognized-method", auth: auth.fields }),
      );
    }
  }

  // -------------------------------------------------------------------
  // Sync de código UMA vez, antes do laço (#5738).
  //
  // CLAUDE.md manda sincronizar "só no início, nunca mid-edição". Com uma
  // sessão por stage, deixar cada skill sincronizar por conta própria
  // violaria isso 4 vezes — e pior, com o pipeline já em andamento. Fail-soft
  // invariável, igual ao Passo 0 de `/diaria-edicao`: qualquer falha de sync
  // vira warning e a edição segue.
  // -------------------------------------------------------------------
  const syncScript = resolve(repoRootAbs, "scripts/sync-code.ts");
  if (existsSync(syncScript)) {
    try {
      runTsx(syncScript, [], { cwd: repoRootAbs, stdout: "ignore" });
    } catch (e) {
      console.warn(`[${nowIso()}] sync-code falhou (fail-soft, edição segue): ${(e as Error).message}`);
      log(
        repoRootAbs,
        dataDir,
        aammdd,
        `WARN  edition=${aammdd} sync-code falhou: ${(e as Error).message}`,
        "warn",
        "scheduled-edicao: sync-code falhou (fail-soft, edição segue)",
        `{"edition":"${aammdd}"}`,
      );
    }
  }

  // -------------------------------------------------------------------
  // Backend (#17784): depois do sync, para ler a config atual. `agy` é
  // recusado em vez de trocado por Claude em silêncio. Valor inválido ou
  // config ilegível não pedem `agy`: avisam e a edição segue no Claude.
  // -------------------------------------------------------------------
  let backend: EditionBackend = "claude";
  try {
    backend = resolveEditionBackend(undefined, process.env, () =>
      JSON.parse(readFileSync(join(repoRootAbs, "platform.config.json"), "utf8")),
    );
  } catch (e) {
    const warning = `backend não resolvido, seguindo no claude: ${(e as Error).message}`;
    console.warn(`[${nowIso()}] AVISO: ${warning}`);
    log(repoRootAbs, dataDir, aammdd, `WARN  edition=${aammdd} reason=backend-invalido ${warning}`, "warn", `scheduled-edicao: ${warning}`, `{"edition":"${aammdd}"}`);
  }
  if (backend === "agy") {
    const message =
      `backend agy não é aceito na edição agendada (é backup, rodado à mão pelo editor): tire ${BACKEND_ENV}=agy do ambiente ou do .env ` +
      `e "edition_backend" do platform.config.json. Nenhum stage disparado.`;
    console.error(`[${nowIso()}] ERRO: ${message}`);
    log(
      repoRootAbs,
      dataDir,
      aammdd,
      `FAIL  edition=${aammdd} reason=backend-agy exit=${EXIT_BACKEND_NOT_SUPPORTED} end=${nowIso()} detail=${message}`,
      "error",
      `scheduled-edicao: ${message}`,
      `{"edition":"${aammdd}","exit_code":${EXIT_BACKEND_NOT_SUPPORTED},"reason":"backend-agy"}`,
    );
    return EXIT_BACKEND_NOT_SUPPORTED;
  }

  // -------------------------------------------------------------------
  // UM SPAWN POR STAGE — laço compartilhado em `lib/edition-stage-runner.ts`
  // (#5738 criou, #5744 extraiu para o caminho interativo reusar).
  // try/catch em volta (achado P3 do review da PR #5753): `assertNoPublishStage`
  // lança, e hoje isso é inalcançável pelos dois callers — mas se um dia for
  // alcançado, uma exceção crua aqui pularia todo o `log()` estruturado abaixo.
  // O operador veria um stack trace no journal do systemd e nenhuma linha
  // `FAIL edition=... stage=...` no schedule log, que é justamente onde ele
  // procura.
  let runResult: ReturnType<typeof runEditionStages>;
  try {
    runResult = runEditionStages({
      aammdd,
      editionDir,
      repoRootAbs,
      resolveClaudeBin: resolveClaudeBinFn,
      // #17784: etapas e scripts filhos leem o mesmo backend.
      env: { ...claudeCliEnv(process.env), [BACKEND_ENV]: "claude" },
      plan: STAGE_PLAN_IMPL,
      execFn: effectiveExecFn,
      deadlineMs,
      assertSentinelFn,
      onProgress: (m) => console.log(`[${nowIso()}] ${m}`),
    });
  } catch (e) {
    runResult = {
      outcomes: [],
      exitCode: 1,
      failedStage: null,
      mcpPermissionWarnings: [],
    };
    console.error(`[${nowIso()}] erro de configuração do plano de stages: ${(e as Error).message}`);
    runResult.outcomes.push({
      stage: -1,
      skill: "(plano)",
      status: "failed",
      exitCode: 1,
      durationMs: 0,
      failureTail: (e as Error).message,
    });
  }
  // #17769: não muda o exit; sem a linha no schedule log o aviso some.
  for (const warning of runResult.dotenvWarnings ?? []) {
    writeScheduleLog(dataDir, `WARN  edition=${aammdd} reason=dotenv-nao-carregado ${warning}`);
  }
  const failedStage = runResult.failedStage;
  const tail = runResult.outcomes.find((o) => o.status === "failed")?.failureTail ?? "";
  // Aviso de fim do login (#14435): stderr de todos os stages (sucesso
  // incluído, pela captura acima) + o tail de falha, que é o que chega quando
  // o `execFn` é injetado.
  const signInLine = (signInStderrFn ?? ((stderr: string, edition: string) =>
    handleClaudeSignInStderr(stderr, {
      repoRootAbs,
      logWarn: (message, details) => writeRunLog(repoRootAbs, dataDir, edition, "warn", message, JSON.stringify(details)),
    })))([...stageStderr, tail].join("\n"), aammdd);
  if (signInLine) {
    writeScheduleLog(dataDir, `WARN  edition=${aammdd} reason=claude-sign-in-ending ${signInLine}`);
    console.error(`[${nowIso()}] ${signInLine}`);
  }
  // Defesa depois da run (#11383): o CLI anunciou no stderr que ignorou a
  // allowlist. Lê o stderr de TODOS os stages (o de sucesso também, pela
  // captura de `createStderrCapturingExecFileSync`, #14454) mais o tail de
  // falha, que é o que chega quando o `execFn` é injetado. Em qualquer exit,
  // como a cadeia noturna: um stage que saiu 0 sem permissões também rodou
  // sem a allowlist. O preflight acima é a defesa principal.
  const untrustedByStderr = workspaceUntrustedAfterRun(stageStderr, tail);
  if (untrustedByStderr) {
    console.error(`[${nowIso()}] o CLI avisou que o workspace não é confiado (allowlist ignorada) — aceitar o diálogo de confiança em ${repoRootAbs} (#11383)`);
  }
  const exitCode = untrustedByStderr ? EXIT_WORKSPACE_UNTRUSTED : runResult.exitCode;

  const runEnd = nowIso();
  if (exitCode === 0) {
    log(
      repoRootAbs,
      dataDir,
      aammdd,
      `OK    edition=${aammdd} exit=0 end=${runEnd}`,
      "info",
      "scheduled-edicao: concluído",
      `{"edition":"${aammdd}","exit_code":0}`,
    );
  } else {
    // `stage=` no log: sem ele, uma falha no Stage 3 e uma no Stage 1 ficam
    // indistinguíveis na linha de schedule — e com 4 spawns em vez de 1, saber
    // ONDE parou é a diferença entre retomar e reprocessar tudo.
    log(
      repoRootAbs,
      dataDir,
      aammdd,
      `FAIL  edition=${aammdd} stage=${failedStage ?? "?"}${untrustedByStderr ? " reason=workspace-untrusted-stderr" : ""} exit=${exitCode} end=${runEnd} tail=${tail}`,
      "error",
      `scheduled-edicao: falha no stage ${failedStage ?? "?"} (exit ${exitCode})`,
      `{"edition":"${aammdd}","exit_code":${exitCode},"failed_stage":${failedStage ?? "null"}}`,
    );
  }

  return exitCode;
}

/** Entrada de CLI. Exportada para o shim do caminho antigo
 * (`scripts/overnight/run-scheduled-edicao.ts`, #14121) rodar o mesmo
 * fluxo; a raiz do repo sai DESTE arquivo, não do shim. */
export function runCli(): never {
  const repoRootAbs = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  process.exit(main(repoRootAbs));
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "edicao-agendada/run-scheduled-edicao.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) runCli();
