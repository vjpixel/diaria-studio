/**
 * Resumo A/B/C da Clarice por audiência (#2976): classificação fria/quente pelo
 * naming, parse de ciclo+célula (campanha e lista), agregação por célula e o
 * teste de significância/poder do clique. Movido de
 * `workers/brevo-dashboard/src/sections-core.ts` (#13994), que reexporta os
 * nomes: o painel do Worker renderiza as tabelas e o pipeline
 * (`scripts/lib/clarice-wave-plan.ts`, `scripts/clarice-plan-wave.ts`) lê o
 * vencedor do teste, sem que `scripts/` importe código de Worker. Sem I/O e
 * Workers-safe. Entra no bundle do Worker: listado no `paths:` de
 * `.github/workflows/deploy-brevo-dashboard.yml`.
 */
import type { BrevoCampaign } from "./brevo-dashboard-types.ts";
import { parseClariceCampaignKey, pickStats } from "./brevo-campaign-stats.ts";

export type ClariceAudience = "cold" | "warm";

/**
 * Classifica o naming de uma campanha Clarice em fria (cold, nunca recebeu a
 * newsletter) ou quente (já engajada) — sinal usado pra separar o Resumo A/B/C
 * em 3 tabelas (#2976). Convenção de naming do editor: campanhas frias começam
 * com "cold " (ex: "cold 2606-07 — A: subject"); campanhas quentes seguem o
 * padrão "Clarice News ..." já reconhecido por `parseClariceCampaignKey`, ou
 * (#3376) o naming do Digest Mensal "Diar.ia Mensal {AAMM} — {timestamp}".
 * Retorna `null` quando o naming não bate com nenhum dos três padrões.
 */
export function classifyClariceAudience(campaignName: string): ClariceAudience | null {
  const trimmed = campaignName.trim();
  if (/^cold\b/i.test(trimmed)) return "cold";
  if (parseClariceCampaignKey(trimmed)) return "warm";
  // #3376: Digest Mensal ("Diar.ia Mensal {AAMM} — {timestamp}[ — Teste N]",
  // ver scripts/publish-monthly.ts:570) usa naming próprio, fora do padrão
  // "Clarice News ..." — mas consome créditos do mesmo plano Brevo e deve
  // contar no volume do ciclo. Sem segmentação fria/quente documentada pro
  // Mensal (a lista de destinatários já filtra isso na composição das waves)
  // — trata como "warm". Não passa por parseClariceCampaignKey de propósito:
  // esse naming não tem célula A/B/C nem dayNum, então não deve entrar em
  // aggregateAbcSummary/detectActiveCycle (testes diários) nem em
  // groupMonthlyAbcTests (que usa parseAbcAudienceCampaign, não este).
  if (/^Diar\.ia Mensal \d{4}\s*[—–-]\s*/i.test(trimmed)) return "warm";
  // #4255: fluxo `--group` (scripts/clarice-schedule-group.ts:162,
  // `campaignNameFor` — "Clarice {yymm} grupo:{key}", ex: "Clarice 2606
  // grupo:envio11"). Este módulo entra no bundle do Worker e não pode
  // importar `clarice-schedule-group.ts` (CLI com I/O de Node; a nota antiga
  // dizia que o Worker não alcançava `scripts/`, o que deixou de valer para
  // `scripts/lib/shared/`, #13994), então o padrão fica
  // ESPELHADO aqui — se `campaignNameFor` mudar de shape, o teste que fixa
  // a string exata (`clarice-schedule-group.test.ts`) e o teste deste
  // regex (#4255) devem quebrar juntos, não silenciosamente divergir.
  // Terceira ocorrência da mesma classe de bug (#3076, #4082 item 2): antes
  // desta linha, `calcCumulativeSentInBillingWindow` descartava toda
  // campanha `grupo:` por não bater em nenhum padrão reconhecido —
  // 14.809 envios (8.005 + 6.804) sumiam do Volume do ciclo (e do
  // denominador `planTotal`, que soma `planCredits + cumulativeSent`,
  // ver `renderVolumeSection` em sections-kv.ts) sem nenhum sinal de erro.
  // Sem segmentação fria/quente documentada pro fluxo `--group` (a lista
  // de destinatários já filtra isso na composição do grupo, mesmo
  // racional do Digest Mensal acima) — trata como "warm".
  if (/^Clarice \d{4} grupo:/.test(trimmed)) return "warm";
  return null;
}

/**
 * Parseia uma campanha de teste A/B/C (fria OU quente) do naming pra extrair
 * ciclo + célula, independente de audiência. Reusa `parseClariceCampaignKey`
 * pro caso quente (mensal, "Clarice News AAMM-MM — X"); implementa um parser
 * paralelo pro caso frio ("cold AAMM-MM — X" ou "cold AAMM-MM X"); e (#4447)
 * um 3º fallback pro naming do fluxo `--group`, que deriva ciclo+célula da
 * LISTA de destinatários em vez do nome da campanha — ver bloco de comentário
 * daquele branch abaixo pro racional completo. Só campanhas com célula A/B/C
 * explícita participam do Resumo por Audiência — envios únicos (sem A/B/C)
 * são ignorados aqui (mesma convenção do #2360). Exportado pra teste
 * unitário.
 *
 * #3128: o NOME DA CAMPANHA nem sempre carrega o sinal de audiência — o
 * editor às vezes reagenda um re-envio pra uma lista fria reusando o MESMO
 * padrão de nome da campanha quente original (ex: só troca o sufixo do
 * subject por "· sab"/"· dom"/"· ter"), sem prefixo "cold". Confirmado via
 * API real da Brevo pro ciclo 2606-07 (issue #3128): campanhas
 * "Clarice News 2606-07 — B · dom" e "Clarice News 2606-07 — B · ter" batem
 * o regex WARM de `parseClariceCampaignKey` (então caíam sempre em
 * `audience: "warm"`), mas a LISTA de destinatários de cada uma se chama
 * "cold 2606-07 dom-B" / "2606-07 cold d1" — só o nome da LISTA denuncia que
 * o envio foi pra audiência fria. O nome da lista é portanto o sinal mais
 * confiável quando disponível: se `listName` contém "cold", a campanha é
 * classificada como fria mesmo que o nome da campanha pareça quente.
 * IMPORTANTE (diferente do branch `--group` abaixo): aqui `listName` só
 * resolve AUDIÊNCIA — ciclo+célula sempre vêm do nome da campanha, que já os
 * carrega. Sem `listName` (chamador não tem a info, ou testes legados), o
 * comportamento cai pro naming-only de antes — retrocompatível pros casos
 * quente/frio; o branch `--group` não tem equivalente naming-only (ver nota
 * nele).
 */
export function parseAbcAudienceCampaign(
  campaignName: string,
  listName?: string,
): { cycle: string; cell: "A" | "B" | "C"; audience: ClariceAudience } | null {
  const listIsCold = typeof listName === "string" && /cold/i.test(listName);
  const warm = parseClariceCampaignKey(campaignName);
  if (warm && warm.cell) {
    return { cycle: warm.cycle, cell: warm.cell, audience: listIsCold ? "cold" : "warm" };
  }
  const cold = campaignName.match(/^cold\s+(\d{4}-\d{2})(?:\s*[—–-]\s*|\s+)([ABC])\b/i);
  if (cold) {
    return { cycle: cold[1], cell: cold[2].toUpperCase() as "A" | "B" | "C", audience: "cold" };
  }
  // #4447: fluxo `--group` (`scripts/clarice-schedule-group.ts`) nomeia a
  // CAMPANHA como "Clarice {yymm} grupo:{key}" — sem ciclo mensal "AAMM-MM"
  // nem célula num formato reconhecível (o {key}, ex: "d1-sab01-A", é opaco
  // pra este parser). O sinal completo só existe na LISTA de destinatários:
  // "Clarice {ciclo mensal} {key} — célula {X}" (ex: "Clarice 2607-08
  // d1-sab01-A — célula A"). Confirmado ao vivo pro ciclo 2607-08 (#4447):
  // sem este fallback, groupMonthlyAbcTests/aggregateAbcByAudience nunca
  // reconheciam essas campanhas — o Resumo A/B/C do ciclo sumia inteiro do
  // painel. Diferente do caso cold acima (#3128), aqui `listName` NÃO é
  // auxiliar de audiência — é a ÚNICA fonte de ciclo+célula; sem `listName`
  // não há naming-only equivalente, a campanha retorna null (ver teste
  // "sem listName → null" abaixo).
  //
  // Esse formato JÁ TEM gerador desde o #4449/#4471 (`groupCellListNameFor`
  // em `scripts/clarice-import-waves.ts`, ligado ao ponto real de criação da
  // lista via `resolveListName`), e desde o #4657 as próprias CHAVES vêm
  // geradas (`waveKey` em `scripts/lib/clarice-wave-plan.ts`) — o round-trip
  // gerador→parser é travado por teste em `test/clarice-wave-plan.test.ts`.
  // Este comentário dizia "não há gerador... foi digitado à mão pra este
  // ciclo", o que descrevia o 2607-08 e deixou de valer. `c[eé]lula` aceita
  // as duas grafias (sem/com acento) de propósito: a #4447 original só
  // testava a forma sem acento e um retype com "célula" (grafia correta em
  // PT-BR, usada em todo o resto deste arquivo) reproduziria o MESMO bug —
  // 3ª ocorrência dessa classe (#3081 → #3128 → #4447), achado no /code-review
  // deste PR antes do merge.
  const groupList = listName?.match(
    /Clarice\s+(\d{4}-\d{2})\s+[\w-]+\s*[—–-]\s*c[eé]lula\s+([ABC])\b/i,
  );
  if (groupList) {
    const listCell = groupList[2].toUpperCase() as "A" | "B" | "C";
    // O `{key}` da campanha ("grupo:d1-sab01-A") já carrega a célula
    // redundantemente no sufixo — cross-checar contra o sinal da LISTA em vez
    // de confiar cegamente nele (achado do /code-review deste PR). Uma lista
    // renomeada errada (cópia/cola, erro de digitação) sem esse guard
    // misturaria as métricas da campanha na célula ERRADA sem nenhum erro
    // visível — corrompe o vencedor do teste em vez de só sumir com o dado.
    // Sufixo ausente ou não-A/B/C (ex: "-interno") → sem sinal pra cruzar,
    // segue confiando só na lista (mesmo comportamento de antes).
    const nameCellSuffix = campaignName.match(/grupo:[\w-]*-([ABC])$/i);
    if (nameCellSuffix && nameCellSuffix[1].toUpperCase() !== listCell) return null;
    return { cycle: groupList[1], cell: listCell, audience: listIsCold ? "cold" : "warm" };
  }
  return null;
}

/** Métricas por célula do Resumo A/B/C por Audiência (#2976) — superset de `CellSummary`. */
export interface CellSummaryV2 {
  cell: "A" | "B" | "C";
  campaignCount: number;
  sent: number;
  delivered: number;
  opens: number;
  /**
   * #4559: cliques ATRIBUÍDOS a algum contato da lista de destinatários
   * (`campaignStats[0].uniqueClicks`) — fonte usada pra decidir o vencedor
   * (clickRate/ctor/leaderClickRate/z-test abaixo usam este campo, não
   * `clicksTotal`). Cai pra `clicksTotal` quando a campanha não tem
   * `campaignStats` (resposta antiga da API, ou fixture de teste legado) —
   * nesse caso o valor aqui é NÃO-VERIFICADO (mesmo tráfego potencialmente
   * não-atribuível de `clicksTotal`, só que sem ter sido checado contra a
   * lista) — ver `unattributedCampaignCount` abaixo, que sinaliza
   * exatamente essa situação (achado CRITICAL do review pré-merge do
   * #4559, #4567).
   */
  clicksAttributed: number;
  /**
   * #4567 (achado CRITICAL do review pré-merge do #4559): quantas
   * campanhas somadas nesta célula NÃO tinham `campaignStats` — nesses
   * casos `clicksAttributed` caiu pro valor de `clicksTotal` por FALTA de
   * dado de atribuição, não porque a atribuição foi checada e bateu. Sem
   * este sinal separado, `renderAbcClickAttributionNote` (que só compara
   * `clicksTotal !== clicksAttributed`) não consegue distinguir "verificado,
   * sem divergência" de "não verificável, caiu no valor contaminado por
   * default" — o painel podia declarar vencedor com confiança plena usando
   * dado inteiramente não-atribuído. 0/ausente (default) = toda campanha
   * desta célula tinha `campaignStats` (preserva fixtures de teste
   * existentes que constroem `CellSummaryV2` sem este campo).
   */
  unattributedCampaignCount?: number;
  /**
   * #4559: cliques TOTAIS reportados por `globalStats`/`pickStats` — pode
   * INCLUIR tráfego que a Brevo não conseguiu atribuir a nenhum contato da
   * lista (scanner, preview, encaminhamento, espelho público — HIPÓTESE
   * levantada a partir do achado ao vivo no ciclo 2607-08: uma única
   * campanha fria concentrava K=166 desse tipo de clique, o suficiente pra
   * inverter o vencedor do teste de assunto; diagnóstico causal específico
   * NÃO confirmado por dado de clique real — ver verificação pendente do
   * #4559). Só existe pra exibir a DIVERGÊNCIA quando ela ocorre
   * (`renderAbcClickAttributionNote`) — nunca usado pra decidir o vencedor.
   * Opcional pra não quebrar fixtures de teste que constroem `CellSummaryV2`
   * à mão sem este campo (mesmo padrão de `suspectedDriftDays` em
   * `AbcAudienceTable`) — `renderAbcClickAttributionNote` trata ausente como
   * "sem divergência conhecida" (cai pro valor de `clicksAttributed`).
   */
  clicksTotal?: number;
  unsubscriptions: number;
  /** opens / delivered */
  openRate: number;
  /** clicksAttributed / opens — qualidade da abertura */
  ctor: number;
  /** clicksAttributed / delivered — o "fundo do poço" do engajamento (#2976) */
  clickRate: number;
  /** unsub / sent */
  unsubRate: number;
  /** (hard+soft bounce) / sent */
  bounceRate: number;
  /** spam complaints / sent */
  spamRate: number;
}

/** Resultado do teste de proporção (z-test) entre 2 células — usado para o flag de significância. */
export interface ZTestResult {
  z: number;
  pValue: number;
}

/**
 * Aproximação de Abramowitz-Stegun pra função erro — sem dependência externa
 * (princípio "zero custo recorrente"/sem lib nova, CLAUDE.md). Erro máximo
 * ~1.5e-7, mais que suficiente pro flag de significância (p < 0.05).
 */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t) + a3) * t + a2) * t + a1) * t * Math.exp(-ax * ax);
  return sign * y;
}

function normCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

/**
 * Teste de duas proporções (z-test) — compara a taxa de clique de 2 células
 * (x1/n1 vs x2/n2). Retorna o z-score e o p-value bicaudal. Sem dependência
 * externa (implementação from-scratch, ver `erf`). `n1`/`n2` = 0 → z=0/p=1
 * (indeterminado, tratado como não-significativo). Exportado pra teste
 * unitário. #2976.
 */
export function twoProportionZTest(x1: number, n1: number, x2: number, n2: number): ZTestResult {
  if (n1 <= 0 || n2 <= 0) return { z: 0, pValue: 1 };
  const p1 = x1 / n1;
  const p2 = x2 / n2;
  const pooled = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  if (se === 0) return { z: 0, pValue: 1 };
  const z = (p1 - p2) / se;
  const pValue = 2 * (1 - normCdf(Math.abs(z)));
  return { z, pValue };
}

/** Limiar de significância padrão (p < 0.05) usado no flag `significantClick`. #2976 */
export const SIGNIFICANCE_ALPHA = 0.05;

// z-crítico bicaudal pra alpha=0.05 (SIGNIFICANCE_ALPHA) e z pro poder-alvo de
// 80% (convenção padrão da indústria pra cálculo de amostra/MDE) — constantes
// fixas em vez de reimplementar a normal inversa pro único uso abaixo.
const Z_ALPHA_005_TWO_SIDED = 1.9599639845400545;
const Z_BETA_POWER_80 = 0.8416212335729143;

/**
 * #4559: guard de PODER ESTATÍSTICO — calcula o lift relativo MÍNIMO que um
 * teste de duas proporções (x1/n1 vs x2/n2) conseguiria detectar com 80% de
 * poder a alpha=0.05, dado o tamanho de amostra ATUAL dos 2 braços. Mesma
 * assinatura de `twoProportionZTest` (x1,n1,x2,n2) de propósito — os dois
 * são chamados em par no mesmo call site.
 *
 * Racional: com contagem de clicadores ATRIBUÍDOS pequena (ex: 48/50/38 —
 * cenário real do ciclo 2607-08, #4559), um teste pode cruzar p<0.05 por
 * acaso (falso positivo) ou por um efeito real mas MUITO maior do que
 * qualquer lift que interesse editorialmente — sem essa segunda leitura, o
 * painel declarava "já dá pra concluir" só olhando o p-valor, sem informar
 * que a amostra só tinha poder pra detectar uma diferença enorme (~60%
 * relativo no exemplo da issue). Fórmula padrão de cálculo de amostra pra
 * teste de 2 proporções (variância pooled, mesma usada em `twoProportionZTest`),
 * resolvida pro delta mínimo: `delta_min = (z_alpha/2 + z_beta) * se`, onde
 * `se` é o MESMO erro padrão pooled do z-test. Retorna `Infinity` quando a
 * amostra é degenerada (n<=0 ou taxa pooled <=0/>=1) — MDE indeterminado.
 */
export function minDetectableRelativeLift(x1: number, n1: number, x2: number, n2: number): number {
  if (!(n1 > 0) || !(n2 > 0)) return Infinity;
  const pooled = (x1 + x2) / (n1 + n2);
  if (!(pooled > 0) || pooled >= 1) return Infinity;
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / n1 + 1 / n2));
  const deltaMin = (Z_ALPHA_005_TWO_SIDED + Z_BETA_POWER_80) * se;
  return deltaMin / pooled;
}

/**
 * #4559: patamar acima do qual um resultado "significativo" (p<0.05) ainda
 * recebe a ressalva de poder baixo, em vez do "já dá pra concluir" sem
 * qualificação. Reusa o valor NUMÉRICO 30% do protocolo pré-registrado do
 * CTA-01 (`ExperimentDefinition.liftThreshold` em experiment-cta.ts) como
 * âncora prática — o menor lift que o editor já registrou como
 * editorialmente relevante. Nota (#4567, achado cheap do review pré-merge):
 * as duas normalizações NÃO são estritamente equivalentes — o CTA-01 define
 * lift relativo ao braço CONTROLE (`liftRelative` em
 * `evaluateExperimentDecision`, experiment-cta.ts), enquanto aqui não há
 * controle natural (teste A/B/C de 3 braços) e `minDetectableRelativeLift`
 * mede relativo à taxa POOLED dos 2 braços comparados — só a ORDEM DE
 * GRANDEZA é emprestada, não a métrica. Um teste que só teria poder pra
 * detectar algo BEM maior que essa âncora não dá confiança de que um
 * resultado "significativo" nessa faixa não seja um falso positivo ou uma
 * distorção não percebida (winner's curse) — precisamente o que este PR corrige.
 */
export const LOW_POWER_MDE_THRESHOLD = 0.30;

export interface AbcAudienceTable {
  cells: CellSummaryV2[];
  /** Célula com maior open rate entre as amostradas (empate → null). */
  leaderOpenRate: "A" | "B" | "C" | null;
  /** Célula com maior click rate entre as amostradas (empate → null) — o "fundo do poço" que decide o teste (#2976). */
  leaderClickRate: "A" | "B" | "C" | null;
  /** true se a diferença de click rate entre a líder e a 2ª colocada é estatisticamente significativa (p < 0.05). */
  significantClick: boolean;
  /** p-value do z-test líder vs 2ª colocada (null quando não há 2 células amostradas). */
  pValue: number | null;
  /**
   * #4559: lift relativo MÍNIMO que o teste líder vs 2ª colocada teria poder
   * (80%) pra detectar, dado o tamanho de amostra ATUAL dos 2 braços — ver
   * `minDetectableRelativeLift`. `null` quando não há 2 células amostradas
   * (mesma condição de `pValue`); opcional pra não quebrar fixtures de teste
   * que constroem `AbcAudienceTable` à mão sem este campo (mesmo padrão de
   * `suspectedDriftDays` abaixo).
   */
  minDetectableLiftRelative?: number | null;
  /**
   * #4449 item 1: dias (YYYY-MM-DD BRT) excluídos da agregação pelo guard
   * `<3 células` (#3404) que TAMBÉM têm sinal de 3 campanhas do mesmo grupo
   * no NOME (ver `expectedCellFromCampaignName`) — ou seja, provavelmente não
   * é uma consolidação real (só 1-2 células enviadas de propósito), e sim uma
   * campanha que falhou o parse (naming da lista divergente). Vazio quando
   * nenhum dia excluído bate esse critério — omitido/opcional pra não quebrar
   * fixtures de teste que constroem `AbcAudienceTable` à mão sem este campo.
   */
  suspectedDriftDays?: string[];
  /**
   * #4567 (achado CRITICAL do review pré-merge do #4559): true quando a
   * célula líder OU a 2ª colocada (as duas que decidem `significantClick`)
   * tiveram 1+ campanha sem `campaignStats` — o clique usado nesta
   * comparação é, em parte, NÃO-VERIFICADO (caiu no total não-atribuído por
   * falta de dado, não porque a atribuição foi checada e bateu).
   * `renderAbcClickAttributionNote` sozinho não pega esse caso: quando TODA
   * campanha de uma célula carece de `campaignStats`, `clicksTotal` e
   * `clicksAttributed` ficam IGUAIS (mesmo valor contaminado), sem nenhuma
   * divergência aparente pra sinalizar. Tratado como o MESMO nível de
   * degradação de confiança que `isLowPower` já força hoje em
   * `renderAbcAudienceTable` — nunca o "já dá pra concluir" puro.
   * `false`/ausente (default) = toda campanha das 2 células decisórias
   * tinha `campaignStats` (preserva fixtures de teste existentes sem o
   * campo).
   */
  attributionUnknown?: boolean;
}

function emptyCellV2(cell: "A" | "B" | "C"): CellSummaryV2 {
  return {
    cell,
    campaignCount: 0,
    sent: 0,
    delivered: 0,
    opens: 0,
    clicksAttributed: 0,
    unattributedCampaignCount: 0,
    clicksTotal: 0,
    unsubscriptions: 0,
    openRate: 0,
    ctor: 0,
    clickRate: 0,
    unsubRate: 0,
    bounceRate: 0,
    spamRate: 0,
  };
}

/**
 * #4449 item 1: extrai a célula A/B/C esperada de um nome de campanha, SEM
 * depender de `listName` nem de `parseAbcAudienceCampaign` ter conseguido
 * resolver ciclo+célula — sinal puramente textual usado só pra responder "esta
 * campanha PARECIA fazer parte de um grupo de teste A/B/C?", independente de
 * o parse completo ter dado certo. Cobre os 3 naming conhecidos: warm diário
 * ("... dNN-X"), warm/cold mensal ("... — X: ..." / "... — X · sufixo"), e o
 * fluxo `--group` (".../grupo:{key}-X"). Usado só pra distinguir "consolidação
 * real" (poucas campanhas existiram) de "drift de naming" (3 campanhas
 * pretendiam existir, 1+ falhou o parse completo) no guard `<3` de
 * `aggregateCellsV2` abaixo — nunca usado pra decidir a AGREGAÇÃO em si (só
 * `parseAbcAudienceCampaign`, mais estrito, faz isso).
 *
 * Limitação conhecida e aceita: o agrupamento por dia em `aggregateCellsV2`
 * não escopa este sinal por CICLO (campanha que falhou o parse não tem ciclo
 * resolvível) — em tese, 2 testes A/B/C de ciclos DIFERENTES caindo no mesmo
 * dia calendário poderiam produzir um falso positivo de drift. Aceito de
 * propósito: o pior caso é uma nota de alarme a mais pro editor investigar e
 * descartar (barato, autocorretivo) — o oposto (silenciar um drift real) é o
 * próprio bug que este item existe pra corrigir.
 */
export function expectedCellFromCampaignName(campaignName: string): "A" | "B" | "C" | null {
  const daily = campaignName.match(/Clarice News \d{4} d\d{2}-([ABC])\b/i);
  if (daily) return daily[1].toUpperCase() as "A" | "B" | "C";
  const monthly = campaignName.match(/(?:Clarice News|cold)\s+\d{4}-\d{2}\s*[—–-]\s*([ABC])\b/i);
  if (monthly) return monthly[1].toUpperCase() as "A" | "B" | "C";
  const group = campaignName.match(/grupo:[\w-]*-([ABC])$/i);
  if (group) return group[1].toUpperCase() as "A" | "B" | "C";
  return null;
}

/**
 * Agrega uma lista de campanhas JÁ FILTRADA (por audiência/ciclo) em CellSummaryV2[A,B,C].
 *
 * #3404: envios de CONSOLIDAÇÃO (só 1-2 células enviadas num dado dia, sem par
 * completo A/B/C — ex: ciclo 2606-07, terça 07-07, envio só pra Célula B pós
 * sinal de vencedor) são excluídos da agregação. Sem isso, o dado que "prova"
 * a célula vencedora na comparação estatística já inclui volume extra que só
 * ela recebeu — viés circular. Agrupa por (audiência, dia BRT) — mesma técnica
 * de `groupMonthlyAbcTests` (scheduledAt‖sentDate →
 * toLocaleDateString("en-CA", {timeZone: "America/Sao_Paulo"})) — e só inclui
 * campanhas de dias com as 3 células representadas.
 *
 * #4449 item 1: o guard `<3` acima (pré-existente, #3404/#2976) não distinguia
 * "dia com <3 campanhas reconhecidas no TOTAL" (consolidação real — comportamento
 * correto, mantido) de "dia com 3 campanhas do mesmo grupo, mas 1+ falhou o
 * parse completo" (drift de naming — 1 campanha corrompida derrubava as OUTRAS
 * 2 que tinham parseado corretamente, sem nenhum sinal visível — confirmado ao
 * vivo no teste "lista com célula ERRADA... é descartada", PR #4448). Agora
 * cada dia excluído pelo guard é checado contra `expectedCellFromCampaignName`
 * (sinal textual, não precisa do parse completo): se ≥3 células distintas
 * aparecem nos NOMES das campanhas daquele dia mas o parse só resolveu <3, o
 * dia entra em `driftDays` — ainda EXCLUÍDO da agregação (mesmo default seguro
 * de antes: dado ausente > dado errado), mas agora com um sinal explícito pro
 * editor investigar, em vez de ficar indistinguível de consolidação real.
 */
function aggregateCellsV2(
  campaigns: Array<BrevoCampaign & { listName?: string; listSize?: number }>,
  cycle: string,
  audienceFilter: ClariceAudience | "any",
): { cells: CellSummaryV2[]; driftDays: string[] } {
  const acc: Record<"A" | "B" | "C", { sent: number; delivered: number; opens: number; clicksAttributed: number; clicksTotal: number; unattributed: number; unsub: number; bounces: number; spam: number; count: number }> = {
    A: { sent: 0, delivered: 0, opens: 0, clicksAttributed: 0, clicksTotal: 0, unattributed: 0, unsub: 0, bounces: 0, spam: 0, count: 0 },
    B: { sent: 0, delivered: 0, opens: 0, clicksAttributed: 0, clicksTotal: 0, unattributed: 0, unsub: 0, bounces: 0, spam: 0, count: 0 },
    C: { sent: 0, delivered: 0, opens: 0, clicksAttributed: 0, clicksTotal: 0, unattributed: 0, unsub: 0, bounces: 0, spam: 0, count: 0 },
  };
  const parsedCampaigns: Array<{
    c: BrevoCampaign & { listName?: string; listSize?: number };
    cell: "A" | "B" | "C";
    audience: ClariceAudience;
    dayKey: string;
  }> = [];
  const cellsPerDay = new Map<string, Set<"A" | "B" | "C">>();
  // #4449 item 1: sinal TEXTUAL (independe de parse completo/listName) de
  // quantas células distintas foram TENTADAS em cada dia — usado só pra
  // distinguir drift de consolidação real no guard abaixo.
  const nameOnlyCellsByDay = new Map<string, Set<"A" | "B" | "C">>();
  for (const c of campaigns) {
    const when = c.scheduledAt ?? c.sentDate;
    if (!when) continue;
    const ms = Date.parse(when);
    if (!Number.isFinite(ms)) continue;
    const dayKey = new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const expected = expectedCellFromCampaignName(c.name);
    if (expected) {
      if (!nameOnlyCellsByDay.has(dayKey)) nameOnlyCellsByDay.set(dayKey, new Set());
      nameOnlyCellsByDay.get(dayKey)!.add(expected);
    }
    const parsed = parseAbcAudienceCampaign(c.name, c.listName);
    if (!parsed || parsed.cycle !== cycle) continue;
    const groupKey = `${parsed.audience}|${dayKey}`;
    if (!cellsPerDay.has(groupKey)) cellsPerDay.set(groupKey, new Set());
    cellsPerDay.get(groupKey)!.add(parsed.cell);
    parsedCampaigns.push({ c, cell: parsed.cell, audience: parsed.audience, dayKey });
  }
  const driftDays = new Set<string>();
  for (const { c, cell, audience, dayKey } of parsedCampaigns) {
    if (audienceFilter !== "any" && audience !== audienceFilter) continue;
    const groupKey = `${audience}|${dayKey}`;
    if ((cellsPerDay.get(groupKey)?.size ?? 0) < 3) {
      // #4449 item 1: ≥3 células distintas nos NOMES daquele dia, mas o parse
      // só resolveu <3 → provável drift de naming, não consolidação real.
      if ((nameOnlyCellsByDay.get(dayKey)?.size ?? 0) >= 3) driftDays.add(dayKey);
      continue; // consolidação (real) OU drift (sinalizado acima) — ambos ficam fora da agregação
    }
    const picked = pickStats(c);
    if (!picked) continue;
    const s = picked.stats;
    const a = acc[cell];
    a.sent += s.sent ?? 0;
    a.delivered += s.delivered ?? 0;
    a.opens += s.uniqueViews ?? 0;
    // #3398 (revertido 260713): uniqueClicks já vem sem clique de unsubscribe direto
    // da Brevo — ver comentário equivalente em aggregateAbcSummary.
    const totalClicks = s.uniqueClicks ?? 0;
    // #4559: o vencedor por CLIQUE precisa usar cliques ATRIBUÍDOS a um
    // contato da lista (`campaignStats[0].uniqueClicks`, sempre por-lista),
    // não `pickStats`/`globalStats.uniqueClicks` (agregado da campanha
    // inteira — pode incluir clique que a Brevo não conseguiu ligar a
    // NENHUM membro da lista: scanner, preview, encaminhamento, espelho
    // público — HIPÓTESE, não confirmada por dado de clique real, ver
    // verificação pendente do #4559). Achado ao vivo (issue #4559): uma
    // única campanha fria do ciclo 2607-08 concentrava K=166 desse tráfego,
    // o suficiente pra inverter o vencedor de um teste de assunto que na
    // verdade estava empatado.
    // #4567 (achado CRITICAL do review pré-merge): `campaignStats` ausente
    // (resposta antiga da API, lista deletada, mudança de shape) caía pro
    // valor de `totalClicks` SILENCIOSAMENTE — indistinguível de "checado e
    // bateu", o que derrotava este próprio fix (o painel podia declarar
    // vencedor com confiança plena sobre dado inteiramente não-atribuído).
    // `hasAttribution` torna essa disponibilidade um SINAL PRÓPRIO
    // (`unattributedCampaignCount`), nunca só uma diferença de valor.
    const cs = c.statistics?.campaignStats?.[0];
    const hasAttribution = !!cs && Number.isFinite(cs.uniqueClicks);
    const attributedClicks = hasAttribution ? cs!.uniqueClicks : totalClicks;
    a.clicksAttributed += attributedClicks;
    a.clicksTotal += totalClicks;
    if (!hasAttribution) a.unattributed += 1;
    a.unsub += s.unsubscriptions ?? 0;
    a.bounces += (s.hardBounces ?? 0) + (s.softBounces ?? 0);
    a.spam += s.complaints ?? 0;
    a.count += 1;
  }
  const cells = (["A", "B", "C"] as const).map((cell) => {
    const d = acc[cell];
    if (d.count === 0) return emptyCellV2(cell);
    return {
      cell,
      campaignCount: d.count,
      sent: d.sent,
      delivered: d.delivered,
      opens: d.opens,
      clicksAttributed: d.clicksAttributed,
      unattributedCampaignCount: d.unattributed,
      clicksTotal: d.clicksTotal,
      unsubscriptions: d.unsub,
      openRate: d.delivered > 0 ? (d.opens / d.delivered) * 100 : 0,
      ctor: d.opens > 0 ? (d.clicksAttributed / d.opens) * 100 : 0,
      clickRate: d.delivered > 0 ? (d.clicksAttributed / d.delivered) * 100 : 0,
      unsubRate: d.sent > 0 ? (d.unsub / d.sent) * 100 : 0,
      bounceRate: d.sent > 0 ? (d.bounces / d.sent) * 100 : 0,
      spamRate: d.sent > 0 ? (d.spam / d.sent) * 100 : 0,
    };
  });
  return { cells, driftDays: [...driftDays].sort() };
}

function buildAbcAudienceTable(result: { cells: CellSummaryV2[]; driftDays: string[] }): AbcAudienceTable {
  const { cells, driftDays } = result;
  const sampled = cells.filter((c) => c.campaignCount > 0);

  function pickLeader(metric: (c: CellSummaryV2) => number): "A" | "B" | "C" | null {
    if (sampled.length < 2) return null;
    const max = sampled.reduce((m, c) => Math.max(m, metric(c)), -Infinity);
    const tied = sampled.filter((c) => metric(c) === max);
    return tied.length === 1 ? tied[0].cell : null;
  }

  const leaderOpenRate = pickLeader((c) => c.openRate);
  const leaderClickRate = pickLeader((c) => c.clickRate);

  let significantClick = false;
  let pValue: number | null = null;
  let minDetectableLiftRelative: number | null = null;
  let attributionUnknown = false;
  if (leaderClickRate && sampled.length >= 2) {
    const leader = sampled.find((c) => c.cell === leaderClickRate)!;
    // 2ª colocada por click rate (a que mais ameaça a liderança).
    const runnerUp = [...sampled]
      .filter((c) => c.cell !== leaderClickRate)
      .sort((a, b) => b.clickRate - a.clickRate)[0];
    if (runnerUp) {
      // #4559: leader.clicksAttributed/runnerUp.clicksAttributed já são
      // cliques ATRIBUÍDOS (aggregateCellsV2 preenche o campo com
      // clicksAttributed do acumulador) — tanto o z-test quanto o guard de
      // poder abaixo decidem sobre a mesma base.
      const test = twoProportionZTest(leader.clicksAttributed, leader.delivered, runnerUp.clicksAttributed, runnerUp.delivered);
      pValue = test.pValue;
      significantClick = test.pValue < SIGNIFICANCE_ALPHA;
      minDetectableLiftRelative = minDetectableRelativeLift(leader.clicksAttributed, leader.delivered, runnerUp.clicksAttributed, runnerUp.delivered);
      // #4567 (achado CRITICAL do review pré-merge do #4559): líder OU 2ª
      // colocada tiveram 1+ campanha SEM `campaignStats` — o clique que
      // decide ESTE teste é, em parte, não-verificado (caiu no total por
      // falta de dado, não porque a atribuição bateu). Sinaliza pra o render
      // forçar o texto com ressalva, nunca o "já dá pra concluir" puro.
      attributionUnknown =
        (leader.unattributedCampaignCount ?? 0) > 0 || (runnerUp.unattributedCampaignCount ?? 0) > 0;
    }
  }

  return {
    cells, leaderOpenRate, leaderClickRate, significantClick, pValue,
    minDetectableLiftRelative, suspectedDriftDays: driftDays, attributionUnknown,
  };
}

/**
 * Agrega o Resumo A/B/C de um ciclo em 3 tabelas (#2976): Agregada (fria +
 * quente), Fria (só campanhas classificadas `cold`) e Quente (`warm`). Cada
 * tabela tem seu próprio LÍDER (abertura E clique) + flag de significância
 * estatística do clique (o critério que decidiu o vencedor real no ciclo
 * 2606-07 — abertura dava A, clique dava B). Exportado pra teste unitário.
 */
export function aggregateAbcByAudience(
  campaigns: Array<BrevoCampaign & { listName?: string; listSize?: number }>,
  cycle: string,
): { aggregate: AbcAudienceTable; cold: AbcAudienceTable; warm: AbcAudienceTable } {
  return {
    aggregate: buildAbcAudienceTable(aggregateCellsV2(campaigns, cycle, "any")),
    cold: buildAbcAudienceTable(aggregateCellsV2(campaigns, cycle, "cold")),
    warm: buildAbcAudienceTable(aggregateCellsV2(campaigns, cycle, "warm")),
  };
}
