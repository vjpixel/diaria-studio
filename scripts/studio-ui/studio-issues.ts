/**
 * studio-issues.ts (#3562, sub-issue da EPIC "Studio UI" #3554)
 *
 * Camada de leitura pra `GET /api/issues`: issues abertas + PRs abertos do
 * GitHub, pra a view de triagem visual (`/triagem`). Busca via `gh issue
 * list` / `gh pr list` (mesmo padrão de `scripts/bug-heatmap.ts`) — NUNCA
 * expõe token (o `gh` CLI já resolve auth localmente, o server só invoca o
 * binário) e NUNCA faz mutação (só `list`, sem `close`/`comment`/`merge`).
 *
 * Read-only por design (mesmo invariante de `studio-state.ts` /
 * `studio-edition-detail.ts`, #3555): nenhuma função aqui escreve em disco
 * nem no GitHub.
 *
 * Cache + throttle (#3562 critério de aceite "não estourar rate limit do
 * gh"): `fetchTriageData` mantém um cache em memória por `rootDir` com TTL
 * (default 60s) — chamadas repetidas de `/api/issues` dentro da janela
 * servem do cache sem invocar `gh` de novo. Se `gh` falhar (offline,
 * rate-limited, não instalado) e existir cache anterior, serve o cache
 * stale com `error` preenchido (fail-soft — nunca derruba o endpoint);
 * sem cache anterior, retorna arrays vazios + `error`.
 *
 * `run` é injetável (mesmo padrão de `PlanFileReaders` em
 * `overnight-statusline.ts`) — testes mockam `gh` sem precisar do binário
 * real nem de rede.
 *
 * Extensão (#3562, entrega 2 — triagem rica): além do shape original
 * (#3574), `TriageIssue` ganhou `files` (paths citados no corpo, ver
 * `extractFilePaths` abaixo — originalmente insumo da análise de cluster de
 * conflito de `studio-waves.ts`, removida no #4004; a extração em si
 * continua, é o dado bruto que a coluna de Classificação da Triagem usa) e
 * `execTrack` (qual sessão consegue trabalhar a issue — overnight/develop/
 * agendada/bloqueada/fora-de-rodada, ver `scripts/lib/issue-exec-track.ts`;
 * sucede o `dispatchTrack` elegível/bloqueada/ambígua do #4004, aposentado
 * no #5462; `agendada` acrescentado no #5682).
 * `TriagePr` ganhou `ciState` (resumo de `statusCheckRollup`) e
 * `reviewDecision` (repasse cru da API) — visão de "PRs em voo" pedida pelo
 * #3562. Isso exige incluir `body` no `gh issue list` e
 * `statusCheckRollup,reviewDecision` no `gh pr list` — mesmas 2 chamadas já
 * existentes, sem nenhuma chamada extra por item (crítico pra não estourar
 * rate limit, mesma preocupação do design original).
 *
 * `defaultGhRun` roda via `spawnGhSync` (`gh-run.ts`), sempre com `timeout`
 * (#3783 — antes chamava `spawnSync` direto sem teto, o mesmo gap que o
 * #3773 já tinha corrigido num módulo irmão, removido desde #4004; ver
 * doc-comment de `defaultGhRun` abaixo).
 */

import { spawnGhSync, GH_SPAWN_TIMEOUT_MS } from "../lib/shared/gh-run.ts";
import {
  classifyExecTrackWithRule,
  resolveExecTrackReason,
  EXEC_TRACK_ACTIONABLE,
  EXEC_TRACK_MATCH_REASON,
  EXEC_TRACK_UI,
  type ExecTrack,
  type ExecTrackMatch,
} from "../lib/issue-exec-track.ts";
import { listActiveSessions, type ActiveSessionRecord } from "../lib/session-registry.ts";
import { flattenAllClaims, type ClaimBearingSession } from "../lib/claim-staleness.ts";
import { DEFAULT_ISSUE_REPO, loadIssueRepos } from "../lib/issue-repos.ts";
import { toIssueKey, type IssueKey } from "../lib/issue-key.ts";
import { trustedCommentBodies } from "../lib/trusted-comment-author.ts";
import { fetchOpenItemAuthors, type ItemAuthor } from "../lib/trusted-item-author.ts";
import {
  deriveDevelopWait,
  summarizeDevelopWait,
  DEVELOP_WAIT_UI,
  type DevelopWait,
  type DevelopWaitSummary,
} from "../lib/develop-wait.ts";

// ─── tipos ──────────────────────────────────────────────────────────────

/** Shape cru de `gh issue list --json number,title,url,state,labels,createdAt,updatedAt,body`. */
export interface GhIssueRaw {
  /** #16365 — preenchido por `fetchGhIssues` via REST (`gh issue list` não traz). */
  restAuthor?: ItemAuthor | null;
  number: number;
  title: string;
  url: string;
  state: string;
  labels?: Array<{ name: string }>;
  createdAt?: string;
  updatedAt?: string;
  /** Usado só pra derivar `files`/`execTrack` (#3562) — NUNCA repassado
   * cru pro cliente (ver `parseIssues`: o corpo não entra em `TriageIssue`). */
  body?: string;
}

/** Shape cru de `gh pr list --json number,title,url,state,isDraft,headRefName,labels,createdAt,updatedAt,statusCheckRollup,reviewDecision`. */
export interface GhPrRaw {
  number: number;
  title: string;
  url: string;
  state: string;
  isDraft?: boolean;
  headRefName?: string;
  labels?: Array<{ name: string }>;
  createdAt?: string;
  updatedAt?: string;
  /** Shape variável (StatusContext OU CheckRun do GraphQL da API do GitHub,
   * `gh` normaliza os 2 no mesmo array) — ver `summarizeChecks`. */
  statusCheckRollup?: unknown[];
  reviewDecision?: string | null;
}

export type TrackLabel = "overnight" | "develop" | "continuo" | "other";

export interface TriageIssue {
  number: number;
  /** #10618 (fatia 4): `owner/repo` e `owner/repo#N` — presentes SÓ nas
   * issues de outro repo da allowlist `issue_repos` (ex: vjpixel/diaria-design).
   * Ausentes = diaria-studio (o shape de sempre). O painel exibe `ref` no
   * lugar de `#N`, porque o número sozinho colide entre repos. */
  repo?: string;
  ref?: string;
  title: string;
  url: string;
  state: string;
  labels: string[];
  priority: string | null; // "P0".."P3" | null quando nenhuma label P0-P3
  createdAt: string | null;
  updatedAt: string | null;
  /** Paths de arquivo citados no título+corpo (#3562) — ver
   * `extractFilePaths` abaixo. Nunca inclui o corpo cru da issue, só os
   * paths extraídos. */
  files: string[];
  /** Qual sessão consegue trabalhar a issue (#5462) — ver
   * `scripts/lib/issue-exec-track.ts`, fonte única compartilhada com a Fase 0
   * do `/diaria-overnight`/`/diaria-develop`. Determinístico: lê labels +
   * marcador `aguardando-ate:`, nunca infere julgamento a partir de prosa. */
  execTrack: ExecTrack;
  /** Regra da cadeia de precedência que decidiu `execTrack` (#6200) —
   * permite ao painel distinguir `overnight` **verificado** (sinal positivo
   * explícito, ex.: `label:alarm-evento`) de `overnight` **por omissão**
   * (`default` — nenhuma label disse o contrário, ninguém olhou). `null` só
   * quando a classificação foi feita sem o detalhe (caller legado). */
  execTrackMatched: ExecTrackMatch | null;
  /** Data já formatada (`DD/MM`/`DD/MM/AAAA`) do marcador `aguardando-ate:`,
   * quando `execTrackMatched === "marker:aguardando-ate"` — `null` em
   * qualquer outro caso (#7868). A coluna "Motivo" interpola isto no
   * `{date}` do texto servido por `EXEC_TRACK_MATCH_REASON`, pra mostrar
   * "agendado para 15/09" em vez do texto estático "data marcada" que
   * escondia a data (o editor precisava abrir a issue pra descobrir). */
  execTrackWaitUntilLabel: string | null;
  /** Motivo (short/long) já resolvido PARA ESTA ISSUE, com `{date}`
   * interpolado no SERVIDOR (#7884, regressão do #7868/PR #7878, que deixava
   * a interpolação só no cliente — servia `execTrackReasonUi.reasons` cru,
   * e um cliente mais velho que o servidor renderizava o placeholder `{date}`
   * literal). `null` quando `execTrackMatched` é `null` (caller legado). O
   * front deve preferir este campo sobre `execTrackReasonUi.reasons` +
   * substituição manual — que continua servido como vocabulário estático e
   * rede de segurança pra cliente novo + servidor velho. */
  execTrackReason: { short: string; long: string } | null;
  /**
   * #6436 — claim ATIVO de uma sessão coordenadora (`data/sessions/`), se
   * houver. Antes desta issue, uma issue `claimed-por-outra-sessao` (em
   * especial pela sessão `continuo`, que re-reivindica a cada 60min e por
   * isso NUNCA fica stale) aparecia no painel como "Overnight sem sinal" —
   * indistinguível de uma issue genuinamente sem dono. `null` = sem claim
   * ativo conhecido (issue livre, ou `data/sessions/` inacessível — fail-soft,
   * nunca lança). Computado em `attachClaims`, não em `parseIssues` (que é
   * puro sobre o JSON do `gh` e não tem acesso a `data/sessions/`).
   */
  claim: TriageClaimInfo | null;
  /**
   * #15308 (parte 3) — dentro de Develop, se a issue espera o EDITOR (adiou
   * a ação pedida, com a contagem de adiamentos) ou uma SESSÃO. Só exibição:
   * não muda `execTrack`. `null` fora de Develop, nas issues de outro repo
   * e quando os comentários não puderam ser lidos. Ver `scripts/lib/develop-wait.ts`.
   */
  developWait: DevelopWait | null;
}

/** Claim ativo de uma issue — ver `TriageIssue.claim`. */
export interface TriageClaimInfo {
  kind: string;
  machineTag: string;
  sessionId: string;
  /** ISO da 1ª reivindicação (`claimed_issues_at`, #6436) — `null` pra
   * sessão anterior ao campo existir (idade desconhecida). */
  claimedAt: string | null;
  /**
   * #7263 — `true` quando a sessão dona parece ociosa (`session.stale`,
   * `SOFT_STALE_MS`/90min) mas ainda retém o claim (dentro da janela de 24h
   * de `claimReleaseMsForKind`, #7227). Antes deste campo, essa combinação
   * era invisível: `fetchTriageData` excluía TODA sessão `stale` da lista
   * passada a `attachClaims`, então a issue aparecia sem claim nenhum — o
   * mesmo que "livre" pra quem olhasse o painel, mesmo com o claim real
   * ainda bloqueando outra sessão por até ~22h. `false` = claim de sessão
   * genuinamente ativa ("em andamento").
   */
  stale: boolean;
}

export interface TriagePr {
  number: number;
  /** #10618 (fatia 4): como em `TriageIssue` — só nos PRs de outro repo. */
  repo?: string;
  ref?: string;
  title: string;
  url: string;
  state: string;
  isDraft: boolean;
  headRefName: string;
  /** Derivada do prefixo de branch (convenção #3321, ver context/overnight-dispatch-rules.md
   * §2) — sinal determinístico, não um chute do label. */
  track: TrackLabel;
  labels: string[];
  priority: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Resumo de `statusCheckRollup` (#3562) — "PRs em voo": estado agregado
   * de CI. NUNCA o gate de merge completo (#2210/#2222 também exige checar
   * threads não-resolvidas, que exigiria 1 chamada `gh api graphql` extra
   * POR PR — fora de escopo desta view read-only pra não estourar rate
   * limit; ver disclaimer na UI). */
  ciState: CiState;
  /** Repasse cru de `reviewDecision` da API (`APPROVED` | `CHANGES_REQUESTED`
   * | `REVIEW_REQUIRED` | `null`) — informacional, mesmo caveat acima. */
  reviewDecision: string | null;
}

export interface TriageData {
  generatedAt: string;
  issues: TriageIssue[];
  prs: TriagePr[];
  /** Vocabulário de `execTrack` (valor + rótulo + explicação), na ordem de
   * precedência do classificador (#5462). Servido junto do payload pra que o
   * front RENDERIZE a partir daqui em vez de redeclarar os 4 valores — a
   * redeclaração era uma 2ª fonte de verdade que um 5º valor quebraria só do
   * lado do servidor, passando silenciosamente no cliente (achado no review
   * do PR #5463). */
  execTrackUi: typeof EXEC_TRACK_UI;
  /** Motivo por REGRA (`ExecTrackMatch` → `{ short, long }`) + quais tracks
   * são acionáveis, pra coluna "Motivo" da Triagem (#7644). Servido junto do
   * payload pelo mesmo motivo que `execTrackUi`: o front consome esta tabela
   * em vez de redeclarar as frases, senão uma regra nova ganharia texto só do
   * lado do servidor e cairia em branco no cliente, sem quebrar nada. */
  execTrackReasonUi: {
    reasons: typeof EXEC_TRACK_MATCH_REASON;
    actionable: typeof EXEC_TRACK_ACTIONABLE;
  };
  /** #15308 (parte 3) — vocabulário do sub-rótulo de Develop. */
  developWaitUi: typeof DEVELOP_WAIT_UI;
  /** #15308 (parte 3) — contagem de Develop separada em "espera sessão" e
   * "espera editor", sobre TODAS as issues do snapshot (não segue os filtros
   * da tabela). */
  developWaitSummary: DevelopWaitSummary;
  /** #15308 — falha ao ler os comentários das issues Develop (o resto do
   * painel veio completo; o sub-rótulo fica `null`). Ausente quando ok. */
  developWaitError?: string;
  /** Mensagem de erro da última tentativa de fetch via `gh`, ou `null` se a
   * última tentativa (ou o dado servido do cache) foi bem-sucedida. */
  error: string | null;
  /** #10618 (fatia 4): repos extras de `issue_repos` cuja busca falhou —
   * `"owner/repo: motivo"`. As issues do diaria-studio vieram completas; as
   * desses repos estão FORA da lista. Ausente quando todos responderam. */
  repoErrors?: string[];
  /** `true` quando os dados vieram do cache em memória (fresco OU stale
   * após falha de `gh`) em vez de um fetch novo bem-sucedido. */
  cached: boolean;
}

export interface GhRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export type GhRunFn = (args: string[], cwd: string) => GhRunResult;

// ─── extração de arquivos citados + classificação de dispatch (pura) ───
//
// Relocadas de `studio-waves.ts` no #4004 (limpeza da seção "Composição de
// wave — preview" e do mecanismo wave-fire, descontinuado no #3720/#3985) —
// `studio-issues.ts` é o único consumidor real: `parseIssues` abaixo usa as
// duas pra popular `TriageIssue.files`/`TriageIssue.execTrack`, que
// alimentam a coluna de Classificação da Triagem. A análise de cluster de
// conflito/composição de onda que também vivia em `studio-waves.ts` (agora
// removida) usava esses dois como insumo, mas eram funções genéricas de
// extração/classificação, não específicas da wave — sobrevivem aqui.

/** Heurística de extração de arquivo (não é o mesmo grep-com-julgamento que
 * o coordenador de `/diaria-develop`/`/diaria-overnight` faz lendo a issue
 * inteira — aqui é regex puro sobre título+corpo): caminhos em code-span
 * (`` `scripts/foo.ts` ``) e caminhos "nus" prefixados por um diretório-raiz
 * conhecido do repo (`scripts/`, `context/`, `test/`, `seed/`, `docs/`,
 * `workers/`, `.claude/`). Sub-conta (falso-negativo) é mais seguro que
 * sobre-conta aqui: uma issue sem arquivo detectado nunca gera falso-positivo
 * de conflito/classificação. */
const CODE_SPAN_PATH_RE = /`([a-zA-Z0-9_.\-]+(?:\/[a-zA-Z0-9_.\-]+)+)`/g;
const BARE_PATH_RE =
  /\b((?:scripts|context|test|seed|docs|workers|\.claude)\/[a-zA-Z0-9_.\-]+(?:\/[a-zA-Z0-9_.\-]+)*)\b/g;

function stripTrailingPunctuation(path: string): string {
  return path.replace(/[.,;:)\]]+$/, "");
}

/** Extrai caminhos de arquivo citados em texto livre (título+corpo de issue).
 * Pura — nenhum I/O, nenhuma chamada a `gh`/git. Dedup via Set; ordem final
 * alfabética (determinístico pra teste e pra render estável). */
export function extractFilePaths(text: string | null | undefined): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const re of [CODE_SPAN_PATH_RE, BARE_PATH_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const path = stripTrailingPunctuation(m[1]);
      if (path.includes("/")) found.add(path);
    }
  }
  return [...found].sort();
}

// A classificação de issue vive em `scripts/lib/issue-exec-track.ts` desde o
// #5462 — não é mais uma heurística própria da Triagem. O `classifyDispatchTrack`
// que morava aqui classificava por regex de prosa (`AMBIGUITY_RE`) e por isso
// não conseguia separar as duas ambiguidades que o overnight, na época,
// tratava de forma oposta (trivial → briefing; trade-off-real → develop).
// Desde o #7493 as duas convergem pro mesmo destino — o briefing da Fase 0 —,
// o que torna aquela confusão menos custosa sem torná-la correta: o corpo da
// issue continua sem sinal que separe as famílias, e adivinhar aqui seguiria
// errado. Ver a docstring do módulo novo pro raciocínio completo.

// ─── funções puras (testáveis sem invocar `gh`) ────────────────────────

const PRIORITY_RE = /^P[0-3]$/;

/** Extrai a label de prioridade P0-P3 (a primeira que casar); `null` se nenhuma. */
export function derivePriority(labels: string[]): string | null {
  return labels.find((l) => PRIORITY_RE.test(l)) ?? null;
}

/**
 * Deriva a trilha (overnight/develop/continuo/other) do nome do branch —
 * convenção literal documentada em `context/overnight-dispatch-rules.md` §2:
 *   - `overnight/fix-{issue}-{slug}` ou `overnight/batch-{slug}` → "overnight"
 *   - `develop/fix-NNNN` ou `develop/blast-NNNN` → "develop"
 *   - `continuo/fix-NNNN-{slug}` → "continuo" (#6446 v0.5.0 — PRs do
 *     hermes-diaria-continuo; antes saíam sem prefixo e caíam em "other",
 *     invisíveis na Triagem como pedido do editor em 28/08)
 *   - qualquer outro prefixo (branch manual do editor, dependabot, etc.) → "other"
 *
 * Determinístico — não é um chute de label, é o mesmo sinal que
 * `.claude/hooks/pr-create-review.mjs` (`resolveEffort`) já usa pra decidir
 * o effort do code-review pós-`gh pr create`.
 */
export function deriveTrackFromBranch(headRefName: string | undefined | null): TrackLabel {
  const branch = (headRefName ?? "").trim();
  if (branch.startsWith("overnight/")) return "overnight";
  if (branch.startsWith("develop/")) return "develop";
  if (branch.startsWith("continuo/")) return "continuo";
  return "other";
}

function labelNames(raw: Array<{ name: string }> | undefined): string[] {
  return Array.isArray(raw) ? raw.map((l) => l?.name).filter((n): n is string => typeof n === "string") : [];
}

/** Normaliza o JSON cru de `gh issue list` pro shape de `TriageIssue`. Pura. */
export function parseIssues(raw: GhIssueRaw[], repo?: string): TriageIssue[] {
  const foreign = repo !== undefined && repo !== DEFAULT_ISSUE_REPO ? repo : null;
  return raw.map((i) => {
    const labels = labelNames(i.labels);
    const files = extractFilePaths(`${i.title}
${i.body ?? ""}`);
    const result = classifyExecTrackWithRule({ labels, body: i.body, state: i.state, author: i.restAuthor });
    return {
      number: i.number,
      ...(foreign ? { repo: foreign, ref: `${foreign}#${i.number}` } : {}),
      title: i.title,
      url: i.url,
      state: i.state,
      labels,
      priority: derivePriority(labels),
      createdAt: i.createdAt ?? null,
      updatedAt: i.updatedAt ?? null,
      files,
      // #5948 — `state` precisa ser propagado mesmo quando o fetch já filtra
      // por `--state open`: `parseIssues` é uma função pura, testável com
      // qualquer input, e `classifyExecTrack` só protege contra issue
      // fechada quando `state` chega até ela.
      execTrack: result.track,
      execTrackMatched: result.matched as ExecTrackMatch,
      execTrackWaitUntilLabel: result.waitUntilLabel ?? null,
      execTrackReason: resolveExecTrackReason(result.matched as ExecTrackMatch, result.waitUntilLabel ?? null),
      // Preenchido depois por `attachClaims` (precisa de `data/sessions/`,
      // I/O que `parseIssues` — puro sobre o JSON do `gh` — não faz).
      claim: null,
      // Preenchido depois por `attachDevelopWait` (precisa dos comentários,
      // que o `gh issue list` não traz).
      developWait: null,
    };
  });
}

/**
 * Limiar de exibição — SÓ pro badge "em andamento" do painel de Triagem
 * (#6592). Deliberadamente separado de `SOFT_STALE_MS`
 * (`scripts/lib/session-registry.ts`, 90min): aquele valor também governa o
 * write-path real de claim (bloqueio de re-claim entre sessões concorrentes
 * via `claimIssueCheckAndSet`) — apertá-lo ali arriscaria colisão genuína
 * entre sessões que só estão lentas, não mortas. Achado ao vivo em 260828:
 * uma sessão overnight-300 teve o PID morto sem chamar `end`/soltar o
 * claim; `lastHeartbeat` ficou congelado, mas como `SOFT_STALE_MS` é 90min
 * o painel continuou mostrando "em andamento — overnight-300" por até
 * 90min depois do processo já estar morto. Este módulo (consumidor único de
 * `PANEL_DISPLAY_STALE_MS`) recalcula staleness OUTRA VEZ sobre
 * `lastHeartbeat`, só pra decidir se o claim aparece no payload — não toca
 * `claim-staleness.ts`/`block-staleness.ts`, que continuam livres pra usar
 * `SOFT_STALE_MS`/`CLAIM_STALE_AGE_MS` sem mudança de comportamento.
 */
export const PANEL_DISPLAY_STALE_MS = 20 * 60 * 1000;

/**
 * Pure: heartbeat mais velho que `PANEL_DISPLAY_STALE_MS` → staleness de
 * EXIBIÇÃO, independente do que `session.stale` (calculado contra
 * `SOFT_STALE_MS`) já diga. Usa `lastHeartbeat` (fallback `startedAt`,
 * mesmo padrão de `listActiveSessions`) — nunca lança em data inválida
 * (idade desconhecida não é motivo pra esconder um claim genuinamente
 * ativo, mesmo fail-soft do resto do módulo).
 */
export function isPanelDisplayStale(
  session: Pick<ActiveSessionRecord, "lastHeartbeat" | "startedAt">,
  nowMs: number,
  maxAgeMs: number = PANEL_DISPLAY_STALE_MS,
): boolean {
  const heartbeatIso = session.lastHeartbeat ?? session.startedAt;
  const heartbeatMs = Date.parse(heartbeatIso);
  if (!Number.isFinite(heartbeatMs)) return false;
  return nowMs - heartbeatMs > maxAgeMs;
}

/**
 * #6436 — atribui `claim` (1ª sessão ativa encontrada segurando a issue,
 * via `flattenClaims`) a cada `TriageIssue`. Pura sobre `sessions` já
 * fornecido (mesmo padrão do resto do módulo — I/O fica em `fetchTriageData`,
 * que chama `listActiveSessions` e passa o resultado aqui). Issue reivindicada
 * por MAIS DE UMA sessão simultaneamente não deveria acontecer
 * (`claimIssueCheckAndSet` recusa colisão, #6236) — se acontecer mesmo assim
 * (dado stale/corrompido), a 1ª sessão da lista vence, sem lançar. **#7263:**
 * quando `sessions` mistura entradas frescas e stale-com-claim-retida (ver
 * `fetchTriageData`), a ORDEM da lista de entrada decide quem vence — o
 * chamador é responsável por colocar as frescas primeiro, pra uma claim
 * genuinamente ativa nunca perder pra uma stale no mesmo caso raro citado
 * acima.
 */
export function attachClaims(
  issues: readonly TriageIssue[],
  sessions: readonly ClaimBearingSession[],
): TriageIssue[] {
  // #10618 (fatia 4): indexado por `owner/repo#N` — a claim da design#21
  // (`claimed_foreign_issues`) aparece na design#21, nunca na studio#21.
  const byIssue = new Map<IssueKey, TriageClaimInfo>();
  for (const entry of flattenAllClaims(sessions)) {
    const key = entry.issueKey ?? toIssueKey(entry.issueNumber);
    if (!key || byIssue.has(key)) continue;
    byIssue.set(key, {
      kind: entry.kind,
      machineTag: entry.machineTag,
      sessionId: entry.sessionId,
      claimedAt: entry.claimedAt,
      stale: entry.stale,
    });
  }
  return issues.map((issue) => {
    const key = toIssueKey(issue.ref ?? issue.number);
    return { ...issue, claim: (key && byIssue.get(key)) ?? null };
  });
}

/**
 * `stale` (#8484): `CANCELLED` isolado — normalmente um push novo superou o
 * run anterior via `concurrency`/`cancel-in-progress`, não código quebrado.
 * Distinto de `red`: a ação certa é "re-rodar", não "consertar". Só a
 * EXIBIÇÃO no painel do Studio diferencia os dois — gates de merge
 * (`scripts/lib/pr-checks-gate.ts`, `scripts/lib/issue-open-pr-check.ts`
 * etc.) continuam tratando `CANCELLED` como não-verde, propositalmente não
 * importando `summarizeChecks`/`FAILURE_CONCLUSIONS` daqui (ver issue #8484
 * "Checar se outros consumidores... têm a mesma confusão" — não têm: cada
 * um deriva seu próprio estado de CI de forma independente).
 */
export type CiState = "green" | "red" | "stale" | "pending" | "none";

/** Shape variável — `gh` normaliza StatusContext (`state`) e CheckRun
 * (`status`/`conclusion`) no mesmo array de `statusCheckRollup`. `name`
 * (CheckRun) e `context` (StatusContext) identificam qual check GERA cada
 * item — usados só pra agrupar execuções repetidas do MESMO check (#8527),
 * nunca pela precedência red/stale/pending/green em si. */
interface RawCheckRollupItem {
  state?: string; // StatusContext: SUCCESS | FAILURE | ERROR | PENDING | EXPECTED
  status?: string; // CheckRun: QUEUED | IN_PROGRESS | COMPLETED | ...
  conclusion?: string | null; // CheckRun: SUCCESS | FAILURE | CANCELLED | TIMED_OUT | ACTION_REQUIRED | NEUTRAL | SKIPPED | STALE
  name?: string; // CheckRun
  context?: string; // StatusContext
}

const FAILURE_STATES = new Set(["FAILURE", "ERROR"]);
/** Falha REAL — o código está quebrado, a ação é "consertar". `CANCELLED`
 * saiu daqui (#8484): é um estado conhecido e distinto (run superado por um
 * push novo via `concurrency`), não uma falha de código. `TIMED_OUT` e
 * `ACTION_REQUIRED` continuam aqui — costumam indicar problema real
 * (deadline/hang de teste, aprovação manual pendente de workflow), diferente
 * de `CANCELLED` (assimetria discutida na issue #8484). */
const FAILURE_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED"]);
/** Conclusion conhecida e distinta de falha — ver docstring de `CiState`. */
const STALE_CONCLUSIONS = new Set(["CANCELLED"]);

/** Chave de agrupamento de um item do rollup: qual CHECK (não qual
 * EXECUÇÃO) ele representa. `name` (CheckRun) e `context` (StatusContext)
 * nunca coexistem no mesmo item — cobre os dois shapes que `gh` mistura no
 * rollup. `undefined` quando o item não carrega nenhuma das duas (shape
 * inesperado) — tratado como singleton no agrupamento, nunca fundido com
 * outro item por engano. */
function checkRollupItemKey(raw: RawCheckRollupItem): string | undefined {
  if (raw.name) return `name:${raw.name}`;
  if (raw.context) return `context:${raw.context}`;
  return undefined;
}

/** Um item "resolve" o grupo do seu check (#8527) quando representa uma
 * execução que chegou a um veredito diferente de `CANCELLED` — CheckRun
 * `COMPLETED` com qualquer `conclusion`, ou StatusContext num `state`
 * terminal (`SUCCESS`/`FAILURE`/`ERROR`). Um `CANCELLED` nunca resolve seu
 * próprio grupo. */
function resolvesCheckGroup(raw: RawCheckRollupItem): boolean {
  const { state, status, conclusion } = raw;
  if (conclusion && STALE_CONCLUSIONS.has(conclusion)) return false;
  if (status === "COMPLETED" && conclusion) return true;
  if (state === "SUCCESS" || (state && FAILURE_STATES.has(state))) return true;
  return false;
}

/**
 * Remove `CANCELLED` redundante do rollup ANTES da precedência red/stale/
 * pending/green (#8527): dois disparos do MESMO check (`concurrency`
 * cancelando o run anterior em favor de um novo) deixam um `CANCELLED` e um
 * `SUCCESS`/outro veredito terminal com o mesmo `name`/`context` no mesmo
 * rollup — sem agrupamento, o `CANCELLED` isolado bastava pra classificar a
 * PR inteira como `stale` mesmo com o check já resolvido. Só descarta o
 * `CANCELLED` quando outro item do MESMO grupo já `resolvesCheckGroup` —
 * grupo só com `CANCELLED` (sem gêmeo concluído) preserva o comportamento
 * `stale` do #8484 intacto. Itens sem chave de agrupamento (`name`/`context`
 * ausentes) nunca são fundidos entre si — passam direto, preservando o
 * caminho conservador de `summarizeChecks` pra shape inesperado. Pura.
 */
function dedupeStaleCheckRuns(rollup: readonly RawCheckRollupItem[]): RawCheckRollupItem[] {
  const groups = new Map<string, RawCheckRollupItem[]>();
  const singletons: RawCheckRollupItem[] = [];
  for (const raw of rollup) {
    if (!raw || typeof raw !== "object") {
      singletons.push(raw);
      continue;
    }
    const key = checkRollupItemKey(raw);
    if (key === undefined) {
      singletons.push(raw);
      continue;
    }
    const group = groups.get(key);
    if (group) group.push(raw);
    else groups.set(key, [raw]);
  }
  const result = [...singletons];
  for (const group of groups.values()) {
    const isResolved = group.some(resolvesCheckGroup);
    for (const raw of group) {
      const isRedundantCancelled = isResolved && raw.conclusion && STALE_CONCLUSIONS.has(raw.conclusion);
      if (!isRedundantCancelled) result.push(raw);
    }
  }
  return result;
}

/**
 * Resume `statusCheckRollup` (array bruto, shape variável) num único
 * `CiState`. Conservador: qualquer check não reconhecido (shape inesperado)
 * conta como `pending`, nunca como `green` silencioso — melhor sub-relatar
 * confiança que afirmar "tudo verde" errado (#573 é sobre validar estado
 * externo antes de relayar; mesmo espírito aqui, read-only). Pura.
 *
 * Antes da precedência: agrupa por check (`dedupeStaleCheckRuns`, #8527) —
 * um `CANCELLED` só conta como `stale` se NENHUMA execução daquele mesmo
 * check tiver concluído (ex: 2 disparos de `pull_request` a 1s de distância,
 * `concurrency` cancela o 1º em favor do 2º, que passa — ver #8527).
 *
 * Precedência quando a PR tem mistura de conclusions (#8484): `red` > `stale`
 * > `pending` > `green` — 1 `FAILURE` real entre vários `CANCELLED` nunca
 * fica escondido atrás do rótulo mais brando.
 */
export function summarizeChecks(rollup: unknown): CiState {
  if (!Array.isArray(rollup) || rollup.length === 0) return "none";
  const deduped = dedupeStaleCheckRuns(rollup as RawCheckRollupItem[]);
  let sawFailure = false;
  let sawStale = false;
  let sawPending = false;
  for (const raw of deduped) {
    if (!raw || typeof raw !== "object") {
      sawPending = true;
      continue;
    }
    const { state, status, conclusion } = raw;
    if ((state && FAILURE_STATES.has(state)) || (conclusion && FAILURE_CONCLUSIONS.has(conclusion))) {
      sawFailure = true;
      continue;
    }
    if (conclusion && STALE_CONCLUSIONS.has(conclusion)) {
      sawStale = true;
      continue;
    }
    if (status && status !== "COMPLETED") {
      sawPending = true;
      continue;
    }
    if (state === "PENDING" || state === "EXPECTED") {
      sawPending = true;
      continue;
    }
    if (state == null && status == null && conclusion == null) {
      sawPending = true;
    }
  }
  if (sawFailure) return "red";
  if (sawStale) return "stale";
  if (sawPending) return "pending";
  return "green";
}

/** Normaliza o JSON cru de `gh pr list` pro shape de `TriagePr`. Pura. */
export function parsePrs(raw: GhPrRaw[], repo?: string): TriagePr[] {
  const foreign = repo !== undefined && repo !== DEFAULT_ISSUE_REPO ? repo : null;
  return raw.map((p) => {
    const labels = labelNames(p.labels);
    return {
      number: p.number,
      ...(foreign ? { repo: foreign, ref: `${foreign}#${p.number}` } : {}),
      title: p.title,
      url: p.url,
      state: p.state,
      isDraft: p.isDraft === true,
      headRefName: p.headRefName ?? "",
      track: deriveTrackFromBranch(p.headRefName),
      labels,
      priority: derivePriority(labels),
      createdAt: p.createdAt ?? null,
      updatedAt: p.updatedAt ?? null,
      ciState: summarizeChecks(p.statusCheckRollup),
      reviewDecision: p.reviewDecision ?? null,
    };
  });
}

// ─── invocação do `gh` CLI (I/O, injetável) ────────────────────────────

const ISSUE_FIELDS = "number,title,url,state,labels,createdAt,updatedAt,body";
const PR_FIELDS =
  "number,title,url,state,isDraft,headRefName,labels,createdAt,updatedAt,statusCheckRollup,reviewDecision";

/**
 * #3783 — antes, este `spawnSync` chamava `gh` direto SEM `timeout`, exatamente
 * o mesmo gap que o #3773 já tinha corrigido num módulo irmão (removido
 * desde, #4004) extraindo `spawnGhSync` — só que nunca reusado aqui. Mais
 * severo aqui: `defaultGhRun` alimenta `fetchTriageData`, chamada por
 * `GET /api/issues` — rota de USO NORMAL do Studio (Triagem), não gateada
 * por env var. Se `gh auth` expirar ou a API do GitHub degradar enquanto o
 * editor navega o Studio, `spawnSync` sem timeout travava o event loop
 * indefinidamente (CLAUDE.md #738). Corrigido reusando
 * `spawnGhSync`/`GH_SPAWN_TIMEOUT_MS` do módulo compartilhado `gh-run.ts`
 * (extraído nesta mesma leva, #3783). `timeoutMs`/`bin` são parametrizados só
 * pra teste (produção sempre usa `GH_SPAWN_TIMEOUT_MS` + `"gh"`, mesmo padrão
 * de `spawnGhSync`) — permite provar com um processo genuinamente travado que
 * `defaultGhRun` retorna rápido em vez de bloquear indefinidamente, sem
 * precisar de `gh` instalado.
 */
export function defaultGhRun(
  args: string[],
  cwd: string,
  timeoutMs: number = GH_SPAWN_TIMEOUT_MS,
  bin: string = "gh",
): GhRunResult {
  return spawnGhSync(args, cwd, timeoutMs, bin);
}

function runGhJson(run: GhRunFn, cwd: string, args: string[]): unknown[] {
  const result = run(args, cwd);
  if (result.status !== 0) {
    throw new Error(`gh ${args[0]} ${args[1]} falhou (status ${result.status}): ${result.stderr.trim()}`);
  }
  try {
    return JSON.parse(result.stdout) as unknown[];
  } catch (e) {
    throw new Error(`gh ${args[0]} ${args[1]}: resposta não é JSON válido (${(e as Error).message})`);
  }
}

/** `gh issue list --state open ...` — lança em caso de falha (caller decide fallback). */
export function fetchGhIssues(cwd: string, run: GhRunFn = defaultGhRun, limit = 200, repo?: string): GhIssueRaw[] {
  const issues = runGhJson(run, cwd, [
    "issue", "list",
    // #10618 (fatia 4): `-R` só pra outro repo — a chamada do studio é a de sempre.
    ...(repo && repo !== DEFAULT_ISSUE_REPO ? ["-R", repo] : []),
    "--state", "open",
    "--json", ISSUE_FIELDS,
    "--limit", String(limit),
  ]) as GhIssueRaw[];
  if (issues.length === 0) return issues;
  // Sem teto maior nem nova tentativa: `run` bloqueia o event loop do server (#738).
  const res = fetchOpenItemAuthors(repo ?? DEFAULT_ISSUE_REPO, (a) => run(a, cwd), {
    timeoutMs: GH_SPAWN_TIMEOUT_MS,
    attempts: 1,
  });
  if ("error" in res) throw new Error(res.error);
  return issues.map((i) => ({ ...i, restAuthor: res.authors.get(i.number) ?? null }));
}

/** `gh pr list --state open ...` — lança em caso de falha (caller decide fallback). */
export function fetchGhPrs(cwd: string, run: GhRunFn = defaultGhRun, limit = 100, repo?: string): GhPrRaw[] {
  return runGhJson(run, cwd, [
    "pr", "list",
    ...(repo && repo !== DEFAULT_ISSUE_REPO ? ["-R", repo] : []),
    "--state", "open",
    "--json", PR_FIELDS,
    "--limit", String(limit),
  ]) as GhPrRaw[];
}

// ─── #15308 (parte 3): comentários das issues Develop ───────────────────
//
// O `gh issue list` não traz comentários, e pedir `--json comments` na
// listagem do painel inteiro custou ~9x (0,75s → 6,8s, 1 MB, medido em
// 11/12/2026). Os marcadores `acao-adiada` só importam nas issues Develop
// (~20), então elas saem numa chamada GraphQL só, com um alias por issue, e
// ficam em cache por `updatedAt`: comentário novo muda o `updatedAt`, então
// só a issue que mudou é relida.

/** Issues por chamada GraphQL (teto de custo da query; Develop tem ~20). */
const DEVELOP_COMMENTS_BATCH = 50;
/** Comentários lidos por issue (os mais recentes). Os adiamentos que contam
 * são os posteriores à última decisão, então a cauda basta. */
const DEVELOP_COMMENTS_LAST = 100;

/** Query GraphQL com um alias `i{N}` por issue. Pura (testável). */
export function buildDevelopCommentsQuery(repo: string, numbers: readonly number[]): string {
  const [owner, name] = repo.split("/");
  const fields = numbers
    .map((n) => `i${n}:issue(number:${n}){comments(last:${DEVELOP_COMMENTS_LAST}){nodes{body authorAssociation}}}`)
    .join(" ");
  return `query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){${fields}}}`;
}

/**
 * Corpos de comentário de autor COM vínculo (#9632) de cada issue pedida.
 * Lança em falha do `gh` ou payload inesperado (o caller decide o
 * fail-soft). Issue que some da resposta (apagada, transferida) fica fora do
 * mapa; o caller trata como "não lida".
 */
export function fetchDevelopComments(
  cwd: string,
  numbers: readonly number[],
  run: GhRunFn = defaultGhRun,
  repo: string = DEFAULT_ISSUE_REPO,
): Map<number, string[]> {
  const out = new Map<number, string[]>();
  for (let start = 0; start < numbers.length; start += DEVELOP_COMMENTS_BATCH) {
    const batch = numbers.slice(start, start + DEVELOP_COMMENTS_BATCH);
    const result = run(["api", "graphql", "-f", `query=${buildDevelopCommentsQuery(repo, batch)}`], cwd);
    if (result.status !== 0) {
      throw new Error(`gh api graphql (comentários Develop) falhou (status ${result.status}): ${result.stderr.trim()}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch (e) {
      throw new Error(`gh api graphql (comentários Develop): resposta não é JSON válido (${(e as Error).message})`);
    }
    const repoNode = (parsed as { data?: { repository?: Record<string, unknown> } })?.data?.repository;
    if (!repoNode || typeof repoNode !== "object") {
      throw new Error("gh api graphql (comentários Develop): resposta sem data.repository");
    }
    for (const n of batch) {
      const issueNode = repoNode[`i${n}`] as { comments?: { nodes?: unknown } } | null | undefined;
      const bodies = trustedCommentBodies(issueNode?.comments?.nodes);
      if (bodies !== null) out.set(n, bodies);
    }
  }
  return out;
}

/**
 * Preenche `developWait` em cada issue. Pura. `commentsByNumber` só vale
 * para issues do diaria-studio (as de outro repo ficam `null`: o número
 * colide entre repos, #10618).
 */
export function attachDevelopWait(
  issues: TriageIssue[],
  commentsByNumber: ReadonlyMap<number, readonly string[]>,
): TriageIssue[] {
  return issues.map((i) => {
    if (i.repo !== undefined) return { ...i, developWait: null };
    const comments = commentsByNumber.get(i.number) ?? null;
    return { ...i, developWait: deriveDevelopWait(i.execTrack, comments) };
  });
}

// ─── cache + orquestração ───────────────────────────────────────────────

interface CacheEntry {
  data: TriageData;
  expiresAt: number;
}

/** Cache em memória por `rootDir` — vive enquanto o processo do studio-server
 * viver. Módulo-level por design (mesmo espírito de outros caches simples do
 * repo): um único servidor loopback, um único rootDir na prática. */
const cacheByRoot = new Map<string, CacheEntry>();

/**
 * #10901: cache PRÓPRIO dos repos extras de `issue_repos` (hoje o
 * diaria-design), por `rootDir` + repo, com TTL mais longo que o do painel.
 * Cada repo extra custa 2 chamadas `gh` (issues + PRs) a cada refresh fora
 * do cache de 60s; o backlog do design muda pouco, então reaproveitar o
 * resultado por `extraRepoCacheTtlMs` (default 5 min) corta essas chamadas
 * sem tocar no frescor do studio. Só resultado COMPLETO entra (os dois
 * fetches ok) — falha nunca é cacheada, segue virando `repoErrors`.
 */
const extraRepoCache = new Map<string, { issues: TriageIssue[]; prs: TriagePr[]; expiresAt: number }>();

/** #15308 — comentários confiáveis por issue Develop, chave `rootDir` + número,
 * válidos enquanto o `updatedAt` da issue não mudar. */
const developCommentsCache = new Map<string, { updatedAt: string | null; bodies: string[] }>();

/** Limpa o cache — usado só por testes pra isolar casos entre si. */
export function clearTriageCache(): void {
  cacheByRoot.clear();
  extraRepoCache.clear();
  developCommentsCache.clear();
}

/**
 * Comentários das issues Develop do diaria-studio, relendo só as que não
 * estão no cache ou cujo `updatedAt` mudou. Fail-soft: falha do `gh` vira
 * `error` e as issues sem cache ficam fora do mapa (sub-rótulo `null`), o
 * resto do painel não é afetado.
 */
function loadDevelopComments(
  rootDir: string,
  issues: readonly TriageIssue[],
  run: GhRunFn,
  forceRefresh: boolean,
): { comments: Map<number, string[]>; error: string | null } {
  const comments = new Map<number, string[]>();
  const develop = issues.filter((i) => i.repo === undefined && i.execTrack === "develop");
  const missing: TriageIssue[] = [];
  for (const i of develop) {
    const hit = forceRefresh ? undefined : developCommentsCache.get(`${rootDir}\u0000${i.number}`);
    if (hit && hit.updatedAt === i.updatedAt) comments.set(i.number, hit.bodies);
    else missing.push(i);
  }
  if (missing.length === 0) return { comments, error: null };
  try {
    const fetched = fetchDevelopComments(rootDir, missing.map((i) => i.number), run);
    for (const i of missing) {
      const bodies = fetched.get(i.number);
      if (!bodies) continue;
      comments.set(i.number, bodies);
      developCommentsCache.set(`${rootDir}\u0000${i.number}`, { updatedAt: i.updatedAt, bodies });
    }
    return { comments, error: null };
  } catch (e) {
    return { comments, error: (e as Error).message };
  }
}

export interface FetchTriageDataOptions {
  run?: GhRunFn;
  /** TTL do cache em ms (default 60s) — janela dentro da qual `/api/issues`
   * repetido NÃO dispara novas chamadas `gh` (#3562: "não estourar rate limit"). */
  cacheTtlMs?: number;
  now?: () => number;
  /** Força bypass do cache mesmo dentro da janela — não exposto via API
   * pública nesta fatia (sem botão "forçar refresh" no servidor; a UI já
   * reusa o cache barato), mas disponível pra testes. */
  forceRefresh?: boolean;
  issueLimit?: number;
  prLimit?: number;
  /** #10901: TTL (ms) do cache dos repos extras de `issue_repos` (default
   * 5 min). `forceRefresh` também ignora este cache. */
  extraRepoCacheTtlMs?: number;
}

/**
 * Monta o snapshot de issues + PRs abertos pra `GET /api/issues`.
 * Fail-soft: qualquer falha do `gh` (offline, não-instalado, rate limit,
 * não-autenticado) nunca lança — serve cache stale se houver, senão arrays
 * vazios com `error` preenchido. O caller HTTP sempre recebe 200.
 */
export function fetchTriageData(rootDir: string, opts: FetchTriageDataOptions = {}): TriageData {
  const run = opts.run ?? defaultGhRun;
  const cacheTtlMs = opts.cacheTtlMs ?? 60_000;
  const now = opts.now ?? (() => Date.now());
  const nowMs = now();

  if (!opts.forceRefresh) {
    const cached = cacheByRoot.get(rootDir);
    if (cached && cached.expiresAt > nowMs) {
      return { ...cached.data, cached: true };
    }
  }

  try {
    const issuesRaw = fetchGhIssues(rootDir, run, opts.issueLimit);
    const prsRaw = fetchGhPrs(rootDir, run, opts.prLimit);
    // #10618 (fatia 4): os outros repos de `platform.config.json → issue_repos`
    // (hoje o diaria-design) entram no painel, com `ref` `owner/repo#N`.
    // Falha num repo extra NUNCA derruba o painel (o do studio veio
    // completo): vira `repoErrors`, servido junto, e as issues dele ficam de
    // fora. Config ausente (clone sem `platform.config.json`) = só o studio.
    const extraIssues: TriageIssue[] = [];
    const extraPrs: TriagePr[] = [];
    const repoErrors: string[] = [];
    const extraTtlMs = opts.extraRepoCacheTtlMs ?? 5 * 60_000;
    for (const repo of loadIssueRepos(rootDir)) {
      if (repo === DEFAULT_ISSUE_REPO) continue;
      const extraKey = `${rootDir}\u0000${repo}`;
      const hit = opts.forceRefresh ? undefined : extraRepoCache.get(extraKey);
      if (hit && hit.expiresAt > nowMs) {
        extraIssues.push(...hit.issues);
        extraPrs.push(...hit.prs);
        continue;
      }
      try {
        // Os dois fetches antes de anexar: repo que falha em qualquer um fica
        // INTEIRO de fora (o aviso `repoErrors` diz isso), nunca pela metade.
        const repoIssues = parseIssues(fetchGhIssues(rootDir, run, opts.issueLimit, repo), repo);
        const repoPrs = parsePrs(fetchGhPrs(rootDir, run, opts.prLimit, repo), repo);
        extraIssues.push(...repoIssues);
        extraPrs.push(...repoPrs);
        extraRepoCache.set(extraKey, { issues: repoIssues, prs: repoPrs, expiresAt: nowMs + extraTtlMs });
      } catch (e) {
        repoErrors.push(`${repo}: ${(e as Error).message}`);
      }
    }
    // #6436 — `listActiveSessions` é fail-soft (nunca lança; `data/sessions/`
    // ausente ou ilegível vira array vazio), então nunca degrada este `try`
    // pro caminho de erro do `gh`. Filtra `stale` ANTES de repassar pra
    // `attachClaims` — mesmo critério de `isIssueClaimedByOther` (#5474): uma
    // sessão stale (heartbeat morto além de `SOFT_STALE_MS`) não deveria
    // aparecer como "em andamento" pro editor, mesmo ainda listada por
    // `listActiveSessions` (que preserva sessões stale de propósito, pra
    // outros consumidores como o watchdog). Achado do self-review — sem
    // este filtro, uma claim ABANDONADA continuaria mostrando "em
    // andamento" no painel indefinidamente (até `MAX_SESSION_AGE_MS`, 24h).
    // #6592 — 2ª passada, com o limiar mais apertado de EXIBIÇÃO
    // (`PANEL_DISPLAY_STALE_MS`, 20min): `!s.stale` sozinho ainda deixava
    // passar até 90min (`SOFT_STALE_MS`) de heartbeat morto, que é o valor
    // certo pro write-path de claim mas exagerado pro badge do painel.
    const allSessions = listActiveSessions(rootDir);
    const freshSessions = allSessions.filter((s) => !s.stale && !isPanelDisplayStale(s, nowMs));
    // #7263 — 2ª fatia, DELIBERADAMENTE separada do filtro acima: sessão
    // `stale: true` (>90min sem heartbeat, "provavelmente ociosa") que AINDA
    // retém claim (`claimed_issues_effective` não-vazio — dentro da janela
    // de retenção de 24h, `claimReleaseMsForKind`/#7227) era simplesmente
    // excluída daqui antes, então a issue aparecia como livre no painel
    // mesmo com o claim real ainda bloqueando outra sessão por até ~22h
    // (janela 90min-24h, achado da issue: "invisível em qualquer lugar").
    // Passada em SEGUIDO de `freshSessions` pra `attachClaims` — que já
    // documenta a ordem como o desempate — pra uma claim genuinamente ativa
    // nunca perder pra uma stale (não deveria colidir de qualquer forma,
    // `claimIssueCheckAndSet` recusa 2 sessões na mesma issue, #6236).
    const staleRetainedSessions = allSessions.filter(
      (s) =>
        s.stale &&
        (s.claimed_issues_effective.length > 0 || (s.claimed_foreign_issues_effective ?? []).length > 0),
    );
    const sessions = [...freshSessions, ...staleRetainedSessions];
    const claimed = attachClaims([...parseIssues(issuesRaw), ...extraIssues], sessions);
    // #15308 (parte 3) — fail-soft próprio: nunca derruba o painel.
    const developComments = loadDevelopComments(rootDir, claimed, run, opts.forceRefresh === true);
    const issues = attachDevelopWait(claimed, developComments.comments);
    const data: TriageData = {
      generatedAt: new Date(nowMs).toISOString(),
      issues,
      prs: [...parsePrs(prsRaw), ...extraPrs],
      execTrackUi: EXEC_TRACK_UI,
      execTrackReasonUi: { reasons: EXEC_TRACK_MATCH_REASON, actionable: EXEC_TRACK_ACTIONABLE },
      developWaitUi: DEVELOP_WAIT_UI,
      developWaitSummary: summarizeDevelopWait(issues),
      ...(developComments.error ? { developWaitError: developComments.error } : {}),
      error: null,
      ...(repoErrors.length > 0 ? { repoErrors } : {}),
      cached: false,
    };
    cacheByRoot.set(rootDir, { data, expiresAt: nowMs + cacheTtlMs });
    return data;
  } catch (e) {
    const message = (e as Error).message;
    const stale = cacheByRoot.get(rootDir);
    if (stale) {
      return { ...stale.data, error: message, cached: true };
    }
    return {
      generatedAt: new Date(nowMs).toISOString(),
      issues: [],
      prs: [],
      // Servido mesmo no caminho de falha: é vocabulário estático, não
      // depende do `gh`. Sem isso o front perderia rótulo/tooltip justamente
      // quando já está degradado.
      execTrackUi: EXEC_TRACK_UI,
      execTrackReasonUi: { reasons: EXEC_TRACK_MATCH_REASON, actionable: EXEC_TRACK_ACTIONABLE },
      developWaitUi: DEVELOP_WAIT_UI,
      developWaitSummary: summarizeDevelopWait([]),
      error: message,
      cached: false,
    };
  }
}
