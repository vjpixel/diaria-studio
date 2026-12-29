#!/usr/bin/env node
/**
 * stage-0-run.ts (#5415, incremento 1/3 — só Stage 0)
 *
 * Orquestrador DETERMINÍSTICO do Stage 0 (Preflight) do orchestrator
 * diar.ia.br (`.claude/agents/orchestrator-stage-0-preflight.md`) — mesmo
 * padrão de `scripts/clarice-novos-run.ts` (#4941) e `scripts/audience-run.ts`
 * (#5192): a versão em prosa tem o LLM top-level como *glue* puro entre ~24
 * chamadas Bash sem NENHUM julgamento editorial (Stage 0 é setup/checks, zero
 * seleção de conteúdo) — exceto os pings de MCP (Chrome/Gmail/Beehiiv), que
 * só são alcançáveis de dentro de uma sessão de agente com esses conectores,
 * nunca de um processo Node puro.
 *
 * ═══════════════════════════════════════════════════════════════════════
 * ESCOPO — o que este script cobre e o que continua exigindo o orchestrator
 * ═══════════════════════════════════════════════════════════════════════
 *
 * COBERTO (determinístico, sem MCP):
 *   0a. Resolver {EDITION_DIR}, edition_iso, anchor_iso, cutoff_iso, mkdir.
 *   0b-bis. Auto-capture de newsletters (Gmail REST via OAuth local — NÃO é
 *           MCP, é a mesma distinção que `scripts/fetch-newsletter-threads.ts`
 *           já faz).
 *   0c. Log de início + preflight-external-locks.ts (OAuth Google + Wrangler
 *       + API keys — os 3 sub-checks que SÃO determinísticos; os conectores
 *       MCP dentro desse mesmo script já voltam "unchecked" por design) +
 *       check-cloudflare-token.ts + clarice-healthcheck.ts (ambos HTTPS ping
 *       direto, não MCP) + init/reconcile/mark-running de stage-status.md.
 *   0d. refresh-dedup.ts.
 *   0d.bis. maintain-valid-editions-window.ts — HALT obrigatório (banner
 *           renderizado) se o script sinalizar `read_failed` ou qualquer
 *           outro erro, idêntico à regra em prosa (nunca bypassa mesmo com
 *           `--auto-approve`).
 *   0e-0h (batch paralelo, igual à prosa "1 mensagem, 4 Bash calls"):
 *     0e. merge-local-pending.ts
 *     0f. sync-eia-used.ts
 *     0g. check-dedup-freshness.ts (staleness vira `pendingHumanDecision`,
 *         nunca aborta sozinho — a confirmação [c/a] é decisão do editor)
 *     0h.1 + 0h.3. kit-sync.ts (#7570, mesmo batch, escritor de
 *         `data/kit-cache/broadcasts/`) + build-link-ctr.ts (o 0h.2,
 *         enrichment via subagent `beehiiv-clicks-enricher`, foi aposentado
 *         no #11225; clicks/stats do Kit são REST comum buscados no próprio
 *         kit-sync). O beehiiv-sync.ts saiu do lote no #14114: a Beehiiv é
 *         arquivo histórico desde o #11225, o cache `data/beehiiv-cache/` não
 *         muda mais e os leitores o leem como acervo congelado. Refresh
 *         manual, quando preciso: `npm run beehiiv-sync`.
 *   0i. update-audience.ts + snapshot-audience-profile.ts (sequencial, após
 *       o batch) + commit-audience-snapshot.ts (#11733: abre/atualiza a PR
 *       do snapshot a partir de um worktree temporário, fail-soft).
 *   0j. find-pending-issue-drafts.ts (script). Se vazio, no-op. Se não-vazio,
 *       NUNCA dispara o subagent `auto-reporter` sozinho — isso exige decisão
 *       humana (s/n/d) — vira `pendingHumanDecision`.
 *   0k. Verificação FB + LinkedIn/Instagram/Threads da edição anterior
 *       (find-last-edition-with-fb.ts + verify-facebook-posts.ts +
 *       verify-social-worker-dispatch.ts + reconcile-social-permalinks.ts,
 *       que confere no feed da conta, #13009) — 100% script, sem MCP.
 *   0l. check-prev-social-status.ts (`--json`) — 100% script; vira nota só
 *       com findings (#13008). `--weekly-root data/weekly` (#14982) também
 *       acusa o carrossel semanal do TikTok adiado e nunca reexecutado.
 *   0o. Entrega por provedor (#7021, reduzido em #7402) —
 *       find-last-edition-with-kit.ts resolve a edição anterior com canal Kit
 *       despachado; kit-provider-split.ts --edition mede entrega/abertura por
 *       provedor e persiste em data/kit-delivery/history.jsonl. A proposta de
 *       onda do aquecimento Gmail (antiga 0o.2) saiu em 04/09/2026 — a coorte
 *       dos 311 recusados pelo Gmail (#6504) esgotou na migração do #7386.
 *       Fail-soft em cada ponto (sem edição anterior com Kit, broadcast sem
 *       métrica) — nunca bloqueia, nunca lê ausência de dado como "ok".
 *   0p. check-raffle-month.ts (#11896) — `raffle.sorteio_do_mes` contra a
 *       data da edição. Nos últimos dias do mês, sem o mês seguinte
 *       configurado → nota + warn. Na 1ª edição do mês com o mês velho
 *       (condição em que o Stage 3 para) → `pendingHumanDecision` pedindo o
 *       dia do sorteio. Fail-soft: nunca aborta o Stage 0.
 *   0z. check-invariants.ts --stage 0 (abort duro se exit 1) + mark stage 0
 *       done + capture-stage-usage.ts.
 *
 * NÃO COBERTO — delegado ao orchestrator, NUNCA simulado aqui:
 *   0c (2 pings MCP): `mcp__claude-in-chrome__tabs_context_mcp`,
 *       `mcp__claude_ai_Gmail__list_labels`. Só alcançáveis de dentro de uma
 *       sessão com esses conectores — este script não tenta. Ver "Design de
 *       2 fases" abaixo. O ping da Beehiiv (`get_current_user`) saiu no
 *       #11225: a conta é só arquivo histórico (não envia desde #7388) e o
 *       conector fora do ar nunca pode bloquear a edição — `--mcp-beehiiv`
 *       continua aceito por compatibilidade, mas é opcional.
 *   0h.4. Drain de exit-history via `Agent(subagent_type="beehiiv-exit-
 *       history-drain")` (#10710/#7248) — o script só decide se precisa
 *       (`planExitHistoryDispatch`: manifest ausente/incompleto) e devolve
 *       o `pendingAgentDispatch`; o orchestrator despacha.
 *   0j (decisão humana s/n/d) e o dispatch do agent `auto-reporter` em si —
 *       o script só detecta e relata via `pendingHumanDecision`.
 *   0n. Detecção de falhas de CI via Gmail MCP (`search_threads`/
 *       `get_thread`) — 100% MCP, nunca script.
 *   0-replies. Rascunho de respostas a assinantes — MCP (Gmail) + gate
 *       humano (`AskUserQuestion`) + `mcp__claude_ai_Gmail__create_draft` —
 *       lógica fortemente interativa, fora de escopo desta unidade (ver
 *       issue #5415, "onde o playbook tem julgamento ambíguo, preservar o
 *       comportamento mais conservador" → não tentar).
 *   0m. Auto-reporter final — só roda depois do Stage 4 (não é trabalho do
 *       Stage 0 em si, é uma nota de preparação no playbook).
 *
 * ═══════════════════════════════════════════════════════════════════════
 * DESIGN DE 2 FASES (por causa dos 2 pings MCP no meio de 0c)
 * ═══════════════════════════════════════════════════════════════════════
 *
 *   `--phase preflight` — roda 0a + os 3 checks HTTPS de 0c (locks, Cloudflare,
 *     Clarice REST) SEM nenhuma escrita em disco (mkdir/log/stage-status/
 *     0b-bis ficam para a fase `continue`) e devolve um JSON pedindo ao
 *     orchestrator para fazer os 2 pings MCP e invocar de novo com os
 *     resultados. Mesmo padrão de `audience-run.ts --resolve-only`.
 *
 *   `--phase continue --mcp-chrome <bool> --mcp-gmail <bool> [--mcp-beehiiv <bool>]`
 *     — roda a fase A de novo (idempotente — todos HTTPS reads, seguro
 *     repetir), agora COM escrita (mkdir, log-event, stage-status,
 *     0b-bis), persiste `preflight-state.json` com os 6 sinais, e continua
 *     0d → 0z. É a chamada "de verdade": o orchestrator só entra aqui depois
 *     de ter feito os 2 pings MCP.
 *
 * Cada sub-script é invocado por SPAWN (`process.execPath --import tsx`,
 * nunca `npx tsx` — guard #4343), nunca por import — preserva o contrato de
 * exit code + stdout de cada sub-script, sem duplicar guards internos.
 * Exceção estreita (#14525/#14599): `scripts/lib/stage-run-inprocess.ts`
 * roda no mesmo processo os contratos exatos de log-event,
 * find-current-edition --resolve e update-stage-status, com o mesmo
 * exit code + stdout/stderr; o banner de halt sem e-mail também
 * (`scripts/stage-run-inprocess-handlers.ts`); o resto segue por spawn.
 *
 * Exit codes:
 *   0 — sucesso (preflight concluído / continue concluído, mesmo com
 *       `pendingHumanDecision`/`pendingAgentDispatch` pendentes — isso não é
 *       falha, é trabalho que o orchestrator ainda precisa fazer)
 *   1 — erro duro (sub-script obrigatório falhou — refresh-dedup, check-
 *       invariants exit 1, exceção inesperada)
 *   2 — HALT obrigatório (0d.bis sinalizou read_failed ou erro — banner já
 *       renderizado, incluído em `haltRequired` no JSON de saída; nunca
 *       bypassa mesmo com `--auto-approve`, mesma regra do playbook)
 *
 * Uso:
 *   npx tsx scripts/stage-0-run.ts --phase preflight --edition AAMMDD \
 *     [--window-days N] [--auto-approve] [--pre-gate] [--now ISO]
 *
 *   npx tsx scripts/stage-0-run.ts --phase continue --edition AAMMDD \
 *     --mcp-chrome true|false --mcp-gmail true|false [--mcp-beehiiv true|false] \
 *     [--window-days N] [--auto-approve] [--pre-gate] [--now ISO]
 *
 * @see .claude/agents/orchestrator-stage-0-preflight.md (playbook em prosa —
 *      espelha este script; NÃO editado nesta unidade — o cutover do
 *      orchestrator para chamar este script é decisão separada, feita numa
 *      unidade de acompanhamento depois de validar isto isoladamente)
 * @see scripts/clarice-novos-run.ts (padrão de referência, #4941)
 * @see scripts/audience-run.ts (padrão de 2 fases pra dependência MCP-only, #5192)
 */
import { FB_CREDENTIALS_FILE, resolveSecretFile } from "./lib/secret-files.ts";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve, win32 as pathWin32 } from "node:path";
import { fileURLToPath } from "node:url";
import { tryStageRunInProcess } from "./lib/stage-run-inprocess.ts";
import { registerFbLookupInProcess, registerHaltBannerInProcess } from "./stage-run-inprocess-handlers.ts";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { loadProjectEnv } from "./lib/env-loader.ts";
import { type FacebookCredentialsFile, loadFacebookPagesConfig, resolveFacebookPages } from "./lib/facebook-pages.ts";
import { CAPTURE_EMPTY_MESSAGE, evaluateCaptureYield } from "./lib/newsletter-capture-yield.ts";
import { type CaptureFailureSentinel, captureFailedSentinelPath } from "./lib/newsletter-capture-failure.ts";
import { approvedSenders, classifySender, resolveSenderRegistry, type SenderRegistry } from "./lib/newsletter-senders.ts";
import { EXIT_HISTORY_MANIFEST_REL_PATH, exitHistoryDrainStatus } from "./lib/beehiiv-exit-history.ts";
import {
  formatPrevSocialSummary,
  formatWeeklyDeferredSummary,
  type PrevSocialReport,
  type WeeklyDeferredFinding,
} from "./lib/prev-social-status.ts";
import { emitStepTimings, StepTimingRecorder } from "./lib/runner-step-timings.ts";
import { DEFAULT_WINDOW_DAYS } from "./lib/research-window.ts"; // #16603

// Mesma disciplina do #4983 (clarice-novos-run.ts) — carregar .env ANTES de
// qualquer outro código, em module scope.
loadProjectEnv();

// fileURLToPath() em vez de `new URL("..", import.meta.url).pathname` —
// evita a dobra de drive letter no Windows (ver nota em brevo-diaria-run.ts).
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------
// Spawn de sub-script — sync (sequencial) e async (batch paralelo 0e-0h).
// Ambos injetáveis pra teste (nenhum spawn real nos testes).
// ---------------------------------------------------------------------------

export interface StepResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `label` (opcional) só serve à medição por passo (#14032); o spawn real ignora. */
export type ExecFn = (scriptRelPath: string, args: string[], label?: string) => StepResult;
export type AsyncExecFn = (scriptRelPath: string, args: string[], label?: string) => Promise<StepResult>;

registerHaltBannerInProcess(); // #14599: banner sem e-mail no mesmo processo
registerFbLookupInProcess();
export function realExec(rootDir: string): ExecFn {
  return (scriptRelPath, args) => {
    const inProcess = tryStageRunInProcess(scriptRelPath, args, rootDir); // #14525/#14599
    if (inProcess) return inProcess;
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

/** Versão assíncrona — usada só no batch 0e-0h pra ganhar concorrência real
 * (mesmo ganho de wall-clock que a prosa descreve como "1 mensagem, 4 Bash
 * calls"). `spawnSync` bloqueia o event loop; `spawn` não. */
export function realExecAsync(rootDir: string): AsyncExecFn {
  return (scriptRelPath, args) =>
    new Promise((resolvePromise) => {
      const abs = resolve(rootDir, ...scriptRelPath.split("/"));
      let stdout = "";
      let stderr = "";
      let child;
      try {
        child = spawn(process.execPath, ["--import", "tsx", abs, ...args], { cwd: rootDir });
      } catch (e) {
        resolvePromise({ code: 1, stdout: "", stderr: `ERRO: o passo nao executou (falha de spawn): ${(e as Error).message}\n` });
        return;
      }
      child.stdout?.on("data", (d) => (stdout += String(d)));
      child.stderr?.on("data", (d) => (stderr += String(d)));
      child.on("error", (err) => {
        resolvePromise({ code: 1, stdout, stderr: stderr + `\nERRO: o passo nao executou (falha de spawn): ${err.message}\n` });
      });
      child.on("close", (code) => {
        resolvePromise({ code: code ?? 1, stdout, stderr });
      });
    });
}

/** Extrai o primeiro bloco JSON de stdout — mesmo helper de clarice-novos-run.ts. */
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
// Abort tipado.
// ---------------------------------------------------------------------------

/** Sempre `code: 1` — o HALT (código 2, 0d.bis) NUNCA passa por exceção, é
 * um `return` antecipado dentro de `runContinue` (não é um erro de código,
 * é um resultado operacional que precisa do JSON completo — `editionDir`,
 * `haltRequired` etc — no retorno, o que uma exceção capturada no topo não
 * carregaria sem duplicar campos). Mesma lição já documentada em
 * `NovosAbort` (`scripts/clarice-novos-run.ts`, achado do review #4949):
 * um tipo `1 | 2` aqui sugeriria uma uniformidade que não existe no
 * controle de fluxo real. */
export class Stage0Abort extends Error {
  readonly code = 1 as const;
  constructor(message: string) {
    super(message);
    this.name = "Stage0Abort";
  }
}

// ---------------------------------------------------------------------------
// Datas — edition_iso / anchor_iso / cutoff_iso (#560, seção 0a do playbook).
// ---------------------------------------------------------------------------

const AAMMDD_RE = /^\d{6}$/;

export function editionIsoFromAammdd(aammdd: string): string {
  if (!AAMMDD_RE.test(aammdd)) {
    throw new Stage0Abort(`edition inválido — esperado AAMMDD (6 dígitos), recebido: "${aammdd}"`);
  }
  return `20${aammdd.slice(0, 2)}-${aammdd.slice(2, 4)}-${aammdd.slice(4, 6)}`;
}

export function isoDateOnly(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Subtrai `days` de `anchorIso` (formato YYYY-MM-DD), em UTC — mesma
 * semântica do snippet `node -e` do playbook (`setUTCDate`). */
export function subtractDaysIso(anchorIso: string, days: number): string {
  const d = new Date(`${anchorIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return isoDateOnly(d);
}

/**
 * #9584: janela default (`since_hours`) efetiva do auto-capture de
 * newsletters (0b-bis), derivada do dia da semana da EDIÇÃO.
 *
 * Edições de segunda e terça têm janela de pesquisa de 4 dias (regra
 * "Dentro da janela de publicação", `context/editorial-rules.md` — segunda:
 * quinta→segunda; terça: sexta→terça). A captura roda na véspera (domingo /
 * segunda à noite) e, com o `since_hours` fixo de 48h, só enxergava ~2 dias —
 * o que as newsletters mandaram na quinta/sexta ficava de fora (edição 261005:
 * 6 de 15 senders perdidos). Nessas edições a janela vira
 * `max(since_hours, windowDays * 24)`; nas de quarta a sexta a captura segue
 * `since_hours` puro — comportamento inalterado (a janela de PESQUISA é
 * `DEFAULT_WINDOW_DAYS` em qualquer dia desde o #16603).
 *
 * `max` (nunca substituição): um `since_hours` configurado maior que a janela
 * de pesquisa continua valendo. Overrides de `since_hours_by_sender` não passam
 * por aqui — seguem como override explícito por sender.
 */
export function captureSinceHoursForEdition(editionIso: string, windowDays: number, sinceHours: number): number {
  const day = new Date(`${editionIso}T00:00:00Z`).getUTCDay(); // 0=Dom..6=Sáb
  if (Number.isNaN(day)) return sinceHours;
  if (day !== 1 && day !== 2) return sinceHours; // só segunda/terça
  if (!Number.isFinite(windowDays) || windowDays <= 0) return sinceHours;
  return Math.max(sinceHours, windowDays * 24);
}

// ---------------------------------------------------------------------------
// Opções da CLI
// ---------------------------------------------------------------------------

export interface Stage0RunOptions {
  phase: "preflight" | "continue";
  edition: string;
  windowDays?: number;
  autoApprove: boolean;
  preGate: boolean;
  nowIso?: string;
  mcpChrome?: boolean;
  mcpGmail?: boolean;
  /** Opcional desde o #11225 — Beehiiv é só arquivo histórico; ausente =
   *  não sondado (nunca exigido pela fase `continue`). */
  mcpBeehiiv?: boolean;
}

function parseBoolFlag(argv: string[], key: string): boolean | undefined {
  const raw = getStringArg(argv, key, { example: "true" });
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Stage0Abort(`--${key} precisa ser "true" ou "false" — recebido: "${raw}"`);
}

export function parseStage0RunArgs(argv: string[]): Stage0RunOptions {
  const phaseRaw = getStringArg(argv, "phase", { example: "preflight" }) ?? "preflight";
  if (phaseRaw !== "preflight" && phaseRaw !== "continue") {
    throw new Stage0Abort(`--phase precisa ser "preflight" ou "continue" — recebido: "${phaseRaw}"`);
  }
  const edition = getStringArg(argv, "edition", { example: "260423" });
  if (!edition || !AAMMDD_RE.test(edition)) {
    throw new Stage0Abort('--edition AAMMDD é obrigatório (6 dígitos, ex: "260423").');
  }
  const windowDaysRaw = getStringArg(argv, "window-days", { example: "4" });
  const windowDays = windowDaysRaw !== undefined ? Number(windowDaysRaw) : undefined;
  if (windowDays !== undefined && (!Number.isFinite(windowDays) || !Number.isInteger(windowDays) || windowDays <= 0)) {
    throw new Stage0Abort(`--window-days precisa ser um inteiro positivo — recebido: "${windowDaysRaw}"`);
  }

  const opts: Stage0RunOptions = {
    phase: phaseRaw,
    edition,
    windowDays,
    autoApprove: hasFlag(argv, "auto-approve"),
    preGate: hasFlag(argv, "pre-gate"),
    nowIso: getStringArg(argv, "now", { example: "2026-04-23T08:00:00Z" }),
    mcpChrome: parseBoolFlag(argv, "mcp-chrome"),
    mcpGmail: parseBoolFlag(argv, "mcp-gmail"),
    mcpBeehiiv: parseBoolFlag(argv, "mcp-beehiiv"),
  };

  if (opts.phase === "continue") {
    for (const [key, val] of [
      ["mcp-chrome", opts.mcpChrome],
      ["mcp-gmail", opts.mcpGmail],
    ] as const) {
      if (val === undefined) {
        throw new Stage0Abort(
          `--phase continue exige --${key} true|false — rode "--phase preflight" primeiro, faça os 2 pings MCP (Chrome, Gmail), e chame de novo com os 2 resultados.`,
        );
      }
    }
  }

  return opts;
}

// ---------------------------------------------------------------------------
// Deps injetáveis.
// ---------------------------------------------------------------------------

export interface Stage0RunDeps {
  rootDir: string;
  now: () => Date;
  exec: ExecFn;
  execAsync: AsyncExecFn;
  existsSync: (p: string) => boolean;
  mkdirSync: (p: string) => void;
  readFile: (p: string) => string;
  writeFile: (path: string, content: string) => void;
  /** Env pra resolver credencial por página do Facebook (0k, #10505). Ausente = `process.env`. */
  env?: Record<string, string | undefined>;
  /** Relógio em ms da medição por passo (#14032). Ausente = `Date.now`. */
  clockMs?: () => number;
}

export function productionDeps(rootDir: string = ROOT): Stage0RunDeps {
  return {
    rootDir,
    now: () => new Date(),
    exec: realExec(rootDir),
    execAsync: realExecAsync(rootDir),
    existsSync: (p) => existsSync(p),
    mkdirSync: (p) => mkdirSync(p, { recursive: true }),
    readFile: (p) => readFileSync(p, "utf8"),
    writeFile: (p, c) => writeFileSync(p, c, "utf8"),
  };
}

// ---------------------------------------------------------------------------
// Report / notas — acumula texto humano-legível pra devolver no JSON final.
// ---------------------------------------------------------------------------

class ReportBuilder {
  readonly notes: string[] = [];
  note(line: string): void {
    this.notes.push(line);
    console.error(line);
  }
}

function step(
  deps: Stage0RunDeps,
  report: ReportBuilder,
  label: string,
  scriptRelPath: string,
  args: string[],
  okCodes: number[] = [0],
): { result: StepResult; json: unknown } {
  report.note(`▶ ${label}`);
  const result = deps.exec(scriptRelPath, args, label);
  if (result.stderr.trim()) console.error(result.stderr.trim());
  if (!okCodes.includes(result.code)) {
    const detail = result.stderr.trim().split("\n").slice(-6).join(" | ") || "(sem stderr)";
    throw new Stage0Abort(`❌ ${label} falhou (exit ${result.code}): ${detail}`);
  }
  return { result, json: parseStepJson(result.stdout) };
}

/** Passo "soft" — nunca lança, só registra sucesso/falha (fail-soft, mesmo
 * padrão de quase todo passo 0e-0l do playbook: "não bloqueia — warn e
 * segue"). */
function softStep(
  deps: Stage0RunDeps,
  report: ReportBuilder,
  label: string,
  scriptRelPath: string,
  args: string[],
): { result: StepResult; json: unknown } {
  report.note(`▶ ${label} (fail-soft)`);
  const result = deps.exec(scriptRelPath, args, label);
  if (result.stderr.trim()) console.error(result.stderr.trim());
  if (result.code !== 0) {
    report.note(`⚠️  ${label} falhou (exit ${result.code}) — fail-soft, não bloqueia Stage 0.`);
  }
  return { result, json: parseStepJson(result.stdout) };
}

/**
 * #12452: regrava o sentinel #2878 (`_internal/.capture-newsletter-failed.json`)
 * quando ao menos um grupo de busca do 0b-bis falhou. Um grupo posterior
 * bem-sucedido pode ter apagado o sentinel que o grupo falho gravou; aqui ele
 * volta, com o erro de cada grupo falho. Best-effort, como o write original:
 * falha ao gravar só vira nota, nunca aborta o Stage 0.
 */
export function writePartialCaptureFailedSentinel(
  deps: Stage0RunDeps,
  internalDir: string,
  failedGroups: Array<{ group: { senders: string[]; hours: number }; stderr: string; code: number }>,
): void {
  const parts = failedGroups.map((g) => {
    const lastLine = g.stderr.trim().split("\n").filter(Boolean).pop() ?? `exit ${g.code}`;
    return `grupo [${g.group.senders.join(", ")}] (${g.group.hours}h): ${lastLine}`;
  });
  const sentinel: CaptureFailureSentinel = {
    failed: true,
    error: parts.join("; ").slice(0, 300),
    at: deps.now().toISOString(),
  };
  try {
    deps.writeFile(captureFailedSentinelPath(internalDir), JSON.stringify(sentinel, null, 2) + "\n");
  } catch (err) {
    console.error(`⚠️  0b-bis: não consegui regravar o sentinel de falha (#12452): ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Nota do 0l (#13008). Antes contava `total` (TODOS os posts examinados), então
 * toda edição com posts sociais gerava "N finding(s)" — alarme que sempre
 * dispara, e o post que de fato não saiu ficava no meio do ruído. Agora só os
 * `findings` (failed / send_unknown / agendado vencido) viram nota, nomeados.
 * `null` quando nada exige atenção.
 */
export function prevSocialStatusNote(json: Partial<PrevSocialReport> | undefined, prevEdition: string): string | null {
  const findings = Array.isArray(json?.findings) ? json.findings : [];
  if (findings.length === 0) return null;
  const summary = formatPrevSocialSummary(
    { findings, terminalByDesign: json?.terminalByDesign ?? 0, total: json?.total ?? findings.length },
    prevEdition || "?",
  );
  return summary ? `⚠️  0l — ${summary}` : null;
}

/** JSON do `check-prev-social-status.ts --json` (#14982: `weekly_findings`). */
export type PrevSocialStatusJson = Partial<PrevSocialReport> & { weekly_findings?: WeeklyDeferredFinding[] };

/** #14982 — nota do carrossel semanal adiado; `null` sem achado ou JSON ausente. */
export function weeklyDeferredStatusNote(json: PrevSocialStatusJson | undefined): string | null {
  const findings = Array.isArray(json?.weekly_findings) ? json.weekly_findings : [];
  const summary = formatWeeklyDeferredSummary(findings);
  return summary ? `⚠️  0l — ${summary}` : null;
}

/**
 * Gate do verify-facebook-posts (0k, #10505): roda se ALGUMA página de
 * `publishing.social.facebook.pages` (habilitada ou não — o verify age sobre
 * posts que já existem, igual a `resolveFacebookPageForEntry`) tem credencial
 * completa. Config inválido não pula: o próprio script falha e o `softStep`
 * registra.
 */
export function facebookVerifyGate(deps: Stage0RunDeps): { run: true } | { run: false; reason: string } {
  let config: unknown = {};
  try {
    config = JSON.parse(deps.readFile(resolve(deps.rootDir, "platform.config.json")));
  } catch {
    // config ausente/ilegível → fallback de compat do helper (só a `diaria`).
  }
  const credsPath = resolveSecretFile(FB_CREDENTIALS_FILE, deps.rootDir, deps.existsSync);
  let fileCreds: FacebookCredentialsFile = {};
  if (deps.existsSync(credsPath)) {
    try {
      fileCreds = JSON.parse(deps.readFile(credsPath)) as FacebookCredentialsFile;
    } catch {
      // arquivo corrompido = sem credencial de arquivo (mesmo de `readFacebookCredentialsFile`).
    }
  }
  let pages;
  try {
    pages = resolveFacebookPages(loadFacebookPagesConfig(config), deps.env ?? process.env, fileCreds);
  } catch {
    return { run: true };
  }
  if (pages.some((p) => p.missing.length === 0)) return { run: true };
  const missing = pages.map((p) => `${p.slug} (${p.missing.join("/")})`).join(", ");
  return { run: false, reason: `nenhuma página Facebook com credencial completa — ${missing}; posts da edição anterior sem verificação.` };
}

function logEvent(
  deps: Stage0RunDeps,
  edition: string,
  level: "info" | "warn" | "error",
  message: string,
  opts: { details?: unknown; informational?: boolean } = {},
): void {
  const args = ["--edition", edition, "--stage", "0", "--agent", "orchestrator", "--level", level, "--message", message];
  if (opts.details !== undefined) args.push("--details", JSON.stringify(opts.details));
  if (opts.informational) args.push("--informational");
  const result = deps.exec("scripts/log-event.ts", args);
  if (result.code !== 0) {
    console.error(`⚠️  log-event.ts falhou (exit ${result.code}) ao registrar: ${message}`);
  }
}

// ---------------------------------------------------------------------------
// Fase A — 0a + (0b-bis + 0c com escrita, só quando persist=true).
// Roda igual nas duas fases; a fase `preflight` chama com persist=false
// (reconnaissance, zero escrita em disco), a fase `continue` com
// persist=true (roda "de verdade").
// ---------------------------------------------------------------------------

export interface PhaseAResult {
  editionDir: string;
  editionIso: string;
  anchorIso: string;
  cutoffIso: string;
  windowDays: number;
  clariceRest: boolean;
  /** #11312: MCP `clarice` sondado pelo mesmo caminho de header do Claude Code. */
  clariceMcp: boolean;
  /**
   * #14029: ping REAL (chunk de ~1,8 KB, teto 60 s). Só roda na fase
   * `continue` (persist=true) — `null` na fase `preflight`, que não grava nada
   * e não deve pagar 60 s a mais. Com o ping mínimo já falho, vale `false` sem
   * nova chamada.
   */
  clariceRealProbe: boolean | null;
  cloudflareTokenOk: boolean;
}

async function runPhaseA(deps: Stage0RunDeps, opts: Stage0RunOptions, report: ReportBuilder, persist: boolean): Promise<PhaseAResult> {
  // --- 0a: resolver EDITION_DIR + datas ---
  const resolveStep = step(deps, report, "find-current-edition --resolve", "scripts/lib/find-current-edition.ts", ["--resolve", opts.edition]);
  const editionDir = resolveStep.result.stdout.trim();
  if (!editionDir) throw new Stage0Abort("❌ find-current-edition.ts --resolve não devolveu um path.");

  const editionIso = editionIsoFromAammdd(opts.edition);
  const now = opts.nowIso ? new Date(opts.nowIso) : deps.now();
  if (Number.isNaN(now.getTime())) throw new Stage0Abort(`❌ --now inválido: "${opts.nowIso}"`);
  const anchorIso = isoDateOnly(now);
  const windowDays = opts.windowDays ?? DEFAULT_WINDOW_DAYS;
  const cutoffIso = subtractDaysIso(anchorIso, windowDays);

  if (persist) {
    deps.mkdirSync(resolve(deps.rootDir, editionDir, "_internal"));
  }

  // --- 0b-bis: auto-capture de newsletters (Gmail REST, não MCP) ---
  // Só roda com escrita real (persist=true) — evita duplicar a busca Gmail
  // REST/gasto de cursor quando a fase `preflight` (reconnaissance) roda
  // antes da fase `continue` de verdade.
  if (persist) {
    let autoCaptureEnabled = false;
    let senders: string[] = [];
    let sinceHours = 48;
    // #7662 item 1: janela de captura configurável por sender. Um dia sem
    // rodar a pipeline (fim de semana, rodada pulada) tira a edição de um
    // sender confiado da janela de 48h default — `since_hours_by_sender`
    // (config, nunca hard-code) permite alargar só pra senders específicos
    // sem afetar os demais.
    let sinceHoursBySender: Record<string, number> = {};
    try {
      const cfg = JSON.parse(deps.readFile(resolve(deps.rootDir, "platform.config.json"))) as {
        newsletter_auto_capture?: { enabled?: boolean; senders?: string[]; since_hours?: number; since_hours_by_sender?: Record<string, number> };
      };
      const nac = cfg.newsletter_auto_capture;
      autoCaptureEnabled = nac?.enabled === true;
      senders = Array.isArray(nac?.senders) ? nac.senders : [];
      sinceHours = typeof nac?.since_hours === "number" ? nac.since_hours : 48;
      sinceHoursBySender = nac?.since_hours_by_sender && typeof nac.since_hours_by_sender === "object" ? nac.since_hours_by_sender : {};
    } catch {
      report.note("⚠️  0b-bis: platform.config.json ilegível — pulando auto-capture de newsletters.");
    }
    // #12188: remetentes aprovados no registro versionado entram na captura.
    // try próprio: registro inválido não pode meia-aplicar nem esconder o
    // config — a captura segue só com os senders do config, com erro no log.
    // Ausente também avisa (mesma política do capture-newsletter-urls.ts):
    // fallback = senders do config contam como aprovados.
    const registryPath = resolve(deps.rootDir, "seed/newsletter-senders.json");
    const resolvedRegistry = resolveSenderRegistry(() => {
      if (!deps.existsSync(registryPath)) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return deps.readFile(registryPath);
    }, senders);
    const registry: SenderRegistry = resolvedRegistry.registry;
    if (resolvedRegistry.error) {
      if (autoCaptureEnabled) {
        report.note(`❌ 0b-bis: seed/newsletter-senders.json ${resolvedRegistry.error} — captura segue só com os senders do platform.config.json.`);
        logEvent(deps, opts.edition, "error", `0b-bis: seed/newsletter-senders.json ${resolvedRegistry.error} — remetentes aprovados fora da captura; fallback para os senders do config (#12188)`);
      }
    } else {
      senders = [...new Set([...senders, ...approvedSenders(registry)])];
    }

    if (autoCaptureEnabled && senders.length > 0) {
      const threadsOut = `${editionDir}/_internal/captured-newsletters.json`;
      const sendersSet = new Set(senders.map((s) => s.toLowerCase()));
      // Nunca degradar em silêncio: sender configurado em since_hours_by_sender
      // que não está em senders[] não tem efeito nenhum (a thread nunca é
      // buscada) — avisar em vez de assumir que "está funcionando".
      for (const s of Object.keys(sinceHoursBySender)) {
        if (!sendersSet.has(s.toLowerCase())) {
          logEvent(deps, opts.edition, "warn", `0b-bis: since_hours_by_sender inclui "${s}" ausente de senders[] — sem efeito`, { informational: true });
        }
      }
      // Overrides agrupados por sender: os senders SEM override buscam na
      // janela default numa única chamada; cada sender COM override busca
      // isolado, na sua própria janela — fetch-newsletter-threads.ts faz
      // merge por thread_id no mesmo --out, então múltiplas chamadas são
      // seguras (não se sobrescrevem).
      const overrideSenders = senders.filter((s) => typeof sinceHoursBySender[s] === "number");
      const defaultSenders = senders.filter((s) => typeof sinceHoursBySender[s] !== "number");
      // #9584: edição de segunda/terça (janela de pesquisa de 4 dias) alarga a
      // janela default até cobrir a janela de pesquisa inteira.
      const effectiveSinceHours = captureSinceHoursForEdition(editionIso, windowDays, sinceHours);
      if (effectiveSinceHours !== sinceHours) {
        logEvent(deps, opts.edition, "info", `0b-bis: since_hours ${sinceHours}h → ${effectiveSinceHours}h (edição seg/ter, janela de ${windowDays} dias, #9584)`, {
          informational: true,
        });
      }
      const fetchGroups: Array<{ senders: string[]; hours: number }> = [];
      if (defaultSenders.length > 0) fetchGroups.push({ senders: defaultSenders, hours: effectiveSinceHours });
      for (const s of overrideSenders) fetchGroups.push({ senders: [s], hours: sinceHoursBySender[s] });

      // #7871 review (PR #7871, findings inline em stage-0-run.ts:533): com
      // múltiplos fetchGroups (overrides), o summary NUNCA pode ser "o do
      // último grupo bem-sucedido" — isso sobrescreve (em vez de agregar) o
      // que os grupos anteriores acharam e mascara falha PARCIAL como
      // sucesso total quando o código de saída combinado usa OR. Agregamos
      // threads_found/threads_written somando só os grupos que de fato
      // tiveram sucesso, e logamos cada grupo que falhar individualmente —
      // nunca em silêncio, mesmo quando outro grupo teve sucesso — pra não
      // enfraquecer o guard #1756 (que compara summary.threads_found contra
      // o conteúdo real do arquivo).
      const groupResults: Array<{ group: { senders: string[]; hours: number }; code: number; stderr: string; json: { threads_found?: number; threads_written?: number; hit_max_threads?: boolean } | undefined }> = [];
      for (const group of fetchGroups) {
        const fetchResult = softStep(deps, report, `fetch-newsletter-threads (0b-bis, ${group.hours}h)`, "scripts/fetch-newsletter-threads.ts", [
          "--senders",
          group.senders.join(","),
          "--since-hours",
          String(group.hours),
          "--out",
          threadsOut,
        ]);
        groupResults.push({ group, code: fetchResult.result.code, stderr: fetchResult.result.stderr, json: fetchResult.json as { threads_found?: number; threads_written?: number } | undefined });
      }
      // #12188: descobre newsletters (List-ID/List-Unsubscribe) de remetentes
      // novos no inbox. Arquivo PRÓPRIO, lido só pela auditoria — nunca o
      // captured-newsletters.json, que alimenta a linha de cobertura e o pool.
      const discoveredOut = `${editionDir}/_internal/discovered-newsletters.json`;
      const discovery = softStep(deps, report, "discover-newsletters (0b-bis)", "scripts/fetch-newsletter-threads.ts", [
        "--discover", "--since-hours", String(effectiveSinceHours), "--out", discoveredOut, "--skip-ids-from", threadsOut,
      ]);
      const discoveryJson = discovery.json as { threads_found?: number; threads_written?: number; capped?: boolean } | undefined;
      const discoverySummary = { ok: discovery.result.code === 0, threads_found: discoveryJson?.threads_found ?? 0, threads_written: discoveryJson?.threads_written ?? 0 };
      if (!discoverySummary.ok) {
        // #12188: não-informational e com exit/stderr — falha da descoberta
        // esconde remetente novo do gate, precisa aparecer na triagem do log.
        logEvent(deps, opts.edition, "warn", "0b-bis: descoberta de newsletters falhou — remetentes novos não serão oferecidos no gate 4 (#12188)", {
          details: { exit: discovery.result.code, stderr: discovery.result.stderr.trim().slice(-500) },
        });
      } else if (discoveryJson?.capped) {
        logEvent(deps, opts.edition, "warn", "0b-bis: descoberta de newsletters atingiu o teto de threads — remetentes novos podem ter ficado de fora (#12188)", { details: discoverySummary });
      }
      const okGroups = groupResults.filter((g) => g.code === 0);
      const failedGroups = groupResults.filter((g) => g.code !== 0);
      // #12188 item 4: só os grupos de remetente decidem se a captura funcionou.
      const fetchOk = okGroups.length > 0;
      for (const failed of failedGroups) {
        logEvent(
          deps,
          opts.edition,
          "warn",
          `0b-bis: fetch-newsletter-threads falhou pro grupo [${failed.group.senders.join(", ")}] (${failed.group.hours}h) — falha parcial, outros grupos podem ter sucedido`,
          { informational: true },
        );
      }
      // #12452: todos os grupos gravam no MESMO `_internal/`, e cada
      // fetch-newsletter-threads.ts bem-sucedido apaga o sentinel #2878 — um
      // grupo OK depois de um que falhou apagava a marca da falha, e o guard
      // `capture-failed-submission-count` + `inject-inbox-urls` deixavam de
      // acusar a captura parcial. O sentinel só pode ficar limpo quando TODOS
      // os grupos deram certo (os próprios processos filhos já limpam nesse
      // caso); com qualquer falha, o Stage 0 o regrava depois do loop.
      if (failedGroups.length > 0) {
        writePartialCaptureFailedSentinel(deps, resolve(deps.rootDir, editionDir, "_internal"), failedGroups);
      }
      if (fetchOk) {
        const summary = {
          threads_found: okGroups.reduce((sum, g) => sum + (g.json?.threads_found ?? 0), 0),
          threads_written: okGroups.reduce((sum, g) => sum + (g.json?.threads_written ?? 0), 0),
        };
        logEvent(deps, opts.edition, "info", "0b-bis: newsletters capturadas", {
          details: { ...summary, groups_ok: okGroups.length, groups_failed: failedGroups.length, discovery: discoverySummary },
        });
        // #1756 — guard: threads_found>0 mas o arquivo ficou ausente/vazio.
        const capturedPath = resolve(deps.rootDir, threadsOut);
        const captured = deps.existsSync(capturedPath) ? deps.readFile(capturedPath).trim() : "";
        if ((summary.threads_found ?? 0) > 0 && (!captured || captured === "[]")) {
          logEvent(deps, opts.edition, "warn", "0b-bis: threads_found > 0 mas captured-newsletters.json ficou vazio/ausente — falha silenciosa do script", {
            details: summary,
          });
        }
        // Passo 5 do 0b-bis: capture-newsletter-urls.ts (não-bloqueante).
        const capturedArticlesOut = `${editionDir}/_internal/captured-newsletter-articles.json`;
        const urlsResult = softStep(deps, report, "capture-newsletter-urls (0b-bis)", "scripts/capture-newsletter-urls.ts", [
          "--threads",
          threadsOut,
          "--out",
          capturedArticlesOut,
          "--cursor",
          "data/newsletter-capture-cursor.json",
          // #9368: cursor por edição — registra thread_id → edição e permite
          // re-run da mesma edição re-extrair em vez de achar tudo "consumido".
          "--edition",
          opts.edition,
        ]);
        softStep(deps, report, "audit-newsletter-intake (0b-bis)", "scripts/audit-newsletter-intake.ts", [
          "--edition", opts.edition, "--edition-dir", editionDir,
        ]);
        // #9368 guard: threads capturadas > 0 e artigos gravados = 0 → error
        // (nunca warning silencioso). Caso 260921: 11 threads, 0 artigos.
        {
          const articlesAbs = resolve(deps.rootDir, capturedArticlesOut);
          // #12188: só conta threads de remetente aprovado — as de sender só
          // do config ficam fora do pool por decisão, não por falha.
          const yieldCheck = evaluateCaptureYield(
            captured || null,
            deps.existsSync(articlesAbs) ? deps.readFile(articlesAbs) : null,
            // Entrada sem sender (legada) não é classificável e conta, como na linha de cobertura.
            (t) => !t.sender || classifySender(t.sender, registry).classificacao === "IA",
          );
          if (yieldCheck.empty) {
            report.note(`❌ 0b-bis: ${yieldCheck.threads} ${CAPTURE_EMPTY_MESSAGE}`);
            logEvent(deps, opts.edition, "error", `0b-bis: ${CAPTURE_EMPTY_MESSAGE}`, {
              details: { threads: yieldCheck.threads, articles: yieldCheck.articles, capture_exit: urlsResult.result.code },
            });
          }
        }
        // #7871 review (finding em stage-0-run.ts:539): o docstring de
        // CaptureResult.config_warnings promete que este script propaga
        // config_warnings/always_consider_exemptions pro log/relatório —
        // sem isso a observabilidade "por URL e por regra" pedida pela
        // issue #7662 ficava presa em stderr de um passo que roda em
        // background, nunca chegando em data/run-log.jsonl (o que
        // /diaria-log lê).
        const urlsJson = urlsResult.json as { config_warnings?: string[]; always_consider_exemptions?: Array<{ url: string; sender: string; rule: string }> } | undefined;
        if (urlsJson?.config_warnings && urlsJson.config_warnings.length > 0) {
          logEvent(deps, opts.edition, "warn", "0b-bis: capture-newsletter-urls reportou config_warnings", {
            details: { config_warnings: urlsJson.config_warnings },
          });
        }
        if (urlsJson?.always_consider_exemptions && urlsJson.always_consider_exemptions.length > 0) {
          logEvent(deps, opts.edition, "info", "0b-bis: always_consider isentou URLs de heurísticas de higiene", {
            details: { count: urlsJson.always_consider_exemptions.length, exemptions: urlsJson.always_consider_exemptions },
          });
        }
      } else {
        logEvent(deps, opts.edition, "info", "0b-bis skipped: fetch-newsletter-threads falhou", { informational: true, details: { groups_failed: failedGroups.length, discovery: discoverySummary } });
      }
    } else {
      report.note("↷ 0b-bis: newsletter_auto_capture desabilitado ou sem senders — skip silencioso.");
    }
  }

  // --- 0c: log de início + checks HTTPS (não-MCP) ---
  if (persist) {
    logEvent(deps, opts.edition, "info", "edition run started");
  }

  // Simplificação deliberada vs. o playbook: a prosa renderiza 1 banner POR
  // dependência bloqueante (`--reason "{dependency} — {state}"` individual).
  // `preflight-external-locks.ts` só expõe isso como texto humano formatado
  // no CLI (não há um modo `--json` na sua saída) — parsear essas linhas por
  // regex seria frágil, e chamar `preflightExternalLocks()` direto via
  // import quebraria a regra "sempre spawn, nunca import" deste arquivo. Como
  // o passo é só um AVISO informativo (nunca bloqueia — #5321), um banner
  // agregado cobre a mesma função sem essa fragilidade; o stdout completo do
  // sub-script (com o detalhe por dependência) ainda vai pro log-event abaixo.
  const locksResult = softStep(deps, report, "preflight-external-locks (0c)", "scripts/lib/preflight-external-locks.ts", []);
  if (locksResult.result.code === 1) {
    // #5321 "Perguntar é exceção": default é seguir com banner, nunca travar.
    step(deps, report, "render-halt-banner (aviso, 0c)", "scripts/render-halt-banner.ts", [
      "--stage",
      "0 — Preflight",
      "--reason",
      "trava(s) externa(s) detectada(s) — ver stdout de preflight-external-locks",
      "--action",
      "reautenticar conforme indicado; pipeline segue sem bloquear (#5321)",
    ]);
    if (persist) logEvent(deps, opts.edition, "warn", "preflight-external-locks: trava(s) bloqueante(s) detectada(s)", { details: locksResult.result.stdout.trim() });
  }

  // #17289: a Etapa 1 isolada não passa por `run-edition-stages.ts`, que é quem
  // avisa da falta de gerador de imagem (#17260). Mesmo texto, via a flag dele.
  // Só na fase que grava, para o aviso sair uma vez. Nunca bloqueia.
  if (persist) {
    const imageCheck = softStep(deps, report, "geradores de imagem (0c)", "scripts/run-edition-stages.ts", [
      "--edition",
      opts.edition,
      "--check-image-generators",
    ]);
    const notice = imageCheck.result.stdout.trim();
    if (notice.startsWith("AVISO")) {
      report.note(notice);
      logEvent(deps, opts.edition, "warn", "aviso sobre gerador de imagem (indisponível, não verificado ou agy antigo)", { details: notice });
    }
  }

  // #17306: só avisa; aplicar amplia permissão e é do editor. 1 = falta liberar, 2 = erro.
  if (persist) {
    const dataPermission = deps.exec("scripts/setup-data-permission.ts", ["--check"]);
    if (dataPermission.code !== 0) {
      const detail = dataPermission.stderr.trim().split("\n")[0];
      const risk = detail.includes("regras deny") ? "credenciais de data/ podem ficar legíveis" : "gravar em data/ pode pedir aprovação";
      report.note(`⚠️  0c — ${risk}: ${detail}`);
      logEvent(deps, opts.edition, "warn", `setup-data-permission --check saiu com ${dataPermission.code}`, { details: detail });
    }
  }

  const cfResult = deps.exec("scripts/check-cloudflare-token.ts", []);
  const cloudflareTokenOk = cfResult.code === 0;
  if (!cloudflareTokenOk && persist) {
    logEvent(deps, opts.edition, "warn", "check-cloudflare-token: token ausente/inválido — maintain-valid-editions pode falhar em 0d.bis");
  }

  const clariceResult = deps.exec("scripts/clarice-healthcheck.ts", []);
  const clariceRest = clariceResult.code === 0;
  if (!clariceRest && persist) {
    logEvent(deps, opts.edition, "warn", "clarice-healthcheck: REST fallback degradado", { details: parseStepJson(clariceResult.stdout) });
  }

  // #14029: o ping mínimo acima passa mesmo nos dias em que o texto real da
  // edição estoura. Ping com um chunk real (~1,8 KB, teto 60 s): falhando, o
  // Stage 2 roda a Clarice com teto de 90 s em vez de 480 s
  // (`resolveClariceStage2DeadlineMs`). Só na fase que grava (persist).
  let clariceRealProbe: boolean | null = null;
  if (persist) {
    if (!clariceRest) {
      clariceRealProbe = false;
    } else {
      const realResult = deps.exec("scripts/clarice-healthcheck.ts", ["--real-chunk"]);
      const realJson = parseStepJson(realResult.stdout) as { ok?: boolean } | undefined;
      // #14084: só o "degraded" do healthcheck (exit 2 + ok:false) prova que a
      // Clarice estourou. Exit 1 (arg/spawn/exceção) não mediu nada: null +
      // aviso próprio, e o Stage 2 fica no teto normal.
      if (realResult.code === 0) {
        clariceRealProbe = true;
      } else if (realResult.code === 2 && realJson?.ok === false) {
        clariceRealProbe = false;
      } else {
        clariceRealProbe = null;
        report.note(
          `⚠️  0c: ping real da Clarice não executou (exit ${realResult.code}) — sinal fica null e o Stage 2 usa o teto normal.`,
        );
        logEvent(deps, opts.edition, "warn", "clarice-healthcheck --real-chunk: ping real não executou", {
          details: { code: realResult.code, stdout: realResult.stdout.trim().slice(0, 300), stderr: realResult.stderr.trim().slice(0, 300) },
        });
      }
      if (clariceRealProbe === false) {
        report.note(
          "⚠️  0c: ping real da Clarice (chunk de ~1,8 KB) falhou — o Stage 2 usa teto de 90 s e, estourando, deixa a Clarice para o resume da Etapa 4.",
        );
        logEvent(deps, opts.edition, "warn", "clarice-healthcheck --real-chunk: ping real degradado", {
          details: parseStepJson(realResult.stdout) ?? realResult.stdout.trim(),
        });
      }
    }
  }

  // #11312: o 401 do MCP `clarice` (#11251) só aparecia no Stage 2, quando o
  // passe de Clarice falhava. Sonda o MCP aqui, com a key resolvida pelo
  // `headersHelper` do `.mcp.json` (mesmo caminho do Claude Code). Warn, nunca
  // bloqueia: o Stage 2 tem o fallback REST (`clarice-correct.ts`).
  const clariceMcpResult = deps.exec("scripts/clarice-healthcheck.ts", ["--mcp", "--via-headers-helper"]);
  const clariceMcp = clariceMcpResult.code === 0;
  if (!clariceMcp) {
    const detail = parseStepJson(clariceMcpResult.stdout) as { error?: string } | undefined;
    report.note(
      `⚠️  0c: MCP clarice falhou no probe (${detail?.error ?? `exit ${clariceMcpResult.code}`}) — ` +
        `o Stage 2 vai direto pro fallback REST (${clariceRest ? "saudável" : "também degradado"}).`,
    );
    if (persist) logEvent(deps, opts.edition, "warn", "clarice-healthcheck --mcp: MCP clarice degradado", { details: detail ?? clariceMcpResult.stdout.trim() });
  }

  if (persist) {
    // Persistir os 6 sinais de preflight (#5414; clariceMcp desde #11312) — ANTES do init de
    // stage-status.md, mesma ordem do playbook (§0c). `opts.mcp*` já foram
    // validados como não-undefined por `parseStage0RunArgs` quando
    // `opts.phase === "continue"` (única chamada com persist=true).
    step(deps, report, "preflight-state (persist)", "scripts/lib/preflight-state.ts", [
      "--edition-dir",
      editionDir,
      "--chrome-mcp",
      String(opts.mcpChrome),
      "--gmail-mcp",
      String(opts.mcpGmail),
      // #11225: Beehiiv não é mais sondada — só grava o sinal se o caller
      // ainda passar `--mcp-beehiiv` (compat); ausente fica `null` no disco.
      ...(opts.mcpBeehiiv === undefined ? [] : ["--beehiiv-mcp", String(opts.mcpBeehiiv)]),
      "--clarice-rest",
      String(clariceRest),
      "--clarice-mcp",
      String(clariceMcp),
      // #14084: grava também `null` (ping que não executou), para não deixar
      // um `false` de rodada anterior valendo.
      "--clarice-real-probe",
      String(clariceRealProbe),
      "--cloudflare-token-ok",
      String(cloudflareTokenOk),
    ]);

    // Inicialização do stage-status.md (0c) — idempotente em resume.
    step(deps, report, "update-stage-status --init", "scripts/update-stage-status.ts", ["--edition-dir", editionDir, "--init"]);
    step(deps, report, "update-stage-status --reconcile-running", "scripts/update-stage-status.ts", ["--edition-dir", editionDir, "--reconcile-running"]);
    step(deps, report, "update-stage-status --stage 0 --status running", "scripts/update-stage-status.ts", [
      "--edition-dir",
      editionDir,
      "--stage",
      "0",
      "--status",
      "running",
    ]);
  }

  return { editionDir, editionIso, anchorIso, cutoffIso, windowDays, clariceRest, clariceMcp, clariceRealProbe, cloudflareTokenOk };
}

// ---------------------------------------------------------------------------
// Fase "continue" — persiste preflight-state e roda 0d → 0z.
// ---------------------------------------------------------------------------

export interface PendingAgentDispatch {
  step: string;
  agent: string;
  detail: string;
  manifestPath?: string;
}

export interface PendingHumanDecision {
  step: string;
  detail: string;
  prompt?: string;
  options?: string[];
}

export interface HaltRequired {
  stage: string;
  reason: string;
  action: string;
}

export interface Stage0RunResult {
  code: 0 | 1 | 2;
  phase: "preflight" | "continue";
  editionDir?: string;
  editionIso?: string;
  anchorIso?: string;
  cutoffIso?: string;
  windowDays?: number;
  clariceRest?: boolean;
  clariceMcp?: boolean;
  cloudflareTokenOk?: boolean;
  needsMcpProbes?: { chrome: string; gmail: string };
  pendingAgentDispatch: PendingAgentDispatch[];
  pendingHumanDecision: PendingHumanDecision[];
  delegatedSteps: string[];
  haltRequired?: HaltRequired;
  notes: string[];
}

/** 0h.4 (#10710) — dispatch do `beehiiv-exit-history-drain` enquanto o
 *  manifest de `exit-history/` não estiver completo; `null` quando completo ou
 *  quando `data/beehiiv-backup/` não existe nesta máquina. */
export function planExitHistoryDispatch(deps: Pick<Stage0RunDeps, "rootDir" | "existsSync" | "readFile">): PendingAgentDispatch | null {
  if (!deps.existsSync(resolve(deps.rootDir, "data/beehiiv-backup"))) return null;
  const manifestAbs = resolve(deps.rootDir, EXIT_HISTORY_MANIFEST_REL_PATH);
  let raw: string | null = null;
  if (deps.existsSync(manifestAbs)) {
    try {
      raw = deps.readFile(manifestAbs);
    } catch {
      raw = "";
    }
  }
  const status = exitHistoryDrainStatus(raw);
  if (status === "complete") return null;
  return {
    step: "0h.4",
    agent: "beehiiv-exit-history-drain",
    detail:
      `exit-history da Beehiiv ${status} — dispatch via Agent(subagent_type="beehiiv-exit-history-drain"), ` +
      `prompt "retome do manifest" (o agent lê ${EXIT_HISTORY_MANIFEST_REL_PATH} sozinho). Opcional — leitura do ` +
      `arquivo histórico da Beehiiv: conector fora do ar = warn e segue, nunca bloqueia o Stage 0 (#10710, #7248, #11225).`,
    manifestPath: EXIT_HISTORY_MANIFEST_REL_PATH,
  };
}

const DELEGATED_STEPS = [
  "0n — detecção de falhas de CI via Gmail MCP (search_threads/get_thread) — nunca executado por este script",
  "0-replies — rascunho de respostas via Gmail MCP + gate humano — nunca executado por este script (roda só quando pre_gate=true, decisão do orchestrator)",
];

async function runContinue(deps: Stage0RunDeps, opts: Stage0RunOptions, report: ReportBuilder): Promise<Stage0RunResult> {
  const pendingAgentDispatch: PendingAgentDispatch[] = [];
  const pendingHumanDecision: PendingHumanDecision[] = [];

  const phaseA = await runPhaseA(deps, opts, report, true);
  const { editionDir, editionIso, anchorIso, cutoffIso, windowDays, clariceRest, clariceMcp, cloudflareTokenOk } = phaseA;

  // --- 0d: refresh-dedup — falha dura (#895: nunca prosseguir com dedup stale) ---
  const dedup = step(deps, report, "refresh-dedup (0d)", "scripts/refresh-dedup.ts", []);
  const dedupJson = dedup.json as { new_posts?: number; most_recent_date?: string } | undefined;
  report.note(`dedup refresh: +${dedupJson?.new_posts ?? "?"} novo(s) — mais recente: ${dedupJson?.most_recent_date ?? "?"}`);

  // --- 0d.bis: maintain-valid-editions-window — HALT obrigatório (nunca bypassa) ---
  const maintainResult = deps.exec("scripts/maintain-valid-editions-window.ts", ["--current", opts.edition, "--window-days", "7"]);
  if (maintainResult.stderr.trim()) console.error(maintainResult.stderr.trim());
  if (maintainResult.code !== 0) {
    const reason =
      maintainResult.code === 2
        ? "maintain-valid-editions read_failed=true — leitura de valid_editions falhou ou valor ilegível"
        : `maintain-valid-editions falhou inesperadamente (exit ${maintainResult.code})`;
    const action = `rode \`npx tsx scripts/add-valid-edition.ts --edition ${opts.edition}\` pra popular o set e retentar`;
    const banner = deps.exec("scripts/render-halt-banner.ts", ["--stage", "0 — Preflight", "--reason", reason, "--action", action]);
    report.note(banner.stdout.trim() || `HALT: ${reason}`);
    if (opts.autoApprove) {
      report.note("⚠️  --auto-approve NÃO bypassa este halt — bug que invalida a feature de É IA? inteira exige intervenção humana.");
    }
    logEvent(deps, opts.edition, "error", "0d.bis HALT: maintain-valid-editions falhou", { details: { code: maintainResult.code, reason } });
    return {
      code: 2,
      phase: "continue",
      editionDir,
      editionIso,
      anchorIso,
      cutoffIso,
      windowDays,
      clariceRest,
      clariceMcp,
      cloudflareTokenOk,
      pendingAgentDispatch,
      pendingHumanDecision,
      delegatedSteps: DELEGATED_STEPS,
      haltRequired: { stage: "0 — Preflight", reason, action },
      notes: report.notes,
    };
  }

  // --- 0e-0h: batch paralelo (fail-soft cada um, exceto onde indicado) ---
  report.note("▶ batch paralelo 0e/0f/0g/0h.1 (concorrente)");
  const [mergeRes, syncEiaRes, freshnessRes, kitSyncRes] = await Promise.all([
    deps.execAsync("scripts/merge-local-pending.ts", [
      "--current",
      opts.edition,
      "--anchor-iso",
      anchorIso,
      "--editions-dir",
      "data/editions/",
      "--window-days",
      "5",
      "--past-raw",
      "data/past-editions-raw.json",
    ]),
    deps.execAsync("scripts/sync-eia-used.ts", ["--editions-dir", "data/editions/"]),
    deps.execAsync("scripts/check-dedup-freshness.ts", []),
    // #7570 — escritor do lado Kit de data/kit-cache/broadcasts/. Sem 2ª fase
    // de enrichment (0h.2): clicks/stats do Kit são REST comum (kit-client.ts),
    // buscados no próprio processo. O beehiiv-sync.ts que rodava ao lado saiu
    // no #14114 (Beehiiv é arquivo histórico desde o #11225; o cache não muda).
    deps.execAsync("scripts/kit-sync.ts", []),
  ]);

  // 0e
  if (mergeRes.code === 0) {
    const mergeJson = parseStepJson<{ pending_found?: number; editions?: Array<{ yymmdd: string; days_ago: number; url_count: number }> }>(mergeRes.stdout);
    report.note(`merge-local-pending: ${mergeJson?.pending_found ?? 0} edição(ões) pending encontrada(s).`);
    for (const e of mergeJson?.editions ?? []) {
      if (e.days_ago > 2) {
        report.note(`🟡 Edição ${e.yymmdd} aprovada local há ${e.days_ago} dia(s) mas ainda draft no Beehiiv — URLs bloqueadas no dedup de hoje.`);
      }
    }
  } else {
    logEvent(deps, opts.edition, "warn", "merge-local-pending falhou ou não existe — URLs de edições pendentes podem não ter sido bloqueadas no dedup", { informational: true });
  }

  // 0f
  if (syncEiaRes.code === 0) {
    const eiaJson = parseStepJson<{ added?: number }>(syncEiaRes.stdout);
    if ((eiaJson?.added ?? 0) > 0) report.note(`sync-eia-used: +${eiaJson?.added} novo(s).`);
  } else {
    logEvent(deps, opts.edition, "warn", "sync-eia-used falhou");
  }

  // 0g — staleness vira decisão humana, nunca aborta sozinho aqui.
  const freshnessJson = parseStepJson<{ ok?: boolean; most_recent?: string; age_hours?: number }>(freshnessRes.stdout);
  if (freshnessRes.code === 1) {
    pendingHumanDecision.push({
      step: "0g",
      detail: `dedup freshness fora da janela (most_recent=${freshnessJson?.most_recent ?? "?"}, age_hours=${freshnessJson?.age_hours ?? "?"})`,
      prompt: "continuar mesmo assim (override) ou abortar?",
      options: ["c = continuar (override)", "a = abortar (default)"],
    });
    logEvent(deps, opts.edition, "warn", "dedup freshness stale — decisão do editor pendente", { details: freshnessJson });
  } else if (freshnessRes.code === 0) {
    logEvent(deps, opts.edition, "info", "dedup freshness ok", { details: freshnessJson });
  } else {
    logEvent(deps, opts.edition, "warn", "check-dedup-freshness falhou inesperadamente", { details: { code: freshnessRes.code } });
  }

  // 0h.4 — exit-history da Beehiiv (#10710). O agent `beehiiv-exit-history-drain`
  // (#7248) existia, mas nenhum ponto do pipeline o despachava: em 21/10/2026
  // `data/beehiiv-backup/exit-history/` nunca tinha sido criado. Enquanto o
  // manifest não estiver `complete`, cada Stage 0 pede o dispatch (o agent
  // retoma do manifest; ~9 páginas de 100). Só com `data/beehiiv-backup/`
  // presente — sem ele (sessão cloud, clone fresco) não há onde gravar.
  const exitHistoryDispatch = planExitHistoryDispatch(deps);
  if (exitHistoryDispatch) pendingAgentDispatch.push(exitHistoryDispatch);

  // 0h.1-kit — kit-sync (#7570). Fail-soft:
  // sem manifest/dispatch de agent, porque clicks/stats do Kit são REST
  // síncrono (buscados dentro do próprio script) — não há 2ª fase aqui.
  if (kitSyncRes.code === 0) {
    const kitSyncJson = parseStepJson<{ broadcasts_fetched?: number; broadcasts_failed?: number }>(kitSyncRes.stdout);
    if ((kitSyncJson?.broadcasts_fetched ?? 0) > 0) {
      report.note(`kit-sync: ${kitSyncJson?.broadcasts_fetched} broadcast(s) atualizado(s).`);
    }
    // #7573 review (silent-failure-hunter, P2): exit 0 não implica sucesso
    // por-broadcast — falha isolada (credencial revogada, 5xx persistente)
    // é fail-soft DENTRO do script e não muda o exit code. Sem este warn,
    // um kit-sync que falhasse em TODOS os broadcasts saía indistinguível
    // de "nada precisava atualizar" pra quem só olha exit code + relatório.
    if ((kitSyncJson?.broadcasts_failed ?? 0) > 0) {
      logEvent(deps, opts.edition, "warn", `kit-sync: ${kitSyncJson?.broadcasts_failed} broadcast(s) falharam o fetch (ver stderr) — CTR/carrossel semanal podem ficar com dado Kit incompleto`);
    }
  } else {
    logEvent(deps, opts.edition, "warn", "kit-sync falhou — CTR/carrossel semanal podem ficar com dado Kit desatualizado");
  }

  // 0h.3 — build CTR (sequencial após 0h.1, fail-soft).
  softStep(deps, report, "build-link-ctr (0h.3)", "scripts/build-link-ctr.ts", []);

  // --- 0i: audience refresh (sequencial, depende de 0h) ---
  softStep(deps, report, "update-audience (0i)", "scripts/update-audience.ts", []);
  softStep(deps, report, "snapshot-audience-profile (0i)", "scripts/snapshot-audience-profile.ts", ["--edition-dir", editionDir]);
  // #11733: o 0i regrava context/audience-profile.md e docs/audience-history/
  // no checkout e ninguém commitava. A PR sai de um worktree temporário (o
  // checkout não recebe add/commit), uma por vez; nunca mergeia.
  softStep(deps, report, "commit-audience-snapshot (0i)", "scripts/commit-audience-snapshot.ts", []);

  // --- 0j: pending issue drafts (script detecta; decisão s/n/d é humana) ---
  const draftsResult = deps.exec("scripts/find-pending-issue-drafts.ts", ["--current", opts.edition, "--window", "3"]);
  if (draftsResult.code === 0) {
    const drafts = parseStepJson<Array<{ edition: string; signal_count: number }>>(draftsResult.stdout) ?? [];
    if (drafts.length > 0) {
      pendingHumanDecision.push({
        step: "0j",
        detail: `${drafts.length} edição(ões) anterior(es) com issues-draft não-processados: ${drafts.map((d) => `${d.edition} (${d.signal_count} signal(s))`).join(", ")}`,
        prompt: "processar agora?",
        options: ["s = disparar Agent(auto-reporter) multi-edition", "n = pular, manter drafts", "d = dismiss (marcar processados sem criar issues)"],
      });
    }
  } else {
    logEvent(deps, opts.edition, "warn", "find-pending-issue-drafts falhou");
  }

  // --- 0k: verificação FB + social worker + Twitter da edição anterior (fail-soft) ---
  const prevFbResult = deps.exec("scripts/find-last-edition-with-fb.ts", ["--current", opts.edition]);
  const prevDir = prevFbResult.code === 0 ? prevFbResult.stdout.trim() : "";
  if (prevDir) {
    // #10505: a credencial vem do helper central por página (env por página
    // OU o legado `data/.fb-credentials.json` da `diaria`) — antes só o
    // arquivo legado destravava o passo, e credencial só no env pulava a
    // verificação em silêncio. Sem credencial nenhuma, o pulo vira nota.
    const fbGate = facebookVerifyGate(deps);
    if (fbGate.run) {
      // #13009: lookback 3 + registros extras (semanal, divulgação mensal,
      // anual) — os posts das 15:00/19:00 da edição anterior ainda estão
      // agendados quando o Stage 0 roda, e sem olhar para trás ficavam
      // `scheduled` para sempre.
      softStep(deps, report, "verify-facebook-posts (0k)", "scripts/verify-facebook-posts.ts", [
        "--edition-dir",
        `${prevDir}/`,
        "--lookback-days",
        "3",
        "--extra-stores",
      ]);
    } else {
      report.note(`⚠️  0k — verify-facebook-posts pulado: ${fbGate.reason}`);
    }
    softStep(deps, report, "reconcile-published-videos (0k)", "scripts/reconcile-published-videos.ts", ["--edition-dir", `${prevDir}/`, "--lookback-days", "3"]);
    softStep(deps, report, "verify-social-worker-dispatch (0k)", "scripts/verify-social-worker-dispatch.ts", ["--edition-dir", `${prevDir}/`]);
    // #13009/#13008: confere IG/Threads/LinkedIn no FEED da conta — grava o
    // permalink, ou marca `send_unknown` (absent_from_feed) o post vencido
    // que não está lá. Depois do worker-dispatch, que só sabe dizer "saiu da
    // fila"; antes do 0l, que então lista o ausente como "dispatch falhou".
    // `--extra-stores` (#13009): também o semanal, a divulgação mensal e a anual.
    softStep(deps, report, "reconcile-social-permalinks (0k)", "scripts/reconcile-social-permalinks.ts", [
      "--edition-dir",
      `${prevDir}/`,
      "--lookback-days",
      "3",
      "--extra-stores",
    ]);
    // #5766/#6152 — Twitter via API GraphQL do Buffer, token vem de env (não
    // de arquivo, diferente do fb-credentials.json acima). Sem gate por
    // hasEnv: verify-twitter-posts.ts agora carrega o próprio `.env`
    // (`import "dotenv/config"`) e decide sozinho se tem token — se ainda
    // faltar, o script sai com código != 0 e softStep já registra a nota
    // fail-soft no relatório, em vez de um `if` mudo que fazia o passo sumir
    // do relatório sem deixar rastro (achado ao vivo #6152: o `if` calava o
    // skip mesmo com o token presente no `.env`, porque `hasEnv` também lê
    // `process.env` deste processo, que não carrega `.env` sozinho).
    softStep(deps, report, "verify-twitter-posts (0k)", "scripts/verify-twitter-posts.ts", ["--edition-dir", `${prevDir}/`]);
    // #14859: carrosséis do TikTok pela Buffer — promove a `published` só com o
    // link público do post, e a `failed` com o erro da Buffer (fail-soft).
    softStep(deps, report, "verify-tiktok-posts (0k)", "scripts/verify-tiktok-posts.ts", ["--edition-dir", `${prevDir}/`]);
  }

  // --- 0l: status determinístico de social da edição anterior ---
  const prevSocialArgs = prevDir ? ["--prev-dir", prevDir, "--prev-edition", prevDir.split(/[\\/]/).pop() ?? ""] : ["--prev-dir", "", "--prev-edition", ""];
  // #14982: o carrossel semanal do TikTok também é adiado (`deferred_lead`) e
  // só uma 2ª rodada do Passo 4b da retro semanal o agenda; sem este alarme,
  // nada avisava que ela não aconteceu.
  const weeklyRoot = resolve(deps.rootDir, "data", "weekly");
  const prevStatusResult = deps.exec("scripts/check-prev-social-status.ts", [...prevSocialArgs, "--weekly-root", weeklyRoot, "--json"]);
  if (prevStatusResult.code !== 0) {
    logEvent(deps, opts.edition, "warn", "check-prev-social-status falhou — status social da edição anterior não verificado", {
      details: { code: prevStatusResult.code },
    });
    report.note(`⚠️  0l — check-prev-social-status.ts falhou (exit ${prevStatusResult.code}): status social da edição anterior não verificado, sem alerta possível.`);
  }
  const prevStatusJson = parseStepJson<PrevSocialStatusJson>(prevStatusResult.stdout);
  const prevStatusNote = prevSocialStatusNote(prevStatusJson, prevSocialArgs[3] ?? "");
  if (prevStatusNote) {
    logEvent(deps, opts.edition, "warn", "edição anterior tem posts sociais que exigem atenção", { details: prevStatusJson, informational: true });
    report.note(prevStatusNote);
  }
  const weeklyDeferredNote = weeklyDeferredStatusNote(prevStatusJson);
  if (weeklyDeferredNote) {
    logEvent(deps, opts.edition, "warn", "carrossel semanal do TikTok adiado e não reexecutado", {
      details: { weekly_findings: prevStatusJson?.weekly_findings },
      informational: true,
    });
    report.note(weeklyDeferredNote);
  }

  // --- 0o: entrega por provedor da edição anterior (#7021, reduzido em #7402) ---
  // Nome "0o" (não "0m") — "0m" já está tomado no playbook em prosa
  // (auto-reporter final, nota de preparação) e "0n" também (detecção de
  // falhas de CI via Gmail MCP).
  //
  // O passo nasceu com DUAS partes: `0o.1` medição de entrega por provedor e
  // `0o.2` proposta de onda do aquecimento Gmail. A `0o.2` foi REMOVIDA em
  // 04/09/2026: a coorte do aquecimento — os 311 endereços que o Gmail
  // recusou no 1º envio em massa pelo Kit (#6504) — esgotou. 195 foram
  // admitidos nas 6 ondas e os 116 restantes entraram na migração em bloco
  // do #7386, que zerou a Beehiiv (317 → 0 ativos). Sem coorte,
  // o script da rampa (removido no #16441) só propunha onda de tamanho zero,
  // todo dia, para sempre — e relatório que sempre diz "0" é ruído que se aprende a
  // ignorar, não sinal.
  //
  // A `0o.1` FICA, e não é detalhe: `kit-provider-split` mede entrega e
  // abertura POR PROVEDOR e grava em `data/kit-delivery/history.jsonl`. É a
  // fonte que responde "o Gmail continua aceitando?" — pergunta que
  // sobrevive ao fim da rampa, e o critério de fechamento do #6504. Ela
  // nunca dependeu da rampa; era a rampa que dependia dela para o gate.
  //
  // Fail-soft em CADA ponto: ausência de dado vira nota de "não medido" —
  // NUNCA silêncio nem "ok" (#633, mesma disciplina do bloco original).
  const kitPrevResult = deps.exec("scripts/find-last-edition-with-kit.ts", ["--current", opts.edition]);
  const kitPrevDir = kitPrevResult.code === 0 ? kitPrevResult.stdout.trim() : "";
  if (!kitPrevDir) {
    report.note("↷ 0o — entrega por provedor: nenhuma edição anterior com canal Kit despachado — nada a medir (fail-soft).");
  } else {
    // path.win32 (não o `path` "nu", que resolve pro SO do processo em
    // execução) — hoje find-last-edition-with-kit.ts sempre devolve o path
    // com barra normal (template literal fixo, `resolve()` só computa
    // ROOT/editionsDir internamente e nunca é exposto ao caller), mas
    // parsear com win32.basename (que aceita `\` e `/` incondicionalmente)
    // protege contra uma mudança futura nessa fonte ou qualquer outro
    // produtor deste valor, sem precisar de runner Windows no CI (#7483,
    // mesmo padrão de scripts/lib/browser-capability.ts e
    // test/root-path-windows.test.ts).
    const kitPrevEdition = pathWin32.basename(kitPrevDir);
    const splitStep = softStep(deps, report, "kit-provider-split (0o — entrega por provedor)", "scripts/kit-provider-split.ts", ["--edition", kitPrevEdition, "--json"]);
    const splitJson = parseStepJson<{ broadcastId?: number }>(splitStep.result.stdout);
    if (splitStep.result.code !== 0 || typeof splitJson?.broadcastId !== "number") {
      report.note(`⚠️  0o — kit-provider-split não mediu entrega da edição ${kitPrevEdition} (fail-soft).`);
    } else {
      report.note(
        `0o — entrega por provedor medida (edição ${kitPrevEdition}, broadcast ${splitJson.broadcastId}) — registro em data/kit-delivery/history.jsonl.`,
      );
    }
  }


  // --- 0p: mês do sorteio antes da virada (#11896) ---
  // O dia do sorteio é escolha do editor a cada mês (#4583), então não dá pra
  // derivá-lo; dá pra avisar antes. Roda depois do 0d (refresh-dedup), que
  // deixa `past-editions-raw.json` fresco para o gate "1ª edição do mês".
  const raffleStep = softStep(deps, report, "check-raffle-month (0p)", "scripts/check-raffle-month.ts", ["--edition", opts.edition]);
  const raffleJson = parseStepJson<{ kind?: string; message?: string | null; editionMes?: string; nextMes?: string }>(raffleStep.result.stdout);
  if (raffleStep.result.code === 0 && raffleJson?.kind === "current-month-stale") {
    pendingHumanDecision.push({
      step: "0p",
      detail: raffleJson.message ?? `raffle.sorteio_do_mes desatualizado para ${raffleJson.editionMes ?? "o mês da edição"}`,
      prompt: `qual o dia do sorteio de ${raffleJson.editionMes ?? "este mês"}? (atualizar platform.config.json → raffle.sorteio_do_mes antes do Stage 3)`,
      options: [
        `N = dia do sorteio (grava { "mes": "${raffleJson.editionMes ?? "AAAA-MM"}", "dia": N })`,
        "s = seguir sem atualizar (o Stage 3 para no inject-champions-callout)",
      ],
    });
    logEvent(deps, opts.edition, "warn", "0p: raffle.sorteio_do_mes desatualizado na 1ª edição do mês — Stage 3 vai parar", { details: raffleJson });
    report.note(`⚠️  0p — ${raffleJson.message ?? "raffle.sorteio_do_mes desatualizado"}`);
  } else if (raffleStep.result.code === 0 && raffleJson?.kind === "upcoming-month-stale") {
    logEvent(deps, opts.edition, "warn", `0p: virada de mês próxima — raffle.sorteio_do_mes ainda sem ${raffleJson.nextMes ?? "o mês seguinte"}`, { details: raffleJson });
    report.note(`⚠️  0p — ${raffleJson.message ?? "atualizar raffle.sorteio_do_mes antes da virada de mês"}`);
  }

  // --- 0z: invariantes globais + fechar Stage 0 ---
  const invariantsResult = deps.exec("scripts/check-invariants.ts", ["--stage", "0"]);
  if (invariantsResult.stderr.trim()) console.error(invariantsResult.stderr.trim());
  if (invariantsResult.code === 1) {
    const violations = parseStepJson<{ violations?: unknown[] }>(invariantsResult.stdout);
    throw new Stage0Abort(`❌ check-invariants --stage 0 falhou: ${JSON.stringify(violations?.violations ?? [])}`);
  }
  if (invariantsResult.code !== 0) {
    throw new Stage0Abort(`❌ check-invariants --stage 0 erro inesperado (exit ${invariantsResult.code}).`);
  }

  step(deps, report, "update-stage-status --stage 0 --status done", "scripts/update-stage-status.ts", ["--edition-dir", editionDir, "--stage", "0", "--status", "done"]);

  const usageResult = deps.exec("scripts/capture-stage-usage.ts", ["--edition-dir", editionDir, "--stage", "0"]);
  const usageJson = parseStepJson<{ source?: string; reason?: string }>(usageResult.stdout);
  if (usageJson?.source === "unavailable") {
    logEvent(deps, opts.edition, "warn", "stage_usage_capture_unavailable", { details: { reason: usageJson.reason } });
  }

  if (opts.preGate === false) {
    report.note("ℹ️  --pre-gate não foi passado (ou é false) — 0-replies permanece delegado ao orchestrator, mas o playbook o pularia por completo neste modo (headless).");
  }

  return {
    code: 0,
    phase: "continue",
    editionDir,
    editionIso,
    anchorIso,
    cutoffIso,
    windowDays,
    clariceRest,
    clariceMcp,
    cloudflareTokenOk,
    pendingAgentDispatch,
    pendingHumanDecision,
    delegatedSteps: DELEGATED_STEPS,
    notes: report.notes,
  };
}

// ---------------------------------------------------------------------------
// Orquestração principal.
// ---------------------------------------------------------------------------

export async function runStage0(argv: string[], deps: Stage0RunDeps): Promise<Stage0RunResult> {
  const report = new ReportBuilder();
  try {
    const opts = parseStage0RunArgs(argv);

    if (opts.phase === "preflight") {
      const phaseA = await runPhaseA(deps, opts, report, false);
      return {
        code: 0,
        phase: "preflight",
        editionDir: phaseA.editionDir,
        editionIso: phaseA.editionIso,
        anchorIso: phaseA.anchorIso,
        cutoffIso: phaseA.cutoffIso,
        windowDays: phaseA.windowDays,
        clariceRest: phaseA.clariceRest,
        clariceMcp: phaseA.clariceMcp,
        cloudflareTokenOk: phaseA.cloudflareTokenOk,
        needsMcpProbes: {
          chrome: 'mcp__claude-in-chrome__tabs_context_mcp — probe barato, sem side-effect. Resultado vira "--mcp-chrome true|false" na chamada --phase continue.',
          gmail: 'mcp__claude_ai_Gmail__list_labels — probe barato, sem side-effect. Resultado vira "--mcp-gmail true|false".',
        },
        pendingAgentDispatch: [],
        pendingHumanDecision: [],
        delegatedSteps: DELEGATED_STEPS,
        notes: report.notes,
      };
    }

    // #14032: duração de cada sub-script da fase `continue` num evento
    // `step_timings` do run-log (nunca no stdout). A `preflight` fica de fora:
    // é reconhecimento sem escrita em disco, e a `continue` repete os passos dela.
    const timings = new StepTimingRecorder(deps.clockMs);
    const timedDeps: Stage0RunDeps = { ...deps, exec: timings.wrapExec(deps.exec), execAsync: timings.wrapExecAsync(deps.execAsync) };
    try {
      return await runContinue(timedDeps, opts, report);
    } finally {
      emitStepTimings(deps.exec, { edition: opts.edition, stage: "0", agent: "orchestrator" }, timings.summary("continue"));
    }
  } catch (e) {
    const abort = e instanceof Stage0Abort ? e : new Stage0Abort(`erro inesperado: ${(e as Error).message}`);
    report.note(`❌ ${abort.message}`);
    return {
      code: abort.code,
      phase: argv.includes("continue") ? "continue" : "preflight",
      pendingAgentDispatch: [],
      pendingHumanDecision: [],
      delegatedSteps: DELEGATED_STEPS,
      notes: report.notes,
    };
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "stage-0-run.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  const deps = productionDeps(ROOT);
  runStage0(process.argv.slice(2), deps).then((r) => {
    console.log(JSON.stringify(r, null, 2));
    // process.exitCode (não process.exit()) — deixa o event loop drenar
    // sozinho, mesmo padrão de clarice-novos-run.ts/audience-run.ts.
    process.exitCode = r.code;
  });
}
