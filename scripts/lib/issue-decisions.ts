/**
 * scripts/lib/issue-decisions.ts (#5373)
 *
 * Fecha o loop entre "resposta do editor gravada como comentário" e
 * "classificação de issue bloqueada só lê o corpo" — as sessões de backlog
 * (`/diaria-overnight`, `/diaria-develop`, `/diaria-continuo`) perguntavam a
 * MESMA decisão repetidamente (medido: 4x em 36h pras issues #5125/#5248/
 * #5140) porque a resposta do editor nunca entrava no input da próxima
 * varredura.
 *
 * Formato do marcador (item 1 da issue): bloco HTML-comment estruturado,
 * PREFIXO do comentário de decisão (a prosa legível por humano continua
 * existindo depois — o marcador é machine-readable, não substitui):
 *
 *   <!-- decisao-editor: base64(JSON) -->
 *
 * **Payload em base64, não JSON cru (fix pós-review, #5375).** A versão
 * original embutia o JSON literal entre os delimitadores `<!-- decisao-editor: `
 * / ` -->`, localizando o fim do marcador por busca de substring
 * (`indexOf(" -->")`). Se `pergunta`/`resposta` contivesse a sequência
 * literal `-->` (plausível neste repo — a própria convenção de marcador HTML-
 * comment aparece em discussões sobre robots.txt/drift-check, então uma
 * decisão que CITA um trecho de comentário HTML quebraria o parse), o JSON
 * era truncado no meio e `JSON.parse` falhava — marcador silenciosamente
 * descartado, exatamente o modo de falha que #5373 existe pra eliminar.
 * Base64 nunca contém `>` nem a sequência `--`, então a busca por delimitador
 * nunca colide com o conteúdo do payload, qualquer que seja o texto de
 * `pergunta`/`resposta`.
 *
 * Parsing tolerante a marcador malformado (base64 inválido, JSON inválido,
 * campo faltando) — nunca lança, ignora e segue pro próximo candidato. Comentário de decisão
 * "Decisão do editor: ..." em prosa sem o marcador (issues antigas, pré-#5373)
 * simplesmente não é reconhecido por este parser — é o gap que a issue #5373
 * documenta como "convenção acidental, não contrato"; não há tentativa de
 * inferir marcador retroativamente a partir de prosa.
 *
 * Determinístico, sem rede — `formatDecisionMarker`/`parseDecisionMarkers`/
 * `latestDecisionFor` recebem dados já buscados (array de bodies de
 * comentário) e são 100% testáveis via fixture. O CLI no fim do arquivo é
 * só um wrapper fino que busca via `gh` e imprime o resultado.
 */
import { spawnSync } from "node:child_process";
import { expandFileArgs, isMainModule } from "./cli-args.ts";
import { trustedCommentBodies } from "./trusted-comment-author.ts";

export type SessionKind = "continuo" | "overnight" | "develop" | "interactive";

/** Payload estruturado de uma decisão do editor registrada num comentário. */
export interface IssueDecision {
  /** ISO 8601 — timestamp de quando a decisão foi gravada. */
  decided_at: string;
  /** A pergunta que foi feita (curta, o suficiente pra identificar o que foi decidido). */
  pergunta: string;
  /** A resposta do editor. */
  resposta: string;
  /** Qual sessão gravou a decisão. */
  sessao: SessionKind;
  /**
   * #10105 — estado VERIFICÁVEL que a decisão manda manter (opcional,
   * machine-readable). Ex.: decisão "manter a rampa Clarice pausada" grava
   * `{toggle: "clarice-envio-enabled", enabled: false}`. O alarme
   * (`scripts/lib/decision-state-drift.ts`) compara este campo com o toggle
   * real — nunca interpreta a prosa de `resposta`. Ausente em marcadores
   * anteriores ao #10105 (retrocompatível: continuam válidos, só não alarmam).
   */
  estado_esperado?: ExpectedToggleState;
  /**
   * #16401 — caminho (relativo à raiz do repo) do registro privado em `data/`
   * quando o teor da decisão não pode ser público. `pergunta`/`resposta` são
   * textos neutros fixos; o teor está só no arquivo.
   */
  registro_privado?: string;
}

/** #16401 — diretório das decisões que não podem ir para a issue pública. */
export const PRIVATE_DECISIONS_DIR = "data/decisoes-privadas";
export const PRIVATE_DECISION_PERGUNTA = "(registro privado)";
export const PRIVATE_DECISION_RESPOSTA = "Decisão tomada; teor no registro privado.";

/** #16401 — um arquivo por issue; o nome só leva repo e número. */
export function privateDecisionPath(issueNumber: number, repo = "vjpixel/diaria-studio"): string {
  return `${PRIVATE_DECISIONS_DIR}/${repo.replace(/[^A-Za-z0-9._-]+/g, "__")}__${issueNumber}.md`;
}

/** Toggles cujo estado real dá pra ler deterministicamente (`data/*.json`).
 * Lista fechada de propósito: um nome fora dela não tem leitor, e aceitá-lo
 * criaria um alarme que nunca dispara. */
export const VERIFIABLE_TOGGLES = ["clarice-envio-enabled", "clarice-novos-enabled"] as const;
export type VerifiableToggle = (typeof VERIFIABLE_TOGGLES)[number];

export interface ExpectedToggleState {
  toggle: VerifiableToggle;
  enabled: boolean;
}

export function isValidExpectedToggleState(value: unknown): value is ExpectedToggleState {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.toggle === "string" &&
    (VERIFIABLE_TOGGLES as readonly string[]).includes(v.toggle) &&
    typeof v.enabled === "boolean"
  );
}

const MARKER_PREFIX = "<!-- decisao-editor: ";
const MARKER_SUFFIX = " -->";

/** Gera o bloco HTML-comment estruturado que prefixa um comentário de
 * decisão. Determinístico — mesmo input sempre produz o mesmo marcador
 * (JSON.stringify com chaves na ordem de inserção do objeto literal abaixo,
 * estável entre chamadas). */
export function formatDecisionMarker(opts: IssueDecision): string {
  const payload: Record<string, unknown> = {
    decided_at: opts.decided_at,
    pergunta: opts.pergunta,
    resposta: opts.resposta,
    sessao: opts.sessao,
  };
  // #10105 — só entra no payload quando presente: marcador sem estado
  // esperado sai byte a byte igual ao de antes.
  if (opts.estado_esperado !== undefined) {
    if (!isValidExpectedToggleState(opts.estado_esperado)) {
      throw new Error(
        `estado_esperado inválido: ${JSON.stringify(opts.estado_esperado)} — toggle precisa ser um de ` +
          `${VERIFIABLE_TOGGLES.join(", ")} e enabled booleano.`,
      );
    }
    payload.estado_esperado = { toggle: opts.estado_esperado.toggle, enabled: opts.estado_esperado.enabled };
  }
  if (opts.registro_privado !== undefined) payload.registro_privado = opts.registro_privado;
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return `${MARKER_PREFIX}${encoded}${MARKER_SUFFIX}`;
}

const KNOWN_DECISION_SESSION_KINDS: readonly SessionKind[] = [
  "continuo",
  "overnight",
  "develop",
  "interactive",
];

/** Formato do payload OK (todos os campos exceto `sessao` presentes e do
 * tipo certo), independente de `sessao` bater com o enum conhecido — usado
 * pra distinguir "produtor legítimo com valor de `sessao` não previsto" de
 * "payload genuinamente malformado" no `console.warn` de `parseDecisionMarkers`
 * (#7853). */
function hasValidDecisionShape(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.decided_at === "string" &&
    v.decided_at.length > 0 &&
    typeof v.pergunta === "string" &&
    typeof v.resposta === "string"
  );
}

function isValidDecision(value: unknown): value is IssueDecision {
  if (!hasValidDecisionShape(value)) return false;
  return (KNOWN_DECISION_SESSION_KINDS as readonly unknown[]).includes(value.sessao);
}

/** Extrai TODOS os marcadores válidos de uma lista de corpos de comentário.
 * Tolerante a marcador ausente ou malformado (JSON inválido, tipo errado,
 * campo faltando) — nunca lança, simplesmente ignora a entrada inválida e
 * segue pra próxima. Um body pode conter no máximo 1 marcador (o marcador é
 * sempre o prefixo do comentário); bodies sem marcador são ignorados. */
export function parseDecisionMarkers(commentsBodies: readonly string[]): IssueDecision[] {
  const decisions: IssueDecision[] = [];
  for (const body of commentsBodies) {
    if (typeof body !== "string") continue;
    const start = body.indexOf(MARKER_PREFIX);
    if (start === -1) continue;
    const encodedStart = start + MARKER_PREFIX.length;
    const end = body.indexOf(MARKER_SUFFIX, encodedStart);
    if (end === -1) continue;
    const rawEncoded = body.slice(encodedStart, end).trim();
    let parsed: unknown;
    try {
      const rawJson = Buffer.from(rawEncoded, "base64").toString("utf8");
      parsed = JSON.parse(rawJson);
    } catch {
      continue; // marcador malformado (base64 ou JSON inválido) — ignora, não lança
    }
    if (isValidDecision(parsed)) {
      // #10105 — `estado_esperado` malformado não invalida a DECISÃO (ela
      // segue respondendo a pergunta), mas some do payload: um campo que o
      // alarme não sabe ler não pode fingir que está sendo vigiado. Avisa,
      // porque foi justamente um alarme silenciosamente inerte que deixou a
      // rampa enviando 12 dias contra a decisão do editor.
      if (parsed.estado_esperado !== undefined && !isValidExpectedToggleState(parsed.estado_esperado)) {
        console.warn(
          `[issue-decisions] estado_esperado ignorado no marcador decisao-editor de ${parsed.decided_at}: ` +
            `${JSON.stringify(parsed.estado_esperado)} não é {toggle: ${VERIFIABLE_TOGGLES.join("|")}, enabled: boolean}.`,
        );
        const { estado_esperado: _ignored, ...rest } = parsed;
        decisions.push(rest);
        continue;
      }
      decisions.push(parsed);
      continue;
    }
    // Payload por outro lado válido (todos os campos certos), só `sessao`
    // não bate com o enum conhecido: produtor legítimo com valor não
    // previsto (#7853), diferente de base64/JSON corrompido acima — que
    // segue silencioso. Este caso ganha warn pra não repetir o gap que
    // fez `sessao: "interactive"` ser descartado por meses sem sinal.
    if (hasValidDecisionShape(parsed) && typeof parsed.sessao === "string") {
      console.warn(
        `[issue-decisions] marcador decisao-editor descartado: sessao "${parsed.sessao}" ` +
          `fora do enum conhecido (${KNOWN_DECISION_SESSION_KINDS.join(", ")}) — payload ` +
          "por outro lado válido.",
      );
    }
  }
  return decisions;
}

/** Devolve a decisão MAIS RECENTE (por `decided_at`, comparação ISO 8601
 * lexicográfica — funciona porque `decided_at` é sempre UTC com o mesmo
 * formato) dentre os marcadores válidos encontrados nos bodies, ou `null`
 * se nenhum marcador válido existir. */
export function latestDecisionFor(commentsBodies: readonly string[]): IssueDecision | null {
  const decisions = parseDecisionMarkers(commentsBodies);
  if (decisions.length === 0) return null;
  return decisions.reduce((latest, current) =>
    current.decided_at > latest.decided_at ? current : latest,
  );
}

// ─── Bloqueio de execução (item 5 do #5373) ────────────────────────────────
//
// Decisão-do-editor (acima) resolve a DÚVIDA — "o que fazer". Bloqueio-de-
// execução resolve um problema distinto e posterior: a decisão já existe,
// mas EXECUTAR esbarra num impedimento novo que a sessão não controla (sem
// acesso a um painel, guard de publicação proíbe o envio real, feature
// gated por plano de plataforma). Sem registrar esse segundo estado, a
// issue volta pra fila com a mesma cara de "decisão pendente" e uma sessão
// futura pergunta a decisão de novo — quando na verdade a decisão nunca foi
// o problema, é a execução que segue presa. Casos medidos: #5248 (GA4 —
// decisão "consertar" tomada, falta acesso a painel GA4/GTM), #5140 (Clarice
// ramp-warm — decisão de horário/cadência tomada, falta ENVIO REAL, proibido
// pelo guard de publicação), #5231 (UTM preservation — código já mergeado,
// falta `save_custom_field` via MCP Beehiiv, gated pelo plano Launch/free).
//
// Marcador `<!-- bloqueio-execucao: base64(JSON) -->`, mesmo esquema
// base64-em-vez-de-JSON-cru do marcador de decisão acima (mesma razão:
// `motivo` pode citar um trecho contendo `-->` — evita a mesma classe de bug
// truncado que motivou o fix pós-review do #5375).
//
// ─── `condicao` (#7270) — condição de desbloqueio, agora OBRIGATÓRIA ───────
//
// Medição ao vivo (#7270, 03/09/2026): de 12 issues abertas classificadas
// `bloqueada`, 9 não carregavam NENHUM marcador — o campo `motivo` acima
// registra POR QUE a issue está bloqueada, mas nada registrava QUANDO/COMO
// ela deveria deixar de estar. Resultado: bloqueio que nunca se reavalia
// sozinho, e 4 dos 7 casos corrigidos na auditoria já tinham a correção
// escrita em PROSA num comentário anterior sem que o marcador (nem a label)
// fossem atualizados — "prosa corrige, mecanismo não".
//
// `condicao` é um union de 2 variantes (não 3 — ver nota abaixo sobre
// `aguardando_ate`):
//
//   - `depends_on`: a issue só desbloqueia quando OUTRA issue fechar.
//     Reusa o marcador `depends-on:` já existente (#7137,
//     `scripts/lib/issue-depends-on.ts`) — quem grava esta condição via
//     `route-issue.ts --track bloqueada --depends-on N` precisa já ter o
//     marcador `<!-- depends-on: #N -->` no corpo da issue (não é escrito
//     por este módulo); `scripts/reconcile-issue-dependencies.ts` é quem
//     desarma sozinho quando `#N` fecha.
//   - `externo`: bloqueio que só um evento fora do repo resolve (conta de
//     terceiro, feature gated por plano, credencial). SEM auto-desarme —
//     é o único caso que a revisão periódica (`scripts/lib/
//     route-marker-staleness.ts`) de fato precisa cobrar de um humano.
//
// Por que NÃO existe uma 3ª variante `aguardando_ate` (proposta original da
// issue): uma condição "esta issue desbloqueia numa DATA específica" é,
// por definição, o critério exato que separa `agendada` de `bloqueada` no
// #7288/`docs/claude-md-merge-e-review.md` ("Agendada = data específica,
// nada mais"). Adicionar uma 3ª via de data DENTRO do bloqueio reabriria a
// mesma ambiguidade que o #7288 mediu (55% das `agendada` sendo
// estacionamento disfarçado) — só que no sentido inverso. Uma issue genuinamente bloqueada por evento externo
// COM data conhecida é `--track agendada`, não `bloqueada` com uma data
// embutida no motivo.
export type BlockUnblockCondition =
  | { tipo: "depends_on"; issue: number }
  | { tipo: "externo"; descricao: string };

/** Payload estruturado de um bloqueio de execução registrado num comentário. */
export interface ExecutionBlock {
  /** ISO 8601 — timestamp de quando o bloqueio foi gravado. */
  recorded_at: string;
  /** O que impede a execução (ex: "falta acesso a painel GA4/GTM"). */
  motivo: string;
  /** Qual sessão gravou o bloqueio. */
  sessao: SessionKind;
  /** Condição de desbloqueio, legível por máquina — obrigatória desde #7270
   * (ver seção acima). Marcadores antigos gravados antes do #7270 nunca
   * tiveram este campo — `isValidExecutionBlock` os trata como inválidos
   * (silenciosamente ignorados, mesma postura fail-soft do resto do
   * parser), o que é o comportamento CORRETO: uma issue com um marcador
   * pré-#7270 é, na prática, uma issue "sem condição de desbloqueio
   * declarada" — exatamente o estado que a auditoria original mediu como
   * defeito. */
  condicao: BlockUnblockCondition;
}

const EXECUTION_BLOCK_MARKER_PREFIX = "<!-- bloqueio-execucao: ";
const EXECUTION_BLOCK_MARKER_SUFFIX = " -->";

/** Gera o bloco HTML-comment estruturado que prefixa um comentário de
 * bloqueio de execução. Determinístico — mesmo input sempre produz o mesmo
 * marcador. */
export function formatExecutionBlockMarker(opts: ExecutionBlock): string {
  const payload = {
    recorded_at: opts.recorded_at,
    motivo: opts.motivo,
    sessao: opts.sessao,
    condicao: opts.condicao,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return `${EXECUTION_BLOCK_MARKER_PREFIX}${encoded}${EXECUTION_BLOCK_MARKER_SUFFIX}`;
}

function isValidBlockUnblockCondition(value: unknown): value is BlockUnblockCondition {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.tipo === "depends_on") {
    return typeof v.issue === "number" && Number.isInteger(v.issue) && v.issue > 0;
  }
  if (v.tipo === "externo") {
    return typeof v.descricao === "string" && v.descricao.length > 0;
  }
  return false;
}

function isValidExecutionBlock(value: unknown): value is ExecutionBlock {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.recorded_at === "string" &&
    v.recorded_at.length > 0 &&
    typeof v.motivo === "string" &&
    v.motivo.length > 0 &&
    (v.sessao === "continuo" || v.sessao === "overnight" || v.sessao === "develop") &&
    isValidBlockUnblockCondition(v.condicao)
  );
}

/** Extrai TODOS os marcadores de bloqueio-de-execução válidos de uma lista
 * de corpos de comentário. Tolerante a marcador ausente ou malformado —
 * nunca lança, ignora e segue pro próximo candidato. Mesmo contrato de
 * `parseDecisionMarkers`. */
export function parseExecutionBlockMarkers(
  commentsBodies: readonly string[],
): ExecutionBlock[] {
  const blocks: ExecutionBlock[] = [];
  for (const body of commentsBodies) {
    if (typeof body !== "string") continue;
    const start = body.indexOf(EXECUTION_BLOCK_MARKER_PREFIX);
    if (start === -1) continue;
    const encodedStart = start + EXECUTION_BLOCK_MARKER_PREFIX.length;
    const end = body.indexOf(EXECUTION_BLOCK_MARKER_SUFFIX, encodedStart);
    if (end === -1) continue;
    const rawEncoded = body.slice(encodedStart, end).trim();
    let parsed: unknown;
    try {
      const rawJson = Buffer.from(rawEncoded, "base64").toString("utf8");
      parsed = JSON.parse(rawJson);
    } catch {
      continue; // marcador malformado — ignora, não lança
    }
    if (isValidExecutionBlock(parsed)) blocks.push(parsed);
  }
  return blocks;
}

/** Devolve o bloqueio de execução MAIS RECENTE (por `recorded_at`,
 * comparação ISO 8601 lexicográfica) dentre os marcadores válidos, ou `null`
 * se nenhum existir. */
export function latestExecutionBlockFor(
  commentsBodies: readonly string[],
): ExecutionBlock | null {
  const blocks = parseExecutionBlockMarkers(commentsBodies);
  if (blocks.length === 0) return null;
  return blocks.reduce((latest, current) =>
    current.recorded_at > latest.recorded_at ? current : latest,
  );
}

// ─── Adiamento de ação imediata (#7708) ────────────────────────────────────

/**
 * #7708 — o editor foi convidado a executar uma ação que destravaria a issue
 * AGORA (reiniciar uma unit caída, recarregar uma conta, colar uma chave) e
 * disse "agora não".
 *
 * Existe puramente como ANTI-FADIGA, e sem ele a feature que o cria não pode
 * ser mergeada. `/diaria-desbloqueia` passa a varrer `bloqueada` +
 * `fora-de-rodada`, o que na medição de 09/09/2026 dava 6 + 18 = 24
 * candidatas — 16 delas alarmes de estado. Sem memória de "já perguntei e
 * ele adiou", cada rodada da skill despejaria as mesmas ~22 perguntas, e
 * duas rodadas bastariam pra o editor parar de rodar a skill. É o mesmo
 * princípio de `IssueDecision` (#5373) — julgamento feito uma vez por quem
 * tem contexto, gravado de forma durável, lido depois — aplicado ao "não
 * agora" em vez de ao "é assim que se faz".
 *
 * Diferente de `ExecutionBlock`: aquele registra o que impede a execução
 * (fato sobre o mundo); este registra que já pedimos e o editor declinou
 * (fato sobre a conversa). Uma issue pode ter os dois — o bloqueio segue de
 * pé E já perguntamos hoje.
 *
 * **Expira por tempo, de propósito**, ao contrário dos outros dois
 * marcadores (que só expiram por evento, #6961). "Agora não" é uma resposta
 * sobre o INSTANTE, não sobre o mérito: no dia seguinte a mesma ação pode
 * ser trivial. `ACAO_ADIADA_COOLDOWN_DAYS` é o intervalo em que a pergunta
 * não se repete.
 */
export interface AcaoAdiada {
  /** ISO 8601 — quando a ação foi pedida e adiada. */
  pedido_em: string;
  /** A ação que foi pedida (ex: "reiniciar a unit diaria-reconcile-send-audiences
   * no 300") — gravada pra a repergunta, depois do cooldown, poder citar o
   * que já tinha sido pedido em vez de recomeçar do zero. */
  acao: string;
  /** Por que o editor adiou, quando ele disse. String vazia = adiou sem
   * justificar (resposta "agora não" seca), que é legítimo e não deve
   * inventar motivo. */
  motivo: string;
  /** Qual sessão pediu. */
  sessao: SessionKind;
  /**
   * ISO 8601 — prazo explícito do adiamento, quando o editor pediu repergunta
   * ANTES do default ("me pergunte de novo em 7 horas", #11916). Ausente = o
   * cooldown default de `ACAO_ADIADA_COOLDOWN_DAYS`. Só ENCURTA: um `ate`
   * além de `pedido_em + ACAO_ADIADA_COOLDOWN_DAYS` é limitado ao default
   * (ver `isAcaoAdiadaAtiva`), então um ano digitado errado nunca esconde a
   * issue por mais de 7 dias.
   */
  ate?: string;
}

/**
 * Janela em que uma ação adiada não é repreguntada. 7 dias (decisão do
 * editor, #7708): curto o bastante pra uma unit caída não ficar um mês
 * esquecida, longo o bastante pra a skill poder rodar várias vezes na
 * mesma semana sem repetir nada.
 *
 * Não é o ÚNICO gatilho de repergunta — ver `isAcaoAdiadaAtiva`: um sintoma
 * novo (marcador de bloqueio mais recente que o adiamento) reabre a
 * pergunta antes do prazo, porque aí o que se pergunta mudou.
 */
export const ACAO_ADIADA_COOLDOWN_DAYS = 7;

/**
 * Dia (UTC) de um timestamp de marcador, ou `null` se não parsear.
 *
 * Existe porque os três marcadores deste módulo NÃO têm a mesma
 * granularidade, e comparar as strings direto dá resultado errado em
 * silêncio (achado do code-reviewer no review da PR #7711):
 * `ExecutionBlock.recorded_at` é truncado em DIA na escrita
 * (`route-issue.ts` grava `now.toISOString().slice(0, 10)` → `"2026-09-09"`),
 * enquanto `AcaoAdiada.pedido_em` e `IssueDecision.decided_at` são
 * timestamps completos (`"2026-09-09T09:00:00Z"`). Em comparação
 * lexicográfica o prefixo mais curto é sempre MENOR:
 *
 *     "2026-09-09" > "2026-09-09T09:00:00Z"   // false, sempre
 *
 * ...então um bloqueio gravado no mesmo dia de um adiamento parecia
 * ANTERIOR a ele, e o gatilho de "sintoma novo" nunca disparava nesse caso.
 *
 * A granularidade comum é o DIA — é o que o marcador mais grosseiro
 * carrega, e não há como recuperar a hora que ele nunca gravou. Comparar
 * em dia é honesto sobre isso, em vez de fingir precisão de segundo.
 */
function diaUtcDoMarcador(iso: string): number | null {
  const t = Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  if (Number.isNaN(t)) return null;
  return Math.floor(t / 86_400_000);
}

const ACAO_ADIADA_MARKER_PREFIX = "<!-- acao-adiada: ";
const ACAO_ADIADA_MARKER_SUFFIX = " -->";

/** Gera o marcador de ação adiada. Determinístico. */
export function formatAcaoAdiadaMarker(opts: AcaoAdiada): string {
  // `ate` só entra no payload quando existe: o marcador sem prazo explícito
  // continua byte a byte igual ao de antes do #11916.
  const payload: AcaoAdiada = {
    pedido_em: opts.pedido_em,
    acao: opts.acao,
    motivo: opts.motivo,
    sessao: opts.sessao,
    ...(opts.ate !== undefined ? { ate: opts.ate } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  return `${ACAO_ADIADA_MARKER_PREFIX}${encoded}${ACAO_ADIADA_MARKER_SUFFIX}`;
}

function isValidAcaoAdiada(value: unknown): value is AcaoAdiada {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.pedido_em === "string" &&
    v.pedido_em.length > 0 &&
    typeof v.acao === "string" &&
    v.acao.length > 0 &&
    // `motivo` vazio é VÁLIDO — "agora não" sem justificativa é uma resposta
    // legítima, e exigir texto aqui empurraria o caller a inventar um.
    typeof v.motivo === "string" &&
    (v.sessao === "continuo" || v.sessao === "overnight" || v.sessao === "develop") &&
    // `ate` é opcional (#11916); presente, precisa ser string. Data podre não
    // invalida o marcador inteiro: `isAcaoAdiadaAtiva` trata (fail-open).
    (v.ate === undefined || typeof v.ate === "string")
  );
}

/** Extrai todos os marcadores de ação-adiada válidos. Mesmo contrato
 * fail-soft de `parseDecisionMarkers`/`parseExecutionBlockMarkers`. */
export function parseAcaoAdiadaMarkers(commentsBodies: readonly string[]): AcaoAdiada[] {
  const items: AcaoAdiada[] = [];
  for (const body of commentsBodies) {
    if (typeof body !== "string") continue;
    const start = body.indexOf(ACAO_ADIADA_MARKER_PREFIX);
    if (start === -1) continue;
    const encodedStart = start + ACAO_ADIADA_MARKER_PREFIX.length;
    const end = body.indexOf(ACAO_ADIADA_MARKER_SUFFIX, encodedStart);
    if (end === -1) continue;
    const rawEncoded = body.slice(encodedStart, end).trim();
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawEncoded, "base64").toString("utf8"));
    } catch {
      continue;
    }
    if (isValidAcaoAdiada(parsed)) items.push(parsed);
  }
  return items;
}

/** Devolve o adiamento MAIS RECENTE (por `pedido_em`), ou `null`. */
export function latestAcaoAdiadaFor(commentsBodies: readonly string[]): AcaoAdiada | null {
  const items = parseAcaoAdiadaMarkers(commentsBodies);
  if (items.length === 0) return null;
  return items.reduce((latest, current) => (current.pedido_em > latest.pedido_em ? current : latest));
}

/**
 * #15308 — teto de adiamentos seguidos. No 3º `acao-adiada` seguido, a
 * próxima pergunta deixa de ser "já fez?" e vira uma DECISÃO DE DESTINO
 * (engavetar, agendar com data, ou manter registrando o porquê): é a regra
 * do CLAUDE.md ("pergunta que saiu com a mesma resposta 3 vezes seguidas é
 * dívida, não gate") aplicada ao marcador. Medição de 11/12/2026: 9 issues
 * da fila Develop somavam 31 adiamentos (#12569 com 8, #13234 com 6).
 */
export const ACAO_ADIADA_TETO = 3;

/** #15337 — o comentário de roteamento `agendada` que `route-issue.ts` posta
 * (`formatRouteIssueMarker("agendada")` em `issue-route.ts`, sempre na 1ª
 * linha). Literal aqui em vez de importar `issue-route.ts` para não puxar a
 * cadeia de `issue-exec-track.ts` para este módulo; a paridade é travada em
 * `test/desbloqueia-scan.test.ts`. */
export const ROUTE_AGENDADA_MARKER = "<!-- route-issue: track=agendada -->";

/** Resultado de `contarAdiamentosSeguidos`. */
export interface AdiamentosSeguidos {
  /** Quantos adiamentos a issue acumula desde o último evento que reabre a
   * conversa (decisão do editor ou sintoma novo). 0 = nenhum. */
  seguidos: number;
  /** `acao` do adiamento mais recente da sequência, ou `null`. */
  ultimaAcao: string | null;
}

/**
 * #15308 — conta os `acao-adiada` SEGUIDOS da issue, para o teto
 * (`ACAO_ADIADA_TETO`).
 *
 * **"Mesma ação" é a mesma issue, não o mesmo texto.** O campo `acao` é
 * escrito por uma sessão LLM a cada pedido e varia de redação para a mesma
 * pendência: na #12569 os 8 adiamentos dizem "revisar e aprovar os textos
 * dos e-mails de apoio", "aprovar os 4 textos de apoio", "... (rascunho de
 * 03/12)" — igualdade de string contaria 1 ou 2 e o teto nunca dispararia.
 * Cada issue tem uma pendência do editor por vez; o que separa uma
 * pendência da seguinte é um EVENTO, e são esses eventos que zeram a
 * contagem:
 *
 *   - `decisao-editor` posterior ao adiamento (a decisão de destino do
 *     próprio teto — "manter, porque..." — é gravada assim, e zera);
 *   - `bloqueio-execucao` gravado num DIA posterior ao do adiamento (sintoma
 *     novo, o mesmo gatilho de `isAcaoAdiadaAtiva`; mesmo dia não zera,
 *     pela granularidade de `diaUtcDoMarcador`).
 *
 *   - roteamento `agendada` (`<!-- route-issue: track=agendada -->` abrindo
 *     o comentário) posterior ao adiamento, por POSIÇÃO na thread (#15337):
 *     é a saída "agendar" da decisão de destino do teto (Passo 3c de
 *     `/diaria-desbloqueia`), e sem zerar aqui a issue voltava da data já
 *     com 3+ adiamentos e caía de novo em `decisao-destino` em vez do "já
 *     fez?". O marcador de rota não carrega timestamp, daí a posição (mesmo
 *     critério de `roteadaDesdeDecisao` em `desbloqueia-scan.ts`). Enquanto
 *     o prazo não vence a issue fica fora do escopo dos dois consumidores, então
 *     zerar já no roteamento equivale a zerar quando o prazo passa.
 *
 * Adiamento com `pedido_em` que não parseia não conta (dado podre não
 * empurra a issue para o teto). Marcador repetido com o mesmo `pedido_em`
 * (comentário duplicado) conta uma vez.
 */
export function contarAdiamentosSeguidos(commentsBodies: readonly string[]): AdiamentosSeguidos {
  const decision = latestDecisionFor(commentsBodies);
  const bloco = latestExecutionBlockFor(commentsBodies);
  const diaBloco = bloco ? diaUtcDoMarcador(bloco.recorded_at) : null;
  let ultimaRotaAgendada = -1;
  commentsBodies.forEach((body, i) => {
    if (typeof body === "string" && body.trimStart().startsWith(ROUTE_AGENDADA_MARKER)) ultimaRotaAgendada = i;
  });
  const vistos = new Set<string>();
  const validos = parseAcaoAdiadaMarkers(commentsBodies.slice(ultimaRotaAgendada + 1)).filter((a) => {
    if (Number.isNaN(Date.parse(a.pedido_em))) return false;
    if (vistos.has(a.pedido_em)) return false;
    vistos.add(a.pedido_em);
    if (decision && !(a.pedido_em > decision.decided_at)) return false;
    if (diaBloco !== null) {
      const diaAdiamento = diaUtcDoMarcador(a.pedido_em);
      if (diaAdiamento !== null && diaBloco > diaAdiamento) return false;
    }
    return true;
  });
  if (validos.length === 0) return { seguidos: 0, ultimaAcao: null };
  const ultimo = validos.reduce((latest, cur) => (cur.pedido_em > latest.pedido_em ? cur : latest));
  return { seguidos: validos.length, ultimaAcao: ultimo.acao };
}

/**
 * #16400 — quantos roteamentos para `agendada` a issue acumula desde a última
 * `decisao-editor` da thread (por posição: o marcador de rota não carrega
 * timestamp). Roteamento para outro track NÃO zera: a renovação típica é data
 * vence, a rodada re-roteia para `overnight`, mede, e reagenda (#9673).
 */
export function contarAgendamentosSeguidos(commentsBodies: readonly string[]): number {
  let seguidos = 0;
  for (const body of commentsBodies) {
    if (typeof body !== "string") continue;
    if (parseDecisionMarkers([body]).length > 0) seguidos = 0;
    else if (body.trimStart().startsWith(ROUTE_AGENDADA_MARKER)) seguidos++;
  }
  return seguidos;
}

/**
 * O adiamento ainda suprime a pergunta? Dois gatilhos INDEPENDENTES de
 * reabertura, e basta um:
 *
 *   1. **Tempo** — passaram `ACAO_ADIADA_COOLDOWN_DAYS` desde `pedido_em`.
 *   2. **Sintoma novo** — existe um `bloqueio-execucao` gravado num DIA
 *      posterior ao do adiamento. Aí o que se pergunta mudou: o adiamento
 *      respondia ao estado antigo, e suprimir com base nele esconderia um
 *      fato novo.
 *
 * A comparação do gatilho 2 é em DIA, não em instante — `recorded_at` só
 * carrega o dia (ver `diaUtcDoMarcador`). **Limitação assumida:** um
 * bloqueio gravado no MESMO dia do adiamento não reabre a pergunta, porque
 * o dado disponível genuinamente não diz qual veio primeiro. O prejuízo é
 * limitado pelo gatilho 1 — no pior caso a pergunta volta em
 * `ACAO_ADIADA_COOLDOWN_DAYS` dias, nunca "nunca".
 *
 * **Prazo explícito (`ate`, #11916)** substitui o gatilho 1 quando o editor
 * pediu repergunta mais cedo ("em 7 horas"): a supressão vale até
 * `min(ate, pedido_em + ACAO_ADIADA_COOLDOWN_DAYS)`. Só encurta — um `ate`
 * mais longe que o default é limitado a ele. `ate` que não parseia →
 * `false` (fail-open, mesmo critério abaixo).
 *
 * `pedido_em` inválido (não-data) → `false` (não suprime). Fail-open é o
 * lado certo aqui: na dúvida, perguntar de novo é recuperável; suprimir pra
 * sempre por causa de um timestamp podre não é.
 *
 * `pedido_em` no FUTURO → `false`, pelo mesmo fail-open (achado do
 * silent-failure-hunter no review da PR #7711). Sem essa trava, `idadeDias`
 * fica negativo, é sempre `< ACAO_ADIADA_COOLDOWN_DAYS`, e a issue some da
 * bateria até o relógio real alcançar `pedido_em` **e mais 7 dias** — com um
 * erro de ano, para sempre, sem sinal nenhum. Não é hipótese remota: o
 * marcador é composto por uma sessão LLM, não por código determinístico, e
 * este repo já documentou `TZ=... date` devolvendo hora errada no Git Bash.
 * Um adiamento datado no futuro é dado corrompido, não um adiamento válido.
 */
export function isAcaoAdiadaAtiva(
  adiada: AcaoAdiada | null,
  opts: { now?: Date; blocoMaisRecente?: ExecutionBlock | null } = {},
): boolean {
  if (!adiada) return false;
  const pedidoEm = new Date(adiada.pedido_em).getTime();
  if (Number.isNaN(pedidoEm)) return false;
  const bloco = opts.blocoMaisRecente;
  if (bloco) {
    const diaBloco = diaUtcDoMarcador(bloco.recorded_at);
    const diaAdiamento = diaUtcDoMarcador(adiada.pedido_em);
    // `null` em qualquer um dos dois → não dá pra afirmar que houve sintoma
    // novo; deixa o gatilho 1 (tempo) decidir sozinho.
    if (diaBloco !== null && diaAdiamento !== null && diaBloco > diaAdiamento) return false;
  }
  const now = (opts.now ?? new Date()).getTime();
  // Futuro → fail-open (ver docstring). `pedidoEm === now` ainda suprime:
  // é o adiamento acabado de gravar, o caso mais comum de todos.
  if (pedidoEm > now) return false;
  const prazoDefault = pedidoEm + ACAO_ADIADA_COOLDOWN_DAYS * 86_400_000;
  // #11916 — prazo explícito (`ate`) só encurta o default, nunca estende.
  // `ate` podre (não-data) → fail-open, mesmo critério do `pedido_em` podre.
  let prazo = prazoDefault;
  if (adiada.ate !== undefined) {
    const ate = new Date(adiada.ate).getTime();
    if (Number.isNaN(ate)) return false;
    prazo = Math.min(ate, prazoDefault);
  }
  return now < prazo;
}

// ─── CLI wrapper (busca via gh, imprime a decisão mais recente ou nada) ────

/**
 * Corpos dos comentários de autor CONFIÁVEL (OWNER/MEMBER/COLLABORATOR,
 * `trusted-comment-author.ts`) a partir do stdout de `gh issue view --json
 * comments` — pura, nunca lança, fail-soft (`[]`) em payload inválido.
 *
 * #9752: o repo é público e o marcador de decisão/bloqueio/adiamento é JSON
 * em base64 com formato documentado — qualquer conta do GitHub podia postar
 * um marcador válido e fazer o `/diaria-desbloqueia` tratar a pergunta como
 * respondida, o gate `check-trade-off-label-cleared` passar, ou o
 * route-issue/overnight agir numa "decisão" que o editor nunca tomou. O
 * `gh issue view --json comments` já traz `authorAssociation` por
 * comentário; o filtro é por esse campo (fail-closed: ausente = descarta).
 * Ordem cronológica preservada (consumidores dependem dela, ver
 * `decision-label-drift.ts`).
 */
export function trustedCommentBodiesFromIssueViewJson(stdout: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  return trustedCommentBodies((parsed as { comments?: unknown }).comments) ?? [];
}

/** Exportada (#5560) — reusada por `scripts/check-campaign-docs-sync.ts`, que
 * também precisa buscar os comentários brutos de uma issue via `gh` antes de
 * resolver a decisão mais recente (`latestDecisionFor`). Sem exportar, o
 * outro módulo duplicava esta função verbatim — duas cópias da mesma lógica
 * de I/O podendo divergir silenciosamente se uma fosse corrigida sem a
 * outra (achado do review dedicado do PR #5560).
 *
 * Desde o #9752 devolve só comentários de autor confiável — ver
 * `trustedCommentBodiesFromIssueViewJson`. */
export function fetchCommentBodies(issueNumber: number, cwd: string, repo?: string): string[] {
  return fetchCommentBodiesResult(issueNumber, cwd, repo).bodies;
}

/**
 * Variante de `fetchCommentBodies` que NÃO confunde "falha de leitura" com
 * "nenhum comentário" (#10618, fatia 4, review G): um gate que decide por
 * "há decisão registrada?" precisa saber que não leu nada, senão a falha vira
 * "no-decision" e o gate passa. Nunca lança; `error` presente ⇒ `bodies: []`
 * não significa nada.
 */
export function fetchCommentBodiesResult(
  issueNumber: number,
  cwd: string,
  repo?: string,
): { bodies: string[]; error?: string } {
  // #10618 (fatia 4): `repo` = outro repo da allowlist → `-R owner/repo`.
  const result = spawnSync(
    "gh",
    ["issue", "view", String(issueNumber), ...(repo ? ["-R", repo] : []), "--json", "comments"],
    { cwd, encoding: "utf8", timeout: 15_000 },
  );
  if (result.error) return { bodies: [], error: `gh não pôde ser executado: ${result.error.message}` };
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").toString().trim();
    return { bodies: [], error: `gh issue view saiu com status ${result.status}${stderr ? `: ${stderr}` : ""}` };
  }
  if (!result.stdout) return { bodies: [], error: "gh issue view retornou stdout vazio" };
  try {
    JSON.parse(result.stdout);
  } catch (e) {
    return { bodies: [], error: `JSON malformado de gh issue view: ${(e as Error).message}` };
  }
  return { bodies: trustedCommentBodiesFromIssueViewJson(result.stdout) };
}

/**
 * #10216 — monta o marcador `acao-adiada` a partir de argv
 * (`--print-acao-adiada-marker --acao "..." [--motivo "..."] [--sessao develop]
 * [--cooldown-horas N]`), pra o playbook do `/diaria-desbloqueia` não compor
 * base64 à mão. Pura: devolve o marcador ou uma mensagem de erro de uso.
 *
 * `--cooldown-horas N` (#11916): o editor pediu repergunta em N horas — grava
 * `ate = now + N h`. N precisa ser número > 0 e ≤ 24 × `ACAO_ADIADA_COOLDOWN_DAYS`
 * (a flag só encurta o default; pedir mais que isso é erro de uso, não um
 * adiamento longo silenciosamente truncado).
 */
export function acaoAdiadaMarkerFromArgs(
  args: readonly string[],
  now: Date = new Date(),
): { marker: string } | { error: string } {
  const val = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i === -1 ? undefined : args[i + 1];
  };
  const acao = (val("--acao") ?? "").trim();
  if (!acao) return { error: "--acao é obrigatório e não-vazio" };
  const sessao = val("--sessao") ?? "develop";
  if (sessao !== "continuo" && sessao !== "overnight" && sessao !== "develop") {
    return { error: `--sessao inválido: ${sessao} (continuo|overnight|develop)` };
  }
  let ate: string | undefined;
  if (args.includes("--cooldown-horas")) {
    const raw = (val("--cooldown-horas") ?? "").trim();
    const horas = raw === "" ? Number.NaN : Number(raw);
    const maxHoras = ACAO_ADIADA_COOLDOWN_DAYS * 24;
    if (!Number.isFinite(horas) || horas <= 0 || horas > maxHoras) {
      return { error: `--cooldown-horas inválido: ${raw || "(vazio)"} (número > 0 e ≤ ${maxHoras})` };
    }
    ate = new Date(now.getTime() + horas * 3_600_000).toISOString();
  }
  return {
    marker: formatAcaoAdiadaMarker({
      pedido_em: now.toISOString(),
      acao,
      motivo: (val("--motivo") ?? "").trim(),
      sessao,
      ...(ate !== undefined ? { ate } : {}),
    }),
  };
}

/**
 * #14557 — monta o marcador `decisao-editor` a partir de argv
 * (`--print-decision-marker --pergunta "..." --resposta "..." [--sessao develop]`),
 * para decisão que não fala de toggle. O caminho com toggle segue em
 * `check-decision-state-drift.ts --print-marker --toggle ...` (#10105). Pura:
 * devolve o marcador ou uma mensagem de erro de uso. `decided_at` = `now`.
 *
 * #16401 — com `--registro-privado --issue N [--repo owner/name]` devolve o
 * comentário público INTEIRO (marcador + ponteiro neutro). `--pergunta` e
 * `--resposta` são recusados: o teor vai só para o arquivo em `data/`.
 */
export function decisionMarkerFromArgs(
  args: readonly string[],
  now: Date = new Date(),
): { marker: string } | { error: string } {
  const has = (flag: string): boolean => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  const val = (flag: string): string | undefined => {
    // `--flag=valor`: única forma de um valor começar com `--`.
    const inline = args.find((a) => a.startsWith(`${flag}=`));
    if (inline !== undefined) return inline.slice(flag.length + 1);
    const i = args.indexOf(flag);
    if (i === -1) return undefined;
    const v = args[i + 1];
    // Flag seguida de outra flag (ou de nada) não tem valor — `--pergunta
    // --resposta x` não pode gravar "--resposta" como pergunta.
    return v === undefined || v.startsWith("--") ? "" : v;
  };
  const privado = args.includes("--registro-privado");
  if (privado && (has("--pergunta") || has("--resposta"))) {
    return { error: "--registro-privado não aceita --pergunta/--resposta: o teor vai só para o arquivo em data/" };
  }
  const issue = Number(val("--issue"));
  if (privado && (!Number.isInteger(issue) || issue <= 0)) {
    return { error: "--registro-privado exige --issue N" };
  }
  const repo = val("--repo")?.trim();
  if (privado && repo === "") {
    return { error: "--repo presente exige owner/name" };
  }
  const registro = privado ? privateDecisionPath(issue, repo) : undefined;
  const pergunta = privado ? PRIVATE_DECISION_PERGUNTA : (val("--pergunta") ?? "").trim();
  if (!pergunta) return { error: "--pergunta é obrigatório e não-vazio" };
  const resposta = privado ? PRIVATE_DECISION_RESPOSTA : (val("--resposta") ?? "").trim();
  if (!resposta) return { error: "--resposta é obrigatório e não-vazio" };
  const sessao = val("--sessao") ?? "develop";
  if (!(KNOWN_DECISION_SESSION_KINDS as readonly string[]).includes(sessao)) {
    return { error: `--sessao inválido: ${sessao || "(vazio)"} (${KNOWN_DECISION_SESSION_KINDS.join("|")})` };
  }
  const marker = formatDecisionMarker({
    decided_at: now.toISOString(),
    pergunta,
    resposta,
    sessao: sessao as SessionKind,
    ...(registro ? { registro_privado: registro } : {}),
  });
  if (!registro) return { marker };
  return { marker: `${marker}\n\nDecisão do editor registrada em registro privado (\`${registro}\`).` };
}

async function main() {
  const args = expandFileArgs(process.argv.slice(2), ["pergunta", "resposta"]);
  if (args.includes("--print-decision-marker")) {
    const r = decisionMarkerFromArgs(args);
    if ("error" in r) {
      process.stderr.write(`${r.error}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(r.marker + "\n");
    return;
  }
  if (args.includes("--print-acao-adiada-marker")) {
    const r = acaoAdiadaMarkerFromArgs(args);
    if ("error" in r) {
      process.stderr.write(`${r.error}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(r.marker + "\n");
    return;
  }
  const issueFlagIdx = args.indexOf("--issue");
  if (issueFlagIdx === -1 || !args[issueFlagIdx + 1]) {
    process.stderr.write("uso: npx tsx scripts/lib/issue-decisions.ts --issue N\n");
    process.exitCode = 1;
    return;
  }
  const issueNumber = Number(args[issueFlagIdx + 1]);
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) {
    process.stderr.write(`--issue inválido: ${args[issueFlagIdx + 1]}\n`);
    process.exitCode = 1;
    return;
  }
  const bodies = fetchCommentBodies(issueNumber, process.cwd());
  const decision = latestDecisionFor(bodies);
  const executionBlock = latestExecutionBlockFor(bodies);
  if (!decision && !executionBlock) {
    process.stdout.write("");
    return;
  }
  // Formato combinado (#5373 item 5) — decisão e bloqueio-de-execução são
  // estados independentes, os dois podem coexistir (decisão tomada, execução
  // ainda presa) ou só um existir. `decision`/`execution_block` ficam
  // `null` quando ausentes em vez de a chave sumir, pra leitura previsível.
  process.stdout.write(
    JSON.stringify({ decision, execution_block: executionBlock }, null, 2) + "\n",
  );
}

const isDirectRun = isMainModule(import.meta.url);

if (isDirectRun) {
  main();
}
