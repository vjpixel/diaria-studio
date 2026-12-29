#!/usr/bin/env node
/**
 * clarice-novos-run.ts (#4941)
 *
 * Orquestrador DETERMINÍSTICO dos Passos 0-7 de `/diaria-clarice-novos`
 * (#4347) — condição de existir: `scripts/lib/scheduled-tasks.ts` só modela
 * passos com args ESTÁTICOS, sem fluxo de dados entre eles, e a skill em
 * prosa (`.claude/skills/diaria-clarice-novos/SKILL.md`) tem o LLM como
 * *glue* — extrai valores do JSON de um passo e injeta no próximo, decide
 * ramos condicionais, aborta em guard. Isso é incompatível com uma task
 * agendada diária (09:00 + 18:00 BRT desde o #5447 — antes 11:00+15:00 do
 * #5140/#5185, antes 17:00, `Diaria-Clarice-Novos`/`Diaria-Clarice-Novos-Tarde`): julgamento
 * não-determinístico no caminho de um envio de e-mail real e irreversível
 * contraria a regra do #573 ("validar via TS determinístico"). Este script
 * é o *glue* em código — a skill (invocação manual, ad-hoc) passa a
 * DELEGAR pra ele em vez de reimplementar os 7 passos em prosa, pra não
 * nascerem duas implementações divergindo em silêncio (o exato modo de
 * falha que o review do #4936 pegou num arquivo vizinho).
 *
 * Cada sub-script é invocado por SPAWN (`process.execPath --import tsx`,
 * nunca `npx tsx` — mesmo guard #4343 de `scripts/lib/task-runner.ts`),
 * NUNCA por import — spawn preserva o resumo JSON em stdout e o exit code
 * como contrato, que é de onde os 9 guards do #4347 tiram sua força. Importar
 * duplicaria a lógica de guard num segundo lugar (a classe de bug que este
 * repo mais repete — ver `CommittedGuardScope` em clarice-segment.ts).
 *
 * Kill switch (#4941, decisão E3): antes de QUALQUER chamada externa, checa
 * `scripts/lib/clarice-novos-enabled.ts`. Ausente/`false` (default seguro) →
 * sai limpo (exit 0), grava relatório "pausado", zero chamadas de escrita —
 * substitui o kill switch que a invocação manual tinha ("simplesmente não
 * rodar a skill de novo").
 *
 * Exit codes:
 *   0 — sucesso (disparado / rodada vazia / pausado pelo toggle / dry-run concluído)
 *   1 — erro duro ANTES de a seleção ser gravada (guard abortou POR MOTIVO
 *       GENUÍNO: sub-script falhou, exceção inesperada, teto D13, guard de
 *       custo D8 etc.). POST `sendNow` RECUSADO pela Brevo
 *       (`clarice-schedule-group.ts` exit != 0/2) vem depois da seleção e sai
 *       4, não 1 (#13098).
 *   3 — disparo INCERTO (POST sendNow ACEITO pela Brevo, mas o GET-verify
 *       pós-disparo — com retry — não confirmou status terminal; mesmo
 *       evento de origem do exit 2 de `clarice-schedule-group.ts --send-now`,
 *       remapeado aqui pra um código PRÓPRIO). NÃO declarar sucesso — mas
 *       NÃO é um erro do serviço: é lag assíncrono normal da Brevo saindo de
 *       "queued", a rodada de amanhã reconcilia sozinha (idempotente por
 *       key/campanha). #5743 — antes deste código existir, este caso saía
 *       com exit 2 puro, sem nenhum `successExitCodes` declarado no registro
 *       (`scripts/lib/scheduled-tasks.ts`), então a unit systemd
 *       (`diaria-clarice-novos-tarde.service`) ficava `failed` mesmo quando
 *       a campanha saía 100% entregue (achado ao vivo 20/08/2026: 69/69
 *       delivered, unit `failed` do mesmo jeito) — `Diaria-Systemd-Failed-
 *       Units-Alarm` abria issue automática pra um não-evento (2ª ocorrência
 *       do mesmo padrão da #5615, unit diferente). Distinto de propósito do
 *       antigo exit 3 do semáforo D4 (#5615/#5592, removido no #5660 —
 *       nunca coexistiram, o código ficou livre). Unit systemd correspondente
 *       precisa declarar `SuccessExitStatus=3` (`successExitCodes: [3]` no
 *       registro) pra não contar como `failed` — feito neste mesmo PR para
 *       `Diaria-Clarice-Novos`/`-Tarde`; nenhuma outra task chama este script.
 *   4 — falha DEPOIS de a seleção ser gravada no `sent-or-queued.json`
 *       (Passo 3 em diante: import, `--create`, `--send-test`, guard antes do
 *       POST, POST recusado). Os contatos ficam presos na campanha da key e
 *       nenhuma rodada seguinte os reseleciona; a unit fica `failed` e o
 *       relatório diz como disparar a mesma key. Nunca reagenda (#13098).
 * 105 — `TRANSIENT_NETWORK_EXIT_CODE` (#13017): o sub-passo que falhou caiu
 *       por rede ANTES da seleção ser gravada; nada foi selecionado nem
 *       enviado, a unit tenta de novo em 15 min. A task declara
 *       `retryOnTransientNetwork: "step-declares"`: só este script decide o
 *       105, o runner não reclassifica a saída.
 *
 * Uso:
 *   npx tsx scripts/clarice-novos-run.ts [--since YYYY-MM-DD] [--dry-run] \
 *     [--force] [--subject "Assunto explícito"] [--confirm]
 *
 * A key da campanha é resolvida (Passo 3a) antes de o Passo 3 gravar a seleção
 * (#17687): sem key, o segmento só conta e nenhum contato fica preso.
 *
 * `--dry-run` roda os Passos 0-3 (delta Stripe em modo preview, MV pulado —
 * custo real, nunca gasto sem intenção — e o grupo `novos` construído com
 * `--dry-run`) e PARA — não cria lista, não cria campanha, não envia nada.
 * É o modo recomendado pra validar a instalação numa máquina nova (mesma
 * recomendação da SKILL.md original).
 *
 * `--force`/`--confirm` NUNCA são passados automaticamente pela task
 * agendada (que roda sem flags) — só existem pra invocação manual explícita
 * do editor depois de ver um abort do teto de 500 (D13) ou do guard de custo
 * MV (D8). Ver SKILL.md § Notas operacionais.
 *
 * @see .claude/skills/diaria-clarice-novos/SKILL.md (passos 0-7 em prosa —
 *      espelha este script; caminho MANUAL, delega pra cá)
 * @see scripts/lib/scheduled-tasks.ts (entrada "Diaria-Clarice-Novos")
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { detectExecMode } from "./lib/exec-mode.ts";
import { isClariceNovosEnabled } from "./lib/clarice-novos-enabled.ts";
import {
  decisionDriftReportLines,
  fetchOpenIssuesWithTrustedComments,
  productionToggleReader,
} from "./lib/decision-state-drift.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { clariceActivityDepsFromDisk, mostRecentActiveClariceCycle, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { writeNovosCutoff } from "./lib/clarice-novos-cutoff.ts";
import {
  readNovosRunStatus,
  resolveStrandedCarry,
  writeNovosRunStatus,
  type NovosRunStatusValue,
  type NovosStranded,
} from "./lib/clarice-novos-run-status.ts";
import { hasTransientNetworkSignature, TRANSIENT_NETWORK_EXIT_CODE } from "./lib/transient-network-failure.ts";
import { touchLastRunAt } from "./lib/clarice-novos-state.ts";
import type { ResolveLatestMonthlyCycleResult } from "./lib/mensal/monthly-paths.ts";
import { datePartsInTz, toAammdd, BRT_TIMEZONE, type DateParts } from "./lib/next-edition-date.ts";
import { registerReport } from "./lib/reports-registry.ts";
import { readProdutoBoxLiveWarning, refreshStaleProdutoBox, refreshStaleSegundoBox, todayIsoBrt } from "./monthly-produto-box.ts"; // #14962
import { relinkPreviewInUse } from "./monthly-relink-to-diaria.ts"; // #16289
import type { InvocationSummary } from "./clarice-schedule-group.ts";
import { CONFLICT_COPY_WARNING_PREFIX, noteSubprocessWarnings } from "./lib/report-warning-lines.ts";
import { describeQueroOutcome } from "./lib/clarice-quero-phrase.ts"; // #10179
import type { ResolveFolderResult } from "./clarice-resolve-folder.ts";

// #4983 — achado ao vivo na 1ª invocação real da task agendada (260811): o
// preflight do Passo 0 (abaixo) lê `process.env` diretamente, mas este é o
// processo ORQUESTRADOR — só os sub-scripts SPAWNADOS (clarice-stripe-delta.ts
// e ~8 outros) chamavam `loadProjectEnv()` para carregar `.env`. O
// orquestrador nunca lia `.env` sozinho, então o preflight abortava mesmo com
// as 3 keys presentes em `.env` — barrando na porta um fluxo que teria
// funcionado inteiro (cada sub-script já carregava o próprio `.env`
// corretamente). Chamada em module scope, ANTES de qualquer outro código,
// para que `process.env` já esteja populado quando `runNovos` checar as keys
// no Passo 0 — ver `test/clarice-novos-run.test.ts` para o teste que trava
// essa ORDEM (não só o comportamento final).
loadProjectEnv();

// `new URL("..", import.meta.url).pathname` quebra no Windows (dobra a drive
// letter, ex: "C:\C:\Users\...") — ver nota em scripts/brevo-diaria-run.ts e
// test/root-path-windows.test.ts.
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

/** Default de produção — mesmo padrão de `execTsxStep` (task-runner.ts):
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
        stderr: (result.stderr ?? "") + `\nERRO: o passo nao executou (falha de spawn): ${result.error?.message ?? "status null"}\n`,
      };
    }
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
}

/** Extrai o bloco JSON de stdout a partir do PRIMEIRO `{`/`[` — todo
 * sub-script deste fluxo imprime logs humano-legíveis em stderr e o resumo
 * JSON (só) em stdout via `console.log(JSON.stringify(...))`, então stdout
 * inteiro normalmente já É o JSON; localizar o primeiro `{`/`[` e parsear
 * até o fim é defesa extra contra qualquer prefixo perdido antes dele
 * (não protege contra sufixo — nenhum sub-script deste fluxo imprime nada
 * em stdout depois do JSON). */
export function parseStepJson<T = unknown>(stdout: string): T | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  const start = Math.min(...["{", "["].map((c) => trimmed.indexOf(c)).filter((i) => i >= 0));
  if (!Number.isFinite(start)) return undefined;
  try {
    return JSON.parse(trimmed.slice(start)) as T;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Abort tipado — carrega o motivo até o relatório final.
// ---------------------------------------------------------------------------

/** Sempre `code: 1` — o exit code 3 ("disparo incerto") NUNCA passa por
 * exceção, é um `return` antecipado dentro de `runNovos` (o desfecho não é
 * um erro, é um resultado ambíguo que a rodada de amanhã reconcilia
 * sozinha). Um `1 | 3` no tipo aqui sugeria uma uniformidade que não
 * existe no controle de fluxo real — achado do review do #4949. */
export class NovosAbort extends Error {
  readonly code = 1 as const;
  /** #13017: o sub-passo que derrubou a rodada caiu por rede (assinatura na
   * saída DELE, não na do orquestrador inteiro). Só vira 105 se a seleção
   * ainda não tiver sido gravada, ver `resolveNovosAbortExitCode`. */
  readonly transientNetwork: boolean;
  constructor(reason: string, opts: { transientNetwork?: boolean } = {}) {
    super(reason);
    this.name = "NovosAbort";
    this.transientNetwork = opts.transientNetwork ?? false;
  }
}

/** #13098: linhas de aviso que trazem "fetch failed" sem que o passo tenha
 * caído por rede (o KV da Cloudflare do `brevo-rate-state` é fail-soft: o
 * passo segue com o arquivo local). */
const NETWORK_NOISE_LINE = /brevo-rate-state:/;

/** #13017/#13098: o sub-passo que falhou caiu por rede? Olha só a saída
 * DELE, sem as linhas de aviso fail-soft. Pura. */
export function subStepFailedByNetwork(stderr: string, stdout = ""): boolean {
  const lines = `${stderr}\n${stdout}`.split("\n").filter((l) => !NETWORK_NOISE_LINE.test(l));
  return hasTransientNetworkSignature(lines.join("\n"));
}

/** #13098: exit code de falha depois da seleção gravada (contatos presos).
 * Fora de `successExitCodes`: a unit fica `failed` e o alarme pega. */
export const NOVOS_STRANDED_SELECTION_EXIT_CODE = 4 as const;

/**
 * #13017/#13098: código de saída de um abort. Pura.
 *
 * - Seleção já gravada: `NOVOS_STRANDED_SELECTION_EXIT_CODE` (nunca 105,
 *   a rerrodada sairia vazia e esconderia os contatos presos).
 * - Antes disso, sub-passo caído por rede: `TRANSIENT_NETWORK_EXIT_CODE`.
 * - O resto: 1.
 */
export function resolveNovosAbortExitCode(abort: NovosAbort, selectionPersisted: boolean): 1 | 4 | 105 {
  if (selectionPersisted) return NOVOS_STRANDED_SELECTION_EXIT_CODE;
  if (abort.transientNetwork) return 105;
  return abort.code;
}

/** #5743 — exit code dedicado pra "disparo INCERTO" (POST sendNow aceito
 * pela Brevo, GET-verify pós-disparo não confirmou status terminal dentro
 * da janela de retry). Distinto de exit 1 (erro duro genuíno — POST
 * recusado, sub-script falhou) e do exit 2 puro de `clarice-schedule-group.ts`
 * (que este script continua checando como sinal de ENTRADA — `sendNow.code
 * === 2` —, só o valor de SAÍDA deste orquestrador muda). Reusa o valor 3,
 * livre desde a remoção do guard de semáforo D4 no #5660 (nunca coexistiram
 * com este significado). Ver docstring do módulo pro contrato completo de
 * exit codes e o que o unit systemd precisa declarar (`SuccessExitStatus=`)
 * pra não contar como `failed`. */
export const NOVOS_SENDNOW_UNCERTAIN_EXIT_CODE = 3 as const;


// ---------------------------------------------------------------------------
// Opções da CLI
// ---------------------------------------------------------------------------

export interface NovosRunOptions {
  since?: string;
  dryRun: boolean;
  force: boolean;
  subject?: string;
  confirm: boolean;
}

export function parseNovosRunArgs(argv: string[]): NovosRunOptions {
  return {
    since: getArg(argv, "since") || undefined,
    dryRun: hasFlag(argv, "dry-run"),
    force: hasFlag(argv, "force"),
    subject: getArg(argv, "subject") || undefined,
    confirm: hasFlag(argv, "confirm"),
  };
}

// ---------------------------------------------------------------------------
// Datas — AAMMDD/DD-MM em BRT (mesmo helper de next-edition-date.ts, "hoje"
// em vez de "amanhã").
// ---------------------------------------------------------------------------

export function todayPartsBrt(now: Date): DateParts {
  return datePartsInTz(now, BRT_TIMEZONE);
}

export function todayAammdd(now: Date): string {
  return toAammdd(todayPartsBrt(now));
}

function ddmm(parts: DateParts): string {
  return `${String(parts.day).padStart(2, "0")}/${String(parts.month).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// Deps injetáveis — produção usa os defaults reais; testes injetam fakes.
// ---------------------------------------------------------------------------

export interface NovosRunDeps {
  rootDir: string;
  now: () => Date;
  exec: ExecFn;
  isEnabled: () => boolean;
  resolveEnvioCycle: () => string | undefined;
  /** Injetável (não `detectExecMode` direto) — testes rodam num `rootDir`
   * temporário sem junction `data/` real, e o sinal de exec-mode não deve
   * depender disso pra ser exercitado. */
  execMode: () => "local" | "cloud";
  /** #10142 — alarme decisão×toggle (#10105): linhas de aviso quando um
   * toggle real (envio ou novos) contradiz a decisão vigente do editor.
   * Roda ANTES do kill switch, então aparece também no relatório pausado.
   * Opcional: ausente = alarme não roda (testes). Só avisa, nunca bloqueia. */
  readDecisionDrift?: () => string[];
  /** #14962 — aviso do box de produto da mensal em envio (venceu, vence hoje
   * ou a agenda de `monthly_produto_box` já aponta outro snippet). Recebe o
   * ciclo de CONTEÚDO e a data de envio (`AAAA-MM-DD`). `null` = nada a
   * avisar. Opcional: ausente = não checa (testes). Só avisa, nunca bloqueia. */
  readProdutoBoxWarning?: (cycle: string, sendIsoDate: string) => string | null;
  /** #16109 — troca sozinha o box de produto desatualizado (agenda aponta outro
   * snippet) e re-renderiza o HTML ANTES do envio. Devolve a linha de aviso
   * ou `null`. Opcional: ausente = não troca (testes). Nunca roda em `--dry-run`. */
  refreshProdutoBox?: (cycle: string, sendIsoDate: string) => string | null;
  /** #16290 — o mesmo para o segundo box (entre USE MELHOR e RADAR). */
  refreshSegundoBox?: (cycle: string, sendIsoDate: string) => string | null;
  /** #16289 — roda o relink dos destaques sobre o HTML em uso ANTES de criar a
   * campanha. Devolve a linha do relatório ou `null`. Opcional: ausente = não
   * roda (testes). Nunca roda em `--dry-run`, nunca bloqueia. */
  relinkPreview?: (cycle: string) => string | null;
}

export function productionDeps(rootDir: string = ROOT): NovosRunDeps {
  return {
    rootDir,
    now: () => new Date(),
    exec: realExec(rootDir),
    isEnabled: () => isClariceNovosEnabled(rootDir),
    resolveEnvioCycle: () => mostRecentActiveClariceCycle(clariceActivityDepsFromDisk()),
    execMode: () => detectExecMode({ projectRoot: rootDir }),
    readDecisionDrift: () =>
      decisionDriftReportLines(() => fetchOpenIssuesWithTrustedComments(rootDir), productionToggleReader(rootDir)),
    readProdutoBoxWarning: (cycle, sendIsoDate) => readProdutoBoxLiveWarning(cycle, sendIsoDate, { rootDir }),
    refreshProdutoBox: (cycle, sendIsoDate) => refreshStaleProdutoBox(cycle, sendIsoDate, { rootDir }).message,
    refreshSegundoBox: (cycle, sendIsoDate) => refreshStaleSegundoBox(cycle, sendIsoDate, { rootDir }).message,
    relinkPreview: (cycle) => relinkPreviewInUse(monthlyDir(cycle), rootDir),
  };
}

// ---------------------------------------------------------------------------
// Relatório — markdown acumulado + registro (#3714) mesmo nos caminhos de
// abort (#4941 escopo 1: uma rodada agendada que aborta em silêncio é
// indistinguível de uma que não rodou — diferente da skill manual original,
// que só descrevia o Passo 7 no caminho feliz).
// ---------------------------------------------------------------------------

export interface NovosRunResult {
  code: 0 | 1 | 3 | 4 | 105;
  reportId: string;
  reportMarkdown: string;
}

class ReportBuilder {
  private lines: string[] = [];
  constructor(readonly title: string) {
    this.lines.push(`# ${title}`, "");
  }
  note(line: string): void {
    this.lines.push(`- ${line}`);
    console.error(line);
  }
  section(heading: string): void {
    this.lines.push("", `## ${heading}`, "");
  }
  build(): string {
    return this.lines.join("\n") + "\n";
  }
}

function writeAndRegisterReport(deps: NovosRunDeps, reportId: string, title: string, markdown: string): void {
  const dir = resolve(deps.rootDir, "data", "clarice-subscribers", "novos-reports");
  mkdirSync(dir, { recursive: true });
  const relPath = `data/clarice-subscribers/novos-reports/${reportId}.md`;
  writeFileSync(resolve(deps.rootDir, relPath), markdown, "utf8");
  const result = registerReport(deps.rootDir, { kind: "clarice-novos", sessionId: reportId, title, htmlPath: relPath });
  if (!result.ok) {
    console.error(`[clarice-novos-run] aviso: registro do relatório falhou (fail-soft, #3714): ${result.error}`);
  }
  // Fire-and-forget de propósito (mesmo padrão de send-edition-report.ts e
  // do --finalize de clarice-novos-html-state.ts) — o processo Node não
  // encerra até o fetch pendente do e-mail assentar, mesmo sem await.
}

/** #5405 — snapshot do desfecho desta invocação (consumido pelo alarme de
 * abort recorrente e pelo aviso do plan-wave). Nunca chamado em `--dry-run`
 * (mesma decisão de `writeNovosCutoff` acima — não é uma tentativa real). */
function noteRunStatus(
  deps: NovosRunDeps,
  now: Date,
  status: NovosRunStatusValue,
  detail?: string,
  stranded?: NovosStranded,
): void {
  const baseDir = novosStatusDir(deps);
  // #13098: o aviso de presos é campo à parte e atravessa as rodadas
  // seguintes (vazia, 105, envio de outra key) até a key presa sair.
  const carried = resolveStrandedCarry(readNovosRunStatus(baseDir)?.stranded, stranded, baseDir);
  writeNovosRunStatus(
    { status, checkedAt: now.toISOString(), detail: detail?.slice(0, 300), ...(carried ? { stranded: carried } : {}) },
    baseDir,
  );
}

function novosStatusDir(deps: NovosRunDeps): string {
  return resolve(deps.rootDir, "data", "clarice-subscribers");
}

// ---------------------------------------------------------------------------
// Passo runner — spawna, loga, e devolve o JSON parseado (ou lança NovosAbort
// se o exit code não for aceito por `okCodes`).
// ---------------------------------------------------------------------------

function step<T = unknown>(
  deps: NovosRunDeps,
  report: ReportBuilder,
  label: string,
  scriptRelPath: string,
  args: string[],
  okCodes: number[] = [0],
): { result: StepResult; json: T | undefined } {
  report.note(`▶ ${label}`);
  const result = deps.exec(scriptRelPath, args);
  if (result.stderr.trim()) console.error(result.stderr.trim());
  noteSubprocessWarnings(report, result.stderr); // #17767
  if (!okCodes.includes(result.code)) {
    const detail = result.stderr.trim().split("\n").slice(-6).join(" | ") || "(sem stderr)";
    throw new NovosAbort(`❌ ${label} falhou (exit ${result.code}): ${detail}`, {
      transientNetwork: subStepFailedByNetwork(result.stderr, result.stdout),
    });
  }
  return { result, json: parseStepJson<T>(result.stdout) };
}

// ---------------------------------------------------------------------------
// Orquestração principal — pura o suficiente pra ser testada com `exec`/`now`
// injetados, sem rede nem `data/` real.
// ---------------------------------------------------------------------------

export async function runNovos(argv: string[], deps: NovosRunDeps): Promise<NovosRunResult> {
  if (refuseDryRunValue(argv, "clarice-novos-run")) return { code: 1, reportId: "", reportMarkdown: "" }; // #17711
  const opts = parseNovosRunArgs(argv);
  const now = deps.now();
  const aammdd = todayAammdd(now);
  const report = new ReportBuilder(`diar.ia.br Clarice novos ${aammdd}`);
  // #13098: a partir do momento em que `clarice-build-segment` grava a
  // seleção no `sent-or-queued.json`, nenhuma rodada seguinte reseleciona
  // esses contatos: falha daí em diante é "presos", nunca retry.
  let selectionPersisted = false;
  let strandedKey: string | undefined;
  let strandedCycle: string | undefined;
  // #13098: presos de uma rodada anterior seguem no relatório até a key sair.
  const prevStranded = readNovosRunStatus(novosStatusDir(deps))?.stranded;
  if (prevStranded) {
    report.note(
      `⚠️  contatos PRESOS desde ${prevStranded.at}` +
        (prevStranded.key ? ` (key ${prevStranded.key}, ciclo ${prevStranded.cycle ?? "?"})` : "") +
        ` — ainda não disparados. Ver o relatório daquela rodada; depois de liberar a seleção, rode ` +
        `\`npx tsx scripts/lib/clarice-novos-run-status.ts --clear-stranded\`.`,
    );
  }

  // #10142 — alarme decisão×toggle ANTES do kill switch (só lê `gh` + os
  // arquivos de toggle; nenhuma chamada Stripe/MV/Brevo): uma decisão de
  // pausa do novos contradita por um toggle religado, ou "religar" × toggle
  // desligado, aparece também no relatório pausado.
  if (deps.readDecisionDrift) for (const line of deps.readDecisionDrift()) report.note(line);

  // --- Kill switch (#4941 E3) — ANTES de qualquer chamada Stripe/MV/Brevo. ---
  if (!deps.isEnabled()) {
    report.note(
      "⏸️  automação PAUSADA (data/clarice-novos-enabled.json ausente ou {enabled:false}) — " +
        "nenhuma chamada Stripe/MV/Brevo feita. Rode `npx tsx scripts/lib/clarice-novos-enabled.ts --set enabled --reason \"...\"` pra liberar.",
    );
    const reportId = `novos-${aammdd}-paused`;
    writeAndRegisterReport(deps, reportId, `diar.ia.br Clarice novos ${aammdd} — pausado`, report.build());
    return { code: 0, reportId, reportMarkdown: report.build() };
  }

  try {
    // --- Passo 0: preflight ---
    report.section("Passo 0 — Preflight");
    if (deps.execMode() !== "local") {
      throw new NovosAbort(
        "❌ exec-mode != local — esta rotina precisa do junction data/ (Stripe/Brevo/MV reais). " +
          "Não roda em sessão cloud.",
      );
    }
    for (const envVar of ["STRIPE_API_KEY", "BREVO_CLARICE_API_KEY", "MILLION_VERIFIER_API_KEY"]) {
      if (!process.env[envVar]) throw new NovosAbort(`❌ ${envVar} não definida.`);
    }
    // #13966: aborta antes de persistir seleção; a unit failed aciona o alarme existente.
    step(deps, report, "clarice-check-list-capacity", "scripts/clarice-check-list-capacity.ts", []);
    const stale = step(deps, report, "clarice-check-derived-stale", "scripts/clarice-check-derived-stale.ts", []);
    if (String(stale.result.stdout).trim() === "stale") {
      report.note("↻ store derivado stale — reingerindo (clarice-build-db.ts) antes de montar a rodada.");
      step(deps, report, "clarice-build-db (pré-stale)", "scripts/clarice-build-db.ts", []);
    }

    // --- Passo 1: delta Stripe → store ---
    report.section("Passo 1 — Delta Stripe → store");
    const deltaArgs = ["--execute", ...(opts.since ? ["--since", opts.since] : [])];
    const delta = step<{ since?: string; rows?: number }>(
      deps,
      report,
      "clarice-stripe-delta --execute",
      "scripts/clarice-stripe-delta.ts",
      opts.dryRun ? deltaArgs.filter((a) => a !== "--execute") : deltaArgs,
    );
    const since = delta.json?.since;
    if (!since) throw new NovosAbort("❌ clarice-stripe-delta não devolveu 'since' no resumo JSON — não dá pra prosseguir sem saber a janela usada.");
    report.note(`since efetivo: ${since} (${delta.json?.rows ?? "?"} cliente(s) no delta)`);
    // #5410: persiste o cutoff ANTES do semáforo (Passo 3) — se a rodada
    // abortar em vermelho, o cutoff já gravado impede `ramp-warm` de
    // absorver os cadastros desta janela em silêncio (fonte única
    // compartilhada com `isRampWarm`/`isNovos`, clarice-segment.ts). Pulado
    // em `--dry-run`: não é uma rodada real, não deve mexer no estado que a
    // rodada de produção lê.
    if (!opts.dryRun) {
      writeNovosCutoff(since, resolve(deps.rootDir, "data", "clarice-subscribers"), now);
    }
    step(deps, report, "clarice-build-db (pós-delta)", "scripts/clarice-build-db.ts", []);

    // --- Resolve {CICLO_ENVIO} — determinístico, ambiguidade aborta (#4941) ---
    const cicloEnvio = deps.resolveEnvioCycle();
    if (!cicloEnvio) {
      throw new NovosAbort(
        "❌ nenhum ciclo Clarice com atividade real em data/clarice-subscribers/ — não dá pra resolver " +
          "{CICLO_ENVIO} automaticamente (1ª rodada da automação numa base sem histórico precisa de setup manual).",
      );
    }
    report.note(`ciclo de envio resolvido: ${cicloEnvio}`);
    strandedCycle = cicloEnvio;

    if (opts.dryRun) {
      report.note("ℹ️  --dry-run: MV pulado (custo real de crédito, nunca gasto sem intenção).");
    } else {
      // --- Passo 2: MV roteado por cohort (guard de custo D8) ---
      report.section("Passo 2 — MV roteado por cohort");
      step(
        deps,
        report,
        "verify-emails-mv --since",
        "scripts/verify-emails-mv.ts",
        ["--since", since, "--cycle", cicloEnvio, ...(opts.confirm ? ["--confirm"] : [])],
      );
      step(deps, report, "clarice-build-db (pós-MV, #4362)", "scripts/clarice-build-db.ts", []);
    }

    // --- Grupo novos (D13) ---
    // Sem `--hold juridico` desde #10104 (decisão do editor, 13/10/2026): a
    // reserva do cohort jurídico (#4542) deixou de valer e os retidos voltam
    // às seleções. A infra genérica de `--hold` (scripts/lib/clarice-hold.ts)
    // continua disponível, só não é mais aplicada aqui.
    // #17687: a key sai ANTES de a seleção ser gravada (abortar depois prende o
    // lote). Sem key, o segmento só conta (--dry-run): havendo contato, exit 1
    // sem ninguém preso; sem contato, a falha vira aviso.
    let resolvedKey: string | undefined;
    let keyFailure: NovosAbort | undefined;
    if (!opts.dryRun) {
      report.section("Passo 3a — Key da campanha");
      try {
        const keyStep = step<{ key: string }>(
          deps,
          report,
          "clarice-novos-resolve-key",
          "scripts/clarice-novos-resolve-key.ts",
          ["--cycle", cicloEnvio, "--date", aammdd],
        );
        resolvedKey = keyStep.json?.key;
        if (!resolvedKey) throw new NovosAbort("❌ clarice-novos-resolve-key não devolveu 'key' no resumo JSON.");
        report.note(`key resolvida: ${resolvedKey}`);
      } catch (e) {
        if (!(e instanceof NovosAbort)) throw e;
        keyFailure = e;
      }
    }

    report.section("Passo 3 — Grupo 'novos' (D13)");
    const segmentArgs = [
      "--group",
      "novos",
      "--since",
      since,
      "--cycle",
      cicloEnvio,
      ...(opts.dryRun || keyFailure ? ["--dry-run"] : []),
      ...(opts.force ? ["--force"] : []),
    ];
    const segment = step<{ selected?: number; deferred_by_cap?: number }>(
      deps,
      report,
      "clarice-build-segment --group novos",
      "scripts/clarice-build-segment.ts",
      segmentArgs,
    );
    // #13098: exit 0 sem resumo legível pode ter gravado a seleção; tratar
    // como vazia esconderia contatos presos. Aborta como presos.
    if (keyFailure) {
      // Só `selected: 0` explícito prova que não há o que enviar.
      if (segment.json?.selected !== 0) throw keyFailure;
      report.note(`⚠️  sem contato novo, mas a próxima rodada com contato vai abortar: ${keyFailure.message}`);
    }
    if (!opts.dryRun && typeof segment.json?.selected !== "number") {
      selectionPersisted = true;
      throw new NovosAbort(
        "❌ clarice-build-segment saiu 0 sem o resumo JSON com 'selected' — a seleção pode ter sido gravada no " +
          "sent-or-queued.json; abortando em vez de tratar como rodada vazia.",
      );
    }
    const selected = segment.json?.selected ?? 0;
    report.note(`grupo 'novos': ${selected} contato(s) selecionado(s).`);
    // #5922 item 6 — auto-fatiamento do D13: o build-segment fatiou pro topo
    // do teto em vez de abortar. A nota tem que ser honesta sobre o limite do
    // "próxima rodada": o default de --since do delta é MAX(created)-2d, então
    // excedente com `created` mais antigo que isso NÃO volta sozinho na janela.
    if (segment.json?.deferred_by_cap) {
      report.note(
        `✂️  D13 auto-fatiamento (#5922): ${segment.json.deferred_by_cap} contato(s) ficaram pra próxima rodada ` +
          `(teto de 500 por rodada). Atenção: quem tiver 'created' mais antigo que a janela do próximo delta ` +
          `(MAX(created)-2d) sai da fila 'novos' sem envio — backlog grande pede intervenção manual.`,
      );
    }

    if (!opts.dryRun && selected > 0) selectionPersisted = true;

    if (selected === 0) {
      report.note("ℹ️  0 contato(s) — rodada vazia, não é erro. Nada a importar/disparar.");
      const reportId = `novos-${aammdd}-empty`;
      writeAndRegisterReport(deps, reportId, `diar.ia.br Clarice novos ${aammdd} — 0 contatos`, report.build());
      noteRunStatus(deps, now, "empty");
      return { code: 0, reportId, reportMarkdown: report.build() };
    }

    if (opts.dryRun) {
      report.note("ℹ️  --dry-run: parando aqui (Passos 0-3) — nenhuma lista/campanha criada, nada enviado.");
      const reportId = `novos-${aammdd}-dry-run`;
      writeAndRegisterReport(deps, reportId, `diar.ia.br Clarice novos ${aammdd} — dry-run`, report.build());
      return { code: 0, reportId, reportMarkdown: report.build() };
    }

    // --- Passo 4: import Brevo ---
    report.section("Passo 4 — Import Brevo");
    const key = resolvedKey!; // definida: sem key, a rodada saiu acima (abort ou vazia)
    strandedKey = key;

    const folderStep = step<ResolveFolderResult>(
      deps,
      report,
      "clarice-resolve-folder",
      "scripts/clarice-resolve-folder.ts",
      ["--name", "Clarice novos"],
    );
    const folderId = folderStep.json?.folderId ?? 1;

    step(
      deps,
      report,
      "clarice-import-waves --group novos --execute",
      "scripts/clarice-import-waves.ts",
      [
        "--cycle",
        cicloEnvio,
        "--group",
        "novos",
        "--key",
        key,
        // #4949 review (achado 1, correctness): --label precisa carregar a
        // MESMA key resolvida acima, não só a data — sem isso, um retry no
        // mesmo dia (resolveNovosKey já sufixa -2/-3) gera o mesmo nome de
        // lista Brevo da 1ª tentativa (label + wave.key + wave.desc do
        // grupo 'novos' são todos constantes por dia em resolveListName), e
        // o pré-flight de idempotência de clarice-import-waves.ts aborta
        // com "lista já existe" — derrotando o propósito do sufixo de key.
        "--label",
        `Novos ${ddmm(todayPartsBrt(now))} (${key})`,
        "--folder-id",
        String(folderId),
        // #5922 item 7 ("roda sempre"): retry no mesmo dia depois de falha
        // estrutural tardia (o abort real de 260821) REUSA a lista existente
        // em vez de abortar no pré-flight de duplicata.
        "--reuse-existing",
        "--execute",
      ],
    );

    // --- Passo 5: resolver a edição + criar a campanha (sem data) ---
    report.section("Passo 5 — Resolver edição + criar campanha");
    const cycleStep = step<ResolveLatestMonthlyCycleResult>(
      deps,
      report,
      "clarice-novos-resolve-cycle",
      "scripts/clarice-novos-resolve-cycle.ts",
      opts.subject ? ["--subject", opts.subject] : [],
    );
    const cicloMensal = cycleStep.json?.cycle;
    const assunto = opts.subject || cycleStep.json?.subject;
    if (!cicloMensal || !assunto) throw new NovosAbort("❌ clarice-novos-resolve-cycle não devolveu 'cycle'/'subject' no resumo JSON.");
    if (cycleStep.json?.fallback) report.note(`⚠️  ciclo mais recente não estava pronto — caiu em ${cicloMensal} (D3, registrado).`);
    report.note(`ciclo mensal (conteúdo): ${cicloMensal} — assunto: "${assunto}"`);
    // #14962: o novos dispara hoje com o HTML já renderizado; box vencido
    // (ou trocado na agenda) sai igual sem este aviso.
    // #16109: antes do aviso, tenta trocar sozinho (fora de --dry-run).
    const refreshMsg = opts.dryRun ? null : deps.refreshProdutoBox?.(cicloMensal, todayIsoBrt(now));
    if (refreshMsg) report.note(`⚠️  ${refreshMsg}`);
    // #16290: depois do box de produto, que re-renderiza o mesmo HTML.
    const segundoMsg = opts.dryRun ? null : deps.refreshSegundoBox?.(cicloMensal, todayIsoBrt(now));
    if (segundoMsg) report.note(`⚠️  ${segundoMsg}`);
    const boxWarning = deps.readProdutoBoxWarning?.(cicloMensal, todayIsoBrt(now));
    if (boxWarning) report.note(`⚠️  ${boxWarning}`);
    // #16289: depois da troca de box (que re-renderiza) e antes do --create.
    const relinkMsg = opts.dryRun ? null : deps.relinkPreview?.(cicloMensal);
    if (relinkMsg) report.note(`⚠️  ${relinkMsg}`);

    const contentCycleArgs = cicloMensal === cicloEnvio ? [] : ["--content-cycle", cicloMensal];
    step(
      deps,
      report,
      "clarice-schedule-group --create",
      "scripts/clarice-schedule-group.ts",
      [
        "--cycle",
        cicloEnvio,
        ...contentCycleArgs,
        "--group",
        "novos",
        "--key",
        key,
        "--subject",
        assunto,
        "--create",
        // #6414: 'novos' é disparo imediato (não-agendado), nunca faz parte
        // do teste de HORÁRIO da rampa (#5140) — o guard #6307/#6308 dispara
        // porque a key de 'novos' nunca carrega sufixo -H{HH} (não passa por
        // clarice-split-group-cells.ts). Escapar sempre, não condicional.
        "--ignore-hour-test",
      ],
    );

    // --- Passo 6: test email condicional (D12) + envio imediato ---
    report.section("Passo 6 — Test email (D12) + envio");
    const htmlState = step<{ shouldSendTest: boolean }>(
      deps,
      report,
      "clarice-novos-html-state",
      "scripts/clarice-novos-html-state.ts",
      ["--cycle", cicloMensal],
    );
    // #4949 review (silent-failure, achado 3): default TRUE quando o JSON
    // não parseou (`?? true`) — D12 é só uma otimização (pular test email
    // redundante), nunca uma trava de segurança; na dúvida, mandar o test
    // email A MAIS é o lado seguro, o oposto de pular silenciosamente um
    // teste que devia ter rodado.
    if (htmlState.json?.shouldSendTest ?? true) {
      step(
        deps,
        report,
        "clarice-schedule-group --send-test",
        "scripts/clarice-schedule-group.ts",
        ["--cycle", cicloEnvio, ...contentCycleArgs, "--group", "novos", "--key", key, "--send-test"],
      );
    } else {
      report.note("↷ SHA do HTML idêntico à última rodada (D12) — pulando --send-test.");
    }

    const sendNow = deps.exec("scripts/clarice-schedule-group.ts", [
      "--cycle",
      cicloEnvio,
      ...contentCycleArgs,
      "--group",
      "novos",
      "--key",
      key,
      "--send-now",
    ]);
    if (sendNow.stderr.trim()) console.error(sendNow.stderr.trim());
    noteSubprocessWarnings(report, sendNow.stderr);
    const sendJson = parseStepJson<InvocationSummary>(sendNow.stdout);
    const reportIdSent = key; // key já inclui o prefixo "novos-" (resolveNovosKey)

    if (sendNow.code === 2) {
      report.note(
        `⚠️  disparo INCERTO — POST sendNow aceito (ou com erro de rede após possível aceite, #9699) mas GET-verify não confirmou status terminal ` +
          `(status="${sendJson?.status ?? "?"}"). NÃO declarado como sucesso. A rodada de amanhã reconcilia ` +
          `(idempotente por key/campanha, re-tentar --send-now é seguro).`,
      );
      touchLastRunAt(novosStatusDir(deps)); // #7765 — exit 3: rodou, não confirmou envio; atualiza lastRunAt
      writeAndRegisterReport(deps, reportIdSent, `diar.ia.br Clarice novos ${aammdd} — disparo incerto`, report.build());
      noteRunStatus(deps, now, "uncertain");
      return { code: NOVOS_SENDNOW_UNCERTAIN_EXIT_CODE, reportId: reportIdSent, reportMarkdown: report.build() };
    }
    if (sendNow.code !== 0) {
      throw new NovosAbort(`❌ clarice-schedule-group --send-now falhou (exit ${sendNow.code}): ${sendNow.stderr.trim().split("\n").slice(-6).join(" | ")}`);
    }
    // #4949 review (correctness, achado 2): exit 0 do sub-script não é, por
    // si só, garantia de "sent" — `checkSendNowGuard` pode devolver exit 0
    // sem re-disparar quando o status AO VIVO já é "queued" (retry manual
    // da MESMA key/campanha, fora do fluxo deste orquestrador — que sempre
    // resolve uma key nova, mas um chamador direto de
    // clarice-schedule-group.ts poderia). Tratar como incerto (código 3) em
    // vez de assumir sucesso — nunca declarar "confirmado" sem o status
    // literal "sent" no resumo.
    if (sendJson?.status !== "sent") {
      report.note(
        `⚠️  --send-now saiu exit 0 mas status="${sendJson?.status ?? "desconhecido"}" (esperado "sent") — ` +
          `tratando como disparo INCERTO por segurança, não declarando sucesso.`,
      );
      touchLastRunAt(novosStatusDir(deps)); // #7765 — exit 3: rodou, não confirmou envio; atualiza lastRunAt
      writeAndRegisterReport(deps, reportIdSent, `diar.ia.br Clarice novos ${aammdd} — disparo incerto`, report.build());
      noteRunStatus(deps, now, "uncertain");
      return { code: NOVOS_SENDNOW_UNCERTAIN_EXIT_CODE, reportId: reportIdSent, reportMarkdown: report.build() };
    }
    report.note(`✅ disparo confirmado (status="sent") — ${selected} contato(s).`);
    // #10179: o relatório diz se a frase do "quero" entrou neste envio.
    if (sendJson.envioIndex !== undefined) {
      report.note(describeQueroOutcome(sendJson.envioIndex, sendJson.queroIncluded === true));
    }

    if (!sendJson?.listId || !sendJson?.campaignId) {
      // #4949 review (silent-failure, achado 2): NÃO usar NovosAbort aqui —
      // o disparo já aconteceu (irreversível), então o resultado desta
      // rodada é SUCESSO, mesmo que o --finalize não tenha os dados pra
      // rodar. Lançar faria o catch externo reportar "abortado", misreportando
      // um envio real como falha.
      report.note(
        `⚠️  disparo confirmado mas o resumo de --send-now não trouxe listId/campaignId ` +
          `(listId=${sendJson?.listId}, campaignId=${sendJson?.campaignId}) — --finalize NÃO rodado nesta ` +
          `rodada (state fica com o SHA/sentCount desatualizados, sem afetar o envio já feito). Rode manualmente: ` +
          `clarice-novos-html-state.ts --cycle ${cicloMensal} --finalize --list-id N --campaign-id N --sent-count ${selected}`,
      );
      writeAndRegisterReport(deps, reportIdSent, `diar.ia.br Clarice novos ${aammdd} — ${selected} contato(s)`, report.build());
      noteRunStatus(deps, now, "sent");
      return { code: 0, reportId: reportIdSent, reportMarkdown: report.build() };
    }

    // #4949 review (silent-failure, achado 2): --finalize é uma escrita
    // LOCAL de state (SHA/sentCount/D12) — se ela falhar depois do disparo
    // já confirmado, o resultado da rodada continua sendo SUCESSO (o envio
    // real já aconteceu e é irreversível). Capturado localmente, nunca
    // propagado pro catch externo (que reportaria "abortado" por cima de
    // um envio bem-sucedido).
    try {
      step(
        deps,
        report,
        "clarice-novos-html-state --finalize",
        "scripts/clarice-novos-html-state.ts",
        [
          "--cycle",
          cicloMensal,
          "--finalize",
          "--list-id",
          String(sendJson.listId),
          "--campaign-id",
          String(sendJson.campaignId),
          "--sent-count",
          String(selected),
        ],
      );
    } catch (finalizeError) {
      report.note(
        `⚠️  disparo confirmado (${selected} contato(s)) mas --finalize falhou: ` +
          `${(finalizeError as Error).message} — state (SHA/sentCount) fica desatualizado, sem afetar o ` +
          `envio já feito. Rode manualmente: clarice-novos-html-state.ts --cycle ${cicloMensal} --finalize ` +
          `--list-id ${sendJson.listId} --campaign-id ${sendJson.campaignId} --sent-count ${selected}`,
      );
    }

    writeAndRegisterReport(deps, reportIdSent, `diar.ia.br Clarice novos ${aammdd} — ${selected} contato(s)`, report.build());
    noteRunStatus(deps, now, "sent");
    return { code: 0, reportId: reportIdSent, reportMarkdown: report.build() };
  } catch (e) {
    const abort =
      e instanceof NovosAbort
        ? e
        : new NovosAbort(`❌ erro inesperado: ${(e as Error).message}`, {
            transientNetwork: subStepFailedByNetwork(String((e as Error)?.stack ?? e)),
          });
    report.note(abort.message);
    const code = resolveNovosAbortExitCode(abort, selectionPersisted);
    if (code === NOVOS_STRANDED_SELECTION_EXIT_CODE) {
      // #17767: na recusa do --create a campanha existe na cópia; disparar ou liberar agora erraria.
      const how = abort.message.includes(CONFLICT_COPY_WARNING_PREFIX)
        ? `Siga o "O que fazer" do aviso acima (key ${strandedKey}); não dispare nem libere a seleção antes disso.`
        : strandedKey
        ? `Confira a campanha da key ${strandedKey} na Brevo e dispare com clarice-schedule-group.ts ` +
          `--group novos --key ${strandedKey} --send-now (o guard de envio recusa um 2º POST), ou libere a ` +
          `seleção com clarice-unblock-orphaned-selections.ts.`
        : `A key não chegou a ser resolvida: libere a seleção com clarice-unblock-orphaned-selections.ts.`;
      report.note(
        `🚨 contatos PRESOS (#13098): a seleção desta rodada já está no sent-or-queued.json e nenhuma rodada ` +
          `seguinte vai reselecioná-los. ${how}`,
      );
    } else if (code === TRANSIENT_NETWORK_EXIT_CODE) {
      report.note("↻ queda de rede antes da seleção: nada selecionado nem enviado; a unit tenta de novo (#13017).");
    }
    const reportId = `novos-${aammdd}-abort`;
    writeAndRegisterReport(deps, reportId, `diar.ia.br Clarice novos ${aammdd} — abortado`, report.build());
    // #5405: nunca gravado em --dry-run (não é uma tentativa de produção) —
    // mesma decisão de `writeNovosCutoff`. Kill switch pausado nunca chega
    // aqui (retorna antes do try). O status continua registrando erros reais;
    // o antigo status `semaphore-red` não é mais produzido desde #5660.
    if (!opts.dryRun) {
      const stranded: NovosStranded | undefined =
        code === NOVOS_STRANDED_SELECTION_EXIT_CODE
          ? {
              at: now.toISOString(),
              ...(strandedKey ? { key: strandedKey } : {}),
              ...(strandedCycle ? { cycle: strandedCycle } : {}),
              detail: abort.message.slice(0, 300),
            }
          : undefined;
      noteRunStatus(deps, now, "other-error", abort.message, stranded);
    }
    return { code, reportId, reportMarkdown: report.build() };
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (isMainModule(import.meta.url)) {
  const deps = productionDeps(ROOT);
  runNovos(process.argv.slice(2), deps)
    .then((r) => {
      // #4949 review (silent-failure, achado 1, HIGH): `process.exit()` no
      // sucesso força o shutdown do libuv ANTES do fetch pendente do e-mail
      // de notificação (fire-and-forget em writeAndRegisterReport) assentar
      // — mesma classe de bug já corrigida caso a caso neste repo (#1401,
      // #4638, #4651, consolidada em `runMain`/exit-handler.ts #4653).
      // `process.exitCode` deixa o event loop drenar sozinho: o processo
      // termina com o código certo assim que não sobrar handle pendente,
      // sem matar o e-mail no meio do caminho.
      process.exitCode = r.code;
    })
    .catch((e) => {
      console.error(String((e as Error)?.stack || e));
      process.exitCode = 1;
    });
}
