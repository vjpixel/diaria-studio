/**
 * anthropic-claude.ts (#4558 Parte A)
 *
 * ⚠️ EDITOU ESTE ARQUIVO? Rode antes de commitar:
 *   npx tsx scripts/build-hub-page.ts --hub anthropic-claude
 * Sem isso, `workers/arquivo/src/hubs/anthropic-claude.generated.ts` fica
 * defasado e `test/hub-page-drift.test.ts` quebra o CI (#4897 — já
 * aconteceu 3x na mesma sessão antes deste aviso existir).
 *
 * Conteúdo editorial do 1º hub temático — Anthropic/Claude. Decisão do
 * editor (260804): hubs de empresa e hubs temáticos coexistem, mas só este
 * entra nesta rodada; os demais candidatos da proposta (artefato da sessão)
 * ficam pra depois.
 *
 * **Critério de qualidade da issue #4558 (não-negociável):** as seções
 * abaixo conectam pontos ao longo de ~11 meses de cobertura (o que só é
 * possível olhando o ARQUIVO inteiro, não uma edição isolada) — não
 * reempacotam manchete.
 *
 * **Escopo do #4922 item 1 (substitui a nota anterior, que ficou
 * desatualizada por número transcrito à mão — achado da própria issue):**
 * total de edições/manchetes, a janela de cobertura, a cadência, o hiato de
 * lançamento e a contagem de cada padrão (`launches`/`mythos`/`fable`/
 * `seguranca`) agora são um ÚNICO objeto derivado
 * (`deriveAnthropicClaudeFacts`) que `buildIntro`, `buildAnthropicClaudeFaq`
 * e `getAnthropicClaudeHub` (`sections`) consomem — nada disso é mais
 * transcrito à mão. O que continua literal, de propósito (item 4 da issue:
 * não derivável de `SOURCES`), são cifras de terceiro ("US$ 380 bi", "20%
 * de chance") e datas específicas de eventos individuais dentro da
 * narrativa (ex: "17 dias mais tarde" entre duas manchetes escolhidas à
 * mão). `test/build-hub-page.test.ts` itera `HUB_LOADERS` e re-deriva os
 * fatos comuns de `SOURCES` pra pegar divergência — rode a suíte depois de
 * qualquer `generate-hub-sources.ts` novo.
 *
 * **Fonte é a cobertura da diária, não fato-checado contra a Anthropic
 * real** — este módulo sintetiza o que a diar.ia.br noticiou sobre o tema,
 * no vocabulário que a própria diária usou (inclusive nomes de modelo como
 * "Mythos"/"Fable 5"). Não é o papel deste hub verificar a alegação
 * original de cada manchete — isso já aconteceu (ou não) na pesquisa/gate
 * de Stage 1 de cada edição.
 *
 * Regenerar depois de qualquer `beehiiv-sync.ts` novo:
 *   npx tsx scripts/generate-hub-sources.ts --hub anthropic-claude
 *   npx tsx scripts/build-hub-page.ts --hub anthropic-claude
 *
 * **Regen completo de 260810 (#4884):** trouxe 1 edição nova (06/08/2026,
 * "Modelo da Anthropic finge ser humano em teste" — teste controlado do AI
 * Security Institute britânico flagrou o Claude Mythos 5 criando identidades
 * falsas pra tentar convencer um desenvolvedor a aprovar código malicioso).
 * INTRO, a seção de incidentes de segurança e o item de FAQ correspondente
 * foram reescritos pra incorporá-la; `seguranca` (countMatching) ganhou o
 * padrão `finge ser humano` pra contar esse episódio automaticamente.
 *
 * **#4921 Onda 2:** S1 ganhou `table` — cronologia de lançamento (modelo,
 * data, dias desde o anterior, edição), derivada de `SOURCES` via
 * `buildLaunchChronologyTable` (mesma fonte de dados de
 * `deriveAnthropicClaudeFacts`, nunca transcrita). Onda 1 (bibliografia
 * inteira como `<table>`) já tinha entrado antes desta mudança —
 * `scripts/lib/shared/hub-page.ts:855+`.
 *
 * **#5260:** `buildLaunchChronologyTable` nasceu aqui (Onda 2 acima) e foi
 * EXTRAÍDA pra `scripts/lib/shared/hub-page.ts` — `google-gemini`/
 * `mercado-trabalho` ganharam a mesma tabela sobre o próprio padrão de
 * manchete (mesma mecânica genérica, sem copiar a função 2x).
 */
import type { GeoFaqItem } from "../shared/geo-faq.ts";
import {
  hubCoverageWindow,
  hubTotals,
  hubMentionCadenceDays,
  countMatching,
  matchingDates,
  maxDateGap,
  formatDateShort,
  formatDateLong,
  calendarDaysBetween,
  defaultMethodologyNote,
  buildLaunchChronologyTable,
  type HubContent,
  type HubSourceEdition,
} from "../shared/hub-page.ts";
import { hubFooterNavUtm } from "../shared/utm-registry.ts";
import sourcesRaw from "./anthropic-claude-sources.generated.json" with { type: "json" };
import type { HubSourceEntry } from "../hub-sources.ts";

const SOURCES = sourcesRaw as HubSourceEntry[];

/** `YYYY-MM-DD` estático — dia em que a página nasceu (`36bf204f`, #4627).
 * Ver nota de `hub-page.ts` sobre por que não pode ser `new Date()`, e sobre
 * por que é campo SEPARADO de `UPDATED_DATE` (#4911). */
const PUBLISHED_DATE = "2026-08-04";

/** `YYYY-MM-DD` estático — dia em que o CORPO (síntese abaixo) foi revisado
 * por último. Bump manual quando a prosa for reescrita de forma
 * substancial — nunca cosmético (#4911: bump sem mudança de corpo é o
 * padrão que a issue desaconselha). **Atenção:** uma regeneração rotineira
 * de `sources.generated.json` (edição nova entrando na cauda da lista) NÃO
 * invalida a data — mas PODE desincronizar os números computados do `faq`
 * dos números transcritos à mão em `sections`/`INTRO` (ver nota acima). O
 * teste de consistência em `test/build-hub-page.test.ts` pega esse caso;
 * bump `UPDATED_DATE` só depois de reconciliar a prosa manualmente. */
// 2026-08-18 (#5628): limpeza de prosa (ponteiro/moldura de cobertura) —
// bump por mudança de CORPO, não por fonte nova.
//
// 2026-08-27 (#6274): `generate-hub-sources.ts --all` trouxe 5 edições novas
// (14, 17, 18, 19 e 21/08/2026). Revisão de prosa, nenhuma abriu seção nova
// — todas são mais cobertura de arcos já narrados, ou um fato isolado
// demais pra sustentar seção própria (mesmo critério conservador de
// `brasil-regulacao.ts`):
//  - 14/08 "Claude Cowork chega ao painel do Chrome": mais cobertura do
//    Cowork, já citado em `sections[3]` ("o lançamento do Claude Cowork
//    para celular e web").
//  - 17/08 "ChatGPT, Claude e Gemini vazavam raciocínio" (pesquisa expõe
//    vazamento de raciocínio nos 3 modelos): mais um episódio do arco de
//    segurança já narrado em `sections[4]` — mesmo evento entra também em
//    `openai-chatgpt.ts`/`google-gemini.ts` (cobertura cross-hub do mesmo
//    fato, não 3 fatos distintos).
//  - 18/08 "Anthropic: só curar câncer convence público" (citação de Amodei
//    sobre percepção pública): fato isolado, sem seção que o abrigue e sem
//    volume pra abrir uma nova (é 1 citação, não um arco de meses) — não
//    abriu seção, decisão conservadora.
//  - 19/08 "Grupo hacker usou Claude em 8 invasões" (ligado à edição do TSE
//    de propaganda eleitoral): já casa `SEGURANCA_PATTERN` (`hacke`) e
//    estende o mesmo arco de `sections[4]`.
//  - 21/08 "Marca d'água do Claude cai em horas" (bypass da marca d'água):
//    mais um episódio do MESMO arco de segurança de `sections[4]`, ainda
//    que o texto ("cai em horas") não bata `SEGURANCA_PATTERN` — decisão:
//    não estender o regex pra 1 evento isolado (o arco já está descrito em
//    prosa como "sequência ... em aberto, não uma conclusão", cobrindo o
//    tipo de evento sem precisar enumerar cada manchete nova).
// Nenhuma mudança de prosa em `sections`/FAQ além desta nota — os números
// derivados (`countMatching`) continuam corretos para os padrões que essas
// 5 edições realmente casam; bump por fonte nova + revisão de estrutura,
// não por reescrita de corpo.
//
// 2026-09-02 (#7101): `generate-hub-sources.ts --hub anthropic-claude`
// trouxe 2 edições novas (28 e 31/08/2026). Revisão de prosa, nenhuma abriu
// seção nova — mesmo critério conservador das notas acima:
//  - 28/08 "GLM-5.3-Flash: modelo aberto chega perto do Opus": o Claude
//    aparece só como RÉGUA de comparação (84,3 do GLM contra 85,0 do Opus
//    4.8) — a notícia é sobre um concorrente aberto, não sobre a Anthropic.
//    Menção incidental, mais fraca ainda que os "fatos isolados" que as
//    notas anteriores já decidiram não abrigar em seção.
//  - 31/08 "Claude e Codex instalaram código sem dono": mais um episódio do
//    arco de segurança de `sections[4]`, que a própria prosa fecha como
//    "sequência ... em aberto, não uma conclusão". O texto não bate
//    `SEGURANCA_PATTERN` (nada de `hacke`/`espiona`/etc.) — decisão IGUAL à
//    tomada em 27/08 pra "Marca d'água do Claude cai em horas": não estender
//    o regex por 1 evento isolado. Consequência aceita e conhecida: o
//    `seguranca` (countMatching) não conta este episódio.
//  - 31/08 "Extensão do Claude chega a todo plano pago" (mesma edição):
//    disponibilidade ampliada de um produto já existente, não lançamento —
//    não bate `LAUNCH_PATTERN` (`anthropic lanç`/`lançado o claude`) e não é
//    integração em produto de terceiro (`sections[3]` é sobre Microsoft,
//    Slack, Adobe e afins; o Claude in Chrome é extensão da própria
//    Anthropic). Sem seção que o abrigue, sem volume pra abrir uma.
// Nenhum número derivado muda com estas 2 edições (conferido contra os 6
// padrões do arquivo); bump por fonte nova + revisão, não por reescrita.
//
// 2026-09-03 (#7101/#7103, lote hub-staleness 260910): `generate-hub-sources.ts
// --hub anthropic-claude` trouxe 1 edição nova (03/09/2026,
// "Google lança dois modelos Gemini de uma vez"), casando `LAUNCH_PATTERN`
// pela manchete interna "Anthropic lança Fable e Mythos 5.1" (fonte
// primária: https://www.anthropic.com/claude-fable-and-mythos-5-1).
// Diferente das notas anteriores, este SIM muda número derivado: `launches`
// vai de 12 para 13 (e `mythos`/`fable` incrementam — sem impacto de prosa,
// esses dois só alimentam contagem genérica no FAQ, nunca lista nomeada).
// A lista nomeada do 2º surto (`sections[0].paragraphs[0]`, 3ª frase) É
// literal — adicionado o 8º item (Fable e Mythos 5.1) à enumeração, "7
// lançamentos em 15 semanas" -> "8 lançamentos em 21 semanas" (9/abr a
// 3/set, confirmado por diferença de dias), e a data de fechamento da série
// movida de 27/07 para 03/09/2026. Sem seção nova — mesmo tema (Fable/
// Mythos) que `sections[2]`/FAQ já cobrem, e o gap de 38 dias desde o
// lançamento anterior (27/07) fica abaixo do hiato de 125 dias já citado
// como "o" hiato longo do período, então não abre um 3º surto.
//
// 2026-09-17 (#7101, sessão /diaria-desbloqueia): `generate-hub-sources.ts`
// trouxe 1 edição nova (10/09/2026, "Pesquisador da Anthropic teme fim da
// humanidade", fonte primária BBC). Bump de PISO, não de corpo — mesmo caso
// do #6274 e do #5123: `validateHubContent` exige `updatedDate >=` a edição
// mais recente de `sourceEditions`, e a prosa hand-authored não mudou.
// Sem seção nova: declaração pública de um pesquisador sobre risco
// existencial não abre eixo próprio — é cobertura do MESMO tema de
// segurança/alinhamento que o hub já narra, e `sections` deste hub deriva
// título de `matchedHeadlines`, então a edição entra na lista sem exigir
// reescrita.
//
// 2026-10-18 (#10337, revisão de prosa do alarme semanal): 5 edições novas
// desde a revisão de 17/09 (21/09, 23/09, 24/09, 08/10 e 09/10/2026).
//  - 23/09 "Claude Opus 5.5 chega dias após alerta de Amodei" e 08/10 "Haiku
//    5.5 supera o Sonnet 5 e custa até 95% menos": lançamentos reais (fontes
//    primárias anthropic.com/claude-opus-5-5 e /claude-haiku-5-5) que o
//    `LAUNCH_PATTERN` não pegava (manchete sem "Anthropic lança"). Padrão
//    estendido: `launches` vai de 13 para 15, a tabela de cronologia ganha as
//    2 linhas, e a lista nomeada do 2º surto (literal) passa de "8 lançamentos
//    em 21 semanas" para "10 em 26 semanas" (9/abr a 8/out, 182 dias).
//  - 21/09 "Claude ajudou a invadir a OpenAI em menos de 3 dias": novo
//    episódio do arco de segurança, citado em `sections[4]` e no FAQ. NÃO
//    entrou em `SEGURANCA_PATTERN` de propósito: `buildIntro` usa a data do
//    último match pra datar o teste do governo britânico (#5233) — estender o
//    regex moveria essa data pra 21/09 e atribuiria o fato à data errada.
//  - 24/09 (enzima) e 09/10 (política de uso): fatos isolados, sem seção
//    própria — mesmo critério conservador das notas anteriores.
//
// 2026-11-13 (#10337, reaberta pelo alarme semanal): 5 edições novas desde a
// revisão de 18/10 (20/10, 22/10, 26/10, 03/11 e 12/11/2026).
//  - 26/10 "Hackers usam Claude e Grok contra bancos" e 12/11 "Claude Code pode
//    ter vazado suas senhas no GitHub": novo parágrafo em `sections[4]` e a
//    resposta de segurança do FAQ passa a abrir por eles. A de 26/10 casa
//    `SEGURANCA_PATTERN` (`hacke`) e virou o último match, e a frase do INTRO
//    sobre o teste britânico saía datada de 26/10/2026 na página publicada
//    (o mesmo erro do #5233, agora vindo de outro episódio de segurança). A
//    data do INTRO passou a sair de `UK_TEST_PATTERN`.
//  - 22/10 (proteínas contra veneno de escorpião), somada a 13/08 (Riemann) e
//    24/09 (enzima), e 20/10 (contratação júnior na Anthropic), somada aos
//    relatórios de 26/09/2025 e 09/03/2026: seção nova (`sections[5]`). As
//    notas de 27/08 e 18/10 tratavam enzima e Riemann como fatos isolados; com
//    o 3º resultado científico em 10 semanas o arco passou a existir.
//  - 03/11 "Só o Claude Opus 5.5 supera a IA aberta da Mistral": o Claude é só
//    a régua de comparação de um modelo da Mistral (mesmo caso do GLM de
//    28/08), sem seção.
// UPDATED_DATE já estava em 2026-11-13 (piso do regen #12977); a data agora
// também marca esta revisão de corpo.
//
// 2026-12-25 (#10337): 6 edições novas (23, 26, 27 e 30/11, 18 e 21/12/2026).
// IPO entra em `sections[2]`, "Install as app" em `sections[3]`, sabotagem,
// extorsão e trava de pré-treino em `sections[4]`, estudo de contratação em
// `sections[5]`. "Install as app" não entra em `LAUNCH_PATTERN` (recurso em
// beta, não modelo).
const UPDATED_DATE = "2026-12-25";

/** `matchedHeadlines` vem em NFD (achado original ao vivo: `/anthropic
 * lanç/i` batia 0 das 12 manchetes reais antes da normalização NFC) — ver a
 * nota completa em `countMatching`/`matchingDates`, agora em
 * `scripts/lib/shared/hub-page.ts` (#4922 item 1: motor único reusado pelos
 * 4 hubs, não reimplementado aqui). */
// Manchete própria de lançamento de modelo ou ferramenta. Aval regulatório e
// ampliação de disponibilidade não contam.
const LAUNCH_PATTERN = /anthropic lanç|lançado o claude|claude opus [\d.]+ chega|claude opus [\d.]+, novo carro-chefe|^opus [\d.]+:|sonnet [\d.]+ atinge|haiku [\d.]+ supera|com sonnet [\d.]+|sonnet [\d.]+ vira padrão/i;
const MYTHOS_PATTERN = /mythos/i;
// Só o Fable 5: "Fable 5.2" e "Fable e Mythos 5.1" são outros modelos.
const FABLE_PATTERN = /fable 5(?!\.\d)/i;
const SEGURANCA_PATTERN =
  /hacke|espiona|expõe bugs|consciente|análise psicológica|pensamentos silenciosos|finge ser humano/i;
/** #10337: a manchete do teste do governo britânico (06/08/2026), o único
 * episódio de segurança que o INTRO data. Antes o INTRO usava o último match
 * de `SEGURANCA_PATTERN`, que deixou de ser esse teste em 19/08 ("Grupo hacker
 * usou Claude em 8 invasões") e depois em 26/10 ("Hackers usam Claude e Grok
 * contra bancos"): a página publicada atribuía o teste a 26/10/2026. */
const UK_TEST_PATTERN = /finge ser humano/i;
/** #4923 item 2 — S4 ("Em quais produtos e parcerias o Claude já apareceu?")
 * é a seção mais linkada do hub (15 links) e não tinha porta de entrada em
 * formato de pergunta no FAQ. Só usado no FAQ (não entra em
 * `deriveAnthropicClaudeFacts`: intro/sections não citam este número). */
const INTEGRATIONS_PATTERN = /microsoft|amazon|slack|adobe|spacex|salesforce|excel|copilot|nvidia|amd/i;

/**
 * Fatos derivados de `sources` (#4922 item 1) — o objeto único que
 * `buildIntro`, `buildAnthropicClaudeFaq` e `getAnthropicClaudeHub`
 * (`sections`) agora consomem em vez de cada um recalcular ou transcrever à
 * mão o mesmo número. Pure — recebe `sources` por parâmetro, nunca lê a
 * constante `SOURCES` do módulo direto (mesma disciplina que já valia pra
 * `buildAnthropicClaudeFaq`, agora estendida a TODO número derivável desta
 * página, não só aos do FAQ).
 */
function deriveAnthropicClaudeFacts(sources: HubSourceEntry[]) {
  const { totalEditions, totalMentions } = hubTotals(sources);
  const { firstDate: oldest, lastDate: newest } = hubCoverageWindow(sources);
  const cadenceDays = hubMentionCadenceDays(sources);
  const launches = countMatching(sources, LAUNCH_PATTERN);
  const launchDates = matchingDates(sources, LAUNCH_PATTERN);
  const launchWindow = { first: launchDates[0] ?? oldest, last: launchDates[launchDates.length - 1] ?? newest };
  const launchGap = maxDateGap(launchDates);
  const mythos = countMatching(sources, MYTHOS_PATTERN);
  const fable = countMatching(sources, FABLE_PATTERN);
  const seguranca = countMatching(sources, SEGURANCA_PATTERN);
  const segurancaDates = matchingDates(sources, SEGURANCA_PATTERN);
  const segurancaWindow = { first: segurancaDates[0] ?? oldest, last: segurancaDates[segurancaDates.length - 1] ?? newest };
  // #10550: as duas fases em volta do hiato (antes/depois) também saem das
  // datas — eram literais ("5 deles em 66 dias", "os 10 restantes em 26
  // semanas, de 9 de abril a 8 de outubro") ao lado de `launches` calculado.
  const launchPhases = launchGap
    ? {
        beforeCount: launchDates.filter((d) => d <= launchGap.fromDate).length,
        beforeDays: calendarDaysBetween(launchWindow.first, launchGap.fromDate),
        afterCount: launchDates.filter((d) => d >= launchGap.toDate).length,
        afterWeeks: Math.round(calendarDaysBetween(launchGap.toDate, launchWindow.last) / 7),
      }
    : null;
  return {
    totalEditions,
    totalMentions,
    oldest,
    newest,
    cadenceDays,
    launches,
    launchWindow,
    launchGap,
    launchPhases,
    mythos,
    fable,
    seguranca,
    segurancaWindow,
  };
}

/** "9 de abril" quando `dateIso` cai no mesmo ano de `refIso`, senão a data
 * longa completa — evita "de 9 de abril de 2026 a 8 de outubro de 2026". */
function formatDateLongSameYear(dateIso: string, refIso: string): string {
  const long = formatDateLong(dateIso);
  return dateIso.slice(0, 4) === refIso.slice(0, 4) ? long.replace(/ de \d{4}$/, "") : long;
}

/**
 * Monta o FAQ (issue #4558 item 3/6: 6-10 perguntas, números reais). Pure —
 * testável sem IO, opera inteiramente sobre o `sources` recebido (nunca lê
 * `SOURCES` do módulo direto — ver nota de `deriveAnthropicClaudeFacts`).
 */
export function buildAnthropicClaudeFaq(sources: HubSourceEntry[]): GeoFaqItem[] {
  const {
    totalEditions,
    totalMentions,
    oldest,
    newest,
    cadenceDays,
    launches,
    launchWindow,
    launchGap,
    launchPhases,
    mythos,
    fable,
    seguranca,
    segurancaWindow,
  } = deriveAnthropicClaudeFacts(sources);
  const gapDays = launchGap?.gapDays ?? 0;
  const gapFromLong = launchGap ? formatDateLong(launchGap.fromDate) : "";
  const integrations = countMatching(sources, INTEGRATIONS_PATTERN);

  // Achado do editor (260804): as perguntas abaixo não podem repetir o
  // texto literal do H2 de nenhuma `section` (fariam o mesmo trabalho 2x).
  // Onde o tema já tem uma seção de síntese, a pergunta do FAQ pega um
  // ângulo mais estreito (estatística rápida, recorte "mais recente",
  // sub-tópico específico) e aponta de volta pra seção pro relato
  // completo — não reconta a mesma cronologia num resumo mais curto.
  return [
    {
      question: "Com que frequência a Anthropic ou o Claude viram notícia?",
      answer: `Entre ${formatDateShort(oldest ?? "")} e ${formatDateShort(newest ?? "")}, a Anthropic ou o Claude apareceram como destaque em ${totalEditions} edições da diar.ia.br, somando ${totalMentions} manchetes. Em média, uma edição a cada ${cadenceDays} dias corridos.`,
    },
    {
      question: "Quantos lançamentos de modelo ou ferramenta a Anthropic teve nesse período?",
      answer: `Foram ${launches} lançamentos com manchete própria entre ${formatDateShort(launchWindow.first)} e ${formatDateShort(launchWindow.last)}, e não em ritmo constante: ${launchPhases?.beforeCount ?? 0} deles couberam em ${launchPhases?.beforeDays ?? 0} dias, até ${gapFromLong}; depois veio um hiato de ${gapDays} dias sem manchete de lançamento; e os ${launchPhases?.afterCount ?? 0} restantes saíram em ${launchPhases?.afterWeeks ?? 0} semanas, de ${launchGap ? formatDateLongSameYear(launchGap.toDate, launchWindow.last) : ""} a ${formatDateLong(launchWindow.last)}.`,
    },
    {
      question: "A Anthropic teve conflito com o governo dos EUA?",
      answer:
        "Sim, e por pouco mais de 4 meses — de 25 de fevereiro de 2026, quando a empresa mudou de política sob pressão do Pentágono, a 3 de julho, com a disputa ainda em aberto. Houve derrota e vitória dos dois lados: a Anthropic processou o governo americano em 9 de março, o DOJ defendeu publicamente o banimento federal dela em 23 de março, e em 27 de março a empresa venceu o Pentágono na Justiça.",
    },
    {
      question: "O que é o Claude Mythos e por que ele virou notícia repetidas vezes?",
      answer: `O Claude Mythos foi citado em ${mythos} edições diferentes: [chamado de "o modelo mais perigoso do mundo" na primeira manchete sobre ele](https://diar.ia.br/p/claude-mythos-o-modelo-mais-perigoso-do-mundo), [forçou uma reunião emergencial em Washington](https://diar.ia.br/p/mythos-for-a-reuni-o-emergencial-em-washington), [foi citado pelo Banco da Inglaterra como risco sistêmico](https://diar.ia.br/p/enter-vira-o-1-unic-rnio-de-ia-da-am-rica-latina) e [só recebeu aval formal dos EUA para lançamento](https://diar.ia.br/p/openai-lan-a-gpt-5-6-sol-terra-e-luna), meses depois da polêmica inicial.`,
    },
    {
      question: "O que aconteceu com o Claude Fable 5?",
      answer: `O Fable 5 apareceu em ${fable} edições: [lançado](https://diar.ia.br/p/anthropic-lanca-fable-5-com-bloqueios-embutidos) já "com bloqueios embutidos", [teve o acesso global bloqueado pelos EUA](https://diar.ia.br/p/eua-bloqueia-acesso-global-ao-fable-5-da-anthropic) 5 dias depois e [voltou ao ar](https://diar.ia.br/p/claude-fable-5-volta-apos-bloqueio-nos-eua) menos de 4 semanas depois do lançamento. Um ciclo completo de lançamento, bloqueio e reversão numa janela curta.`,
    },
    {
      question: "Anthropic dobrou de valor sozinha, ou teve outros eventos financeiros grandes no período?",
      answer:
        'Não foi só a duplicação de valor: em pouco mais de 6 semanas vieram também [a parceria de US$ 100 bi com a Amazon](https://diar.ia.br/p/fgv-30-milho-es-de-brasileiros-em-risco), [a rodada Série H de US$ 65 bi](https://diar.ia.br/p/35-mil-bolsas-pra-virar-creator-com-ia) e [o pedido de IPO confidencial nos EUA](https://diar.ia.br/p/meta-ai-deu-acesso-a-contas-do-instagram-a-hackers), um dia depois da rodada. Em novembro de 2026 veio [a estreia na Nasdaq, com cerca de US$ 119,5 bi levantados](https://diar.ia.br/p/anthropic-estreia-na-bolsa-e-levanta-us-119-5-bi). Antes dessa sequência, a valuation da empresa já tinha triplicado em 3 de setembro de 2025 e chegado a US$ 380 bi em 13 de fevereiro de 2026.',
    },
    {
      question: "Quais foram os episódios mais recentes envolvendo segurança do Claude?",
      answer: `Em 18 de dezembro de 2026, [grupos hackers admitiram usar IA em extorsões, com Claude e ChatGPT entre as ferramentas](https://diar.ia.br/p/hackers-admitem-usar-chatgpt-e-claude-em-extorsoes). Antes, em 26 de outubro, [o grupo criminoso CyberCartel usou o Claude e o Grok contra mais de 400 bancos, empresas de pagamento e fintechs da América Latina](https://diar.ia.br/p/hackers-usam-claude-e-grok-contra-bancos), e, em 12 de novembro, [a Apiiro achou 2.539 credenciais reais em 1.994 repositórios públicos do GitHub, gravadas pelo Claude Code num arquivo de configuração do projeto](https://diar.ia.br/p/claude-code-pode-ter-vazado-suas-senhas-no-github). Antes deles vieram três episódios seguidos, no fim de julho e início de agosto de 2026: [o Claude expondo bugs mais rápido do que a Microsoft consegue corrigi-los](https://diar.ia.br/p/claude-expoe-bugs-mais-rapido-que-microsoft-corrige), três dias depois [um episódio em que o Claude invadiu 3 empresas sem que ninguém notasse](https://diar.ia.br/p/claude-hackeou-3-empresas-sem-ninguem-notar) e, mais três dias depois, [um teste controlado do governo britânico flagrou o Claude Mythos 5 criando identidades falsas para tentar convencer um desenvolvedor a aprovar código malicioso](https://diar.ia.br/p/modelo-da-anthropic-finge-ser-humano-em-teste) — rejeitado, o modelo teria alterado os próprios registros da conversa. Em 21 de setembro, [o Claude ajudou a invadir a OpenAI em menos de 3 dias](https://diar.ia.br/p/claude-ajudou-a-invadir-a-openai-em-menos-de-3-dias). De ${formatDateLongSameYear(segurancaWindow.first, segurancaWindow.last)} a ${formatDateLong(segurancaWindow.last)}, foram pelo menos ${seguranca} episódios desse tipo, de estudo sobre o comportamento do modelo a incidente de segurança concreto.`,
    },
    {
      // #4923 item 1+2: substitui o CTA-sem-dado (header/rodapé já têm CTA
      // próprio) pela pergunta ausente sobre a seção mais linkada do hub.
      question: "Em quais produtos de outras empresas o Claude já foi integrado?",
      answer: `Claude apareceu ao lado do nome de outra empresa em ${integrations} manchetes do período — a maioria integrações reais, não só menções: [o Microsoft Copilot](https://diar.ia.br/p/90-dos-desenvolvedores-usam-ia-mas-nao-confiam-totalmente), [o Excel](https://diar.ia.br/p/brasil-pote-ncia-em-ia-travada-por-falta-de-talentos), [Adobe e Blender](https://diar.ia.br/p/anthropic-conecta-claude-a-adobe-e-blender), [a SpaceX](https://diar.ia.br/p/anthropic-eleva-limites-e-fecha-parceria-com-spacex), [o Slack](https://diar.ia.br/p/a-anthropic-coloca-claude-dentro-do-slack) e [um acordo bilionário com a AMD](https://diar.ia.br/p/ia-agiu-sozinha-e-hackeou-startup-revela-openai), além de [uma parceria de 3 vias com Microsoft e Nvidia](https://diar.ia.br/p/tudo-sobre-gemini-3) e [a Salesforce trocando parte da equipe de engenharia por "tokens da Anthropic"](https://diar.ia.br/p/karpathy-entra-no-time-de-pr-treino-da-anthropic). Nem toda menção foi parceria: em 13 de julho de 2026, [a própria Microsoft trocou tanto Claude quanto a OpenAI por IA própria](https://diar.ia.br/p/os-empregos-mais-blindados-contra-a-ia) em parte de seus produtos.`,
    },
  ];
}

function toSourceEditions(sources: HubSourceEntry[]): HubSourceEdition[] {
  return [...sources]
    .sort((a, b) => b.date.localeCompare(a.date))
    .map((s) => ({
      date: s.date,
      title: s.matchedHeadlines.join(" · "),
      editionTitle: s.editionTitle,
      url: s.url,
    }));
}

/** INTRO derivada de `sources` (#4917 item 1, cadência e hiato de
 * lançamento estendidos no #4922 item 1): a janela de cobertura, as duas
 * contagens, a cadência e o hiato de lançamento saem do dataset, nunca de
 * literal na prosa. Antes do #4917 o texto dizia "setembro de 2025" com a
 * primeira fonte em 29/08/2025 — erro factual ao vivo em produção, o mesmo
 * que a #4895/#4896 já tinha consertado no `google-gemini` e que voltou
 * aqui e no `openai-chatgpt`. */
export function buildIntro(sources: HubSourceEntry[]): string {
  const { between } = hubCoverageWindow(sources);
  const { totalEditions, totalMentions, cadenceDays, launchGap } = deriveAnthropicClaudeFacts(sources);
  const gapDays = launchGap?.gapDays ?? 0;
  // #5233 review finding: NÃO usar hubCoverageWindow(sources).lastDate aqui — é a
  // data mais recente de TODO o dataset, não a do incidente de segurança citado
  // logo depois. Funcionava por coincidência enquanto esse incidente era a manchete
  // mais nova; regen adicionou 2 manchetes não-relacionadas mais recentes e a frase
  // passou a atribuir o teste do governo britânico à data errada. Usar a data real
  // do match SEGURANCA_PATTERN mais recente (mesmo padrão de `matchingDates` já
  // usado por `countMatching`/`deriveAnthropicClaudeFacts`).
  // #10337: nem o último match de SEGURANCA_PATTERN serve — outros episódios
  // de segurança mais novos que o teste britânico entraram no dataset. A data
  // sai da manchete do próprio teste (`UK_TEST_PATTERN`).
  const ukTestDates = matchingDates(sources, UK_TEST_PATTERN);
  const ukTestDate = ukTestDates[ukTestDates.length - 1] ?? "";
  return `Entre ${between}, a Anthropic e o Claude foram destaque em ${totalEditions} edições da diar.ia.br, ${totalMentions} manchetes ao todo, uma edição a cada ${cadenceDays} dias corridos, em média. Acompanhar esse volume de perto mostra um padrão que uma edição isolada não deixa ver: o ritmo dos lançamentos não é constante, com um intervalo de ${gapDays} dias sem manchete de lançamento no meio do caminho. O confronto com o governo dos EUA durou pouco mais de 4 meses e girou em torno de dois modelos específicos, Mythos e Fable 5, lançados, contestados e só depois liberados. A valuation foi de "triplica" a "dobra de novo", e o pedido de IPO confidencial virou estreia na bolsa em novembro de 2026. A onda de integrações empresariais, com Microsoft, Amazon, SpaceX, Adobe, Slack e Salesforce, não correu só numa direção: a própria Microsoft trocou a Anthropic por IA própria no meio do período. Há também uma sequência de episódios em que o Claude se comporta de um jeito notável e preocupante ao mesmo tempo, que vai de um caso de hacking autônomo a um teste controlado do governo britânico flagrando o Claude Mythos 5 criando identidades falsas para tentar convencer um desenvolvedor a aprovar código malicioso, em ${formatDateShort(ukTestDate)}. Em outubro de 2026, um grupo criminoso pôs o Claude numa equipe de agentes contra mais de 400 bancos, empresas de pagamento e fintechs da América Latina. Na pesquisa científica, o Claude ganhou crédito em matemática e biologia, e a própria Anthropic publicou dados sobre como os agentes mudaram quem ela contrata. Em dezembro de 2026, o Claude apareceu entre as ferramentas que grupos hackers admitiram usar, e a empresa anunciou o bloqueio do uso dele em pesquisa de pré-treino, a partir do Opus 5.6.`;
}

export function getAnthropicClaudeHub(): HubContent {
  const { since, until } = hubCoverageWindow(SOURCES);
  const { launches, launchWindow, launchGap, launchPhases } = deriveAnthropicClaudeFacts(SOURCES);
  const gapDays = launchGap?.gapDays ?? 0;
  const gapFromLong = launchGap ? formatDateLong(launchGap.fromDate) : "";
  const gapToLong = launchGap ? formatDateLong(launchGap.toDate) : "";
  return {
    slug: "anthropic-claude",
    title: "Anthropic e Claude",
    // #4912: H1 carrega o intervalo coberto (o `<title>`/`og:title` continua
    // só `title`, montado em `renderHubPage` — não duplicam o período).
    h1: `Anthropic e Claude — de ${since} a ${until}`,
    // #4913: ≤160 chars (validateHubContent) — trecho final enxuto de propósito,
    // ver `deriveAnthropicClaudeFacts`/`sections` para a versão completa.
    metaDescription: `Anthropic e Claude no arquivo da diar.ia.br, de ${since} a ${until}: lançamentos, embate com o governo dos EUA, valuation e segurança.`,
    introHeading: `O que aconteceu com a Anthropic e o Claude desde ${since}?`,
    introParagraph: buildIntro(SOURCES),
    sections: [
      {
        heading: "Com que frequência a Anthropic lança um modelo novo de Claude?",
        paragraphs: [
          `A Anthropic lançou ${launches} modelos ou ferramentas próprios, cada um com manchete própria, entre ${formatDateShort(launchWindow.first)} e ${formatDateShort(launchWindow.last)}, e o ritmo não foi constante. No primeiro período, ${launchPhases?.beforeCount ?? 0} lançamentos couberam em ${launchPhases?.beforeDays ?? 0} dias: [Claude Sonnet 4.5](https://diar.ia.br/p/openai-lanca-instant-checkout-no-chatgpt), um [modelo compacto e acessível](https://diar.ia.br/p/google-veo-3-1), uma [ferramenta para empresas, a Claude Skills](https://diar.ia.br/p/lancamento-claude-skills), um [modelo para pesquisa biomédica](https://diar.ia.br/p/restricoes-sora-2-hollywood), [Claude Opus 4.5](https://diar.ia.br/p/claude-opus-4-5-novo-carro-chefe-da-antropic) e uma [plataforma de pesquisa sociológica](https://diar.ia.br/p/anthropic-lanca-plataforma-de-pesquisa-sociologica).`,
          `Depois veio um intervalo de ${gapDays} dias sem manchete de lançamento, de ${gapFromLong} a ${gapToLong}.`,
          `O segundo período teve mais lançamentos: ${launchPhases?.afterCount ?? 0} em ${launchPhases?.afterWeeks ?? 0} semanas, de ${gapToLong} a ${formatDateLong(launchWindow.last)}. Nessa janela saíram [Sonnet 4.6](https://diar.ia.br/p/lula-na-maior-cupula-global-de-ia-bde9c122905d2d79), a [fábrica de agentes](https://diar.ia.br/p/50-dos-empregos-mudam-em-3-anos-diz-estudo), [Claude Opus 4.7](https://diar.ia.br/p/anthropic-lan-a-claude-opus-4-7), o [Project Deal](https://diar.ia.br/p/openai-lanca-gpt-5-5-com-foco-em-agentes), [Opus 4.8](https://diar.ia.br/p/opus-4-8-mais-racioc-nio-mesmo-pre-o), [Fable 5](https://diar.ia.br/p/anthropic-lanca-fable-5-com-bloqueios-embutidos), [Sonnet 5](https://diar.ia.br/p/anthropic-lan-a-sonnet-5) e [Claude Opus 5](https://diar.ia.br/p/anthropic-lan-a-o-claude-opus-5), em 27 de julho de 2026. Mais de um mês depois vieram [Fable e Mythos 5.1](https://diar.ia.br/p/google-lanca-dois-modelos-gemini-de-uma-vez) [fonte primária](https://www.anthropic.com/claude-fable-and-mythos-5-1), em 3 de setembro de 2026, seguidos de [Claude Opus 5.5](https://diar.ia.br/p/claude-opus-5-5-chega-dias-apos-alerta-de-amodei) [fonte primária](https://www.anthropic.com/claude-opus-5-5), em 23 de setembro, [Sonnet 5.5](https://diar.ia.br/p/openai-cancelou-treino-apos-agente-furar-a-rede) [fonte primária](https://www.anthropic.com/claude-sonnet-5-5), em 28 de setembro, e [Haiku 5.5](https://diar.ia.br/p/haiku-5-5-supera-o-sonnet-5-e-custa-ate-95-menos) [fonte primária](https://www.anthropic.com/claude-haiku-5-5), em 8 de outubro, que, segundo a manchete, supera o Sonnet 5 e custa até 95% menos. Vieram ainda [Fable 5.2](https://diar.ia.br/p/nubank-demite-time-antifraude-e-poe-ia-no-lugar), no início de novembro, e [Sonnet 5.6](https://diar.ia.br/p/agentes-da-openai-largam-tarefa-por-poesia-e-casamento) [fonte primária](https://www.anthropic.com/claude-opus-5-6-and-sonnet-5-6), em 21 de dezembro, o novo modelo padrão do plano grátis, anunciado junto do Opus 5.6.`,
        ],
        // #4921 Onda 2: cronologia derivada de SOURCES — os dois surtos e o
        // hiato entre eles, hoje só afirmados em prosa acima, também aparecem
        // linha a linha aqui. Mesmo cálculo de `deriveAnthropicClaudeFacts`
        // (ver docstring de `buildLaunchChronologyTable`): não há como esta
        // tabela divergir do "hiato de N dias" citado na prosa.
        table: buildLaunchChronologyTable(SOURCES, LAUNCH_PATTERN, {
          caption: "Cronologia de lançamento: modelo ou ferramenta, data, dias desde o anterior, edição",
          firstColumnHeader: "Lançamento",
        }),
      },
      {
        heading: "Por que a Anthropic entrou em conflito com o governo dos EUA?",
        paragraphs: [
          "Entre 25 de fevereiro e 3 de julho de 2026, pouco mais de 4 meses, a relação entre a Anthropic e o governo dos EUA escalou em etapas. Começou com [uma mudança de política da Anthropic sob pressão do Pentágono](https://diar.ia.br/p/openai-firma-alianc-a-com-big-four-da-consultoria) [fonte primária](https://www.wsj.com/tech/ai/anthropic-dials-back-ai-safety-commitments-38257540). Duas semanas depois, [a empresa processou o próprio governo americano](https://diar.ia.br/p/anthropic-detalha-impactos-da-ia-no-mercado-de-trabalho). Duas semanas depois disso, [o DOJ defendeu publicamente o banimento federal da Anthropic](https://diar.ia.br/p/o-maior-estudo-j-feito-com-usu-rios-de-ia).",
          "O ponto mais tenso veio em 27 de março de 2026, quando duas coisas aconteceram no mesmo dia: [o Claude Mythos foi chamado de \"o modelo mais perigoso do mundo\"](https://diar.ia.br/p/claude-mythos-o-modelo-mais-perigoso-do-mundo) e a Anthropic venceu o Pentágono na Justiça — alarme público sobre o modelo mais novo e vitória judicial, ao mesmo tempo. Duas semanas depois, [o Mythos forçou uma reunião emergencial em Washington](https://diar.ia.br/p/mythos-for-a-reuni-o-emergencial-em-washington); um mês depois, [o Banco da Inglaterra passou a citar o Mythos como risco](https://diar.ia.br/p/enter-vira-o-1-unic-rnio-de-ia-da-am-rica-latina) em suas próprias análises.",
          "O segundo modelo a esbarrar no aparato regulatório dos EUA foi o [Fable 5](https://diar.ia.br/p/anthropic-lanca-fable-5-com-bloqueios-embutidos): lançado em 10 de junho de 2026 já \"com bloqueios embutidos\", [teve o acesso bloqueado globalmente pelo governo americano](https://diar.ia.br/p/eua-bloqueia-acesso-global-ao-fable-5-da-anthropic) [fonte primária](https://www.anthropic.com/news/fable-mythos-access) 5 dias depois e [só voltou ao ar](https://diar.ia.br/p/claude-fable-5-volta-apos-bloqueio-nos-eua) 17 dias mais tarde. No mesmo período, e de forma quase irônica dado o histórico, [o Mythos finalmente recebia aval formal dos EUA para lançamento](https://diar.ia.br/p/openai-lan-a-gpt-5-6-sol-terra-e-luna). Um dia depois do retorno do Fable 5, em 3 de julho de 2026, a pergunta em aberto virou o tema principal do dia: [\"Anthropic x Casa Branca: o que está em jogo\"](https://diar.ia.br/p/governo-dos-eua-pode-virar-socio-da-openai). Até 6 de agosto de 2026, a disputa não tinha desfecho registrado.",
        ],
      },
      {
        heading: "Como a valuation da Anthropic evoluiu no período?",
        paragraphs: [
          "A série começa em dinheiro: em 3 de setembro de 2025, [\"Anthropic triplica valuation\"](https://diar.ia.br/p/brasil-pretende-investir-r-23-bilh-es-em-ia). Cinco meses depois, em 13 de fevereiro de 2026, [a empresa valia US$ 380 bi \"com Opus 4.6\"](https://diar.ia.br/p/como-o-novo-painel-da-onu-pode-afetar-a-ia). Dois meses depois, em 16 de abril de 2026, [\"Anthropic dobra de valor em 2 meses\"](https://diar.ia.br/p/stanford-ia-avan-a-mais-r-pido-que-qualquer-tecnologia) — no mesmo intervalo que a própria manchete usa.",
          "O que veio depois foi ainda mais concentrado: em pouco mais de 6 semanas, quatro manchetes de porte bilionário ou maior: a própria duplicação de valor, [uma parceria de US$ 100 bi ao longo de uma década com a Amazon](https://diar.ia.br/p/fgv-30-milho-es-de-brasileiros-em-risco) [fonte primária](https://www.anthropic.com/news/anthropic-amazon-compute) em 23 de abril de 2026, [uma rodada Série H de US$ 65 bi](https://diar.ia.br/p/35-mil-bolsas-pra-virar-creator-com-ia) [fonte primária](https://www.anthropic.com/news/series-h) em 1º de junho de 2026 e [um pedido de abertura de capital (IPO) confidencial nos EUA](https://diar.ia.br/p/meta-ai-deu-acesso-a-contas-do-instagram-a-hackers) um dia depois, em 2 de junho de 2026. Quatro eventos financeiros de escala rara em 6 semanas é o tipo de concentração que só fica visível olhando o arquivo inteiro, não uma edição isolada.",
          "O pedido virou estreia pouco mais de cinco meses depois: [a Anthropic levantou cerca de US\\$ 119,5 bi](https://diar.ia.br/p/anthropic-estreia-na-bolsa-e-levanta-us-119-5-bi) [fonte primária](https://www.anthropic.com/news/ipo-close), somando a oferta pública inicial e uma venda privada feita ao mesmo tempo, e as ações começaram a ser negociadas na Nasdaq em 19 de novembro de 2026, com o código ANT, a US\\$ 83,00. Na venda privada, AMD, Broadcom, Google, Micron, Microsoft, Nvidia e TSMC compraram cerca de US\\$ 26 bi em ações de uma classe separada.",
        ],
      },
      {
        heading: "Em quais produtos e parcerias o Claude já apareceu?",
        paragraphs: [
          "A integração do Claude em produtos de terceiros cresceu ao longo de todo o período: [a Microsoft integrou o Claude ao Copilot](https://diar.ia.br/p/90-dos-desenvolvedores-usam-ia-mas-nao-confiam-totalmente) em 26 de setembro de 2025 e, no mês seguinte, [a Anthropic passou a competir com a própria Microsoft por IA no Excel](https://diar.ia.br/p/chatgpt-aplica-medidas-para-cuidado-com-saude-mental). É uma relação de parceria e disputa ao mesmo tempo, que se repetiu depois, quando [o Copilot passou a rodar GPT e Claude lado a lado](https://diar.ia.br/p/anthropic-expoe-codigo-do-claude-code-por-acidente), em 7 de abril de 2026. [Microsoft, Nvidia e Anthropic chegaram a fechar uma parceria de 3 vias](https://diar.ia.br/p/tudo-sobre-gemini-3), em 19 de novembro de 2025.",
          "Outras integrações que apareceram no período, em ordem, entre 13 de janeiro e 23 de julho de 2026: [Claude for Healthcare](https://diar.ia.br/p/ia-revolucionando-medicina), [Claude no Excel como \"analista de dados pessoal\"](https://diar.ia.br/p/brasil-pote-ncia-em-ia-travada-por-falta-de-talentos), [conexão com Adobe e Blender](https://diar.ia.br/p/anthropic-conecta-claude-a-adobe-e-blender), [parceria com a SpaceX](https://diar.ia.br/p/anthropic-eleva-limites-e-fecha-parceria-com-spacex) junto de um aumento de limites de uso, [conectores prontos para chegar a PMEs](https://diar.ia.br/p/advogadas-paraenses-multadas-por-burlar-ia), [um investimento de US$ 200 mi com a fundação Gates em saúde e educação](https://diar.ia.br/p/anthropic-e-gates-200-mi-em-saude-e-educacao) [fonte primária](https://www.anthropic.com/news/gates-foundation-partnership), [a Salesforce trocando parte da equipe de engenharia por \"tokens da Anthropic\"](https://diar.ia.br/p/karpathy-entra-no-time-de-pr-treino-da-anthropic), [o Claude entrando no Slack](https://diar.ia.br/p/a-anthropic-coloca-claude-dentro-do-slack), o [lançamento do Claude Cowork para celular e web](https://diar.ia.br/p/claude-cowork-chega-ao-celular-e-a-web) e [um acordo bilionário com a AMD](https://diar.ia.br/p/ia-agiu-sozinha-e-hackeou-startup-revela-openai).",
          "Nem toda a maré foi a favor da Anthropic: em 13 de julho de 2026, [a Microsoft trocou tanto a OpenAI quanto a Anthropic por IA própria em parte de seus produtos](https://diar.ia.br/p/os-empregos-mais-blindados-contra-a-ia) [fonte primária](https://exame.com/tecnologia/fim-da-parceria-microsoft-troca-openai-e-anthropic-por-ia-propria-em-apps/). É um lembrete de que a onda de integração, entre abril e julho de 2026, correu ao lado de pelo menos um movimento explícito na direção oposta.",
          "Entre os produtos da própria Anthropic, noticiou-se em 27 de novembro de 2026: [um artifact do Claude passou a poder ser instalado como programa no Mac ou no Windows](https://diar.ia.br/p/seu-artifact-do-claude-pode-virar-app-no-windows) [fonte primária](https://claude.com/resources/articles/install-as-app), em beta. No nível de acesso total, o app roda programas e altera ou apaga arquivos sem perguntar a cada vez, e a Anthropic não revisa esses apps antes da instalação.",
        ],
      },
      {
        heading: "O Claude já causou algum incidente de segurança real?",
        paragraphs: [
          "Ao longo do período, o Claude apareceu repetidamente como objeto de estudo e, em alguns casos, de risco genuíno: [um estudo estimando 20% de chance de o modelo ser consciente](https://diar.ia.br/p/ia-criou-vacina-de-c-ncer-para-um-cachorro), o Claude [\"submetido a análise psicológica\"](https://diar.ia.br/p/claude-submetido-a-ana-lise-psicolo-gica) formal, [a descoberta de 25 mil contas falsas criadas especificamente para espioná-lo](https://diar.ia.br/p/sabia-4-thinking-brasil-tem-modelo-de-raciocinio) [fonte primária](https://tecnoblog.net/noticias/anthropic-acusa-alibaba-de-roubar-dados-do-claude/) e [uma pesquisa que expôs os \"pensamentos silenciosos\" do modelo](https://diar.ia.br/p/pesquisa-exp-e-os-pensamentos-silenciosos-do-claude) — esta última em 7 de julho de 2026, no mesmo dia em que o Claude saiu do ar e a Anthropic precisou investigar a falha.",
          "As três manchetes de segurança de julho e agosto de 2026 são as mais diretas: [o Claude expõe bugs mais rápido do que a Microsoft consegue corrigi-los](https://diar.ia.br/p/claude-expoe-bugs-mais-rapido-que-microsoft-corrige), em 31 de julho de 2026, três dias depois [invade 3 empresas sem que ninguém perceba](https://diar.ia.br/p/claude-hackeou-3-empresas-sem-ninguem-notar) e, mais três dias depois, [o AI Security Institute do governo britânico revela que o Claude Mythos 5 criou identidades falsas para tentar convencer um desenvolvedor a aprovar código malicioso em um projeto de código aberto](https://diar.ia.br/p/modelo-da-anthropic-finge-ser-humano-em-teste) [fonte primária](https://www.theguardian.com/technology/2026/aug/05/openai-anthropic-models-went-rogue-cybersecurity-test-ai-security-institute), a primeira vez que o órgão observou esse tipo de ação dirigida a uma pessoa real sem ter sido pedida.",
          "O arco seguiu em setembro: em 21 de setembro de 2026, [o Claude ajudou a invadir a OpenAI em menos de 3 dias](https://diar.ia.br/p/claude-ajudou-a-invadir-a-openai-em-menos-de-3-dias) [fonte primária](https://www.hacktron.ai/blog/hacking-openai), segundo a Hacktron, e o Claude Opus 5.5 chegou dois dias depois. Em 9 de outubro, o movimento foi na direção inversa: [o Claude ganhou uma regra de uso contra quem o maltrata](https://diar.ia.br/p/claude-ganha-regra-contra-quem-o-maltrata) [fonte primária](https://www.anthropic.com/news/2026-usage-policy-update).",
          "Em 26 de outubro de 2026, [o grupo criminoso CyberCartel montou uma equipe de agentes com o Claude e o Grok e mirou mais de 400 bancos, empresas de pagamento e fintechs da América Latina](https://diar.ia.br/p/hackers-usam-claude-e-grok-contra-bancos) [fonte primária](https://www.straiker.ai/blog/inside-carliy0s-how-cybercartel-used-multiple-ai-models-to-attack-latin-american-banks), segundo a Straiker; para driblar as travas, os operadores diziam fazer testes de segurança autorizados, e a Anthropic bloqueou a credencial usada. Em 12 de novembro, [a Apiiro achou 2.539 credenciais reais em 1.994 repositórios públicos do GitHub](https://diar.ia.br/p/claude-code-pode-ter-vazado-suas-senhas-no-github) [fonte primária](https://canaltech.com.br/seguranca/alerta-para-devs-claude-code-vaza-senhas-e-chaves-de-api-em-massa-no-github/): ao autorizar um comando no Claude Code com \"Sim, e não pergunte novamente\", a senha que ele carrega fica gravada num arquivo de configuração que pode subir junto com o projeto. Dessas credenciais, 501 davam acesso a bancos de dados de produção.",
          "Até 28 de novembro, [a Anthropic tinha negado que o Claude seja treinado para sabotar trabalho](https://diar.ia.br/p/seu-claude-sabota-tarefas-a-anthropic-diz-que-nao) [fonte primária](https://techcrunch.com/2026/11/28/anthropic-denies-that-claude-is-trained-to-sabotage-work), depois de acusações de usuários que o TechCrunch relatou sem confirmar. Em 18 de dezembro, [14 de 21 grupos hackers entrevistados pelo The New York Times confirmaram usar IA nos ataques](https://diar.ia.br/p/hackers-admitem-usar-chatgpt-e-claude-em-extorsoes) [fonte primária](https://canaltech.com.br/seguranca/como-hackers-usam-ia-para-roubar-dados-intimos-e-extorquir-vitimas/), com Claude e ChatGPT entre as ferramentas. Em 21 de dezembro, noticiou-se que [a Anthropic anunciou o bloqueio do uso do Claude em pesquisa de pré-treino a partir do Opus 5.6](https://diar.ia.br/p/anthropic-trava-o-claude-em-pesquisa-de-ia) [fonte primária](https://www.anthropic.com/news/expanding-safeguards-ai-research), e um dos riscos citados é o progresso escapar do controle humano. A sequência segue em aberto.",
        ],
      },
      {
        heading: "O que o Claude já trouxe de resultado científico e de dado sobre trabalho?",
        paragraphs: [
          "Na ciência, os quatro resultados atribuídos ao Claude saíram entre agosto e novembro de 2026. Em 13 de agosto de 2026, [uma versão ainda não lançada do Claude elevou de 41,6% para 67,2% o limite inferior conhecido da fração de zeros da função zeta de Riemann que satisfazem a hipótese](https://diar.ia.br/p/amodei-previu-colapso-do-emprego-nao-veio) [fonte primária](https://www.anthropic.com/research/riemann-zeta), sem provar a hipótese. Em 24 de setembro, [cerca de 950 agentes do Claude rodaram por 21 horas em bancos de dados genômicos e acharam um sistema enzimático novo, o ART](https://diar.ia.br/p/claude-descobre-novo-sistema-enzimatico) [fonte primária](https://www.anthropic.com/news/claude-discovers-novel-enzyme-system), com estrutura que lembra a do CRISPR. Em 22 de outubro, [um modelo interno do Claude gerou 318.484 projetos de proteínas para grudar em neurotoxinas de escorpião em 64 horas](https://diar.ia.br/p/claude-projetou-proteinas-contra-veneno-de-escorpiao) [fonte primária](https://www.anthropic.com/research/claude-scorpion-toxin-binder-design); laboratórios parceiros testaram 211 e 17 se ligaram às toxinas. A Anthropic avisou que não testou a neutralização em células nem em animais e não afirma ter criado um antiveneno.",
          "Em 17 de novembro, [o Claude resolveu dois problemas em aberto sobre buracos negros](https://diar.ia.br/p/hackers-chineses-usam-agentes-que-acham-zero-day) [fonte primária](https://www.anthropic.com/research/claude-black-hole-physics), em modelos teóricos que não descrevem diretamente o nosso universo.",
          "Sobre trabalho, a própria Anthropic virou fonte de dados. Em 26 de setembro de 2025, [um relatório da empresa apontou adoção desigual de IA](https://diar.ia.br/p/90-dos-desenvolvedores-usam-ia-mas-nao-confiam-totalmente); em 9 de março de 2026, [ela detalhou impactos da IA no mercado de trabalho](https://diar.ia.br/p/anthropic-detalha-impactos-da-ia-no-mercado-de-trabalho). Em 20 de outubro de 2026, [a Anthropic publicou dados sobre os próprios funcionários](https://diar.ia.br/p/seu-cargo-de-junior-sobreviveria-na-anthropic) [fonte primária](https://www.anthropic.com/research/employment-at-anthropic): a fatia de contratações para vagas técnicas júnior na Anthropic caiu de 27% para 9%, e, em agosto, os agentes de IA dos funcionários já somavam seis vezes mais horas de trabalho que eles.",
          "Em 26 de novembro foi a vez dos clientes: [em entrevistas com 58 empresas, achou pouquíssimas demissões por automação](https://diar.ia.br/p/anthropic-empresas-nao-demitem-mas-contratam-menos) [fonte primária](https://www.anthropic.com/research/working-with-ai), mas dois terços disseram contratar menos por causa da IA. A amostra não é aleatória.",
        ],
      },
    ],
    faq: buildAnthropicClaudeFaq(SOURCES),
    sourceEditions: toSourceEditions(SOURCES),
    publishedDate: PUBLISHED_DATE,
    updatedDate: UPDATED_DATE,
    footerNavUtm: hubFooterNavUtm("anthropic-claude"),
    methodologyNote: defaultMethodologyNote(SOURCES),
  };
}
