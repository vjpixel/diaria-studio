#!/usr/bin/env npx tsx
/**
 * scripts/run-agent-eval-for-pr.ts (#8144)
 *
 * Metade "esteira" do gatilho de eval de regressão de prompt descrito na
 * issue #8144 — o companion do lado "barato, roda no Actions"
 * (`scripts/check-agent-eval-required.ts` + `.github/workflows/agent-eval-required.yml`,
 * que só DECIDE se um eval é necessário, nunca dispara o agent de verdade).
 * Este script RODA o harness da #8143 (`scripts/eval-prompt-regression.ts`)
 * pros agents que uma PR específica tocou, registra o resultado em
 * `data/reports/index.jsonl` (kind `"agent-eval"`, mesmo mecanismo de
 * `generate-calibration-evidence-report.ts`/#7978), posta o delta no corpo
 * da PR como comentário, e aplica a label `agent-eval:passed` — liberando o
 * gate do Actions.
 *
 * ## Por que este script, e não o Actions, dispara o agent
 *
 * Toda sessão de Claude Code deste projeto autentica pela assinatura
 * claude.ai (#5608) — o runner do GitHub Actions NUNCA tem essa sessão, e
 * rodar o eval lá significaria autenticar pela API, exatamente a proibição
 * que o #5608 existe pra evitar. Este script só faz sentido invocado de
 * DENTRO de uma sessão overnight/develop autenticada — nunca de um workflow
 * do Actions.
 *
 * **Pré-condição não-verificável mecanicamente pelo script:** o `cwd`
 * (`rootDir`) precisa ser um checkout com a branch HEAD da PR já
 * checked-out — `runPromptRegressionEval`/`readAgentBodyFromDisk` lê o
 * corpo CANDIDATO do agent do DISCO, não da API do GitHub (só o passo de
 * DETECÇÃO de gatilho abaixo usa a API — ver "Detecção do gatilho" logo
 * adiante). O script faz uma checagem best-effort (compara `git rev-parse
 * HEAD` local contra o `headRefOid` da PR): em dry-run só AVISA; com
 * `--live` ABORTA (exit 1, sem label/comentário) — #9338, senão o eval
 * compara master com master e aplica um falso `agent-eval:passed`.
 *
 * ## Compatibilidade com o `gh` 2.46.0 (#8403)
 *
 * O SHA base da PR vem de `gh api repos/{owner}/{repo}/pulls/{n}`
 * (`.base.sha`), não de `gh pr view --json baseRefOid`: o `gh` do servidor
 * `300` é 2.46.0 e não conhece esse campo. Ver `fetchPrBaseSha` para o
 * porquê de `.base.sha` (e não o merge-base) preservar a semântica.
 *
 * ## Detecção do gatilho — via API do GitHub, não via disco local
 *
 * Ao contrário do corpo candidato (lido do disco, ver acima), a detecção
 * "isso dispara o eval" usa `gh api repos/{owner}/{repo}/contents/{path}?ref={sha}`
 * pra buscar o conteúdo ANTIGO (base) e NOVO (head) de cada
 * `.claude/agents/*.md` tocado — deliberado: a esteira que chama este
 * script pode estar rodando de um worktree que nunca fetchou os commits
 * exatos da PR (`git show {sha}:{path}` local falharia), então buscar via
 * API é a via robusta. Mesma lógica pura de
 * `scripts/lib/agent-eval-trigger-allowlist.ts` que `check-agent-eval-required.ts`
 * usa (via `git show` local, porque o runner do Actions SEMPRE tem os 2
 * SHAs fetchados com `fetch-depth: 0`) — só a FONTE do conteúdo difere
 * entre os dois chamadores, a decisão em si é a mesma função.
 *
 * ## Grader anti-fabricação de MCP (#8144 escopo) — TODO, não aplicável hoje
 *
 * Nenhum dos 2 agents cobertos pelo harness (`writer-destaque`,
 * `social-writer`) declara ferramenta MCP no frontmatter `tools:` hoje —
 * `agentDeclaresMcpTools` confirma isso lendo o frontmatter de verdade (não
 * uma suposição hardcoded). Enquanto isso for verdade, não há chamada de
 * MCP pra verificar fabricação sobre — o comentário da PR relata essa
 * checagem explicitamente como "não aplicável", nunca inventa um grader sem
 * o que checar. Se um dos 2 agents ganhar uma tool MCP no futuro, este é o
 * ponto certo pra adicionar o grader real (issue de follow-up, fora do
 * escopo da #8144).
 *
 * ## Delta de custo (#8144 escopo) — best-effort via cost.json existente
 *
 * `eval-prompt-regression.ts` já grava `_internal/cost.json` por lado
 * (baseline/candidato) de cada fixture quando `--live` (`writeCostArtifact`,
 * `scripts/lib/edition-cost.ts`) — este script só LÊ os dois
 * (`readCostArtifactFromDisk`) e soma `aggregate.overall.subagent_tokens`,
 * nunca reimplementa medição de custo. Reportado sempre que `--live` e os 2
 * artefatos existem; destacado explicitamente no comentário quando `model:`
 * mudou (é o caso em que o delta de custo é mais informativo — troca de
 * modelo tem preço por token diferente).
 *
 * ## Uso
 *
 *   # dry-run (default) — mostra o plano (agents/edições/repetições),
 *   # NUNCA spawna `claude`, não posta comentário nem aplica label:
 *   npx tsx scripts/run-agent-eval-for-pr.ts --pr 8200
 *
 *   # rodada real — gasta token de verdade (assinatura claude.ai), posta
 *   # comentário e aplica a label `agent-eval:passed`:
 *   npx tsx scripts/run-agent-eval-for-pr.ts --pr 8200 --live \
 *     --reference-editions 260901,260902,260903
 *
 *   # braços extras (#9043 item 3, mesmo formato do CLI do eval, #9003):
 *   # roda o corpo do candidato também nesses modelos/effort, comparados ao baseline:
 *   npx tsx scripts/run-agent-eval-for-pr.ts --pr 8200 --live \
 *     --arms claude-sonnet-5-6:low,claude-opus-5-6:low
 *
 * Com `--live`, a label que já estiver na PR é removida antes da primeira
 * chamada ao modelo e só volta se a rodada passar (#17360). Limites aceitos
 * disso (#17388):
 * - uma 2ª rodada no mesmo head que perca execução por cota deixa a PR SEM a
 *   label que a 1ª deu: é intencional, a label vale pela última rodada;
 * - não rodar duas `--live` na mesma PR ao mesmo tempo (sem lock): a 2ª tira a
 *   label que a 1ª acabou de aplicar;
 * - lote de merge montado durante uma reavaliação não herda a label e reprova
 *   (erro para o lado seguro; montar de novo depois).
 *
 * Com `--live`, depois da label o script confere o check `Check agent-eval
 * gate` no head da PR e só sai `0` com ele verde (#12830): o workflow não
 * rodava de novo sozinho com a label. Pede o rerun do run vermelho pela API
 * e, se o rerun for recusado, tira e repõe a label para gerar um `labeled`
 * novo. Espera até `--check-timeout-sec` (default 600); sem verde, sai `1`.
 *
 * O relatório (`data/reports/agent-eval/pr-N.md` + `data/reports/index.jsonl`)
 * é gravado no checkout PRINCIPAL, não no worktree de onde o script roda
 * (#11462, `resolveReportsRoot`); `--reports-root <path>` sobrepõe.
 *
 * Sem `--reference-editions`, deriva as `--num-editions` (default 3) mais
 * recentes sob `--editions-dir` (default `data/editions`, nos layouts flat e
 * nested — #11616, `deriveReferenceEditions`) que já têm
 * `_internal/01-approved.json` em disco e LEGÍVEL — edição ilegível
 * (placeholder só-na-nuvem do sync de `data/`, #12534) é pulada com aviso e a
 * derivação segue para a próxima; em `--reference-editions` explícito, edição
 * ilegível aborta com mensagem acionável e sugestão das legíveis
 * (`probeEditionReadable`). Worktree sem a junction `data/` cai
 * sozinho no `data/editions` do checkout principal (#11616,
 * `resolveEditionsRootDir`) — somente leitura. Fixtures vão para um diretório
 * temporário, removido em finally após coletar os custos (#11632). Mesmo espírito de
 * `find-current-edition.ts`, decisão automática com log explícito em vez de
 * exigir o operador digitar a lista toda vez (#5321, "perguntar é exceção").
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve, join, dirname } from "node:path";
import { parseArgs, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { extractFrontmatter } from "./validate-agent-frontmatter.ts";
import { classifyAgentEvalEligibility, evaluateAgentEvalTrigger, AGENT_FILE_RE, type AgentEvalTriggerVerdict, type PromptEvalAgent } from "./lib/agent-eval-trigger-allowlist.ts";
import { withTemporaryEvalFixtures } from "./lib/replay-stage-input.ts";
import { runPromptRegressionEval, summarizeEvalReport, summaryLines, collectSideFailures, collectSideWarnings, DEFAULT_REPETITIONS, DEFAULT_BASELINE_REF, type PromptRegressionEvalReport } from "./eval-prompt-regression.ts";
import { readCostArtifactFromDisk } from "./lib/edition-cost.ts";
import { registerReport } from "./lib/reports-registry.ts";
import { AGENT_EVAL_LABEL } from "./check-agent-eval-required.ts";
import { ClaudeCliError, preview } from "./lib/claude-cli-subprocess.ts";
import { parseArms, readAgentModelSpecAtGitRef, readAgentModelSpecFromDisk, type AgentModelSpec, type EvalArm } from "./lib/prompt-regression-eval.ts";
import { resolveRepoRoot } from "./lib/session-registry.ts";
import { enumerateEditionDirs } from "./lib/find-current-edition.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(import.meta.dirname, "..");
const DEFAULT_NUM_EDITIONS = 3;

// ---------------------------------------------------------------------------
// gh CLI — runner injetável (mesmo padrão de scripts/lib/gh-open-pr-fetch.ts,
// #7788: testável sem bater na API real).
// ---------------------------------------------------------------------------

export interface CommandRunnerResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (cmd: string, args: string[]) => CommandRunnerResult;

export const defaultRunner: CommandRunner = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? "", stderr: (r.stderr ?? "").toString() };
};

export interface PrMeta {
  number: number;
  url: string;
  title: string;
  baseRefOid: string;
  headRefOid: string;
  files: string[];
}

const SHA40_RE = /^[0-9a-f]{40}$/;

/**
 * SHA base da PR via API REST (`repos/{owner}/{repo}/pulls/{n}` → `.base.sha`)
 * em vez de `gh pr view --json baseRefOid` (#8403).
 *
 * **Por que não `--json baseRefOid`:** o `gh` do servidor `300` é 2.46.0 e
 * não expõe esse campo — `gh pr view ... --json ...,baseRefOid` aborta com
 * `Unknown JSON field: "baseRefOid"`, matando o script inteiro antes de
 * qualquer eval (e deixando o check `Check agent-eval gate` impossível de
 * satisfazer nessa máquina). Mesma classe do #6225 (`gh pr checks --json`
 * inexistente no 2.46.0, ver `scripts/lib/pr-checks-gate.ts`): a correção é
 * adaptar o script à versão que a distro entrega, nunca exigir um `gh` mais
 * novo.
 *
 * **Por que `.base.sha` e não o merge-base:** `.base.sha` do REST é
 * exatamente o mesmo valor que o `baseRefOid` do GraphQL — ambos leem o
 * `base_sha` gravado no registro da PR (verificado ao vivo na PR #8401 em
 * 19/09/2026: REST `.base.sha` e GraphQL `baseRefOid` devolveram o mesmo
 * `0e758609…`). O **merge-base** (`compare/{base}...{head}` →
 * `.merge_base_commit.sha`) é OUTRO commit sempre que o base ref andou entre
 * o fork da branch e a abertura da PR (na mesma #8401 deu `8c02a79a…`, 1
 * commit antes) — trocar por ele mudaria a semântica do conteúdo "antigo"
 * comparado por `fetchFileContentAtRef`, então não é a substituição certa.
 *
 * Falha ALTO (lança) em qualquer erro do `gh` ou se a saída não for um SHA
 * de 40 hex — nunca degrada pra string vazia, que faria
 * `fetchFileContentAtRef` buscar um ref inválido e (via 404) concluir
 * "arquivo ausente na base", ou seja, um trigger de eval fabricado.
 */
export function fetchPrBaseSha(prNumber: string, runner: CommandRunner): string {
  const r = runner("gh", ["api", `repos/{owner}/{repo}/pulls/${prNumber}`, "--jq", ".base.sha"]);
  if (r.status !== 0) {
    throw new Error(`[#8403] gh api repos/{owner}/{repo}/pulls/${prNumber} (.base.sha) falhou: ${r.stderr || `exit ${r.status}`}`);
  }
  const sha = r.stdout.trim();
  if (!SHA40_RE.test(sha)) {
    throw new Error(`[#8403] base.sha da PR ${prNumber} não é um SHA de 40 hex (recebido: ${JSON.stringify(sha)}) — abortando em vez de seguir com ref inválido.`);
  }
  return sha;
}

export function fetchPrMeta(prNumber: string, runner: CommandRunner): PrMeta {
  // `number,url,title,headRefOid,files` são todos suportados no gh 2.46.0
  // (conferido ao vivo); só `baseRefOid` não é — ele vem do REST, acima.
  const r = runner("gh", ["pr", "view", prNumber, "--json", "number,url,title,headRefOid,files"]);
  if (r.status !== 0) {
    throw new Error(`[#8144] gh pr view ${prNumber} falhou: ${r.stderr || `exit ${r.status}`}`);
  }
  let parsed: { number: number; url: string; title: string; headRefOid: string; files: Array<{ path: string }> };
  try {
    parsed = JSON.parse(r.stdout);
  } catch (err) {
    throw new Error(`[#8144] gh pr view ${prNumber} devolveu JSON inválido: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    number: parsed.number,
    url: parsed.url,
    title: parsed.title,
    baseRefOid: fetchPrBaseSha(prNumber, runner),
    headRefOid: parsed.headRefOid,
    files: (parsed.files ?? []).map((f) => f.path),
  };
}

/**
 * Busca o conteúdo de 1 arquivo num ref específico via API REST do GitHub —
 * `{owner}`/`{repo}` resolvidos automaticamente pelo `gh api` a partir do
 * repositório do `cwd` (nenhum owner/repo hardcoded). `null` **só** quando o
 * arquivo genuinamente NÃO EXISTE naquele ref (404 confirmado no `stderr`) —
 * mesma convenção de `gitShowFileAtSha` (diff-touched-lines.ts).
 *
 * **Qualquer outra falha (rate limit 403, token expirado 401, 5xx, timeout
 * de rede) LANÇA em vez de devolver `null`** (#8144 fix — achados
 * independentes de `pr-test-analyzer` e `silent-failure-hunter` no fleet
 * review da PR #8173). Antes desta correção, `r.status !== 0` colapsava
 * "arquivo ausente" e "falha de infra" no mesmo `null` — se as DUAS
 * chamadas (`getOldContent`/`getNewContent` pro mesmo agent) falhassem por
 * motivo de infra, `evaluateAgentEvalTrigger` recebia `(null, null)` e
 * concluía `triggers: false`, tornando uma mudança REAL de prompt
 * indistinguível de "nada mudou" — exatamente o modo de falha que este gate
 * de CI existe pra prevenir. `main()` (nível superior) já é `async` e
 * envolvido em `.catch(() => process.exit(1))`, então esta exceção vira
 * `exit` não-zero sem precisar de try/catch adicional nos chamadores.
 */
export function fetchFileContentAtRef(path: string, ref: string, runner: CommandRunner): string | null {
  const r = runner("gh", ["api", `repos/{owner}/{repo}/contents/${path}?ref=${ref}`, "--jq", ".content"]);
  if (r.status !== 0) {
    if (/HTTP 404|Not Found/i.test(r.stderr)) return null; // arquivo genuinamente ausente naquele ref
    throw new Error(`[#8144] falha ao buscar ${path}@${ref} via gh api (não é 404 — provável falha de infra, ex: rate limit/token expirado/5xx): ${r.stderr || `exit ${r.status}`}`);
  }
  const b64 = r.stdout.trim();
  if (!b64 || b64 === "null") return null;
  return Buffer.from(b64.replace(/\s/g, ""), "base64").toString("utf8");
}

/**
 * Aplica a label via REST (`POST /repos/{o}/{r}/issues/{n}/labels`) e relê
 * as labels da PR pra confirmar (#9339). Nunca `gh pr edit --add-label`: o
 * GraphQL dele quebra com "Projects (classic) is being deprecated" e já
 * deixou o gate #8144 vermelho sem sinal de falha. Lança em qualquer falha
 * (escrita, releitura, ou label ausente na releitura) — o `main` converte em
 * exit 1. Mesma família de `scripts/lib/gh-pr-safe-edit.ts` (#6292).
 */
export function addLabel(prNumber: string, label: string, runner: CommandRunner): void {
  const w = runner("gh", ["api", "-X", "POST", `repos/{owner}/{repo}/issues/${prNumber}/labels`, "-f", `labels[]=${label}`]);
  if (w.status !== 0) {
    throw new Error(`[#9339] gh api POST issues/${prNumber}/labels (${label}) falhou: ${w.stderr || w.stdout || `exit ${w.status}`}`);
  }
  const v = runner("gh", ["api", `repos/{owner}/{repo}/issues/${prNumber}/labels?per_page=100`, "--jq", ".[].name"]);
  if (v.status !== 0) {
    throw new Error(`[#9339] label ${label} escrita, mas a releitura das labels da PR #${prNumber} falhou: ${v.stderr || `exit ${v.status}`}`);
  }
  const names = v.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!names.includes(label)) {
    throw new Error(`[#9339] POST reportou sucesso mas a label ${label} não aparece na releitura da PR #${prNumber} (labels: ${names.join(", ") || "nenhuma"})`);
  }
}

/**
 * #9338: com `--live`, HEAD local ≠ headRefOid da PR ABORTA — o corpo
 * candidato é lido do disco, então rodar fora do head compara baseline com
 * outro código (ex: master consigo mesmo) e daria um falso `agent-eval:passed`.
 * Em dry-run só avisa (nada é aplicado). HEAD local ilegível conta como
 * divergente em `--live` (não dá pra provar que bate).
 */
export function checkHeadMatchesPr(
  localHead: string,
  headRefOid: string,
  live: boolean,
): { ok: true; warning?: string } | { ok: false; error: string } {
  if (localHead && localHead === headRefOid) return { ok: true };
  const desc = localHead
    ? `HEAD local (${localHead.slice(0, 8)}) difere do headRefOid da PR (${headRefOid.slice(0, 8)})`
    : `HEAD local ilegível (git rev-parse HEAD falhou) — não dá pra confirmar que bate com o headRefOid da PR (${headRefOid.slice(0, 8)})`;
  const why = "o corpo CANDIDATO do agent é lido do DISCO, então o comando precisa rodar com a branch da PR checked-out (ex: no worktree da PR)";
  if (live) return { ok: false, error: `[#9338] ABORTANDO: ${desc} — ${why}. Nenhuma label/comentário aplicado.` };
  return { ok: true, warning: `[#8144] AVISO: ${desc} — ${why}.` };
}

export function postComment(prNumber: string, bodyFilePath: string, runner: CommandRunner): void {
  const r = runner("gh", ["pr", "comment", prNumber, "--body-file", bodyFilePath]);
  if (r.status !== 0) {
    throw new Error(`[#8144] gh pr comment ${prNumber} falhou: ${r.stderr || `exit ${r.status}`}`);
  }
}

/** Tira uma label antiga quando a rodada não mediu; `true` se ela estava lá. Lança sem confirmar a remoção. */
export function removeLabelIfPresent(prNumber: string, label: string, runner: CommandRunner): boolean {
  const present = (): boolean => {
    const r = runner("gh", ["api", `repos/{owner}/{repo}/issues/${prNumber}/labels?per_page=100`, "--jq", ".[].name"]);
    if (r.status !== 0) {
      throw new Error(`[#17360] não li as labels da PR #${prNumber}; ${label} pode estar aplicada: ${r.stderr || `exit ${r.status}`}`);
    }
    return r.stdout.split("\n").map((s) => s.trim()).includes(label);
  };
  if (!present()) return false;
  const d = runner("gh", ["api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`]);
  // 404 = outro processo já tirou; a releitura confirma.
  const gone = /HTTP 404|Label does not exist/i.test(d.stderr);
  if ((d.status !== 0 && !gone) || present()) {
    throw new Error(`[#17360] a label ${label} continua na PR #${prNumber}; remover à mão: ${d.stderr || `exit ${d.status}`}`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Reexecução do check "Check agent-eval gate" depois da label (#12830)
// ---------------------------------------------------------------------------

/** Arquivo do workflow do gate (`.github/workflows/agent-eval-required.yml`). */
export const AGENT_EVAL_WORKFLOW_FILE = "agent-eval-required.yml";
export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_CHECK_POLL_MS = 15 * 1000;

export interface WorkflowRunInfo {
  id: number;
  status: string;
  conclusion: string | null;
  runAttempt: number;
}

/**
 * Runs do workflow do gate no SHA head da PR, via REST. Lança em falha do
 * `gh` ou JSON inválido: uma consulta que falha nunca vira "nenhum run".
 */
export function listAgentEvalRuns(headSha: string, runner: CommandRunner): WorkflowRunInfo[] {
  const r = runner("gh", [
    "api",
    `repos/{owner}/{repo}/actions/workflows/${AGENT_EVAL_WORKFLOW_FILE}/runs?head_sha=${headSha}&per_page=30`,
    "--jq",
    "[.workflow_runs[] | {id, status, conclusion, run_attempt}]",
  ]);
  if (r.status !== 0) {
    throw new Error(`[#12830] consulta dos runs de ${AGENT_EVAL_WORKFLOW_FILE} em ${headSha.slice(0, 8)} falhou: ${r.stderr || `exit ${r.status}`}`);
  }
  let parsed: Array<{ id: number; status: string; conclusion: string | null; run_attempt?: number }>;
  try {
    parsed = JSON.parse(r.stdout.trim() || "[]");
  } catch (err) {
    throw new Error(`[#12830] runs de ${AGENT_EVAL_WORKFLOW_FILE} vieram em JSON inválido: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parsed.map((w) => ({ id: w.id, status: w.status, conclusion: w.conclusion ?? null, runAttempt: w.run_attempt ?? 1 }));
}

/** O run mais recente (maior id; ids do Actions são crescentes). */
export function latestRun(runs: WorkflowRunInfo[]): WorkflowRunInfo | null {
  return runs.reduce<WorkflowRunInfo | null>((best, r) => (best === null || r.id > best.id ? r : best), null);
}

/**
 * Run concluído como `cancelled` (#12861) — no gate, quase sempre a
 * `concurrency: cancel-in-progress` do workflow derrubando um run porque
 * outro do mesmo ref entrou. Não decide verde nem vermelho.
 */
export function isCancelledRun(run: WorkflowRunInfo): boolean {
  return run.status === "completed" && run.conclusion === "cancelled";
}

/** Pede a reexecução do run via REST. Devolve o erro em vez de lançar: o caller tenta o fallback. */
export function requestWorkflowRerun(runId: number, runner: CommandRunner): { ok: true } | { ok: false; error: string } {
  const r = runner("gh", ["api", "-X", "POST", `repos/{owner}/{repo}/actions/runs/${runId}/rerun`]);
  if (r.status === 0) return { ok: true };
  return { ok: false, error: r.stderr || r.stdout || `exit ${r.status}` };
}

/**
 * Fallback quando o rerun é recusado (PR #12426: "cannot be rerun; its
 * workflow file may be broken"): tira e repõe a label, o que gera um evento
 * `labeled` novo e, com ele, um run novo do workflow. Lança se a remoção ou a
 * reposição falhar (a reposição relê as labels, `addLabel`).
 */
export function retriggerViaLabelToggle(prNumber: string, label: string, runner: CommandRunner): void {
  const d = runner("gh", ["api", "-X", "DELETE", `repos/{owner}/{repo}/issues/${prNumber}/labels/${encodeURIComponent(label)}`]);
  if (d.status !== 0 && !/HTTP 404|Not Found|Label does not exist/i.test(d.stderr)) {
    throw new Error(`[#12830] remoção da label ${label} da PR #${prNumber} falhou: ${d.stderr || `exit ${d.status}`}`);
  }
  try {
    addLabel(prNumber, label, runner);
  } catch (err) {
    throw new Error(`[#12830] a label ${label} foi removida para disparar o workflow, mas a reposição falhou — reaplicar à mão: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface EnsureCheckGreenParams {
  prNumber: string;
  headSha: string;
  label: string;
  runner: CommandRunner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  log?: (msg: string) => void;
}

export type EnsureCheckGreenResult =
  | { ok: true; runId: number; action: "none" | "rerun" | "label-toggle" }
  | { ok: false; error: string };

/**
 * #12830 — depois da label, o check do gate seguia vermelho até alguém rodar
 * `gh run rerun` à mão (PR #12649), e numa PR o rerun nem era aceito (#12426).
 * O gate lê as labels AO VIVO (`check-agent-eval-required.ts`), então basta
 * um run novo depois da label. Laço:
 *
 * - run mais recente em andamento (ex.: o do próprio `labeled`) → espera;
 * - run mais recente `success` → verde, sucesso;
 * - run mais recente concluído sem sucesso, nenhuma ação ainda → pede rerun
 *   (REST); se recusado, ou sem run nenhum, tira e repõe a label;
 * - depois da ação, um run/tentativa MAIS NOVO que conclui sem sucesso → falha
 *   (o gate rodou de novo e continua vermelho); o mesmo run antigo ainda
 *   concluído → a reexecução não registrou ainda, espera;
 * - run `cancelled` (concurrency `cancel-in-progress`, #12861) nunca decide:
 *   "mais recente" é sempre o mais recente não cancelado;
 * - prazo esgotado → falha.
 *
 * Nunca lança por estado do check: devolve `{ ok: false }` com a mensagem.
 * Falha na consulta dos runs ou no fallback de label propaga (lança).
 */
export async function ensureAgentEvalCheckGreen(params: EnsureCheckGreenParams): Promise<EnsureCheckGreenResult> {
  const sleep = params.sleep ?? ((ms: number) => new Promise<void>((res) => setTimeout(res, ms)));
  const now = params.now ?? (() => Date.now());
  const timeoutMs = params.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const pollMs = params.pollMs ?? DEFAULT_CHECK_POLL_MS;
  const log = params.log ?? ((m: string) => console.log(m));
  const deadline = now() + timeoutMs;
  let action: { kind: "rerun" | "label-toggle"; runId: number; attempt: number } | null = null;

  for (;;) {
    const runs = listAgentEvalRuns(params.headSha, params.runner);
    // #12861: `agent-eval-required.yml` tem `concurrency` com
    // `cancel-in-progress`, então o rerun pedido e o run do `labeled` se
    // cancelam um ao outro. Run `cancelled` não diz se o gate passa: a decisão
    // fica com o run mais recente NÃO cancelado. Só cancelados, sem ação ainda
    // → reexecuta o mais recente deles; com ação já feita → espera o outro
    // run/tentativa (o prazo cobre o caso em que nenhum aparece).
    const latest = latestRun(runs.filter((r) => !isCancelledRun(r)));
    if (latest && latest.status === "completed" && latest.conclusion === "success") {
      return { ok: true, runId: latest.id, action: action?.kind ?? "none" };
    }
    if (!latest || latest.status === "completed") {
      if (action === null) {
        const target = latest ?? latestRun(runs);
        if (target) {
          const rr = requestWorkflowRerun(target.id, params.runner);
          if (rr.ok) {
            action = { kind: "rerun", runId: target.id, attempt: target.runAttempt };
            log(`[#12830] check do gate vermelho (run ${target.id}, ${target.conclusion}) — reexecução pedida.`);
          } else {
            log(`[#12830] rerun do run ${target.id} recusado (${rr.error.trim()}) — tirando e repondo a label "${params.label}" para disparar um run novo.`);
            retriggerViaLabelToggle(params.prNumber, params.label, params.runner);
            action = { kind: "label-toggle", runId: target.id, attempt: target.runAttempt };
          }
        } else {
          log(`[#12830] nenhum run de ${AGENT_EVAL_WORKFLOW_FILE} no head ${params.headSha.slice(0, 8)} — tirando e repondo a label "${params.label}" para disparar um.`);
          retriggerViaLabelToggle(params.prNumber, params.label, params.runner);
          action = { kind: "label-toggle", runId: 0, attempt: 0 };
        }
      } else if (latest && (latest.id > action.runId || (latest.id === action.runId && latest.runAttempt > action.attempt))) {
        return {
          ok: false,
          error: `[#12830] o check "Check agent-eval gate" rodou de novo depois da label (run ${latest.id}, tentativa ${latest.runAttempt}) e terminou ${latest.conclusion} — ler o log do run.`,
        };
      }
    }
    if (now() >= deadline) {
      const shown = latest ?? latestRun(runs);
      const state = shown ? `run ${shown.id} ${shown.status}/${shown.conclusion ?? "-"}` : "nenhum run";
      return {
        ok: false,
        error: `[#12830] o check "Check agent-eval gate" não ficou verde em ${Math.round(timeoutMs / 1000)}s (${state}) — conferir com gh pr checks ${params.prNumber}.`,
      };
    }
    await sleep(pollMs);
  }
}

// ---------------------------------------------------------------------------
// Lógica pura — testável sem gh/disco real.
// ---------------------------------------------------------------------------

export interface TriggeringAgent {
  agent: PromptEvalAgent;
  verdict: AgentEvalTriggerVerdict;
}

/**
 * Filtra `changedFiles` pros `.claude/agents/{agent}.md` MAPEADOS
 * (`classifyAgentEvalEligibility`) cuja mudança dispara o eval
 * (`evaluateAgentEvalTrigger`). Agents excluídos/não-classificados nunca
 * entram aqui — mesma decisão de `check-agent-eval-required.ts`, reusando a
 * MESMA lib (`scripts/lib/agent-eval-trigger-allowlist.ts`), nunca uma 2ª
 * implementação da regra.
 */
export function findTriggeringAgents(changedFiles: string[], getOldContent: (path: string) => string | null, getNewContent: (path: string) => string | null): TriggeringAgent[] {
  const out: TriggeringAgent[] = [];
  for (const path of changedFiles) {
    const m = AGENT_FILE_RE.exec(path);
    if (!m) continue;
    const eligibility = classifyAgentEvalEligibility(m[1]);
    if (eligibility.status !== "mapped") continue;
    const verdict = evaluateAgentEvalTrigger(eligibility.agent, getOldContent(path), getNewContent(path));
    if (verdict.triggers) out.push({ agent: eligibility.agent, verdict });
  }
  return out;
}

/** `true` se o valor do campo `tools:` do frontmatter cita alguma ferramenta `mcp__*`. Deriva do arquivo real (nunca hardcoded) — ver docstring do módulo, seção "Grader anti-fabricação de MCP". `content === null` (arquivo ausente) devolve `false` — sem tools declaradas, sem MCP. */
export function agentDeclaresMcpTools(content: string | null): boolean {
  if (content === null) return false;
  const fm = extractFrontmatter(content);
  if (fm === null) return false;
  const m = fm.match(/^tools:\s*(.+)$/m);
  if (!m) return false;
  return /mcp__/.test(m[1]);
}

/** Dado os nomes de subdiretório sob `editionsRootDir` (ex: `readdirSync` já filtrado por `withFileTypes`), devolve as `limit` edições AAMMDD mais recentes que `hasApprovedJson` confirma terem fixture utilizável — ordenado ASCENDENTE (mesma convenção de `candidates[candidates.length - 1]` usada em outras skills deste repo pra "a mais recente"). `hasApprovedJson` é injetável pra testar sem disco real. */
export function pickDefaultReferenceEditions(dirNames: string[], hasApprovedJson: (dirName: string) => boolean, limit: number = DEFAULT_NUM_EDITIONS): string[] {
  const candidates = dirNames.filter((d) => /^\d{6}$/.test(d) && hasApprovedJson(d)).sort();
  return candidates.slice(Math.max(0, candidates.length - limit));
}

/**
 * #11616 — deriva as edições de referência enumerando os DOIS layouts
 * (flat legado `data/editions/AAMMDD` e nested `data/editions/AAMM/AAMMDD`,
 * #2463). Antes lia só o 1º nível com `readdirSync`: no layout nested o 1º
 * nível são pastas `AAMM` (4 dígitos), que `pickDefaultReferenceEditions`
 * descarta — a derivação automática devolvia "(nenhuma)" em todo checkout
 * real. `enumerate` é injetável pra teste; default `enumerateEditionDirs`,
 * a mesma resolução dual que `createReplayFixture` usa pra achar a edição.
 */
export function deriveReferenceEditions(
  editionsRootDir: string,
  limit: number = DEFAULT_NUM_EDITIONS,
  enumerate: (root: string) => Map<string, string> = enumerateEditionDirs,
  probe: (editionDir: string) => EditionReadability = probeEditionReadable,
): string[] {
  return deriveReferenceEditionsDetailed(editionsRootDir, limit, enumerate, probe).editions;
}

// ---------------------------------------------------------------------------
// Edição de referência ilegível (#12534)
// ---------------------------------------------------------------------------

/** Resultado da sonda de legibilidade de uma edição de referência (#12534). */
export type EditionReadability = { ok: true } | { ok: false; reason: string };

/**
 * Arquivos que o fixture do Stage 2 copia (`STAGE_INPUT_FILES["2"]` de
 * `replay-stage-input.ts`): `01-approved.json` é obrigatório; os demais
 * só precisam ser legíveis quando existem.
 */
const REQUIRED_REFERENCE_FILE = join("_internal", "01-approved.json");
const OPTIONAL_REFERENCE_FILES = ["01-categorized.md"];

/**
 * #12534 — confere se a edição de referência é LEGÍVEL de verdade, não só
 * presente. Placeholder do Google Drive só-na-nuvem (não hidratado) passa no
 * `existsSync`, mas a leitura falha (ou volta vazia) — a rodada 261108b
 * quebrou no meio do `copyFileSync` do fixture com 261106/261109 assim.
 * Lê o conteúdo inteiro (o que força a hidratação quando o cliente do
 * Google Drive está de pé) e exige JSON válido no `01-approved.json`. Nunca
 * lança. `readFile` é injetável pra teste.
 */
export function probeEditionReadable(
  editionDir: string,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
  fileExists: (path: string) => boolean = existsSync,
): EditionReadability {
  const approvedPath = join(editionDir, REQUIRED_REFERENCE_FILE);
  if (!fileExists(approvedPath)) return { ok: false, reason: "sem _internal/01-approved.json" };
  let raw: string;
  try {
    raw = readFile(approvedPath);
  } catch (err) {
    return { ok: false, reason: `leitura de _internal/01-approved.json falhou (${errCode(err)})` };
  }
  if (raw.trim() === "") return { ok: false, reason: "_internal/01-approved.json vazio (placeholder não hidratado?)" };
  try {
    JSON.parse(raw);
  } catch {
    return { ok: false, reason: "_internal/01-approved.json não é JSON válido" };
  }
  for (const rel of OPTIONAL_REFERENCE_FILES) {
    const p = join(editionDir, rel);
    if (!fileExists(p)) continue;
    try {
      readFile(p);
    } catch (err) {
      return { ok: false, reason: `leitura de ${rel} falhou (${errCode(err)})` };
    }
  }
  return { ok: true };
}

function errCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.message : String(err);
}

export interface SkippedReferenceEdition {
  edition: string;
  reason: string;
}

/**
 * #12534 — derivação automática que PULA edição ilegível e segue para a
 * próxima mais recente. Sonda da mais recente para a mais antiga e para ao
 * juntar `limit` legíveis: não lê (nem força hidratar) o arquivo inteiro de
 * edições que não vão entrar. Saída ascendente, mesma convenção de
 * `pickDefaultReferenceEditions`; `skipped` vai pro log do operador.
 */
export function deriveReferenceEditionsDetailed(
  editionsRootDir: string,
  limit: number = DEFAULT_NUM_EDITIONS,
  enumerate: (root: string) => Map<string, string> = enumerateEditionDirs,
  probe: (editionDir: string) => EditionReadability = probeEditionReadable,
): { editions: string[]; skipped: SkippedReferenceEdition[] } {
  const dirs = enumerate(editionsRootDir);
  const candidates = [...dirs.keys()].filter((d) => /^\d{6}$/.test(d)).sort().reverse();
  const picked: string[] = [];
  const skipped: SkippedReferenceEdition[] = [];
  for (const edition of candidates) {
    if (picked.length >= limit) break;
    const result = probe(dirs.get(edition)!);
    if (result.ok) picked.push(edition);
    else if (result.reason !== "sem _internal/01-approved.json") skipped.push({ edition, reason: result.reason });
  }
  return { editions: picked.reverse(), skipped };
}

/**
 * #12534 — `--reference-editions` explícito: devolve as edições da lista que
 * não estão em disco ou não são legíveis. Quem passa a lista à mão escolheu
 * as edições, então o caller aborta com mensagem acionável em vez de trocar
 * por outras em silêncio.
 */
export function findUnreadableReferenceEditions(
  editionsRootDir: string,
  editions: string[],
  enumerate: (root: string) => Map<string, string> = enumerateEditionDirs,
  probe: (editionDir: string) => EditionReadability = probeEditionReadable,
): SkippedReferenceEdition[] {
  const dirs = enumerate(editionsRootDir);
  const out: SkippedReferenceEdition[] = [];
  for (const edition of editions) {
    const dir = dirs.get(edition);
    if (dir === undefined) {
      out.push({ edition, reason: `não encontrada sob ${editionsRootDir}` });
      continue;
    }
    const result = probe(dir);
    if (!result.ok) out.push({ edition, reason: result.reason });
  }
  return out;
}

/** Mensagem acionável (#12534) para edição de referência ilegível. */
export function formatUnreadableEditionsMessage(unreadable: SkippedReferenceEdition[], readableSuggestion: string[]): string {
  const list = unreadable.map((u) => `${u.edition} (${u.reason})`).join("; ");
  const suggestion =
    readableSuggestion.length > 0
      ? ` Edições legíveis agora: --reference-editions ${readableSuggestion.join(",")} (ou omita a flag para derivar só as legíveis).`
      : " Nenhuma outra edição legível encontrada para sugerir.";
  return (
    `[#12534] Edição de referência ilegível: ${list}. ` +
    `Causa provável: arquivo só na nuvem (Drive for desktop em modo streaming: marque a pasta da edição como "Disponível off-line" ou abra os arquivos) ` +
    `ou corrompido/em conflito no bisync do 300, onde a cópia local é completa e esperar não resolve (confira o log do bisync e as cópias .conflictN na pasta).` +
    suggestion
  );
}

/**
 * #11616 — resolve o diretório de edições. O script roda com o cwd no
 * worktree da PR (o corpo candidato vem do disco), e worktree de subagente
 * não tem a junction `data/` — o coordenador precisava criar à mão um
 * symlink de `data/editions` dentro do worktree. Ordem: `--editions-dir`
 * explícito vence (relativo ao worktree); senão `{worktree}/data/editions`
 * se existir; senão `data/editions` do checkout PRINCIPAL (mesmo
 * `resolveRepoRoot` do relatório, #11462) se existir; senão devolve o path
 * do worktree e o caller aborta com a mensagem de "nenhuma edição".
 */
export function resolveEditionsRootDir(params: {
  override?: string;
  worktreeRoot: string;
  resolveMainRoot?: (cwd: string) => string;
  dirExists?: (path: string) => boolean;
}): { dir: string; note?: string } {
  if (params.override !== undefined && params.override.trim() !== "") {
    return { dir: resolve(params.worktreeRoot, params.override) };
  }
  const exists = params.dirExists ?? existsSync;
  const local = join(params.worktreeRoot, "data", "editions");
  if (exists(local)) return { dir: local };
  const resolveMain = params.resolveMainRoot ?? resolveRepoRoot;
  let mainRoot: string;
  try {
    mainRoot = resolveMain(params.worktreeRoot);
  } catch {
    return { dir: local };
  }
  const main = join(mainRoot, "data", "editions");
  if (main !== local && exists(main)) {
    return {
      dir: main,
      note: `[#11616] ${local} ausente (worktree sem a junction data/) — usando as edições do checkout principal: ${main}.`,
    };
  }
  return { dir: local };
}

export interface CostDelta {
  agent: PromptEvalAgent;
  edition: string;
  baselineTokens: number | null;
  candidateTokens: number | null;
  deltaTokens: number | null;
}

/** `null` em qualquer lado quando o `cost.json` correspondente não existe (dry-run, ou falha de parse — `readCostArtifactFromDisk` já devolve `null` nesse caso) — nunca um delta fabricado sobre dado ausente. */
export function computeCostDelta(agent: PromptEvalAgent, edition: string, baselineTotal: number | null, candidateTotal: number | null): CostDelta {
  return {
    agent,
    edition,
    baselineTokens: baselineTotal,
    candidateTokens: candidateTotal,
    deltaTokens: baselineTotal !== null && candidateTotal !== null ? candidateTotal - baselineTotal : null,
  };
}

export interface AgentEvalPrReportInput {
  prNumber: number;
  prUrl: string;
  prTitle: string;
  triggering: TriggeringAgent[];
  reports: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>>;
  costDeltas: CostDelta[];
  mcpApplicable: boolean;
  live: boolean;
}

/**
 * Uma linha por comparação (lado x baseline), somando os agents. Vazio quando
 * não há nenhum delta (dry-run ou sem report) — nunca um "0/0/0" fabricado.
 */
function summarizeAgentEvalVerdicts(input: AgentEvalPrReportInput): string[] {
  const rows = new Map<string, { regressed: number; improved: number; rest: number; notApplicable: number }>();
  for (const t of input.triggering) {
    const report = input.reports[t.agent];
    if (!report || report.dry_run) continue;
    for (const c of summarizeEvalReport(report).comparisons) {
      const row = rows.get(c.label) ?? { regressed: 0, improved: 0, rest: 0, notApplicable: 0 };
      row.regressed += c.deltas.regressed;
      row.improved += c.deltas.improved;
      row.rest += c.deltas.unchanged + c.deltas.inconclusive;
      row.notApplicable += c.deltas["not-applicable"];
      rows.set(c.label, row);
    }
  }
  return [...rows]
    .filter(([, r]) => r.regressed + r.improved + r.rest > 0)
    .map(([label, r]) => `${label}: ${r.regressed} regressão(ões) / ${r.improved} melhoria(s) / ${r.rest} inconclusive/unchanged encontrada(s).${r.notApplicable ? ` ${r.notApplicable} grader(es) não se aplica(m).` : ""}`);
}

/**
 * Motivos para NÃO aplicar `agent-eval:passed`: algum agent sem nenhuma edição
 * comparável em que o baseline executou e o candidato deu saída válida,
 * execução não feita num dos dois, resposta do candidato cortada ou recusada,
 * ou edição cujo material não pôde ser montado. Braço extra não bloqueia.
 */
export function agentEvalGateProblems(
  triggering: TriggeringAgent[],
  reports: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>>,
): string[] {
  type Side = PromptRegressionEvalReport["editions"][number]["baseline"];
  const executed = (side: Side): boolean => side.outcomes.some((o) => !o.dryRun && !o.notExecuted);
  const measured = (side: Side): boolean =>
    side.outcomes.some((o) => !o.dryRun && o.producedOutput && !o.failure && !o.notExecuted);
  const problems: string[] = [];
  for (const t of triggering) {
    const report = reports[t.agent];
    if (!report?.editions.some((e) => e.comparable && executed(e.baseline) && measured(e.candidate))) {
      problems.push(`${t.agent}: nenhuma edição comparável com o baseline executado e saída do candidato`);
    }
    const notExecuted = (report?.editions ?? [])
      .flatMap((e) => [...e.baseline.outcomes, ...e.candidate.outcomes])
      .filter((o) => o.notExecuted).length;
    if (notExecuted > 0) problems.push(`${t.agent}: ${notExecuted} execução(ões) não executada(s)`);
    const cut = (report?.editions ?? []).flatMap((e) => e.candidate.outcomes).filter((o) => o.failure?.kind === "stop-reason").length;
    if (cut > 0) problems.push(`${t.agent}: ${cut} resposta(s) do candidato cortada(s) ou recusada(s)`);
    const errored = (report?.editions ?? []).filter((e) => e.missing?.some((m) => m.kind === "error")).map((e) => e.edition);
    if (errored.length > 0) problems.push(`${t.agent}: material não montado na(s) edição(ões) ${errored.join(", ")}`);
  }
  return problems;
}

/** Teto de corpo de comentário do GitHub. */
const PR_COMMENT_MAX_CHARS = 65536;

/**
 * Publica o relatório na PR. A label só entra sem `problems`, e ANTES do
 * comentário: reaplicar label é no-op, repostar comentário duplica (#2038).
 */
export function publishAgentEvalResult(params: {
  prNumber: string;
  reportPath: string;
  problems: string[];
  runner: CommandRunner;
}): { labeled: boolean } {
  const { prNumber, reportPath, problems, runner } = params;
  let removeError: Error | undefined;
  if (problems.length === 0) addLabel(prNumber, AGENT_EVAL_LABEL, runner);
  else {
    try {
      removeLabelIfPresent(prNumber, AGENT_EVAL_LABEL, runner);
    } catch (err) {
      // O relatório ainda é publicado; o erro sai depois do comentário.
      removeError = err as Error;
    }
  }
  let bodyPath = reportPath;
  const body = readFileSync(reportPath, "utf8");
  if (body.length > PR_COMMENT_MAX_CHARS) {
    bodyPath = reportPath.replace(/\.md$/, ".comment.md");
    writeFileSync(bodyPath, `${body.slice(0, PR_COMMENT_MAX_CHARS - 200)}\n\n_Relatório cortado: texto inteiro em ${reportPath}._\n`, "utf8");
  }
  try {
    postComment(prNumber, bodyPath, runner);
  } catch (err) {
    if (!removeError) throw err;
    throw new Error(`${removeError.message}\nE o comentário também falhou: ${(err as Error).message}`);
  }
  if (removeError) throw removeError;
  return { labeled: problems.length === 0 };
}

/** Renderização pura (markdown) — usada tanto pro arquivo persistido em `data/reports/agent-eval/` quanto (versão resumida) pro comentário da PR. Nunca toca disco/rede. */
export function renderAgentEvalPrReport(input: AgentEvalPrReportInput): string {
  const lines: string[] = [];
  lines.push(`# Eval de regressão de prompt — PR #${input.prNumber}`);
  lines.push("");
  lines.push(`PR: ${input.prUrl}`);
  lines.push(`Título: ${input.prTitle}`);
  lines.push(`Modo: ${input.live ? "LIVE (agent real rodou, custo real)" : "DRY-RUN (nenhum agent rodou)"}`);
  lines.push("");
  // Resumo agregado NO TOPO (#8144 fix, achado silent-failure-hunter na PR
  // #8173): a label `agent-eval:passed` significa "o eval rodou e está
  // registrado", NUNCA "passou sem regressão" — é warning-only por desenho
  // (ver rodapé). Sem este aviso explícito logo no início, o veredito real
  // fica enterrado por grader/edição, e quem só olha a label/check da PR
  // pode ler "passed" como "sem problema".
  lines.push(`**Este selo NÃO significa "sem regressão" — significa "o eval rodou e foi registrado". Ver vereditos por grader abaixo.**`);
  const verdictSummary = summarizeAgentEvalVerdicts(input);
  lines.push(...verdictSummary);
  const problems = input.live ? agentEvalGateProblems(input.triggering, input.reports) : [];
  if (problems.length > 0) {
    lines.push("", `**Label \`${AGENT_EVAL_LABEL}\` NÃO aplicada:**`, ...problems.map((p) => `- ${p}`));
  }
  lines.push("");
  lines.push("## Agents que dispararam o eval");
  lines.push("");
  for (const t of input.triggering) {
    lines.push(`- **${t.agent}** — ${t.verdict.reason}`);
  }
  lines.push("");

  for (const t of input.triggering) {
    const report = input.reports[t.agent];
    lines.push(`## ${t.agent}`);
    lines.push("");
    if (!report) {
      lines.push("_eval não rodou pra este agent (ver log de execução)._");
      lines.push("");
      continue;
    }
    lines.push(`baseline_ref=${report.baseline_ref} repetitions=${report.repetitions} dry_run=${report.dry_run}`);
    lines.push("");
    // #12183 item 6: ressalva de leitura (ex.: baseline e candidato medem textos diferentes).
    for (const c of report.caveats ?? []) {
      lines.push(`> ${c}`);
      lines.push("");
    }
    const summary = summarizeEvalReport(report);
    lines.push(`Edições comparáveis: ${summary.editions_comparable} de ${summary.editions_total}.`);
    if (!report.dry_run) lines.push(...summaryLines(summary).map((l) => `- ${l}`));
    lines.push("");
    for (const e of report.editions) {
      lines.push(`### edição ${e.edition}`);
      lines.push("");
      if (!e.comparable) {
        lines.push("**NÃO COMPARÁVEL** (fora do resumo dos deltas). Faltou:");
        for (const m of e.missing) lines.push(`- ${m.what}: ${m.reason}`);
      }
      for (const note of e.context_notes) lines.push(`- nota: ${note}`);
      for (const s of [e.baseline, e.candidate, ...e.arms.map((a) => a.outcome)]) {
        for (const f of collectSideFailures(s)) lines.push(`- ${f}`);
        // Truncado: comentário de PR tem teto de 65536 chars. O texto inteiro fica no .json.
        for (const w of collectSideWarnings(s)) {
          const text = w.text.replace(/\s+/g, " ");
          lines.push(`- warning (${s.side}, ${w.count}x): ${text.length > 200 ? `${text.slice(0, 200)}...` : text}`);
        }
      }
      if (report.dry_run) {
        lines.push("_dry-run — sem veredito de grader._");
      } else if (e.comparable) {
        for (const d of e.deltas) {
          lines.push(`- ${d.name}: **${d.verdict}**`);
        }
        // #9043 item 3: braços extras (`--arms`) — cada um comparado ao baseline.
        for (const a of e.arms ?? []) {
          lines.push(`- braço ${a.arm.model}${a.arm.effort ? `:${a.arm.effort}` : ""} (vs baseline):`);
          for (const d of a.deltas) {
            lines.push(`  - ${d.name}: **${d.verdict}**`);
          }
        }
      }
      const costRows = input.costDeltas.filter((c) => c.agent === t.agent && c.edition === e.edition);
      for (const c of costRows) {
        if (c.baselineTokens === null && c.candidateTokens === null) continue;
        const deltaStr = c.deltaTokens === null ? "indisponível" : c.deltaTokens > 0 ? `+${c.deltaTokens}` : String(c.deltaTokens);
        const highlight = t.verdict.modelChanged ? " (model: mudou — delta relevante)" : "";
        lines.push(`- custo: baseline=${c.baselineTokens ?? "?"} candidato=${c.candidateTokens ?? "?"} delta=${deltaStr} tokens${highlight}`);
      }
      lines.push("");
    }
  }

  lines.push("## Grader anti-fabricação de MCP");
  lines.push("");
  lines.push(
    input.mcpApplicable
      ? "_pelo menos 1 agent triado declara ferramenta MCP — grader anti-fabricação NÃO implementado nesta versão (#8144 escopo), TODO de follow-up._"
      : "não aplicável hoje — nenhum dos agents triados (`writer-destaque`, `social-writer`) declara ferramenta `mcp__*` no frontmatter `tools:` (conferido no conteúdo real, não hardcoded). Sem chamada de MCP, não há o que um grader anti-fabricação verificasse. TODO se isso mudar.",
  );
  lines.push("");
  lines.push(`_Warning-only (#8144) — este relatório não bloqueia merge sozinho. Registrado em data/reports/index.jsonl (kind "agent-eval")._`);

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Execução do eval por agent — injetável pra teste (#9043 item 3)
// ---------------------------------------------------------------------------

export { withTemporaryEvalFixtures };

export interface RunEvalsForTriggeringParams {
  triggering: Array<{ agent: PromptEvalAgent }>;
  referenceEditions: string[];
  editionsRootDir: string;
  fixtureRootDir?: string;
  baselineRef: string;
  repetitions: number;
  live: boolean;
  rootDir: string;
  /** Braços extras (`--arms`, #9003) — repassados tal e qual a cada `runPromptRegressionEval`. */
  arms?: EvalArm[];
  runEvalFn?: typeof runPromptRegressionEval;
  /** Chamado após cada edição com tudo o que já foi medido. */
  onPartial?: (reports: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>>) => void;
}

/**
 * Roda `runPromptRegressionEval` pra cada agent triado. #9043 item 3: antes o
 * `--arms` só existia no CLI do eval (`eval-prompt-regression.ts`) — este
 * wrapper (que é o caminho do gate `agent-eval` na PR) descartava a flag, então
 * não havia como comparar braços de modelo/effort a partir de uma PR.
 */
export function runEvalsForTriggering(params: RunEvalsForTriggeringParams): Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>> {
  const runEval = params.runEvalFn ?? runPromptRegressionEval;
  const reports: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>> = {};
  for (const t of params.triggering) {
    reports[t.agent] = runEval({
      agent: t.agent,
      referenceEditions: params.referenceEditions,
      editionsRootDir: params.editionsRootDir,
      fixtureRootDir: params.fixtureRootDir,
      baselineRef: params.baselineRef,
      repetitions: params.repetitions,
      dryRun: !params.live,
      rootDir: params.rootDir,
      ...(params.arms && params.arms.length > 0 ? { arms: params.arms } : {}),
      ...(params.onPartial ? { onEdition: (partial: PromptRegressionEvalReport) => params.onPartial!({ ...reports, [t.agent]: partial }) } : {}),
    });
  }
  return reports;
}

/**
 * Grava o que já foi medido, para uma exceção no meio não perder a rodada.
 * Arquivo à parte, para não sobrescrever o `pr-N.json` de uma rodada completa;
 * falha de escrita só avisa.
 */
export function writePartialReports(path: string, reports: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>>): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(reports, null, 2) + "\n", "utf8");
  } catch (err) {
    console.error(`[#17388] não gravei o relatório parcial em ${path}: ${(err as Error).message}`);
  }
}

/** Abortam antes de mexer na label: ref inexistente, ou lado sem `model:`/`tools:`. */
export function assertSpecsRunnable(agent: PromptEvalAgent, specs: ReadonlyArray<AgentModelSpec>, baselineRef: string): void {
  for (const key of ["model", "tools"] as const) {
    if (specs.some((s) => !s[key]?.length)) {
      throw new Error(`[#17360] ${agent}: sem \`${key}:\` no frontmatter (disco ou ${baselineRef}).`);
    }
  }
}

// ---------------------------------------------------------------------------
// Raiz de ESCRITA do relatório (#11462)
// ---------------------------------------------------------------------------

/**
 * #11462 — a raiz onde o relatório é GRAVADO (`data/reports/agent-eval/` +
 * `data/reports/index.jsonl`) não é a mesma raiz de onde o corpo candidato do
 * agent é LIDO. A pré-condição do script é rodar com o cwd no worktree da PR
 * (o corpo candidato vem do disco), então `ROOT` aponta pro worktree — e o
 * relatório ia parar em `.claude/worktrees/.../data/`, invisível pro Studio
 * (`/relatorios`) e perdido quando o worktree é limpo (achado na PR #11392).
 *
 * Ordem: `--reports-root` explícito vence; senão, o checkout principal
 * resolvido por `git rev-parse --git-common-dir` (`resolveRepoRoot`, o mesmo
 * `.git` compartilhado por todos os worktrees); se isso falhar, cai no
 * `worktreeRoot` com warning — o eval já rodou e o relatório em disco ainda
 * serve de evidência, mesma postura fail-soft do `registerReport` abaixo.
 */
export function resolveReportsRoot(params: {
  override?: string;
  worktreeRoot: string;
  resolveMainRoot?: (cwd: string) => string;
}): { root: string; warning?: string } {
  if (params.override !== undefined && params.override.trim() !== "") {
    return { root: resolve(params.override) };
  }
  const resolveMain = params.resolveMainRoot ?? resolveRepoRoot;
  try {
    return { root: resolveMain(params.worktreeRoot) };
  } catch (err) {
    return {
      root: params.worktreeRoot,
      warning:
        `[#11462] não consegui resolver o checkout principal (${err instanceof Error ? err.message : String(err)}) — ` +
        `relatório gravado sob ${params.worktreeRoot}; passe --reports-root <checkout principal> pra o Studio enxergá-lo.`,
    };
  }
}

// ---------------------------------------------------------------------------
// main()
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const prNumber = values["pr"];
  const live = flags.has("live");
  const repetitions = values["repetitions"] ? Number(values["repetitions"]) : DEFAULT_REPETITIONS;
  const baselineRef = values["baseline-ref"] ?? DEFAULT_BASELINE_REF;
  const numEditions = values["num-editions"] ? Number(values["num-editions"]) : DEFAULT_NUM_EDITIONS;
  const checkTimeoutSec = values["check-timeout-sec"] ? Number(values["check-timeout-sec"]) : DEFAULT_CHECK_TIMEOUT_MS / 1000;
  const editionsResolution = resolveEditionsRootDir({ override: values["editions-dir"], worktreeRoot: ROOT });
  const editionsRootDir = editionsResolution.dir;
  if (editionsResolution.note) console.log(editionsResolution.note);

  if (!prNumber) {
    console.error("Uso: run-agent-eval-for-pr.ts --pr <N> [--repetitions N] [--reference-editions AAMMDD,...] [--baseline-ref REF] [--editions-dir path] [--num-editions N] [--arms modelo[:effort],...] [--reports-root path] [--check-timeout-sec N] [--live]");
    process.exit(2);
    return;
  }
  let arms: EvalArm[] | undefined;
  if (flags.has("arms")) {
    // `--arms` sem valor vira flag booleana no parseArgs — nunca ignorar em silêncio.
    console.error("[error] --arms precisa de valor (modelo[:effort],...)");
    process.exit(2);
    return;
  }
  if (values["arms"] !== undefined) {
    try {
      arms = parseArms(values["arms"]);
    } catch (err) {
      console.error(`[error] ${(err as Error).message}`);
      process.exit(2);
      return;
    }
  }
  if (!Number.isInteger(repetitions) || repetitions < 1) {
    console.error(`[error] --repetitions deve ser um inteiro ≥ 1, recebido "${values["repetitions"]}"`);
    process.exit(2);
    return;
  }
  if (!Number.isInteger(numEditions) || numEditions < 1) {
    // Self-review (#2038): sem este guard, "--num-editions abc" vira NaN,
    // que `pickDefaultReferenceEditions`/`Array.prototype.slice` trata como
    // 0 em silêncio — TODAS as edições candidatas entrariam na rodada em vez
    // de um erro claro, mesma classe de falha silenciosa que motivou
    // `getIntArg` (scripts/lib/cli-args.ts, #4497).
    console.error(`[error] --num-editions deve ser um inteiro ≥ 1, recebido "${values["num-editions"]}"`);
    process.exit(2);
    return;
  }
  if (!Number.isInteger(checkTimeoutSec) || checkTimeoutSec < 1) {
    console.error(`[error] --check-timeout-sec deve ser um inteiro ≥ 1, recebido "${values["check-timeout-sec"]}"`);
    process.exit(2);
    return;
  }

  const runner = defaultRunner;

  let prMeta: PrMeta;
  try {
    prMeta = fetchPrMeta(prNumber, runner);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
    return;
  }

  // #9338: em --live aborta se HEAD local ≠ headRefOid (falso verde); em
  // dry-run só avisa.
  const headCheck = checkHeadMatchesPr(runner("git", ["rev-parse", "HEAD"]).stdout.trim(), prMeta.headRefOid, live);
  if (!headCheck.ok) {
    console.error(headCheck.error);
    process.exit(1);
    return;
  }
  if (headCheck.warning) console.warn(headCheck.warning);

  const agentFiles = prMeta.files.filter((f) => AGENT_FILE_RE.test(f));
  const triggering = findTriggeringAgents(
    agentFiles,
    (path) => fetchFileContentAtRef(path, prMeta.baseRefOid, runner),
    (path) => fetchFileContentAtRef(path, prMeta.headRefOid, runner),
  );

  if (triggering.length === 0) {
    console.log(`[#8144] PR #${prNumber}: nenhum agent elegível (corpo/model: de writer-destaque ou social-writer) dispara o eval — nada a rodar.`);
    process.exit(0);
    return;
  }

  console.log(`[#8144] PR #${prNumber}: eval disparado pra ${triggering.map((t) => t.agent).join(", ")}.`);
  for (const t of triggering) console.log(`  - ${t.agent}: ${t.verdict.reason}`);

  const mcpApplicable = triggering.some((t) => {
    const content = fetchFileContentAtRef(`.claude/agents/${t.agent}.md`, prMeta.headRefOid, runner);
    return agentDeclaresMcpTools(content);
  });

  let referenceEditions: string[];
  let skippedUnreadable: SkippedReferenceEdition[] = [];
  if (values["reference-editions"]) {
    referenceEditions = values["reference-editions"].split(",").map((s) => s.trim()).filter(Boolean);
    // #12534: edição explícita ilegível (placeholder só-na-nuvem) aborta ANTES do
    // fixture, com as edições legíveis sugeridas — nunca troca em silêncio.
    const unreadable = findUnreadableReferenceEditions(editionsRootDir, referenceEditions);
    if (unreadable.length > 0) {
      const bad = new Set(unreadable.map((u) => u.edition));
      const suggestion = existsSync(editionsRootDir)
        ? deriveReferenceEditions(editionsRootDir, Math.max(referenceEditions.length, 1))
        : [];
      console.error(formatUnreadableEditionsMessage(unreadable, suggestion.filter((e) => !bad.has(e))));
      process.exit(1);
      return;
    }
  } else if (existsSync(editionsRootDir)) {
    const derived = deriveReferenceEditionsDetailed(editionsRootDir, numEditions);
    referenceEditions = derived.editions;
    skippedUnreadable = derived.skipped;
    for (const s of derived.skipped) {
      console.warn(`[#12534] edição ${s.edition} pulada: ${s.reason} — provável arquivo só na nuvem ou sync do Drive atrasado; seguindo para a próxima legível.`);
    }
    console.log(`[#8144] --reference-editions omitido — derivadas automaticamente: ${referenceEditions.join(",") || "(nenhuma)"} (#5321, default declarado em vez de perguntar).`);
  } else {
    referenceEditions = [];
  }

  if (referenceEditions.length === 0) {
    console.error(
      `[#8144] Nenhuma edição de referência disponível sob ${editionsRootDir} (junction data/ ausente neste checkout, ou nenhuma edição com _internal/01-approved.json) — ` +
        `passe --reference-editions AAMMDD,... explicitamente, ou rode numa máquina com a junction data/ (CLAUDE.md §2b).`,
    );
    if (skippedUnreadable.length > 0) console.error(formatUnreadableEditionsMessage(skippedUnreadable, []));
    process.exit(1);
    return;
  }

  // A label de uma rodada anterior sai antes de gastar cota: se esta abortar no
  // meio, a PR não fica com um selo que ela não mediu (#17360).
  if (live) {
    try {
      for (const t of triggering) {
        const specs = [readAgentModelSpecFromDisk(ROOT, t.agent), readAgentModelSpecAtGitRef(ROOT, t.agent, baselineRef)];
        assertSpecsRunnable(t.agent, specs, baselineRef);
      }
      if (removeLabelIfPresent(prNumber, AGENT_EVAL_LABEL, runner)) {
        console.log(`[#17360] label "${AGENT_EVAL_LABEL}" de rodada anterior removida da PR #${prNumber}; só volta se esta rodada passar.`);
      }
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
      return;
    }
  }

  // Raiz do relatório resolvida antes de gastar cota: o parcial vai sendo gravado nela.
  const reportsRoot = resolveReportsRoot({ override: values["reports-root"], worktreeRoot: ROOT });
  if (live && reportsRoot.warning) console.warn(reportsRoot.warning);
  const outDir = resolve(reportsRoot.root, "data", "reports", "agent-eval");
  const partialPath = live ? join(outDir, `pr-${prMeta.number}.partial.json`) : null;
  if (partialPath) console.log(`[#17388] resultado parcial, edição a edição, em ${partialPath}`);

  const costDeltas: CostDelta[] = [];
  const reports = withTemporaryEvalFixtures((fixtureRootDir) => {
    const reports = runEvalsForTriggering({
      triggering,
      referenceEditions,
      editionsRootDir,
      fixtureRootDir,
      baselineRef,
      repetitions,
      live,
      rootDir: ROOT,
      arms,
      ...(partialPath ? { onPartial: (r: Partial<Record<PromptEvalAgent, PromptRegressionEvalReport>>) => writePartialReports(partialPath, r) } : {}),
    });

    if (live) {
      for (const t of triggering) {
        const report = reports[t.agent];
        if (!report) continue;
        for (const e of report.editions) {
          const baselineArtifact = readCostArtifactFromDisk(join(fixtureRootDir, e.baseline.testDirName));
          const candidateArtifact = readCostArtifactFromDisk(join(fixtureRootDir, e.candidate.testDirName));
          costDeltas.push(computeCostDelta(t.agent, e.edition, baselineArtifact?.aggregate.overall.subagent_tokens ?? null, candidateArtifact?.aggregate.overall.subagent_tokens ?? null));
        }
      }
    }

    return reports;
  });

  const reportInput: AgentEvalPrReportInput = {
    prNumber: prMeta.number,
    prUrl: prMeta.url,
    prTitle: prMeta.title,
    triggering,
    reports,
    costDeltas,
    mcpApplicable,
    live,
  };
  const markdown = renderAgentEvalPrReport(reportInput);
  console.log("");
  console.log(markdown);

  if (!partialPath) {
    console.log("");
    console.log("[#8144] DRY-RUN — nenhum comentário postado, nenhuma label aplicada, nada registrado. Rode com --live pra executar de verdade e liberar o gate.");
    process.exit(0);
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, `pr-${prMeta.number}.md`);
  writeFileSync(outPath, markdown, "utf8");
  // Textos completos de cada execução: os fixtures são apagados ao fim da rodada (#17360).
  const jsonPath = join(outDir, `pr-${prMeta.number}.json`);
  writeFileSync(jsonPath, JSON.stringify(reports, null, 2) + "\n", "utf8");
  rmSync(partialPath, { force: true });
  console.log(`[#17360] textos de cada execução em ${jsonPath}`);
  const relOutPath = `data/reports/agent-eval/pr-${prMeta.number}.md`;

  console.log(`[#11462] relatório gravado em ${outPath}`);
  const registerResult = registerReport(
    reportsRoot.root,
    { kind: "agent-eval", sessionId: String(prMeta.number), title: `Eval de agent — PR #${prMeta.number} (${triggering.map((t) => t.agent).join(", ")})`, htmlPath: relOutPath },
    undefined,
    false, // #8144: sem e-mail automático — o sinal certo é a label + comentário na própria PR, mesma decisão de "calibration" (#7978)
  );
  if (!registerResult.ok) {
    console.error(`[#8144] registro em data/reports/index.jsonl falhou (fail-soft, relatório já foi escrito em disco): ${registerResult.error}`);
  }

  const problems = agentEvalGateProblems(triggering, reports);
  // Reusa o arquivo persistido como --body-file (rule #6004: nunca montar o
  // corpo via printf/echo -e).
  try {
    publishAgentEvalResult({ prNumber, reportPath: outPath, problems, runner });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
    return;
  }

  if (problems.length > 0) {
    console.error(`[#17360] relatório publicado SEM a label "${AGENT_EVAL_LABEL}": ${problems.join("; ")}`);
    process.exit(1);
    return;
  }

  console.log(`[#8144] Eval registrado (${outPath}), comentário postado e label "${AGENT_EVAL_LABEL}" aplicada na PR #${prMeta.number}.`);

  // #12830: a label sozinha não deixava o check verde (o workflow não rodava
  // de novo). Só devolve sucesso com o check do gate verde no head da PR.
  const check = await ensureAgentEvalCheckGreen({
    prNumber,
    headSha: prMeta.headRefOid,
    label: AGENT_EVAL_LABEL,
    runner,
    timeoutMs: checkTimeoutSec * 1000,
  });
  if (!check.ok) {
    console.error(`${check.error} Label e comentário foram postados nesta rodada; conferir se a label segue na PR (outra rodada --live a retira).`);
    process.exit(1);
    return;
  }
  console.log(`[#12830] check "Check agent-eval gate" verde (run ${check.runId}${check.action === "none" ? "" : `, via ${check.action}`}).`);
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "run-agent-eval-for-pr.ts", ["live"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    // #8405: quando o erro vem do subprocesso `claude` (ClaudeCliError),
    // imprimimos status/stdout/stderr — que é onde está a causa real
    // (ex: `--max-turns` esgotado, `maxBuffer` estourado, cwd sem
    // permissão). Antes, só `error.message` era impresso, ecoando ~30KB
    // de prompt e deixando o stderr invisível — a única saída visível era
    // o eco do prompt, sem nenhuma pista.
    if (err instanceof ClaudeCliError) {
      // #8405: stderr/stdout podem ser grandes (resposta JSON 1MB+, stderr do CLI).
      // Truncamos e apontam pros campos inteiros no erro — nunca ecoamos o
      // prompt (o `command` já veio substituído pelo `ClaudeCliError`).
      //
      // `maxTurnsExhausted` (#8405 2ª metade) é um caso DISTINTO e nomeado,
      // nunca "erro inesperado": o subprocesso rodou até o fim de uma
      // iteração real (stdout é JSON válido) e só não terminou a tempo de
      // `--max-turns` — stderr vem vazio, não é crash. Reportar isso como
      // "erro inesperado" genérico foi exatamente o que a issue #8405
      // (comentário 260920) pediu pra corrigir.
      if (err.maxTurnsExhausted) {
        // #8942 review (P3): reusa `err.message` (montado por
        // `formatMaxTurnsExhaustedMessage` em claude-cli-subprocess.ts) em
        // vez de remontar a frase aqui — carrega o valor de `--max-turns`
        // configurado, que uma mensagem hardcoded neste arquivo não teria
        // como saber (o `maxTurns` não é um parâmetro deste `catch`).
        console.error(`[#8144] ${err.message}\n` + `  stdout: ${preview(err.stdout)}`);
        process.exit(1);
        return;
      }
      console.error(
        // #12456: `err.message` já traz a causa (status, ou sinal/code do spawn
        // com o tamanho do prompt) e o comando sem o prompt.
        `[#8144] ${err.message}\n` +
          `  stderr: ${preview(err.stderr)}\n` +
          `  stdout: ${preview(err.stdout)}`,
      );
      process.exit(1);
      return;
    }
    console.error("[#8144] erro inesperado:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
