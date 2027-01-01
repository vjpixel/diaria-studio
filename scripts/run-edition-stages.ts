#!/usr/bin/env node
/**
 * scripts/run-edition-stages.ts (#5744)
 *
 * CLI do laço "uma sessão `claude` por stage" (`scripts/lib/edition-stage-runner.ts`).
 *
 * **Para que serve, e por que não é o runner agendado.** O #5738 pôs esse
 * laço no caminho AGENDADO. Este CLI existe para o caminho INTERATIVO: a
 * sessão do editor roda `/diaria-edicao`, e o Passo 2 da skill chama este
 * script via `Bash` em vez de executar os Stages 1-3 inline. Cada stage roda
 * num processo `claude` próprio — contexto limpo por construção, que é o
 * efeito de um `/clear` entre stages que a própria sessão não consegue
 * produzir em si mesma.
 *
 * **Por que só até o Stage 3 no uso interativo.** Os Stages 1-3 já eram
 * auto-aprovados em `/diaria-edicao` (`auto_approve = true`, pre-gate mode
 * #1523), então spawná-los headless não custa nenhum gate. O Stage 4
 * (revisão) e o Stage 6 (agendamento) são os dois gates humanos de projeto e
 * precisam rodar NA sessão do editor — a skill passa `--through 3` e segue com
 * o Stage 4 inline.
 *
 * **O runner agendado NÃO passa por aqui.** Ele chama `runEditionStages()`
 * direto da lib, com o `STAGE_PLAN` completo. Este CLI existe só para quem
 * precisa invocar o laço a partir de um shell — hoje, a skill interativa.
 *
 * O ganho está no Stage 4: ele era 581M dos 999M de tokens de entrada da
 * edição 260814 justamente porque herdava o contexto dos stages anteriores.
 * Com 1-3 fora da sessão, ele começa quase limpo — 163M na medição do #5738.
 *
 * **O stdout dos stages nunca volta pra sessão.** Quem garante isso é o
 * descarte do stdout do processo `claude` filho dentro de `runEditionStages`
 * — não o split stderr/stdout daqui, que serve para o `--json` sair
 * parseável (o Bash tool entrega os dois fluxos ao agente de qualquer jeito).
 * Este script imprime só um resumo por stage. Despejar o `--print` inteiro de
 * 3 stages na conversa do editor recriaria exatamente o contexto que o laço
 * existe para evitar — seria possível "implementar" o #5744 e não economizar
 * nada.
 *
 * **`--session-supervised` (#6719).** Repassa `SESSION_SUPERVISED_FLAG` ao
 * Stage 1 spawnado — sinaliza que o EDITOR está presente na sessão-mãe
 * (invocação original de `/diaria-edicao` sem `--no-gates`), distinto de
 * `--no-gates` (que este script sempre passa a todo stage, controlando só o
 * gate INTERNO de cada um). Sem esta flag, `orchestrator-stage-0-preflight.md`
 * § 0-replies (rascunhos do concurso "ache o erro") nunca roda, porque o Stage
 * 1 spawnado não tem como distinguir "headless porque é automação
 * desassistida" de "headless só porque o #5744 isola contexto, com o editor
 * do lado". Ver `scripts/lib/edition-stage-runner.ts`.
 *
 * **`--stage4-pre-gate` (#14034).** Inclui o Stage 4 no plano, mas só o
 * pré-gate (§4a–§4c): o spawn recebe `--pre-gate-only` no lugar de
 * `--no-gates`, grava o resumo e o marcador de `scripts/lib/stage4-pregate.ts`
 * e para antes do gate. A sessão do editor abre já no gate (§4d), lendo o
 * resumo do disco. Sem `--through`, implica `--through 4`; com `--through`
 * menor que 4 é erro (a flag não teria efeito e o editor acharia que o
 * pré-gate rodou). `--through 4` SEM esta flag continua sendo o Stage 4
 * inteiro com `--no-gates` (só o caminho agendado desassistido).
 *
 * **Gerador de imagem (#17260).** Antes do 1º spawn, e de novo no resumo,
 * avisa quando esta máquina não consegue gerar as imagens da Etapa 3 (ou não
 * deu para verificar). Só aviso: não muda o exit code. Pulado com a Etapa 3 já
 * concluída. `--check-image-generators` faz só essa checagem (e a de baixo) e
 * sai 0.
 *
 * **Rodízio do carrossel (#17349).** Nos mesmos momentos, avisa o que falta na
 * máquina para produzir o rodízio (`agy` ou Codex, OpenCV, ffmpeg). Só aviso.
 *
 * Uso:
 *   npx tsx scripts/run-edition-stages.ts --edition AAMMDD [--through N] [--stage4-pre-gate] [--json] [--session-supervised]
 *   npx tsx scripts/run-edition-stages.ts --edition AAMMDD --check-image-generators
 *
 * **Prazo (#18177).** `--deadline-min N` (default 120, o `timeout` de 7200000 ms
 * do `/diaria-edicao`) é quanto tempo quem chama espera desde o início. A
 * repetição de um stage recebe só o que resta, e não acontece com menos de 10 min.
 *
 * **Backend (#17572).** `--backend agy` roda cada stage na skill `-agy` pelo
 * `agy -p` (assinatura do Google). Sem a flag: `DIARIA_EDITION_BACKEND`, depois
 * `platform.config.json` → `edition_backend`, depois `claude`. Depende do porte
 * das skills `-agy` (epic #17569): sem a skill, a etapa para em "skill do agy
 * não existe".
 *
 * **`.env` (#17784).** Só a entrada de CLI (`cliEntry`) o carrega; os processos
 * abertos para `claude`/`agy` recebem o ambiente filtrado.
 *
 * Exit codes: 0 = todos os stages do plano ok/pulados; != 0 = exit code do
 * stage que falhou (o laço para no primeiro erro).
 */

import { execFileSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { parseArgs as parseArgsLib, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { resolveEditionDir } from "./lib/find-current-edition.ts";
import { resolveClaudeBin } from "./lib/resolve-claude-bin.ts";
import { claudeCliEnv } from "./edicao-agendada/run-scheduled-edicao.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { restrictedChildEnv } from "./lib/stage-child-env.ts";
import { intentionalErrorHeadlessWarning } from "./lib/intentional-errors.ts";
import { classifyClaudeAuthStatus, presentAuthEnvNames } from "./lib/claude-auth-method.ts";
import { assertSentinel } from "./lib/pipeline-state.ts";
import { carouselToolsNotice } from "./lib/carousel-rotation-tools.ts";
import {
  checkImageGenerators,
  formatImageGeneratorNotice,
  type ImageGeneratorCheck,
} from "./lib/image-generator-availability.ts";
import {
  AUTH_FAILURE_RE,
  STAGE_PLAN,
  runEditionStages,
  formatStagesSummary,
  type EditionStage,
} from "./lib/edition-stage-runner.ts";
import { agyPreflight, BACKEND_ENV, createAgyStageExec, resolveEditionBackend, type EditionBackend } from "./lib/agy-stage-exec.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AAMMDD_RE = /^\d{6}$/;

/**
 * Stage até onde o CLI vai quando `--through` é omitido.
 *
 * **3, não 4.** O Stage 4 (revisão) carrega um dos dois gates humanos de
 * projeto, e todo stage spawnado por aqui recebe `--no-gates` — o default
 * antigo (4) transformava um comando incompleto num auto-aprovar silencioso
 * do gate de revisão. Quem quer o Stage 4 headless (só o caminho agendado
 * desassistido) passa `--through 4` por escrito.
 */
export const DEFAULT_THROUGH = 3;

/**
 * Corta `STAGE_PLAN` no stage pedido.
 *
 * Um `--through` fora de faixa é ERRO, nunca um corte silencioso: `--through 5`
 * digitado por engano num uso interativo significaria spawnar o Stage 5 com
 * `--no-gates`, e o default do Stage 5 sem `--skip` é dispatchar todos os
 * canais (#1326). `assertNoPublishStage` também barra isso mais adentro —
 * este é o guard que dá a mensagem legível.
 */
export function planThrough(through: number, plan: ReadonlyArray<EditionStage> = STAGE_PLAN): EditionStage[] {
  const max = Math.max(...plan.map((p) => p.stage));
  const min = Math.min(...plan.map((p) => p.stage));
  if (!Number.isInteger(through) || through < min || through > max) {
    throw new Error(
      `--through inválido: ${through}. Aceita ${min}..${max} — os Stages 5 (publicação) e 6 (agendamento) ` +
        `nunca rodam por aqui, exigem ação explícita do editor.`,
    );
  }
  return plan.filter((p) => p.stage <= through);
}

/**
 * #10597: resultado do preflight de auth. `error` bloqueia a rodada antes de
 * spawnar o Stage 1; `warning` só é impresso (o preflight não pode virar uma
 * nova causa de parada quando ele mesmo não conseguiu concluir nada).
 */
export interface AuthPreflightResult {
  error: string | null;
  warning: string | null;
}

/** Valor de `authMethod` que `claude auth status` (JSON é o default da
 * saída) reporta para a assinatura claude.ai — capturado ao vivo em 20/10/2026. */
const SUBSCRIPTION_AUTH_METHOD = "claude.ai";

function loginHint(claudeBin: string): string {
  return `rode \`claude /login\` no CLI (${claudeBin}) e repita — a sessão do app desktop logada não implica o CLI logado`;
}

/**
 * #10597: preflight barato (`claude auth status`, sem custo de tokens) antes de
 * spawnar o Stage 1. Sem isto o editor só descobre `OAuth session expired` 5s
 * depois de iniciar a rodada, e o resumo ainda mostrava o AVISO de erro
 * intencional como se fosse a causa.
 *
 * Bloqueia só quando o CLI diz explicitamente que não há sessão: `loggedIn:
 * false`, ou `auth status` saindo com código != 0. Todo o resto vira aviso:
 * - `authMethod` diferente de `claude.ai` (#5608) e que `classifyClaudeAuthStatus`
 *   não reconhece como assinatura (o `oauth_token` do `setup-token` é aceito,
 *   #15263) — o env já passa por
 *   `claudeCliEnv`, que remove as vars de API; um rótulo inesperado aqui pode
 *   ser só mudança de versão do CLI, e barrar toda edição por isso seria pior.
 * - binário ausente/timeout ou saída não-JSON — o preflight não concluiu.
 *
 * Limite conhecido: token expirado e não-refrescável pode aparecer como
 * `loggedIn: true` (o status lê credencial local). Esse caso é coberto depois
 * da falha por `authFailureHint`.
 */
export function claudeAuthPreflight(
  execFn: typeof execFileSync,
  claudeBin: string,
  env: NodeJS.ProcessEnv,
): AuthPreflightResult {
  let raw: string;
  try {
    // #17784: sem as chaves do `.env` no `claude`. `env` inteiro segue valendo abaixo.
    raw = String(execFn(claudeBin, ["auth", "status"], { encoding: "utf8", env: restrictedChildEnv(env), timeout: 30_000 }));
  } catch (e) {
    const err = e as { status?: number | null; code?: string; message?: string };
    if (typeof err.status === "number" && err.status !== 0) {
      return { error: `CLI do Claude sem sessão autenticada (\`auth status\` saiu ${err.status}) — ${loginHint(claudeBin)}.`, warning: null };
    }
    return {
      error: null,
      warning: `preflight de auth não concluiu (${err.code ?? err.message ?? "erro desconhecido"}) — seguindo sem checar.`,
    };
  }
  let parsed: { loggedIn?: unknown; authMethod?: unknown };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { error: null, warning: "preflight de auth: `claude auth status` não devolveu JSON — seguindo sem checar." };
  }
  if (parsed.loggedIn === false) {
    return { error: `CLI do Claude sem sessão autenticada — ${loginHint(claudeBin)}.`, warning: null };
  }
  if (typeof parsed.authMethod === "string" && parsed.authMethod !== SUBSCRIPTION_AUTH_METHOD) {
    // #15263: `oauth_token` vindo de `CLAUDE_CODE_OAUTH_TOKEN` (`claude
    // setup-token`, o caso do `300`, #14435) é a assinatura. A decisão fica com
    // `classifyClaudeAuthStatus` — a mesma de `diagnose-claude-auth.ts` e dos
    // runners headless —, que só aceita o rótulo sem `ANTHROPIC_AUTH_TOKEN`
    // (gateway, #6714) e com provider firstParty; api_key e afins seguem
    // avisando (#5608).
    if (classifyClaudeAuthStatus(raw, new Set(presentAuthEnvNames(env))).status === "subscription") {
      return { error: null, warning: null };
    }
    return {
      error: null,
      warning:
        `CLI reporta authMethod=${parsed.authMethod}, não a assinatura claude.ai (#5608) — se for API/gateway, ` +
        `remova essa fonte de auth do ambiente (nunca configure uma key) e ${loginHint(claudeBin)}.`,
    };
  }
  return { error: null, warning: null };
}

/**
 * #10597: o caso que o preflight não vê (token expirado com `loggedIn: true`).
 * Quando o stage falhou com a assinatura de auth, devolve a dica acionável
 * para o resumo; `null` caso contrário.
 */
export function authFailureHint(
  outcomes: ReadonlyArray<{ status: string; failureTail?: string; authFailure?: boolean }>,
  claudeBin: string,
): string | null {
  const failed = outcomes.find((o) => o.status === "failed");
  if (!failed || !(failed.authFailure || AUTH_FAILURE_RE.test(failed.failureTail ?? ""))) return null;
  return `o stage falhou por autenticação do CLI, não por conteúdo da edição — ${loginHint(claudeBin)}.`;
}

/** Dependências injetáveis — existem só para `main` ser testável sem tocar
 * o `claude` real nem o disco. Mesmo padrão de `run-scheduled-edicao.ts`. */
export interface MainDeps {
  execFn: typeof execFileSync;
  resolveClaudeBinFn: () => string;
  /** #10597: default roda `claudeAuthPreflight` com o MESMO `execFn` — teste
   * que injeta `execFn` nunca chama o `claude` real. Separado para que testes
   * que contam spawns de stage possam desligá-lo sem filtrar chamadas. */
  authPreflightFn?: (claudeBin: string, env: NodeJS.ProcessEnv) => AuthPreflightResult;
  assertSentinelFn?: typeof import("./lib/pipeline-state.ts").assertSentinel;
  /** #17260: injetável em teste — default roda o preflight de geradores. */
  imageCheckFn?: (opts?: { edition?: string }) => ImageGeneratorCheck;
  /** #17260: injetável em teste. Separado de `assertSentinelFn` para não
   * somar chamadas ao fake do laço de stages. */
  imagesStageDoneFn?: (editionDir: string) => boolean;
  /** #17349: injetável em teste — default confere as ferramentas do rodízio. */
  carouselNoticeFn?: (platformConfig: () => unknown, aammdd: string) => string | null;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  repoRootAbs: string;
}

/** #18177: igual ao `timeout` de 7200000 ms que o `/diaria-edicao` passa ao Bash. */
export const DEFAULT_DEADLINE_MIN = 120;

export function main(
  argv: string[] = process.argv.slice(2),
  deps: Partial<MainDeps> = {},
): number {
  const {
    execFn = execFileSync,
    resolveClaudeBinFn = resolveClaudeBin,
    assertSentinelFn,
    imageCheckFn = checkImageGenerators,
    imagesStageDoneFn = (dir: string) => assertSentinel(dir, 3).ok,
    env = claudeCliEnv(process.env),
    stdout = (l: string) => console.log(l),
    stderr = (l: string) => console.error(l),
    repoRootAbs = ROOT,
    carouselNoticeFn = (config: () => unknown, edition: string) => carouselToolsNotice(config(), edition),
  } = deps;
  const startedMs = Date.now();
  const { values, flags } = parseArgsLib(argv);
  const aammdd = values["edition"];
  if (!aammdd || !AAMMDD_RE.test(aammdd)) {
    stderr(
      "Uso: npx tsx scripts/run-edition-stages.ts --edition AAMMDD [--through N] [--stage4-pre-gate] [--json] [--session-supervised] [--deadline-min N] [--backend claude|agy (agy depende do porte das skills, #17569)]",
    );
    return 2;
  }

  // #17260: Etapa 3 já concluída = nada a avisar (nem vale gastar a sonda).
  // Erro ao ler a sentinela conta como não concluída.
  const imagesStageDone = (dir: string): boolean => {
    try {
      return imagesStageDoneFn(dir);
    } catch {
      return false;
    }
  };
  const imageNotice = (dir: string): string | null => {
    if (imagesStageDone(dir)) return null;
    let check: ImageGeneratorCheck;
    try {
      check = imageCheckFn({ edition: aammdd });
    } catch (e) {
      check = { status: "unverified", reason: (e as Error).message };
    }
    return formatImageGeneratorNotice(check, aammdd);
  };

  // #17349: só aviso; erro da conferência vira texto, nunca exit nem bloqueio.
  const carouselNotice = (): string | null => {
    try {
      return carouselNoticeFn(() => JSON.parse(readFileSync(join(repoRootAbs, "platform.config.json"), "utf8")), aammdd);
    } catch (e) {
      return `AVISO (#17349): ferramentas do rodízio do carrossel não conferidas: ${(e as Error).message}`;
    }
  };

  if (flags.has("check-image-generators")) {
    const dir = resolveEditionDir(join(repoRootAbs, "data", "editions"), aammdd);
    const image = imageNotice(dir);
    const imageLine =
      image ?? (imagesStageDone(dir) ? "Etapa 3 já concluída — geradores de imagem não verificados." : "Geradores de imagem: ok.");
    const carousel = carouselNotice();
    // A skill só repassa a saída que começa com AVISO: avisos vão antes da linha "ok".
    stdout((image ? [imageLine, carousel] : [carousel, imageLine]).filter(Boolean).join("\n"));
    return 0;
  }

  let backend: EditionBackend;
  try {
    if (flags.has("backend")) throw new Error("--backend exige um valor: claude ou agy");
    backend = resolveEditionBackend(values["backend"], env, () =>
      JSON.parse(readFileSync(join(repoRootAbs, "platform.config.json"), "utf8")),
    );
  } catch (e) {
    stderr((e as Error).message);
    return 2;
  }
  const deadlineMin = Number(values["deadline-min"] ?? DEFAULT_DEADLINE_MIN);
  if (flags.has("deadline-min") || !(deadlineMin > 0 && Number.isFinite(deadlineMin))) {
    stderr("--deadline-min exige um número de minutos maior que zero");
    return 2;
  }
  const agy = backend === "agy";
  const stageEnv = { ...env, [BACKEND_ENV]: backend };
  const authPreflightFn =
    deps.authPreflightFn ??
    ((bin: string, e: NodeJS.ProcessEnv) => (agy ? agyPreflight(execFn, e) : claudeAuthPreflight(execFn, bin, e)));
  const resolveBinFn = agy ? () => "agy" : resolveClaudeBinFn;

  const stage4PreGate = flags.has("stage4-pre-gate");
  let plan: EditionStage[];
  try {
    // Default 3, NÃO 4 (achado do review da PR #5753). Rodar este CLI sem
    // `--through` — debug, uso ad hoc — spawnaria o Stage 4 headless com
    // `--no-gates`, auto-aprovando em silêncio o gate humano de revisão, que é
    // um dos dois gates de projeto. O único consumidor real já passa `--through 3`
    // explicitamente; quem quiser o Stage 4 headless pede por escrito.
    // `--through` sem valor (ex: `--through --json`) cai em `flags`, não em
    // `values` — sem este guard o `?:` mascararia a ausência e rodaria o plano
    // default em silêncio, com o usuário achando que restringiu (achado P3 do
    // review da PR #5753).
    if (flags.has("through")) {
      stderr("--through exige um número (1..4). Ex: --through 3");
      return 2;
    }
    // #14034: `--stage4-pre-gate` sem `--through` = até o Stage 4 (pré-gate).
    const through = values["through"] ? parseInt(values["through"], 10) : stage4PreGate ? 4 : DEFAULT_THROUGH;
    if (stage4PreGate && through !== 4) {
      stderr(`--stage4-pre-gate exige --through 4 (recebido ${values["through"]}): é o pré-gate do Stage 4.`);
      return 2;
    }
    plan = planThrough(through);
  } catch (e) {
    stderr((e as Error).message);
    return 2;
  }

  const editionDir = resolveEditionDir(join(repoRootAbs, "data", "editions"), aammdd);

  // #10597: auth do CLI antes de qualquer spawn. Nunca sugerir API key (#5608).
  // `resolveClaudeBin` lança quando não acha binário — antes isso só
  // acontecia dentro do try do runner (falha de stage legível); aqui fora,
  // sem o catch, viraria stack trace.
  let claudeBin: string;
  try {
    claudeBin = resolveBinFn();
  } catch (e) {
    stderr(`ERRO: ${(e as Error).message}`);
    return 1;
  }
  const auth = authPreflightFn(claudeBin, stageEnv);
  if (auth.error) {
    stderr(`ERRO: ${auth.error}`);
    return 1;
  }
  if (auth.warning) stderr(`AVISO: ${auth.warning}`);

  // #17260: antes do 1º spawn, verificado UMA vez (a sonda do Codex pode custar
  // uma chamada); o resumo final repete o mesmo texto.
  const imageWarning = imageNotice(editionDir);
  if (imageWarning) stderr(imageWarning);
  const carouselWarning = carouselNotice();
  if (carouselWarning) stderr(carouselWarning);

  const result = runEditionStages({
    aammdd,
    editionDir,
    repoRootAbs,
    resolveClaudeBin: resolveBinFn,
    env: stageEnv,
    plan,
    // Sem `execFn` injetado, o `agy` roda sob o supervisor que mata a árvore no prazo.
    execFn: agy ? createAgyStageExec(deps.execFn) : execFn,
    sessionSupervised: flags.has("session-supervised"),
    stage4PreGate,
    deadlineMs: startedMs + deadlineMin * 60_000,
    ...(assertSentinelFn ? { assertSentinelFn } : {}),
    // Progresso no stderr deixa o stdout parseável quando `--json` é usado.
    // NÃO é o que protege o contexto da sessão — o Bash tool entrega os dois
    // fluxos ao agente de qualquer forma. A proteção real é o descarte do
    // stdout do processo `claude` filho dentro de `runEditionStages`.
    onProgress: stderr,
  });

  // #8592: aviso (nunca bloqueante) quando o plano alcança o Stage 2 (o
  // stage que escreve `_internal/intentional-error.json`) e a rodada
  // headless termina sem o erro intencional declarado — placeholder
  // `{PREENCHER...}` ainda pendente, ou o arquivo nem existe. Só roda
  // quando o plano de fato chega até lá: `--through 1` não tem o que checar
  // ainda (Stage 2 não spawnou nesta invocação).
  // #10597: se o laço parou no Stage 1 ou 2, o Stage 2 não concluiu — o JSON
  // pendente é consequência da falha, não a causa, e o aviso desviaria a
  // leitura (ex: OAuth expirado, `terminal_reason=api_error`).
  const stage2Completed = result.failedStage === null || result.failedStage > 2;
  if (stage2Completed && plan.some((s) => s.stage === 2)) {
    const warn = intentionalErrorHeadlessWarning(editionDir);
    if (warn) stderr(`AVISO: ${warn}`);
  }
  const authHint = agy ? null : authFailureHint(result.outcomes, claudeBin);
  if (authHint) stderr(`ERRO: ${authHint}`);

  const pendingImageWarning = imageWarning && !imagesStageDone(editionDir) ? imageWarning : null;
  if (flags.has("json")) {
    stdout(JSON.stringify({ ...result, imageGeneratorWarning: pendingImageWarning, carouselToolsWarning: carouselWarning }, null, 2));
  } else {
    const summary = formatStagesSummary(result, aammdd);
    stdout([summary, pendingImageWarning, carouselWarning].filter(Boolean).join("\n"));
  }
  return result.exitCode;
}

/**
 * Entrada de CLI (#17784): carrega o `.env` do checkout antes de `main`, para
 * os preflights verem as chaves sem depender de um import indireto. Fica fora
 * do topo do módulo para que importá-lo não carregue nada por aqui.
 */
export function cliEntry(argv: string[] = process.argv.slice(2), deps: Partial<MainDeps> = {}): number {
  loadProjectEnv(deps.repoRootAbs ?? ROOT);
  return main(argv, deps);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "run-edition-stages.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  process.exit(cliEntry());
}
