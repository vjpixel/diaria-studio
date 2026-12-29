#!/usr/bin/env node
/**
 * brevo-diaria-run.ts (#5192, escopo 1/3 da issue — brevo-diaria)
 *
 * Orquestrador DETERMINÍSTICO dos Passos 1-4 de `/diaria-brevo-diaria`
 * (`.claude/skills/diaria-brevo-diaria/SKILL.md`) — atualização de contatos
 * (evaluate-brevo-diaria.ts) + refresh do pool Pending
 * (refresh-pending-pool.ts + score-pending-origin.ts +
 * verify-pending-emails-mv.ts) + proposta/aplicação de rampa
 * (sync-pending-to-brevo.ts). Mesmo padrão de `scripts/clarice-novos-run.ts`
 * (#4941): hoje o LLM é o *glue* entre 5 sub-scripts — lê stderr de cada um,
 * decide a sequência, aplica a ordem certa na hora da mutação real. A ordem
 * em si é FIXA e já documentada em prosa no Passo 4 do SKILL.md — não há
 * julgamento editorial nela, só risco de um humano/LLM esquecer um passo ou
 * inverter a ordem numa sequência que muta contatos Beehiiv/Brevo de
 * verdade (#573 — só código determinístico devia estar no caminho de uma
 * mutação real e correr o risco de virar task agendada).
 *
 * ESCOPO DELIBERADAMENTE PARCIAL (#5192, passo de scoping obrigatório da
 * issue) — só os Passos 1-4 (contatos + rampa) viraram código aqui. Os
 * Passos 5-8 (preview de campanha, gate de copy, criação, agendamento) NÃO:
 * cada um já é uma ÚNICA invocação de `publish-daily-brevo.ts` cercada por
 * um gate humano real (Passo 6: revisão de copy; Passo 8: confirmação de
 * `scheduledAt`), sem encadeamento de JSON entre múltiplos scripts pra
 * determinizar — escrever um wrapper ali não removeria julgamento nenhum,
 * só indireção sobre um comando que já é de 1 linha. Ver comentário de
 * scoping no PR desta unidade.
 *
 * Dois modos, nunca misturados na mesma invocação:
 *
 *  `--preflight` (default) — roda os 3 dry-runs dos Passos 1-3 em sequência
 *    fixa e devolve o stderr combinado de cada um, SEM mutar nada. É o
 *    material bruto pro gate humano do Passo 4 — apresentar ao editor,
 *    nunca decidir `--max-add` por conta própria.
 *
 *  `--apply [--max-add N] [--confirm-mv]` — roda a sequência de MUTAÇÃO REAL
 *    na ordem fixa do Passo 4: evaluate --push, refresh-pending-pool --push,
 *    score-pending-origin, verify-pending-emails-mv, sync-pending-to-brevo
 *    --push [--max-add N]. Só deve ser invocado DEPOIS que o editor confirmou
 *    o gate humano do Passo 4 (o próprio script não pergunta nada — a
 *    confirmação é responsabilidade de quem o invoca, a skill/agente
 *    top-level, exatamente como `clarice-novos-run.ts` nunca pergunta e
 *    depende do kill switch/flags de quem o dispara).
 *    `--max-add` é OPCIONAL (#6895) — ausência da flag propaga como ausência
 *    da flag pro `sync-pending-to-brevo.ts`, que trata isso como "sem teto"
 *    (`applyMaxAddGate`, #6793 Faixa A item 6). `--max-add 0` é a forma
 *    explícita de "nenhum contato novo" — sempre roda os Passos 1-2
 *    (evaluate + refresh do pool) mesmo com `--max-add 0`, só não ingere
 *    ninguém no Passo 3.
 *    `--confirm-mv` repassa `--confirm` pro `verify-pending-emails-mv.ts`
 *    (guard de custo real, `MV_COST_GUARD_THRESHOLD=500` — criterio 3 de
 *    "Perguntar é exceção" no CLAUDE.md, gasto real acima do trivial).
 *    Default OFF: se o guard disparar, `apply` aborta reportando o motivo
 *    em vez de gastar crédito MV sem confirmação explícita de quem chamou.
 *    `--i-know-this-skips-mv` repassa a mesma flag pro
 *    `sync-pending-to-brevo.ts` (`assertMvGuardAcknowledged` — cobertura
 *    MillionVerifier incompleta no pool ANTIGO, distinto do guard de custo
 *    acima). Default OFF pela mesma razão: ingerir contato sem cobertura MV
 *    completa é uma decisão de risco, não um default silencioso.
 *
 * Pool Kit inactive (#8192) — depois do Passo 3, os dois modos rodam também o
 *  pool "inactive do Kit com e-mail de confirmação há ≥72h":
 *  `verify-kit-inactive-emails-mv.ts` (só em `--apply`; recebe `--confirm`
 *  junto com `--confirm-mv`) e `sync-kit-inactive-to-brevo.ts` (dry-run no
 *  preflight, `--push [--max-add N]` no apply). `--i-know-this-skips-mv`
 *  NÃO é repassado pra esse pool — decisão do editor na #8192: ele só
 *  entra verificado. Esses passos são FAIL-SOFT, diferente dos anteriores:
 *  o pool Kit é aditivo, e uma falha nele (Kit fora do ar, guard de custo MV)
 *  não pode impedir a campanha do dia de sair pra quem já está na lista —
 *  vira aviso no stderr e no `summary`, com o passo registrado em `steps`
 *  com o exit code real. Se o verify falhar, o sync não roda nesta rodada.
 *
 * Passo 3c (#10437) — `sync-kit-sem-abertura-to-brevo.ts` (ativos no Kit com
 *  `min_mature_sends` envios da diária sem abrir → Brevo, tag `envio-brevo` no Kit). Só entra
 *  na sequência com `brevo_diaria.kit_sem_abertura.enabled` (ausente/`false`:
 *  sequência idêntica à de antes; foi LIGADA no `platform.config.json` em
 *  19/10/2026, PR #10532 — #10537, e DESLIGADA em 27/10/2026, #11221). Fail-soft como o 3b; dry-run no preflight,
 *  `--push [--max-add N]` no apply.
 *
 * Passo 3d (#11221) — `sync-kit-frio.ts` (tags `frio`/`suprimido` no Kit pros
 *  ativos sem sinal; nunca descadastro). Só com `kit.frio.enabled`; fail-soft
 *  como o 3b/3c; dry-run no preflight, `--push` no apply.
 *
 * Passo 3e (#11431) — `sync-kit-envio-brevo-orphans.ts` (órfãos da tag
 *  `envio-brevo` sem entrada no store: volta à diária do Kit, ou grava o
 *  store se ainda recebe pela Brevo). Só com o 3c DESLIGADO (ligado, ele
 *  mesmo reconcilia); roda antes do 3d, fail-soft, dry-run no preflight,
 *  `--push` no apply.
 *
 * Passo 3f (#15389) — `sync-apoio-diaria-optout-tag-kit.ts` (tag de opt-out
 *  da edição diária dos apoiadores do piloto da central de preferências, que o
 *  segmento da diária exclui). Só com `apoio_preferencias.diaria.enabled`;
 *  fail-soft (uma diária a mais para quem saiu é melhor que travar o run);
 *  dry-run no preflight, `--push` no apply. No apply roda PRIMEIRO, antes dos passos duros (abort da
 *  Brevo não pode segurar o opt-out da diária do Kit); no kill switch da Brevo
 *  o `brevo-diaria-daily-apply.ts` o roda sozinho.
 *
 * Cada sub-script é invocado por SPAWN (`process.execPath --import tsx`,
 * mesmo guard #4343 de `scripts/lib/task-runner.ts`/`clarice-novos-run.ts`),
 * nunca por import — spawn preserva stdout/stderr/exit code como contrato
 * único de verdade, sem duplicar guards internos de cada sub-script num
 * segundo lugar.
 *
 * Exit codes:
 *   0 — sucesso (preflight concluído sem mutação / apply concluído sem falhas
 *       nos passos 1-3; falha no pool Kit do Passo 3b também sai 0, com
 *       aviso no `summary` — ver "Pool Kit inactive" acima; #8686: falha/skip
 *       por contato INDIVIDUAL no Passo 1 — evaluate-brevo-diaria retornando
 *       `PARTIAL_FAILURE_EXIT_CODE` — também sai 0, com aviso no `summary`,
 *       ver `stepEvaluate()`)
 *   1 — erro duro (sub-script dos passos 1-3 falhou, args inválidos,
 *       exceção inesperada) — nesses passos a sequência de `apply` PARA no
 *       primeiro que falhar, nunca continua pros seguintes (mutação parcial
 *       é pior que mutação nenhuma). **Exceção (#8686):** o Passo 1
 *       (`evaluate-brevo-diaria.ts`) saindo com `PARTIAL_FAILURE_EXIT_CODE`
 *       (falha/skip só em contato(s) individual(is), store já escrito
 *       normalmente) NÃO conta como erro duro — vira aviso e a sequência
 *       continua; só um exit code diferente desse (1 fatal, 2 precondição
 *       ausente, ou qualquer outro) aborta a sequência inteira.
 *
 * Uso:
 *   npx tsx scripts/brevo-diaria-run.ts --preflight
 *   npx tsx scripts/brevo-diaria-run.ts --apply [--max-add N] [--confirm-mv] [--i-know-this-skips-mv]
 *
 * @see .claude/skills/diaria-brevo-diaria/SKILL.md (Passos 1-4 em prosa —
 *      espelha este script; a skill passa a delegar pra cá em vez de
 *      reimplementar os sub-scripts em prosa a cada invocação manual)
 * @see scripts/clarice-novos-run.ts (padrão de referência, #4941)
 */
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { MV_COST_GUARD_THRESHOLD } from "./verify-pending-emails-mv.ts"; // #8192
import { PARTIAL_FAILURE_EXIT_CODE } from "./evaluate-brevo-diaria.ts"; // #8686
import { loadProjectEnv } from "./lib/env-loader.ts";
import { readFileSync } from "node:fs";
import { isKitSemAberturaEnabled } from "./lib/kit-sem-abertura.ts"; // #10437
import type { KitSemAberturaPlatformConfig } from "./sync-kit-sem-abertura-to-brevo.ts"; // #10437
import { parseKitFrio } from "./lib/kit-frio.ts"; // #11221
import { resolveApoioPreferenciasConfig } from "./lib/shared/apoio-preferencias.ts"; // #15389

// Mesma disciplina do #4983 (clarice-novos-run.ts) — carregar .env ANTES de
// qualquer outro código, em module scope, pra process.env já estar populado
// quando os sub-scripts spawnados herdarem o ambiente do processo pai.
loadProjectEnv();

// `new URL("..", import.meta.url).pathname` quebra no Windows — URL pathname
// de um path com drive letter vem com barra inicial ("/C:/Users/..."), e
// path.resolve() nesse formato prefixa o drive atual em vez de descartar a
// barra, produzindo "C:\C:\Users\..." (path inexistente, derruba todo
// spawnSync que usa ROOT como cwd com ENOENT — achado ao vivo rodando
// /diaria-brevo-diaria nesta máquina). fileURLToPath() lida com o drive
// letter corretamente em toda plataforma; ver test/root-path-windows.test.ts
// para a regressão (roda em qualquer SO via `path.win32`, sem precisar de
// máquina Windows no CI).
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Spawn de sub-script — injetável pra teste (nenhum spawn real nos testes).
// ---------------------------------------------------------------------------

export interface StepResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type ExecFn = (scriptRelPath: string, args: string[]) => StepResult;

/** Default de produção — mesmo padrão de `realExec` em clarice-novos-run.ts:
 * `process.execPath` absoluto, nunca `npx`/PATH-resolved (guard #4343). */
export function realExec(rootDir: string): ExecFn {
  return (scriptRelPath, args) => {
    const abs = resolve(rootDir, ...scriptRelPath.split("/"));
    const result = spawnSync(process.execPath, ["--import", "tsx", abs, ...args], {
      cwd: rootDir,
      encoding: "utf8",
    });
    if (result.error || result.status === null) {
      return {
        code: 1,
        stdout: result.stdout ?? "",
        stderr:
          (result.stderr ?? "") +
          `\nERRO: o passo nao executou (falha de spawn): ${result.error?.message ?? "status null"}\n`,
      };
    }
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

// ---------------------------------------------------------------------------
// Abort tipado — sempre code 1, carrega o motivo até o resultado final.
// ---------------------------------------------------------------------------

export class BrevoDiariaAbort extends Error {
  readonly code = 1 as const;
  /** #14320 — o passo DURO que abortou (ausente em abort de args ou erro inesperado). */
  readonly failedStep: StepLog | null;
  constructor(reason: string, failedStep: StepLog | null = null) {
    super(reason);
    this.name = "BrevoDiariaAbort";
    this.failedStep = failedStep;
  }
}

// ---------------------------------------------------------------------------
// Opções da CLI
// ---------------------------------------------------------------------------

export interface BrevoDiariaRunOptions {
  mode: "preflight" | "apply";
  maxAdd?: number;
  confirmMv: boolean;
  iKnowThisSkipsMv: boolean;
}

/** Pura — lança `BrevoDiariaAbort` em vez de `process.exit` direto, pra ser
 * testável sem matar o processo de teste (mesmo padrão de
 * `parseNovosRunArgs`, só que este parser pode falhar por args inválidos —
 * `clarice-novos-run.ts` nunca precisou disso porque todas as flags dele
 * têm default seguro). */
export function parseBrevoDiariaRunArgs(argv: string[]): BrevoDiariaRunOptions {
  const apply = hasFlag(argv, "apply");
  const preflight = hasFlag(argv, "preflight");
  if (apply && preflight) {
    throw new BrevoDiariaAbort("❌ --apply e --preflight são mutuamente exclusivos — escolha um modo.");
  }
  const confirmMv = hasFlag(argv, "confirm-mv");
  const iKnowThisSkipsMv = hasFlag(argv, "i-know-this-skips-mv");

  if (!apply) {
    // Preflight é o default (nenhuma flag de modo == preflight, mesma
    // convenção "dry-run é o default" do resto do repo) — --max-add não se
    // aplica aqui, é ignorado silenciosamente se passado por engano.
    return { mode: "preflight", confirmMv, iKnowThisSkipsMv };
  }

  const maxAddRaw = getArg(argv, "max-add");
  // #6895 (01/09/2026): `--max-add` virou OPCIONAL em `--apply`, espelhando a
  // semântica que `sync-pending-to-brevo.ts` já tem desde o #6793 Faixa A
  // item 6 (`maxAdd === undefined` → sem teto, `applyMaxAddGate`). Antes
  // desta correção, a flag era exigida incondicionalmente — regressão
  // introduzida pelo próprio #6793 Faixa A item 7, que fez
  // `brevo-diaria-stage5-dispatch.ts` parar de passar `--max-add` (freio de
  // volume removido do dispatch automático) sem atualizar este parser pra
  // aceitar a ausência da flag. Resultado: `--apply` sempre abortava no
  // dispatch automático (bloqueava o canal Brevo diária em toda edição desde
  // o merge do #6793 Faixa A). `--max-add 0` continua a forma explícita de
  // "nenhum contato novo" — ausência da flag agora é "sem teto", nunca 0
  // implícito (`getArg` devolve `""`, nunca `undefined`, quando a flag está
  // ausente — mesma armadilha documentada em verify-pending-emails-mv.ts
  // #4494 — daí a checagem explícita de string vazia abaixo).
  if (maxAddRaw === "") {
    return { mode: "apply", maxAdd: undefined, confirmMv, iKnowThisSkipsMv };
  }
  const maxAdd = Number(maxAddRaw);
  if (!Number.isFinite(maxAdd) || !Number.isInteger(maxAdd) || maxAdd < 0) {
    throw new BrevoDiariaAbort(`❌ --max-add precisa ser um inteiro ≥0 — recebido: "${maxAddRaw}".`);
  }
  return { mode: "apply", maxAdd, confirmMv, iKnowThisSkipsMv };
}

// ---------------------------------------------------------------------------
// Deps injetáveis — produção usa o spawn real; testes injetam um fake.
// ---------------------------------------------------------------------------

export interface BrevoDiariaRunDeps {
  rootDir: string;
  exec: ExecFn;
  /**
   * #10437 — `brevo_diaria.kit_sem_abertura.enabled` em `platform.config.json`.
   * Ausente ou `false` ⇒ o Passo 3c nem é invocado (a sequência de passos fica
   * idêntica à de antes do #10437).
   */
  kitSemAberturaEnabled?: () => boolean;
  /**
   * #11221 — `kit.frio.enabled`. Ausente ou `false` ⇒ o Passo 3d (tags
   * `frio`/`suprimido` no Kit) nem é invocado.
   */
  kitFrioEnabled?: () => boolean;
  /**
   * #11431 — Passo 3e (`sync-kit-envio-brevo-orphans.ts`, órfãos da tag
   * `envio-brevo` fora do store). Em produção = 3c DESLIGADO (com o 3c
   * ligado, ele mesmo reconcilia os órfãos). Ausente ⇒ não invocado.
   */
  envioBrevoOrphanSweepEnabled?: () => boolean;
  /**
   * #15389 — `apoio_preferencias.diaria.enabled`. Ausente ou `false` ⇒ o
   * Passo 3f (tag de opt-out da diária) nem é invocado.
   */
  apoioDiariaOptoutEnabled?: () => boolean;
}

/**
 * #15389 — lê `apoio_preferencias.diaria.enabled`. Config ilegível ou bloco
 * INVÁLIDO ⇒ liga o passo de propósito, como o
 * `readKitFrioFlag`: o sync sai 2 com o erro e o fail-soft o põe nos warnings.
 */
export function readApoioDiariaOptoutFlag(rootDir: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8")) as { apoio_preferencias?: unknown };
    const r = resolveApoioPreferenciasConfig(cfg.apoio_preferencias);
    return r.ok ? r.config.diaria.enabled : true;
  } catch {
    // Ilegível também liga (review #15413): o sync sai ≠ 0 e vira aviso, em
    // vez de o opt-out deixar de valer em silêncio.
    return true;
  }
}

/**
 * #11221 — lê `kit.frio.enabled` (via `parseKitFrio`). Config ilegível ⇒
 * desligada. `kit.frio` INVÁLIDO ⇒ liga o passo de propósito: o
 * `sync-kit-frio.ts` sai 2 com o erro e o fail-soft o põe nos warnings, em
 * vez de a flag quebrada sumir em silêncio.
 */
export function readKitFrioFlag(rootDir: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8")) as { kit?: unknown };
    const flags = parseKitFrio(cfg.kit);
    return "error" in flags ? true : flags.enabled;
  } catch {
    return false;
  }
}

/** #10437 — lê a flag; config ilegível ⇒ desligada (o resto do run já falha alto nesse caso). */
export function readKitSemAberturaFlag(rootDir: string): boolean {
  try {
    const cfg = JSON.parse(readFileSync(resolve(rootDir, "platform.config.json"), "utf8")) as KitSemAberturaPlatformConfig;
    return isKitSemAberturaEnabled(cfg.brevo_diaria?.kit_sem_abertura);
  } catch (e) {
    process.stderr.write(
      `[brevo-diaria-run] aviso: platform.config.json ilegível ao ler brevo_diaria.kit_sem_abertura ` +
        `(${(e as Error).message}) — Passo 3c tratado como desligado (#10437).\n`,
    );
    return false;
  }
}

export function productionDeps(rootDir: string = ROOT): BrevoDiariaRunDeps {
  return {
    rootDir,
    exec: realExec(rootDir),
    kitSemAberturaEnabled: () => readKitSemAberturaFlag(rootDir),
    kitFrioEnabled: () => readKitFrioFlag(rootDir),
    envioBrevoOrphanSweepEnabled: () => !readKitSemAberturaFlag(rootDir),
    apoioDiariaOptoutEnabled: () => readApoioDiariaOptoutFlag(rootDir),
  };
}

// ---------------------------------------------------------------------------
// Passo runner — spawna, loga em stderr do processo pai, registra no
// histórico de passos, e lança BrevoDiariaAbort se o exit code não for 0.
// ---------------------------------------------------------------------------

export interface StepLog {
  label: string;
  script: string;
  args: string[];
  code: number;
  stderrTail: string;
}

function step(
  deps: BrevoDiariaRunDeps,
  log: StepLog[],
  label: string,
  scriptRelPath: string,
  args: string[],
): StepResult {
  process.stderr.write(`▶ ${label}\n`);
  const result = deps.exec(scriptRelPath, args);
  if (result.stderr.trim()) process.stderr.write(result.stderr.trim() + "\n");
  const stderrTail = result.stderr.trim().split("\n").slice(-8).join("\n");
  const entry: StepLog = { label, script: scriptRelPath, args, code: result.code, stderrTail };
  log.push(entry);
  if (result.code !== 0) {
    throw new BrevoDiariaAbort(
      `❌ ${label} falhou (exit ${result.code}): ${stderrTail.split("\n").slice(-4).join(" | ") || "(sem stderr)"}`,
      entry,
    );
  }
  return result;
}

/**
 * Variante de `step()` específica pro Passo 1 (`evaluate-brevo-diaria.ts`,
 * #8686) — a ÚNICA chamada desta sequência que distingue exit codes em vez
 * de tratar "não-zero" como um bloco só. `PARTIAL_FAILURE_EXIT_CODE` (3)
 * sinaliza que a avaliação RODOU até o fim e (se `--push`) já escreveu o
 * store — só N contato(s) individual(is) tiveram falha/skip, o mesmo
 * fail-soft que o próprio `evaluate-brevo-diaria.ts` já pratica por
 * contato (ver "Falha por contato não aborta o run" no cabeçalho dele).
 * Esse código vira AVISO (registrado em `warnings`, mesmo padrão fail-soft
 * de `softStep`/#8192) e a sequência CONTINUA pros Passos seguintes —
 * nunca `BrevoDiariaAbort`. Qualquer outro código não-zero (`1` fatal,
 * `2` precondição ausente, ou qualquer coisa inesperada) segue exatamente
 * o comportamento de `step()`: aborta a sequência inteira, porque nesses
 * casos não há garantia de que o store tenha sido escrito.
 *
 * Achado que motivou (edição 260922): 4 promoções não confirmadas
 * (`evaluate-brevo-diaria.ts` exit 1, à época indistinguível de erro
 * fatal) abortavam a sequência de `--apply` inteira nos Passos 2-4 e, na
 * cadeia de `brevo-diaria-stage5-dispatch.ts`, deixavam a edição sem
 * rascunho Brevo — sucesso parcial (69 contatos avaliados corretamente,
 * store atualizado) tratado como falha total.
 */
function stepEvaluate(deps: BrevoDiariaRunDeps, log: StepLog[], warnings: string[], label: string, args: string[]): void {
  process.stderr.write(`▶ ${label}\n`);
  const result = deps.exec("scripts/evaluate-brevo-diaria.ts", args);
  if (result.stderr.trim()) process.stderr.write(result.stderr.trim() + "\n");
  const stderrTail = result.stderr.trim().split("\n").slice(-8).join("\n");
  const entry: StepLog = { label, script: "scripts/evaluate-brevo-diaria.ts", args, code: result.code, stderrTail };
  log.push(entry);
  if (result.code === 0) return;
  if (result.code === PARTIAL_FAILURE_EXIT_CODE) {
    const warning =
      `⚠️ ${label}: falha/skip em contato(s) individual(is) (exit ${PARTIAL_FAILURE_EXIT_CODE}, #8686) — store ` +
      "atualizado normalmente (quando --push), sequência prossegue; ver stderr do passo pro detalhe por contato: " +
      (stderrTail.split("\n").slice(-3).join(" | ") || "(sem stderr)");
    process.stderr.write(warning + "\n");
    warnings.push(warning);
    return;
  }
  throw new BrevoDiariaAbort(
    `❌ ${label} falhou (exit ${result.code}): ${stderrTail.split("\n").slice(-4).join(" | ") || "(sem stderr)"}`,
    entry,
  );
}

// ---------------------------------------------------------------------------
// Orquestração principal — pura o suficiente pra ser testada com `exec`
// injetado, sem spawn real nem rede.
// ---------------------------------------------------------------------------

/**
 * Variante fail-soft de `step` (#8192, pool Kit): registra o passo e devolve
 * `false` em vez de abortar. Exceção de spawn também vira `false`.
 */
function softStep(
  deps: BrevoDiariaRunDeps,
  log: StepLog[],
  warnings: string[],
  label: string,
  scriptRelPath: string,
  args: string[],
  efeito = "pool Kit fica pra próxima rodada",
): boolean {
  process.stderr.write(`▶ ${label}\n`);
  let result: StepResult;
  try {
    result = deps.exec(scriptRelPath, args);
  } catch (e) {
    result = { code: 1, stdout: "", stderr: `erro de spawn: ${(e as Error).message}` };
  }
  if (result.stderr.trim()) process.stderr.write(result.stderr.trim() + "\n");
  const stderrTail = result.stderr.trim().split("\n").slice(-8).join("\n");
  log.push({ label, script: scriptRelPath, args, code: result.code, stderrTail });
  if (result.code === 0) return true;
  const warning =
    `⚠️ ${label} falhou (exit ${result.code}) — ${efeito}, o resto segue: ` +
    (stderrTail.split("\n").slice(-3).join(" | ") || "(sem stderr)");
  process.stderr.write(warning + "\n");
  warnings.push(warning);
  return false;
}

function withWarnings(summary: string, warnings: string[]): string {
  return warnings.length ? `${summary} AVISOS: ${warnings.join(" || ")}` : summary;
}

export interface BrevoDiariaRunResult {
  code: 0 | 1;
  mode: "preflight" | "apply";
  steps: StepLog[];
  summary: string;
  /** #8192 — avisos dos passos fail-soft (pool Kit). Saem no JSON do CLI pra
   *  que `brevo-diaria-stage5-dispatch.ts` os repasse ao orchestrator mesmo
   *  com `code: 0`. */
  warnings: string[];
  /**
   * #14320 — o passo DURO que abortou a sequência (`null` quando nada
   * abortou, ou quando o abort não veio de um passo: args inválidos, erro
   * inesperado). Sai no JSON do CLI com `code` e `stderrTail` para o
   * `brevo-diaria-daily-apply.ts` decidir o retry por rede (105) só por esse
   * passo, e não pela saída inteira, onde um `fetch failed` de um passo
   * fail-soft se misturaria com o abort determinístico de outro.
   */
  failedStep: StepLog | null;
}

/** #14320 — forma do `failedStep` no JSON do CLI. */
export function failedStepJson(s: StepLog | null): { label: string; script: string; code: number; stderrTail: string } | null {
  return s ? { label: s.label, script: s.script, code: s.code, stderrTail: s.stderrTail } : null;
}

export function runBrevoDiaria(argv: string[], deps: BrevoDiariaRunDeps): BrevoDiariaRunResult {
  const steps: StepLog[] = [];
  const warnings: string[] = [];
  try {
    const opts = parseBrevoDiariaRunArgs(argv);

    if (opts.mode === "preflight") {
      stepEvaluate(deps, steps, warnings, "Passo 1 — evaluate-brevo-diaria (dry-run)", []);
      step(deps, steps, "Passo 2 — refresh-pending-pool (dry-run)", "scripts/refresh-pending-pool.ts", []);
      step(deps, steps, "Passo 3 — sync-pending-to-brevo (dry-run)", "scripts/sync-pending-to-brevo.ts", []);
      softStep(deps, steps, warnings, "Passo 3b — sync-kit-inactive-to-brevo (dry-run)", "scripts/sync-kit-inactive-to-brevo.ts", []);
      if (deps.kitSemAberturaEnabled?.() === true) {
        softStep(deps, steps, warnings, "Passo 3c — sync-kit-sem-abertura-to-brevo (dry-run)", "scripts/sync-kit-sem-abertura-to-brevo.ts", []);
      }
      if (deps.envioBrevoOrphanSweepEnabled?.() === true) {
        softStep(deps, steps, warnings, "Passo 3e — sync-kit-envio-brevo-orphans (dry-run)", "scripts/sync-kit-envio-brevo-orphans.ts", []);
      }
      if (deps.kitFrioEnabled?.() === true) {
        softStep(deps, steps, warnings, "Passo 3d — sync-kit-frio (dry-run)", "scripts/sync-kit-frio.ts", []);
      }
      if (deps.apoioDiariaOptoutEnabled?.() === true) {
        softStep(deps, steps, warnings, "Passo 3f — sync-apoio-diaria-optout-tag-kit (dry-run)", "scripts/sync-apoio-diaria-optout-tag-kit.ts", [], "quem desmarcou a diária pode recebê-la hoje");
      }
      return {
        code: 0,
        mode: "preflight",
        steps,
        warnings,
        failedStep: null,
        summary: withWarnings(
          "preflight concluído — nenhuma mutação aplicada. Apresente o stderr dos passos ao editor no gate " +
            "(Passo 4 do SKILL.md) antes de rodar `--apply` (--max-add N opcional, #6895).",
          warnings,
        ),
      };
    }

    // --- apply: ordem FIXA do Passo 4, mutação real ---
    // #15389 — tag de opt-out da diária (central de preferências do apoio).
    // PRIMEIRO, antes dos passos duros da Brevo (review #15413): abort de cota
    // ou do guard do MV não pode deixar quem saiu da diária do Kit recebendo.
    // Fail-soft: falhar aqui custa no máximo uma diária a mais para quem saiu.
    if (deps.apoioDiariaOptoutEnabled?.() === true) {
      softStep(
        deps,
        steps,
        warnings,
        "Passo 3f — sync-apoio-diaria-optout-tag-kit --push",
        "scripts/sync-apoio-diaria-optout-tag-kit.ts",
        ["--push"],
        "quem desmarcou a diária pode recebê-la hoje",
      );
    }
    stepEvaluate(deps, steps, warnings, "Passo 1 — evaluate-brevo-diaria --push", ["--push"]);
    step(deps, steps, "Passo 2 — refresh-pending-pool --push", "scripts/refresh-pending-pool.ts", ["--push"]);
    step(deps, steps, "Passo 2 — score-pending-origin", "scripts/score-pending-origin.ts", []);
    step(
      deps,
      steps,
      "Passo 2 — verify-pending-emails-mv",
      "scripts/verify-pending-emails-mv.ts",
      opts.confirmMv ? ["--confirm"] : [],
    );
    // #6895: --max-add só é repassado quando explicitamente informado —
    // omissão (opts.maxAdd === undefined) propaga como AUSÊNCIA da flag pro
    // sync-pending-to-brevo.ts, que já trata isso como "sem teto"
    // (applyMaxAddGate, #6793 Faixa A item 6). Nunca inventar um valor aqui.
    const maxAddArgs = opts.maxAdd !== undefined ? ["--max-add", String(opts.maxAdd)] : [];
    const maxAddLabel = opts.maxAdd !== undefined ? ` --max-add ${opts.maxAdd}` : " (sem --max-add, sem teto)";
    step(
      deps,
      steps,
      `Passo 3 — sync-pending-to-brevo --push${maxAddLabel}`,
      "scripts/sync-pending-to-brevo.ts",
      ["--push", ...maxAddArgs, ...(opts.iKnowThisSkipsMv ? ["--i-know-this-skips-mv"] : [])],
    );

    const kitVerified = softStep(
      deps,
      steps,
      warnings,
      "Passo 3b — verify-kit-inactive-emails-mv",
      "scripts/verify-kit-inactive-emails-mv.ts",
      // Sem --confirm-mv, no máximo o teto do guard de custo por rodada: um
      // backlog grande é verificado aos poucos em vez de travar o passo todo
      // dia (o sync ingere o subconjunto já verificado).
      opts.confirmMv ? ["--confirm"] : ["--limit", String(MV_COST_GUARD_THRESHOLD)],
    );
    if (kitVerified) {
      softStep(
        deps,
        steps,
        warnings,
        `Passo 3b — sync-kit-inactive-to-brevo --push${maxAddLabel}`,
        "scripts/sync-kit-inactive-to-brevo.ts",
        ["--push", ...maxAddArgs],
      );
    }

    // #10437 — ativos do Kit com `min_mature_sends` envios sem abrir → Brevo. Só com a flag
    // ligada; fail-soft como o 3b (pool aditivo, nunca derruba a campanha).
    if (deps.kitSemAberturaEnabled?.() === true) {
      softStep(
        deps,
        steps,
        warnings,
        `Passo 3c — sync-kit-sem-abertura-to-brevo --push${maxAddLabel}`,
        "scripts/sync-kit-sem-abertura-to-brevo.ts",
        ["--push", ...maxAddArgs],
      );
    }

    // #11431 — com o 3c desligado, ninguém mais reparava o órfão da tag
    // `envio-brevo` (fora do store): sem edição nenhuma, sem prazo. Antes do
    // 3d, pra o frio já ver quem voltou ao Kit. Fail-soft como o 3b.
    if (deps.envioBrevoOrphanSweepEnabled?.() === true) {
      softStep(deps, steps, warnings, "Passo 3e — sync-kit-envio-brevo-orphans --push", "scripts/sync-kit-envio-brevo-orphans.ts", ["--push"]);
    }

    // #11221 — tags `frio`/`suprimido` no Kit (frios ficam no Kit, semanal de
    // segunda; nunca descadastro). Fail-soft: o Kit não derruba a campanha.
    if (deps.kitFrioEnabled?.() === true) {
      softStep(deps, steps, warnings, "Passo 3d — sync-kit-frio --push", "scripts/sync-kit-frio.ts", ["--push"]);
    }


    return {
      code: 0,
      mode: "apply",
      steps,
      warnings,
      failedStep: null,
      summary: withWarnings(
        `apply concluído — ${steps.length} passo(s) rodado(s) na ordem fixa do Passo 4${maxAddLabel}.`,
        warnings,
      ),
    };
  } catch (e) {
    const abort = e instanceof BrevoDiariaAbort ? e : new BrevoDiariaAbort(`❌ erro inesperado: ${(e as Error).message}`);
    process.stderr.write(abort.message + "\n");
    // `steps` já reflete quantos passos rodaram até o abort — deduzimos o
    // modo real (não o nominal do argv) a partir de haver algum passo com
    // `--push`/mutação registrado, pra o resultado nunca afirmar "preflight"
    // sobre uma sequência que já mutou dado.
    const mutated = steps.some((s) => s.args.includes("--push"));
    return { code: abort.code, mode: mutated ? "apply" : "preflight", steps, warnings, summary: abort.message, failedStep: abort.failedStep };
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "brevo-diaria-run.ts", ["apply", "push"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  const deps = productionDeps(ROOT);
  const result = runBrevoDiaria(process.argv.slice(2), deps);
  console.log(
    JSON.stringify({
      code: result.code,
      mode: result.mode,
      summary: result.summary,
      steps: result.steps.map((s) => ({ label: s.label, code: s.code })),
      warnings: result.warnings,
      failedStep: failedStepJson(result.failedStep),
    }),
  );
  process.exitCode = result.code;
}
