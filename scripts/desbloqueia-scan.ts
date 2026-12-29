#!/usr/bin/env -S npx tsx
/**
 * scripts/desbloqueia-scan.ts (#6628)
 *
 * Wrapper de I/O de `/diaria-desbloqueia`. Varre issues abertas candidatas
 * — `bloqueada`/`develop`, mais o bucket `overnight ·sem sinal` (#7694) e
 * `fora-de-rodada` não-engavetada (#7708), ambos detalhados abaixo —, lê o
 * CORPO E TODOS OS COMENTÁRIOS de cada uma, e
 * classifica nos 11 status de `scripts/lib/desbloqueia-scan.ts`. QUATRO grupos
 * podem virar `AskUserQuestion` no playbook
 * (`.claude/skills/diaria-desbloqueia/SKILL.md`): `precisaPergunta` (Passo 3
 * — o que falta pra destravar), `acaoImediataCandidatas` +
 * `bloqueioConfirmado` (Passo 3b — "faça isto agora", #7708) e
 * `decisaoDestino` (#15308 — 3+ adiamentos seguidos: a pergunta é o destino
 * da issue, não mais "já fez?"; #16400: também 3+ agendamentos seguidos). Os
 * outros grupos nunca geram pergunta; `acaoAdiada` em especial existe
 * justamente pra NÃO gerar. `reivindicadas` (claim ativa de outra sessão, no
 * comentário `diaria-claim` (#16606) ou só no registro `data/sessions/`,
 * #17340) não gera pergunta, comentário nem roteamento.
 *
 * `foraDoEscopoTracks` (#15309) traz o `track`/`matched` mecânico de cada
 * issue de `foraDoEscopo`, com `ref`: é o que o guard do Passo 5 cita para
 * uma issue que a própria rodada acabou de rotear para fora do escopo.
 *
 * As duas perguntas sobre `bloqueioConfirmado` são de natureza diferente e
 * não se contradizem: o Passo 2 nunca repergunta O QUE o bloqueio já
 * documenta; o Passo 3b pergunta se o editor pode AGIR agora sobre esse
 * mesmo bloqueio já documentado.
 *
 * ## `fora-de-rodada` no escopo, e o anti-fadiga que o torna viável (#7708)
 *
 * `fora-de-rodada` entrou no escopo porque um alarme de ESTADO só para de
 * reproduzir quando alguém conserta a coisa: uma unit `systemd` caída não se
 * levanta sozinha, e enquanto ninguém a levanta a issue fica
 * `fora-de-rodada` por construção — o oposto de "resolvida". Na medição de
 * 09/09/2026, 16 das 18 `fora-de-rodada` abertas eram `alarm`, várias delas
 * unit caída / sync parado / ingest sem execução.
 *
 * Isso levaria a bateria de perguntas de 6 pra ~22 por rodada, o que mataria
 * a skill em duas execuções. O que torna a extensão viável é o marcador
 * `acao-adiada` (`scripts/lib/issue-decisions.ts`): pedido feito + editor
 * adiou ⇒ a pergunta some por `ACAO_ADIADA_COOLDOWN_DAYS`, e volta antes do
 * prazo só se um sintoma NOVO aparecer (bloqueio mais recente que o
 * adiamento).
 *
 * `on-hold`/`wontfix` ficam fora por default (`--incluir-engavetadas` varre
 * tudo): é retirada deliberada de circulação pelo editor — "não é 'ainda
 * não', é 'não'" — e repergunta a cada rodada é a fricção que #5321 existe
 * pra eliminar.
 *
 * ## Dependência declarada que já fechou (#7707)
 *
 * Um `bloqueio-execucao` com `condicao.tipo === "depends_on"` aponta pra
 * outra issue. Se essa issue já FECHOU, a condição foi satisfeita e o
 * bloqueio é obsoleto — mas nada percebia isso: `reconcile-issue-dependencies.ts`
 * (#7137) auto-desarma pela LABEL `dependencia-aberta`, e um marcador
 * gravado sem a label (o caminho que a #5734 percorreu) ficava bloqueado
 * pra sempre. A passada 3 resolve o estado das dependências e o miolo
 * devolve `bloqueio-obsoleto`. Issue inexistente vira `missing`, que NUNCA
 * desbloqueia — marcador podre não é dependência satisfeita.
 *
 * ## `--skip-sem-sinal` e o custo da passada 2 (#7694)
 *
 * Incluir o bucket `·sem sinal` (`matched: "default"`) no escopo triplica o
 * número de `gh issue view` da passada 2 — na medição de 08/09/2026, de 9
 * candidatas pra 35 (26 sem-sinal + 9 do escopo antigo, sobre 68 abertas).
 * O default é INCLUIR mesmo assim: o bucket é o motivo de a #7694 existir, e
 * uma flag de opt-in que ninguém lembra de passar não corrige nada. Quando o
 * que se quer é só a varredura barata do escopo antigo, `--skip-sem-sinal`
 * (ou `--track bloqueada`/`--track develop`, que já restringem) desliga.
 *
 * ## Duas passadas de verdade, de propósito (custo de contexto)
 *
 * Passada 1: `gh issue list --json number,title,labels,body,state,updatedAt`
 * — barata, 1 chamada, sem comentários. O resultado é classificado por
 * `resolveDesbloqueioEscopo` (o MESMO helper que o miolo aplica depois, não
 * uma cópia da regra) usando só corpo+labels+state — SEM buscar comentário
 * nenhum ainda — e filtrado aos buckets em escopo (mais `--track` se pedido).
 * **Só essa lista filtrada** segue pra passada 2: busca de comentário
 * completo via `fetchCommentsChecked` (abaixo), 1 chamada `gh issue view`
 * por candidata real. Ler a thread inteira de TODO o backlog aberto não
 * cabe numa sessão — filtrar ANTES de buscar comentário é o que evita esse
 * desperdício (achado do fleet review do PR #6632: uma versão anterior
 * deste arquivo buscava comentário de TODO issue aberto antes de
 * classificar, o oposto do que a docstring afirmava).
 *
 * ## Falha de leitura nunca vira "sem comentário" (#6632 review)
 *
 * `fetchCommentsChecked` distingue "a issue genuinamente não tem
 * comentário" de "não deu pra buscar" (gh falhou, JSON malformado, timeout)
 * — os dois produziam o mesmo `[]` antes, o que fazia uma falha de rede
 * virar silenciosamente `precisa-pergunta` (a garantia central da skill —
 * nunca perguntar o que a thread já resolveu — furada exatamente pela
 * classe de bug que ela existe pra evitar). Em erro, o candidate carrega
 * `commentsFetchError` e `scanDesbloqueioCandidates` roteia pra
 * `erroLeitura`, nunca pra `precisaPergunta`.
 *
 * ## Uso
 *
 *   npx tsx scripts/desbloqueia-scan.ts                       # varre todo o backlog aberto
 *   npx tsx scripts/desbloqueia-scan.ts --issues 123,456        # só essas issues
 *   npx tsx scripts/desbloqueia-scan.ts --track bloqueada       # 1 bucket: bloqueada|develop|sem-sinal|fora-de-rodada
 *   npx tsx scripts/desbloqueia-scan.ts --skip-sem-sinal         # sem o bucket ·sem sinal
 *   npx tsx scripts/desbloqueia-scan.ts --incluir-engavetadas    # varre também on-hold/wontfix
 *   npx tsx scripts/desbloqueia-scan.ts --limit 50               # teto de issues na passada 1 (default 500)
 *   npx tsx scripts/desbloqueia-scan.ts --repo vjpixel/diaria-design  # #10901: outro repo de issue_repos
 *   npx tsx scripts/desbloqueia-scan.ts --dump-threads DIR       # #12388: 1 JSON de thread por candidata em DIR
 *   npx tsx scripts/desbloqueia-scan.ts --include-threads        # #12388: thread inline no stdout
 *   npx tsx scripts/desbloqueia-scan.ts --session-id ID          # #16606: sessão própria (default: CLAUDE_CODE_SESSION_ID)
 *
 * **Threads já lidas (#12388).** O scan lê corpo e comentários de toda
 * candidata; sem flag, o relatório traz só metadados e o coordenador
 * refazia 1 `gh issue view --json body,comments` por candidata (54 numa
 * rodada de 07/11/2026). `--dump-threads DIR` grava
 * `DIR/{owner}__{repo}__{N}.json` (`ref`, `title`, `body`, `comments` com
 * `author`/`createdAt`/`body`, só autor confiável) e põe `threadFile` em cada
 * candidata, mais `threadsDir` no topo; `--include-threads` põe `thread` no
 * próprio JSON (stdout cresce com o backlog). `comments: null` = a leitura
 * falhou (a candidata está em `erroLeitura`), nunca thread vazia. Sem as
 * flags, a saída é a mesma de antes.
 *
 * Com `--issues` + `--dump-threads`, a issue pedida que caiu fora do escopo
 * também ganha o arquivo, apontado em `foraDoEscopoTracks[].threadFile` (#17055).
 *
 * **Multi-repo (#10901).** Um repo por execução. Sem `--repo`, o
 * `vjpixel/diaria-studio` (o de sempre, agora com `-R` explícito em toda
 * chamada `gh` — sem ele o `gh` resolvia pelo cwd). `--repo owner/name` (da
 * allowlist `platform.config.json → issue_repos`) varre as issues daquele
 * repo; números do relatório (e de `--issues`, e das dependências
 * `depends_on`) são DAQUELE repo, e o relatório ganha `repo`. O playbook
 * re-rotea cada uma com `route-issue.ts --issue owner/repo#N`.
 *
 * `--issues` com qualquer token que não seja um número válido LANÇA
 * (nunca filtra em silêncio pra lista vazia — achado do #6632 review: um
 * typo produzia relatório vazio, indistinguível de "nada pra desbloquear").
 *
 * Imprime `DesbloqueioScanReport` (JSON) em stdout. Puramente leitura —
 * nunca comenta, nunca aplica label, nunca chama `route-issue.ts`. Isso é
 * responsabilidade do playbook, depois que o editor responder.
 */
import { readGhRetryingTimeout, spawnGhSync, type GhSpawnResult } from "./lib/shared/gh-run.ts";
import { parseDependsOn } from "./lib/issue-depends-on.ts";
import { parseArgs, isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";

import {
  foraDoEscopoItem,
  isComentarioSemTrabalho,
  podeSerRevisao,
  resolveDesbloqueioEscopo,
  scanDesbloqueioCandidates,
  type ClaimDeOutraSessao,
  type DesbloqueioCandidate,
  type DesbloqueioIssueInput,
  type DesbloqueioScanReport,
  type ForaDoEscopoItem,
  type TimelineDaIssue,
  type UltimoComentario,
} from "./lib/desbloqueia-scan.ts";
import { latestExecutionBlockFor } from "./lib/issue-decisions.ts";
import { isTrustedCommentAuthor, trustedCommentBodies } from "./lib/trusted-comment-author.ts";
import { assessGithubClaims, endedSessionsFromLifecycle } from "./lib/github-claim-marker.ts";
import { listActiveSessions, readSessionLifecycleEvents, sessionsRegistryUnverifiableReason } from "./lib/session-registry.ts";
import { claimHoldersFrom } from "./route-issue.ts";
import { AUTHOR_ACCEPTED_LABEL, fetchOpenItemAuthors, type ItemAuthor } from "./lib/trusted-item-author.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_ISSUE_REPO, ISSUE_REPOS_CONFIG_ROOT, formatIssueRef, isDefaultIssueRepo, resolveRepoFlag } from "./lib/issue-repos.ts";
refuseDryRunEntrypoint(import.meta.url, "desbloqueia-scan.ts"); // #17821

/**
 * Valores de `--track`. `sem-sinal` NÃO é um `ExecTrack` — é o subconjunto de
 * `overnight` com `matched: "default"` (#7694), que só existe como escopo
 * desta varredura. Nomeado assim, e não `overnight`, justamente pra não
 * sugerir que `--track overnight` traria todo issue overnight (não traz: os
 * já triados estão fora do escopo por construção).
 */
const SCOPED_TRACKS = ["bloqueada", "develop", "sem-sinal", "fora-de-rodada"] as const;
type ScopedTrack = (typeof SCOPED_TRACKS)[number];

/**
 * Runner de `gh` injetável. É o MESMO shape de `GhRunFn` em
 * `scripts/route-issue.ts` (`(args, cwd) => GhSpawnResult`) de propósito —
 * a primeira versão desta PR inventou um tipo próprio
 * (`(issueNumber, cwd) => {status: number, …}`) e o review do
 * type-design-analyzer apontou as três divergências que isso trouxe:
 * `status: number` forçando um sentinela `-1` inventado onde `spawnSync`
 * devolve `null` no timeout; assinatura amarrada a um único subcomando; e um
 * timeout de 15s copiado à mão, divergindo de `GH_SPAWN_TIMEOUT_MS` (10s) —
 * que, se um dia for ajustado por incidente, deixaria esta cópia esquecida
 * atrás.
 *
 * Os TRÊS caminhos de I/O deste módulo o recebem (`fetchOpenIssues`,
 * `fetchCommentsChecked`, `resolveDependencyStates`), o que permite testar
 * `runDesbloqueioScan` fim-a-fim. Isso não é conveniência: o review de
 * cobertura apontou que o bug que a #7707 corrige vivia exatamente na
 * FIAÇÃO (extrair `condicao.issue` do comentário → resolver o estado →
 * enfiar em `dependencyState`), não no miolo puro — e um teste que só
 * exercita o miolo passando `dependencyState` à mão continuaria verde se
 * alguém removesse a chamada a `resolveDependencyStates`.
 */
export type GhRunFn = (args: string[], cwd: string, timeoutMs?: number) => GhSpawnResult;

interface GhIssueListEntry {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  body: string | null;
  state: string;
  updatedAt: string;
  /** #16365 — preenchido via REST (`gh issue list` não traz). */
  restAuthor?: ItemAuthor | null;
}

function fetchOpenIssues(
  cwd: string,
  limit: number,
  only: number[] | null,
  runGh: GhRunFn,
): GhIssueListEntry[] {
  const args = [
    "issue",
    "list",
    "--state",
    "open",
    "--limit",
    String(limit),
    "--json",
    "number,title,labels,body,state,updatedAt",
  ];
  const { result, failure } = readGhRetryingTimeout((timeoutMs) => runGh(args, cwd, timeoutMs));
  if (failure) throw new Error(`gh issue list falhou: ${failure}`);
  if (result.status !== 0) {
    throw new Error(`gh issue list falhou (status ${result.status ?? "null"}): ${result.stderr.trim()}`);
  }
  let parsed: GhIssueListEntry[];
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    throw new Error(
      `gh issue list retornou JSON inválido (${err instanceof Error ? err.message : String(err)}). ` +
        `stdout (primeiros 500 chars): ${result.stdout.slice(0, 500)}`,
    );
  }
  if (!only) return parsed;
  const wanted = new Set(only);
  return parsed.filter((i) => wanted.has(i.number));
}

/**
 * Busca os comentários de UMA issue, distinguindo "leitura OK" de "falhou"
 * — nunca colapsa os dois em `[]` indistinguível (ver docstring do módulo).
 * Não reusa `fetchCommentBodies` de `scripts/lib/issue-decisions.ts` de
 * propósito: aquele helper é fail-soft por contrato (outros consumidores
 * dependem disso), e mudar sua assinatura quebraria todo mundo que já usa
 * `[]` como "sem comentário, sem erro". Este wrapper é local e pequeno.
 */
function fetchCommentsChecked(
  issueNumber: number,
  cwd: string,
  runGh: GhRunFn,
): {
  comments: string[];
  threadComments: ThreadComment[];
  ultimoComentario: UltimoComentario | null;
  /** Comentários crus do `gh` (com o vínculo do autor) — para a leitura de claim. */
  raw: unknown[];
  error: string | null;
} {
  const result = runGh(["issue", "view", String(issueNumber), "--json", "comments"], cwd);
  if (result.status !== 0) {
    const reason = result.stderr?.trim() || `gh issue view #${issueNumber} falhou (status ${result.status ?? "null"})`;
    console.error(`[desbloqueia-scan] ${reason}`);
    return { comments: [], threadComments: [], ultimoComentario: null, raw: [], error: reason };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch (err) {
    const reason = `gh issue view #${issueNumber} — JSON de comentários inválido: ${err instanceof Error ? err.message : String(err)}`;
    console.error(`[desbloqueia-scan] ${reason}`);
    return { comments: [], threadComments: [], ultimoComentario: null, raw: [], error: reason };
  }
  const comments = (parsed as { comments?: unknown } | null)?.comments;
  if (!Array.isArray(comments)) {
    const reason = `gh issue view #${issueNumber} — resposta sem array "comments"`;
    console.error(`[desbloqueia-scan] ${reason}`);
    return { comments: [], threadComments: [], ultimoComentario: null, raw: [], error: reason };
  }
  // #9752: só autor confiável (OWNER/MEMBER/COLLABORATOR) — repo público,
  // marcador de decisão forjável por qualquer conta. Ver trusted-comment-author.ts.
  return {
    comments: trustedCommentBodies(comments) ?? [],
    threadComments: trustedThreadComments(comments),
    ultimoComentario: ultimoComentarioDaThread(comments),
    raw: comments,
    error: null,
  };
}

/**
 * #12546 — o último comentário da thread INTEIRA (sem o filtro de autor
 * confiável: um comentário de qualquer conta depois da revisão é "algo
 * novo"), com a marca de autor confiável para o miolo puro decidir.
 */
export function ultimoComentarioDaThread(comments: unknown): UltimoComentario | null {
  if (!Array.isArray(comments) || comments.length === 0) return null;
  const node = comments[comments.length - 1] as { body?: unknown; createdAt?: unknown } | null;
  if (!node || typeof node.body !== "string") return null;
  return {
    body: node.body,
    createdAt: typeof node.createdAt === "string" ? node.createdAt : null,
    confiavel: isTrustedCommentAuthor(node),
  };
}

/**
 * #17737 — o último comentário COM CONTEÚDO da thread; `pulou` diz se havia
 * comentário(s) `diaria-sem-trabalho` depois dele.
 */
export function ultimoComentarioComConteudo(comments: unknown): {
  ultimoComentario: UltimoComentario | null;
  pulou: boolean;
} {
  const lista = Array.isArray(comments) ? comments : [];
  let fim = lista.length;
  while (fim > 0) {
    const c = ultimoComentarioDaThread(lista.slice(0, fim));
    if (!c || !isComentarioSemTrabalho(c)) break;
    fim--;
  }
  return { ultimoComentario: ultimoComentarioDaThread(lista.slice(0, fim)), pulou: fim < lista.length };
}

const TIMELINE_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){" +
  "lastEditedAt timelineItems(last:100){pageInfo{hasPreviousPage} nodes{__typename " +
  "... on IssueComment{createdAt lastEditedAt body authorAssociation}}}}}}";

/** #17737 — `null` em qualquer falha (o miolo conta como mudança). */
function fetchTimeline(issueNumber: number, repo: string, cwd: string, runGh: GhRunFn): TimelineDaIssue | null {
  const [owner, name] = repo.split("/");
  const result = runGh(
    ["api", "graphql", "-f", `query=${TIMELINE_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${issueNumber}`],
    cwd,
  );
  try {
    if (result.status !== 0) throw new Error(result.stderr.trim() || `status ${result.status ?? "null"}`);
    const issue = JSON.parse(result.stdout).data.repository.issue;
    const { nodes, pageInfo } = issue.timelineItems;
    if (!Array.isArray(nodes)) throw new Error("resposta sem timelineItems.nodes");
    if (nodes.some((n) => typeof n?.__typename !== "string")) throw new Error("nó ilegível em timelineItems.nodes");
    return {
      lastEditedAt: issue.lastEditedAt ?? null,
      incompleta: pageInfo?.hasPreviousPage !== false,
      items: nodes,
    };
  } catch (err) {
    console.error(
      `[desbloqueia-scan] timeline de #${issueNumber} não lida (conta como mudança): ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * #12388 — um comentário da thread como o coordenador precisa lê-lo: autor e
 * data além do corpo. Só autor confiável (o MESMO filtro de
 * `trustedCommentBodies`, #9752 / regra 30 do dispatch): comentário de conta
 * sem vínculo nunca chega ao coordenador como se fosse thread da issue.
 */
export interface ThreadComment {
  author: string | null;
  createdAt: string | null;
  body: string;
}

/**
 * #12388 — corpo + comentários que o scan JÁ leu nas passadas 1 e 2.
 * `comments: null` quando a leitura dos comentários falhou
 * (`commentsFetchError` na candidata): lista vazia ali seria a mesma mentira
 * que o grupo `erroLeitura` existe pra evitar.
 */
export interface IssueThread {
  body: string | null;
  comments: ThreadComment[] | null;
}

/** Pura: mesmo filtro e mesma ordem de `trustedCommentBodies`. */
export function trustedThreadComments(comments: unknown): ThreadComment[] {
  if (!Array.isArray(comments)) return [];
  const out: ThreadComment[] = [];
  for (const c of comments) {
    if (!isTrustedCommentAuthor(c)) continue;
    const node = c as { body?: unknown; createdAt?: unknown; author?: { login?: unknown } | null };
    if (typeof node.body !== "string") continue;
    out.push({
      author: typeof node.author?.login === "string" ? node.author.login : null,
      createdAt: typeof node.createdAt === "string" ? node.createdAt : null,
      body: node.body,
    });
  }
  return out;
}

/**
 * #7707/#16350 — resolve o estado das issues apontadas por `depends-on`
 * no corpo ou por `bloqueio-execucao` com `condicao.tipo === "depends_on"`.
 *
 * A lista de abertas da passada 1 já responde "está aberta?" de graça; só as
 * que NÃO estão nela precisam de uma chamada, e só pra distinguir `closed`
 * (dependência satisfeita → bloqueio obsoleto) de `missing` (marcador
 * apontando pra issue que não existe → dado corrompido, nunca desbloqueia).
 * Na prática são pouquíssimas chamadas: 1 candidata em 34 na medição de
 * 09/09/2026.
 */
export type DependencyState = "open" | "closed" | "missing";

/**
 * Runner de `gh` injetável. É o MESMO shape de `GhRunFn` em
 * `scripts/route-issue.ts` (`(args, cwd) => GhSpawnResult`) de propósito —
 * a primeira versão desta PR inventou um tipo próprio
 * (`(issueNumber, cwd) => {status: number, …}`) e o review do
 * type-design-analyzer apontou as três divergências que isso trouxe:
 * `status: number` forçando um sentinela `-1` inventado onde `spawnSync`
 * devolve `null` no timeout; assinatura amarrada a um único subcomando; e um
 * timeout de 15s copiado à mão, divergindo de `GH_SPAWN_TIMEOUT_MS`
 * (10s) — que, se um dia for ajustado por incidente, deixaria esta cópia
 * esquecida atrás.
 *
 * Existe porque sem injeção os caminhos de I/O da #7707/#7708 ficariam sem
 * cobertura: um `depends_on` aberto é raro no backlog (0 na medição de
 * 09/09/2026), então o smoke ao vivo não os exercita.
 */
export function resolveDependencyStates(
  wanted: readonly number[],
  openNumbers: ReadonlySet<number>,
  cwd: string,
  runGh: GhRunFn = spawnGhSync,
  /** #17737 — se dado, recebe o `closedAt` das fechadas. */
  closedAt?: Map<number, string>,
): Map<number, DependencyState> {
  const out = new Map<number, DependencyState>();
  for (const n of new Set(wanted)) {
    if (openNumbers.has(n)) {
      out.set(n, "open");
      continue;
    }
    const result = runGh(["issue", "view", String(n), "--json", "state,closedAt"], cwd);
    if (result.status !== 0) {
      // `gh` falha tanto pra issue inexistente quanto pra rede caída. Os dois
      // viram `missing`, que NUNCA desbloqueia — a direção segura: na dúvida,
      // o bloqueio continua de pé.
      console.error(`[desbloqueia-scan] não deu pra resolver a dependência #${n}: ${result.stderr.trim() || "erro"}`);
      out.set(n, "missing");
      continue;
    }
    try {
      const { state, closedAt: fechada } = JSON.parse(result.stdout) as { state?: unknown; closedAt?: unknown };
      if (state === "CLOSED" && typeof fechada === "string") closedAt?.set(n, fechada);
      out.set(n, state === "CLOSED" ? "closed" : state === "OPEN" ? "open" : "missing");
    } catch {
      out.set(n, "missing");
    }
  }
  return out;
}

/**
 * #10935: candidata com a referência COMPLETA da issue (`owner/repo#N`).
 * O playbook passa `ref` a toda ação (`route-issue.ts --issue {ref}`,
 * comentário com `-R`) — com o número pelado, uma varredura do diaria-design
 * re-roteava/comentava a issue de MESMO número do diaria-studio.
 */
export type DesbloqueioCandidateWithRef = DesbloqueioCandidate & {
  ref: string;
  /** #12388 — só com `--include-threads`: corpo + comentários já lidos. */
  thread?: IssueThread;
  /** #12388 — só com `--dump-threads DIR`: caminho do JSON da thread. */
  threadFile?: string;
};

type CandidateGroups = {
  [K in keyof DesbloqueioScanReport]-?: DesbloqueioScanReport[K] extends DesbloqueioCandidate[] ? K : never;
}[keyof DesbloqueioScanReport];

/** #15309 — item de `foraDoEscopoTracks` com a referência completa. */
export type ForaDoEscopoItemWithRef = ForaDoEscopoItem & {
  ref: string;
  /** #17055 — só com `--issues` + `--dump-threads DIR`. */
  threadFile?: string;
};

export type DesbloqueioScanReportWithRefs = Omit<DesbloqueioScanReport, CandidateGroups | "foraDoEscopoTracks"> & {
  [K in CandidateGroups]: DesbloqueioCandidateWithRef[];
} & { foraDoEscopoTracks: ForaDoEscopoItemWithRef[] };

/** #16365 — issue barrada só pelo autor. Fora de todos os grupos de pergunta. */
export interface AutorSemVinculoItem {
  number: number;
  ref: string;
  destrava: string;
}

/** #10935 — anexa `ref` (`owner/repo#N` do repo varrido, inclusive o
 * default) a cada candidata de cada grupo. Puro; não muda mais nada. */
export function withIssueRefs(report: DesbloqueioScanReport, repo: string): DesbloqueioScanReportWithRefs {
  const tag = (list: DesbloqueioCandidate[]): DesbloqueioCandidateWithRef[] =>
    list.map((c) => ({ ...c, ref: formatIssueRef({ repo, number: c.number }) }));
  return {
    ...report,
    jaDestravadas: tag(report.jaDestravadas),
    bloqueioConfirmado: tag(report.bloqueioConfirmado),
    precisaPergunta: tag(report.precisaPergunta),
    revisadasSemMudanca: tag(report.revisadasSemMudanca),
    bloqueioObsoleto: tag(report.bloqueioObsoleto),
    semSinalNaoTriadas: tag(report.semSinalNaoTriadas),
    acaoImediataCandidatas: tag(report.acaoImediataCandidatas),
    acaoAdiada: tag(report.acaoAdiada),
    decisaoDestino: tag(report.decisaoDestino),
    reivindicadas: tag(report.reivindicadas),
    erroLeitura: tag(report.erroLeitura),
    foraDoEscopoTracks: report.foraDoEscopoTracks.map((f) => ({ ...f, ref: formatIssueRef({ repo, number: f.number }) })),
  };
}

/** Os grupos de candidatas, na ordem de `withIssueRefs`. */
const CANDIDATE_GROUP_KEYS = [
  "jaDestravadas",
  "bloqueioConfirmado",
  "precisaPergunta",
  "revisadasSemMudanca",
  "bloqueioObsoleto",
  "semSinalNaoTriadas",
  "acaoImediataCandidatas",
  "acaoAdiada",
  "decisaoDestino",
  "reivindicadas",
  "erroLeitura",
] as const satisfies readonly CandidateGroups[];

/**
 * #12388 — nome do arquivo da thread em `--dump-threads`. Leva o repo além
 * do número: o #N colide entre `issue_repos` (#10935), e um mesmo diretório
 * pode receber uma varredura do studio e outra do design.
 */
export function threadFileName(repo: string, issueNumber: number): string {
  return `${repo.replace(/[^A-Za-z0-9._-]+/g, "__")}__${issueNumber}.json`;
}

/** Grava o JSON de thread que o `desbloqueia-apply.ts` lê. Falha de escrita lança. */
function writeThread(dir: string, repo: string, issue: { number: number; title: string }, thread: IssueThread): string {
  const path = join(dir, threadFileName(repo, issue.number));
  const record = { ref: formatIssueRef({ repo, number: issue.number }), number: issue.number, title: issue.title, ...thread };
  writeFileSync(path, JSON.stringify(record, null, 2) + "\n", "utf8");
  return path;
}

/**
 * #12388 — anexa a thread que o scan já leu a cada candidata, em vez de
 * descartá-la (o coordenador refazia 1 `gh issue view --json body,comments`
 * por candidata). Puro: `inline` põe `thread` no JSON; `files` (número →
 * caminho já gravado pelo chamador) põe `threadFile`. Sem nenhum dos dois,
 * devolve o relatório como veio — a saída default não muda de forma.
 */
export function attachThreads(
  report: DesbloqueioScanReportWithRefs,
  threads: ReadonlyMap<number, IssueThread>,
  mode: { inline: boolean; files: ReadonlyMap<number, string> | null },
): DesbloqueioScanReportWithRefs {
  if (!mode.inline && !mode.files) return report;
  const out = { ...report };
  for (const key of CANDIDATE_GROUP_KEYS) {
    out[key] = report[key].map((c) => {
      const thread = threads.get(c.number);
      const file = mode.files?.get(c.number);
      return {
        ...c,
        ...(mode.inline && thread ? { thread } : {}),
        ...(file ? { threadFile: file } : {}),
      };
    });
  }
  return out;
}

export function runDesbloqueioScan(
  cwd: string,
  opts: {
    limit?: number;
    issues?: number[];
    track?: ScopedTrack;
    skipSemSinal?: boolean;
    incluirEngavetadas?: boolean;
    /** #10901 — repo varrido (`owner/name`, já validado contra a
     * allowlist). Ausente = o repo default. */
    repo?: string;
    /** #12388 — põe `thread` (corpo + comentários) em cada candidata. */
    includeThreads?: boolean;
    /** #12388 — grava 1 JSON de thread por candidata neste diretório e põe
     * `threadFile` em cada candidata. Mantém o stdout enxuto. */
    dumpThreadsDir?: string;
    /** #16606 — sessão que roda o scan; a claim dela não conta como "outra".
     * Ausente = toda claim ativa é de outra sessão. */
    sessionId?: string;
    /** Injetável só pra teste (validade da claim). */
    now?: number;
    /** Injetável só pra teste — ver `GhRunFn`. */
    runGh?: GhRunFn;
  } = {},
): DesbloqueioScanReportWithRefs & {
  repo?: string;
  threadsDir?: string;
  autorSemVinculo: AutorSemVinculoItem[];
  /** #17340: registro de sessões ilegível; `reivindicadas` só viu o GitHub. */
  registroNaoConferido?: string;
} {
  const limit = opts.limit ?? 500;
  const baseRunGh = opts.runGh ?? spawnGhSync;
  // #10901: toda chamada `gh` escopada no repo varrido com `-R` (no default
  // também — sem ele o `gh` resolveria pelo cwd).
  const scanRepo = opts.repo ?? DEFAULT_ISSUE_REPO;
  const runGh: GhRunFn = (args, cwd, timeoutMs) => baseRunGh([...args, "-R", scanRepo], cwd, timeoutMs);
  const listed = fetchOpenIssues(cwd, limit, opts.issues ?? null, runGh);
  // #16365: 1 chamada REST paginada (sem o `-R` do `runGh`: o repo vai no path).
  const authors = listed.length === 0 ? { authors: new Map<number, ItemAuthor>() } : fetchOpenItemAuthors(scanRepo, (a, timeoutMs) => baseRunGh(a, cwd, timeoutMs));
  if ("error" in authors) throw new Error(authors.error);
  const issues = listed.map((i) => ({ ...i, restAuthor: authors.authors.get(i.number) ?? null }));
  // `--track sem-sinal` pedindo explicitamente o bucket vence um
  // `--skip-sem-sinal` que tenha vindo junto (pedido explícito > desligamento
  // genérico); fora isso, a flag desliga o bucket.
  const includeSemSinal = opts.track === "sem-sinal" || !opts.skipSemSinal;

  // A lista de abertas é a fonte de "está aberta?" pra resolução de
  // dependência mais adiante — montada aqui, antes de qualquer filtro.
  const openNumbers = new Set(issues.map((i) => i.number));

  // Passada 1 (barata, sem gh issue view): filtra pra quem é candidata real
  // ANTES de gastar uma chamada de comentário. Ver docstring do módulo.
  //
  // As rejeitadas são guardadas em `foraDaPassada1`: `scanDesbloqueioCandidates`
  // nunca as vê (é isso que economiza a chamada de comentário), então sem
  // isto o `foraDoEscopo` do relatório vinha SEMPRE vazio pelo caminho do
  // CLI — o campo prometia "auditoria de cobertura" e entregava silêncio
  // (medido: 0 fora-de-escopo sobre 68 issues abertas). Achado por um teste
  // fim-a-fim escrito no review da PR #7711.
  const foraDaPassada1: ForaDoEscopoItem[] = [];
  const candidates = issues.filter((issue) => {
    const labels = issue.labels.map((l) => l.name);
    const escopoInfo = resolveDesbloqueioEscopo({
      labels,
      body: issue.body,
      state: issue.state,
      author: issue.restAuthor,
      incluirEngavetadas: opts.incluirEngavetadas,
    });
    const dentro =
      escopoInfo !== null &&
      !(escopoInfo.escopo === "sem-sinal" && !includeSemSinal) &&
      !(opts.track && escopoInfo.escopo !== opts.track);
    // #15309 — guarda o track mecânico junto do número, para o Passo 5.
    if (!dentro) foraDaPassada1.push(foraDoEscopoItem({ number: issue.number, labels, body: issue.body, state: issue.state, author: issue.restAuthor }));
    return dentro;
  });

  // Passada 2: só pras candidatas reais, busca a thread completa.
  const fetched = candidates.map((issue) => {
    const { comments, threadComments, ultimoComentario, raw, error } = fetchCommentsChecked(issue.number, cwd, runGh);
    return { issue, comments, threadComments, ultimoComentario, raw, error };
  });
  // #12388: a thread que as passadas 1 e 2 já leram, por número.
  const threads = new Map<number, IssueThread>(
    fetched.map(({ issue, threadComments, error }) => [
      issue.number,
      { body: issue.body, comments: error ? null : threadComments },
    ]),
  );

  // Passada 3 (#7707/#16350): resolve as dependências do corpo e dos
  // bloqueios da thread completa, com o mesmo cache e relatório de falhas.
  const deps: number[] = [];
  for (const { issue, comments, error } of fetched) {
    if (error) continue;
    deps.push(...parseDependsOn(issue.body, issue.number));
    const bloco = latestExecutionBlockFor(comments);
    if (bloco?.condicao.tipo === "depends_on") deps.push(bloco.condicao.issue);
  }
  const dependencyClosedAt = new Map<number, string>();
  const dependencyStates = resolveDependencyStates(deps, openNumbers, cwd, runGh, dependencyClosedAt);

  // #16606 — claim de sessão que o lifecycle mostra encerrada não conta (#13172).
  const endedSessions = endedSessionsFromLifecycle(readSessionLifecycleEvents(cwd));
  // #17340 — a claim que só existe no registro de sessões também conta.
  const registroNaoConferido = sessionsRegistryUnverifiableReason(cwd);
  if (registroNaoConferido !== null) console.error(`[desbloqueia-scan] ${registroNaoConferido}`);
  const sessions = listActiveSessions(cwd, opts.now ?? Date.now());
  const claimDeOutra = (issueNumber: number, raw: unknown[]): ClaimDeOutraSessao | null => {
    const own = opts.sessionId ?? "";
    const github = assessGithubClaims(raw, { excludeSessionId: own, now: opts.now, endedSessions })?.claimedByOther;
    if (github) return github;
    const target = isDefaultIssueRepo(scanRepo) ? issueNumber : { repo: scanRepo, number: issueNumber };
    const holder = claimHoldersFrom(sessions, target).find((h) => h.sessionId !== own);
    return holder ? { kind: holder.kind, sessionId: holder.sessionId, host: holder.machineTag, fonte: "registro" } : null;
  };

  const inputs: DesbloqueioIssueInput[] = fetched.map(({ issue, comments, ultimoComentario, raw, error }) => {
    const bloco = error ? null : latestExecutionBlockFor(comments);
    const depIssue = bloco?.condicao.tipo === "depends_on" ? bloco.condicao.issue : null;
    // #17737 — a timeline só é lida com comentário marcado no fim de uma possível revisão.
    const conteudo = ultimoComentarioComConteudo(raw);
    const fechadas = [...parseDependsOn(issue.body, issue.number), ...(depIssue === null ? [] : [depIssue])]
      .map((n) => dependencyClosedAt.get(n))
      .filter((d): d is string => d !== undefined)
      .sort();
    return {
      number: issue.number,
      title: issue.title,
      labels: issue.labels.map((l) => l.name),
      body: issue.body,
      state: issue.state,
      author: issue.restAuthor,
      updatedAt: issue.updatedAt,
      comments,
      semTrabalhoDepois: conteudo.pulou
        ? {
            timeline: podeSerRevisao(conteudo.ultimoComentario)
              ? fetchTimeline(issue.number, scanRepo, cwd, baseRunGh)
              : null,
          }
        : null,
      dependenciaFechadaEm: fechadas.at(-1) ?? null,
      commentsFetchError: error,
      bodyDependencyStates: dependencyStates,
      dependencyState: depIssue === null ? null : (dependencyStates.get(depIssue) ?? "missing"),
      incluirEngavetadas: opts.incluirEngavetadas,
      ultimoComentario: conteudo.pulou ? conteudo.ultimoComentario : ultimoComentario,
      claimDeOutraSessao: claimDeOutra(issue.number, raw),
    };
  });

  // #7711 review (silent-failure-hunter): sem isto, uma rodada com `gh` sem
  // rede resolve TODAS as dependências pra `missing`, toda issue cai em
  // `bloqueio-confirmado` — indistinguível de "dependência genuinamente
  // aberta" — e o único sinal é uma linha em stderr, que desaparece pra quem
  // redireciona stdout (`> report.json`, uso comum em automação). A falha
  // sistêmica virava "nada mudou" no relatório. `fetchCommentsChecked` já
  // fazia certo (propaga pro grupo `erroLeitura`); esta era a assimetria.
  const dependenciasNaoResolvidas = [...dependencyStates.entries()]
    .filter(([, estado]) => estado === "missing")
    .map(([n]) => n);

  // #12388: `--dump-threads` grava uma thread por candidata (com `ref` e
  // título, pra o arquivo se ler sozinho). Falha de escrita lança — um
  // `threadFile` apontando pra arquivo que não existe faria o coordenador
  // concluir "thread vazia".
  let files: Map<number, string> | null = null;
  let threadsDir: string | undefined;
  if (opts.dumpThreadsDir) {
    threadsDir = resolve(cwd, opts.dumpThreadsDir);
    mkdirSync(threadsDir, { recursive: true });
    files = new Map();
    for (const { issue } of fetched) {
      files.set(issue.number, writeThread(threadsDir, scanRepo, issue, threads.get(issue.number)!));
    }
    // #17055: issue pedida por `--issues` que caiu fora do escopo também ganha
    // thread (o apply exige o `threadFile`). Corpo de autor sem vínculo fica de fora.
    if (opts.issues) {
      const read = new Set(fetched.map(({ issue }) => issue.number));
      for (const issue of issues) {
        if (read.has(issue.number)) continue;
        const { threadComments, error } = fetchCommentsChecked(issue.number, cwd, runGh);
        const fora = foraDaPassada1.find((f) => f.number === issue.number);
        files.set(
          issue.number,
          writeThread(threadsDir, scanRepo, issue, {
            body: fora?.matched === "author:sem-vinculo" ? null : issue.body,
            comments: error ? null : threadComments,
          }),
        );
      }
    }
  }

  const report = attachThreads(withIssueRefs(scanDesbloqueioCandidates(inputs), scanRepo), threads, {
    inline: opts.includeThreads === true,
    files,
  });
  return {
    // #10901: só fora do default, pra o JSON de sempre não mudar de forma.
    ...(scanRepo === DEFAULT_ISSUE_REPO ? {} : { repo: scanRepo }),
    ...(threadsDir ? { threadsDir } : {}),
    ...(registroNaoConferido === null ? {} : { registroNaoConferido }),
    ...report,
    autorSemVinculo: foraDaPassada1
      .filter((f) => f.matched === "author:sem-vinculo")
      .map((f) => ({
        number: f.number,
        ref: formatIssueRef({ repo: scanRepo, number: f.number }),
        destrava: `um colaborador aplicar a label ${AUTHOR_ACCEPTED_LABEL} (responder pergunta não destrava)`,
      })),
    // Une o que a passada 1 rejeitou com o que o miolo rejeitou. Os dois
    // conjuntos são disjuntos por construção (o miolo só vê o que passou),
    // mas somar é o que faz `foraDoEscopo` significar de fato "toda issue
    // varrida que não é candidata".
    foraDoEscopo: [...foraDaPassada1.map((f) => f.number), ...report.foraDoEscopo].sort((a, b) => a - b),
    // #15309 — mesmo conjunto e mesma ordem de `foraDoEscopo`, com track.
    foraDoEscopoTracks: [
      ...foraDaPassada1.map((f) => ({ ...f, ref: formatIssueRef({ repo: scanRepo, number: f.number }) })),
      ...report.foraDoEscopoTracks,
    ]
      .map((f) => {
        const threadFile = opts.issues ? files?.get(f.number) : undefined;
        return threadFile ? { ...f, threadFile } : f;
      })
      .sort((a, b) => a.number - b.number),
    dependenciasNaoResolvidas,
  };
}

function parseIssuesArg(raw: string): number[] {
  return raw.split(",").map((token) => {
    const trimmed = token.trim();
    const n = Number(trimmed);
    if (!Number.isFinite(n)) {
      throw new Error(`--issues: "${trimmed}" não é um número de issue válido (esperado lista separada por vírgula, ex: 123,456)`);
    }
    return n;
  });
}

function parseTrackArg(raw: string): ScopedTrack {
  if ((SCOPED_TRACKS as readonly string[]).includes(raw)) return raw as ScopedTrack;
  throw new Error(`--track deve ser um de: ${SCOPED_TRACKS.join(", ")} (recebido "${raw}")`);
}

async function main() {
  const { values, flags } = parseArgs(process.argv.slice(2));
  const limit = values.limit ? Number(values.limit) : undefined;
  const issues = values.issues ? parseIssuesArg(values.issues) : undefined;
  const track = values.track ? parseTrackArg(values.track) : undefined;
  // `parseArgs` põe flag booleana em `flags` e `--k=v` em `values` — aceitar
  // as duas formas (`--skip-sem-sinal` e `--skip-sem-sinal=true`) evita o
  // silêncio de uma flag digitada com `=` e simplesmente ignorada.
  const skipSemSinal = flags.has("skip-sem-sinal") || values["skip-sem-sinal"] === "true";
  const incluirEngavetadas = flags.has("incluir-engavetadas") || values["incluir-engavetadas"] === "true";
  // #10901: `--repo` validado contra `issue_repos` (pela raiz deste checkout,
  // nunca pelo cwd); fora da allowlist/ilegível lança — nunca cai no default.
  const repoFlag = resolveRepoFlag(values, flags, ISSUE_REPOS_CONFIG_ROOT);
  if ("error" in repoFlag) throw new Error(`[desbloqueia-scan] ${repoFlag.error}`);
  const includeThreads = flags.has("include-threads") || values["include-threads"] === "true";
  // `--dump-threads` sem valor cai em `flags`: lançar, em vez de rodar sem
  // gravar nada e deixar o coordenador sem as threads que pediu.
  if (flags.has("dump-threads") || values["dump-threads"] === "") {
    throw new Error("[desbloqueia-scan] --dump-threads exige um diretório (ex: --dump-threads /tmp/desbloqueia-threads)");
  }

  const report = runDesbloqueioScan(process.cwd(), {
    limit,
    issues,
    track,
    skipSemSinal,
    incluirEngavetadas,
    repo: repoFlag.repo,
    includeThreads,
    dumpThreadsDir: values["dump-threads"],
    sessionId: values["session-id"] || process.env.CLAUDE_CODE_SESSION_ID,
  });
  console.log(JSON.stringify(report, null, 2));
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
