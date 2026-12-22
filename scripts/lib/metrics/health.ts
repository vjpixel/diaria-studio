/**
 * scripts/lib/metrics/health.ts (#7172, fatia 8 — #7180)
 *
 * Módulo PURO (sem I/O) que deriva os sinais de saúde do alarme UM alarme,
 * N sinais — nunca um alarme por métrica (decisão da própria issue). Opera
 * sobre `MetricResult`/`MetaStatus` já computados por `registry.ts`/`metas.ts`
 * (F3/F5) — nenhuma fórmula é recalculada aqui, só limiares de ALARME.
 *
 * ## Prestação de contas ao #6798
 *
 * A #6798 (fechada) mediu 12% de retorno em 29 alarmes — 117 issues, 14 com
 * correção real — e cortou 3 alarmes de baixo retorno. Este alarme nasce
 * DEPOIS dessa auditoria e tenta aprender com ela, em vez de repetir o
 * padrão que ela mediu:
 *
 *   - **Por que este alarme existe**: nenhum alarme deste repo cobre
 *     FRESCOR de insumo de métrica de negócio hoje. `beehiiv-backup-
 *     staleness-alarm.ts` cobre só o backup semanal da Beehiiv; nada cobre o
 *     Kit, nem os insumos DERIVADOS (ex.: `data/aquisicao/origem-
 *     original.json` congelado em 14/08 enquanto o snapshot mais recente é
 *     30/08, sem nenhum alarme acusando). Série que para de ser gravada em
 *     silêncio é pior que métrica caindo — daí o sinal de frescor ser
 *     tratado como o principal (ver `evaluateFrescorFromResult` e
 *     `evaluateFrescorFromCapturaLog` abaixo).
 *   - **Que pergunta ele responde que o painel (F6) não responde sozinho**:
 *     o painel é PASSIVO — o editor precisa abrir e olhar a zona "Queda"
 *     pra notar. Este alarme é o modo ATIVO: avisa sem que ninguém precise
 *     checar. A mesma condição, duas superfícies — nunca duas fontes de
 *     verdade (os limiares aqui são de ALARME, os do painel são de
 *     EXIBIÇÃO; a fórmula que decide "caiu" é sempre `registry.ts`/
 *     `metas.ts`).
 *   - **Sob que condição ele deve ser aposentado**: se, depois de um volume
 *     razoável de execuções (mesmo critério do `ALARM_RETIREMENT_THRESHOLD`
 *     de `scripts/lib/alarm-retirement-candidates.ts`), as issues que ele
 *     abre forem fechadas `not planned` sem ação — repetindo o padrão que a
 *     #6798 já cortou 3 vezes. `check-alarm-retirement-candidates.ts` já
 *     varre TODO alarme com label `alarm` automaticamente; este não precisa
 *     de exceção nem allowlist pra ser candidato.
 *   - **Eixo de veracidade (proposto na #6798, ainda não mecanizado em
 *     lugar nenhum do repo)**: o teste barato aqui é conferir à mão o
 *     achado mais recente contra a fonte primária citada no `motivo` (o
 *     próprio `MetricResult`/`MedicaoDia` que gerou o finding) — um achado
 *     de `queda`/`frescor` que a checagem manual não confirma é sinal de
 *     bug NESTE módulo (ou no registry a montante), prioridade mais alta
 *     que qualquer feature nova. Nenhum finding é fabricado a partir de
 *     nada além de `MetricResult`/`MetaStatus` já produzidos por F3/F5 —
 *     não há caminho de "afirmar sem checar" neste código.
 *
 * ## Os 6 sinais
 *
 *   1. `queda`      — métrica com `qualidade` exato/piso/faixa movendo na
 *      direção RUIM (`MetricDef.direcao`) além dos DOIS pisos (relativo E
 *      absoluto por `Unidade`), com série mínima de `MIN_DIAS_SERIE` dias
 *      COM INSUMO DISPONÍVEL (não dias corridos) — o CHAMADOR decide o que
 *      conta como "insumo disponível" pra cada métrica (captura-log pras 4
 *      de aquisição, snapshot Beehiiv pra `base-ativa`/`leitor-v1`), nunca
 *      um único vocabulário fixo aqui (ver `evaluateQueda`).
 *   2. `frescor`     — o sinal PRINCIPAL desta fatia (ver acima). Duas
 *      fontes independentes, nunca inventadas aqui: `MetricResult.frescor`
 *      envelhecido (`evaluateFrescorFromResult`) e buraco de captura em
 *      `captura-log.jsonl` (`evaluateFrescorFromCapturaLog`, F2).
 *   3. `meta-nao-atingida` — `MetaStatus.estado` virou `"nao-atingida"`
 *      (só possível com `prazo` não-nulo — ver docstring de `metas.ts`).
 *   4. `indeterminado-alto` — `MetaStatus.dias_indeterminados` acima de
 *      `INDETERMINADO_MAX_FRACAO` da janela.
 *   5. `registry-mudo` — o registry declara N métricas (N > 0) mas ZERO
 *      foram avaliáveis nesta execução — a classe de defeito que a #6798
 *      aponta como a mais cara (indistinguível de "0 findings, tudo bem").
 *   6. `identidade-duplicada` — (#8236 item 3) o store unificado
 *      (`diaria-subscribers-db.ts`, #6464) tem e-mails com mais de 1
 *      `subscriber_id` DENTRO DA MESMA plataforma — sintoma de identidade
 *      partida na ingestão (ex: roster com `external_id` e evento de
 *      broadcast sem ele nunca casando). Diferente dos sinais 1-5, não vem
 *      de `MetricResult`/`MetaStatus` — é uma checagem estrutural direta
 *      sobre `identity_alias` (`detectSamePlatformDuplicateIdentities`,
 *      `diaria-subscribers-identity-resolve.ts`), puramente de contagem,
 *      sem `qualidade`/`frescor`/piso.
 *

 * ## Por que "queda" nunca recalcula a fórmula
 *
 * `MetricResult.valor` já É o piso pra qualidade `'faixa'`/`'piso'` (ver
 * `registry.ts`) — comparar `valor` diretamente contra a baseline, sem
 * ramo especial por `qualidade`, já implementa "faixa não vira sinal por
 * movimento dentro dos próprios limites" (o movimento do TETO nunca entra
 * na conta) e "piso alarma só quando o PISO CAI" (o piso É o valor
 * comparado). Nenhum código extra necessário — é a razão de o contrato de
 * F3 devolver o piso como `valor`, não os limites inteiros.
 */

import type { MetricDef, MetricResult, Unidade } from "./registry.ts";
import type { Meta, MetaStatus } from "./metas.ts";
import { hasCaptureOnDay, captureFailureDays, captureRecoveredFailureDays, type CapturaLogEntry } from "./captura-log.ts";

// ---------------------------------------------------------------------------
// Limiares (documentados, ajustáveis via CLI — ver check-metrics-health.ts)
// ---------------------------------------------------------------------------

export interface MetricsHealthThresholds {
  /** Piso RELATIVO (0..1) — variação vs a baseline precisa ser >= este
   *  valor, na direção ruim, ALÉM do piso absoluto abaixo. */
  QUEDA_MIN_PCT: number;
  /** Piso ABSOLUTO por `Unidade` — `unidade` sem entrada aqui é erro em
   *  tempo de carga (`assertQuedaMinAbsCobreUnidades`), nunca piso 0. */
  QUEDA_MIN_ABS: Partial<Record<Unidade, number>>;
  /** Idade máxima (dias corridos) do `MetricResult.frescor` mais recente da
   *  série antes de virar sinal de frescor. */
  FRESCOR_MAX_DIAS: number;
  /** Dias COM COLETA (não corridos) mínimos na janela pro sinal de queda
   *  ser avaliado — gate mecânico, não recomendação: abaixo disso, o motivo
   *  do skip é registrado, nunca um "0 findings" silencioso. */
  MIN_DIAS_SERIE: number;
  /** Dias com valor numérico mínimos que precisam SOBRAR na baseline depois
   *  de `baselineExcluida` tirar as janelas excluídas (#10653). O gate de
   *  `MIN_DIAS_SERIE` conta a série inteira; sem este piso, uma janela paga
   *  cobrindo quase toda a série deixava a queda ser decidida contra a média
   *  de 1-2 dias isolados. Só se aplica quando a exclusão de fato removeu
   *  algum dia — série sem exclusão segue governada só por `MIN_DIAS_SERIE`. */
  MIN_DIAS_BASELINE: number;
  /** Piso em CADASTROS (contagem) do movimento de uma métrica de razão
   *  (#16189): só vale quando o ponto atual traz `MetricResult.razao`.
   *  O excesso sobre o esperado (na direção ruim:
   *  `numerador - baseline * denominador` em menor-melhor, o inverso em
   *  maior-melhor) precisa chegar a este valor, senão o alarme não fala. É o
   *  mesmo piso de `QUEDA_MIN_ABS.contagem`: razão sobre denominador pequeno
   *  salta 11 pontos com 1 cadastro (1/9 contra baseline 0), e o piso
   *  absoluto em razão (0,05) não distingue isso de queda real. O que cala é
   *  todo excesso ABAIXO deste valor, não só o de 1 cadastro inteiro: o
   *  esperado é fracionário, e 3/3 contra baseline 0,4 (excesso 1,8, #16206)
   *  também fica calado, mesmo sendo 100% do dia. Em dia pequeno o piso pode
   *  ser inalcançável. 10 de 50 contra baseline 0 passa; 1 em 9 não. */
  RAZAO_MIN_DELTA_CONTAGEM: number;
  /** Fração máxima (0..1) de `MetaStatus.dias_indeterminados` sobre os dias
   *  da janela antes de virar sinal `indeterminado-alto`. */
  INDETERMINADO_MAX_FRACAO: number;
}

/** Defaults v1 — documentados na issue #7180: `contagem` com base de ~5/dia
 *  não distingue ruído de ±1 (piso 2); `razao` usa 0,05 (5 pontos
 *  percentuais). `brl` ganhou piso no #8423 (bloco "Valor" — receita/ARPU/
 *  LTV, todas em `brl`): R$5 é o menor movimento operacionalmente decidível
 *  nessa unidade — os pagamentos observados da apoia.se (única fonte de
 *  receita automatizada hoje) variam de ~R$10 a ~R$50/mês por apoiador
 *  (`test/ltv.test.ts`), então uma variação abaixo de R$5 nunca é
 *  atribuível a 1 apoiador entrando/saindo — é ruído de arredondamento, não
 *  sinal. `percentual`/`dias` seguem SEM piso na v1 — nenhuma métrica do
 *  registry hoje usa essas unidades (só `contagem`, `razao` e `brl`, ver
 *  `scripts/lib/metrics/registry.ts` — `METRICAS`); adicionar uma métrica
 *  com `unidade` diferente sem estender este mapa é erro em tempo de carga
 *  (`assertQuedaMinAbsCobreUnidades`), nunca piso 0 silencioso. */
export const METRICS_HEALTH_THRESHOLDS: MetricsHealthThresholds = {
  QUEDA_MIN_PCT: 0.15,
  QUEDA_MIN_ABS: { contagem: 2, razao: 0.05, brl: 5 },
  FRESCOR_MAX_DIAS: 2,
  MIN_DIAS_SERIE: 14,
  // #10653: 5 dias CORRIDOS com valor numérico de regime orgânico (a baseline
  // conta pontos da série, não dias úteis). A janela de `check-metrics-health.ts`
  // tem 14 dias, mas a série de queda das métricas de aquisição passa por
  // `serieQuedaSemDiaCorrente` (#10647) e fica com 13 pontos — 1 é o "atual",
  // então a baseline tem no máximo 12. Um piso perto desse teto (ex.: 12)
  // pularia QUALQUER sobreposição com janela paga e neutralizaria a exclusão
  // do #10647 por quase 2 semanas depois de todo teste.
  // #10667: o gate de `MIN_DIAS_SERIE` (`diasComInsumo`) continua contando o
  // dia corrente DE PROPÓSITO, mesmo com ele fora da série de queda. A linha
  // `kit-vivo` do `captura-log.jsonl` é por EXECUÇÃO (`captured_at` em BRT):
  // a de ontem (04:25) só viu os cadastros de ontem até 04:25, e o resto do
  // dia chega na execução de HOJE. A coleta de hoje é, portanto, a única
  // prova de que o ponto "atual" (ontem) está completo. Tirá-la do gate (e
  // baixar o piso pra 13) deixaria uma ingestão falha hoje avaliar um ontem
  // parcial e alarmar queda falsa — o frescor (`evaluateFrescorFromCapturaLog`)
  // já acusa a coleta ausente nesse caso.
  MIN_DIAS_BASELINE: 5,
  // #16189: 2 cadastros, o mesmo piso de `QUEDA_MIN_ABS.contagem`. Medido nas
  // 109 execuções de 04/09 a 21/12/2026 de `cadastros-indeterminados-dia`: o
  // piso cala 1/9 (21/12, baseline zero) e mantém 4/4 (09/11, 4 cadastros).
  RAZAO_MIN_DELTA_CONTAGEM: 2,
  INDETERMINADO_MAX_FRACAO: 0.3,
};

// ---------------------------------------------------------------------------
// O contrato do achado
// ---------------------------------------------------------------------------

export type MetricsHealthSinal =
  | "queda"
  | "frescor"
  | "meta-nao-atingida"
  | "indeterminado-alto"
  | "registry-mudo"
  | "identidade-duplicada";

export interface MetricsHealthFinding {
  sinal: MetricsHealthSinal;
  /** id da métrica (`MetricDef.id`) — `"registry"` só pro sinal
   *  `registry-mudo`, que não é sobre 1 métrica específica; `"identidade-
   *  duplicada"` (literal, não um id do registry) só pro sinal
   *  `identidade-duplicada`, que também não é sobre 1 métrica do
   *  `registry.ts` — é uma checagem estrutural do store (#8236 item 3). */
  metrica_id: string;
  motivo: string;
}

/** Fingerprint estável — usado por `alarm-issues.ts` pra dedup/streak. Não
 *  inclui números (esses vão no `motivo`/`contentSignature`, nunca aqui —
 *  senão cada variação diária do achado abriria issue nova). */
export function metricsHealthFingerprint(f: Pick<MetricsHealthFinding, "sinal" | "metrica_id">): string {
  return `${f.sinal}:${f.metrica_id}`;
}

/** 1 dia já medido — par (`chave` = `AAAA-MM-DD`, `resultado` já computado
 *  por `MetricDef.computar`). Mesmo shape de `MedicaoDia` (`metas.ts`), mas
 *  reexportado aqui pra este módulo não depender de `metas.ts` só por um
 *  alias de tipo — os dois evoluem por PRs diferentes. */
export interface MedicaoDia {
  chave: string;
  resultado: MetricResult;
}

// ---------------------------------------------------------------------------
// Guard de carga — toda unidade usada por uma métrica ALARMÁVEL precisa de
// piso QUEDA_MIN_ABS declarado (métricas `direcao: 'neutro'` nunca alarmam,
// então ficam de fora da exigência).
// ---------------------------------------------------------------------------

export function assertQuedaMinAbsCobreUnidades(
  defs: readonly Pick<MetricDef, "id" | "unidade" | "direcao">[],
  thresholds: MetricsHealthThresholds = METRICS_HEALTH_THRESHOLDS,
): void {
  for (const def of defs) {
    if (def.direcao === "neutro") continue;
    if (thresholds.QUEDA_MIN_ABS[def.unidade] === undefined) {
      throw new Error(
        `[metrics/health] unidade "${def.unidade}" (métrica "${def.id}") sem piso QUEDA_MIN_ABS declarado — ` +
          "adicionar ao mapa antes de avaliar queda para esta métrica.",
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Sinal 1 — queda
// ---------------------------------------------------------------------------

export interface EvaluateQuedaResult {
  finding: MetricsHealthFinding | null;
  /** Motivo de SKIP (série curta, direção neutra, dado insuficiente) —
   *  registrado sempre que não avaliou, nunca um "sem achado" silencioso
   *  indistinguível de "avaliou e está tudo bem". `null` quando avaliou
   *  normalmente (com ou sem achado). */
  skipMotivo: string | null;
}

/** Intervalo `AAAA-MM-DD` inclusivo cujos dias saem da BASELINE de
 *  `evaluateQueda` (#10647). `motivo` vai pro texto do achado/skip — o
 *  leitor do alarme precisa ver que a baseline foi recortada e por quê. */
export interface JanelaExcluida {
  de: string;
  ate: string;
  motivo: string;
}

export interface EvaluateQuedaOptions {
  /** Ver {@link JanelaExcluida}. Ausente/vazio = comportamento anterior
   *  (baseline = todos os dias anteriores ao atual). */
  baselineExcluida?: readonly JanelaExcluida[];
  /** #12475: classifica cada dia (`AAAA-MM-DD`) num tipo, e a baseline passa
   *  a usar só os dias do MESMO tipo do ponto atual. Ausente = comportamento
   *  anterior (todos os dias anteriores). Para as métricas de aquisição o
   *  chamador passa {@link tipoDiaEdicao}: a diária só sai de segunda a sexta,
   *  então um sábado zerado contra uma média que mistura dias úteis vira
   *  "queda" toda semana. Baseline de mesmo tipo com menos de
   *  `MIN_DIAS_BASELINE` dias vira skip, nunca média de 1-2 pontos. */
  baselineMesmoTipoDia?: (chave: string) => string;
}

/**
 * Tipo do dia para a baseline de queda das métricas de aquisição (#12475):
 * `"util"` (segunda a sexta, dia com edição) ou `"fim-de-semana"`. A data é a
 * chave `AAAA-MM-DD` já resolvida em BRT, então o dia da semana sai do
 * calendário (UTC sobre a data, sem fuso). Feriado em dia útil não é
 * detectado aqui: conta como `"util"`.
 *
 * @pure
 */
export function tipoDiaEdicao(chave: string): "util" | "fim-de-semana" {
  const [y, m, d] = chave.split("-").map(Number);
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (!Number.isFinite(dow)) {
    throw new Error(`[metrics/health] tipoDiaEdicao: chave inválida "${chave}" (esperava AAAA-MM-DD)`);
  }
  return dow === 0 || dow === 6 ? "fim-de-semana" : "util";
}

/** Subconjunto de `AdsTestRunState` (`scripts/lib/ads-test-run-state.ts`)
 *  que define a janela de veiculação paga — `d0` (1º dia) e `fim_janela`
 *  (último dia; já reflete revisão/encerramento antecipado, que regravam o
 *  campo no próprio `run-state.json`). */
export interface PaidTestWindowSource {
  /** Rótulo humano do teste (ex.: "teste 2608"). */
  rotulo: string;
  d0: string;
  fim_janela: string;
}

/**
 * Janelas de aquisição PAGA já ENCERRADAS (`fim_janela < hoje`) — a fonte
 * é o pré-registro do teste (`data/aquisicao/teste-2608/run-state.json`),
 * nunca datas fixas no código (#10647). Teste ainda em veiculação não é
 * excluído: comparar o dia atual (inflado pelo pago) contra uma baseline
 * orgânica só move pra CIMA, nunca dispara `queda` — e excluir o próprio
 * período corrente esvaziaria a baseline.
 *
 * @pure
 */
export function closedPaidAcquisitionWindows(
  sources: readonly PaidTestWindowSource[],
  hoje: string,
): JanelaExcluida[] {
  return sources
    .filter((s) => s.d0 <= s.fim_janela && s.fim_janela < hoje)
    .map((s) => ({ de: s.d0, ate: s.fim_janela, motivo: `(aquisição paga encerrada — ${s.rotulo})` }));
}

/**
 * Remove o dia corrente (`hoje`, BRT) da série usada pelo sinal de QUEDA das
 * métricas de aquisição (#10647). O store só recebe os cadastros do dia na
 * ingestão da madrugada seguinte (`Diaria-Kit-Roster-Ingest`, 04:25 BRT) —
 * às 04:40 o dia corrente tem no máximo ~4h de cadastros e, fora disso,
 * nenhum: `valor` sai 0 quase sempre e o "atual" de `evaluateQueda` vira um
 * artefato de ingestão, não uma queda. O ponto atual passa a ser o último
 * dia COMPLETO (ontem). Só a série de queda muda — frescor e metas seguem
 * recebendo a série inteira.
 *
 * @pure
 */
export function serieQuedaSemDiaCorrente(medicoes: readonly MedicaoDia[], hoje: string): MedicaoDia[] {
  return medicoes.filter((m) => m.chave < hoje);
}

/** Referência do sinal de QUEDA das métricas de aquisição (#13336). */
export interface ReferenciaQuedaAquisicao {
  /** A série de queda usa só os dias ANTERIORES a `corte` (o "atual" é o
   *  dia imediatamente antes dele). */
  corte: string;
  /** Gate de `MIN_DIAS_SERIE`: dias com coleta `kit-vivo` bem-sucedida na
   *  janela de referência. */
  diasComInsumo: string[];
  /** `true` quando a coleta de hoje ainda não tem linha e a referência
   *  recuou um dia (atual = anteontem). */
  deslocada: boolean;
}

/**
 * Escolhe o último dia COMPLETO para o sinal de queda das 4 métricas de
 * aquisição (#13336). Pelo #10667, o "atual" (ontem) só está completo quando
 * a coleta de HOJE existe — ela é que vê os cadastros de ontem depois das
 * 04:25. Desde 12/11/2026 a `Diaria-Kit-Roster-Ingest` passou de ~11 min a
 * ~3h20 e grava a linha de hoje depois das 04:40 do alarme: o gate saía
 * 13/14 toda execução, a queda nunca era avaliada e as issues abertas
 * (#8223, #8225, #8226) ficavam congeladas para sempre (#10662), sem fechar.
 *
 * Sem coleta de hoje, a referência recua um dia: atual = anteontem, cuja
 * completude a coleta de ONTEM prova, e o gate conta a janela de mesmo
 * tamanho terminando ontem. A prova de completude do #10667 continua
 * exigida; só muda qual dia ela prova. Se ontem também não tem coleta, a
 * janela recuada sai curta e a queda segue pulada (congelada), como antes.
 *
 * `dias` é a janela do alarme em ordem ascendente, terminando em `hoje`.
 * @pure
 */
export function referenciaQuedaAquisicao(
  hoje: string,
  dias: readonly string[],
  capturaLog: readonly CapturaLogEntry[],
): ReferenciaQuedaAquisicao {
  if (dias.length === 0 || hasCaptureOnDay(capturaLog, hoje)) {
    return { corte: hoje, diasComInsumo: dias.filter((d) => hasCaptureOnDay(capturaLog, d)), deslocada: false };
  }
  const [y, m, d] = dias[0].split("-").map(Number);
  const anterior = new Date(Date.UTC(y, m - 1, d));
  anterior.setUTCDate(anterior.getUTCDate() - 1);
  const janelaRecuada = [anterior.toISOString().slice(0, 10), ...dias.filter((dia) => dia < hoje)].slice(-dias.length);
  const ontem = janelaRecuada[janelaRecuada.length - 1];
  return {
    corte: ontem,
    diasComInsumo: janelaRecuada.filter((dia) => hasCaptureOnDay(capturaLog, dia)),
    deslocada: true,
  };
}

/**
 * Avalia queda pra 1 métrica: baseline = média dos valores numéricos da
 * série MENOS o mais recente; atual = valor mais recente. Alarma só quando
 * o movimento na direção RUIM (`direcao`) cruza os DOIS pisos — relativo
 * (`QUEDA_MIN_PCT`) E absoluto (`QUEDA_MIN_ABS[unidade]`).
 *
 * Baseline zero (#16189): sem variação relativa; qualquer alta passa o piso
 * percentual, o texto diz "baseline zero" e `deltaPct` nunca vira `Infinity`.
 * Quando o ponto atual traz `MetricResult.razao` (numerador/denominador do
 * dia), o texto os mostra e o movimento precisa valer
 * `RAZAO_MIN_DELTA_CONTAGEM` cadastros além do esperado pela baseline.
 *
 * `opts.baselineExcluida` (#10647) tira da baseline os dias de janelas que
 * não representam o regime normal — hoje, testes de aquisição paga
 * encerrados (`closedPaidAcquisitionWindows`). Sem isso, o platô pago entra
 * na média e o fim do teste vira "queda" toda execução.
 *
 * `medicoes` precisa estar em ordem cronológica ASCENDENTE (mais antigo
 * primeiro, mais recente por último — `baseline`/`atual` dependem disso) —
 * checado por uma guarda em tempo de execução, nunca assumido em silêncio
 * (achado do review desta fatia: um `medicoes` fora de ordem produziria um
 * "atual"/"baseline" TROCADOS sem erro nenhum, o oposto do que o "eixo de
 * veracidade" do #6798 exige).
 *
 * `diasComInsumo` é o gate de `MIN_DIAS_SERIE` (dias COM INSUMO DISPONÍVEL,
 * não dias corridos) — o CHAMADOR decide o que conta como "insumo
 * disponível" pra ESTA métrica específica (dias com linha em
 * `captura-log.jsonl` pras 4 métricas de aquisição; dias cobertos por algum
 * snapshot Beehiiv pra `base-ativa`/`leitor-v1`) e passa a lista já
 * filtrada — este módulo nunca assume que toda métrica compartilha a MESMA
 * fonte de cobertura (achado do review: aplicar `captura-log.jsonl`,
 * específico da ingestão Kit, como gate universal também pras métricas de
 * snapshot Beehiiv acoplava duas fontes de dado sem relação real).
 */
export function evaluateQueda(
  def: Pick<MetricDef, "id" | "nome" | "direcao" | "unidade">,
  medicoes: readonly MedicaoDia[],
  diasComInsumo: readonly string[],
  thresholds: MetricsHealthThresholds = METRICS_HEALTH_THRESHOLDS,
  opts: EvaluateQuedaOptions = {},
): EvaluateQuedaResult {
  if (def.direcao === "neutro") {
    return { finding: null, skipMotivo: `"${def.id}": direcao neutro (decomposição pura) — queda nunca avaliada` };
  }
  for (let i = 1; i < medicoes.length; i++) {
    if (medicoes[i].chave < medicoes[i - 1].chave) {
      throw new Error(
        `[metrics/health] "${def.id}": medicoes fora de ordem cronológica ascendente ` +
          `("${medicoes[i - 1].chave}" antes de "${medicoes[i].chave}") — evaluateQueda exige série ordenada, ` +
          "senão baseline/atual saem trocados silenciosamente",
      );
    }
  }
  if (diasComInsumo.length < thresholds.MIN_DIAS_SERIE) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": série curta (${diasComInsumo.length}/${thresholds.MIN_DIAS_SERIE} dias com insumo ` +
        "disponível) — sinal de queda não avaliado, gate mecânico, não recomendação",
    };
  }
  const pontos = medicoes.filter((m): m is MedicaoDia & { resultado: { valor: number } } => m.resultado.valor !== null);
  if (pontos.length < 2) {
    return {
      finding: null,
      skipMotivo: `"${def.id}": menos de 2 medições com valor numérico na série — sinal de queda não avaliado`,
    };
  }
  const pisoAbs = thresholds.QUEDA_MIN_ABS[def.unidade];
  if (pisoAbs === undefined) {
    // assertQuedaMinAbsCobreUnidades já deveria ter pego isso no load — se
    // chegou aqui é chamador que não rodou o guard, erro duro, não skip.
    throw new Error(`[metrics/health] "${def.id}": unidade "${def.unidade}" sem piso QUEDA_MIN_ABS declarado`);
  }

  const atualPonto = pontos[pontos.length - 1];
  const atual = atualPonto.resultado.valor;
  // #16194: ponto de razão com denominador 0 (0/0) não é medição: o `valor` 0 é
  // convenção do registry (metas e painel seguem lendo ele). Como "atual" não
  // há o que comparar; na baseline o 0/0 puxava a média para zero.
  const semMedicao = (p: { resultado: MetricResult }) => p.resultado.razao?.denominador === 0;
  if (semMedicao(atualPonto)) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": atual (${atualPonto.chave}) é 0/0 (dia sem denominador, sem medição, #16194) — ` +
        "sinal de queda não avaliado, gate mecânico, não recomendação",
    };
  }
  // #10647: dias dentro de uma janela excluída (ex.: teste pago encerrado)
  // saem SÓ da baseline — o ponto "atual" nunca é removido aqui (se ele
  // mesmo cair numa janela excluída, quem decide é o chamador, que só deve
  // passar janelas JÁ ENCERRADAS antes do dia atual — ver
  // `closedPaidAcquisitionWindows`).
  const excluidas = opts.baselineExcluida ?? [];
  const janelaDe = (chave: string) => excluidas.find((j) => chave >= j.de && chave <= j.ate) ?? null;
  const anterioresBrutos = pontos.slice(0, -1);
  const anterioresPontos = anterioresBrutos.filter((p) => !semMedicao(p));
  const semMedicaoNaBaseline = anterioresBrutos.length - anterioresPontos.length;
  const foraDeJanela = anterioresPontos.filter((p) => janelaDe(p.chave) === null);
  const excluidosDaBaseline = anterioresPontos.length - foraDeJanela.length;
  // #12475: baseline só com dias do mesmo tipo do atual (útil × fim de semana).
  const tipoDe = opts.baselineMesmoTipoDia;
  const tipoAtual = tipoDe ? tipoDe(atualPonto.chave) : null;
  const mesmoTipo = tipoDe ? foraDeJanela.filter((p) => tipoDe(p.chave) === tipoAtual) : foraDeJanela;
  const outroTipoNaBaseline = foraDeJanela.length - mesmoTipo.length;
  const anteriores = mesmoTipo.map((p) => p.resultado.valor);
  if (tipoDe && outroTipoNaBaseline > 0 && anteriores.length < thresholds.MIN_DIAS_BASELINE) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": atual (${atualPonto.chave}) é dia "${tipoAtual}" e a baseline de mesmo tipo tem ` +
        `${anteriores.length}/${thresholds.MIN_DIAS_BASELINE} dias (${outroTipoNaBaseline} dia(s) de outro tipo ` +
        "fora da comparação, #12475) — sinal de queda não avaliado, gate mecânico, não recomendação",
    };
  }
  // #16194: o gate de MIN_DIAS_SERIE contou a série inteira; sem os dias 0/0 a
  // baseline pode ter sobrado curta. O motivo fica no skip, nunca em silêncio.
  if (semMedicaoNaBaseline > 0 && anteriores.length < thresholds.MIN_DIAS_BASELINE) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": baseline curta depois de tirar ${semMedicaoNaBaseline} dia(s) 0/0 sem medição ` +
        `(${anteriores.length}/${thresholds.MIN_DIAS_BASELINE} dias restantes, #16194) — sinal de queda não ` +
        "avaliado, gate mecânico, não recomendação",
    };
  }
  if (anteriores.length === 0) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": todos os ${anterioresPontos.length} dia(s) anteriores ao atual caem em janela excluída da ` +
        `baseline (${excluidas.map((j) => `${j.de}..${j.ate} ${j.motivo}`).join("; ")}) — sinal de queda não avaliado`,
    };
  }
  // #10653: o gate de MIN_DIAS_SERIE acima contou a série inteira — depois de
  // tirar a janela excluída, a baseline pode ter sobrado com 1-2 dias.
  if (excluidosDaBaseline > 0 && anteriores.length < thresholds.MIN_DIAS_BASELINE) {
    return {
      finding: null,
      skipMotivo:
        `"${def.id}": baseline curta depois de excluir ${excluidosDaBaseline} dia(s) de janela excluída da baseline ` +
        `(${anteriores.length}/${thresholds.MIN_DIAS_BASELINE} dias restantes; ` +
        `${excluidas.map((j) => `${j.de}..${j.ate} ${j.motivo}`).join("; ")}) — sinal de queda não avaliado, ` +
        "gate mecânico, não recomendação",
    };
  }
  const baseline = anteriores.reduce((a, b) => a + b, 0) / anteriores.length;
  const notaExclusao =
    excluidosDaBaseline > 0
      ? ` [baseline sem ${excluidosDaBaseline} dia(s) de janela excluída: ` +
        `${excluidas.map((j) => `${j.de}..${j.ate} ${j.motivo}`).join("; ")}]`
      : "";
  const notaTipo =
    tipoDe && outroTipoNaBaseline > 0
      ? ` [baseline só com dias "${tipoAtual}": ${outroTipoNaBaseline} dia(s) de outro tipo fora da comparação, #12475]`
      : "";
  const notaSemMedicao =
    semMedicaoNaBaseline > 0 ? ` [baseline sem ${semMedicaoNaBaseline} dia(s) 0/0 sem medição, #16194]` : "";

  // Movimento na direção RUIM: positivo = ruim, independente de `direcao`.
  const deltaAbs = def.direcao === "maior-melhor" ? baseline - atual : atual - baseline;
  if (deltaAbs <= 0) return { finding: null, skipMotivo: null };

  // #16189: baseline zero não tem variação relativa (dividir por zero dava
  // `Infinity`, que passava no piso percentual e saía "Infinity%" no texto).
  // Qualquer alta a partir de zero é, por definição, acima do piso relativo:
  // o filtro que sobra é o absoluto. `deltaPct` fica `null`, nunca `Infinity`.
  const baselineZero = baseline === 0;
  const deltaPct = baselineZero ? null : deltaAbs / Math.abs(baseline);
  const cruzaAbs = deltaAbs >= pisoAbs;
  const cruzaPct = deltaPct === null || deltaPct >= thresholds.QUEDA_MIN_PCT;
  if (!cruzaAbs || !cruzaPct) return { finding: null, skipMotivo: null };

  // #16189: razão sobre denominador pequeno. Quando o ponto atual traz o
  // numerador e o denominador do dia, o movimento tem que valer pelo menos
  // `RAZAO_MIN_DELTA_CONTAGEM` cadastros além do esperado pela baseline
  // (`baseline * denominador`). Excesso abaixo disso cala, inclusive o
  // fracionário acima de 1 (baseline 0,4 e 3/3: 1,8, #16206); dia com
  // denominador pequeno demais para chegar ao piso nunca alarma.
  const base = atualPonto.resultado.razao;
  if (base) {
    const esperado = baseline * base.denominador;
    const excesso = def.direcao === "maior-melhor" ? esperado - base.numerador : base.numerador - esperado;
    // Tolerância: baseline * denominador é ponto flutuante (0,1 * 10 pode dar
    // 1,0000000000000002), e excesso exato de 2 não pode sair 1,9999999999999998.
    if (excesso + 1e-9 < thresholds.RAZAO_MIN_DELTA_CONTAGEM) return { finding: null, skipMotivo: null };
  }

  const variacao = deltaPct === null ? "saiu de baseline zero" : `moveu na direção ruim ${(deltaPct * 100).toFixed(1)}%`;
  const doDia = base ? ` = ${base.numerador}/${base.denominador} do dia` : "";
  return {
    finding: {
      sinal: "queda",
      metrica_id: def.id,
      motivo:
        `"${def.nome}" ${variacao} (delta absoluto ${deltaAbs.toFixed(2)} ` +
        `${def.unidade}, baseline=${baseline.toFixed(2)}, atual=${atual}${doDia}) — acima dos pisos QUEDA_MIN_PCT=` +
        `${thresholds.QUEDA_MIN_PCT} e QUEDA_MIN_ABS[${def.unidade}]=${pisoAbs}${notaExclusao}${notaTipo}${notaSemMedicao}`,
    },
    skipMotivo: null,
  };
}

// ---------------------------------------------------------------------------
// Sinal 2 — frescor (o principal desta fatia)
// ---------------------------------------------------------------------------

/** Diferença em dias corridos entre duas datas `AAAA-MM-DD` (fronteira UTC
 *  — datas já resolvidas em BRT pelo chamador, mesma convenção do resto do
 *  épico). `null` se qualquer uma for inválida. @pure */
function diffDiasCorridos(dataYmd: string, hojeYmd: string): number | null {
  const a = Date.parse(`${dataYmd}T00:00:00Z`);
  const b = Date.parse(`${hojeYmd}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return null;
  return Math.round((b - a) / 86_400_000);
}

/**
 * Fonte 1 do sinal de frescor: `MetricResult.frescor` da série. Usa o
 * frescor NÃO-NULO mais recente de toda a série (não só o último dia) —
 * uma métrica cuja série NUNCA teve frescor não-nulo (ex.: `doi-
 * confirmacao-dia`, sempre `indeterminado` por dependência dura declarada
 * em `registry.ts`) não gera achado aqui: é ausência CONHECIDA e já
 * documentada no `motivo` da própria métrica, não uma coleta que PAROU —
 * gerar um achado permanente e inevitável pra ela seria exatamente o ruído
 * que a #6798 (eixo de veracidade) pede pra nunca acontecer. O sinal É
 * sobre REGRESSÃO (tinha dado fresco, parou de ter), nunca sobre "nunca
 * teve".
 */
export function evaluateFrescorFromResult(
  metricaId: string,
  medicoes: readonly MedicaoDia[],
  hoje: string,
  maxDias: number = METRICS_HEALTH_THRESHOLDS.FRESCOR_MAX_DIAS,
): MetricsHealthFinding | null {
  let latestFrescor: string | null = null;
  for (const m of medicoes) {
    const f = m.resultado.frescor;
    if (f !== null && (!latestFrescor || f > latestFrescor)) latestFrescor = f;
  }
  if (latestFrescor === null) return null;

  const idadeDias = diffDiasCorridos(latestFrescor.slice(0, 10), hoje);
  if (idadeDias === null || idadeDias <= maxDias) return null;

  return {
    sinal: "frescor",
    metrica_id: metricaId,
    motivo:
      `insumo mais recente de "${metricaId}" é de ${latestFrescor.slice(0, 10)} — ${idadeDias} dia(s) atrás, ` +
      `acima do limiar FRESCOR_MAX_DIAS=${maxDias}`,
  };
}

/**
 * Fonte 2 do sinal de frescor: buraco em `data/metrics/captura-log.jsonl`
 * (F2) — dia dentro da janela SEM nenhuma execução registrada, distinto de
 * "execução rodou e achou 0" (ver docstring de `hasCaptureOnDay`,
 * `captura-log.ts`). Escopo intencional: só as métricas cujo insumo vem
 * diretamente da ingestão que grava este log (as 4 de aquisição hoje —
 * `ACQUISITION_METRIC_IDS` em `check-metrics-health.ts`) — `base-ativa`/
 * `leitor-v1` (snapshot Beehiiv) e `doi-confirmacao-dia` (Kit form, ainda
 * sem escritor) não têm relação com `captura-log.jsonl`, então avaliá-los
 * aqui seria um ERRO DE CATEGORIA (checar a coisa errada), não uma
 * duplicação — o gate de série curta deles usa uma fonte de cobertura
 * própria, passada pelo chamador a `evaluateQueda`.
 *
 * `hoje` (#7478-#7481): o dia corrente SEM NENHUMA linha no log (nem de
 * sucesso, nem de falha) é "captura ainda em andamento", não buraco. A
 * `Diaria-Kit-Roster-Ingest` começa 04:25 BRT e só grava a linha depois de
 * `ingestKitRoster` terminar; desde 12/11/2026 isso passa das 04:40 do
 * alarme (linha de 16/11 gravada 04:47), e o alarme passou a reabrir as 4
 * issues de frescor TODO dia apontando só o próprio dia. Linha de falha de
 * hoje continua alarmando na hora (a execução terminou, e falhou); dia
 * corrente sem linha é cobrado no dia seguinte, quando já é "ontem".
 *
 * Dia recuperado (#15343): dia só com linha de falha seguido de captura
 * bem-sucedida em dia posterior não é buraco (`captureRecoveredFailureDays`):
 * a ingestão relê o roster inteiro do Kit e grava os cadastros do dia que
 * falhou. Dia sem execução nenhuma segue cobrado como antes.
 */
export function evaluateFrescorFromCapturaLog(
  metricaId: string,
  dias: readonly string[],
  capturaLog: readonly CapturaLogEntry[],
  hoje?: string,
): MetricsHealthFinding | null {
  const faltando = dias.filter((d) => !hasCaptureOnDay(capturaLog, d));
  if (faltando.length === 0) return null;
  // #8945: dia com SÓ linha de falha (exit !== 0) não tem "sem execução
  // registrada" como motivo real — a execução rodou, só não coletou nada.
  // Sinal próprio, mais preciso, sem mudar a classificação (`faltando`
  // continua vindo de `hasCaptureOnDay`, que já ignora linhas de falha).
  const falhasBrutas = captureFailureDays(capturaLog, faltando);
  // #15343 (decisão do editor, 12/12/2026): dia que só falhou, mas que uma
  // captura bem-sucedida de dia posterior recuperou (roster inteiro relido),
  // não é buraco. Sai do sinal; o dia continua fora de `semExecucao` porque
  // a execução rodou.
  const recuperados = new Set(captureRecoveredFailureDays(capturaLog, falhasBrutas));
  const falharam = new Set(falhasBrutas.filter((d) => !recuperados.has(d)));
  const semExecucao = faltando.filter((d) => !falharam.has(d) && !recuperados.has(d) && d !== hoje);
  if (semExecucao.length === 0 && falharam.size === 0) return null;
  const partes: string[] = [];
  if (semExecucao.length > 0) {
    partes.push(`sem execução registrada em data/metrics/captura-log.jsonl (F2) para: ${semExecucao.join(", ")}`);
  }
  if (falharam.size > 0) {
    partes.push(`captura falhou (exit != 0) em data/metrics/captura-log.jsonl (F2) para: ${[...falharam].join(", ")}`);
  }
  return {
    sinal: "frescor",
    metrica_id: metricaId,
    motivo: partes.join(" | "),
  };
}

// ---------------------------------------------------------------------------
// Sinal 3 — meta-nao-atingida
// ---------------------------------------------------------------------------

/**
 * Achado quando `MetaStatus.estado === "nao-atingida"` — só ocorre com
 * `meta.prazo` não-nulo (`evaluateMeta`, `metas.ts`, nunca reavaliado
 * aqui). Na v1 do épico, nenhuma meta cadastrada em `data/metas.json`
 * declara `prazo` (a única meta existente, `ativacao-placar-5-por-dia`,
 * nasce com `prazo: null`) — este sinal fica INERTE até isso mudar. Sem
 * guard mecânico garantindo essa afirmação (`data/metas.json` é
 * gitignored, fora do alcance de CI — ver `metas-store.ts`): se este
 * parágrafo parecer desatualizado, reconferir o arquivo real antes de
 * confiar nele.
 */
export function evaluateMetaSinal(meta: Pick<Meta, "id" | "metrica_id">, status: MetaStatus): MetricsHealthFinding | null {
  if (status.estado !== "nao-atingida") return null;
  return {
    sinal: "meta-nao-atingida",
    metrica_id: meta.metrica_id,
    motivo:
      `meta "${meta.id}" (métrica "${meta.metrica_id}") passou para nao-atingida — streak_atual=` +
      `${status.streak_atual}/${status.streak_necessario}, dias_indeterminados=${status.dias_indeterminados}`,
  };
}

// ---------------------------------------------------------------------------
// Sinal 4 — indeterminado-alto
// ---------------------------------------------------------------------------

/** Lê `MetaStatus.dias_indeterminados` (F5) — NUNCA recomputa a partir da
 *  série: se o alarme e o painel discordarem sobre quantos dias faltaram, a
 *  métrica é a mesma e a divergência é bug, não interpretação (issue
 *  #7180). */
export function evaluateIndeterminadoCrescendo(
  meta: Pick<Meta, "id" | "metrica_id">,
  status: MetaStatus,
  diasJanela: number,
  maxFracao: number = METRICS_HEALTH_THRESHOLDS.INDETERMINADO_MAX_FRACAO,
): MetricsHealthFinding | null {
  if (diasJanela <= 0) return null;
  const fracao = status.dias_indeterminados / diasJanela;
  if (fracao <= maxFracao) return null;
  return {
    sinal: "indeterminado-alto",
    metrica_id: meta.metrica_id,
    motivo:
      `meta "${meta.id}": ${status.dias_indeterminados}/${diasJanela} dias indeterminados ` +
      `(${(fracao * 100).toFixed(0)}%) acima do limiar INDETERMINADO_MAX_FRACAO=${(maxFracao * 100).toFixed(0)}%`,
  };
}

// ---------------------------------------------------------------------------
// Sinal 5 — registry-mudo (#6798 — a classe de defeito mais cara)
// ---------------------------------------------------------------------------

/**
 * Registry não-vazio (`registrySize > 0`) mas ZERO métricas avaliáveis
 * (`avaliadas === 0`) nesta execução é sinal PRÓPRIO — nunca "0 findings"
 * indistinguível de "tudo normal". `registrySize === 0` (registry
 * genuinamente vazio) não é este sinal — seria erro de carga do módulo
 * (`assertRegistryValido` já lança antes de chegar aqui).
 */
export function evaluateRegistryMudo(registrySize: number, avaliadas: number): MetricsHealthFinding | null {
  if (registrySize === 0) return null;
  if (avaliadas > 0) return null;
  return {
    sinal: "registry-mudo",
    metrica_id: "registry",
    motivo:
      `registry declara ${registrySize} métrica(s), mas 0 foram avaliáveis nesta execução — dessincronia entre ` +
      "declaração e execução (#6798), nunca tratada como '0 findings, tudo ok'",
  };
}

// ---------------------------------------------------------------------------
// Sinal 6 — identidade-duplicada (#8236 item 3)
// ---------------------------------------------------------------------------

/** Subconjunto de `SamePlatformDuplicateReport`
 *  (`diaria-subscribers-identity-resolve.ts`) que este módulo precisa —
 *  declarado aqui em vez de importado pra `health.ts` continuar puro/sem
 *  dependência de `node:sqlite` (o tipo completo carrega `DatabaseSync` nas
 *  assinaturas do módulo de origem; o chamador em `check-metrics-health.ts`
 *  já produz o shape completo, que é estruturalmente compatível). */
export interface IdentidadeDuplicadaReportInput {
  total_duplicate_email_groups: number;
  total_duplicate_subscribers: number;
  by_platform: ReadonlyArray<{
    platform: string;
    duplicate_email_groups: number;
    duplicate_subscribers: number;
  }>;
}

/**
 * `report.total_duplicate_email_groups > 0` vira achado — contagem acima de
 * 0 é aviso visível (critério de aceite da #8236), nunca silêncio. Nunca
 * fabrica o número: o chamador (`check-metrics-health.ts`) só invoca esta
 * função quando o detector de fato rodou contra o store real — se a leitura
 * falhar (store indisponível), o chamador pula a checagem inteira em vez de
 * simular um relatório de 0 grupos (mesmo princípio de
 * `resolveCrossPlatformDeps`: degradar pra "não avaliado", nunca pra "0,
 * tudo bem" fabricado).
 */
export function evaluateIdentidadeDuplicada(
  report: IdentidadeDuplicadaReportInput,
): MetricsHealthFinding | null {
  if (report.total_duplicate_email_groups === 0) return null;
  const porPlataforma = report.by_platform
    .filter((p) => p.duplicate_email_groups > 0)
    .map((p) => `${p.platform}=${p.duplicate_email_groups}`)
    .join(", ");
  return {
    sinal: "identidade-duplicada",
    metrica_id: "identidade-duplicada",
    motivo:
      `${report.total_duplicate_email_groups} grupo(s) de e-mail com mais de 1 subscriber_id NA MESMA ` +
      `plataforma no store (${report.total_duplicate_subscribers} assinante(s) ao todo) — ${porPlataforma}. ` +
      "Cura é ação manual do editor via diaria-subscribers-resolve-identity.ts --apply (#8236 item 2), " +
      "nunca automática.",
  };
}
