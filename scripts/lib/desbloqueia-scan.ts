/**
 * scripts/lib/desbloqueia-scan.ts (#6628)
 *
 * Miolo puro (sem I/O) de `/diaria-desbloqueia`. Responde, por issue
 * candidata — `bloqueada`, `develop`, `overnight` com `matched: "default"`
 * (#7694), ou `fora-de-rodada` não-engavetada (#7708) —, uma pergunta: **a
 * thread já resolve isso, ou ainda falta algo do editor?**
 *
 * Existe porque as duas superfícies que já coletam desbloqueio do editor
 * (`/diaria-develop` Fase 0.5, `/diaria-overnight` briefing da Fase 0) só
 * fazem isso acopladas a uma sessão que também vai IMPLEMENTAR em seguida —
 * não há como só destravar e sair. E as duas classificam a partir de
 * corpo+labels; nenhuma lê a thread de comentário INTEIRA antes de decidir
 * se ainda falta perguntar, o que faz o coordenador perguntar de novo algo
 * que um comentário anterior já respondeu (exatamente o problema que
 * `scripts/lib/issue-decisions.ts`, #5373, existe pra evitar — mas só se
 * alguém consultar os marcadores ANTES de perguntar).
 *
 * ## As 11 saídas
 *
 *   - `reivindicada`       — (#16606) outra sessão tem claim `diaria-claim`
 *     ativa na issue. Vence todos os outros status (menos `erro-leitura`): o
 *     chamador não pergunta, não comenta e não re-roteia, só conta.
 *   - `ja-destravada`      — existe `decisao-editor` e ela é o marcador MAIS
 *     RECENTE da thread (seu `decided_at` não é anterior ao `recorded_at`
 *     de um eventual `bloqueio-execucao`). A decisão que resolve o
 *     trade-off já está na thread; nenhuma pergunta nova é necessária — o
 *     chamador re-rotea direto (`route-issue.ts`).
 *   - `bloqueio-confirmado` — existe um `bloqueio-execucao` mais recente que
 *     qualquer `decisao-editor` presente (ou sem decisão nenhuma). O que
 *     falta já está documentado (token que não chegou, conta que não
 *     existe) — perguntar de novo não muda nada; o chamador comenta
 *     lembrando o estado e segue sem pergunta.
 *   - `precisa-pergunta`   — nem decisão nem bloqueio recentes cobrem o
 *     estado atual da issue. Candidata real à bateria de `AskUserQuestion`.
 *   - `revisada-sem-mudanca` — SÓ pra candidata `develop` (#15009): seria
 *     `precisa-pergunta`, mas o último comentário é a revisão desta skill e
 *     nada mudou depois (`semMudancaDesdeUltimaRevisao`). Não pergunta nem
 *     comenta; volta a `precisa-pergunta` quando a issue mudar. O
 *     `route-issue` para `develop` feito por esta skill (`--origem
 *     desbloqueia`) como último comentário conta como revisão (#16605).
 *   - `bloqueio-obsoleto`  — o bloqueio declarava `condicao.tipo:
 *     "depends_on"` e a issue apontada JÁ FECHOU (#7707). A condição foi
 *     satisfeita; o bloqueio não vale mais. O chamador roteia pra fora de
 *     `bloqueada`, nunca comenta "segue valendo".
 *   - `acao-imediata-candidata` — SÓ pra candidata `fora-de-rodada`
 *     (#7708): a issue saiu da fila por um mecanismo paralelo (alarme de
 *     estado, decisão em prosa, sem-direção) e ninguém avaliou se existe uma
 *     ação do editor que a destrava agora. Alimenta o pedido de ação
 *     imediata do playbook. Exceção (#10122): com `sem-direcao-acionavel`
 *     vira `precisa-pergunta` — falta critério, não ação no teclado.
 *   - `acao-adiada`         — já pedimos a ação e o editor adiou; o cooldown
 *     (`ACAO_ADIADA_COOLDOWN_DAYS`) ainda vale (#7708). **Nunca** vira
 *     pergunta — é o que impede a skill de repetir a mesma bateria a cada
 *     rodada e queimar a paciência do editor em duas execuções.
 *   - `decisao-destino`     — (#15308) a issue acumula `ACAO_ADIADA_TETO`
 *     (3) ou mais adiamentos seguidos (`contarAdiamentosSeguidos`) e o
 *     cooldown do último já venceu. Seria `precisa-pergunta`,
 *     `acao-imediata-candidata`, `bloqueio-confirmado` ou
 *     `revisada-sem-mudanca`, mas a pergunta "já fez?" não sai de novo: o
 *     playbook pergunta o DESTINO (engavetar, agendar com data, ou manter
 *     registrando o porquê). Fora do escopo `sem-sinal`, onde a ação é
 *     corrigir a label, não perguntar.
 *   - `sem-sinal-nao-triada` — SÓ pra candidata `sem sinal` (#7694): a thread
 *     não tem marcador nenhum e nenhuma label classificou a issue. Não é
 *     "precisa perguntar" — é "ninguém olhou ainda". Vira TRIAGEM (o
 *     playbook lê título+corpo e decide o track), nunca pergunta automática:
 *     despejar 26 issues não-triadas na bateria de `AskUserQuestion` é
 *     exatamente o que "Perguntar é exceção" (#5321) proíbe.
 *   - `erro-leitura`       — o caller não conseguiu ler a thread completa
 *     (`commentsFetchError` preenchido, ex: `gh issue view` falhou, JSON
 *     malformado). **Nunca** vira `precisa-pergunta` mesmo que `comments`
 *     esteja vazio — um `[]` por falha de leitura é indistinguível de um
 *     `[]` genuíno pra quem só olha o array, e tratar os dois igual
 *     perguntaria de novo algo que a thread pode já ter respondido (achado
 *     do fleet review do PR #6632: a garantia central desta skill —
 *     "nunca pergunta o que a thread já resolve" — dependia de `comments`
 *     estar completo, e nada distinguia "0 porque vazio" de "0 porque a
 *     leitura falhou"). O chamador NUNCA pergunta pra esta issue — reporta
 *     o erro e sugere retry.
 *
 * ## #7694 — o bucket `overnight ·sem sinal` entra no escopo
 *
 * Até a #7694 o filtro era `track !== "bloqueada" && track !== "develop"` →
 * `null`, e TODA issue `overnight` saía sem uma única leitura de comentário.
 * Isso deixava de fora justamente o bucket mais provável de esconder um
 * bloqueio: o `matched: "default"` (badge `·sem sinal` do painel Triagem) —
 * nenhuma label/marcador classificou a issue, ou seja **ninguém olhou**. Uma
 * issue genuinamente bloqueada a que ninguém aplicou a label ficava invisível
 * pra esta skill, o `300` tentava executá-la e falhava (medição de
 * 08/09/2026: 26 das 68 abertas estavam nesse bucket, contra 9 candidatas no
 * escopo antigo).
 *
 * O escopo passa a incluir `overnight` **quando, e só quando**, `matched`
 * for `"default"`. `overnight` com sinal positivo (`trade-off-real`,
 * `alarm-evento`, `triada-overnight`, ...) continua fora: alguém já triou, e
 * o veredito dessa triagem é justamente "não há o que desbloquear aqui".
 * É por isso que a classificação usa `classifyExecTrackWithRule` e não
 * `classifyExecTrack` — o `track` sozinho não distingue os dois casos.
 *
 * Pra uma candidata `sem sinal`, a leitura da thread responde algo diferente
 * das demais — não "ainda falta perguntar?", mas "a thread contradiz a
 * ausência de label?":
 *
 *   - `bloqueio-execucao` recente na thread → `bloqueio-confirmado` com
 *     `escopo: "sem-sinal"`. **É o achado de maior valor desta extensão**: o
 *     bloqueio está documentado e a LABEL está faltando. Ação do playbook
 *     não é comentar "segue valendo" (como na candidata `bloqueada`), é
 *     `route-issue.ts --track bloqueada` pra corrigir a classificação.
 *   - `decisao-editor` recente → `ja-destravada`, igual às demais.
 *   - nenhum marcador → `sem-sinal-nao-triada` (triagem, nunca pergunta).
 *
 * ## Por que a comparação NÃO usa `updatedAt` (#6961)
 *
 * A versão original comparava `decided_at`/`recorded_at` contra o
 * `updatedAt` da issue ("a decisão cobre o estado ATUAL?"). Isso quebrava
 * por construção: o PRÓPRIO comentário que grava um marcador bumpa o
 * `updatedAt` da issue para o instante do POST — sempre um pouco DEPOIS do
 * `decided_at`/`recorded_at` embutido no payload (gerado antes de o
 * comentário ser de fato enviado). Toda decisão nascia comparando
 * `decided_at < updatedAt-do-seu-próprio-post` e caía em
 * `precisa-pergunta` — não uma corrida rara, o caso normal (medição: 6/6
 * marcadores gravados em 01/09/2026 voltaram como `precisa-pergunta` na
 * varredura seguinte). E nenhuma outra causa de `updatedAt` avançar (label,
 * comentário de rodada do overnight, `route-issue.ts`) invalida de fato uma
 * decisão do editor — comparar contra ela não protegia nada.
 *
 * A comparação correta é entre os DOIS marcadores em si: uma `decisao-editor`
 * vale enquanto não houver um `bloqueio-execucao` MAIS RECENTE que ela na
 * mesma thread (e vice-versa) — "o marcador não expira por tempo, só por
 * evento" (opção 3 da issue). Como `comments` já é a thread INTEIRA (nunca
 * uma amostra — ver `commentsFetchError` abaixo), um evento que reabrisse a
 * questão apareceria como um marcador mais novo, que `latestDecisionFor`/
 * `latestExecutionBlockFor` já capturam.
 *
 * Determinístico: recebe dados já buscados (`gh issue list`/`gh issue view`
 * com `--json`), sem rede, sem `gh`. O CLI wrapper (`scripts/desbloqueia-scan.ts`)
 * é a única camada de I/O.
 *
 * ## #7343 — o comentário de revisão do Passo 2 não renova o bloqueio
 *
 * A skill `/diaria-desbloqueia` Passo 2 comenta, pra cada `bloqueioConfirmado`:
 * "Revisado por /diaria-desbloqueia — bloqueio de execução de {recorded_at}
 * ("{motivo}") segue valendo, nenhuma mudança." Comentar move o `updatedAt`
 * da issue. A versão ORIGINAL (#6628) comparava `recorded_at` contra
 * `updatedAt` ("o bloqueio cobre o estado ATUAL?"), então na execução seguinte
 * o marcador era mais antigo que o `updatedAt` e a issue caía em
 * `precisa-pergunta` — o único grupo que vira pergunta, exatamente o que a
 * skill existe pra evitar. Nada tinha de fato mudado na issue.
 *
 * #6961 corrigiu a comparação pra ser entre os DOIS marcadores, nunca
 * contra `updatedAt` — e isso corrige o sintoma: um comentário de revisão
 * sem marcador não é um evento pra essa comparação, então o bloqueio segue
 * confirmado. Premissa registrada (decisão do editor, #7343): **o único
 * sinal que renova um `bloqueio-execucao` é um NOVO marcador
 * `bloqueio-execucao` mais recente na thread** — um comentário de revisão
 * em prosa, mesmo citando o `recorded_at` no texto, nunca renova. Se um
 * estado de fato mudou, o mecanismo correto é `route-issue.ts --track
 * bloqueada` (que embute um novo marcador), não um comentário em prosa.
 */
import {
  classifyExecTrackWithRule,
  BLOCKED_LABELS_SET,
  ENGAVETADAS_LABELS,
  type ExecTrack,
  type ExecTrackInput,
} from "./issue-exec-track.ts";
import {
  ACAO_ADIADA_TETO,
  contarAdiamentosSeguidos,
  contarAgendamentosSeguidos,
  isAcaoAdiadaAtiva,
  latestAcaoAdiadaFor,
  latestDecisionFor,
  latestExecutionBlockFor,
  parseAcaoAdiadaMarkers,
  parseExecutionBlockMarkers,
  type AcaoAdiada,
  type ExecutionBlock,
  parseDecisionMarkers,
  type IssueDecision,
} from "./issue-decisions.ts";
import { isTrustedCommentAuthor } from "./trusted-comment-author.ts";
import { parseDependsOn } from "./issue-depends-on.ts";
import { hasRouteOrigem, parseRouteIssueMarkerAtStart } from "./issue-route.ts";
import type { ItemAuthor } from "./trusted-item-author.ts";
import { isClaimLifecycleComment, type GithubClaimMarker } from "./github-claim-marker.ts";

export type DesbloqueioStatus =
  | "ja-destravada"
  | "bloqueio-confirmado"
  | "bloqueio-obsoleto"
  | "precisa-pergunta"
  | "revisada-sem-mudanca"
  | "sem-sinal-nao-triada"
  | "acao-imediata-candidata"
  | "acao-adiada"
  | "decisao-destino"
  | "reivindicada"
  | "erro-leitura";

/** Claim ativa de outra sessão. `fonte: "registro"` = só no `data/sessions/`
 * (#17340), que não guarda o instante da claim (`at` ausente). */
export type ClaimDeOutraSessao = Omit<GithubClaimMarker, "at"> & { at?: string; fonte?: "registro" };

/**
 * De qual bucket do backlog a candidata veio. Determina o que "a thread não
 * tem marcador nenhum" SIGNIFICA — e portanto o que o playbook faz com ela:
 *
 *   - `bloqueada`/`develop` — alguém já determinou que há um bloqueio, e a
 *     thread não diz qual → `precisa-pergunta`.
 *   - `sem-sinal` (#7694) — ninguém classificou nada → `sem-sinal-nao-triada`,
 *     que é TRIAGEM, não pergunta.
 *   - `fora-de-rodada` (#7708) — a issue foi tirada da fila por um mecanismo
 *     paralelo (alarme de estado, decisão em prosa, sem-direção) e ninguém
 *     avaliou se existe uma ação do editor que a destrava agora →
 *     `acao-imediata-candidata` (ou `precisa-pergunta` quando a causa é
 *     `sem-direcao-acionavel`, #10122 — pergunta de direção).
 *
 * Sem este campo os três colapsariam em `precisa-pergunta`, e a bateria de
 * `AskUserQuestion` receberia o backlog inteiro.
 */
export type DesbloqueioEscopo = "bloqueada" | "develop" | "sem-sinal" | "fora-de-rodada";

export interface DesbloqueioIssueInput {
  number: number;
  title: string;
  labels: string[];
  body: string | null;
  state: string;
  /** ISO 8601 — `updatedAt` de `gh issue view --json updatedAt`. Mantido na
   * entrada por ser um campo padrão de toda leitura de issue (auditoria,
   * logging do chamador), mas `classifyDesbloqueioCandidate` NÃO o usa mais
   * na decisão do `status` (#6961 — ver docstring do módulo acima). Só
   * entra em `semMudancaDesdeUltimaRevisao` (#12546), que não muda status. */
  updatedAt: string;
  /** Bodies de TODOS os comentários da issue, na ordem — não um subconjunto.
   * Se a leitura falhou, o caller passa `[]` aqui E preenche
   * `commentsFetchError` — nunca finge que a thread está vazia. */
  comments: string[];
  /** Motivo pelo qual `comments` pode não representar a thread real (ex:
   * `gh issue view` retornou status != 0, JSON malformado). `null`/ausente
   * = leitura OK. Presente = `classifyDesbloqueioCandidate` força
   * `erro-leitura`, nunca deixa cair em `precisa-pergunta` por engano. */
  commentsFetchError?: string | null;
  /** #16365 — ver `ExecTrackInput.author`. */
  author?: ItemAuthor | null;
  /**
   * #7707 — estado da issue apontada por um `bloqueio-execucao` cuja
   * `condicao.tipo` é `"depends_on"`. Resolvido pelo CALLER (é I/O; este
   * módulo é puro), `undefined` quando não há dependência a resolver.
   *
   * `"missing"` (a issue apontada não existe) NUNCA vira `bloqueio-obsoleto`:
   * um marcador apontando pra issue inexistente é dado corrompido, e
   * tratá-lo como "dependência satisfeita" desbloquearia por engano — o
   * oposto exato do defeito que a #7707 corrige.
   */
  dependencyState: "open" | "closed" | "missing" | null;
  /** #16350 — estados de TODAS as dependências no corpo; ausente = não lido. */
  bodyDependencyStates?: ReadonlyMap<number, "open" | "closed" | "missing">;
  /** #7708 — `true` quando `on-hold`/`wontfix` também devem ser varridas
   * (`--incluir-engavetadas`). Default `false`: engavetada pelo editor não
   * se repergunta a cada rodada. */
  incluirEngavetadas?: boolean;
  /**
   * #12546 — o ÚLTIMO comentário da thread inteira, sem o filtro de autor
   * confiável que `comments` aplica (um comentário de conta sem vínculo
   * depois da revisão também é "algo novo"). `null`/ausente = thread sem
   * comentário ou o caller não informou; nos dois casos
   * `semMudancaDesdeUltimaRevisao` sai `false`.
   */
  ultimoComentario?: UltimoComentario | null;
  /** #17737 — presente só quando a thread TERMINA em comentário(s)
   * `SEM_TRABALHO_MARKER`: aí `ultimoComentario` é o último com conteúdo e o
   * `updatedAt` não serve (o comentário marcado o move), então "nada mudou"
   * sai da timeline. `timeline: null` = não lida, conta como mudança. */
  semTrabalhoDepois?: { timeline: TimelineDaIssue | null } | null;
  /** #17737 — `closedAt` mais recente entre as dependências declaradas. */
  dependenciaFechadaEm?: string | null;
  /** #16606 — claim ativa de OUTRA sessão (`assessGithubClaims().claimedByOther`,
   * resolvida pelo caller, que tem os comentários com o vínculo do autor). */
  claimDeOutraSessao?: ClaimDeOutraSessao | null;
  /** Injetável pra teste; default `new Date()`. */
  now?: Date;
}

export interface DesbloqueioCandidate {
  number: number;
  title: string;
  track: ExecTrack;
  /** Regra que decidiu o `track` (`ExecTrackResult.matched`) — o playbook
   * relata o valor MECÂNICO, nunca prosa (guard do Passo 5 da SKILL, #573). */
  matched: string;
  /**
   * De qual bucket a candidata veio — ver `DesbloqueioEscopo`. Muda a AÇÃO
   * do playbook mesmo para o MESMO status: um `bloqueio-confirmado` com
   * escopo `sem-sinal` não é "bloqueio já conhecido, só revisar", é
   * "bloqueio documentado na thread e label FALTANDO, rotear pra
   * `bloqueada`" (#7694).
   */
  escopo: DesbloqueioEscopo;
  /** #7708 — o adiamento mais recente na thread, se houver. Preenchido
   * mesmo quando o cooldown já expirou (`status` deixa de ser
   * `acao-adiada`): a repergunta cita o que já foi pedido antes em vez de
   * recomeçar do zero. */
  acaoAdiada: AcaoAdiada | null;
  /** #15308 — adiamentos seguidos da issue (`contarAdiamentosSeguidos`).
   * Preenchido em todo status, para o relatório mostrar quantas vezes a
   * pergunta já saiu com "agora não". */
  adiamentosSeguidos: number;
  /** #16400 — roteamentos para `agendada` desde a última decisão do editor. */
  agendamentosSeguidos: number;
  /** #16606 — preenchido só com status `reivindicada`. */
  claim: ClaimDeOutraSessao | null;
  status: DesbloqueioStatus;
  decision: IssueDecision | null;
  executionBlock: ExecutionBlock | null;
  /** Quantos comentários o classificador recebeu como input — prova que
   * ele não amostrou um subconjunto do que foi passado. NÃO prova, por si
   * só, que a busca capturou 100% dos comentários reais da issue (essa
   * garantia depende do caller nunca mascarar falha de leitura como lista
   * vazia — ver `commentsFetchError`). */
  commentsRead: number;
  /** Espelha `DesbloqueioIssueInput.commentsFetchError` — `null` quando a
   * leitura foi OK. */
  commentsFetchError: string | null;
  /**
   * #12546 — `true` quando o último comentário da issue já é um "Revisado
   * por /diaria-desbloqueia" (ou, no escopo `develop`, o `route-issue` da
   * própria skill para `develop`, #16605) de autor confiável e nada mudou na issue
   * depois dele (ver `semMudancaDesdeUltimaRevisao`). O playbook então NÃO
   * posta um novo comentário de revisão; a issue segue contada como
   * revisada no relatório.
   */
  semMudancaDesdeUltimaRevisao: boolean;
  /**
   * #13689 — `true` quando a issue é `ja-destravada` e a thread já tem um
   * comentário `route-issue` POSTERIOR à decisão (ordem da thread) cujo
   * track é o atual. Re-rotear empilharia um comentário idêntico por
   * rodada: o playbook só conta a issue no relatório, sem rotear nem
   * comentar. Um `acao-adiada` ativo e posterior à decisão manda a issue
   * para `acaoAdiada` (status), não para este sinal.
   */
  jaRoteadaDesdeDecisao: boolean;
  /**
   * #17828 — só em `ja-destravada` e `acao-adiada` (0 nos demais status):
   * quantos comentários com conteúdo vêm depois do último marcador
   * (decisão, bloqueio, adiamento) e do último `route-issue`. Maior que 0 =
   * ler antes de pular; não muda o status nem vira pergunta.
   */
  comentariosPosteriores: number;
  /**
   * #17902 — épicos citados no corpo ("Parte do épico #N") de uma issue que
   * só está parada por `depends-on` aberto: o playbook lê o épico antes de
   * concluir "segue esperando". `[]` nos demais casos. Números do mesmo repo
   * da candidata; não muda o status.
   */
  epicosAConferir: number[];
}

const EPICO_CITADO_RE =
  /\bparte\s+d[oe]s?\s+[*_]*(?:é|e)picos?[\s*_:]*(\[?#\d+(?:\]\([^)]*\))?(?:[*_]*(?:\s*,\s*|\s+e\s+)[*_]*\[?#\d+(?:\]\([^)]*\))?)*)/gi;

/** #17902 — números dos épicos citados como "Parte do épico #N" (ou "dos
 * épicos #1 e #2"), sem repetição. */
export function parseEpicosCitados(body: string | null | undefined, excluir?: number): number[] {
  const nums = [...(body ?? "").matchAll(EPICO_CITADO_RE)].flatMap((m) =>
    // O `(...)` de um link sai antes: a URL pode ter âncora `#123`.
    [...m[1].replace(/\]\([^)]*\)/g, "").matchAll(/#(\d+)/g)].map((n) => Number(n[1])),
  );
  return [...new Set(nums)].filter((n) => n > 0 && n !== excluir);
}

/** Label de bloqueio ou adiamento que não é a da própria dependência. */
function temBloqueioIndependente(labels: readonly string[]): boolean {
  return labels.some(
    (label) =>
      label !== "dependencia-aberta" &&
      (BLOCKED_LABELS_SET.has(label) || label === "not-this-week" || label === "next-month"),
  );
}

/** #17902 — ver `DesbloqueioCandidate.epicosAConferir`. Só dependência
 * confirmada aberta: estado não lido (`missing`) não é "esperando". */
function epicosAConferirDe(input: DesbloqueioIssueInput, executionBlock: ExecutionBlock | null): number[] {
  const aberta =
    parseDependsOn(input.body, input.number).some((n) => input.bodyDependencyStates?.get(n) === "open") ||
    (executionBlock?.condicao.tipo === "depends_on" && input.dependencyState === "open");
  if (!aberta || temBloqueioIndependente(input.labels)) return [];
  return parseEpicosCitados(input.body, input.number);
}

/** #12546 — o último comentário da thread, como o CLI o lê do `gh`. */
export interface UltimoComentario {
  body: string;
  createdAt: string | null;
  /** `isTrustedCommentAuthor` (#9752) aplicado ao comentário. */
  confiavel: boolean;
}

/** #17737 — 1ª linha do comentário de rodada que só diz que a issue não foi
 * trabalhada. Espelhado na prosa do item 44 de
 * `context/overnight-coordinator-rules.md` (teste de paridade). */
export const SEM_TRABALHO_MARKER = "<!-- diaria-sem-trabalho -->";

/** #17737 — autor confiável, marcador no INÍCIO (citação não conta) e nenhum
 * outro marcador no corpo (decisão/bloqueio/rota é conteúdo). */
export function isComentarioSemTrabalho(c: Pick<UltimoComentario, "body" | "confiavel">): boolean {
  if (!c.confiavel) return false;
  const body = c.body.trimStart();
  return body.startsWith(SEM_TRABALHO_MARKER) && !body.slice(SEM_TRABALHO_MARKER.length).includes("<!--");
}

/** #17737 — o comentário pode valer como revisão (prefixo ou rota)? Quem
 * decide de fato é `semMudancaDesdeUltimaRevisao`; aqui só se evita ler a
 * timeline à toa. */
export function podeSerRevisao(c: UltimoComentario | null): boolean {
  if (!c || !c.confiavel) return false;
  return c.body.trimStart().startsWith(REVISAO_COMMENT_PREFIX) || parseRouteIssueMarkerAtStart(c.body) !== null;
}

/** #17737 — `lastEditedAt` + `timelineItems` (ordem cronológica) da issue. */
export interface TimelineDaIssue {
  lastEditedAt: string | null;
  /** A janela lida deixou itens antigos de fora: edição ali não é vista. */
  incompleta?: boolean;
  items: Array<{
    __typename: string;
    createdAt?: string | null;
    lastEditedAt?: string | null;
    body?: string | null;
    authorAssociation?: string | null;
  }>;
}

/**
 * #17737 — depois do comentário criado em `desde`, só houve comentário marcado
 * sem edição? `CrossReferencedEvent` e `ReferencedEvent` (commit que cita a
 * issue) são ignorados porque não movem o `updatedAt` (conferido em 29/12/2026
 * na #12546 e na #17146); qualquer outro evento, corpo ou comentário editado,
 * ou janela que não cobre a thread inteira, é mudança.
 */
export function soSemTrabalhoDesde(timeline: TimelineDaIssue | null, desde: string): boolean {
  if (!timeline || timeline.incompleta) return false;
  const marco = Date.parse(desde);
  if (Number.isNaN(marco)) return false;
  const editadoDepois = (v: string | null | undefined) => !!v && !(Date.parse(v) <= marco);
  if (editadoDepois(timeline.lastEditedAt)) return false;
  if (timeline.items.some((i) => editadoDepois(i.lastEditedAt))) return false;
  const inicio = timeline.items.findIndex((i) => i.__typename === "IssueComment" && i.createdAt === desde);
  if (inicio < 0) return false;
  return timeline.items.slice(inicio + 1).every(
    (i) =>
      i.__typename === "CrossReferencedEvent" ||
      i.__typename === "ReferencedEvent" ||
      (i.__typename === "IssueComment" &&
        isComentarioSemTrabalho({ body: i.body ?? "", confiavel: isTrustedCommentAuthor(i) })),
  );
}

/** Início do comentário de revisão que a skill posta (Passo 2 / Passo 3b
 * destino b): `Revisado por /diaria-desbloqueia (08/11): …`. */
export const REVISAO_COMMENT_PREFIX = "Revisado por /diaria-desbloqueia";

/**
 * #12546 — folga entre o `createdAt` do comentário de revisão e o
 * `updatedAt` da issue. O próprio POST do comentário move o `updatedAt`
 * para o mesmo instante (medido em 10/11/2026: 0-1 s de diferença na
 * #10731 e na #11720). Qualquer evento posterior (label, edição do corpo,
 * mudança de estado, comentário novo) empurra o `updatedAt` para além da
 * folga.
 */
export const REVISAO_UPDATED_AT_TOLERANCE_MS = 120_000;

/**
 * #12546 — a issue não mudou desde o último comentário de revisão do
 * `/diaria-desbloqueia`?
 *
 * Usa o `updatedAt` da issue como relógio de "algo aconteceu": o GitHub o
 * move em comentário novo, label, edição de corpo/título e mudança de
 * estado. Se o último comentário é a revisão e o `updatedAt` não passou
 * dele (mais a folga), nada aconteceu desde então.
 *
 * #17737 — com `semTrabalhoDepois`, o `updatedAt` é trocado pela timeline
 * (`soSemTrabalhoDesde`). Dependência fechada depois da revisão é mudança.
 *
 * Fica `false` (e o playbook comenta como antes) quando:
 *   - falta dado (sem último comentário, datas ausentes ou inválidas);
 *   - o último comentário não é a revisão, ou é de autor não confiável
 *     (#9752: qualquer conta pode escrever o prefixo num repo público);
 *   - o status é `erro-leitura` ou `bloqueio-obsoleto` (o estado mudou por
 *     definição: a dependência fechou);
 *   - a dependência declarada não foi resolvida (`missing`): sem
 *     confirmação, não se afirma "nada mudou".
 *
 * Mudança de dependência que fecha NÃO move o `updatedAt` desta issue; é
 * coberta pelo status (`bloqueio-obsoleto`). Mudança de toggle em `data/`
 * também não; quem a pega é `check-decision-state-drift.ts`, que o
 * playbook continua rodando antes de pular o comentário.
 *
 * #16605 — com `rotaComoRevisao`, um `route-issue` desse track com origem
 * `desbloqueia` (autor confiável) como último comentário vale como a revisão.
 * Rota de outra rodada não conta: a issue mandada para `develop` à espera do
 * editor tem que continuar sendo perguntada.
 */
export function semMudancaDesdeUltimaRevisao(
  input: Pick<
    DesbloqueioIssueInput,
    "updatedAt" | "ultimoComentario" | "dependencyState" | "semTrabalhoDepois" | "dependenciaFechadaEm"
  >,
  status: DesbloqueioStatus,
  rotaComoRevisao: "develop" | null = null,
): boolean {
  if (status === "erro-leitura" || status === "bloqueio-obsoleto") return false;
  if (input.dependencyState === "missing") return false;
  const ultimo = input.ultimoComentario;
  if (!ultimo || !ultimo.confiavel || !ultimo.createdAt) return false;
  const roteada =
    rotaComoRevisao !== null &&
    parseRouteIssueMarkerAtStart(ultimo.body) === rotaComoRevisao &&
    hasRouteOrigem(ultimo.body, "desbloqueia");
  if (!roteada && !ultimo.body.trimStart().startsWith(REVISAO_COMMENT_PREFIX)) return false;
  const criado = Date.parse(ultimo.createdAt);
  if (input.dependenciaFechadaEm && !(Date.parse(input.dependenciaFechadaEm) <= criado)) return false;
  if (input.semTrabalhoDepois) return soSemTrabalhoDesde(input.semTrabalhoDepois.timeline, ultimo.createdAt);
  const atualizado = Date.parse(input.updatedAt);
  if (Number.isNaN(criado) || Number.isNaN(atualizado)) return false;
  return atualizado - criado <= REVISAO_UPDATED_AT_TOLERANCE_MS;
}

/**
 * Resolve de qual bucket a issue veio, ou `null` se ela está fora do escopo
 * desta skill. Puro — separado de `classifyDesbloqueioCandidate` pra o CLI
 * poder filtrar na passada 1 (antes de gastar um `gh issue view` por
 * candidata) usando exatamente a mesma regra que o miolo aplica depois.
 */
export function resolveDesbloqueioEscopo(
  input: Pick<DesbloqueioIssueInput, "labels" | "body" | "state" | "incluirEngavetadas" | "now" | "author">,
): { escopo: DesbloqueioEscopo; track: ExecTrack; matched: string } | null {
  const trackInput: ExecTrackInput = {
    labels: input.labels,
    body: input.body,
    state: input.state,
    author: input.author,
    now: input.now,
  };
  const { track, matched } = classifyExecTrackWithRule(trackInput);
  // Vetada pela whitelist AAARRR: destrava editando `aarrr-whitelist.json`,
  // não respondendo pergunta — nunca vira candidata a AskUserQuestion.
  if (matched === "label:aarrr-fora-da-whitelist") return null;
  // #16365: autor sem vínculo só destrava com a label `autor-aceito`; resposta
  // a pergunta não muda a trilha, então nunca vira candidata. O CLI a lista no
  // grupo `autorSemVinculo`.
  if (matched === "author:sem-vinculo") return null;
  if (track === "bloqueada" || track === "develop") return { escopo: track, track, matched };
  // #7694 — `overnight` só entra pelo bucket `·sem sinal`. Com sinal
  // positivo (trade-off-real, alarm-evento, triada-overnight) já foi triado.
  if (track === "overnight" && matched === "default") return { escopo: "sem-sinal", track, matched };
  if (track === "fora-de-rodada") {
    // #7708 — `on-hold`/`wontfix` são engavetamento deliberado do editor;
    // só entram sob pedido explícito. As demais causas de `fora-de-rodada`
    // (alarme de estado, decisão em prosa, sem-direção) entram sempre.
    const engavetada = input.labels.some((l) => ENGAVETADAS_LABELS.has(l));
    if (engavetada && !input.incluirEngavetadas) return null;
    // Issue FECHADA também classifica `fora-de-rodada` (`state:closed`) e
    // nunca é candidata a nada — o filtro de escopo é sobre backlog ABERTO.
    if (matched === "state:closed") return null;
    return { escopo: "fora-de-rodada", track, matched };
  }
  return null;
}

/**
 * Classifica uma issue candidata. Devolve `null` quando ela está fora do
 * escopo desta skill — ver `resolveDesbloqueioEscopo` para a regra exata.
 */
export function classifyDesbloqueioCandidate(input: DesbloqueioIssueInput): DesbloqueioCandidate | null {
  const escopoInfo = resolveDesbloqueioEscopo(input);
  if (!escopoInfo) return null;
  const { escopo, track, matched } = escopoInfo;

  if (input.commentsFetchError) {
    return {
      number: input.number,
      title: input.title,
      track,
      matched,
      escopo,
      acaoAdiada: null,
      adiamentosSeguidos: 0,
      agendamentosSeguidos: 0,
      claim: null,
      status: "erro-leitura",
      decision: null,
      executionBlock: null,
      commentsRead: input.comments.length,
      commentsFetchError: input.commentsFetchError,
      semMudancaDesdeUltimaRevisao: false,
      jaRoteadaDesdeDecisao: false,
      comentariosPosteriores: 0,
      epicosAConferir: [],
    };
  }

  const decision = latestDecisionFor(input.comments);
  // #15920 — um `route-issue` para fora de `bloqueada` posterior ao marcador
  // `bloqueio-execucao` torna o bloqueio obsoleto: quem rotea assim tirou a
  // issue do bloqueio de propósito (a label sumiu junto). Sem isto, a issue
  // roteada para `overnight` sem `--motivo` voltava como `sem-sinal` +
  // `bloqueio-confirmado` e o Passo 2 a devolvia a `bloqueada`.
  const executionBlockBruto = latestExecutionBlockFor(input.comments);
  const executionBlock =
    executionBlockBruto && bloqueioSupersedidoPorRoute(input.comments, executionBlockBruto)
      ? null
      : executionBlockBruto;
  const acaoAdiada = latestAcaoAdiadaFor(input.comments);
  const adiamentoSuprime = isAcaoAdiadaAtiva(acaoAdiada, {
    now: input.now,
    blocoMaisRecente: executionBlock,
  });

  // #6961: comparação é entre os dois marcadores, nunca contra
  // `input.updatedAt` (ver docstring do módulo — o próprio POST do
  // marcador bumpa `updatedAt` para depois do timestamp embutido nele,
  // tornando `decided_at >= updatedAt` insatisfazível por construção).
  // Marcador MAIS RECENTE (por `decided_at`/`recorded_at`) vence; empate
  // favorece a decisão (sinal mais forte — resolução explícita do editor).
  let status = decideStatus({ decision, executionBlock, adiamentoSuprime, escopo, input });
  let jaRoteadaDesdeDecisao =
    status === "ja-destravada" && decision !== null && roteadaDesdeDecisao(input.comments, decision, track);
  // #15898 — `acao-adiada` ativo e posterior à decisão vence `ja-destravada`
  // roteada ou não (e com qualquer track no último `route-issue`): o cooldown
  // vale mesmo quando o track atual difere do citado pelo route-issue.
  if (
    status === "ja-destravada" &&
    adiamentoSuprime &&
    acaoAdiada !== null &&
    decision !== null &&
    acaoAdiada.pedido_em > decision.decided_at
  ) {
    status = "acao-adiada";
    // #13704 — o sinal só vale para `ja-destravada` (docstring do campo):
    // com o status sobreposto, um consumidor que lesse a flag primeiro
    // trataria a issue como já roteada e pularia o tratamento do adiamento.
    jaRoteadaDesdeDecisao = false;
  }

  const bodyDeps = parseDependsOn(input.body, input.number);
  const bodyDepMissing = bodyDeps.some((n) => {
    const state = input.bodyDependencyStates?.get(n);
    return state === undefined || state === "missing";
  });
  const rotaComoRevisao = escopo === "develop" ? "develop" : null;
  const semMudanca = !bodyDepMissing && semMudancaDesdeUltimaRevisao(input, status, rotaComoRevisao);
  // #15009 — `develop` já revisada e intocada não volta à bateria. Só esse
  // escopo: nos outros, `precisa-pergunta` é bloqueio ou direção em aberto.
  if (status === "precisa-pergunta" && escopo === "develop" && semMudanca) {
    status = "revisada-sem-mudanca";
  }

  // #15308 — teto de adiamentos: a pergunta que ia sair de novo vira
  // decisão de destino. `acao-adiada` (cooldown ativo) não entra: ali não
  // sai pergunta nenhuma, e o teto só muda a pergunta que SAIRIA.
  const { seguidos } = contarAdiamentosSeguidos(input.comments);
  if (seguidos >= ACAO_ADIADA_TETO && escopo !== "sem-sinal" && STATUS_CONVERTIDO_NO_TETO.has(status)) {
    status = "decisao-destino";
  }
  // #16400 — renovada em `agendada` sem critério novo: pergunta o destino
  // mesmo com decisão antiga na thread. Vale em `sem-sinal`, que é onde cai a
  // `agendada` sem label quando a data vence.
  const agendamentos = contarAgendamentosSeguidos(input.comments);
  // Só enquanto `agendada` é a rota vigente: `bloqueada`/`develop`/outra depois
  // significa que o critério mudou.
  if (
    agendamentos >= ACAO_ADIADA_TETO &&
    STATUS_CONVERTIDO_POR_AGENDAMENTO.has(status) &&
    ultimaRota(input.comments) === "agendada"
  ) {
    // `bloqueio-confirmado` em `sem-sinal` é label faltando: corrigir antes.
    if (!(escopo === "sem-sinal" && status === "bloqueio-confirmado")) {
      status = "decisao-destino";
      jaRoteadaDesdeDecisao = false;
    }
  }
  // #16606 — trabalho em curso de outra sessão vence qualquer triagem.
  const claim = input.claimDeOutraSessao ?? null;
  if (claim) {
    status = "reivindicada";
    jaRoteadaDesdeDecisao = false;
  }

  return {
    number: input.number,
    title: input.title,
    track,
    matched,
    escopo,
    acaoAdiada,
    adiamentosSeguidos: seguidos,
    agendamentosSeguidos: agendamentos,
    claim,
    status,
    decision,
    executionBlock,
    commentsRead: input.comments.length,
    commentsFetchError: null,
    semMudancaDesdeUltimaRevisao: semMudanca,
    jaRoteadaDesdeDecisao,
    comentariosPosteriores:
      status === "ja-destravada" || status === "acao-adiada" ? contarComentariosPosteriores(input.comments) : 0,
    epicosAConferir: status === "reivindicada" ? [] : epicosAConferirDe(input, executionBlock),
  };
}

/** #15308 — status cuja próxima ação seria pedir ao editor (ou revisar sem
 * pedir) a mesma pendência de novo. São os que o teto converte em
 * `decisao-destino`. `ja-destravada` não entra (a decisão já existe e zera a
 * contagem); `bloqueio-obsoleto` não entra (o estado mudou). */
const STATUS_CONVERTIDO_NO_TETO: ReadonlySet<DesbloqueioStatus> = new Set<DesbloqueioStatus>([
  "precisa-pergunta",
  "acao-imediata-candidata",
  "bloqueio-confirmado",
  "revisada-sem-mudanca",
]);

/** #16400 — o teto de agendamentos também converte `ja-destravada` (a decisão é
 * anterior aos agendamentos, senão a contagem seria zero) e a triagem. */
const STATUS_CONVERTIDO_POR_AGENDAMENTO: ReadonlySet<DesbloqueioStatus> = new Set<DesbloqueioStatus>([
  ...STATUS_CONVERTIDO_NO_TETO,
  "ja-destravada",
  "sem-sinal-nao-triada",
]);

/** Track do último comentário `route-issue` da thread, ou `null`. */
function ultimaRota(comments: readonly string[]): string | null {
  for (let i = comments.length - 1; i >= 0; i--) {
    const t = parseRouteIssueMarkerAtStart(comments[i]);
    if (t !== null) return t;
  }
  return null;
}

/** #17828 — ver `DesbloqueioCandidate.comentariosPosteriores`. `comments` já
 * chega filtrado por autor confiável, por isso `confiavel: true`. */
function contarComentariosPosteriores(comments: readonly string[]): number {
  let marco = -1;
  comments.forEach((body, i) => {
    if (
      parseRouteIssueMarkerAtStart(body) !== null ||
      parseDecisionMarkers([body]).length > 0 ||
      parseExecutionBlockMarkers([body]).length > 0 ||
      parseAcaoAdiadaMarkers([body]).length > 0
    ) {
      marco = i;
    }
  });
  if (marco < 0) return 0;
  return comments
    .slice(marco + 1)
    .filter(
      (body) =>
        !isClaimLifecycleComment(body) &&
        !isComentarioSemTrabalho({ body, confiavel: true }) &&
        !body.trimStart().startsWith(REVISAO_COMMENT_PREFIX),
    ).length;
}

/**
 * #13689 — o ÚLTIMO comentário `route-issue` da thread vem depois do
 * comentário da decisão mais recente e declara o track atual? Compara por
 * posição na thread (o marcador de rota não carrega timestamp).
 */
function roteadaDesdeDecisao(comments: readonly string[], decision: IssueDecision, track: ExecTrack): boolean {
  let decisionIdx = -1;
  let routeIdx = -1;
  let routeTrack: string | null = null;
  comments.forEach((body, i) => {
    if (parseDecisionMarkers([body]).some((d) => d.decided_at === decision.decided_at)) decisionIdx = i;
    const t = parseRouteIssueMarkerAtStart(body);
    if (t !== null) {
      routeIdx = i;
      routeTrack = t;
    }
  });
  return decisionIdx >= 0 && routeIdx > decisionIdx && routeTrack === track;
}

/**
 * #15920 — existe, DEPOIS do comentário do `bloqueio-execucao` dado, um
 * comentário `route-issue` (marcador no início) cujo track não é `bloqueada`
 * nem `agendada`? Compara por posição na thread, como `roteadaDesdeDecisao`
 * (o marcador de rota não carrega timestamp). Um `route-issue --track
 * bloqueada` novo embute um novo marcador de bloqueio, que passa a ser o
 * mais recente e portanto não é supersedido.
 */
function bloqueioSupersedidoPorRoute(comments: readonly string[], block: ExecutionBlock): boolean {
  let blockIdx = -1;
  comments.forEach((body, i) => {
    if (parseExecutionBlockMarkers([body]).some((b) => b.recorded_at === block.recorded_at)) blockIdx = i;
  });
  if (blockIdx < 0) return false;
  for (let i = blockIdx + 1; i < comments.length; i++) {
    const t = parseRouteIssueMarkerAtStart(comments[i]);
    if (t !== null && t !== "bloqueada" && t !== "agendada") return true;
  }
  return false;
}

function decideStatus(args: {
  decision: IssueDecision | null;
  executionBlock: ExecutionBlock | null;
  adiamentoSuprime: boolean;
  escopo: DesbloqueioEscopo;
  input: DesbloqueioIssueInput;
}): DesbloqueioStatus {
  const { decision, executionBlock, adiamentoSuprime, escopo, input } = args;

  // Decisão do editor mais recente que o bloqueio resolve a issue INTEIRA —
  // vence inclusive um adiamento ativo (o adiamento é sobre uma ação
  // pendente; a decisão diz que não há mais o que pender).
  if (decision && (!executionBlock || decision.decided_at >= executionBlock.recorded_at)) {
    return "ja-destravada";
  }

  if (executionBlock && (!decision || executionBlock.recorded_at > decision.decided_at)) {
    // #7707 — a condição declarada já foi satisfeita: a issue de que este
    // bloqueio dependia FECHOU. O bloqueio é obsoleto, não válido. Só
    // `"closed"` conta: `"missing"` é marcador podre (ver `dependencyState`)
    // e `"open"`/ausente mantêm o bloqueio de pé.
    if (executionBlock.condicao.tipo === "depends_on" && input.dependencyState === "closed") {
      return "bloqueio-obsoleto";
    }
    // Um adiamento ativo não apaga o bloqueio — só suprime a REPERGUNTA.
    // O `executionBlock` continua no candidate pra o relatório mostrar por
    // que a issue está parada.
    return adiamentoSuprime ? "acao-adiada" : "bloqueio-confirmado";
  }

  if (adiamentoSuprime) return "acao-adiada";

  // #16350 — o corpo só explica a label dedicada de dependência.
  // Outros bloqueios e adiamentos precisam de avaliação independente.
  const bloqueioIndependente = temBloqueioIndependente(input.labels);
  // Sem marcador de bloqueio, o corpo também documenta a condição.
  // Só todas fechadas tornam o bloqueio obsoleto; estado não lido nunca libera.
  const bodyDeps = escopo === "bloqueada" ? parseDependsOn(input.body, input.number) : [];
  if (input.labels.includes("dependencia-aberta") && !bloqueioIndependente && bodyDeps.length > 0) {
    return bodyDeps.every((n) => input.bodyDependencyStates?.get(n) === "closed")
      ? "bloqueio-obsoleto"
      : "bloqueio-confirmado";
  }

  // Sem marcador nenhum, o destino depende do BUCKET de origem — ver
  // `DesbloqueioEscopo`. Colapsar os três em `precisa-pergunta` jogaria o
  // backlog inteiro na bateria de `AskUserQuestion`, contra #5321.
  if (escopo === "sem-sinal") return "sem-sinal-nao-triada";
  if (escopo === "fora-de-rodada") {
    // #10122 — `sem-direcao-acionavel` é falta de CRITÉRIO, não de ação no
    // teclado: a pergunta certa é de direção ("qual o critério?"), que é a
    // bateria do Passo 3. Mandá-la só pro 3b (ação imediata) deixava essas
    // issues sem nenhuma superfície que perguntasse ao editor.
    if (input.labels.includes(SEM_DIRECAO_LABEL)) return "precisa-pergunta";
    return "acao-imediata-candidata";
  }
  return "precisa-pergunta";
}

/** #10122 — label que `route-issue --track fora-de-rodada --motivo sem-direcao`
 * aplica (`MOTIVO_LABEL["sem-direcao"]` em `issue-route.ts`). */
export const SEM_DIRECAO_LABEL = "sem-direcao-acionavel";

/** #15309 — uma issue fora do escopo do scan, com o track mecânico. */
export interface ForaDoEscopoItem {
  number: number;
  track: ExecTrack;
  /** Regra que decidiu o `track` (`ExecTrackResult.matched`). */
  matched: string;
}

/** #15309 — track mecânico (`classifyExecTrackWithRule`) de uma issue que
 * saiu do escopo. Puro; mesmo input de `resolveDesbloqueioEscopo`. */
export function foraDoEscopoItem(
  input: Pick<DesbloqueioIssueInput, "number" | "labels" | "body" | "state" | "now" | "author">,
): ForaDoEscopoItem {
  const { track, matched } = classifyExecTrackWithRule({
    labels: input.labels,
    body: input.body,
    state: input.state,
    author: input.author,
    now: input.now,
  });
  return { number: input.number, track, matched };
}

export interface DesbloqueioScanReport {
  jaDestravadas: DesbloqueioCandidate[];
  bloqueioConfirmado: DesbloqueioCandidate[];
  precisaPergunta: DesbloqueioCandidate[];
  /** #15009 — `develop` sem marcador, já revisada e sem mudança desde então.
   * Não gera pergunta nem comentário. */
  revisadasSemMudanca: DesbloqueioCandidate[];
  /** #7707 — o bloqueio declarava depender de outra issue, e essa issue já
   * FECHOU. A condição foi satisfeita; o bloqueio é obsoleto. O playbook
   * roteia pra fora de `bloqueada`, nunca comenta "segue valendo". */
  bloqueioObsoleto: DesbloqueioCandidate[];
  /** #7694 — candidatas do bucket `overnight ·sem sinal` cuja thread não tem
   * marcador nenhum: ninguém triou. NÃO viram pergunta — o playbook lê
   * título+corpo e roteia (`triada-overnight` quando confirma o overnight,
   * `bloqueada`/`develop` quando descobre um bloqueio que faltava rotular). */
  semSinalNaoTriadas: DesbloqueioCandidate[];
  /** #7708 — candidatas do bucket `fora-de-rodada` (alarme de estado,
   * decisão em prosa, sem-direção) que ninguém avaliou pra ação imediata do
   * editor. O playbook lê e decide quais viram um pedido "faça isto agora";
   * as que não forem acionáveis ficam como estão, sem comentário. */
  acaoImediataCandidatas: DesbloqueioCandidate[];
  /** #7708 — já pedimos a ação e o editor adiou; o cooldown
   * (`ACAO_ADIADA_COOLDOWN_DAYS`) ainda vale. **Nunca** vira pergunta — é o
   * grupo que impede a skill de repetir as mesmas ~22 perguntas por rodada
   * e queimar a paciência do editor em duas execuções. */
  acaoAdiada: DesbloqueioCandidate[];
  /** #15308 — 3+ adiamentos seguidos e o cooldown vencido: o playbook
   * pergunta o DESTINO da issue (engavetar, agendar, manter com motivo),
   * nunca mais um "já fez?". */
  decisaoDestino: DesbloqueioCandidate[];
  /** #16606 — claim ativa de outra sessão. Só entra na contagem do relatório:
   * sem pergunta, sem comentário, sem `route-issue`. */
  reivindicadas: DesbloqueioCandidate[];
  /** Leitura da thread falhou — NUNCA entra na bateria de perguntas (ver
   * docstring de `erro-leitura` acima). O chamador reporta e sugere retry. */
  erroLeitura: DesbloqueioCandidate[];
  /** Issues varridas fora do escopo desta skill (`agendada`, `epica`,
   * `overnight` já triado, e `fora-de-rodada` engavetada) — só o número, pra
   * auditoria de cobertura. */
  foraDoEscopo: number[];
  /**
   * #15309 — o track mecânico de cada issue de `foraDoEscopo`, na mesma
   * ordem. Existe para o guard do Passo 5 da skill (citar o `track` antes de
   * escrever "pronto pro 300"): uma issue recém-roteada para `overnight`
   * (`triada-overnight`) ou `agendada` sai do escopo do scan, e sem este
   * campo o número pelado não dizia o track. `foraDoEscopo` segue `number[]`
   * para não mudar a forma do JSON que os consumidores já leem.
   */
  foraDoEscopoTracks: ForaDoEscopoItem[];
  /**
   * #7711 review — dependências (no corpo `depends-on` ou em `condicao.tipo === "depends_on"`) cujo
   * estado NÃO deu pra resolver: issue inexistente, `gh` sem rede, token
   * expirado, JSON malformado. Todas resolvem pra `"missing"`, que nunca
   * desbloqueia — direção segura —, mas sem este campo a diferença entre
   * "dependência genuinamente aberta" e "não deu pra checar" não chegava a
   * quem consome o JSON, e uma falha sistêmica de rede virava um relatório
   * "nada mudou" indistinguível de uma rodada limpa.
   *
   * Preenchido pelo CLI (`runDesbloqueioScan`), não por
   * `scanDesbloqueioCandidates` — o miolo puro não faz I/O e não tem como
   * saber. Vazio quando não houve dependência a resolver OU todas
   * resolveram.
   */
  dependenciasNaoResolvidas?: number[];
}

/**
 * Agrupa um lote de issues já buscadas (corpo + labels + TODOS os
 * comentários, ou o erro de por que não deu pra buscar) nos 11 destinos +
 * fora-de-escopo. Ordem de entrada preservada dentro de cada grupo.
 */
/**
 * As chaves de `DesbloqueioScanReport` que são LISTA DE CANDIDATAS.
 *
 * Filtra por TIPO do valor, não por nome de campo (achado do
 * type-design-analyzer no review da PR #7711): a versão anterior era
 * `Exclude<keyof DesbloqueioScanReport, "foraDoEscopo">`, que depende de um
 * literal de string. Renomear `foraDoEscopo` tornaria o `Exclude` um no-op
 * SILENCIOSO — o TS não reclama de excluir uma chave que não existe —, e
 * `number[]` passaria a ser um destino "válido" pro `push` de um
 * `DesbloqueioCandidate`, quebrando só em runtime. O mapped type sobrevive
 * a rename e a campos novos não-candidata sem tocar nada.
 */
type DesbloqueioGroupKey = {
  [K in keyof DesbloqueioScanReport]-?: DesbloqueioScanReport[K] extends DesbloqueioCandidate[] ? K : never;
}[keyof DesbloqueioScanReport];

const STATUS_TO_GROUP = {
  "ja-destravada": "jaDestravadas",
  "bloqueio-confirmado": "bloqueioConfirmado",
  "bloqueio-obsoleto": "bloqueioObsoleto",
  "precisa-pergunta": "precisaPergunta",
  "revisada-sem-mudanca": "revisadasSemMudanca",
  "sem-sinal-nao-triada": "semSinalNaoTriadas",
  "acao-imediata-candidata": "acaoImediataCandidatas",
  "acao-adiada": "acaoAdiada",
  "decisao-destino": "decisaoDestino",
  reivindicada: "reivindicadas",
  "erro-leitura": "erroLeitura",
} as const satisfies Record<DesbloqueioStatus, DesbloqueioGroupKey>;

export function scanDesbloqueioCandidates(inputs: readonly DesbloqueioIssueInput[]): DesbloqueioScanReport {
  const report: DesbloqueioScanReport = {
    jaDestravadas: [],
    bloqueioConfirmado: [],
    precisaPergunta: [],
    revisadasSemMudanca: [],
    bloqueioObsoleto: [],
    semSinalNaoTriadas: [],
    acaoImediataCandidatas: [],
    acaoAdiada: [],
    decisaoDestino: [],
    reivindicadas: [],
    erroLeitura: [],
    foraDoEscopo: [],
    foraDoEscopoTracks: [],
  };
  for (const input of inputs) {
    const candidate = classifyDesbloqueioCandidate(input);
    if (!candidate) {
      report.foraDoEscopo.push(input.number);
      report.foraDoEscopoTracks.push(foraDoEscopoItem(input));
      continue;
    }
    // Mapa exaustivo status→grupo: `satisfies Record<DesbloqueioStatus, …>`
    // faz o compilador exigir uma entrada nova sempre que a união crescer.
    // A versão anterior era uma cadeia de if/else com `precisaPergunta` como
    // fallback silencioso — um status novo caía lá sem ninguém notar, que é
    // o pior destino possível (vira pergunta ao editor por omissão).
    const grupo = STATUS_TO_GROUP[candidate.status];
    report[grupo].push(candidate);
  }
  return report;
}
