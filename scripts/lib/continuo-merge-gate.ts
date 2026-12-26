/**
 * continuo-merge-gate.ts (#6926)
 *
 * Lógica PURA/testável do gate de merge autônomo de `continuo-pr-review.sh`
 * — o script bash (não o modelo, ver docstring dele) decide se mergeia a PR
 * que acabou de revisar. Módulo puro, mesmo padrão de `pr-checks-gate.ts`/
 * `pr-review-authenticity.ts`: todo I/O (chamadas `gh`, `git log`) fica no
 * entrypoint CLI (`scripts/check-continuo-merge-gate.ts`); este arquivo só
 * decide a partir dos dados já coletados.
 *
 * ## Por que existe
 *
 * Até o #6926, `gh pr merge` estava fora do `--allowedTools` da sessão de
 * review (#6864/#6865) e o ÚNICO merger de PR `continuo/*` era o pickup do
 * `/diaria-overnight` (#6823) — que só roda quando o editor inicia uma
 * rodada manualmente. PR #6901 (01/09/2026): 10h29 com review independente
 * `verdict=pass`, CI 100% verde, `mergeable=MERGEABLE`, e nenhum merger
 * rodando — mergeada à mão pelo editor. O #6926 dá autoridade de merge ao
 * `continuo-pr-review.sh`, SEM tirar `gh pr merge` do `--allowedTools`
 * (isso continua fora, e `test/continuo-pr-review-never-merges.test.ts`
 * continua verde e intocado): o modelo emite veredito estruturado
 * (`verdict=approve|reject` no marcador que já escreve, ver
 * `scripts/lib/pr-review-authenticity.ts`), e é o SCRIPT BASH, depois que a
 * sessão do modelo já saiu, que decide mergear — nunca uma ferramenta que o
 * modelo invoca. Um modelo persuadido a "aprovar" uma PR ruim não consegue
 * mergear nada sozinho: ele só grava um veredito que passa por MAIS 8
 * portões determinísticos (lista abaixo), todos fail-closed, antes que
 * qualquer `gh pr merge` rode.
 *
 * ## Por que não contradiz o #6864
 *
 * O #6864 proibiu merge porque avaliador e avaliado eram o MESMO processo,
 * mesma credencial `gh`. Aqui não são: quem abre a PR `continuo/*` é o
 * tick (`hermes-diaria-continuo`, cron próprio); quem revisa e decide
 * mergear é ESTE script (`continuo-pr-review.sh`, cron separado, prompt e
 * escopo de ferramentas diferentes) — a mesma separação avaliador/avaliado
 * que já vale hoje pro pickup do `/diaria-overnight`.
 *
 * ## Ordem dos portões (primeira condição que decide vence)
 *
 * 0. origem (#16364): PR de fork, autor sem vínculo (fora de
 *    OWNER/MEMBER/COLLABORATOR e do bot dos workflows) ou qualquer um dos
 *    dois desconhecido → `escalate`, antes de todo o resto.
 * 1. `superseded` — issue(s) já fechada(s) por outra coisa → `reject`
 *    incondicional, ANTES até do veredito da revisão (não importa o que o
 *    review achou: não há mais nada útil a mergear, #6238).
 * 1a. Draft ou `bloqueio-execucao` (ou estado desconhecido) →
 *    `escalate`, sem promoção automática a ready (#12684).
 * 1b. PR retida para o editor (#10278 — label `retido-para-editor` ou
 *    marcador no corpo, ver `scripts/lib/pr-retido-para-editor.ts`; `null`
 *    = labels ilegíveis, fail-closed) → `escalate`. VEM ANTES do veredito
 *    e de todo o resto: outra trilha (overnight, editor) já decidiu que a
 *    PR não sai sem o editor, e nenhum `approve` do review raso desta
 *    sessão revoga isso. Não é `reject` — a PR pode estar ótima, só não é
 *    decisão desta trilha. Incidente de origem: PR #10221, retida pelo
 *    overnight 261014b em prosa de comentário e mergeada pelo continuo.
 * 2. `reviewedHeadSha` desconhecido (`null` — nenhum review independente
 *    encontrado, ou marcador legado sem o campo `head=`, #6926) →
 *    `escalate`. Sem SHA revisado não há como saber SE o HEAD atual é o
 *    mesmo que foi revisado — nunca assumir que sim. VEM ANTES do
 *    veredito `reject`: um review que rejeitou um HEAD sem que o SHA
 *    revisado seja conhecido não pode ser permanentemente rejeitado — o
 *    próximo tick re-revisa (#8376).
 * 3. HEAD mudou depois do início da revisão (`currentHeadSha !==
 *    reviewedHeadSha` — corrida do #5716 aplicada aqui: a revisão não
 *    cobre commits pós-revisão) → `escalate` (não `reject` — a PR pode
 *    estar ótima, só precisa de review de novo no SHA novo; o próximo tick
 *    do cron cobre isso). VEM ANTES do veredito `reject`: rejeitar um HEAD
 *    que já não é o atual congela a PR na fila para sempre (#8376) — o
 *    author só conserta a divergência (rebase) e o reject já está gravado,
 *    então o próximo tick vê `verdict=reject` e rejeita de novo sem
 *    jamais chegar ao portão de staleness.
 * 4. veredito da revisão == `reject` → `reject`. Só chega aqui quando o SHA
 *    revisado é conhecido (portão 2) E bate com o HEAD atual (portão 3) —
 *    ou seja, é um reject genuine, cobrindo o HEAD de fato. Rejeitar um
 *    review stale (HEAD divergente) aqui foi o bug da fila de PRs sem
 *    merge (#8376): na ordem antiga o portão de `verdict === "reject"`
 *    vinha antes dos de staleness e capturava reject de reviews obsoletos.
 * 5. caminho sensível (guard fail-closed: `null`/erro conta como sensível)
 *    → `escalate` — revisão humana.
 * 6. CI não `pass` → `escalate` — não decide sozinho enquanto CI não
 *    resolveu (vermelho, pendente, erro, ou bloqueado por conflito).
 * 7. `mergeable !== "MERGEABLE"` → `escalate` — GitHub ainda não confirmou
 *    que dá pra mergear sem conflito.
 * 8. tamanho de diff desconhecido → `escalate` — não adivinha.
 * 9. diff ≥ limiar (reusa `EFFORT_DIFF_LINE_THRESHOLD` de
 *    `.claude/hooks/pr-create-review.mjs`, #4813/#6393 — não inventa limiar
 *    novo) → `escalate` — a revisão desta sessão é rasa por design (Sonnet,
 *    `--effort low`), só decide sobre o que consegue julgar; diff grande
 *    fica pro overnight/editor.
 * 9a. sem `verdict=approve` explícito → `escalate`.
 * 9a2. o review lista finding de confiança alta, qualquer severidade (ou não
 *    foi achado para conferir) → `escalate`, mesmo com `approve` (#17079,
 *    regra #5251 do CLAUDE.md).
 * 9b. thread de review aberta, ou threads ilegíveis (`null`) → `escalate`
 *    (#15008): o ruleset exige threads resolvidas, então o merge falharia a
 *    cada tick.
 * 10. nada do acima → `merge`.
 *
 * ## Invariante #8376 (ordem dos portões 2/3 × 4)
 *
 * Os portões de staleness (2 e 3) vêm antes do `reject` (4) por uma razão
 * específica e não por hierarquia de severidade: um `reject` é um veredito
 * **gravado** — `continuo-pr-review.sh` comenta na PR e aplica a label
 * `continuo-rejeitado` (idempotente, mas permanente). Um review stale é um
 * veredito legítimo que cobriu um HEAD que já não é o atual: a PR foi
 * alterada pelo author (rebase) depois de a revisão ter rodado. Rejeitar
 * isso de forma permanente é o que prende a fila — o author corrige, o
 * HEAD bate de novo, e o próximo tick vê `verdict=reject` (o mesmo
 * marcador, mesmo SHA revisado) e rejeita de novo, porque o portão de
 * divergência nunca é alcançado. Escalando em vez de rejeitar, o próximo
 * tick re-revisa o SHA novo e o ciclo recupera. Um reject genuine (SHA
 * revisado == HEAD atual, verdict=reject) continua rejeitado — o portão 4
 * ainda existe, só depois dos de staleness.
 */

export type ContinuoMergeAction = "merge" | "escalate" | "reject";

export interface ContinuoMergeGateInput {
  /** #16364: `false` = branch no próprio repo; `true` = fork; `null` = campo
   *  ausente (fail-closed). */
  isCrossRepository: boolean | null;
  /** #16364: autor confiável (`isTrustedItemAuthor`); `false` também quando a
   *  API não devolve a associação. */
  authorTrusted: boolean;
  /** `true` quando o gate de superseded (#6238) já confirmou que toda issue
   *  referenciada pela PR está `CLOSED` — ver `computeSupersededVerdict`. */
  superseded: boolean;
  /** Unknown draft/labels fail closed (#12684). */
  isDraft: boolean | null;
  bloqueioExecucao: boolean | null;
  /** #10278: `true` = PR retida para o editor (label `retido-para-editor`
   *  ou marcador no corpo); `null` = labels ilegíveis (fail-closed, tratado
   *  como retida). Ver `evaluatePrRetido`. */
  retidoParaEditor: boolean | null;
  /** Veredito extraído do marcador de review (#6926) — `null` cobre TANTO
   *  "nenhum review independente encontrado" QUANTO "encontrado mas sem
   *  campo `verdict=`" (marcador legado, pré-#6926). Nos dois casos o gate
   *  escala, nunca infere aprovação do silêncio. */
  verdict: "approve" | "reject" | null;
  /** #17079: o review que leu o código lista finding de confiança alta
   *  (`hasPendingHighConfidenceFinding`); `null` = review não achado. */
  highConfidencePending: boolean | null;
  /** SHA do HEAD no momento em que a decisão de merge está sendo tomada.
   *  Comparado contra `reviewedHeadSha` — divergência fecha a corrida do
   *  #5716 (revisão que não cobre o SHA atual). */
  currentHeadSha: string | null;
  /** SHA do HEAD que a revisão mais recente de fato cobriu — extraído do
   *  campo `head=` do marcador de review (#6926,
   *  `extractIndependentReviewHeadSha`), NUNCA fabricado a partir do HEAD
   *  atual pelo chamador (achado do review da PR #6932: um chamador que
   *  fizesse `reviewedHeadSha = currentHeadSha` neutralizaria o portão 3
   *  por construção — os dois SEMPRE bateriam). `null` cobre "nenhum
   *  review independente encontrado" e "marcador legado sem o campo
   *  `head=`" — os dois casos escalam (portão 2), nunca assumem que o
   *  HEAD atual foi o revisado. */
  reviewedHeadSha: string | null;
  /** `null` = a lista de arquivos alterados não pôde ser obtida/validada
   *  de `gh pr view` — o guard `classifyChangedPaths` em si é puro e não
   *  falha; é a AUSÊNCIA de uma lista de arquivos utilizável que produz
   *  este `null`. Fail-closed: tratado como sensível (nunca "sensitive:
   *  false" por omissão). */
  sensitive: boolean | null;
  checksVerdict: "pass" | "fail" | "pending" | "error" | "blocked_by_conflict";
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  /** `null` = não foi possível medir (gh/git falhou) — nunca assume "diff
   *  pequeno" por omissão. */
  diffLineCount: number | null;
  diffLineThreshold: number;
  /** #15008: autor de cada thread de review aberta (`[]` = nenhuma);
   *  `null` = leitura falhou (fail-closed, nunca "nenhuma"). */
  openThreadAuthors: readonly string[] | null;
}

/**
 * #15008: autores das threads abertas, a partir da saída de `gh api graphql
 * --paginate --jq @json` (1 página JSON por linha; o `gh` 2.46 não tem
 * `--slurp`). `null` em qualquer shape inesperado.
 */
export function parseOpenThreadAuthors(stdout: string): string[] | null {
  try {
    const pages = stdout.split("\n").filter((l) => l.trim() !== "").map((l) => JSON.parse(l));
    if (pages.length === 0) return null;
    const authors: string[] = [];
    for (const page of pages) {
      if (page?.errors) return null;
      const nodes = page?.data?.repository?.pullRequest?.reviewThreads?.nodes;
      if (!Array.isArray(nodes)) return null;
      for (const node of nodes) {
        if (typeof node?.isResolved !== "boolean") return null;
        if (!node.isResolved) authors.push(node.comments?.nodes?.[0]?.author?.login ?? "desconhecido");
      }
    }
    return authors;
  } catch {
    return null;
  }
}

export interface ContinuoMergeGateResult {
  action: ContinuoMergeAction;
  reason: string;
}

export function evaluateContinuoMergeGate(input: ContinuoMergeGateInput): ContinuoMergeGateResult {
  if (input.isCrossRepository !== false || input.authorTrusted !== true) {
    return {
      action: "escalate",
      reason:
        input.isCrossRepository === true
          ? "PR de fork — merge só com decisão do editor (#16364)"
          : input.isCrossRepository !== false
            ? "origem da PR desconhecida (isCrossRepository ausente) — fail-closed (#16364)"
            : "autor da PR sem vínculo com o repo, ou associação ausente — fail-closed (#16364)",
    };
  }

  if (input.superseded) {
    return {
      action: "reject",
      reason: "superseded: issue(s) referenciada(s) já fechada(s) por outra coisa (#6238)",
    };
  }

  if (input.isDraft !== false || input.bloqueioExecucao !== false) {
    return {
      action: "escalate",
      reason: input.bloqueioExecucao === true
        ? "bloqueio-execucao — liberação explícita necessária; draft não é promovido automaticamente"
        : input.isDraft === true
          ? "draft — aguardando autor marcar ready; nunca mergear rascunho"
          : "estado draft/bloqueio-execucao desconhecido — fail-closed",
    };
  }

  if (input.retidoParaEditor !== false) {
    return {
      action: "escalate",
      reason:
        input.retidoParaEditor === null
          ? "labels da PR ilegíveis — não dá pra confirmar que não está retida para o editor (#10278), fail-closed"
          : "PR retida para o editor (label retido-para-editor ou marcador no corpo, #10278) — merge só com decisão do editor",
    };
  }

  if (input.reviewedHeadSha === null) {
    return {
      action: "escalate",
      reason:
        "SHA revisado desconhecido (nenhum review independente com campo head=, ou marcador legado pré-#6926) — não é possível confirmar que a revisão cobre o HEAD atual",
    };
  }

  if (input.currentHeadSha !== input.reviewedHeadSha) {
    return {
      action: "escalate",
      reason: `HEAD mudou depois do início da revisão (revisado=${input.reviewedHeadSha}, atual=${input.currentHeadSha ?? "desconhecido"}) — corrida do #5716, revisão não cobre o SHA atual`,
    };
  }

  if (input.verdict === "reject") {
    return { action: "reject", reason: "veredito da revisão: reject" };
  }

  if (input.sensitive !== false) {
    return {
      action: "escalate",
      reason:
        input.sensitive === null
          ? "sensitive-path-guard falhou ou saída inválida — fail-closed"
          : "caminho sensível de publicação/render — requer revisão humana",
    };
  }

  if (input.checksVerdict !== "pass") {
    return { action: "escalate", reason: `CI: ${input.checksVerdict}` };
  }

  if (input.mergeable !== "MERGEABLE") {
    return { action: "escalate", reason: `mergeable=${input.mergeable ?? "desconhecido"}` };
  }

  if (input.diffLineCount === null) {
    return { action: "escalate", reason: "tamanho do diff desconhecido — não decide sozinho" };
  }

  if (input.diffLineCount >= input.diffLineThreshold) {
    return {
      action: "escalate",
      reason: `diff (${input.diffLineCount} linhas) >= limiar (${input.diffLineThreshold}) — revisão rasa não decide sozinha, escala pro overnight/editor`,
    };
  }

  if (input.verdict !== "approve") {
    // Caminho LEGÍTIMO, não caso defensivo improvável: `verdict === null`
    // chegando até aqui é o resultado normal de um marcador com `head=`
    // válido (passou o portão 2 acima) mas SEM o campo `verdict=` — ex.
    // review de formato legado que já tinha `head=` antes de `verdict=`
    // existir, hipoteticamente, ou uma fonte de marcador diferente deste
    // script. Fail-closed: exige `"approve"` explícito, nunca aprova por
    // eliminação de `verdict !== "reject"`.
    return { action: "escalate", reason: "sem veredito de review explícito (verdict=approve ausente)" };
  }

  if (input.highConfidencePending !== false) {
    return {
      action: "escalate",
      reason:
        input.highConfidencePending === null
          ? "review que leu o código não encontrado — não dá pra confirmar que não há finding de confiança alta, fail-closed (#17079)"
          : "review lista finding de confiança alta pendente, qualquer severidade — merge só com decisão do editor (#17079, #5251)",
    };
  }

  if (input.openThreadAuthors === null) {
    return { action: "escalate", reason: "threads de review ilegíveis — fail-closed (#15008)" };
  }

  if (input.openThreadAuthors.length > 0) {
    return {
      action: "escalate",
      reason: `${input.openThreadAuthors.length} thread(s) de review aberta(s) (autor: ${[...new Set(input.openThreadAuthors)].join(", ")}) — ruleset exige threads resolvidas (#15008)`,
    };
  }

  return {
    action: "merge",
    reason: "veredito approve, CI verde, mergeable, caminho não-sensível, diff dentro do limiar",
  };
}
