#!/usr/bin/env -S npx tsx
/**
 * scripts/resolve-review-threads.ts (#11235)
 *
 * Lista e resolve as review threads de uma PR, e nada além disso. Substitui os
 * blocos `gh api graphql ...` à mão do merge gate do overnight (SKILL.md, Fase 1
 * "Resolução das review threads"; `context/overnight-dispatch-rules.md` item 11).
 *
 * Por que um helper: o overnight agendado roda em `acceptEdits` e só executa o
 * Bash que casa `permissions.allow`. Uma regra `Bash(gh api graphql *)` liberaria
 * qualquer mutation (deleteRef, closePullRequest, updatePullRequest...), e o
 * guard #5716 só barra as de merge. Este script fica coberto pela regra
 * pré-existente `Bash(npx tsx scripts/*.ts *)` e só fala duas operações
 * GraphQL fixas: a query `reviewThreads` e a mutation `resolveReviewThread`.
 *
 * Uso:
 *   npx tsx scripts/resolve-review-threads.ts --pr N [--repo owner/name] --list
 *   npx tsx scripts/resolve-review-threads.ts --pr N [--repo owner/name] --check
 *   npx tsx scripts/resolve-review-threads.ts --pr N [--repo owner/name] [--thread ID,ID]
 *
 * `--check` é o GATE: somente leitura, nunca resolve nada. Lista as threads com
 * `viewerCanResolve` e sai 1 se sobrar bloqueante (não resolvida, exceto
 * `viewerCanResolve === false`). Gate de merge usa sempre `--check` — rodar o
 * modo de resolução como gate faria uma thread que o editor deixou aberta
 * sumir e o PR mergear.
 *
 * Sem `--list`/`--check`, RESOLVE as não-resolvidas da AUTOMAÇÃO (ou só as de
 * `--thread`), relê as threads numa query FRESCA e decide por ela (não pelo
 * retorno da mutation). É o passo de resolução pós-fixer do overnight, nunca o gate.
 *
 * Sem `--thread`, só resolve a thread em que TODOS os comentários carregam o
 * marcador `<!-- diaria-auto-review -->` (`lib/auto-review-marker.ts`, posto por
 * `gh-pr-review-api.ts comment|reply`) — #11269. Thread aberta pelo editor, ou
 * em que ele respondeu, sai em `skipped`, continua aberta e bloqueia (exit 1):
 * o token das rodadas é o do dono, `viewerCanResolve` é true e o login do autor
 * é o mesmo, então só o marcador separa as duas. `--thread ID,ID` resolve
 * exatamente as listadas (escolha explícita do coordenador).
 *
 * `--low-severity-only` (#11461) é o passo PRÉ-TREM do overnight: resolve só as
 * threads da automação cujo finding é P2/P3 sem confiança alta
 * (`classifyFindingSeverity`), deixa as P0/P1/confiança alta/sem severidade em
 * `held` (abertas, seguram o merge) e devolve `resolvedFindings` com o trecho
 * de cada finding resolvido, para o resíduo ir ao relatório ou a uma issue de
 * follow-up. Sem isso, as threads P3 do self-review travavam o merge sob o
 * ruleset (`required_review_thread_resolution`) numa rodada desassistida.
 *
 * Exit:
 *   0 — `--list` ok, ou nenhuma thread bloqueante (`--check` / query fresca)
 *   1 — restou thread bloqueante sem falha de infra (ex.: fora de `--thread`, ou
 *       thread do editor deixada em `skipped`)
 *   3 — erro de query/payload, ou alguma resolução falhou (rede, 5xx, timeout,
 *       FORBIDDEN inesperado) e a thread seguiu aberta: é infra, retentar
 *   4 — mais de 100 threads (`hasNextPage: true`): gate automático desativado (#2222/#2232)
 *   5 — uso inválido (flag desconhecida, `--thread` sem valor, `--list` com valor)
 *
 * FORBIDDEN (#2222): só conta como "revisor externo" (não bloqueia, sai em
 * `forbidden` pro coordenador anotar no corpo da PR) quando a própria thread diz
 * `viewerCanResolve: false`. FORBIDDEN com `viewerCanResolve` true ou ausente é
 * falta de permissão do token, não revisor externo: vai pra `failed` (exit 3).
 */
import { spawnGhSync, type GhSpawnResult } from "./lib/shared/gh-run.ts";
import { isMainModule, parseArgs, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { DEFAULT_ISSUE_REPO, resolveRepoFlag } from "./lib/issue-repos.ts";
import { hasAutoReviewMarker } from "./lib/auto-review-marker.ts";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
refuseDryRunEntrypoint(import.meta.url, "resolve-review-threads.ts"); // #17821

export type GhRunFn = (args: string[]) => GhSpawnResult;

/** Query das threads: owner/name/pr como variáveis do GraphQL, nunca interpolados. */
export const THREADS_QUERY =
  "query($owner:String!,$name:String!,$pr:Int!){ repository(owner:$owner,name:$name){ pullRequest(number:$pr){ reviewThreads(first:100){ nodes{ id isResolved viewerCanResolve comments(first:100){ totalCount nodes{ body } } } pageInfo{ hasNextPage endCursor } } } } }";

/** Única mutation que o script emite. */
export const RESOLVE_MUTATION =
  "mutation($tid: ID!) { resolveReviewThread(input:{threadId:$tid}){ thread{ id isResolved } } }";

export const EXIT_OK = 0;
export const EXIT_BLOCKING = 1;
export const EXIT_ERROR = 3;
export const EXIT_PAGINATION = 4;
export const EXIT_USAGE = 5;

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  /** `undefined` quando a resposta não trouxe o campo. */
  viewerCanResolve?: boolean;
  /**
   * Thread só da automação (#11269): todos os comentários lidos carregam o
   * marcador e nenhum ficou fora da página. Na dúvida (campo ausente, página
   * incompleta, thread sem comentário), `false` — nunca resolvida sem `--thread`.
   */
  automated: boolean;
  /** Corpo do 1º comentário (o finding). `undefined` quando a thread veio sem comentário legível. */
  rootBody?: string;
}

/**
 * #11461 — gravidade declarada no finding de self-review. O self-review do
 * implementador marca cada finding com confiança (`alta`/`média`/`baixa`) e
 * severidade (`P0..P3`), ex.: "Confiança média, P3: ...".
 *
 * - `high`: P0/P1, ou confiança alta em qualquer redação reconhecível — o merge
 *   espera o editor/fixer (CLAUDE.md, #5251: finding de alta confiança pendente
 *   segura o merge);
 * - `low`: P2/P3 com confiança média/baixa declarada e nenhum sinal de `high`,
 *   ou P2/P3 que se declara nota informativa (#12677, `isInformativeNote`);
 * - `untagged`: sem severidade reconhecível, OU P2/P3 sem confiança média/baixa
 *   reconhecível (#11575) — fail-closed, tratado como `high` pelo modo
 *   `--low-severity-only` (nunca resolvido às cegas).
 *
 * #11575: a 1ª versão só via "alta" na forma literal `confiança[:] alta`, e
 * `**Confiança:** alta, P3`, ``Confiança `alta`, P2``, `Alta confiança, P2`,
 * `[P2 | alta]` e `P3 (high confidence)` viravam `low` e eram resolvidas. Agora
 * a marcação markdown (`*`, crase, `_`) sai antes da leitura, a confiança é
 * lida nos dois sentidos ao redor de "confiança"/"confidence" e colada à tag
 * P0-P3, e `low` exige a confiança não-alta declarada: o que não se lê fica
 * retido.
 */
export type FindingSeverity = "high" | "low" | "untagged";

/** Fronteira de token unicode (o `\b` do JS não trata "é"/"ç" como letra). */
const NB = "(?<![\\p{L}\\p{N}])";
const NA = "(?![\\p{L}\\p{N}])";
/** Separador curto entre o rótulo e o valor: pontuação/espaço, sem quebra de linha. */
const SEP = "[^\\p{L}\\p{N}\\n]{0,6}";
const CONF_LABEL = `${NB}(?:confian[cç]a|confianca|confidence)${NA}`;
const SEV_TAG = `${NB}P[0-3]${NA}`;
const HIGH_VALUE = `${NB}(?:alta|alto|high)${NA}`;
const LOWER_VALUE = `${NB}(?:m[eé]dia|medio|médio|baixa|baixo|medium|low)${NA}`;

function confidenceNear(text: string, value: string): boolean {
  const patterns = [
    `${CONF_LABEL}${SEP}(?:(?:é|e|is|=)${SEP})?${value}`, // "Confiança: alta", "confiança é alta"
    `${value}${SEP}${CONF_LABEL}`, // "Alta confiança", "high confidence"
    `${SEV_TAG}${SEP}${value}`, // "[P2 | alta]", "P3 · alta"
    `${value}${SEP}${SEV_TAG}`, // "[alta | P2]"
  ];
  return patterns.some((p) => new RegExp(p, "iu").test(text));
}

/** Fim do prefixo estruturado: o 1º ":", travessão/hífen isolado ou ponto final depois da tag. */
const HEADER_END = /:|\s[—–-]\s|\.(?:\s|$)/u;

/**
 * #12168 — o prefixo estruturado do finding ("Confiança X, P#:"), de onde sai a
 * severidade. É a 1ª linha não vazia, cortada no 1º ":"/"—"/". " DEPOIS da 1ª
 * tag P0-P3. `null` quando a 1ª linha não traz tag nenhuma (fail-closed:
 * `untagged`). Antes, qualquer P0..P3 no corpo contava, e um finding
 * "Confiança média, P3: ... abre a issue como família estado/P1 ..." (PR
 * #12150) ficava retido como P1: o P1 do texto era a prioridade da issue que o
 * código abre, não a severidade do finding.
 */
export function findingSeverityHeader(text: string): { tag: string; header: string } | null {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  const m = new RegExp(SEV_TAG, "u").exec(firstLine);
  if (!m) return null;
  const afterTag = m.index + m[0].length;
  const end = HEADER_END.exec(firstLine.slice(afterTag));
  const header = end ? firstLine.slice(0, afterTag + end.index) : firstLine;
  return { tag: m[0].toUpperCase(), header };
}

/** #12677 — rótulo de nota informativa no prefixo: "Confiança alta, P3, nota:", "Nota, P3:". */
const NOTE_LABEL = new RegExp(`${NB}(?:nota|informativ[oa])${NA}`, "iu");
/**
 * #12677 — frase de fecho "Não bloqueia o merge." como última frase da linha:
 * tem de começar a frase (início da linha ou depois de `.`/`!`/`?`) e terminar
 * logo depois de "merge". "o gate não bloqueia o merge quando o CI falha"
 * (descrição de defeito) não casa.
 *
 * #12722 — sem flag `m`: a regex só roda contra a ÚLTIMA linha não vazia do
 * corpo (`lastBodyLine`). Com `m`, a frase fechando uma linha do MEIO
 * ("Confiança alta, P2: o check sai 0 com o CI vermelho. Não bloqueia o
 * merge.\n\nO alarme também não dispara.") rebaixava um P2 real para `low`.
 */
const DOES_NOT_BLOCK_SENTENCE = /(?:^|[.!?]\s+)n[ãa]o\s+bloqueia\s+(?:o\s+)?merge\s*[.!]?\s*$/iu;

/**
 * #12722 — última linha não vazia do corpo, sem comentários HTML (o marcador
 * `<!-- diaria-auto-review -->` que o helper acrescenta no fim não conta como
 * linha do finding).
 */
function lastBodyLine(text: string): string {
  const lines = text
    .replace(/<!--[\s\S]*?-->/g, "")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  return lines.length > 0 ? lines[lines.length - 1].trim() : "";
}

/**
 * #12677 — o finding P2/P3 se declara nota sem defeito (deploy pendente
 * pós-merge, escopo parcial já declarado como REFS, limite aceito). Dois
 * sinais, ambos explícitos e escritos pelo autor do self-review:
 *
 * - rótulo `nota`/`informativo` no prefixo estruturado (a forma que o item 7
 *   de `context/overnight-dispatch-rules.md` pede);
 * - a frase "Não bloqueia o merge." fechando a ÚLTIMA linha do corpo (forma
 *   dos comentários da rodada 261110c, anteriores ao rótulo). No meio do
 *   corpo ela não vale (#12722): o que vem depois pode descrever um defeito.
 *
 * Chamada só depois do corte de P0/P1: nota nunca rebaixa P0/P1.
 */
function isInformativeNote(header: string, text: string): boolean {
  return NOTE_LABEL.test(header) || DOES_NOT_BLOCK_SENTENCE.test(lastBodyLine(text));
}

export function classifyFindingSeverity(body: string | undefined): FindingSeverity {
  if (typeof body !== "string") return "untagged";
  // Markdown fora: `**Confiança:** alta`, ``Confiança `alta` `` e `_alta_` viram texto plano.
  const text = body.replace(/[*`_~]/g, "");
  // #12168: severidade e confiança só do prefixo estruturado; P0..P3 no resto
  // do corpo é texto do finding, nunca a severidade dele.
  const parsed = findingSeverityHeader(text);
  if (!parsed) return "untagged";
  if (parsed.tag === "P0" || parsed.tag === "P1") return "high";
  // #12677: nota informativa P2/P3 declarada pelo próprio self-review sai
  // `low` mesmo com confiança alta — a confiança ali é de o fato ser verdade,
  // não de haver defeito a corrigir antes do merge.
  if (isInformativeNote(parsed.header, text)) return "low";
  if (confidenceNear(parsed.header, HIGH_VALUE)) return "high";
  // P2/P3: só é `low` com a confiança não-alta declarada; sem ela, retido.
  return confidenceNear(parsed.header, LOWER_VALUE) ? "low" : "untagged";
}

export type ThreadsParse =
  | { ok: true; threads: ReviewThread[]; hasNextPage: boolean }
  | { ok: false; error: string };

export function buildThreadsQueryArgs(repo: string, pr: number): string[] {
  const [owner, name] = repo.split("/");
  return ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `pr=${pr}`, "-f", `query=${THREADS_QUERY}`];
}

export function buildResolveArgs(threadId: string): string[] {
  return ["api", "graphql", "-f", `query=${RESOLVE_MUTATION}`, "-f", `tid=${threadId}`];
}

/**
 * Lê a resposta da query de threads. Qualquer forma inesperada é erro, nunca
 * "0 threads": JSON inválido, `errors[]` não vazio (mesmo com `data`), thread
 * malformada, `hasNextPage` que não seja booleano.
 */
export function parseThreadsResponse(stdout: string): ThreadsParse {
  let parsed: { errors?: unknown; data?: { repository?: { pullRequest?: { reviewThreads?: unknown } } } };
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, error: "resposta da query de threads não é JSON" };
  }
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    return { ok: false, error: `query de threads voltou com errors[]: ${JSON.stringify(parsed.errors).slice(0, 300)}` };
  }
  const rt = parsed?.data?.repository?.pullRequest?.reviewThreads as
    | { nodes?: unknown; pageInfo?: { hasNextPage?: unknown } }
    | undefined;
  if (!rt || !Array.isArray(rt.nodes)) return { ok: false, error: "reviewThreads ausente na resposta" };
  const hasNextPage = rt.pageInfo?.hasNextPage;
  if (typeof hasNextPage !== "boolean") return { ok: false, error: "pageInfo.hasNextPage ausente ou não booleano" };
  const threads: ReviewThread[] = [];
  for (const n of rt.nodes as Array<{ id?: unknown; isResolved?: unknown; viewerCanResolve?: unknown; comments?: unknown }>) {
    if (typeof n?.id !== "string" || typeof n?.isResolved !== "boolean") {
      return { ok: false, error: "thread malformada na resposta" };
    }
    threads.push({
      id: n.id,
      isResolved: n.isResolved,
      viewerCanResolve: typeof n.viewerCanResolve === "boolean" ? n.viewerCanResolve : undefined,
      automated: isAutomatedThread(n.comments),
      rootBody: rootCommentBody(n.comments),
    });
  }
  return { ok: true, threads, hasNextPage };
}

/** Todos os comentários da thread vieram da automação? Ver `ReviewThread.automated`. */
export function isAutomatedThread(comments: unknown): boolean {
  const c = comments as { totalCount?: unknown; nodes?: unknown } | null | undefined;
  if (!c || !Array.isArray(c.nodes) || c.nodes.length === 0) return false;
  if (c.totalCount !== c.nodes.length) return false;
  return (c.nodes as Array<{ body?: unknown }>).every((x) => hasAutoReviewMarker(x?.body));
}

function rootCommentBody(comments: unknown): string | undefined {
  const c = comments as { nodes?: unknown } | null | undefined;
  if (!c || !Array.isArray(c.nodes) || c.nodes.length === 0) return undefined;
  const body = (c.nodes[0] as { body?: unknown } | null)?.body;
  return typeof body === "string" ? body : undefined;
}

/**
 * Resultado de uma mutation. `forbidden` vem de `errors[].type == "FORBIDDEN"`,
 * nunca de grep no corpo; qualquer outro `errors[]` não vazio é erro, mesmo com
 * `data` presente.
 */
export function classifyResolveResult(r: GhSpawnResult): { outcome: "resolved" | "forbidden" | "error"; reason: string } {
  let parsed: { errors?: Array<{ type?: string; message?: string }>; data?: { resolveReviewThread?: { thread?: { isResolved?: boolean } } } };
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    return { outcome: "error", reason: `gh exit ${r.status}: ${r.stderr.trim() || "resposta não é JSON"}` };
  }
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  if (errors.some((e) => e?.type === "FORBIDDEN")) return { outcome: "forbidden", reason: "FORBIDDEN" };
  if (errors.length > 0) return { outcome: "error", reason: `errors[]: ${errors.map((e) => e?.message ?? e?.type).join("; ")}` };
  if (r.status === 0 && parsed?.data?.resolveReviewThread?.thread?.isResolved === true) return { outcome: "resolved", reason: "" };
  return { outcome: "error", reason: `gh exit ${r.status}: resposta sem thread resolvida` };
}

export interface FailedResolve {
  id: string;
  status: number | null;
  reason: string;
}

export interface ResolveReport {
  exitCode: number;
  resolved: string[];
  /** FORBIDDEN de revisor externo (`viewerCanResolve: false`): não bloqueia. */
  forbidden: string[];
  failed: FailedResolve[];
  /** Não resolvidas e fora da automação (#11269): deixadas abertas de propósito. */
  skipped: string[];
  /**
   * #11461 — só no modo `lowSeverityOnly`: threads da automação deixadas
   * abertas porque o finding é P0/P1, de confiança alta ou sem severidade
   * reconhecível. Seguram o merge até o fixer/editor.
   */
  held: string[];
  /**
   * #11461 — só no modo `lowSeverityOnly`: trecho do finding de cada thread
   * resolvida, para o coordenador registrar o resíduo (relatório ou issue de
   * follow-up) em vez de perdê-lo junto com a thread.
   */
  resolvedFindings: Array<{ id: string; excerpt: string }>;
  /** Não-resolvidas e não-FORBIDDEN-externas na query fresca pós-loop. */
  remainingBlocking: number;
  error?: string;
}

function fetchThreads(repo: string, pr: number, ghRun: GhRunFn): ThreadsParse {
  const r = ghRun(buildThreadsQueryArgs(repo, pr));
  // `gh api graphql` sai 1 quando há `errors` mesmo com JSON no stdout: o parse decide.
  const p = parseThreadsResponse(r.stdout);
  if (!p.ok && r.status !== 0) return { ok: false, error: `${p.error} (gh exit ${r.status}: ${r.stderr.trim()})` };
  if (p.ok && r.status !== 0) return { ok: false, error: `gh exit ${r.status}: ${r.stderr.trim()}` };
  return p;
}

export function resolveReviewThreads(
  repo: string,
  pr: number,
  ghRun: GhRunFn,
  only: ReadonlySet<string> | null = null,
  opts: { lowSeverityOnly?: boolean } = {},
): ResolveReport {
  const report: ResolveReport = { exitCode: EXIT_OK, resolved: [], forbidden: [], failed: [], skipped: [], held: [], resolvedFindings: [], remainingBlocking: 0 };
  const before = fetchThreads(repo, pr, ghRun);
  if (!before.ok) return { ...report, exitCode: EXIT_ERROR, error: before.error };
  if (before.hasNextPage) return { ...report, exitCode: EXIT_PAGINATION, error: "mais de 100 review threads" };

  for (const t of before.threads) {
    if (t.isResolved || (only && !only.has(t.id))) continue;
    if (!only && !t.automated) {
      report.skipped.push(t.id);
      continue;
    }
    if (opts.lowSeverityOnly && classifyFindingSeverity(t.rootBody) !== "low") {
      report.held.push(t.id);
      continue;
    }
    const r = ghRun(buildResolveArgs(t.id));
    const { outcome, reason } = classifyResolveResult(r);
    if (outcome === "resolved") {
      report.resolved.push(t.id);
      if (opts.lowSeverityOnly) report.resolvedFindings.push({ id: t.id, excerpt: findingExcerpt(t.rootBody) });
    }
    else if (outcome === "forbidden" && t.viewerCanResolve === false) report.forbidden.push(t.id);
    else {
      const why = outcome === "forbidden" ? `FORBIDDEN com viewerCanResolve=${t.viewerCanResolve} (permissão do token, não revisor externo)` : reason;
      report.failed.push({ id: t.id, status: r.status, reason: why });
    }
  }

  const after = fetchThreads(repo, pr, ghRun);
  if (!after.ok) return { ...report, exitCode: EXIT_ERROR, error: `query pós-loop: ${after.error}` };
  if (after.hasNextPage) return { ...report, exitCode: EXIT_PAGINATION, error: "mais de 100 review threads (pós-loop)" };
  const externalForbidden = new Set(report.forbidden);
  const open = after.threads.filter((t) => !t.isResolved && !externalForbidden.has(t.id));
  report.remainingBlocking = open.length;
  if (open.length === 0) return { ...report, exitCode: EXIT_OK };
  const failedIds = new Set(report.failed.map((f) => f.id));
  if (open.some((t) => failedIds.has(t.id))) {
    return { ...report, exitCode: EXIT_ERROR, error: "resolução falhou e a thread segue aberta (infra: retentar)" };
  }
  return { ...report, exitCode: EXIT_BLOCKING };
}

/** 1ª linha útil do finding, sem o marcador, até 200 caracteres. */
export function findingExcerpt(body: string | undefined): string {
  const text = (body ?? "").replace(AUTO_REVIEW_MARKER_RE, "").replace(/\s+/g, " ").trim();
  return text.length > 200 ? `${text.slice(0, 199)}…` : text;
}
const AUTO_REVIEW_MARKER_RE = /<!--\s*diaria-auto-review\s*-->/g;

const CONFIG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KNOWN_KEYS = new Set(["pr", "repo", "list", "check", "thread", "low-severity-only"]);

export function usage(): string {
  return "uso: npx tsx scripts/resolve-review-threads.ts --pr N [--repo owner/name] [--list | --check | --thread ID,ID | --low-severity-only]";
}

export interface CheckReport {
  exitCode: number;
  total: number;
  /** Não resolvidas que bloqueiam (`viewerCanResolve` true ou ausente). */
  blocking: string[];
  /** Não resolvidas de revisor externo (`viewerCanResolve: false`): não bloqueiam. */
  external: string[];
  hasNextPage: boolean;
  error?: string;
}

/**
 * Gate somente leitura (`--check`): nunca chama a mutation. Bloqueante = não
 * resolvida, exceto `viewerCanResolve === false`. Mesmo mapa de exits: 0 nada
 * bloqueante, 1 sobrou bloqueante, 3 erro de query/payload, 4 >100 threads.
 */
export function checkReviewThreads(repo: string, pr: number, ghRun: GhRunFn): CheckReport {
  const empty = { total: 0, blocking: [], external: [], hasNextPage: false };
  const p = fetchThreads(repo, pr, ghRun);
  if (!p.ok) return { ...empty, exitCode: EXIT_ERROR, error: p.error };
  if (p.hasNextPage) return { ...empty, total: p.threads.length, hasNextPage: true, exitCode: EXIT_PAGINATION, error: "mais de 100 review threads" };
  const unresolved = p.threads.filter((t) => !t.isResolved);
  const blocking = unresolved.filter((t) => t.viewerCanResolve !== false).map((t) => t.id);
  const external = unresolved.filter((t) => t.viewerCanResolve === false).map((t) => t.id);
  return {
    exitCode: blocking.length === 0 ? EXIT_OK : EXIT_BLOCKING,
    total: p.threads.length,
    blocking,
    external,
    hasNextPage: false,
  };
}

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * CLI testável. Validação local de flags (o `parseArgs` compartilhado aceita
 * qualquer chave e trata `--x` sem valor como flag): flag desconhecida,
 * `--thread` sem valor/vazio e `--list` com valor são erro de uso, para nunca
 * mudar de modo em silêncio.
 */
export function runCli(argv: string[], ghRun: GhRunFn, configRoot: string = CONFIG_ROOT): CliResult {
  const usageErr = (msg: string): CliResult => ({ exitCode: EXIT_USAGE, stdout: "", stderr: `[resolve-review-threads] ${msg}\n${usage()}` });
  const { values, flags, positional } = parseArgs(argv);
  if (positional.length > 0) return usageErr(`argumento solto: ${positional.join(" ")}`);
  for (const k of [...Object.keys(values), ...flags]) if (!KNOWN_KEYS.has(k)) return usageErr(`flag desconhecida: --${k}`);
  if ("list" in values) return usageErr("--list não leva valor");
  if ("check" in values) return usageErr("--check não leva valor");
  if ("low-severity-only" in values) return usageErr("--low-severity-only não leva valor");
  if (flags.has("thread")) return usageErr("--thread sem valor");
  if (flags.has("pr")) return usageErr("--pr sem valor");
  const pr = Number(values.pr);
  if (!/^\d+$/.test(values.pr ?? "") || pr <= 0) return usageErr("--pr é obrigatório (inteiro positivo)");
  const repoFlag = resolveRepoFlag(values, flags, configRoot);
  if ("error" in repoFlag) return usageErr(repoFlag.error);
  const repo = repoFlag.repo ?? DEFAULT_ISSUE_REPO;

  let only: Set<string> | null = null;
  if ("thread" in values) {
    const ids = (values.thread ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    if (ids.length === 0) return usageErr("--thread vazio");
    only = new Set(ids);
  }
  const modes = ["list", "check", "low-severity-only"].filter((m) => flags.has(m)).length + (only ? 1 : 0);
  if (modes > 1) return usageErr("--list, --check, --thread e --low-severity-only são exclusivos");

  if (flags.has("check")) {
    const c = checkReviewThreads(repo, pr, ghRun);
    return {
      exitCode: c.exitCode,
      stdout: c.exitCode === EXIT_ERROR ? "" : JSON.stringify({ repo, pr, ...c, error: undefined }),
      stderr: c.error ? `[resolve-review-threads] ${c.error}` : "",
    };
  }

  if (flags.has("list")) {
    const p = fetchThreads(repo, pr, ghRun);
    if (!p.ok) return { exitCode: EXIT_ERROR, stdout: "", stderr: `[resolve-review-threads] ${p.error}` };
    const unresolved = p.threads.filter((t) => !t.isResolved).map((t) => t.id);
    const human = p.threads.filter((t) => !t.isResolved && !t.automated).map((t) => t.id);
    return {
      exitCode: p.hasNextPage ? EXIT_PAGINATION : EXIT_OK,
      stdout: JSON.stringify({ repo, pr, total: p.threads.length, unresolved, human, hasNextPage: p.hasNextPage }),
      stderr: "",
    };
  }

  const report = resolveReviewThreads(repo, pr, ghRun, only, { lowSeverityOnly: flags.has("low-severity-only") });
  return {
    exitCode: report.exitCode,
    stdout: JSON.stringify({ repo, pr, ...report }),
    stderr: report.error ? `[resolve-review-threads] ${report.error}` : "",
  };
}

if (isMainModule(import.meta.url)) {
  const r = runCli(process.argv.slice(2), (args) => spawnGhSync(args, process.cwd(), 30_000));
  if (r.stdout) console.log(r.stdout);
  if (r.stderr) console.error(r.stderr);
  process.exitCode = r.exitCode;
}
