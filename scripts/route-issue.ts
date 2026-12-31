#!/usr/bin/env -S npx tsx
/**
 * scripts/route-issue.ts (#5969 Fase 1 — "Verbo único de roteamento")
 *
 * Uma chamada, um veredito. Substitui a instrução em prosa espalhada pelas
 * SKILLs ("aplicar label X + comentar Y") — cada julgamento feito sem o
 * passo extra de `gh issue edit --add-label` deixava a issue classificada
 * errado, silenciosamente (RC1 da #5969: 17 issues corretivas em 8 dias,
 * todas o mesmo sintoma por vazamentos diferentes desse write-path frágil).
 *
 * ## O que faz, numa chamada:
 *
 *   1. Aplica e remove o conjunto certo de labels pro veredito pedido
 *      (`planRouteLabels`/`diffRouteLabelPlan` em `scripts/lib/issue-route.ts`
 *      — mapeamento derivado dos MESMOS literais que `classifyExecTrack`
 *      usa, nunca uma lista redigitada à mão).
 *   2. Sincroniza (ou remove) o marcador `aguardando-ate:` no corpo — só
 *      `--track agendada` grava um marcador (exige `--until`); qualquer
 *      outro `--track` REMOVE um marcador pré-existente (idempotente,
 *      no-op se ausente) — sem isso, uma issue que já foi `agendada` e agora
 *      está sendo roteada pra `develop` continuaria classificando `agendada`
 *      em `classifyExecTrack` (marcador vence sobre `develop` na ordem de
 *      precedência), fazendo o passo 4 (validação) falhar sempre.
 *   3. Comenta na issue com dedup — o corpo do comentário carrega um
 *      marcador `<!-- route-issue: track=X -->`; se um comentário
 *      IDÊNTICO (mesmo track + mesma razão) já existe, pula (evita spam ao
 *      re-rodar `route-issue.ts` idempotentemente com o mesmo veredito).
 *   4. Valida: re-busca o estado da issue PÓS-escrita e roda
 *      `classifyExecTrack` de novo. Se o veredito resultante não bater com
 *      `--track`, falha ruidosamente (`process.exitCode = 1` + mensagem
 *      explicando o que foi escrito e o que `classifyExecTrack` devolveu) —
 *      nunca sai em silêncio achando que funcionou.
 *
 * ## Uso
 *
 *   npx tsx scripts/route-issue.ts --issue 1234 --track develop \
 *     --reason "exige a máquina Windows (Chrome logado)"
 *
 *   npx tsx scripts/route-issue.ts --issue 1234 --track agendada \
 *     --until 2026-09-01 --reason "aguardando resposta da Beehiiv"
 *
 * Argv quebrado (flag desconhecida, argumento solto, flag de valor sem valor
 * ou com valor que começa com `-`) sai 1 antes de qualquer chamada ao `gh`;
 * `--help` sai 0 com o uso (#12528, `CLI_SPEC` abaixo). Um texto de
 * `--reason`/`--body` que comece com `-` precisa de outra redação.
 *
 * `--reason` é **obrigatório** pra `--track bloqueada` e `--track agendada`
 * (#7270/#7288 — bloqueio/agendamento sem motivo registrado é o padrão que
 * as duas issues corrigiram); opcional pros demais tracks. `--until` só é
 * aceito (e exigido) com `--track agendada`, e opcional com `fora-de-rodada`
 * que aplica `on-hold` (#17903).
 *
 * `--until AAAA-MM-DD` é um dia do calendário de Brasília (America/Sao_Paulo,
 * #10947): a issue volta à fila à meia-noite BRT desse dia. Às 22:30 BRT de
 * 22/10, `--until 2026-10-23` agenda pra "amanhã cedo" (antes do #10947 a
 * data era UTC e já tinha começado). Data que já começou em BRT é recusada.
 *
 * ## `--track bloqueada` grava o marcador `bloqueio-execucao` (#7270)
 *
 * Toda vez que `--track bloqueada` roteia com sucesso, o comentário
 * embute automaticamente `formatExecutionBlockMarker` (`scripts/lib/
 * issue-decisions.ts`) — motivo (`--reason`) + condição de desbloqueio.
 * Duas formas de condição:
 *
 *   - `--depends-on N` — a issue só desbloqueia quando #N fechar. Exige que
 *     o marcador `<!-- depends-on: #N -->` (#7137) já esteja no CORPO da
 *     issue; aplica a label `dependencia-aberta` (não a genérica
 *     `bloqueio-execucao`) a menos que `--motivo` diga outra coisa.
 *   - sem `--depends-on` — condição `externo` (texto de `--reason`), o
 *     único caso que exige revisão humana periódica (ver
 *     `scripts/route-marker-staleness-alarm.ts`).
 *
 * `--sessao {continuo|overnight|develop}` grava em `ExecutionBlock.sessao`
 * (metadado informativo; default `"overnight"` quando omitido).
 *
 * ## `--track bloqueada` por outra máquina avisa (#16246)
 *
 * Trabalho em Neo, Zen ou Mac é `develop`, com a máquina na razão. A label
 * `windows` cobre Neo e Zen (ambos Windows); o Mac usa `develop-track`, que é
 * o que `--track develop` aplica. Não há label por máquina. Razão de
 * `bloqueada` que só aponta outra máquina roteia mesmo assim, com `warning`
 * no resultado e no stderr (`detectOtherMachineOnlyBlock`).
 *
 * ## `--track agendada` recusa razão que não é data (#7288 Parte A)
 *
 * `--reason` é validado contra 4 padrões de "isto não é uma data" (citação
 * de dependência, resposta pendente do editor (#17123), gatilho condicional,
 * tamanho de escopo — ver `scripts/lib/route-reason-guard.ts`); recusa
 * nomeando o mecanismo certo.
 * `--force` bypassa só essa checagem de padrão (nunca o motivo em branco).
 *
 * ## `--track develop` recusa resíduo de execução ao vivo (#15308)
 *
 * Razão que descreve "falta rodar ao vivo" (execução/publicação/envio
 * real, primeira execução) é recusada para `develop` com a sugestão de
 * `--track agendada --until {data do próximo evento}`: o resíduo espera um
 * evento, não uma sessão (`detectLiveExecutionResidue`). `--force` bypassa,
 * para o resíduo que exige de fato o editor presente numa sessão.
 *
 * ## `fora-de-rodada` com `on-hold` grava `Vencimento:` (#17903)
 *
 * Quando o roteamento aplica `on-hold`, o corpo ganha a linha que o
 * `on-hold-vencimento-alarm.ts` lê: `Vencimento: AAAA-MM-DD` com `--until`,
 * senão `Vencimento: sem data` (linha já existente fica como está). Falha ao
 * gravar não desfaz o roteamento: sai `warning`.
 *
 * ## `--motivo` (#6197 item 2 — label específica vs genérica)
 *
 * `--motivo` substitui a label genérica do veredito pela mais específica.
 * Ex.: `--track bloqueada --motivo conta-de-terceiro` adiciona
 * `external-blocker` (não `bloqueio-execucao`). Sem `--motivo`, o verbo
 * auto-deriva uma label específica se a issue já a carregar (3b) e só então
 * recorre ao default genérico de `TRACK_ADD_LABEL`.
 *
 * Valores válidos (fonte: `MOTIVO_LABEL` em `issue-route.ts`):
 *
 *   --track bloqueada:     conta-de-terceiro (qualquer plataforma ou conta de
 *                          terceiro: `external-blocker`), beehiiv (só a
 *                          Beehiiv: label `beehiiv`), kit, execucao,
 *                          not-this-week, next-month (#6272 — as duas
 *                          últimas gravam automaticamente um marcador
 *                          `aguardando-ate:` D+7/D+30, ver docstring de
 *                          `VAGUE_DEFERRAL_AUTO_DEFER_DAYS` em `issue-route.ts`)
 *
 * `--motivo plataforma` foi aposentado (#15657): aplicava `beehiiv` a qualquer
 * plataforma. Hoje é recusado com a mensagem que aponta `beehiiv` ou
 * `conta-de-terceiro` (`RETIRED_MOTIVOS` em `issue-route.ts`).
 *   --track develop:        claude-dir (#11255 — fix escreve em `.claude/`,
 *                          negado no overnight agendado; sem --motivo,
 *                          aplica `develop-track`)
 *   --track epica:          epica (default sem --motivo — ver `TRACK_ADD_LABEL`)
 *   --track fora-de-rodada: sem-direcao, decisao, alarme-estado
 *   --track overnight:     alarme-evento, alarme-acao (#16116 — alarme cujo
 *                          conserto é código: aplica `alarm-acao`)
 *
 * `--track fora-de-rodada` sem `--motivo` aplica `on-hold`, que engaveta a
 * issue. Desde o #15632 isso é recusado quando a issue tem a label `alarm`
 * ou `alarm-evento`, ou quando a `--reason` pede para mantê-la ativa: alarme
 * de estado vai com `--motivo alarme-estado` (aplica `alarm`, sem
 * engavetar). `--force` sobrepõe, para engavetar de propósito
 * (`detectAlarmShelving`, `scripts/lib/route-reason-guard.ts`).
 *
 * ## 3b — preservação de label específica (#6197)
 *
 * Roteando pra `bloqueada` sem `--motivo`, se a issue já carrega uma label
 * de `BLOCKED_LABELS` (ex: `external-blocker`), ela é PRESERVADA em vez
 * de ser substituída por `bloqueio-execucao`.
 *
 * ## Issue de outro repo (#10618, fatia 2)
 *
 * `--issue owner/repo#N` (ex.: `--issue vjpixel/diaria-design#21`) roteia a
 * issue daquele repo. Todo `gh issue view/edit/comment` recebe `-R
 * owner/repo` — inclusive o `--issue N` do diaria-studio, que leva `-R
 * vjpixel/diaria-studio` em vez de depender do cwd. Só repos de
 * `platform.config.json → issue_repos`; fora da allowlist é erro.
 * As labels de track/motivo precisam existir no repo de destino (o
 * `gh issue edit --add-label` falha alto se não existirem — nunca cria).
 * `--depends-on` ainda não aceita issue de OUTRO repo (dependência entre
 * repos não é sintaxe do marcador; `reconcile-issue-dependencies.ts
 * --repos all` reconcilia cada repo à parte desde o #10901).
 *
 * ## Proteção de staleness (#11301)
 *
 * `--triaged-at ISO` informa quando a thread foi lida para decidir o track.
 * A base deve vir da releitura da thread, nunca do início da sessão.
 * Um marcador confiável posterior com track
 * diferente (ou decisão sem track ainda não relida) recusa TODAS as escritas.
 * Sem base temporal conhecida, mudar um track com histórico também exige releitura. `--override-newer "motivo"`
 * permite sobreposição deliberada e registra o motivo no comentário.
 * `--force` não dispensa esta proteção.
 *
 * ## Decisão do editor vigente (#12389)
 *
 * Com um `decisao-editor` (#5373) na thread, `--track develop` e `--track
 * fora-de-rodada` exigem que `--reason` cite a decisão ("decisão do editor
 * de 04/11 já registrada; ainda exige ...") — senão a recusa sai antes de
 * qualquer escrita, citando a resposta registrada. `--override-decision
 * "motivo"` sobrepõe e grava o motivo e a decisão no comentário. `--force`
 * e `--override-newer` não dispensam. Caso de origem: a #12104 voltou a
 * develop pedindo a decisão que o editor já tinha tomado
 * (`scripts/lib/route-reason-guard.ts`, `detectIgnoredDecision`).
 *
 * ## Decisão parcial: `--clear-decision-label` (#14557)
 *
 * `decisao-registrada` é label de proveniência (#6223): o roteamento nunca a
 * remove por padrão, e ela faz `classifyExecTrack` devolver `fora-de-rodada`.
 * Quando a decisão do editor fechou só parte do trabalho e o resto é
 * mecânico, `--track overnight|develop --clear-decision-label` remove a label
 * junto com o roteamento (o dry-run do #8230 já projeta a issue sem ela) e o
 * comentário registra a remoção. Os guards de decisão vigente (#12389) e de
 * staleness (#11301) continuam valendo. Com outro track, a flag é erro.
 *
 * ## Destravamento recente (#12545)
 *
 * `--track bloqueada` é recusado quando o roteamento confiável mais recente é
 * de outro track, tem menos de 24 h e registra um destravamento (vocabulário
 * de destravamento nele ou num comentário confiável até 30 min antes, ou a
 * issue saindo de um `bloqueada` anterior), e a `--reason` não o cita.
 * `--override-unblock "motivo"` sobrepõe e grava o motivo no comentário.
 * `--force`, `--override-newer` e `--override-decision` não dispensam. Caso
 * de origem: a #12348, destravada às 14:44Z e devolvida a bloqueada às 23:49Z
 * pela rodada que julgou pelo corpo (`detectIgnoredRecentUnblock`).
 *
 * ## Roteamento mais recente contrariado (#12744)
 *
 * Fora da janela de 24 h do #12545, `--track bloqueada` continua recusado
 * quando o roteamento confiável mais recente é de outro track e a `--reason`
 * não o cita ("roteada para overnight em 09/11, mas ..."). `--override-reroute
 * "motivo"` (ou `--override-unblock`) sobrepõe e grava o motivo no comentário.
 * Caso de origem: a #12348, roteada para overnight em 09/11 14:42Z e devolvida
 * a bloqueada em 10/11 18:46Z, 28 h depois (`detectIgnoredLatestRoute`). Na
 * mesma issue, o guard de decisão do #12389 passou a cobrir também `--motivo
 * trade-off` (caso #12737: decisão às 00:11, trade-off-real às 00:17).
 *
 * ## Claim de sessão de outro track é solta junto (#13605)
 *
 * Depois de um roteamento validado, o verbo solta a claim ativa da PRÓPRIA
 * sessão que roteia (`--session-id`, injetado pelo hook
 * `inject-session-id.mjs`) quando o kind dela não pertence ao track de
 * destino (`overnight` mantém `overnight` e `continuo`; `develop` mantém
 * `develop` e `interactive`; os demais tracks soltam todas): marcador de
 * release no GitHub (`diaria-claim-release`, o mesmo do
 * `check-pre-dispatch-claim.ts --release`) e `unclaim` no registro desta
 * máquina. Caso de origem: o overnight roteou três issues para develop e a
 * claim dele travou a sessão develop por até 24h. Claim de OUTRA sessão viva
 * nunca é solta (#13671): o overnight que triava uma issue soltava a claim da
 * `/diaria-develop` que a implementava, e o dispatch saía duplicado. Sem
 * `--session-id`, nada é solto. Resultado em `claimRelease`; falha ali não
 * muda `ok`. Depois disso, um `unclaim-issue` da mesma issue pela sessão que
 * roteou devolve `no-op-not-claimed`, o esperado. `--keep-claim` desliga o
 * passo.
 *
 * ## `--for-create` (#6205 — declarar o track NA CRIAÇÃO da issue)
 *
 * Modo alternativo, sem nenhuma chamada `gh`: a issue ainda não existe, não
 * há estado anterior pra ler/diffar/validar. Devolve só `{ labels, body }`
 * — o CALLER usa em `gh issue create --label {labels} --body {body} ...`
 * (título e o resto do corpo continuam por conta do caller; `body` aqui só
 * carrega o marcador `aguardando-ate:` quando `--track agendada`).
 *
 *   npx tsx scripts/route-issue.ts --for-create --track develop \
 *     --motivo conta-de-terceiro
 *   # { "ok": true, "labels": ["external-blocker"], "body": "" }
 *
 *   npx tsx scripts/route-issue.ts --for-create --track agendada \
 *     --until 2026-09-01 --body "corpo original da issue"
 *   # { "ok": true, "labels": [], "body": "<!-- aguardando-ate: 2026-09-01 -->\n\ncorpo original da issue" }
 *
 * Sem sinal conhecido do track na criação, não chamar `--for-create` —
 * a issue nasce sem nenhuma label de track (default `overnight` implícito
 * de `classifyExecTrack`), e o SKILL.md que criou a issue deve deixar isso
 * "·sem sinal" explícito no comentário/corpo em vez de fingir que sabia.
 */
import { isGhNoResponse, spawnGhSync, type GhSpawnResult } from "./lib/shared/gh-run.ts";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_ISSUE_REPO, isDefaultIssueRepo, loadIssueRepos, normalizeRepoSlug, parseIssueRef } from "./lib/issue-repos.ts";
import { applyCliAction, type CliSpec, expandFileArgs, isMainModule } from "./lib/cli-args.ts";
import {
  applyRouteLabelPlan,
  autoMotivoForTrack,
  diffRouteLabelPlan,
  formatRouteIssueMarker,
  formatRouteOrigemMarker,
  ROUTE_ORIGENS,
  type RouteOrigem,
  labelsForNewIssue,
  motivoValidationError,
  planRouteLabels,
  parseRouteIssueMarkerAtStart,
  ROUTE_TRACKS,
  VAGUE_DEFERRAL_AUTO_DEFER_DAYS,
  type RouteMotivo,
  type RouteTrack,
} from "./lib/issue-route.ts";
import {
  classifyExecTrack,
  classifyExecTrackWithRule,
  WAIT_UNTIL_TIMEZONE,
  waitUntilDayStartMs,
  waitUntilYmdAt,
} from "./lib/issue-exec-track.ts";
import {
  clearWaitUntilMarkerOnIssue,
  computeWaitUntilMarkerDate,
  editIssueBody,
  removeWaitUntilMarker,
  syncWaitUntilMarkerOnIssue,
  upsertWaitUntilMarker,
} from "./lib/wait-until-sync.ts";
import { formatExecutionBlockMarker, latestDecisionFor, type SessionKind } from "./lib/issue-decisions.ts";
import { isTrustedCommentAuthor } from "./lib/trusted-comment-author.ts";
import { parseDependsOn } from "./lib/issue-depends-on.ts";
import { upsertVencimentoLine } from "./lib/on-hold-vencimento-alarm.ts";
import {
  detectAlarmShelving,
  detectIgnoredDecision,
  detectIgnoredLatestRoute,
  detectIgnoredRecentUnblock,
  detectLiveExecutionResidue,
  detectNonDateReason,
  detectOtherMachineOnlyBlock,
  type NonDateReasonFinding,
} from "./lib/route-reason-guard.ts";
import {
  assessGithubClaims,
  endedSessionsFromLifecycle,
  formatReleaseComment,
} from "./lib/github-claim-marker.ts";
import {
  listActiveSessions,
  machineTag,
  readSessionLifecycleEvents,
  unclaimIssues,
  type ClaimIssueTarget,
  type SessionKind as RegistrySessionKind,
} from "./lib/session-registry.ts";
import { claimsToReleaseOnRoute, shouldReleaseClaimOnRoute, type RouteClaimReleaseEntry } from "./lib/route-claim-release.ts";

export type GhRunFn = (args: string[], cwd: string) => GhSpawnResult;

/** #14557 — label de proveniência (#6223) que `--clear-decision-label` remove. */
export const DECISION_PROVENIENCE_LABEL = "decisao-registrada";

export interface RouteIssueOptions {
  issue: number;
  /** #10618 — repo da issue (`owner/name`). Ausente = diaria-studio (o
   * significado de sempre). Outro repo faz todo `gh issue ...` levar `-R`. */
  repo?: string;
  track: RouteTrack;
  /** Obrigatório para `track === "bloqueada"` e `track === "agendada"` desde
   * #7270/#7288 — ver docstring de `routeIssue`. Continua opcional pros
   * demais tracks (comportamento pré-existente). */
  reason?: string;
  /** `--motivo` estruturado (#6197 item 2) — seleciona a label específica
   * do veredito em vez da genérica. Opcional; quando ausente, `routeIssue`
   * tenta auto-derivar de labels já presentes (#6197 item 3b) e só então
   * recorre ao default genérico de `TRACK_ADD_LABEL`. */
  motivo?: RouteMotivo;
  /** ISO date/datetime (`AAAA-MM-DD` ou `AAAA-MM-DDTHH:mm:ssZ`) — só válido
   * (e obrigatório) com `track === "agendada"`. */
  until?: string;
  /** #7270 — só válido com `track === "bloqueada"`. Número da issue da qual
   * ESTA depende — declara `condicao: {tipo: "depends_on"}` no marcador
   * `bloqueio-execucao` embutido no comentário. Exige que o marcador
   * `<!-- depends-on: #N -->` (#7137) já exista no CORPO da issue — este
   * verbo não o escreve, só valida a presença (o marcador é a fonte que
   * `scripts/reconcile-issue-dependencies.ts` consulta pra desarmar
   * sozinho; duplicar essa escrita aqui criaria 2 pontos de verdade). Sem
   * `--depends-on`, a condição gravada é `externo` (ver docstring abaixo). */
  dependsOn?: number;
  /** Qual sessão está roteando — grava em `ExecutionBlock.sessao` quando
   * `track === "bloqueada"`. Opcional; default `"overnight"` quando ausente
   * (metadado informativo pro alarme de revisão periódica — nunca afeta
   * classificação, só atribuição em relatório). */
  sessao?: SessionKind;
  /** #7288 Parte A — escape hatch pro falso positivo do detector de padrão
   * não-data em `--track agendada --reason`. NÃO dispensa `--reason`
   * (motivo vazio continua recusado incondicionalmente) — só bypassa a
   * recusa por PADRÃO de texto (fatia de escopo, dependência, gatilho
   * condicional). Também sobrepõe a recusa do #15632 (`fora-de-rodada` sem
   * `--motivo` em issue de alarme), para engavetar com `on-hold` de propósito. */
  force?: boolean;
  /** #11301 — instante da leitura que fundamentou o veredito. */
  triagedAt?: string;
  /** Sobreposição deliberada, com motivo próprio registrado na thread. */
  overrideNewer?: string;
  /** #12389 — rotear para `develop`/`fora-de-rodada` apesar de um
   * `decisao-editor` vigente que a razão não cita. Motivo obrigatório,
   * registrado no comentário junto com a decisão sobreposta. */
  overrideDecision?: string;
  /** #12545 — rotear para `bloqueada` apesar de um destravamento de menos de
   * 24 h que a razão não cita. Motivo obrigatório, registrado no comentário. */
  overrideUnblock?: string;
  /** #12744 — rotear para `bloqueada` contrariando o roteamento mais recente
   * (de outro track) que a razão não cita. Motivo obrigatório, registrado no
   * comentário. `overrideUnblock` também dispensa este guard. */
  overrideReroute?: string;
  /** #13605 — não soltar a claim da própria sessão depois do roteamento
   * (default: solta, ver `scripts/lib/route-claim-release.ts`). */
  keepClaim?: boolean;
  /** #16605 — sessão de origem, gravada no comentário. O scan do
   * `/diaria-desbloqueia` só trata como revisão a rota com origem própria. */
  origem?: RouteOrigem;
  /** #16968 — marcador oculto no fim do comentário, para o chamador reconhecer
   * a própria rota. Entra no dedup: trailer diferente gera comentário novo. */
  commentTrailer?: string;
  /** #14557 — remover `decisao-registrada` ao rotear para `overnight`/
   * `develop`. Caso de origem: decisão do editor que fechou só parte do
   * trabalho, com o resto mecânico; a label de proveniência (#6223, nunca
   * removida por padrão) fazia o dry-run do #8230 recusar o roteamento.
   * Só aceita com esses dois tracks — nos demais é erro de uso. */
  clearDecisionLabel?: boolean;
  /** #13671 — sessão que roteia (`--session-id`, injetado pelo hook). Só a
   * claim desta sessão é solta; ausente, nenhuma claim é solta. */
  sessionId?: string;
  /** #13605 — registro de sessões injetável (teste). Default: o
   * `session-registry` de `cwd`. */
  claimRegistry?: ClaimRegistryPort;
  /** #13605 — fins de sessão do log de lifecycle (`sessionId` → ISO).
   * Default: lê `data/session-lifecycle.jsonl` de `cwd` (fail-soft). */
  endedSessions?: () => ReadonlyMap<string, string>;
  cwd: string;
  ghRun?: GhRunFn;
  /** Injetável pra teste; default `new Date()`. Usado só na validação final
   * (passo 4) contra `classifyExecTrack`. */
  now?: Date;
}

export type CommentAction = "posted" | "deduped" | "failed" | "skipped";
export type MarkerAction = "inserted" | "updated" | "removed" | "noop" | "failed" | "skipped";

export interface RouteIssueResult {
  ok: boolean;
  labelsAdded: string[];
  labelsRemoved: string[];
  markerAction: MarkerAction;
  commentAction: CommentAction;
  validated: boolean;
  resolvedTrack?: RouteTrack | "fora-de-rodada" | "overnight" | "bloqueada" | "develop" | "agendada";
  /** #10976 — `true` quando a issue estava FECHADA: labels/marcador foram
   * aplicados e `resolvedTrack` é o veredito pelas labels (o que a issue
   * teria se reaberta); o track efetivo dela segue `fora-de-rodada`.
   * Reflete o estado ANTERIOR à chamada: o verbo nunca fecha nem reabre
   * issue (#11614 — `issueClosed: true` após `--motivo sem-direcao` na
   * #11560 era a issue já fechada pelo `Closes` de uma PR mergeada). */
  issueClosed?: boolean;
  /** #13605/#13671 — claim da própria sessão solta depois do roteamento
   * (GitHub e registro). Ausente quando não havia nada a soltar. Falha aqui
   * não muda `ok`: o roteamento já valeu; a entrada sai com `ok: false`. */
  claimRelease?: RouteClaimReleaseEntry[];
  /** #16246 — aviso que não recusa o roteamento (hoje: `bloqueada` cuja razão
   * só aponta outra máquina). O CLI repete no stderr. */
  warning?: string;
  error?: string;
}

/** #13605 — o que `routeIssue` precisa do `session-registry` para soltar a
 * claim local. Injetável para teste. */
export interface ClaimRegistryPort {
  /** `machineTag` desta máquina: registro de outra máquina nunca é reescrito
   * daqui (chega por sync; reescrever geraria cópia de conflito). */
  localTag: string;
  /** Sessões ativas que seguram a issue (`N` ou `owner/repo#N`). */
  holders(target: ClaimIssueTarget): Array<{ kind: string; sessionId: string; machineTag: string }>;
  unclaim(kind: string, sessionId: string, target: ClaimIssueTarget, tag: string): { ok: boolean; reason: string };
}

/** Sessões de `listActiveSessions` que seguram `target` (claim vencida já sai
 * de `claimed_issues_effective`). Compartilhado com o `desbloqueia-scan.ts`. */
export function claimHoldersFrom(
  sessions: ReturnType<typeof listActiveSessions>,
  target: ClaimIssueTarget,
): ReturnType<ClaimRegistryPort["holders"]> {
  return sessions
    .filter((s) =>
      typeof target === "number"
        ? s.claimed_issues_effective.includes(target)
        : (s.claimed_foreign_issues_effective ?? []).includes(`${target.repo}#${target.number}`),
    )
    .map((s) => ({ kind: s.kind, sessionId: s.sessionId, machineTag: s.machineTag }));
}

export function defaultClaimRegistry(cwd: string): ClaimRegistryPort {
  return {
    localTag: machineTag(),
    holders: (target) => claimHoldersFrom(listActiveSessions(cwd), target),
    unclaim: (kind, sessionId, target, tag) => {
      const r = unclaimIssues(cwd, kind as RegistrySessionKind, sessionId, [target], tag).entries[0];
      return { ok: r.ok, reason: r.reason };
    },
  };
}

interface FetchedIssueState {
  labels: string[];
  body: string;
  state: string;
  comments: string[];
  routingComments: Array<{ body: string; createdAt?: string }>;
}

function fetchIssueState(
  issue: number,
  cwd: string,
  ghRun: GhRunFn,
): { ok: true; data: FetchedIssueState } | { ok: false; error: string } {
  const res = ghRun(["issue", "view", String(issue), "--json", "labels,body,state,comments"], cwd);
  if (res.status !== 0) {
    return { ok: false, error: res.stderr.trim() || `gh issue view falhou (status ${res.status ?? "null"})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (e) {
    return { ok: false, error: `resposta de "gh issue view" não é JSON válido: ${(e as Error).message}` };
  }
  const obj = parsed as {
    labels?: Array<{ name?: string }>;
    body?: string | null;
    state?: string;
    comments?: Array<{ body?: string; createdAt?: string; authorAssociation?: string }>;
  };
  return {
    ok: true,
    data: {
      labels: (obj.labels ?? []).map((l) => l.name ?? "").filter((n) => n.length > 0),
      body: obj.body ?? "",
      state: obj.state ?? "OPEN",
      comments: (obj.comments ?? []).map((c) => c.body ?? ""),
      routingComments: (obj.comments ?? []).filter(isTrustedCommentAuthor)
        .map((c) => ({ ...c, body: c.body ?? "" })),
    },
  };
}

function buildCommentBody(
  track: RouteTrack,
  reason: string | undefined,
  autoDeferUntilYmd?: string,
  executionBlockMarker?: string,
  origem?: RouteOrigem,
): string {
  const marker = formatRouteIssueMarker(track);
  const lines = [marker, ...(origem ? [formatRouteOrigemMarker(origem)] : []), "", `Roteado para **${track}**${reason ? ` — ${reason}` : "."}`];
  // #6272 — deferimento vago (not-this-week/next-month) pareado com marcador
  // aguardando-ate: auto-computado. Registrar a data no próprio comentário
  // (não só no marcador do corpo) pra quem lê o histórico da issue não
  // precisar abrir o corpo pra saber quando ela reaparece na fila.
  if (autoDeferUntilYmd) {
    lines.push(
      "",
      `Marcador \`aguardando-ate: ${autoDeferUntilYmd}\` gravado automaticamente — a issue reaparece na fila nessa data sem ação manual (#6272).`,
    );
  }
  // #7270 — `track === "bloqueada"` embute o marcador `bloqueio-execucao`
  // NO MESMO comentário, em vez de depender de uma sessão lembrar de
  // postá-lo como passo SEPARADO (era exatamente esse 2º passo manual que
  // 9 de 12 bloqueadas nunca receberam). Uma única chamada a `routeIssue`
  // agora produz os dois marcadores — não há mais um caminho de escrita que
  // aplique a label sem o motivo/condição de desbloqueio.
  if (executionBlockMarker) {
    lines.push("", executionBlockMarker);
  }
  return lines.join("\n");
}

/** #14557 — também usada pela validação de plano do `desbloqueia-apply` (#18029). */
export function clearDecisionLabelError(track: RouteTrack, clearDecisionLabel: boolean | undefined): string | null {
  if (!clearDecisionLabel || track === "overnight" || track === "develop") return null;
  return `--clear-decision-label só é aceito com --track overnight ou develop (recebido --track ${track}) (#14557).`;
}

/**
 * Ponto de entrada programático (o CLI abaixo é uma casca fina em cima
 * disto) — separado pra ser testável sem `spawnSync`/rede real, mesmo
 * padrão de dependency injection já usado por `scripts/lib/alarm-issues.ts`
 * e `scripts/lib/wait-until-sync.ts` (`ghRun: GhRunFn` injetável, default
 * `spawnGhSync`).
 */
export function routeIssue(options: RouteIssueOptions): RouteIssueResult {
  const { issue, track, reason, until, cwd, now = new Date() } = options;
  const baseGhRun = options.ghRun ?? spawnGhSync;
  // #10618: escopa TODA chamada `gh` (view, edit, comment, e as de
  // `wait-until-sync`) com `-R owner/repo` — inclusive no repo default
  // (`vjpixel/diaria-studio`). Sem `-R` o `gh` resolveria pelo cwd: rodado de
  // um checkout do diaria-design, editaria a issue de MESMO número do repo
  // errado. Todas as chamadas daqui são `gh issue ...`, que aceitam `-R`
  // (`gh api` não aceitaria — travado por teste de contrato).
  const targetRepo = options.repo === undefined ? DEFAULT_ISSUE_REPO : normalizeRepoSlug(options.repo);
  if (!targetRepo) {
    return failResult(`repo inválido: "${options.repo}" (esperado owner/name) (#10618)`);
  }
  const foreignRepo = isDefaultIssueRepo(targetRepo) ? null : targetRepo;
  // Rótulo das mensagens: `#N` (studio, como sempre) ou `owner/repo#N`.
  const issueLabel = foreignRepo ? `${foreignRepo}#${issue}` : `#${issue}`;
  const ghRun: GhRunFn = (args, c) => baseGhRun([...args, "-R", targetRepo], c);
  if (foreignRepo && options.dependsOn !== undefined) {
    return failResult(
      `--depends-on ainda não é suportado para issue de outro repo (${foreignRepo}#${issue}) — ` +
        "a reconciliação de dependências só cobre o diaria-studio (#10618, fatia 2).",
    );
  }

  if (options.triagedAt !== undefined &&
      (!/^\d{4}-\d{2}-\d{2}T/.test(options.triagedAt) || !Number.isFinite(Date.parse(options.triagedAt)) || Date.parse(options.triagedAt) > now.getTime())) {
    return failResult("--triaged-at exige timestamp ISO válido, não futuro.");
  }
  if (options.overrideNewer !== undefined && !options.overrideNewer.trim()) {
    return failResult("--override-newer exige motivo não-vazio.");
  }
  if (options.overrideDecision !== undefined && !options.overrideDecision.trim()) {
    return failResult("--override-decision exige motivo não-vazio.");
  }
  if (options.overrideUnblock !== undefined && !options.overrideUnblock.trim()) {
    return failResult("--override-unblock exige motivo não-vazio.");
  }
  if (options.overrideReroute !== undefined && !options.overrideReroute.trim()) {
    return failResult("--override-reroute exige motivo não-vazio.");
  }

  // Validation antés da I/O: --motivo explícito, e --until só com agendada.
  const motivoError = motivoValidationError(options.motivo);
  if (motivoError) return failResult(motivoError);
  if (track === "agendada" && !until) {
    return failResult(`--track agendada exige --until AAAA-MM-DD (sem data não há como produzir esse vereditado).`);
  }
  if (track !== "agendada" && track !== "fora-de-rodada" && until) {
    return failResult(
      `--until só é aceito com --track agendada ou fora-de-rodada com on-hold (recebido --track ${track}).`,
    );
  }
  if (options.dependsOn !== undefined && track !== "bloqueada") {
    return failResult(`--depends-on só é aceito com --track bloqueada (recebido --track ${track}).`);
  }
  const clearLabelError = clearDecisionLabelError(track, options.clearDecisionLabel);
  if (clearLabelError) return failResult(clearLabelError);

  // #7270/#7288 — `--reason` passa a ser OBRIGATÓRIO pros dois vereditos que
  // ficam invisíveis pra sempre sem ele: `bloqueada` sem motivo registrado é
  // exatamente o que a auditoria do #7270 mediu (9 de 12 issues bloqueadas
  // sem NENHUM marcador); `agendada` sem razão é o que permitiu o #7288
  // acontecer sem nem precisar de um padrão de texto ruim — motivo em
  // branco já era 1 dos 11 casos medidos (#6674). Os demais tracks
  // continuam com `--reason` opcional (comportamento pré-existente).
  const reasonTrimmed = (reason ?? "").trim();
  if ((track === "bloqueada" || track === "agendada") && reasonTrimmed.length === 0) {
    return failResult(
      `--track ${track} exige --reason não-vazio — bloqueio/agendamento sem motivo registrado é o padrão que #7270/#7288 corrigiram.`,
    );
  }

  // #7288 Parte A — `--track agendada` recusa razão que na verdade descreve
  // dependência de outra issue, gatilho condicional sem data, ou tamanho de
  // escopo (os 3 padrões que a auditoria do #7288 mediu em 10 dos 11 casos
  // de "agendada" que eram estacionamento disfarçado). `--force` (escape
  // hatch) bypassa só esta checagem de PADRÃO — nunca o motivo em branco
  // acima, que não tem override possível (não há texto pra "forçar").
  if (track === "agendada" && !options.force) {
    const finding: NonDateReasonFinding | null = detectNonDateReason(reasonTrimmed);
    if (finding) {
      return failResult(
        `--track agendada recusado: ${finding.message} (categoria "${finding.category}"; use --force pra sobrepor se isto for falso positivo).`,
      );
    }
  }

  // #15308 — resíduo "falta rodar ao vivo" (código mergeado, espera o
  // próximo episódio/publicação/envio) não é fila de sessão develop: vai
  // para `agendada --until`. Mesmo escape hatch de padrão (`--force`).
  // #17135: quem espera o editor responder vai pra develop mesmo citando um
  // evento ao vivo (`agendada` recusa essa razão: a pergunta vem primeiro).
  if (track === "develop" && !options.force && detectNonDateReason(reasonTrimmed)?.category !== "resposta-do-editor") {
    const residue = detectLiveExecutionResidue(reasonTrimmed);
    if (residue) return failResult(`--track develop recusado: ${residue}.`);
  }

  // #10947 — `--until` é um dia do calendário de Brasília: o marcador desarma
  // à meia-noite BRT dessa data (`parseWaitUntil`). Data inválida ou que já
  // começou em BRT é recusada aqui, com a causa real, em vez de cair no
  // dry-run abaixo com a mensagem genérica de "outra label tem precedência".
  if (track === "agendada") {
    const untilError = validateUntilForAgendada(until as string, now);
    if (untilError) return failResult(untilError);
  }

  const fetchedBefore = fetchIssueState(issue, cwd, ghRun);
  if (!fetchedBefore.ok) {
    return failResult(`falha ao ler estado da issue ${issueLabel}: ${fetchedBefore.error}`);
  }

  // #11301 — compare a base temporal do julgamento, não o início deste
  // processo curto. Sem base conhecida, uma mudança de track com histórico
  // exige releitura explícita (--triaged-at) ou override auditável.
  const relevant = fetchedBefore.data.routingComments.filter((c) =>
    parseRouteIssueMarkerAtStart(c.body) !== null ||
    /<!-- (?:bloqueio-execucao|decisao-editor):/.test(c.body));
  // gh issue view fornece createdAt, não updatedAt. Datas ausentes ficam
  // conservadoramente à frente: não podem ser tratadas como histórico antigo.
  const timestamp = (c: { createdAt?: string }): number => {
    const ms = Date.parse(c.createdAt ?? "");
    return Number.isFinite(ms) ? ms : Infinity;
  };
  const latest = relevant.sort((a, b) => timestamp(b) - timestamp(a))[0];
  if (latest && !options.overrideNewer) {
    const markerTrack = parseRouteIssueMarkerAtStart(latest.body) ??
      (latest.body.includes("<!-- bloqueio-execucao:") ? "bloqueada" : undefined);
    const stamp = Date.parse(latest.createdAt ?? "");
    const baseline = options.triagedAt ? Date.parse(options.triagedAt) : undefined;
    // Decisões não declaram track: exigem releitura, sem herdar labels antigas.
    // Isso permite decisão → route com --triaged-at após ler a decisão, mas
    // continua barrando julgamentos anteriores a uma decisão recente.
    if (markerTrack !== track && (baseline === undefined || !Number.isFinite(stamp) || stamp > baseline)) {
      return failResult(`roteamento mais novo na issue ${issueLabel} (${markerTrack ?? "decisao-editor sem track"}, ${latest.createdAt ?? "data desconhecida"}); ` +
        "releia a thread e informe --triaged-at ISO, ou --override-newer com motivo. Nenhuma escrita realizada (#11301).");
    }
  }

  // #12389 — decisão do editor vigente: `develop`/`fora-de-rodada` só com a
  // razão citando a decisão, ou sobreposição explícita. Lê só comentários de
  // autor confiável (mesma fonte do guard de staleness acima): decisão
  // "registrada" por conta externa não segura nada.
  const decision = latestDecisionFor(fetchedBefore.data.routingComments.map((c) => c.body));
  if (!options.overrideDecision) {
    const ignored = detectIgnoredDecision({ track, reason: reasonTrimmed, decision, motivo: options.motivo });
    if (ignored) {
      return failResult(`--track ${track} recusado na issue ${issueLabel}: ${ignored} Nenhuma escrita realizada.`);
    }
  }

  // #15632 — `fora-de-rodada` sem `--motivo` aplica `on-hold` e engaveta a
  // issue. Em issue de alarme (label `alarm`/`alarm-evento`) ou com a razão
  // pedindo para mantê-la ativa, isso é quase sempre o default esquecido
  // (#13044, #8096): exige `--motivo` explícito. `--force` sobrepõe.
  if (!options.force) {
    const shelving = detectAlarmShelving({
      track,
      motivo: options.motivo,
      labels: fetchedBefore.data.labels,
      reason: reasonTrimmed,
    });
    if (shelving) {
      return failResult(`--track ${track} recusado na issue ${issueLabel}: ${shelving} Nenhuma escrita realizada.`);
    }
  }

  // #12545 — `bloqueada` logo depois de um destravamento (caso #12348): a
  // razão precisa citar o destravamento, ou sobreposição explícita. Mesma
  // fonte confiável dos dois guards acima; `--force`/`--override-newer` não
  // dispensam.
  if (!options.overrideUnblock) {
    const ignoredUnblock = detectIgnoredRecentUnblock({
      track,
      reason: reasonTrimmed,
      now,
      comments: fetchedBefore.data.routingComments,
      parseTrack: parseRouteIssueMarkerAtStart,
    });
    if (ignoredUnblock) {
      return failResult(`--track ${track} recusado na issue ${issueLabel}: ${ignoredUnblock} Nenhuma escrita realizada.`);
    }
  }

  // #12744 — `bloqueada` contrariando o roteamento mais recente, sem janela
  // de tempo (o #12545 acima só cobre as 24 h seguintes a um destravamento).
  if (!options.overrideReroute && !options.overrideUnblock) {
    const ignoredRoute = detectIgnoredLatestRoute({
      track,
      reason: reasonTrimmed,
      comments: fetchedBefore.data.routingComments,
      parseTrack: parseRouteIssueMarkerAtStart,
    });
    if (ignoredRoute) {
      return failResult(`--track ${track} recusado na issue ${issueLabel}: ${ignoredRoute} Nenhuma escrita realizada.`);
    }
  }

  // #7270 — `--depends-on N` exige que o marcador `<!-- depends-on: #N -->`
  // (#7137) já esteja no CORPO da issue: este verbo não o escreve (evitaria
  // 2 pontos de verdade com `scripts/reconcile-issue-dependencies.ts`, que é
  // quem de fato consulta o marcador pra desarmar o bloqueio sozinho quando
  // #N fecha) — só valida que a condição declarada é real antes de gravar
  // o marcador `bloqueio-execucao` com `condicao: {tipo: "depends_on"}`.
  if (options.dependsOn !== undefined) {
    const declared = parseDependsOn(fetchedBefore.data.body, issue);
    if (!declared.includes(options.dependsOn)) {
      return failResult(
        `--depends-on ${options.dependsOn} exige o marcador "<!-- depends-on: #${options.dependsOn} -->" já presente no corpo da issue ${issueLabel} (#7137) — adicione-o antes de rotear.`,
      );
    }
  }

  // #16204 (review) — `dependencia-aberta` sem marcador `depends-on:` no corpo
  // é tirada por `reconcile-issue-dependencies.ts` no dia seguinte, e a issue
  // volta à fila sem a dependência ter fechado.
  if (
    options.motivo === "dependencia" &&
    options.dependsOn === undefined &&
    parseDependsOn(fetchedBefore.data.body, issue).length === 0
  ) {
    return failResult(
      `--motivo dependencia na issue ${issueLabel} exige --depends-on N ou o marcador "<!-- depends-on: #N -->" no corpo ` +
        `(#7137): sem ele o reconciliador remove a label no dia seguinte. Nenhuma escrita realizada.`,
    );
  }

  // Resolve `--motivo`: explícito > dependência (#7270, se --depends-on foi
  // passado) > auto-derivado (#6197 3b) > undefined (genérico).
  const motivo =
    options.motivo ??
    (options.dependsOn !== undefined ? ("dependencia" as RouteMotivo) : undefined) ??
    autoMotivoForTrack(track, fetchedBefore.data.labels);

  // #6272 — deferimento vago (`not-this-week`/`next-month`) é pareado com um
  // marcador `aguardando-ate:` auto-computado (`now + N dias`, ver
  // `VAGUE_DEFERRAL_AUTO_DEFER_DAYS`) pra nunca ficar sem mecanismo de
  // retorno. `undefined` pra qualquer outro track/motivo — comportamento
  // idêntico ao anterior à #6272.
  const vagueDeferralDays =
    track === "bloqueada" && motivo ? VAGUE_DEFERRAL_AUTO_DEFER_DAYS[motivo] : undefined;
  const vagueDeferralUntilIso =
    vagueDeferralDays !== undefined
      ? new Date(now.getTime() + vagueDeferralDays * 24 * 60 * 60 * 1000).toISOString()
      : undefined;

  // #14557 — `--clear-decision-label`: a decisão registrada fechou só parte
  // do trabalho e o resto volta à fila. `decisao-registrada` é proveniência
  // (#6223) e fica fora do `remove` por padrão; aqui entra por pedido
  // explícito, antes do dry-run, que então projeta a issue já sem ela. O
  // comentário `decisao-editor` da thread não é tocado.
  const basePlan = planRouteLabels(track, motivo);
  const plan = options.clearDecisionLabel
    ? { add: basePlan.add, remove: [...basePlan.remove, DECISION_PROVENIENCE_LABEL] }
    : basePlan;

  // #17903 — só quem aplica `on-hold` grava `Vencimento:`.
  const onHold = plan.add.includes("on-hold");
  let vencimento: string | undefined;
  if (track === "fora-de-rodada" && until) {
    if (!onHold) {
      return failResult(
        `--until com --track fora-de-rodada só vale quando o roteamento aplica on-hold (--motivo ${motivo} não aplica).`,
      );
    }
    const error = vencimentoUntilError(until, now);
    if (error) return failResult(error);
    vencimento = computeWaitUntilMarkerDate(until);
  }

  // Passo 0 (#8230) — dry-run: projeta o estado PÓS-escrita (labels + corpo
  // com o marcador `aguardando-ate:` já aplicado/removido) e roda
  // `classifyExecTrack` sobre a projeção ANTES de escrever qualquer coisa.
  // Existia só o Passo 4 (validação PÓS-escrita, mais abaixo) — útil como
  // rede de segurança contra TOCTOU real (issue mudou entre o fetch e a
  // escrita), mas não impedia o caso comum: uma label de precedência mais
  // alta já presente na issue (ex: `decisao-registrada`) faz o veredito
  // pedido nunca "pegar", e o Passo 4 só constata isso DEPOIS de labels +
  // marcador + comentário já terem sido escritos — deixando a issue com um
  // comentário "Roteado para X" que contradiz o track mecânico real
  // (`classifyExecTrack` devolve outra coisa), o "marcador enganoso" que o
  // #8230 descreve (mesma classe do #5125). Recusar aqui, antes de
  // qualquer `gh issue edit`/`gh issue comment`, garante que uma chamada
  // que ia falhar a validação nunca deixa rastro escrito na issue.
  const projectedLabels = applyRouteLabelPlan(fetchedBefore.data.labels, plan);
  let projectedBody = fetchedBefore.data.body;
  if (track === "agendada") {
    projectedBody = upsertWaitUntilMarker(projectedBody, computeWaitUntilMarkerDate(until as string));
  } else if (vagueDeferralUntilIso) {
    projectedBody = upsertWaitUntilMarker(projectedBody, computeWaitUntilMarkerDate(vagueDeferralUntilIso));
  } else {
    projectedBody = removeWaitUntilMarker(projectedBody);
  }
  // #10976 — issue FECHADA: `state: "CLOSED"` vence qualquer label na
  // precedência de `classifyExecTrackWithRule` (1º passo), então dry-run e
  // validação sempre devolviam `fora-de-rodada` e o verbo recusava SEM
  // escrever nada — justamente no caso que o gate de saída do Develop
  // (`check-develop-label-cleared.ts`) manda rodar: limpar `develop-track`/
  // `windows` de issue já terminada (mergeada = fechada). O estado da issue
  // não é algo que o roteamento controla; o que ele controla são labels e
  // marcador. Então, para issue fechada, as duas validações rodam sobre as
  // labels/corpo como se a issue estivesse aberta — o veredito validado é o
  // que a issue teria se fosse reaberta — e `issueClosed: true` vai no
  // resultado pra quem lê não confundir com roteamento de issue viva.
  const issueClosed = fetchedBefore.data.state === "CLOSED";
  const classifyState = (state: string): string => (state === "CLOSED" ? "OPEN" : state);
  const dryRunExpectedTrack = vagueDeferralUntilIso ? "agendada" : track;
  const dryRun = classifyExecTrackWithRule({
    labels: projectedLabels,
    body: projectedBody,
    state: classifyState(fetchedBefore.data.state),
    now,
  });
  const dryRunTrack = dryRun.track;
  if (dryRunTrack !== dryRunExpectedTrack) {
    return {
      ok: false,
      labelsAdded: [],
      labelsRemoved: [],
      markerAction: "skipped",
      commentAction: "skipped",
      validated: false,
      resolvedTrack: dryRunTrack,
      error:
        `recusado (dry-run pré-escrita, #8230): aplicar --track ${track} na issue ${issueLabel} resultaria em ` +
        `classifyExecTrack devolvendo "${dryRunTrack}" ≠ "${dryRunExpectedTrack}" — nenhuma label, marcador ou ` +
        `comentário foi escrito. Regra que venceu: ${describeMatchedRule(dryRun.matched)} — tem precedência ` +
        `sobre "${track}" (ver a docstring de precedência de classifyExecTrackWithRule em issue-exec-track.ts). ` +
        `Remova/ajuste essa label primeiro, ou roteie pro track que classifyExecTrack de fato produziria.` +
        (dryRun.matched === `label:${DECISION_PROVENIENCE_LABEL}` && (track === "overnight" || track === "develop")
          ? ` Se a decisão fechou só parte do trabalho e o resto volta à fila, repita com --clear-decision-label (#14557).`
          : ""),
    };
  }

  // Passo 1 — labels: aplica e remove o conjunto certo pro veredito.
  const { toAdd, toRemove } = diffRouteLabelPlan(fetchedBefore.data.labels, plan);
  if (toAdd.length > 0 || toRemove.length > 0) {
    const args = ["issue", "edit", String(issue)];
    if (toAdd.length > 0) args.push("--add-label", toAdd.join(","));
    if (toRemove.length > 0) args.push("--remove-label", toRemove.join(","));
    const res = ghRun(args, cwd);
    if (res.status !== 0) {
      const cause = res.stderr.trim() || "gh issue edit falhou";
      if (!isGhNoResponse(res)) return failResult(`falha ao editar labels da issue ${issueLabel}: ${cause}`);
      // #17074 — sem resposta do `gh`, a edição pode ter entrado: quem decide
      // é a releitura. Não repete a escrita.
      const reread = fetchIssueState(issue, cwd, ghRun);
      if (!reread.ok) {
        return failResult(
          `gh sem resposta ao editar labels da issue ${issueLabel} (${cause}) e a releitura falhou (${reread.error}): ` +
            "as labels podem ou não ter mudado; confira a issue ou rode de novo.",
        );
      }
      const pending = diffRouteLabelPlan(reread.data.labels, plan);
      if (pending.toAdd.length > 0 || pending.toRemove.length > 0) {
        return failResult(
          `falha ao editar labels da issue ${issueLabel}: ${cause}; a releitura mostra pendentes ` +
            `adicionar=[${pending.toAdd.join(", ")}] remover=[${pending.toRemove.join(", ")}].`,
        );
      }
    }
  }

  // Passo 2 — marcador `aguardando-ate:`: `agendada` grava a data pedida;
  // deferimento vago (#6272) grava a data auto-computada; qualquer outro
  // track remove um marcador pré-existente (ver docstring do módulo pro
  // porquê — precedência de classifyExecTrack).
  let markerAction: MarkerAction;
  if (track === "agendada") {
    const syncResult = syncWaitUntilMarkerOnIssue(issue, until as string, cwd, ghRun);
    if (!syncResult.ok) {
      return failResult(`falha ao sincronizar marcador aguardando-ate na issue ${issueLabel}: ${syncResult.error}`);
    }
    markerAction = syncResult.action;
  } else if (vagueDeferralUntilIso) {
    const syncResult = syncWaitUntilMarkerOnIssue(issue, vagueDeferralUntilIso, cwd, ghRun);
    if (!syncResult.ok) {
      return failResult(
        `falha ao sincronizar marcador aguardando-ate (deferimento vago, #6272) na issue ${issueLabel}: ${syncResult.error}`,
      );
    }
    markerAction = syncResult.action;
  } else {
    const clearResult = clearWaitUntilMarkerOnIssue(issue, cwd, ghRun);
    if (!clearResult.ok) {
      return failResult(`falha ao limpar marcador aguardando-ate da issue ${issueLabel}: ${clearResult.error}`);
    }
    markerAction = clearResult.action;
  }

  // #17903 — relê o corpo (o passo 2 pode tê-lo editado). Falha aqui vira
  // aviso: labels já valem, e o alarme semanal cobra a linha que faltar.
  let vencimentoWarning: string | null = null;
  if (onHold) {
    const current = fetchIssueState(issue, cwd, ghRun);
    let failure = current.ok ? null : current.error;
    if (current.ok) {
      const nextBody = upsertVencimentoLine(current.data.body, vencimento);
      if (nextBody !== current.data.body) {
        const edited = editIssueBody(issue, nextBody, cwd, ghRun);
        if (!edited.ok) failure = edited.error;
      }
    }
    if (failure !== null) {
      vencimentoWarning =
        `linha "Vencimento: ${vencimento ?? "sem data"}" não confirmada no corpo da issue ${issueLabel}: ${failure}. ` +
        "O roteamento segue; confira o corpo (#17903).";
    }
  }

  // Passo 3 — comentário com dedup.
  // Mesma data que o marcador recebeu (dia BRT arredondado pra cima, #10947)
  // — o `slice` do ISO UTC podia citar no comentário um dia diferente.
  const autoDeferUntilYmd = vagueDeferralUntilIso ? computeWaitUntilMarkerDate(vagueDeferralUntilIso) : undefined;
  // #7270 — `track === "bloqueada"` sempre embute o marcador
  // `bloqueio-execucao` (motivo + condição de desbloqueio) no MESMO
  // comentário do roteamento — ver docstring de `buildCommentBody`.
  // `reasonTrimmed` está garantido não-vazio pela validação acima (só chega
  // aqui quando `track === "bloqueada"`). `recorded_at` trunca pra
  // granularidade de DIA (`AAAA-MM-DD`, não o timestamp completo) — um
  // timestamp com segundos tornaria CADA chamada de `routeIssue` (mesmo com
  // veredito+razão idênticos, ex: retry dentro da mesma sessão) produzir um
  // comentário levemente diferente, quebrando o dedup do Passo 3 abaixo
  // (`alreadyPosted` compara o corpo inteiro) — regressão pega ao vivo pelo
  // teste "dedup: rodar o mesmo veredito+razão duas vezes" já existente.
  // Granularidade de dia ainda é suficiente pro alarme de revisão periódica
  // (#7270 Parte 2, `scripts/lib/route-marker-staleness.ts`), que mede
  // "sem atualização há N DIAS", nunca horas.
  const executionBlockMarker =
    track === "bloqueada"
      ? formatExecutionBlockMarker({
          recorded_at: now.toISOString().slice(0, 10),
          motivo: reasonTrimmed,
          sessao: options.sessao ?? "overnight",
          condicao:
            options.dependsOn !== undefined
              ? { tipo: "depends_on", issue: options.dependsOn }
              : { tipo: "externo", descricao: reasonTrimmed },
        })
      : undefined;
  const commentBody = buildCommentBody(track, reason, autoDeferUntilYmd, executionBlockMarker, options.origem) +
    (options.overrideNewer ? `\n\nSobreposição de roteamento mais novo: ${options.overrideNewer.trim()}` : "") +
    (options.overrideDecision
      ? `\n\nSobreposição da decisão do editor` +
        (decision ? ` de ${decision.decided_at.slice(0, 10)} ("${decision.resposta}")` : "") +
        `: ${options.overrideDecision.trim()}`
      : "") +
    (options.overrideUnblock ? `\n\nSobreposição de destravamento recente: ${options.overrideUnblock.trim()}` : "") +
    (options.overrideReroute ? `\n\nSobreposição do roteamento mais recente: ${options.overrideReroute.trim()}` : "") +
    (options.clearDecisionLabel && toRemove.includes(DECISION_PROVENIENCE_LABEL)
      ? `\n\nLabel \`${DECISION_PROVENIENCE_LABEL}\` removida (--clear-decision-label, #14557): a decisão registrada ` +
        "fechou só parte do trabalho; o restante volta à fila."
      : "") +
    (options.commentTrailer ? `\n\n${options.commentTrailer}` : "");
  let commentAction: CommentAction;
  // #16204 — dedup só contra o ÚLTIMO roteamento confiável da thread: rota A,
  // B, A precisa regravar A, senão o marcador mais recente fica em B.
  const lastRouteComment = fetchedBefore.data.routingComments
    .filter((c) => parseRouteIssueMarkerAtStart(c.body) !== null)
    .at(-1);
  const alreadyPosted = lastRouteComment?.body.trim() === commentBody.trim();
  if (alreadyPosted) {
    commentAction = "deduped";
  } else {
    const res = ghRun(["issue", "comment", String(issue), "--body", commentBody], cwd);
    if (res.status !== 0) {
      // Comentário é auditoria/rastro — falha aqui não deve mascarar que
      // labels/marcador já foram escritos com sucesso, mas também não deve
      // ser engolida em silêncio. Reporta como resultado não-ok (o caller
      // decide a severidade), sem reverter as escritas anteriores.
      return {
        ok: false,
        labelsAdded: toAdd,
        labelsRemoved: toRemove,
        markerAction,
        commentAction: "failed",
        validated: false,
        ...(vencimentoWarning ? { warning: vencimentoWarning } : {}),
        error: `falha ao comentar na issue ${issueLabel}: ${res.stderr.trim() || "gh issue comment falhou"}`,
      };
    }
    commentAction = "posted";
  }

  // Passo 4 — validação: re-busca e roda classifyExecTrack de novo.
  const fetchedAfter = fetchIssueState(issue, cwd, ghRun);
  if (!fetchedAfter.ok) {
    return {
      ok: false,
      labelsAdded: toAdd,
      labelsRemoved: toRemove,
      markerAction,
      commentAction,
      validated: false,
      ...(vencimentoWarning ? { warning: vencimentoWarning } : {}),
      error: `falha ao reler estado da issue ${issueLabel} pra validação: ${fetchedAfter.error}`,
    };
  }
  // #10976 — mesma regra do dry-run: issue fechada valida pelas labels.
  // Usa o estado RELIDO (não o inicial): se a issue foi reaberta entre o
  // fetch e a escrita, valida como aberta de qualquer jeito.
  const resolvedTrack = classifyExecTrack({
    labels: fetchedAfter.data.labels,
    body: fetchedAfter.data.body,
    state: classifyState(fetchedAfter.data.state),
    now,
  });
  // #6272 — deferimento vago com marcador auto-computado resolve `agendada`
  // (não `bloqueada`): `classifyExecTrack` checa o marcador futuro ANTES do
  // deferimento vago na ordem de precedência (passo 4 < passo 5 da
  // docstring de `classifyExecTrackWithRule`). Isso é o comportamento
  // CORRETO, não um efeito colateral a esconder — é o mesmo motivo pelo qual
  // `backlog-reconcile.ts` (padrão 1, #6198) considera essa coexistência uma
  // "contradição resolvível": o marcador é o sinal mais específico e vence.
  const expectedTrack = vagueDeferralUntilIso ? "agendada" : track;
  if (resolvedTrack !== expectedTrack) {
    return {
      ok: false,
      labelsAdded: toAdd,
      labelsRemoved: toRemove,
      markerAction,
      commentAction,
      validated: false,
      resolvedTrack,
      ...(vencimentoWarning ? { warning: vencimentoWarning } : {}),
      error:
        `validação pós-escrita falhou na issue ${issueLabel}: pedido --track ${track}` +
        (vagueDeferralUntilIso ? ` (esperado "${expectedTrack}" por #6272, deferimento vago com marcador)` : "") +
        `, mas classifyExecTrack devolveu "${resolvedTrack}" com o estado final ` +
        `(labels=[${fetchedAfter.data.labels.join(", ")}], state=${fetchedAfter.data.state}). ` +
        `Isso indica um bloqueio mais forte na precedência (ex: label de ` +
        `BLOCKED_LABELS ainda presente) ou um gap no mapeamento veredito→labels.`,
    };
  }

  // Passo 5 (#13605) — solta as claims de sessão de outro track. Só depois da
  // validação: um roteamento recusado não mexe em claim nenhuma.
  const claimRelease = options.keepClaim
    ? []
    : releaseOffTrackClaims({
        issue,
        foreignRepo,
        track,
        sessionId: options.sessionId,
        comments: fetchedAfter.data.routingComments,
        cwd,
        ghRun,
        now,
        registry: options.claimRegistry,
        endedSessions: options.endedSessions,
      });

  // #16246 — só sem `--depends-on`/`--motivo` de outra causa já declarada.
  const warning =
    track === "bloqueada" && options.dependsOn === undefined && (!options.motivo || options.motivo === "execucao")
      ? detectOtherMachineOnlyBlock(reasonTrimmed)
      : vencimentoWarning;

  return {
    ok: true,
    labelsAdded: toAdd,
    labelsRemoved: toRemove,
    markerAction,
    commentAction,
    validated: true,
    resolvedTrack,
    ...(issueClosed ? { issueClosed: true } : {}),
    ...(claimRelease.length > 0 ? { claimRelease } : {}),
    ...(warning ? { warning } : {}),
  };
}

/**
 * #13605 — solta, no GitHub e no registro local, a claim ativa da sessão que
 * roteia quando o kind dela não pertence ao track de destino. #13671: só a da
 * própria sessão (`shouldReleaseClaimOnRoute`); claim de outra sessão viva
 * fica. Sem `sessionId`, não solta nada. Nunca lança: cada falha vira uma
 * entrada `ok: false`.
 */
function releaseOffTrackClaims(args: {
  issue: number;
  foreignRepo: string | null;
  track: RouteTrack;
  sessionId?: string;
  comments: Array<{ body: string; createdAt?: string; authorAssociation?: string }>;
  cwd: string;
  ghRun: GhRunFn;
  now: Date;
  registry?: ClaimRegistryPort;
  endedSessions?: () => ReadonlyMap<string, string>;
}): RouteClaimReleaseEntry[] {
  const out: RouteClaimReleaseEntry[] = [];
  const own = args.sessionId?.trim() ?? "";
  if (own === "") return out;
  let ended: ReadonlyMap<string, string>;
  try {
    ended = args.endedSessions
      ? args.endedSessions()
      : endedSessionsFromLifecycle(readSessionLifecycleEvents(args.cwd));
  } catch {
    ended = new Map();
  }
  // `excludeSessionId` vazio: aqui interessam todas as claims ativas.
  const assessed = assessGithubClaims(args.comments, { excludeSessionId: "", now: args.now.getTime(), endedSessions: ended });
  for (const claim of claimsToReleaseOnRoute(assessed?.activeClaims ?? [], args.track, own)) {
    const body = formatReleaseComment({ sessionId: claim.sessionId, at: args.now.toISOString() });
    const res = args.ghRun(["issue", "comment", String(args.issue), "--body", body], args.cwd);
    out.push({
      sessionId: claim.sessionId,
      kind: claim.kind,
      where: "github",
      ok: res.status === 0,
      ...(res.status === 0 ? {} : { detail: res.stderr.trim() || `gh issue comment saiu com status ${res.status}` }),
    });
  }

  let registry: ClaimRegistryPort;
  let holders: ReturnType<ClaimRegistryPort["holders"]>;
  const target: ClaimIssueTarget = args.foreignRepo ? { repo: args.foreignRepo, number: args.issue } : args.issue;
  try {
    registry = args.registry ?? defaultClaimRegistry(args.cwd);
    holders = registry.holders(target);
  } catch (e) {
    out.push({ sessionId: "", kind: "", where: "registry", ok: false, detail: `leitura do registro falhou: ${(e as Error).message}` });
    return out;
  }
  for (const h of holders) {
    if (!shouldReleaseClaimOnRoute(h, args.track, own)) continue;
    if (h.machineTag !== registry.localTag) {
      out.push({ sessionId: h.sessionId, kind: h.kind, where: "registry", ok: false, detail: `registro de outra máquina (${h.machineTag}); solta-se lá` });
      continue;
    }
    try {
      const r = registry.unclaim(h.kind, h.sessionId, target, h.machineTag);
      out.push({ sessionId: h.sessionId, kind: h.kind, where: "registry", ok: r.ok, ...(r.ok ? {} : { detail: r.reason }) });
    } catch (e) {
      out.push({ sessionId: h.sessionId, kind: h.kind, where: "registry", ok: false, detail: (e as Error).message });
    }
  }
  return out;
}

/**
 * #10947 — valida `--until` de `--track agendada` contra `now` no calendário
 * de Brasília. Devolve a mensagem de erro, ou `null` se a data serve.
 * Exportada pra teste.
 */
export function validateUntilForAgendada(until: string, now: Date): string | null {
  let ymd: string;
  try {
    ymd = computeWaitUntilMarkerDate(until);
  } catch (err) {
    return `--until inválido: ${(err as Error).message}`;
  }
  const disarmMs = waitUntilDayStartMs(ymd);
  if (disarmMs === null) return `--until inválido: ${JSON.stringify(until)}`;
  if (disarmMs <= now.getTime()) {
    return (
      `--until ${until} recusado: o marcador desarma à meia-noite de Brasília (${WAIT_UNTIL_TIMEZONE}) de ${ymd}, ` +
      `e esse dia já começou em BRT (hoje é ${waitUntilYmdAt(now.getTime())}) — a issue nunca ficaria agendada. ` +
      `Use uma data posterior.`
    );
  }
  return null;
}

/** #17903 — `--until` de `fora-de-rodada` vira `Vencimento:`; data de hoje ou
 * passada já nasceria vencida no alarme. */
function vencimentoUntilError(until: string, now: Date): string | null {
  let ymd: string;
  try {
    ymd = computeWaitUntilMarkerDate(until);
  } catch (err) {
    return `--until inválido: ${(err as Error).message}`;
  }
  const dueMs = waitUntilDayStartMs(ymd);
  return dueMs !== null && dueMs > now.getTime() ? null : `--until ${until} recusado: use uma data futura.`;
}

/** `matched` de `classifyExecTrackWithRule` em texto pra mensagem de recusa
 * (#10947: a recusa não dizia qual label venceu). */
function describeMatchedRule(matched: string): string {
  if (matched.startsWith("label:")) return `label \`${matched.slice("label:".length)}\``;
  if (matched === "marker:aguardando-ate") return "marcador `aguardando-ate:` com data futura";
  if (matched === "state:closed") return "issue fechada";
  return `regra \`${matched}\``;
}

function failResult(error: string): RouteIssueResult {
  return {
    ok: false,
    labelsAdded: [],
    labelsRemoved: [],
    markerAction: "skipped",
    commentAction: "skipped",
    validated: false,
    error,
  };
}

// ─── `--for-create` (#6205) ─────────────────────────────────────────────

export interface ForCreateOptions {
  track: RouteTrack;
  motivo?: RouteMotivo;
  /** Obrigatório com `track === "agendada"`, opcional com `fora-de-rodada` — mesmo contrato
   * de `RouteIssueOptions.until`. */
  until?: string;
  /** Corpo pretendido da issue nova — só usado (e só relevante) quando
   * `track === "agendada"`, pra inserir o marcador `aguardando-ate:` no
   * lugar certo. Omitido/vazio → marcador sozinho vira o corpo inteiro. */
  body?: string;
}

export interface ForCreateResult {
  ok: boolean;
  /** Labels a passar em `gh issue create --label {labels.join(",")}` —
   * vazio é um resultado válido (ex: `--track overnight`, o default sem
   * nenhuma label especial). */
  labels: readonly string[];
  /** Corpo com o marcador `aguardando-ate:` já inserido, quando
   * `track === "agendada"`; senão o `body` recebido sem alteração (`""` se
   * omitido). */
  body: string;
  error?: string;
}

/**
 * Versão "declarar na criação" de `routeIssue` (#6205) — nenhuma chamada
 * `gh`, porque a issue ainda não existe: não há o que ler/validar
 * pós-escrita (o passo 4 de `routeIssue` não se aplica). Devolve só o que
 * o CALLER precisa passar pra `gh issue create` (`labels` via `--label`,
 * `body` já com o marcador inserido se aplicável) — o CALLER ainda monta
 * `--title`/`--body` normalmente, isto não invoca `gh issue create` por
 * conta própria (mesmo motivo de `ensureAlarmIssue`/
 * `createAlarmIssueWithLabelRetry` não estarem aqui: retry de label ausente
 * no repo é um problema de "criar issue via gh", ortogonal a "que labels
 * este veredito implica" — caller que precisar do self-heal de label
 * ausente compõe com `scripts/lib/alarm-issues.ts` separadamente).
 */
export function routeIssueForCreate(options: ForCreateOptions): ForCreateResult {
  const motivoError = motivoValidationError(options.motivo);
  if (motivoError) return { ok: false, labels: [], body: options.body ?? "", error: motivoError };
  if (options.track === "agendada" && !options.until) {
    return { ok: false, labels: [], body: options.body ?? "", error: `--track agendada exige --until AAAA-MM-DD.` };
  }
  if (options.track !== "agendada" && options.track !== "fora-de-rodada" && options.until) {
    return { ok: false, labels: [], body: options.body ?? "", error: `--until só é aceito com --track agendada ou fora-de-rodada com on-hold (recebido --track ${options.track}).` };
  }
  const labels = labelsForNewIssue(options.track, options.motivo);
  if (options.track !== "agendada") {
    const body = options.body ?? "";
    if (!labels.includes("on-hold")) {
      return options.until
        ? { ok: false, labels: [], body, error: `--until com --track fora-de-rodada só vale quando o roteamento aplica on-hold.` }
        : { ok: true, labels, body };
    }
    if (!options.until) return { ok: true, labels, body: upsertVencimentoLine(body) };
    const error = vencimentoUntilError(options.until, new Date());
    if (error) return { ok: false, labels: [], body, error };
    return { ok: true, labels, body: upsertVencimentoLine(body, computeWaitUntilMarkerDate(options.until)) };
  }
  const ymd = computeWaitUntilMarkerDate(options.until as string);
  return { ok: true, labels, body: upsertWaitUntilMarker(options.body, ymd) };
}

// ─── CLI ─────────────────────────────────────────────────────────────────

interface ParsedArgs {
  forCreate: boolean;
  triagedAt?: string;
  overrideNewer?: string;
  overrideDecision?: string;
  overrideUnblock?: string;
  overrideReroute?: string;
  /** `--issue` cru — `N` ou `owner/repo#N` (#10618). */
  issue?: string;
  track?: string;
  reason?: string;
  motivo?: string;
  until?: string;
  body?: string;
  /** #7270 — `--depends-on N` pra `--track bloqueada` (condição de
   * desbloqueio `depends_on`). */
  dependsOn?: string;
  /** #7270 — sessão que está roteando, grava em `ExecutionBlock.sessao`. */
  sessao?: string;
  /** #7288 Parte A — escape hatch pro detector de padrão não-data. */
  force?: boolean;
  /** #13605 — não soltar a claim da própria sessão. */
  keepClaim?: boolean;
  /** #16605 — `--origem` cru. */
  origem?: string;
  /** #14557 — remover `decisao-registrada` (só overnight/develop). */
  clearDecisionLabel?: boolean;
  /** #13671 — sessão que roteia (injetado pelo hook). */
  sessionId?: string;
}

function parseRawArgs(argv: string[]): ParsedArgs | { error: string } {
  const out: ParsedArgs = { forCreate: false };
  for (let i = 0; i < argv.length; i++) {
    // `--flag=valor` só nas flags que levam valor (única forma de ele começar com `--`).
    const eq = argv[i].match(/^(--(?:issue|track|reason|motivo|until|body|depends-on|sessao|triaged-at|override-[a-z]+|origem|session-id))=([\s\S]*)$/);
    const a = eq ? eq[1] : argv[i];
    const next = (): string | undefined => (eq ? eq[2] : argv[++i]);
    const semValor = (v: string | undefined): boolean => !v || (!eq && v.startsWith("--"));
    if (a === "--for-create") out.forCreate = true;
    else if (a === "--issue") out.issue = next();
    else if (a === "--track") out.track = next();
    else if (a === "--reason") out.reason = next();
    else if (a === "--motivo") out.motivo = next();
    else if (a === "--until") out.until = next();
    else if (a === "--body") out.body = next();
    else if (a === "--depends-on") out.dependsOn = next();
    else if (a === "--sessao") out.sessao = next();
    else if (a === "--triaged-at" || a === "--override-newer" || a === "--override-decision" || a === "--override-unblock" || a === "--override-reroute") {
      const value = next();
      if (!value || semValor(value)) return { error: `${a} exige valor` };
      if (a === "--triaged-at") out.triagedAt = value;
      else if (a === "--override-newer") out.overrideNewer = value;
      else if (a === "--override-unblock") out.overrideUnblock = value;
      else if (a === "--override-reroute") out.overrideReroute = value;
      else out.overrideDecision = value;
    }
    else if (a === "--force") out.force = true;
    else if (a === "--keep-claim") out.keepClaim = true;
    else if (a === "--origem") {
      const value = next();
      if (!value || semValor(value)) return { error: `${a} exige valor` };
      out.origem = value;
    }
    else if (a === "--clear-decision-label") out.clearDecisionLabel = true;
    else if (a === "--session-id") {
      const value = next();
      if (!value || semValor(value)) return { error: `${a} exige valor` };
      out.sessionId = value;
    }
    else return { error: `argumento desconhecido: ${a}` };
  }
  return out;
}

/** Raiz do checkout deste script — onde mora o `platform.config.json` (#10618). */
const MODULE_REPO_ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");

export function parseArgs(argv: string[]): RouteIssueOptions | { error: string } {
  const raw = parseRawArgs(argv);
  if ("error" in raw) return raw;
  const { track, reason, motivo } = raw;
  // #10618: `--issue N` (diaria-studio) ou `--issue owner/repo#N` (repo da
  // allowlist `issue_repos`).
  const ref = parseIssueRef(raw.issue ?? "");
  if (!ref) {
    return { error: `--issue N (inteiro positivo) ou owner/repo#N é obrigatório` };
  }
  const issue = ref.number;
  if (!isDefaultIssueRepo(ref.repo)) {
    const allowed = loadIssueRepos(MODULE_REPO_ROOT);
    if (!allowed.includes(ref.repo)) {
      return {
        error: `--issue ${raw.issue}: ${ref.repo} não está em platform.config.json → issue_repos (permitidos: ${allowed.join(", ")}) (#10618)`,
      };
    }
  }
  if (!track || !(ROUTE_TRACKS as string[]).includes(track)) {
    return { error: `--track é obrigatório, um de: ${ROUTE_TRACKS.join(", ")}` };
  }
  const motivoError = motivoValidationError(motivo);
  if (motivoError) return { error: motivoError };
  let dependsOn: number | undefined;
  if (raw.dependsOn !== undefined) {
    dependsOn = Number(raw.dependsOn.replace(/^#/, ""));
    if (!Number.isInteger(dependsOn) || dependsOn <= 0) {
      return { error: `--depends-on inválido: "${raw.dependsOn}" (esperado um número de issue positivo)` };
    }
  }
  if (raw.sessao && raw.sessao !== "continuo" && raw.sessao !== "overnight" && raw.sessao !== "develop") {
    return { error: `--sessao inválido: "${raw.sessao}". Válidos: continuo, overnight, develop` };
  }
  if (raw.origem !== undefined && !(ROUTE_ORIGENS as readonly string[]).includes(raw.origem)) {
    return { error: `--origem inválida: "${raw.origem}". Válidas: ${ROUTE_ORIGENS.join(", ")}` };
  }
  return {
    issue,
    ...(raw.origem ? { origem: raw.origem as RouteOrigem } : {}),
    ...(isDefaultIssueRepo(ref.repo) ? {} : { repo: ref.repo }),
    track: track as RouteTrack,
    reason,
    motivo: motivo as RouteMotivo | undefined,
    until: raw.until,
    dependsOn,
    sessao: raw.sessao as SessionKind | undefined,
    force: raw.force,
    keepClaim: raw.keepClaim,
    ...(raw.clearDecisionLabel ? { clearDecisionLabel: true } : {}),
    ...(raw.sessionId ? { sessionId: raw.sessionId } : {}),
    triagedAt: raw.triagedAt,
    overrideNewer: raw.overrideNewer,
    overrideDecision: raw.overrideDecision,
    overrideUnblock: raw.overrideUnblock,
    overrideReroute: raw.overrideReroute,
    cwd: process.cwd(),
  };
}

function parseForCreateArgs(argv: string[]): ForCreateOptions | { error: string } {
  const raw = parseRawArgs(argv);
  if ("error" in raw) return raw;
  const { track, motivo, until, body } = raw;
  if (!track || !(ROUTE_TRACKS as string[]).includes(track)) {
    return { error: `--track é obrigatório, um de: ${ROUTE_TRACKS.join(", ")}` };
  }
  return { track: track as RouteTrack, motivo: motivo as RouteMotivo | undefined, until, body };
}

/**
 * Flags aceitas (#12528) — as mesmas de `parseRawArgs`, que continua
 * recusando o que não conhece (defesa pra quem chama `parseArgs` direto).
 * Validado antes de qualquer `gh`.
 */
export const CLI_SPEC: CliSpec = {
  script: "scripts/route-issue.ts",
  booleans: ["for-create", "force", "keep-claim", "clear-decision-label"],
  values: ["issue", "track", "reason", "motivo", "until", "body", "depends-on", "sessao", "triaged-at", "override-newer", "override-decision", "override-unblock", "override-reroute", "origem", "session-id"],
  usage: [
    "uso: npx tsx scripts/route-issue.ts --issue N|owner/repo#N --track {track} [--reason <texto>] [--motivo <m>]",
    "  [--until AAAA-MM-DD] [--depends-on N] [--sessao continuo|overnight|develop] [--triaged-at <iso>]",
    "  [--override-newer <motivo>] [--override-decision <motivo>] [--override-unblock <motivo>]",
    "  [--origem desbloqueia] [--override-reroute <motivo>] [--force] [--keep-claim] [--clear-decision-label] [--session-id ID] [--help | -h]",
    "  --until: com --track agendada (obrigatório) ou fora-de-rodada com on-hold (vira `Vencimento:`, #17903)",
    "  --clear-decision-label: só com --track overnight|develop; remove decisao-registrada (decisão parcial, #14557)",
    "uso: npx tsx scripts/route-issue.ts --for-create --track {track} [--motivo <m>] [--until AAAA-MM-DD] [--body <texto>]",
    "",
    "Sem --for-create aplica labels e comenta na issue (escrita real no GitHub).",
    "Flag desconhecida, argumento solto ou flag sem o valor esperado sai 1 sem rodar nada (#12528).",
  ].join("\n"),
};

async function main() {
  const argv = expandFileArgs(process.argv.slice(2), ["reason", "override-unblock", "override-reroute"]);
  const cliExit = applyCliAction(argv, CLI_SPEC);
  if (cliExit !== null) {
    process.exitCode = cliExit;
    return;
  }
  if (argv.includes("--for-create")) {
    const parsed = parseForCreateArgs(argv);
    if ("error" in parsed) {
      console.error(`[route-issue] ${parsed.error}`);
      process.exitCode = 1;
      return;
    }
    const result = routeIssueForCreate(parsed);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) {
      console.error(`[route-issue] ${result.error ?? "falhou sem mensagem de erro"}`);
      process.exitCode = 1;
    }
    return;
  }

  const parsed = parseArgs(argv);
  if ("error" in parsed) {
    console.error(`[route-issue] ${parsed.error}`);
    process.exitCode = 1;
    return;
  }
  const result = routeIssue(parsed);
  console.log(JSON.stringify(result, null, 2));
  if (result.warning) console.error(`[route-issue] aviso: ${result.warning}`);
  for (const e of result.claimRelease ?? []) {
    if (!e.ok) console.error(`[route-issue] claim de ${e.kind || "?"} ${e.sessionId || "?"} não solta (${e.where}): ${e.detail ?? "sem detalhe"} (#13605)`);
  }
  if (!result.ok) {
    console.error(`[route-issue] ${result.error ?? "falhou sem mensagem de erro"}`);
    process.exitCode = 1;
  }
}

// `isMainModule` (e não a comparação crua `import.meta.url === "file://" +
// process.argv[1]`) porque a forma crua NUNCA casa no Windows: `argv[1]` vem
// como `C:\...\route-issue.ts` e `import.meta.url` como `file:///C:/...`.
// O efeito era o pior possível pra um verbo de escrita — `main()` nunca
// rodava, o processo saía 0 sem imprimir nada, e quem chamou lia "sucesso"
// (medido ao vivo em 26/08/2026 na máquina do editor: nenhuma label mudou,
// nenhum comentário postado, exit 0). `isMainModule` normaliza via
// `fileURLToPath`, que é o caminho já usado por ~478 scripts deste repo.
if (isMainModule(import.meta.url)) {
  main();
}
