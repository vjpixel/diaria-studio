/**
 * scripts/lib/route-reason-guard.ts (#7288 Parte A)
 *
 * Lógica PURA (sem I/O) que detecta quando um `--reason` passado a
 * `--track agendada` (`scripts/route-issue.ts`) na verdade descreve algo
 * que NÃO é uma data — dependência de outra issue, resposta pendente do editor
 * (#17123), gatilho condicional sem data, ou tamanho de escopo — e deveria ter
 * usado outro mecanismo.
 *
 * ─── A medição que motivou (#7288, 03/09/2026) ─────────────────────────────
 *
 * Auditoria de 20 issues `agendada`: 11 (55%) tinham o marcador
 * `aguardando-ate:` sem nenhum evento de calendário por trás. Só 10 dessas
 * 11 têm número de issue citado explicitamente na tabela de motivos da
 * #7288 (a 11ª entra na contagem "11 das 20" do corpo da issue, mas não é
 * nomeada na tabela) — os 10 nomeados são o corpus VERIFICÁVEL usado aqui
 * e em `test/route-reason-guard.test.ts`. `#7201` aparece entre parênteses
 * na tabela original da issue (sinal de caso menos certo que os outros 3
 * de escopo) — MANTIDO no corpus mesmo assim: incerteza no julgamento
 * original não é motivo pra apagar o caso da contagem, só pra marcá-lo (o
 * teste correspondente documenta isso explicitamente).
 *
 *   | padrão do motivo                                    | issues        | mecanismo certo         |
 *   |------------------------------------------------------|---------------|--------------------------|
 *   | "fatia própria" / "grande demais pra uma unidade"    | #7206, #7204, #7137, #7201 (menos certo) | fatiar em issue própria |
 *   | "segurar até o #N fechar" / "mesma cautela que #A/#B"| #6771, #7043, #6624  | `depends-on:` (#7137)  |
 *   | "só morde quando X voltar" / "reavaliar se..."       | #7036, #6783         | `--track bloqueada`    |
 *   | motivo em branco                                      | #6674                | (nenhum — recusa incondicional, ver `routeIssue`) |
 *
 * `detectNonDateReason` cobre as 3 primeiras famílias da tabela (a 4ª — motivo em
 * branco — é checada separadamente em `routeIssue`, ANTES desta função
 * rodar, porque não tem "padrão" a detectar, só ausência). Escape hatch:
 * `--force` no CLI bypassa só esta detecção de PADRÃO — nunca o motivo em
 * branco.
 *
 * ─── Por que regex, não NLP/heurística mais sofisticada ────────────────────
 *
 * Os 4 padrões são citados literalmente no corpo da issue de origem —
 * vocabulário observado em texto real escrito por sessões diferentes ao
 * longo de ~3 semanas, não inventado. `test/route-reason-guard.test.ts`
 * usa os 10 motivos reais NOMEADOS da auditoria (dos 11 totais medidos —
 * ver tabela acima) como corpus de regressão (#633) — qualquer
 * relaxamento de regex que deixe de pegar um deles quebra o teste.
 *
 * Falso positivo é esperado e aceitável (a issue já previa isso: "escape
 * hatch explícito... recusar sem saída vira contorno criativo, não
 * disciplina") — por isso o `--force` existe, não por isso a detecção deve
 * ser mais frouxa.
 *
 * ─── Falsos positivos/negativos conhecidos, aceitos, NÃO consertados ───────
 * (achado do review do #7316 — registrado aqui em vez de "descoberto de
 * novo" pela próxima pessoa que ler o código; cobertos por teste dedicado,
 * `test/route-reason-guard.test.ts`, describe "limitações conhecidas"):
 *
 *   1. `CONDITIONAL_RE`/`SCOPE_RE` colidem com razão que TEM uma data real
 *      mas também usa vocabulário parecido (ex: "só volto a olhar isso se
 *      a Beehiiv responder até 2026-09-10" casa `CONDITIONAL_RE` via "só
 *      ... se"; "ficou grande demais até fecharmos a fatia em 09/09" casa
 *      `SCOPE_RE` via "grande demais") — FALSO POSITIVO, recusa uma razão
 *      legítima. `--force` é o escape hatch — é exatamente pra este caso
 *      que ele existe.
 *   2. Razão vaga sem `#N` e sem nenhum dos 2 gatilhos de texto passa
 *      batida (`null`, aceita) mesmo quando não é uma data de verdade —
 *      FALSO NEGATIVO, o guard não pega toda vaguidão, só os 3 padrões de
 *      texto medidos na auditoria original.
 *   3. (#12244) Referência ENTRE PARÊNTESES (`(#N)`, `(PR #N)`) só conta
 *      com verbo de espera propriamente dito (`WAIT_VERB_RE`), nunca com
 *      conectivo temporal sozinho. "reabrir depois do merge (#12129)" passa
 *      (`null`) — FALSO NEGATIVO aceito: tem a mesma forma de "o CTR caiu
 *      depois do teste (PR #12129)", que é contexto, e nenhum regex separa
 *      as duas. `#N` solto ("depois que #N fechar") segue contando.
 *
 * Os dois são consequência direta de detectar por REGEX sobre vocabulário
 * observado, não por entendimento semântico — trade-off deliberado (ver
 * seção acima), não uma lacuna a fechar sem antes medir a taxa real de
 * falsos positivos/negativos em produção que justificaria trocar de
 * abordagem. **É também a razão direta pela qual `scripts/backlog-reconcile.ts`
 * precisou de `force: true` incondicional** (não foi escolha de desenho
 * daquele módulo — o texto que ele gera sempre cita `#6198` por
 * atribuição própria, batendo o falso positivo (1) acima toda vez). Desde o
 * #12167 um `#N` só conta com verbo de condição na mesma oração, e a
 * atribuição "(#6198)" sem verbo de condição na oração já não dispara (nem
 * com o verbo tendo uma data/duração como objeto, "adiado até DATA (#6198)",
 * #12220 — exceto "segurar até", que `DEPENDENCY_PHRASE_RE` recusa sempre);
 * o `force` de lá ficou como estava.
 *
 * Desde o #12389 o módulo também guarda a outra ponta do roteamento: razão de
 * `--track develop`/`fora-de-rodada` que ignora um `decisao-editor` vigente
 * (`detectIgnoredDecision`, seção no fim do arquivo). Desde o #12545, também
 * a razão de `--track bloqueada` que ignora um destravamento de menos de 24 h
 * (`detectIgnoredRecentUnblock`). Desde o #12744, a razão de `--track
 * bloqueada` que contraria o roteamento mais recente, sem janela de tempo
 * (`detectIgnoredLatestRoute`, última seção).
 *
 * @see scripts/route-issue.ts (routeIssue — chama isto pra `--track agendada`)
 * @see scripts/lib/issue-depends-on.ts (mecanismo certo pra dependência)
 * @see scripts/lib/route-marker-staleness.ts (Parte B — varredura periódica irmã)
 */

export type NonDateReasonCategory = "dependencia" | "resposta-do-editor" | "gatilho-condicional" | "escopo";

export interface NonDateReasonFinding {
  category: NonDateReasonCategory;
  message: string;
}

/** Cita outra issue como condição ("segurar até #N fechar", "mesma cautela
 * que já adia #A/#B"). Os dois bordões casam sozinhos; uma referência `#N`
 * só conta quando divide a oração com um verbo/conectivo de condição
 * (`DEPENDENCY_VERB_RE`, ver `citesRefAsCondition`).
 *
 * #12167: antes, qualquer `#N` recusava. Uma razão como "PR #12129 mergeada
 * (teste A/B); reavaliar em 2026-12-01" cita o PR como CONTEXTO do que já foi
 * feito, e a única condição é a data — foi recusada 2 de 2 vezes, e o
 * contorno (apagar a referência) tirava da razão justamente o que explica a
 * decisão. */
const DEPENDENCY_PHRASE_RE = /segurar\s+at[ée]|mesma\s+cautela/i;

/** Vocabulário de espera/condição. Fronteira unicode (o `\b` do JS não vê
 * "é"/"ó" como letra). `adi[ao]` pega adia/adiado/adiar sem pegar "adicionar". */
const DEPENDENCY_VERB_RE =
  /(?<![\p{L}\p{N}])(?:depend\p{L}*|aguard\p{L}*|esper\p{L}*|bloque\p{L}*|adi[ao]\p{L}*|segur\p{L}*|condicion\p{L}*|pr[ée]-?requisito\p{L}*|at[ée]|depois|ap[oó]s|antes|quando|enquanto)(?![\p{L}\p{N}])/iu;

/** Uma oração = trecho entre pontuação forte (". ; ( ) [ ] — –" ou quebra de linha). */
const CLAUSE_SPLIT_RE = /[.;()[\]\n—–]+/;

/** Verbo de espera propriamente dito — sem os conectivos temporais
 * (até/depois/antes/após/quando/enquanto) de `DEPENDENCY_VERB_RE`. É o que
 * faz uma referência ENTRE PARÊNTESES contar como condição (#12236): "o CTR
 * caiu depois do teste (PR #12129)" usa "depois" como palavra comum e cita o
 * PR como contexto. */
const WAIT_VERB_RE =
  /(?<![\p{L}\p{N}])(?:depend\p{L}*|aguard\p{L}*|esper\p{L}*|bloque\p{L}*|adi[ao]\p{L}*|segur\p{L}*|condicion\p{L}*|pr[ée]-?requisito\p{L}*)(?![\p{L}\p{N}])/iu;

/** Condição de CALENDÁRIO: conectivo ancorado numa data ("até 2026-12-01",
 * "antes de 01/12", "para 2026-12-01") ou uma duração ("2 semanas", "mais 10
 * dias"). Sai da oração antes da busca por verbo de condição. */
const TIME_ANCHOR_SRC =
  String.raw`(?:(?:at[ée]|para|por|antes\s+d[eo]|depois\s+d[eo]|ap[oó]s)\s+(?:o\s+)?(?:dia\s+)?\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?|(?:(?:por|mais)\s+)*\d+\s+(?:dias?|semanas?|m[eê]s(?:es)?|horas?)(?![\p{L}\p{N}]))`;
const TIME_ANCHOR_RE = new RegExp(String.raw`(?<![\p{L}\p{N}#§])${TIME_ANCHOR_SRC}`, "giu");
/** O mesmo, com o verbo de espera colado na frente ("adiado até DATA",
 * "Adiado para DATA", "esperando 2 semanas"): o verbo tem o TEMPO como objeto.
 * #12220: só é absorvido junto quando a oração não cita `#N` solto — em
 * "esperar 2 semanas pelo #12130" o verbo espera também a issue e fica. */
const VERB_TIME_ANCHOR_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}#§])(?:adi[ao]\p{L}*|esper\p{L}*|aguard\p{L}*|segur\p{L}*)\s+${TIME_ANCHOR_SRC}`,
  "giu",
);

/** Parênteses/colchetes curtos com referência `#N` ("(#12129)", "(#1, #2)",
 * "[#9001]", "(PR #12129)", "(ver #9001)" — até 2 palavras antes da lista de
 * refs). #12215/#12236: com o split em `(`/`)`, o `#N` dessa forma caía numa
 * oração própria, sem o verbo, e "aguardando o merge (PR #12129)" passava. O
 * grupo é desembrulhado ANTES do split, com as refs marcadas como `§N`
 * (atribuição): volta para a oração em que está escrito, mas só conta com um
 * verbo de espera propriamente dito (`WAIT_VERB_RE`). Parêntese com mais
 * texto ("(teste A/B do assunto no ar)") segue sendo oração à parte.
 * #12282: as palavras antes das refs voltam JUNTO — o verbo de espera pode
 * estar dentro do parêntese ("(aguardando #12130)", "(depende de #12130)"), e
 * devolver só as refs o apagava, deixando a razão passar como data. O "." do
 * prefixo ("cf.") sai na volta: é separador de oração. */
const REF_GROUP_RE =
  /[([]\s*((?:[\p{L}.:]+\s+){0,2})(#\d+(?:\s*(?:,|\/|(?<![\p{L}\p{N}])e(?![\p{L}\p{N}]))\s*#\d+)*)\s*[)\]]/giu;

/** `#N` na mesma oração que um verbo de condição ("aguardando #N", "depois
 * que #N fechar"). "PR #N mergeada" sozinho, sem verbo, é contexto. */
function citesRefAsCondition(reason: string): boolean {
  return reason
    .replace(REF_GROUP_RE, (_m, prefix: string, refs: string) => ` ${prefix.replace(/\./g, "")}${refs.replace(/#/g, "§")} `)
    .split(CLAUSE_SPLIT_RE)
    .some((raw) => {
      const bareRef = /#\d+/.test(raw);
      const clause = (bareRef ? raw : raw.replace(VERB_TIME_ANCHOR_RE, " ")).replace(TIME_ANCHOR_RE, " ");
      if (/#\d+/.test(clause) && DEPENDENCY_VERB_RE.test(clause)) return true;
      return /§\d+/.test(clause) && WAIT_VERB_RE.test(clause);
    });
}

/** Gatilho condicional sem data ("só morde quando X voltar", "reavaliar só
 * se a assinatura recorrer") — a condição de retomada é um EVENTO, não uma
 * data no calendário. `\bs[oó](?=\s|$)[^.]*\b(se|quando)\b` casa "só" e
 * "se"/"quando" na MESMA frase mesmo quando não adjacentes (ex: "só morde
 * quando..."), delimitado por ponto final pra não vazar pra frase seguinte.
 * `(?=\s|$)` no lugar de um 2º `\b` depois de `[oó]` de propósito — `\b` do
 * JS usa `\w` ASCII (sem diacríticos sem a flag `/u` + `\p{}`), então "ó"
 * não conta como caractere de palavra e `\b` logo depois dele falha em
 * combinar com o espaço seguinte (dois lados "não-palavra" não é fronteira)
 * — bug medido ao vivo no corpus de teste (#7036: "só morde quando" não
 * batia até este ajuste). */
const CONDITIONAL_RE = /\bs[oó](?=\s|$)[^.]*\b(se|quando)\b|\breavaliar\b[^.]*\bse\b|\bcautela\b/i;

/** Tamanho de escopo ("fatia própria", "grande demais pra uma unidade de
 * rodada") — a issue precisa ser fatiada, não agendada pra uma data
 * arbitrária. */
const SCOPE_RE = /fatia\s+pr[oó]pria|escopo\s+residual|grande[s]?\s+demais|unidade\s+de\s+rodada/i;

/** #17123: a razão espera o editor RESPONDER. O /diaria-desbloqueia não varre
 * `agendada`, então a pergunta só chegaria quando a data vencesse. Exige o
 * pedido em aberto: "por decisão do editor, reavaliar em DD/MM" é data. */
const EDITOR_SAYS = "(?:dizer|responder|decidir|confirmar|escolher|aprovar|informar)";
const EDITOR_ANSWER = "(?:resposta|decis[ãa]o|confirma[çc][ãa]o|escolha|aprova[çc][ãa]o|aval|retorno|ok)";
const EDITOR_WAIT_RE = new RegExp(
  // "nada depende do editor" nega a espera.
  "(?<![\\p{L}\\p{N}]|(?<![\\p{L}\\p{N}])(?:n[ãa]o|nada|nem)\\s+(?:mais\\s+)?)(?:" +
    [
      `(?:aguard\\p{L}*|esper\\p{L}*|falta\\p{L}*|depende\\p{L}*|pendente)\\s+(?:(?:a|o|uma?|de|da|pel[ao]|por)\\s+)?${EDITOR_ANSWER}\\s+d[oe]\\s+editor`,
      `(?:aguard\\p{L}*|esper\\p{L}*|falta\\p{L}*)\\s+(?:o\\s+)?editor\\s+${EDITOR_SAYS}`,
      "depende\\p{L}*\\s+do\\s+editor",
      // "decisão do editor de 24/12" é decisão já tomada, não pedido em aberto.
      `(?:é|fica\\p{L}*)\\s+(?:uma\\s+)?${EDITOR_ANSWER}\\s+do\\s+editor(?!\\s+de\\s+(?:\\d{1,2}[/-]\\d{1,2}|\\d{4}-))`,
      `${EDITOR_ANSWER}\\s+do\\s+editor\\s+pendente`,
      `editor\\s+(?:ainda\\s+)?(?:precisa|tem\\s+(?:que|de))\\s+${EDITOR_SAYS}`,
    ].join("|") +
    ")(?![\\p{L}\\p{N}])",
  "iu",
);

/**
 * Detecta se `reason` (já sabido não-vazio pelo caller) descreve uma das 4
 * famílias de não-data. Ordem de checagem importa quando o texto casa mais
 * de um padrão (ex: "mesma cautela que #6621" casa DEPENDENCY_PHRASE_RE pelo
 * bordão E CONDITIONAL_RE via "cautela") — dependência é sempre o veredito mais
 * específico e o mecanismo mais acionável (`depends-on:` desarma sozinho),
 * então checa primeiro. `null` = nenhum padrão bateu, reason aceito.
 */
export function detectNonDateReason(reason: string): NonDateReasonFinding | null {
  if (DEPENDENCY_PHRASE_RE.test(reason) || citesRefAsCondition(reason)) {
    return {
      category: "dependencia",
      message:
        'razão cita outra issue como condição — isso é dependência, não data: use "--track bloqueada --depends-on N" ' +
        "(marcador depends-on:, #7137), que desarma sozinho quando #N fechar",
    };
  }
  if (EDITOR_WAIT_RE.test(reason)) {
    return {
      category: "resposta-do-editor",
      message:
        'razão espera resposta do editor, que o /diaria-desbloqueia não pergunta em agendada: use "--track develop" ' +
        "com a pergunta na razão (#17123); se há também um evento com data, a pergunta vem primeiro",
    };
  }
  if (CONDITIONAL_RE.test(reason)) {
    return {
      category: "gatilho-condicional",
      message:
        'razão descreve um gatilho condicional sem data — use "--track bloqueada --reason \\"...\\"" ' +
        "(bloqueio externo, revisado no alarme periódico de #7270) em vez de uma data arbitrária",
    };
  }
  if (SCOPE_RE.test(reason)) {
    return {
      category: "escopo",
      message:
        "razão descreve tamanho de escopo (fatia própria/escopo residual), não uma data — " +
        'fatie em issue(s) própria(s) ("gh issue create") em vez de agendar',
    };
  }
  return null;
}

// ─── Resíduo de execução ao vivo não é fila de sessão (#15308) ────────────
//
// Medição de 11/12/2026: 5 das 19 issues da fila Develop (#15217, #15224,
// #15225, #15227, #15246) eram resíduo que o overnight devolveu depois de
// mergear o código — "falta medir ao vivo", "exige publicação real",
// "primeira execução real", "teste real por DM". Nenhuma sessão develop
// adianta isso: a issue espera o próximo episódio/publicação/envio. O
// destino certo é `--track agendada --until {data do próximo evento}`, que
// volta à fila sozinho quando a data chega.
//
// Regex sobre o vocabulário dessas 5 razões reais (corpus em
// `test/route-reason-guard.test.ts`). Falso positivo esperado: resíduo que
// exige o editor PRESENTE numa sessão de fato (ex.: enviar um formulário
// pela conta Google dele) — `--force` é o escape hatch, como no guard de
// `agendada` acima.

/** "execução/publicação/envio/teste/episódio real", "primeira
 * execução/publicação/rodada", "medir (X) ao vivo", "execução ao vivo".
 * "ao vivo" sozinho NÃO conta: "editor destravou ao vivo" e "upload ao vivo
 * (guard de publicação proíbe executar)" (#12078) são trabalho que uma
 * sessão develop faz na hora, sem esperar evento. Fronteira unicode, como
 * no resto do arquivo. */
const LIVE_RESIDUE_RE =
  /(?<![\p{L}\p{N}])(?:(?:execu[çc][ãa]o|publica[çc][ãa]o|envio|teste|epis[óo]dio|rodada)s?\s+rea(?:l|is)|primeir[ao]\s+(?:execu[çc][ãa]o|publica[çc][ãa]o|rodada|envio)|(?:medir|medi[çc][ãa]o|execu[çc][ãa]o)\s+(?:[\p{L}\p{N}_-]+\s+)?ao\s+vivo)(?![\p{L}\p{N}])/iu;

/**
 * `null` = pode rotear para `develop`. String = motivo da recusa: a razão
 * descreve resíduo que espera um evento real (execução/publicação ao vivo),
 * que é `agendada`, não fila de sessão develop.
 */
export function detectLiveExecutionResidue(reason: string): string | null {
  const m = LIVE_RESIDUE_RE.exec(reason);
  if (!m) return null;
  return (
    `a razão descreve resíduo de execução ao vivo ("${m[0]}") — isso espera um evento real (próximo episódio, ` +
    `publicação, envio), não uma sessão develop: use "--track agendada --until AAAA-MM-DD --reason \\"aguarda {evento} ` +
    `em {data}: ...\\"" com a data do próximo evento (#15308); use --force se o resíduo exige mesmo o editor presente numa sessão`
  );
}

// ─── Decisão do editor vigente (#12389) ────────────────────────────────────
//
// A #12104 tinha `decisao-editor` de 04/11 ("remover o modo --title-mode
// text, sem import no Premiere") e mesmo assim voltou a `develop` duas vezes
// (04/11 06:23Z e 08/11 02:08Z) com razões que pediam justamente o que a
// decisão já respondia ("as duas opções exigem import real no Premiere",
// "... ou decisão de remover o modo"). O roteador da outra sessão decidiu
// pelo corpo da issue ("Escolher um dos caminhos") sem ler o comentário de
// decisão — o mecanismo do #5373 existe para que isso nunca aconteça.
//
// Regra: com um `decisao-editor` na thread, rotear para um track que espera
// o editor (`develop`, `fora-de-rodada`) exige que a razão CITE a decisão
// ("decisão do editor de 04/11 já registrada; ainda exige Chrome logado") ou
// uma sobreposição explícita (`--override-decision "motivo"`). `bloqueada`
// fica fora: bloqueio de execução depois da decisão é o estado legítimo do
// #5373 item 5 (a decisão existe, a execução é que esbarra em algo). A
// #12078, devolvida a develop na mesma janela por guard de publicação, não
// tinha decisão — não é afetada.
//
// Mesma limitação de regex da seção acima: a razão que cita a decisão com
// outro vocabulário é recusada (use `--override-decision`), e a que só
// menciona "decisão do editor de DD/MM" sem ter lido passa. O guard pega o
// caso medido — razão que ignora a decisão por completo —, não toda leitura
// errada.

/** Tracks que significam "precisa do editor" — onde ignorar uma decisão
 * vigente reabre a pergunta já respondida. */
export const DECISION_GUARDED_TRACKS: readonly string[] = ["develop", "fora-de-rodada"];

/** A razão reconhece a decisão já registrada: o marcador pelo nome,
 * "decisão (do editor) de DD/MM | já registrada | tomada | vigente",
 * "já decidido", "o editor decidiu/escolheu". "decisão de remover o modo"
 * (o caso da #12104) NÃO conta: é a decisão pedida de novo, não a citada. */
const DECISION_ACK_RE =
  /decisao-editor|decis[ãa]o\s+(?:do\s+editor\s+)?(?:de\s+\d{1,2}\/\d{1,2}|de\s+\d{4}-\d{2}-\d{2}|j[áa]\s+(?:registrad|tomad|exist)|registrad|tomad|vigente|existente)|j[áa]\s+decidid|editor\s+(?:j[áa]\s+)?(?:decidiu|escolheu|aprovou)/iu;

export function reasonAcknowledgesDecision(reason: string): boolean {
  return DECISION_ACK_RE.test(reason);
}

export interface DecisionGuardInput {
  track: string;
  reason: string;
  /** A decisão mais recente da thread (`latestDecisionFor`), ou `null`. */
  decision: { decided_at: string; resposta: string } | null;
  /** `--motivo` do roteamento. `trade-off` (label `trade-off-real`) devolve a
   * issue ao briefing sem sair do track `overnight`: é a mesma pergunta ao
   * editor por outra porta (#12744, caso #12737). */
  motivo?: string;
}

/** Motivos que, em qualquer track, põem a issue de volta na fila de perguntas
 * ao editor. */
export const DECISION_GUARDED_MOTIVOS: readonly string[] = ["trade-off"];

/**
 * `null` = pode rotear. String = motivo da recusa: há decisão do editor na
 * thread, o track pedido espera o editor e a razão não cita a decisão.
 */
export function detectIgnoredDecision(input: DecisionGuardInput): string | null {
  const { track, reason, decision, motivo } = input;
  const byMotivo = motivo !== undefined && DECISION_GUARDED_MOTIVOS.includes(motivo);
  if (!decision || (!DECISION_GUARDED_TRACKS.includes(track) && !byMotivo)) return null;
  if (reasonAcknowledgesDecision(reason)) return null;
  const what = byMotivo && !DECISION_GUARDED_TRACKS.includes(track)
    ? `--track ${track} --motivo ${motivo}`
    : `--track ${track}`;
  return (
    `a issue tem decisão do editor registrada em ${decision.decided_at.slice(0, 10)} ` +
    `(resposta: "${decision.resposta}") e ${what} devolve a issue ao editor sem citá-la. ` +
    `Releia a decisão: se ela resolve o que a razão pede, roteie para overnight; se ainda falta algo ` +
    `depois dela, diga isso na razão ("decisão do editor de DD/MM já registrada; ainda exige ...") ` +
    `ou use --override-decision "motivo" (#12389, #5373).`
  );
}

// ─── Destravamento recente (#12545) ────────────────────────────────────────
//
// A #12348 foi destravada em 08/11 14:44Z: o editor comentou o token Meta
// novo (com `instagram_manage_insights`, gravado no Doppler e no Worker) e
// roteou a issue para `overnight`. Às 23:49Z a rodada overnight 261108b
// devolveu a issue para `bloqueada` com a razão do CORPO ("token Meta sem
// escopo instagram_manage_insights; ação do editor"), sem ter lido a thread.
// O guard de staleness (#11301) não pegou porque a rodada passou um
// `--triaged-at` posterior ao roteamento: declarou ter lido, e não tinha.
//
// Regra: `--track bloqueada` é recusado quando o roteamento confiável mais
// recente da thread é de OUTRO track, tem menos de 24 h e registra um
// destravamento: o próprio comentário de roteamento, ou um comentário
// confiável postado até 30 min antes dele (o par "explica + roteia" do
// /diaria-desbloqueia), usa vocabulário de destravamento, ou a thread já
// tinha um `bloqueada` antes dele (a issue SAIU de bloqueada). A razão passa
// se reconhecer o destravamento ("destravada em 08/11, mas o probe ainda dá
// 403"); `--override-unblock "motivo"` sobrepõe. Mesma limitação de regex das
// seções acima: o guard pega o caso medido, não toda leitura errada.

/** Janela em que um roteamento para outro track ainda conta como "recente". */
export const RECENT_UNBLOCK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Até quanto antes do roteamento um comentário explicativo ainda conta como
 * parte dele (na #12348, 6 s; 30 min dá folga a uma sessão lenta). */
export const UNBLOCK_EXPLANATION_WINDOW_MS = 30 * 60 * 1000;

/** Vocabulário de "o bloqueio caiu": destravar/desbloquear, bloqueio
 * removido/resolvido, credencial renovada/instalada/gravada, escopo já
 * concedido, probe que voltou 200. Medido nos comentários da #12348. */
const UNBLOCK_VOCAB_RE =
  /destrav\p{L}*|desbloque\p{L}*|bloqueio\s+(?:caiu|removid\p{L}*|resolvid\p{L}*|saiu)|(?:token|credencial|chave|escopo)\p{L}*\s+(?:\S+\s+){0,3}?(?:renovad|instalad|gravad|concedid|configurad)\p{L}*|(?:renovad|instalad|gravad)\p{L}*\s+no\s+(?:Doppler|Worker)|granted:\s*true|respond\p{L}*\s+200/iu;

export function textReportsUnblock(text: string): boolean {
  return UNBLOCK_VOCAB_RE.test(text);
}

/** A razão do novo `bloqueada` reconhece o destravamento recente em vez de
 * ignorá-lo: cita o destravamento, ou diz que o bloqueio voltou/persiste. */
const UNBLOCK_ACK_RE =
  /destrav\p{L}*|desbloque\p{L}*|bloqueio\s+(?:voltou|persiste|continua|reapareceu)/iu;

export function reasonAcknowledgesUnblock(reason: string): boolean {
  return UNBLOCK_ACK_RE.test(reason);
}

export interface RecentUnblockComment {
  body: string;
  createdAt?: string;
}

export interface RecentUnblockInput {
  track: string;
  reason: string;
  now: Date;
  /** Comentários de autor confiável, com `createdAt` (ordem livre). */
  comments: readonly RecentUnblockComment[];
  /** Track do marcador `route-issue` no início do corpo, ou `null`
   * (`parseRouteIssueMarkerAtStart`, injetado para o módulo seguir sem import). */
  parseTrack: (body: string) => string | null;
}

/**
 * `null` = pode rotear. String = motivo da recusa: o roteamento mais recente
 * é um destravamento de menos de 24 h e a razão do `bloqueada` não o cita.
 * Comentário sem `createdAt` legível fica de fora (não dá para situá-lo na
 * janela); quem protege esse caso é o guard de staleness do #11301.
 */
export function detectIgnoredRecentUnblock(input: RecentUnblockInput): string | null {
  const { track, reason, now, comments, parseTrack } = input;
  if (track !== "bloqueada") return null;
  const dated = comments
    .map((c) => ({ ...c, ms: Date.parse(c.createdAt ?? "") }))
    .filter((c) => Number.isFinite(c.ms))
    .sort((a, b) => a.ms - b.ms);
  const routes = dated.filter((c) => parseTrack(c.body) !== null);
  const latest = routes[routes.length - 1];
  if (!latest) return null;
  const latestTrack = parseTrack(latest.body);
  if (latestTrack === "bloqueada") return null;
  const age = now.getTime() - latest.ms;
  if (age < 0 || age > RECENT_UNBLOCK_WINDOW_MS) return null;
  const leftBlocked = routes.slice(0, -1).some((c) => parseTrack(c.body) === "bloqueada");
  const explained = dated.some(
    (c) => c.ms <= latest.ms && latest.ms - c.ms <= UNBLOCK_EXPLANATION_WINDOW_MS && textReportsUnblock(c.body),
  );
  if (!leftBlocked && !explained) return null;
  if (reasonAcknowledgesUnblock(reason)) return null;
  const hours = Math.max(1, Math.round(age / (60 * 60 * 1000)));
  return (
    `a issue foi destravada e roteada para ${latestTrack} em ${latest.createdAt} (há ~${hours} h), e ` +
    `--track bloqueada a devolve ao editor sem citar isso. Releia a thread inteira, não só o corpo: ` +
    `se o bloqueio caiu, siga no track ${latestTrack}; se ele voltou, diga na razão ("destravada em DD/MM, ` +
    `mas ainda ...") ou use --override-unblock "motivo" (#12545).`
  );
}

// ─── Roteamento mais recente contrariado (#12744) ──────────────────────────
//
// O #12545 só segura o `bloqueada` dentro de 24 h de um destravamento. A
// #12348 foi roteada para `overnight` pelo /diaria-desbloqueia em 09/11
// 14:42Z (probe 200) e devolvida a `bloqueada` em 10/11 18:46Z, 28 h depois,
// pela rodada 261110d, com a razão do CORPO ("token Meta sem permissao
// instagram_manage_insights") — fora da janela, o guard deixou passar. Na
// mesma rodada #12120, #12477 e #12578 foram devolvidas do mesmo jeito.
//
// Regra: `--track bloqueada` é recusado sempre que o roteamento confiável
// mais recente da thread é de OUTRO track (sem janela de tempo), a menos que
// a razão cite esse roteamento ("roteada para overnight em 09/11, mas o probe
// de hoje dá 403") ou o destravamento (`reasonAcknowledgesUnblock`).
// `--override-reroute "motivo"` sobrepõe. Mesma limitação de regex das
// seções acima: a razão que cita o roteamento não prova que a sessão leu a
// thread, mas a que o ignora por completo — o caso medido — não passa mais.

/** A razão cita o roteamento anterior: "roteada/roteado/roteamento" seguido,
 * em até 4 palavras, do track dele, de uma data ou de "anterior/mais
 * recente"; ou o nome do marcador (`route-issue`). */
export function reasonAcknowledgesRoute(reason: string, previousTrack: string): boolean {
  if (reasonAcknowledgesUnblock(reason) || /route-issue/i.test(reason)) return true;
  const escaped = previousTrack.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    String.raw`rote(?:ad[ao]s?|amento)(?:\s+\S+){0,4}?\s+(?:${escaped}(?![\p{L}\p{N}-])|\d{1,2}\/\d{1,2}|\d{4}-\d{2}-\d{2}|anterior|mais\s+recente)`,
    "iu",
  );
  return re.test(reason);
}

/**
 * `null` = pode rotear. String = motivo da recusa: o roteamento confiável mais
 * recente é de outro track e a razão do `bloqueada` não o cita. Comentário
 * sem `createdAt` legível fica de fora, como no #12545 (o #11301 cobre).
 */
export function detectIgnoredLatestRoute(input: Omit<RecentUnblockInput, "now">): string | null {
  const { track, reason, comments, parseTrack } = input;
  if (track !== "bloqueada") return null;
  const routes = comments
    .map((c) => ({ ...c, ms: Date.parse(c.createdAt ?? ""), routed: parseTrack(c.body) }))
    .filter((c) => Number.isFinite(c.ms) && c.routed !== null)
    .sort((a, b) => a.ms - b.ms);
  const latest = routes[routes.length - 1];
  if (!latest || latest.routed === "bloqueada") return null;
  const previousTrack = latest.routed as string;
  if (reasonAcknowledgesRoute(reason, previousTrack)) return null;
  return (
    `o roteamento mais recente da thread é para ${previousTrack} (${latest.createdAt}) e --track bloqueada ` +
    `o contraria sem citá-lo. Releia o corpo E todos os comentários: se o que esse roteamento registrou ainda ` +
    `vale, siga no track ${previousTrack}; se não vale mais, diga na razão qual roteamento e por quê ` +
    `("roteada para ${previousTrack} em DD/MM, mas ...") ou use --override-reroute "motivo" (#12744).`
  );
}

// ─── Alarme engavetado por `fora-de-rodada` sem `--motivo` (#15632) ─────────
//
// `--track fora-de-rodada` sem `--motivo` aplica o default genérico `on-hold`
// (`TRACK_ADD_LABEL`), que ENGAVETA a issue: o /diaria-desbloqueia deixa de
// varrê-la e o alarme some da vista. Em 14/12 (/diaria-desbloqueia) a #13044
// e a #8096, issues de alarme de estado (label `alarm`) com `decisao-editor`
// mandando manter o alarme ativo, foram roteadas assim e ganharam `on-hold`
// em silêncio; a correção foi re-rotear à mão com `--motivo alarme-estado`.
//
// Regra: sem `--motivo` explícito, `--track fora-de-rodada` é recusado
// quando a issue carrega `alarm`/`alarm-evento` ou quando a `--reason` diz
// para manter algo ativo. `--motivo` explícito (qualquer um) passa: a
// escolha da label deixou de ser o default silencioso. `--force` sobrepõe
// (engavetar um alarme de propósito, com `on-hold`).
//
// Mesma limitação de regex das seções acima: "manter ativo" dito com outro
// vocabulário passa; a label é o sinal forte, a razão é a rede extra.

/** Labels que marcam a issue como alarme (proveniência, `PROVENIENCE_LABELS`). */
export const ALARM_LABELS: readonly string[] = ["alarm", "alarm-evento"];

/** A razão pede para manter algo ativo ("manter o alarme ativo", "segue
 * ativo", "deixar ativo", "não desligar o alarme"). */
const KEEP_ACTIVE_RE =
  /\b(?:manter|mant[ée]m|mantenha|mantid[oa]s?|deixar|deixa|deixe|seguir|segue|continuar|continua|ficar|fica)\b[^.;\n]{0,40}?\bativ[oa]s?\b|\bn[ãa]o\s+(?:desligar|desativar|engavetar)\b/iu;

export function reasonAsksToKeepActive(reason: string): boolean {
  return KEEP_ACTIVE_RE.test(reason);
}

export interface AlarmShelvingInput {
  track: string;
  /** `--motivo` EXPLÍCITO do caller (nunca o auto-derivado). */
  motivo?: string;
  /** Labels atuais da issue. */
  labels: readonly string[];
  reason: string;
}

/**
 * `null` = pode rotear. String = motivo da recusa: `fora-de-rodada` sem
 * `--motivo` aplicaria `on-hold` numa issue de alarme (label) ou cuja razão
 * pede para mantê-la ativa.
 */
export function detectAlarmShelving(input: AlarmShelvingInput): string | null {
  const { track, motivo, labels, reason } = input;
  if (track !== "fora-de-rodada" || motivo !== undefined) return null;
  const alarmLabel = labels.find((l) => ALARM_LABELS.includes(l));
  const keepActive = reasonAsksToKeepActive(reason);
  if (!alarmLabel && !keepActive) return null;
  const why = alarmLabel
    ? `a issue tem a label \`${alarmLabel}\``
    : "a --reason pede para manter a issue ativa";
  const fix = alarmLabel === "alarm-evento"
    ? "para alarme de evento use --track overnight --motivo alarme-evento; para alarme de estado, --track fora-de-rodada --motivo alarme-estado"
    : "para alarme de estado use --motivo alarme-estado (aplica `alarm`, sem engavetar)";
  return (
    `${why} e --track fora-de-rodada sem --motivo aplica \`on-hold\`, que engaveta a issue ` +
    `(o desbloqueia deixa de varrê-la e o alarme some da vista). ${fix}; ` +
    `outro motivo válido: sem-direcao, decisao. Para engavetar de propósito com on-hold, use --force (#15632).`
  );
}

// ─── Outra máquina não é bloqueio (#16246) ─────────────────────────────────
//
// Decisão do editor (22/12/2026): trabalho em máquina que não é o `300` (Neo,
// Zen, Mac) vai para `develop`, nunca para `bloqueada`. Aviso, não recusa:
// por regex não dá para saber se a máquina é a ÚNICA causa. Qualquer outra
// causa reconhecível cala o aviso (falso negativo é preferível).

/** Nomes com caixa exata: "neo", "zen" e "mac" minúsculos não são máquina. */
const OTHER_MACHINE_RE =
  /\b(?:Neo|NEO|Zen|Zenbook|Mac|MacBook|macOS|Windows)\b|\bm[áa]quina\s+do\s+editor\b/u;

/** A razão põe o trabalho no próprio `300` ("no helios", "no servidor"): a
 * máquina que falta é ele. "300 sem chave SSH para o Neo" não casa. */
const WORK_ON_300_RE = /(?<!\b(?:n[ãa]o|nem)\s)\b(?:no|na|ao)\s+(?:300|helios|servidor)\b/iu;

const OTHER_BLOCK_CAUSE_RE =
  /#\d+|(?<!por )\bconta\b|\b(?:terceiro|credencial|token|plano|plataforma|allowlist|aprova|resposta|suporte|depende|decis[ãa]o|gasto|pagamento|cota|cr[ée]dito)|\b(?:Beehiiv|Kit|Brevo|Cloudflare|Meta|Google|LinkedIn|Stripe|YouTube|Instagram)\b/iu;

/** Devolve o aviso quando a razão de um `bloqueada` só aponta outra máquina. */
export function detectOtherMachineOnlyBlock(reason: string): string | null {
  const m = OTHER_MACHINE_RE.exec(reason);
  if (!m || OTHER_BLOCK_CAUSE_RE.test(reason) || WORK_ON_300_RE.test(reason)) return null;
  return (
    `a razão só aponta outra máquina ("${m[0]}") — trabalho em máquina que não é o 300 vai para o develop, ` +
    `não para bloqueada: considere "--track develop" com a máquina na razão (#16246)`
  );
}
