/**
 * pr-review-authenticity.ts (#6732)
 *
 * Lógica PURA/testável do gate "review independente pré-merge" para PRs do
 * `hermes-diaria-continuo`. O I/O (`gh pr view --json comments`) fica no
 * entrypoint `scripts/check-pr-review-authenticity.ts` — mesmo padrão de
 * `scripts/lib/pr-checks-gate.ts` / `scripts/check-pr-checks-gate.ts`.
 *
 * ## O bug que isto fecha
 *
 * A delegação do contínuo (`claude -p` via `claude-delegate.sh`, `--tools`
 * sem `Agent`/`Task`) recebe do hook `.claude/hooks/pr-create-review.mjs` a
 * instrução de despachar `pr-review-toolkit:code-reviewer` via ferramenta
 * Agent. Sem essa ferramenta, o dispatch é impossível — mas a sessão, ao
 * tentar cumprir a instrução, lia o diff ela mesma e postava um comentário se
 * passando por review de verdade. **Medido em pelo menos DUAS formas de
 * texto distintas** (achado do fleet review do #6820, corrigindo uma citação
 * anterior deste docstring que afirmava as duas serem iguais): PR #6713
 * postou `"Review automatizado (1 agente, effort low — desconto
 * overnight): sem findings..."`; PR #6715 (também `continuo/`, mesma
 * fabricação, formato diferente) postou `"Code review (pr-review-
 * toolkit:code-reviewer, sonnet, diff ...): sem findings..."`. O gate de
 * auto-merge do #5251 lê esse texto em prosa — um autor se auto-aprovando
 * satisfazia o gate com a mesma evidência que um review independente
 * produziria.
 *
 * ## A correção (decisão do editor, opção 2 do #6732)
 *
 * Não dar a ferramenta Agent à delegação (custo — #6712). Em vez disso,
 * `buildReviewInstruction` (`.claude/hooks/pr-create-review.mjs`) agora
 * instrui: se o Agent tool não está disponível nesta sessão, rotular
 * honestamente — comentário começando pela linha literal `SELF_REVIEW_MARKER`
 * abaixo, nunca com texto que soe como review de verdade. Este módulo
 * classifica o comentário mais recente do PR e decide se o gate está
 * satisfeito.
 *
 * **Fail-closed por design** (mesmo padrão do passo 2 do §3 da SKILL —
 * `sensitive-path-guard.ts`): ausência de review, erro de payload, ou
 * self-review explícito NUNCA autorizam merge. Só `"independent-review"`
 * autoriza.
 *
 * ## #6849 (01/09/2026) — o lado positivo trocou de prosa livre pra marcador com nonce
 *
 * `INDEPENDENT_REVIEW_RE` (regex sobre a prosa "Review automatizado (N
 * agentes, effort X): ...") **caiu**. Achado ao vivo: `hermes/scripts/
 * continuo-pr-review.sh` — o revisor EXTERNO legítimo do #6871/#6865 — é
 * instruído a produzir exatamente essa prosa, então uma sessão fabricando
 * (mesmo padrão do #6713/#6715) e o revisor de verdade emitem a MESMA
 * primeira linha. Nenhum regex sobre texto livre distingue os dois — o
 * formato é público (script versionado) e trivialmente copiável. Não é um
 * regex frouxo que precisa endurecer; é um discriminador impossível.
 *
 * A correção não fecha essa lacuna de fundo (nada fecha por texto puro) —
 * troca o QUE conta como sinal: só o revisor externo (`continuo-pr-
 * review.sh`) conhece o `run`/`at` que ELE MESMO gerou antes de invocar a
 * sessão de review, e instrui essa sessão a colar esse valor, literal, no
 * comentário. Uma sessão fabricando o review (a delegação do próprio PR,
 * sem ferramenta Agent) não tem acesso a esse valor gerado pelo script
 * externo — só pode reproduzir o FORMATO do marcador (o script é público),
 * nunca o valor de uma execução real sem tê-lo visto. Ver `## Limitação
 * residual` abaixo — isto não é criptografia, é remover o acidente.
 *
 * ## Limitação residual, registrada explicitamente (achado do fleet review)
 *
 * Este gate é **honor-system em ambos os lados**, não uma verificação
 * criptográfica de que um dispatch real aconteceu. O lado negativo
 * (self-review) e o lado positivo (`INDEPENDENT_REVIEW_MARKER_RE`, desde o
 * #6849) têm a MESMA forma de âncora agora — um literal/padrão que só
 * aparece numa linha própria se a sessão seguir a instrução do respectivo
 * script. Nada aqui prova criptograficamente que a ferramenta Agent foi de
 * fato invocada, nem que o `run`/`at` do marcador vieram de uma execução
 * real do `continuo-pr-review.sh` (uma sessão que leia esse script consegue
 * fabricar um marcador com a mesma FORMA). O que muda desde o #6849: fabricar
 * deixa de acontecer por ACIDENTE — a prosa antiga é a forma natural de uma
 * sessão descrever o que ela acha que fez; um marcador com identidade de
 * execução não sai sem intenção explícita de reproduzi-lo. Se o blast radius
 * voltar a ser merge indevido (hoje, pós-#6864, o pior caso é PR órfã
 * pulada pelo pickup do overnight — ver SKILL do #6864), a opção descartada
 * no #6849 (credencial de review separada) é o próximo passo, não este
 * marcador.
 *
 * ## Escopo do veredito `no_review` (#6956, 01/09/2026) — leia antes de usar este gate fora do pickup do `continuo`
 *
 * **`no_review` significa "não revisado pelo `hermes/scripts/continuo-pr-
 * review.sh` especificamente" — NUNCA "não revisado" em geral.** Medido ao
 * vivo: 3 PRs (#6955, #6951, #6950) com review real despachado por sessão
 * coordenadora via ferramenta `Agent` (`pr-review-toolkit:code-reviewer`),
 * findings tabelados postados em prosa no PR — um deles com P0 reproduzido
 * — todas saíram `no_review` deste gate. O gate está se comportando
 * exatamente como projetado (só reconhece o marcador com identidade de
 * execução que SÓ o script gera, #6849) — o erro está em quem lê o
 * veredito como proxy de "foi revisado?" fora do contexto em que ele nasceu.
 *
 * **Este módulo tem um único consumidor legítimo hoje:** o passo 2b (pickup
 * de PR órfão) de `.claude/skills/diaria-overnight/SKILL.md`, que filtra
 * PRs por branch prefix `continuo/` ANTES de rodar este gate — ou seja, só
 * roda contra PRs que o `continuo-pr-review.sh` deveria ter revisado. Rodar
 * `check-pr-review-authenticity.ts` contra uma PR qualquer (de sessão
 * interativa, overnight, develop) fora desse fluxo específico é um uso fora
 * do contrato do gate — o `no_review` resultante não informa nada sobre se
 * a PR foi de fato revisada, só que não foi revisada POR ESTE SCRIPT.
 *
 * **Por que a direção "óbvia" (dar ao dispatch por sessão interativa um
 * jeito de gerar o mesmo marcador) não foi implementada aqui (#6956
 * Direção 1):** o nonce/timestamp/head-sha precisam vir de um HOOK, nunca
 * do modelo (mesma exigência que fechou o #6849) — o candidato mais óbvio
 * seria um hook `PostToolUse` no tool_name `"Agent"` (quando
 * `subagent_type` for um agente de review) + um segundo hook em `gh pr
 * comment*` que injetasse o marcador mecanicamente. Nenhum hook deste repo
 * hoje casa o tool_name `"Agent"` — não há precedente confirmado de que
 * `PreToolUse`/`PostToolUse` disparam para esse tool_name específico nesta
 * versão do harness, nem confirmação do formato exato do payload
 * (`tool_input.subagent_type` é uma suposição, não uma leitura de um caso
 * real). Implementar um mecanismo NÃO VERIFICÁVEL sobre um gate de
 * confiança pré-merge — onde um hook que falha silenciosamente ou um
 * payload com schema diferente do assumido produziria um marcador ausente
 * OU, pior, mal-formado — é mais arriscado que documentar o gap
 * honestamente e manter o comportamento atual. Se/quando o comportamento de
 * hooks sobre `Agent` for confirmado (ou a telemetria de dispatch da
 * Direção 2 existir), reabrir esta questão — não reabrir "porque parece
 * simples", reabrir com um caso real observado do payload do hook.
 *
 * ## #9632 (05/10/2026) — só comentário de autor confiável conta, nos dois sentidos
 *
 * O repo é público: qualquer conta comenta em PR. Até aqui a varredura
 * classificava o comentário mais recente só pelo TEXTO — um terceiro que
 * postasse o marcador independente com `verdict=approve` (o formato é
 * público, ver "Limitação residual") satisfazia o gate e destravava o
 * auto-merge; um `reject` ou self-review dele, como último comentário,
 * bloqueava. Agora todo comentário cujo autor não seja OWNER/MEMBER/
 * COLLABORATOR (`isTrustedCommentAuthor`, `scripts/lib/trusted-comment-
 * author.ts`) é PULADO na varredura: nunca satisfaz, nunca bloqueia, nunca
 * "encerra" a busca pelo review mais recente. Associação ausente no payload
 * conta como não confiável (fail-closed) — por isso os chamadores precisam
 * do campo `authorAssociation`, que `gh pr view --json comments` já inclui.
 */

import { isTrustedCommentAuthor } from "./trusted-comment-author.ts";

/** Marcador literal que a instrução do hook manda postar quando o Agent tool
 *  não está disponível — nunca reformular sem atualizar as duas pontas
 *  (a instrução em `.claude/hooks/pr-create-review.mjs` duplica esta
 *  constante como string literal, não por import — ver o docblock daquele
 *  arquivo sobre por que ele nunca importa `.ts` do repo). */
export const SELF_REVIEW_MARKER = "<!-- self-review: true -->";

/**
 * #6849: marcador com IDENTIDADE DE EXECUÇÃO que `hermes/scripts/
 * continuo-pr-review.sh` gera (`run`/`at`) ANTES de invocar a sessão de
 * review externa, e instrui a sessão a colar literalmente no comentário —
 * substitui `INDEPENDENT_REVIEW_RE` (regex sobre a prosa "Review
 * automatizado (...)"), que o revisor legítimo E uma sessão fabricando
 * produzem igual (ver docstring do módulo, "o lado positivo trocou de prosa
 * livre pra marcador com nonce"). Mesma âncora de LINHA PRÓPRIA que
 * `SELF_REVIEW_MARKER` — um review legítimo que discuta este módulo em
 * prosa citaria o literal e se autoclassificaria por engano, do mesmo jeito
 * que o #6820 corrigiu pro marcador de self-review.
 *
 * `run=` e `at=` não são validados contra nada FORA do comentário (sem
 * lookup externo, sem verificação criptográfica) — não prova que a
 * execução foi real. Ver "Limitação residual" no docstring do módulo:
 * fabricar deixou de ser algo que sai por acidente, não deixou de ser
 * possível. `at=` EXIGE o formato ISO 8601 UTC exato que `date -u
 * +%Y-%m-%dT%H:%M:%SZ` produz em `continuo-pr-review.sh` (frações de
 * segundo opcionais) — achado do review da PR #6903 (P2, confiança alta):
 * com `\S+` solto, a PRÓPRIA notação de placeholder usada nesta docstring
 * (`run=<id> at=<iso>`), se citada em linha própria por um review futuro
 * que discuta este módulo, colaria no regex sem nenhuma execução real ter
 * ocorrido — mesma classe de colisão acidental que o #6820 fechou pro
 * `SELF_REVIEW_MARKER` com um literal exato. `run=` continua `\S+`
 * (formato menos previsível, sem um padrão fixo pra travar sem também
 * travar o gerador do script).
 *
 * #6926: `head=<sha>` é o SHA do HEAD da PR no momento em que
 * `continuo-pr-review.sh` iniciou a revisão — gerado pelo PRÓPRIO SCRIPT
 * (não pelo modelo, que só preenche `verdict=`), então não depende de o
 * modelo copiar um SHA corretamente. É o que fecha a corrida do #5716 no
 * gate de merge: `extractIndependentReviewHeadSha` abaixo devolve este
 * valor pra `scripts/lib/continuo-merge-gate.ts` comparar contra o HEAD
 * ATUAL da PR — se divergirem, a revisão não cobre o código que seria
 * mergeado, e o gate escala em vez de mergear. Sem este campo (marcador
 * legado, pré-#6926), a comparação é impossível e o gate trata como SHA
 * desconhecido — nunca "assume que não mudou".
 */
const INDEPENDENT_REVIEW_MARKER_RE =
  /^<!-- continuo-review: run=\S+ at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z(?: verdict=(approve|reject))?(?: head=(\S+))? -->$/;

export type ReviewCommentKind = "self-review" | "independent-review" | "other";

/**
 * Classifica um único corpo de comentário. Pura, nunca lança.
 *
 * #6820 (fleet review do #6732): a checagem original fazia `body.includes
 * (SELF_REVIEW_MARKER)` — substring solta em QUALQUER lugar do corpo, sem a
 * mesma âncora que o sinal positivo já tinha. Um comentário de review
 * LEGÍTIMO que discutisse este próprio módulo/marcador em prosa (ex: um
 * review de uma PR futura que edite este arquivo) citaria o literal
 * `SELF_REVIEW_MARKER` e seria classificado `"self-review"` por engano —
 * falso-negativo pro lado que autoriza merge (fail-closed, nunca inseguro,
 * mas bloqueia review real). Fix: exigir que o marcador apareça como uma
 * LINHA PRÓPRIA (trimmed), exatamente como a instrução do hook manda
 * postar — "a linha literal `<!-- self-review: true -->` na própria
 * linha". #6849 aplica o MESMO tratamento ao marcador positivo
 * (`INDEPENDENT_REVIEW_MARKER_RE`), pelo mesmo motivo.
 */
export function classifyReviewComment(body: unknown): ReviewCommentKind {
  if (typeof body !== "string" || body.length === 0) return "other";
  const lines = body.split("\n").map((line) => line.trim());
  // Checar o marcador de self-review PRIMEIRO: uma sessão que copiasse o
  // texto de review real por engano ainda deve contar como self-review se
  // carregar o marcador — o marcador é a fonte de verdade, não o prefixo.
  if (lines.some((line) => line === SELF_REVIEW_MARKER)) return "self-review";
  if (lines.some((line) => INDEPENDENT_REVIEW_MARKER_RE.test(line))) return "independent-review";
  return "other";
}

export type ReviewVerdict = "approve" | "reject";

/**
 * #6926: `continuo-pr-review.sh` passou a instruir a sessão de review a
 * gravar `verdict=approve|reject` no próprio marcador de identidade de
 * execução (`INDEPENDENT_REVIEW_MARKER_RE` acima) — o portão 1 do merge
 * autônomo dessa PR lê ESTE veredito, não mais prosa livre a ser
 * interpretada (mesmo motivo do #6849 pro resto do marcador: texto livre
 * não é discriminável).
 *
 * Retorna `null` em dois casos DISTINTOS que o chamador (`scripts/lib/
 * continuo-merge-gate.ts`) trata IGUAL (fail-closed: sem veredito explícito,
 * não decide merge sozinho) mas que valem registrar aqui: (a) nenhum
 * comentário de review independente encontrado (mesmo caso de `no_review`
 * em `evaluatePrReviewAuthenticity`); (b) um marcador independente
 * encontrado, mas SEM o campo `verdict=` — formato legado, anterior ao
 * #6926, ou marcador de um review vindo de outra fonte que não este script.
 * A ausência do campo não é tratada como aprovação implícita: o gate de
 * merge escala em vez de mergear, mesmo que isso reduza o alcance do gate
 * pra reviews antigos — nunca inferir "approve" de silêncio num portão que
 * autoriza merge.
 *
 * Mesma varredura cronológica de trás para frente que
 * `evaluatePrReviewAuthenticity` — para no primeiro comentário que seja um
 * review (self ou independente); um self-review mais recente que qualquer
 * review independente anterior também retorna `null` (o self-review é o
 * sinal vigente, não uma aprovação anterior obsoleta).
 */
interface MostRecentIndependentReviewMarker {
  verdict: ReviewVerdict | null;
  headSha: string | null;
}

/**
 * Núcleo de varredura compartilhado por `extractIndependentReviewVerdict` e
 * `extractIndependentReviewHeadSha` (#6926) — as duas leem campos do MESMO
 * marcador/comentário, então escaneiam uma vez só, juntas, garantindo que
 * `verdict` e `headSha` sempre vêm da mesma ocorrência (nunca um campo de
 * um comentário e o outro campo de outro, que poderiam divergir se cada
 * extractor escaneasse independentemente). Retorna `null` quando nenhum
 * marcador independente é o sinal mais recente (self-review mais novo, ou
 * nenhum review encontrado) — os dois extractors tratam isso como "nenhum
 * dado", igual a um marcador encontrado mas sem o campo pedido.
 */
function findMostRecentIndependentReviewMarker(comments: unknown): MostRecentIndependentReviewMarker | null {
  if (!Array.isArray(comments)) return null;

  for (let i = comments.length - 1; i >= 0; i--) {
    const node = comments[i] as PrCommentNode;
    // #9632: comentário de autor sem vínculo com o repo nunca fornece
    // veredito/SHA nem encerra a varredura.
    if (!isTrustedCommentAuthor(node)) continue;
    const body = typeof node?.body === "string" ? node.body : "";
    const lines = body.split("\n").map((line) => line.trim());

    if (lines.some((line) => line === SELF_REVIEW_MARKER)) return null;

    for (const line of lines) {
      const match = INDEPENDENT_REVIEW_MARKER_RE.exec(line);
      if (match) {
        return {
          verdict: match[2] === "approve" || match[2] === "reject" ? match[2] : null,
          headSha: typeof match[3] === "string" && match[3].length > 0 ? match[3] : null,
        };
      }
    }
  }

  return null;
}

export function extractIndependentReviewVerdict(comments: unknown): ReviewVerdict | null {
  return findMostRecentIndependentReviewMarker(comments)?.verdict ?? null;
}

/**
 * #6926: SHA do HEAD que a revisão mais recente de fato cobriu — ver o
 * docstring de `head=<sha>` acima de `INDEPENDENT_REVIEW_MARKER_RE`. Mesmo
 * contrato de nulidade de `extractIndependentReviewVerdict`: `null` cobre
 * tanto "nenhum review independente encontrado" quanto "marcador
 * encontrado mas sem o campo `head=`" (formato legado). O chamador
 * (`scripts/lib/continuo-merge-gate.ts`) trata SHA desconhecido como
 * "não posso confirmar que a revisão cobre o código atual" — escala, nunca
 * assume que está tudo bem.
 */
export function extractIndependentReviewHeadSha(comments: unknown): string | null {
  return findMostRecentIndependentReviewMarker(comments)?.headSha ?? null;
}

/** #17079: início do comentário de review transportado (#14667), que não traz achados. */
export const CARRY_OVER_COMMENT_PREFIX = "Review transportado (#14667):";

/**
 * #17079: tag de finding com confiança alta, em qualquer severidade: `[alta, P2]`,
 * `[P2 | alta]`, `Confiança alta, P3`, `P2 de confiança alta`. Exige "alta" colada
 * à tag P0-P3, para o comentário padrão "sem findings de confiança alta/média"
 * não casar. A forma com "de" ignora a negação ("nenhum P1 de confiança alta").
 */
const HIGH_CONFIDENCE_FINDING_RE = (() => {
  const sep = "[^\\p{L}\\p{N}\\n]{0,6}";
  const label = `(?:(?:confian[cç]a|confidence)${sep})?`;
  const sev = "(?<![\\p{L}\\p{N}])P[0-3](?![\\p{L}\\p{N}])";
  const high = "(?<![\\p{L}\\p{N}])(?:alta|high)(?![\\p{L}\\p{N}])";
  // #17139: "0" nega em qualquer posição ("há 0 P1", "2 P2 e 0 P1"), menos como valor de código de saída,
  // linha, índice ou timeout ("exit: 0 P1 …", "linha 0 P1 …" são achado). "#0", "$0" e "1.0" não são o número zero.
  // Limite: a lista de palavras é fechada. Outra redação ("terminou em 0 P1 …", "Resultado: 0 P1 … quebra")
  // ainda é lida como negação e esconde o achado; a tag padrão "[alta, P2]" não passa por aqui.
  // Na dúvida, incluir a palavra: o erro seguro é contar o finding.
  const exitWord =
    "(?<![\\p{L}\\p{N}])(?:exit(?:[ _-]?(?:code|status))?|c[oó]digo(?: de (?:sa[ií]da|retorno))?|code|status|rc|errno" +
    "|sa(?:i|iu|[ií]da) com|sa[ií]da|retorn(?:a|ou|o)|returns?|returned|linha|line|[ií]ndice|index|item|timeout)";
  const exitSep = "[ \\t]*(?:(?:={1,3}|[:(\\[]|is|was|é|foi)[ \\t]*)?";
  const zero = `(?<![\\p{L}\\p{N}#$]|\\p{N}[.,])(?<!${exitWord}${exitSep})0`;
  const negator = `(?:nenhum|sem|zero|n[aã]o (?:há|encontrei)|${zero})`;
  // #17117: vírgula só conta em lista fechada por "ou/e/nem": em "sem P2, P1 de confiança alta", o P1 é achado.
  // #17120: hífen/travessão só colados ("P0-P3"); solto ("Sem P0 — P1 …") separa oração. Espaço, só na barra.
  const list = "(?:(?:P[0-3], ?)*P[0-3] (?:ou|e|nem) |P[0-3](?:[-–—]| ?/ ?))*";
  const negated = `(?<!${negator} (?:(?:achado|finding)s? )?${list})`;
  return new RegExp(
    `${sev}${sep}(?:(?:severidade|severity)${sep})?${label}${high}|${high}${sep}(?:(?:confian[cç]a|confidence)${sep})?(?:(?:severidade|severity)${sep})?${sev}` +
      `|${negated}${sev} (?:de|com) ${label}${high}`,
    "imu",
  );
})();

/** Linha de tabela com uma célula "alta" e outra P0-P3: `| alta | bug | P2 |`. */
function hasHighConfidenceTableRow(text: string): boolean {
  return text.split("\n").some((line) => {
    if (!line.trimStart().startsWith("|")) return false;
    const cells = line.split("|").map((c) => c.trim());
    return cells.some((c) => /^(?:(?:confian[cç]a|confidence):? )?(?:alta|high)$/i.test(c)) && cells.some((c) => /^P[0-3]$/i.test(c));
  });
}

/**
 * #17079: o review independente mais recente que de fato leu o código (pula os
 * transportados) lista finding de confiança alta? `null` = esse review não foi
 * encontrado (fail-closed no chamador).
 */
export function hasPendingHighConfidenceFinding(comments: unknown): boolean | null {
  if (!Array.isArray(comments)) return null;
  for (let i = comments.length - 1; i >= 0; i--) {
    const node = comments[i] as PrCommentNode;
    if (!isTrustedCommentAuthor(node)) continue;
    const body = typeof node?.body === "string" ? node.body : "";
    if (classifyReviewComment(body) !== "independent-review") continue;
    if (body.trimStart().startsWith(CARRY_OVER_COMMENT_PREFIX)) continue;
    const text = body.replace(/[*`_~]/g, "");
    return HIGH_CONFIDENCE_FINDING_RE.test(text) || hasHighConfidenceTableRow(text);
  }
  return null;
}

export type PrReviewAuthenticityVerdict = "pass" | "self_review" | "no_review" | "error";

export interface PrReviewAuthenticityResult {
  verdict: PrReviewAuthenticityVerdict;
  reason: string;
  /** id do comentário que decidiu o veredito, quando houver (`pass`/`self_review`). */
  matchedCommentId?: string;
}

export interface PrCommentNode {
  id?: unknown;
  body?: unknown;
  /** GraphQL (`gh pr view --json comments`). #9632: obrigatório na prática — ausente = autor não confiável. */
  authorAssociation?: unknown;
  /** REST (`gh api .../comments`), aceito pelo mesmo filtro. */
  author_association?: unknown;
}

/**
 * Decide o veredito a partir de `comments` já parseado (ordem cronológica
 * ascendente, mesma ordem que `gh pr view --json comments` devolve — mesma
 * premissa de `detectLabelDriftDetailed` em `scripts/lib/decision-label-
 * drift.ts`, não de `evaluatePrChecksGate` — aquele opera sobre
 * `statusCheckRollup`, sem noção de ordem cronológica de comentário;
 * corrigido no #6820 depois do fleet review flagar a citação errada). Varre
 * de trás para frente e para no
 * PRIMEIRO comentário que seja um review (self ou independente) — comentários
 * de review mais antigos (de uma rodada de fix anterior, por exemplo) nunca
 * devem decidir sobre o estado atual do PR.
 *
 * `comments` não sendo array (payload malformado/ausente) é `"error"`, nunca
 * `"pass"` — mesma garantia central de `pr-checks-gate.ts`: falha de
 * comando/parse não pode ler como "0 problemas encontrados".
 */
export function evaluatePrReviewAuthenticity(comments: unknown): PrReviewAuthenticityResult {
  if (!Array.isArray(comments)) {
    return {
      verdict: "error",
      reason: "campo comments ausente ou não é um array (comando falhou, JSON malformado, ou schema inesperado do gh)",
    };
  }

  let ignoredUntrusted = 0;
  for (let i = comments.length - 1; i >= 0; i--) {
    const node = comments[i] as PrCommentNode;
    // #9632: autor sem vínculo com o repo (repo público) nunca satisfaz nem
    // bloqueia o gate — pula e segue procurando um review de autor confiável.
    if (!isTrustedCommentAuthor(node)) {
      if (classifyReviewComment(node?.body) !== "other") ignoredUntrusted++;
      continue;
    }
    const kind = classifyReviewComment(node?.body);
    if (kind === "independent-review") {
      return {
        verdict: "pass",
        reason: "review independente encontrado (marcador com identidade de execução, #6849)",
        matchedCommentId: typeof node?.id === "string" ? node.id : undefined,
      };
    }
    if (kind === "self-review") {
      return {
        verdict: "self_review",
        reason:
          "comentário marcado como self-review do autor (sem agente independente) — não satisfaz o gate do #5251",
        matchedCommentId: typeof node?.id === "string" ? node.id : undefined,
      };
    }
  }

  return {
    verdict: "no_review",
    reason:
      "nenhum marcador de review reconhecido por ESTE gate encontrado no PR (#6956: 'no_review' aqui " +
      "significa \"não revisado pelo hermes/scripts/continuo-pr-review.sh especificamente\", NUNCA " +
      "\"não revisado\" em geral — uma review real despachada por sessão interativa via ferramenta " +
      "Agent, com findings postados em prosa, também sai como 'no_review' porque só o script externo " +
      "sabe gerar o marcador com identidade de execução que este gate reconhece; ver docstring do " +
      "módulo, seção 'Escopo do veredito no_review')" +
      (ignoredUntrusted > 0
        ? `; ${ignoredUntrusted} marcador(es) de review postado(s) por autor sem vínculo com o repo ` +
          "(author_association fora de OWNER/MEMBER/COLLABORATOR) ignorado(s) — #9632"
        : ""),
  };
}

/** Açúcar para chamadores que só querem saber "pode mergear?". */
export function isPrReviewAuthenticityGreen(result: PrReviewAuthenticityResult): boolean {
  return result.verdict === "pass";
}
