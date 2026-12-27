/**
 * mercado-trabalho.ts (#4558, 6º hub temático publicado)
 *
 * ⚠️ EDITOU ESTE ARQUIVO? Rode antes de commitar:
 *   npx tsx scripts/build-hub-page.ts --hub mercado-trabalho
 * Sem isso, `workers/arquivo/src/hubs/mercado-trabalho.generated.ts` fica
 * defasado e `test/hub-page-drift.test.ts` quebra o CI (mesmo aviso que já
 * mordeu os 5 hubs anteriores — ver docstring de `anthropic-claude.ts`).
 *
 * Conteúdo editorial do 2º hub TEMÁTICO transversal — `brasil-regulacao` foi
 * o 1º; os 4 anteriores (`anthropic-claude`, `openai-chatgpt`,
 * `google-gemini`, `meta-ai`) são hubs de EMPRESA. Este cobre o impacto da
 * IA no mercado de trabalho: demissão/corte de equipe atribuído a IA,
 * estudos sobre exposição de emprego à automação, mudança de critério de
 * contratação e o que aconteceu com o primeiro degrau da carreira e a carga
 * de trabalho de quem já está empregado. Mesmo critério de qualidade
 * não-negociável da issue #4558: "cada hub precisa carregar uma leitura que
 * só existe porque alguém acompanhou o tema por meses. Hub que reempacota
 * manchete sem síntese própria é conteúdo fino — não ganha citação e ainda
 * arrasta o domínio."
 *
 * **Por que "mercado-trabalho" e não "empregos" ou "trabalho" genérico** —
 * ver o comentário completo da entrada em
 * `scripts/generate-hub-sources.ts::HUB_KEYWORD_PATTERNS`: o pattern exclui
 * de propósito as formas verbais de "trabalhar" (casavam "Comet consegue
 * TRABALHAR em diversas abas", recurso de navegador) e a 3ª pessoa do
 * singular de "cortar" (casava "DeepSeek CORTA 75% do preço da API", corte
 * de preço, não de emprego).
 *
 * **Overlap deliberado com hubs de EMPRESA.** Várias manchetes daqui também
 * aparecem em `meta-ai.ts` (ex: "Meta demite 8 mil para dobrar em IA") — é
 * o mesmo fato, relevante a dois painéis temáticos diferentes (issue #4558:
 * "um hub pode aparecer em mais de um tema"), não sobre-casamento.
 *
 * **Verificação de fonte primária feita manchete a manchete (achado do
 * #5056, aplicado aqui desde o início).** `generate-hub-sources.ts` resolve
 * `primarySourceUrls` por heurística (âncora de texto idêntico, ou rótulo
 * "Aprofunde"/"Saiba mais" na janela até a próxima manchete) — nem sempre
 * acerta quando a manchete-alvo não tem link próprio no HTML cacheado. Antes
 * de escrever qualquer `[fonte primária](url)` abaixo, cada URL resolvida
 * foi conferida contra o texto-âncora real do `<a>` no HTML da edição
 * (`content.free.web`); 5 das 36 URLs resolvidas automaticamente pegaram o
 * texto-âncora genérico "Aprofunde"/"Saiba mais" de um link ADJACENTE, não
 * da manchete em questão (ex: a URL resolvida para "Salesforce demite quase
 * 50% de atendentes" era, na verdade, o link da matéria sobre o Plano
 * Brasileiro de IA, algumas linhas abaixo na mesma edição). Essas 5 manchetes
 * — "Salesforce demite quase 50% de atendentes", "Após demitir 60% dos
 * funcionários...", "Expectativas de impacto de IA no trabalho em 2026",
 * "OpenAI Frontier: IA que vira colega de trabalho" e "Quando a IA é usada
 * como desculpa para cortar empregos" — aparecem abaixo SEM link de fonte
 * primária, só o link interno pra edição da diar.ia.br.
 *
 * **Fonte é a cobertura da diária, não fato-checado contra as empresas/
 * institutos reais** — este módulo sintetiza o que a diar.ia.br noticiou
 * sobre o tema, no vocabulário que a própria diária usou. Não é o papel
 * deste hub verificar a alegação original de cada manchete — isso já
 * aconteceu (ou não) na pesquisa/gate de Stage 1 de cada edição. Exceção
 * pontual registrada: o corpo da edição de 12/06/2026 identifica Dario
 * Amodei como "CEO da DeepMind" — um erro de atribuição da própria edição
 * (Amodei é CEO da Anthropic, fato bem estabelecido e já usado
 * corretamente em `anthropic-claude.ts`). A prosa abaixo usa "Anthropic",
 * não repete o erro.
 *
 * Regenerar depois de qualquer `beehiiv-sync.ts` novo:
 *   npx tsx scripts/generate-hub-sources.ts --hub mercado-trabalho
 *   npx tsx scripts/build-hub-page.ts --hub mercado-trabalho
 */
import type { GeoFaqItem } from "../shared/geo-faq.ts";
import {
  hubCoverageWindow,
  hubTotals,
  hubMentionCadenceDays,
  countMatching,
  formatDateShort,
  defaultMethodologyNote,
  buildLaunchChronologyTable,
  type HubContent,
  type HubSourceEdition,
} from "../shared/hub-page.ts";
import { hubFooterNavUtm } from "../shared/utm-registry.ts";
import sourcesRaw from "./mercado-trabalho-sources.generated.json" with { type: "json" };
import type { HubSourceEntry } from "../hub-sources.ts";

const SOURCES = sourcesRaw as HubSourceEntry[];

/** `YYYY-MM-DD` estático — dia em que a página nasceu. Ver nota de
 * `hub-page.ts` sobre por que não pode ser `new Date()`, e sobre por que é
 * campo SEPARADO de `UPDATED_DATE` (#4911). */
const PUBLISHED_DATE = "2026-08-12";

/** `YYYY-MM-DD` estático — dia em que o CORPO (síntese abaixo) foi revisado
 * por último. Bump manual quando a prosa for reescrita de forma
 * substancial — nunca cosmético. Nasce igual a `PUBLISHED_DATE` (hub recém-
 * criado, nunca revisado ainda). */
// 2026-08-18 (#5631/#5628): reflow de parágrafo/data absoluta, limpeza de
// ponteiro sem "seção". Bump por mudança de CORPO, não por fonte nova.
//
// 2026-08-27 (#6274): `generate-hub-sources.ts --all` trouxe 3 fontes novas
// (20, 24 e 26/08/2026). Nenhuma abriu seção nova — as 3 são mais cobertura
// de arcos já narrados:
//  - 20/08 "Promessa de menos trabalho esbarra em 90h": continuação do
//    debate dados-vs-pânico de `sections[4]` ("A narrativa do apocalipse do
//    emprego se sustenta, ou os dados a contrariam?") — mais um dado que
//    contraria a promessa de menos carga de trabalho.
//  - 24/08 "O estudo que fura o hype do uso no trabalho": mesmo debate de
//    `sections[4]`, mesmo padrão já citado ali (MIT Technology Review
//    Brasil "separando dado de pânico") — mais um estudo cético, mesmo
//    ângulo.
//  - 26/08 "Empresas recontratam quem demitiu por IA": MESMO fato já
//    narrado no FAQ ("Que caso mostra uma empresa recuando de uma decisão
//    de automação?", caso Ford) — recontratação após demissão por IA já é
//    o tema dessa pergunta, casa `CONTRATACAO_PATTERN` ("recontrat").
// Bump por fonte nova, não por reescrita de corpo.
//
// 2026-09-02 (#7102): 2 edições novas (28/08 e 01/09/2026), e este é o
// primeiro bump deste hub em que a prosa MUDOU de fato — as duas notas
// acima foram "fonte nova sem reescrita", esta não é:
//  - 28/08 "Tem 22 a 25 anos? A IA já pode afetar seu emprego" (estudo de
//    Stanford): entrou em `sections[3]` com parágrafo próprio. Não é "mais
//    cobertura do mesmo arco" — é a evidência QUANTIFICADA da tese que a
//    seção vinha sustentando por relato e projeção ("a IA esvaziando o
//    primeiro degrau da carreira"), e é posterior ao que a seção tratava
//    como fechamento do arco. Deixar de fora seria manter a seção fechada
//    justo no dado que a confirma.
//  - 01/09 "Gates propõe empregos só para humanos": entrou em `sections[4]`
//    como parágrafo de fechamento. NÃO abriu seção própria, apesar de
//    mudar a pergunta (de "quantos empregos a IA tira" pra "quais a
//    sociedade decide proteger") — é 1 ensaio de 1 pessoa, sem meses de
//    cobertura atrás, mesmo critério conservador das notas acima. Foi pra
//    `sections[4]` porque lá já mora a família de RESPOSTA DE POLÍTICA ao
//    deslocamento (Amodei defendendo redistribuição de renda); taxar token
//    e reservar ocupação é o mesmo registro, não um tema novo.
// Nenhum número derivado muda: nenhuma das 2 bate `DEMISSOES_PATTERN` nem
// `CONTRATACAO_PATTERN`.
// #17124: ajustes de precisão conferidos nas fontes em 26/12.
// #17141: três frases restritas ao que a fonte sustenta.
const UPDATED_DATE = "2026-12-27";

/** `matchedHeadlines` vem em NFD — ver a nota completa em `countMatching`,
 * em `scripts/lib/shared/hub-page.ts` (motor único reusado pelos 6 hubs). */
// Exclui "nota de corte" (vestibular), "empresas não demitem" e a projeção do
// Future of Jobs: nenhuma das três registra demissão ou corte.
const DEMISSOES_PATTERN = /^(?!.*(nota de corte|n[aã]o demitem|future of jobs)).*(demit|demiss|cort(ar|am|e|es|ando)|corta 10% da equipe)/i;
const CONTRATACAO_PATTERN = /contrat/i;

/**
 * Fatos derivados de `sources` — objeto único que `buildIntro` e
 * `buildMercadoTrabalhoFaq` consomem, nunca recalculado em paralelo (mesma
 * disciplina de `deriveBrasilRegulacaoFacts`).
 */
function deriveMercadoTrabalhoFacts(sources: HubSourceEntry[]) {
  const { totalEditions, totalMentions } = hubTotals(sources);
  const { firstDate: oldest, lastDate: newest } = hubCoverageWindow(sources);
  const cadenceDays = hubMentionCadenceDays(sources);
  const demissoes = countMatching(sources, DEMISSOES_PATTERN);
  const contratacao = countMatching(sources, CONTRATACAO_PATTERN);
  return { totalEditions, totalMentions, oldest, newest, cadenceDays, demissoes, contratacao };
}

/**
 * Monta o FAQ (issue #4558 item 3/6: 6-10 perguntas, números reais). Pure —
 * testável sem IO, opera inteiramente sobre o `sources` recebido (nunca lê
 * `SOURCES` do módulo direto — mesma disciplina dos 5 hubs anteriores).
 *
 * As perguntas abaixo não repetem o texto literal do H2 de nenhuma
 * `section` — onde o tema já tem seção de síntese, a pergunta do FAQ pega
 * um ângulo mais estreito (estatística rápida, recorte específico) e aponta
 * de volta pra seção pro relato completo.
 */
export function buildMercadoTrabalhoFaq(sources: HubSourceEntry[]): GeoFaqItem[] {
  const { totalEditions, totalMentions, oldest, newest, cadenceDays, demissoes, contratacao } =
    deriveMercadoTrabalhoFacts(sources);

  return [
    {
      question: "Com que frequência o mercado de trabalho aparece como destaque da cobertura de IA?",
      answer: `Entre ${formatDateShort(oldest ?? "")} e ${formatDateShort(newest ?? "")}, o tema apareceu como destaque em ${totalEditions} edições da diar.ia.br, somando ${totalMentions} manchetes. Em média, uma edição a cada ${cadenceDays} dias corridos.`,
    },
    {
      question: "Quantas vezes houve registro de demissão ou corte de equipe ligado à IA?",
      answer: `${demissoes} manchetes diferentes, incluindo anúncios, planos, pesquisas e contestações sobre corte de pessoal. Entre elas estão os [600 funcionários da divisão de IA da Meta](https://diar.ia.br/p/microsoft-edge-agora-concorre-com-comet-e-atlas) em outubro de 2025, o [1/3 da equipe do BuzzFeed](https://diar.ia.br/p/claude-hackeou-3-empresas-sem-ninguem-notar) em agosto de 2026, [a SAP avaliando cortar pelo menos 10 mil vagas](https://diar.ia.br/p/seu-claude-sabota-tarefas-a-anthropic-diz-que-nao) em novembro, e a contagem, noticiada em março de 2026, de que [mais de 9 mil demissões de tecnologia foram atribuídas à IA](https://diar.ia.br/p/copilot-e-gemini-chegam-juntos-coincid-ncia).`,
    },
    {
      question: "O que os grandes estudos dizem sobre quantos empregos estão em risco?",
      answer:
        '[A Boston Consulting Group estimou que entre 50% e 55% dos empregos nos EUA vão sofrer transformação significativa em três anos](https://diar.ia.br/p/50-dos-empregos-mudam-em-3-anos-diz-estudo), com 10% a 15% completamente substituídos em cinco.',
    },
    {
      question: "A IA já mudou como as empresas contratam gente?",
      answer: `Sim, o tema aparece em ${contratacao} manchetes diferentes: [uma reportagem da Exame descreveu como áreas de RH usam IA para contratar, monitorar e até demitir](https://diar.ia.br/p/rh-usa-automa-o-para-contratar-e-demitir), [a Nubank passou a exigir "mentalidade de IA" de quem contrata](https://diar.ia.br/p/gemini-3-5-flash-agora-controla-seu-computador), e [um estudo mostrou que modelos superam humanos em viés de seleção de candidato](https://diar.ia.br/p/anthropic-lan-a-o-claude-opus-5).`,
    },
    {
      question: "O emprego de entrada é mesmo o mais vulnerável à automação?",
      answer:
        '[Uma reportagem descreveu a IA esvaziando o primeiro degrau da carreira](https://diar.ia.br/p/openai-lanca-gpt-live-para-voz-natural): o primeiro degrau se enfraquece quando empresas usam a tecnologia para substituir tarefas juniores [fonte primária](https://mittechreview.com.br/ia-prejudica-inicio-da-carreira-jovens-profissionais/).',
    },
    {
      question: "Os dados confirmam a narrativa do apocalipse do emprego, ou a contrariam?",
      answer:
        '[Um levantamento da Ramp e da Revelio Labs, noticiado pelo TechCrunch, mediu crescimento de 10,2% no quadro de empresas que adotam IA de forma intensa](https://diar.ia.br/p/claude-fable-5-volta-apos-bloqueio-nos-eua) [fonte primária](https://techcrunch.com/2026/06/29/the-ai-jobs-debate-just-got-messier/), sinal contrário ao discurso de corte generalizado de vaga, mas a amostra pende para empresas de tecnologia, e os próprios autores dizem que o estudo não mostra que a IA cria empregos em toda parte. [Um mês antes, a MIT Technology Review Brasil já tinha separado o que é dado do que é pânico](https://diar.ia.br/p/empregos-e-automa-o-p-nico-vs-dados): a IA tira tarefas dentro de uma função, não a função inteira, e a velocidade real da disrupção segue abaixo do alarme público.',
    },
    {
      question: "Que caso mostra uma empresa recuando de uma decisão de automação?",
      answer:
        "[A Ford contratou cerca de 350 inspetores de qualidade veteranos, muitos deles ex-funcionários, depois que as ferramentas automatizadas não deram conta do padrão de inspeção humana](https://diar.ia.br/p/anthropic-lan-a-sonnet-5) — o caso mais concreto do período de automação revertida por resultado abaixo do esperado.",
    },
    {
      question: "O que a Justiça já decidiu sobre demissão por substituição direta de IA?",
      answer:
        "[Um tribunal de Hangzhou, na China, condenou uma empresa a indenizar um supervisor de qualidade demitido e substituído por um modelo de linguagem](https://diar.ia.br/p/advogadas-paraenses-multadas-por-burlar-ia) [fonte primária](https://www.sixthtone.com/news/1018530). A empresa alegou que a IA podia assumir o trabalho, e a corte entendeu que a rescisão foi ilegal.",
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

/** INTRO derivada de `sources` — a janela de cobertura, as duas contagens e
 * a cadência saem do dataset, nunca de literal na prosa (mesma disciplina de
 * `buildIntro` nos 5 hubs anteriores). Array de 2 elementos (#5259) — o
 * orçamento de ~250 palavras não cabe no teto de 160 por parágrafo
 * (`HUB_MAX_PARAGRAPH_WORDS`) numa unidade só; quebra no ponto natural entre
 * "o que aconteceu" (demissões) e "o que os estudos/empresas dizem". */
function buildIntro(sources: HubSourceEntry[]): [string, string] {
  const { between } = hubCoverageWindow(sources);
  const { totalEditions, totalMentions, cadenceDays, demissoes } = deriveMercadoTrabalhoFacts(sources);
  return [
    `Entre ${between}, o impacto da IA sobre emprego e carreira apareceu como destaque em ${totalEditions} edições da diar.ia.br, ${totalMentions} manchetes ao todo, uma edição a cada ${cadenceDays} dias corridos, em média. ${demissoes} dessas manchetes tratam de demissão ou corte de equipe ligado à IA — entre elas, 600 funcionários da própria divisão de IA da Meta, em outubro de 2025, mais de 9 mil demissões de tecnologia atribuídas à IA, em contagem noticiada em março de 2026, e, em março, o estudo de um corte de 20% ou mais do quadro da Meta.`,
    `Do lado dos estudos de longo prazo, o FMI tratou o tema como problema de política pública, e a Boston Consulting Group estimou que entre 50% e 55% dos empregos nos EUA vão mudar de forma significativa em três anos. A contratação também mudou de critério: áreas de RH usam IA para contratar, monitorar e até demitir, a Nubank passou a exigir "mentalidade de IA" de quem contrata, e um estudo mostrou que modelos superam humanos em viés de seleção. Nem toda a narrativa aponta na mesma direção — um levantamento da Ramp e da Revelio Labs mediu crescimento de quadro em empresas que adotam IA de forma intensa, e a Ford trouxe veteranos, muitos deles ex-funcionários, depois que a automação falhou em inspeções de qualidade.`,
  ];
}

export function getMercadoTrabalhoHub(): HubContent {
  const { since, until } = hubCoverageWindow(SOURCES);
  return {
    slug: "mercado-trabalho",
    title: "Mercado de trabalho e IA",
    // H1 carrega o intervalo coberto (o `<title>`/`og:title` continua só
    // `title`, montado em `renderHubPage` — não duplicam o período).
    h1: `Mercado de trabalho e IA — de ${since} a ${until}`,
    // ≤160 chars (validateHubContent) — trecho final enxuto de propósito.
    metaDescription: `Mercado de trabalho e IA no arquivo da diar.ia.br, de ${since} a ${until}: demissões atribuídas à IA, risco de emprego e mudança na contratação.`,
    introHeading: `O que aconteceu com o mercado de trabalho e a IA desde ${since}?`,
    introParagraph: buildIntro(SOURCES),
    sections: [
      {
        heading: "Que demissões ligadas à IA a cobertura registrou, e em que ritmo elas vieram?",
        paragraphs: [
          'O primeiro corte do período veio em 3 de setembro de 2025, com uma menção rápida: [a Salesforce demitiu cerca de 44% dos atendentes](https://diar.ia.br/p/brasil-pretende-investir-r-23-bilh-es-em-ia), de 9 mil para cerca de 5 mil pessoas. Em 24 de outubro de 2025, [a Meta confirmou a demissão de cerca de 600 funcionários da sua unidade de IA](https://diar.ia.br/p/microsoft-edge-agora-concorre-com-comet-e-atlas), atribuída a uma reestruturação para eliminar "inchaço organizacional". O TBD Labs, time de elite recém-formado, ficou de fora do corte.',
          'Em 10 de março de 2026, a edição registrou [cerca de 45 mil cortes em tecnologia nos dois primeiros meses de 2026 e mais de 9 mil demissões do setor atribuídas à IA](https://diar.ia.br/p/copilot-e-gemini-chegam-juntos-coincid-ncia) [fonte primária](https://opentools.ai/news/2026-tech-layoffs-hit-45000-in-march-ai-and-automation-take-the-lead); a fonte não deixa claro se a segunda conta cobre os mesmos dois meses. Três dias depois, [a Atlassian cortou 10% da equipe para financiar investimento em IA](https://diar.ia.br/p/ia-guia-ataques-dos-eua-no-ira); em 16 de março, [a Meta passou a estudar um corte de 20% ou mais dos seus cerca de 79 mil funcionários](https://diar.ia.br/p/ia-escreveu-ao-pesquisador-que-estuda-ias-conscientes), pelo mesmo motivo. Em fevereiro, a Block cortou quase metade da equipe, e o CEO Jack Dorsey citou a IA; em janeiro, a Amazon anunciara cerca de 16 mil cortes [Reuters, matéria sobre a Meta](https://www.cnbc.com/2026/03/14/meta-planning-sweeping-layoffs-as-ai-costs-mount-reuters.html).',
          'Em 10 de abril de 2026, [uma análise da RationalFX publicada pelo Nikkei Asia atribuiu à automação por IA quase metade das 80 mil demissões do setor de tecnologia no primeiro trimestre de 2026](https://diar.ia.br/p/mythos-for-a-reuni-o-emergencial-em-washington) — cerca de 38 mil vagas, concentradas em desenvolvimento de software básico, análise de dados e suporte técnico. Em 14 de maio veio o primeiro caso de responsabilização judicial da nossa cobertura: [um tribunal de Hangzhou condenou uma empresa a indenizar um supervisor de qualidade demitido e substituído por um modelo de linguagem](https://diar.ia.br/p/advogadas-paraenses-multadas-por-burlar-ia) [fonte primária](https://www.sixthtone.com/news/1018530): a empresa alegou que a IA podia assumir o trabalho, e a Justiça considerou a rescisão ilegal.',
          'Em 21 de maio de 2026, [a Meta demitiu 8 mil pessoas "para dobrar em IA"](https://diar.ia.br/p/google-lan-a-gemini-omni-no-google-i-o), corte e expansão andando juntos. Oito dias depois, [uma pesquisa global mediu que 99% dos CEOs já contam com corte de equipe como parte do planejamento](https://diar.ia.br/p/opus-4-8-mais-racioc-nio-mesmo-pre-o), com tarefas administrativas repetitivas como o alvo mais citado. Em 16 de julho, [a Meta foi acusada de usar IA para escolher e demitir funcionários doentes](https://diar.ia.br/p/ibm-admite-atraso-em-ia-e-acao-despenca-25). Em 3 de agosto, [o BuzzFeed demitiu 1/3 da equipe depois de uma aposta em IA que não sustentou a receita esperada](https://diar.ia.br/p/claude-hackeou-3-empresas-sem-ninguem-notar).',
          'Em 11 de novembro, veio a manchete [Nubank demite time antifraude e põe IA no lugar](https://diar.ia.br/p/nubank-demite-time-antifraude-e-poe-ia-no-lugar) [fonte primária](https://finsidersbrasil.com.br/noticias-sobre-fintechs/nubank-demite-equipe-que-cacava-golpistas-e-coloca-a-ia-no-lugar/); o banco confirmou demissões numa reestruturação, sem informar quantas nem dizer que a IA substituiu os cargos. Em 30 de novembro, foi a vez de [a SAP avaliar o corte de pelo menos 10 mil vagas](https://diar.ia.br/p/seu-claude-sabota-tarefas-a-anthropic-diz-que-nao) [fonte primária](https://www.cnbc.com/2026/11/27/sap-job-cuts-ai-restructuring.html), segundo a Bloomberg; a empresa disse que nenhuma decisão foi tomada.',
        ],
        // #5260: cronologia derivada de SOURCES — o arco de demissões, já
        // narrado em prosa acima, também aparece linha a linha aqui (mesma
        // mecânica de `anthropic-claude.ts`/`google-gemini.ts`, extraída em
        // `hub-page.ts` no #4921 Onda 2 / #5260).
        table: buildLaunchChronologyTable(SOURCES, DEMISSOES_PATTERN, {
          caption: "Cronologia de manchetes sobre demissão e corte ligados à IA: manchete, data da edição, dias desde a anterior, edição",
          firstColumnHeader: "Demissão ou corte",
        }),
      },
      {
        heading: "O que os grandes estudos dizem sobre quantos empregos estão em risco?",
        paragraphs: [
          'Em 27 de novembro de 2025, [um novo estudo sobre adoção de IA no mercado de trabalho foi publicado](https://diar.ia.br/p/alibaba-entra-no-mercado-de-wereables), e 49 dias depois disso, em 15 de janeiro de 2026, [o FMI tratou o assunto como problema de política pública, não só de mercado — com o Brasil citado entre os países em que a demanda por novas competências é alta e a oferta, relativamente baixa](https://diar.ia.br/p/mckinsey-candidatos-devem-dominar-prompts) [fonte primária](https://www.cnnbrasil.com.br/economia/macroeconomia/fmi-demanda-por-novas-habilidade-e-ia-estao-alterando-mercado-de-trabalho/).',
          'Em 5 de março de 2026, [a própria Anthropic apresentou uma métrica de "exposição observada" para medir o risco de substituição de tarefa por IA](https://diar.ia.br/p/anthropic-detalha-impactos-da-ia-no-mercado-de-trabalho), combinando o que os modelos conseguem fazer em teoria com o uso real em ambiente de trabalho, sem aumento claro de desemprego nas profissões mais expostas até aquele momento. Sobre jovens de 22 a 25 anos, a empresa vê [indícios, que ela trata como sugestivos, de contratação mais lenta nessas profissões](https://www.anthropic.com/research/labor-market-impacts), com a queda estimada no limite da significância estatística. Em manchete de 19 de março de 2026, [o CEO da ServiceNow disse à CNBC que o desemprego entre recém-formados pode chegar à casa dos 30% em poucos anos](https://diar.ia.br/p/rob-humanoide-escoltado-por-policiais-em-macau) [fonte primária](https://www.techradar.com/pro/so-much-of-the-work-is-going-to-be-done-by-agents-servicenow-ceo-says-graduate-unemployment-could-reach-30-percent-because-of-ai-agents).',
          'Vinte e um dias depois, em 9 de abril, [a Boston Consulting Group estimou que entre 50% e 55% dos empregos nos EUA vão sofrer transformação significativa em três anos, com 10% a 15% completamente substituídos em cinco: operador de call center no topo do risco](https://diar.ia.br/p/50-dos-empregos-mudam-em-3-anos-diz-estudo).',
          'Em março de 2023, o Goldman Sachs estimou que [até 300 milhões de empregos no mundo poderiam ser afetados pela IA generativa](https://www.cnbc.com/2023/03/28/ai-automation-could-impact-300-million-jobs-heres-which-ones.html). Em 28 de abril de 2026, [um artigo do superintendente institucional do CIEE lembrou que o Brasil fechou 2025 com a menor taxa de desemprego da série iniciada em 2012, 5,1%, e que metade dos jovens de 18 a 24 anos está concentrada em apenas 20 ocupações, como balconista, escriturário e caixa, segundo pesquisa do FGV IBRE](https://diar.ia.br/p/brasil-emprega-mais-em-cargos-que-somem) [fonte primária](https://www.muvucapopular.com.br/2026/04/28/recorde-de-emprego-no-brasil-recorde-de-jovens-em-funcoes-que-estao-em-extincao/). Em 15 de julho, [a OCDE mediu emprego em nível recorde nos países-membros, mas com jovens sem conseguir entrar no mercado](https://diar.ia.br/p/terroristas-driblam-chatbots-para-montar-armas) [fonte primária](https://canaltech.com.br/mercado/paradoxo-da-ia-emprego-bate-recorde-mas-jovens-nao-conseguem-entrar-no-mercado/).',
        ],
      },
      {
        heading: "Como a IA já mudou quem contrata e quem é demitido?",
        paragraphs: [
          'Em 28 de maio de 2026, [uma reportagem da Exame descreveu como áreas de RH usam IA para contratar, monitorar e até demitir](https://diar.ia.br/p/rh-usa-automa-o-para-contratar-e-demitir) [fonte primária](https://exame.com/tecnologia/examelab/como-os-rhs-estao-usando-ia-para-contratar-monitorar-e-ate-demitir/), da triagem de currículo às decisões de desligamento. 22 dias depois, em 19 de junho, [a Serasa Experian informou que 47,7% dos colaboradores já tinham aderido à My Career, sua plataforma de carreira e desempenho, que inclui uma assistente de IA](https://diar.ia.br/p/alexa-chega-ao-brasil-por-r-100-ao-mes) [fonte primária](https://exame.com/carreira/o-algoritmo-do-talento-como-a-serasa-experian-usa-ia-para-romper-com-o-modelo-tradicional-de-rh/). Seis dias depois, [a Nubank passou a exigir "mentalidade de IA" de quem contrata](https://diar.ia.br/p/gemini-3-5-flash-agora-controla-seu-computador) — o volume de vagas não caiu, mas quem ainda trata IA generativa como novidade perde espaço no processo seletivo.',
          'Em 10 de julho de 2026, [um episódio de podcast do Canaltech descreveu o domínio de assistentes de IA deixando de ser diferencial e virando pré-requisito de contratação em vagas de tecnologia](https://diar.ia.br/p/openai-lanca-gpt-5-6-mais-rapido-e-barato). Seis dias depois, saiu que [o Google pretende permitir o uso de IA em entrevistas técnicas de emprego](https://diar.ia.br/p/ibm-admite-atraso-em-ia-e-acao-despenca-25), ainda em fase de teste.',
          'Onze dias depois, em 27 de julho, [uma reportagem da MIT Technology Review Brasil mostrou modelos usados em contratação mais propensos que humanos a desenvolver viés de seleção](https://diar.ia.br/p/anthropic-lan-a-o-claude-opus-5) [fonte primária](https://mittechreview.com.br/ia-vieses-contratacao-humanos/): o sistema cria associação discriminatória nova, que não estava nos dados de treinamento original.',
          'Em 10 de agosto, [levantamento do Pandapé com a Adecco mostrou 70% das empresas brasileiras já usando IA em alguma etapa do recrutamento, e candidatos respondendo com prompt escondido no próprio currículo pra tentar manipular a triagem](https://diar.ia.br/p/ia-de-stanford-cria-virus-funcional-em-lab). Um dia depois, em 11 de agosto, [recrutadores passaram a relatar candidato representado por avatar sintético em entrevista de emprego, com voz e expressão facial simuladas, em vez de aparecer pessoalmente por vídeo](https://diar.ia.br/p/medicina-teme-formar-medicos-sem-raciocinio), com recrutador do outro lado às vezes usando a mesma tecnologia pra conduzir a triagem.',
        ],
      },
      {
        heading: "O primeiro degrau da carreira sumiu, ou só a carga de trabalho de quem já está empregado aumentou?",
        paragraphs: [
          'Em 11 de setembro de 2025, [uma pesquisa da Michael Page mostrou profissionais brasileiros de TI como menos preocupados que a média global com o impacto da IA na própria carreira](https://diar.ia.br/p/profissionais-brasileiros-de-ti-s-o-os-menos-preocupados-com-impacto-da-ia-na-carreira). Segundo o estudo Talent Trends Tech 2025, 54% deles acreditam que o crescimento da IA vai afetar seus planos de carreira no longo prazo, contra 63% da média global, e 68% usam IA nas funções atuais, acima dos 60% registrados na América do Sul e no mundo [fonte primária](https://tiinside.com.br/05/09/2025/profissionais-de-ti-no-brasil-sao-os-que-menos-acreditam-que-a-ia-afetara-seus-planos-de-carreira-no-longo-prazo/).',
          'No dia seguinte, uma pesquisa do Upwork Research Institute mediu outro lado: [77% dos profissionais afirmaram que a IA aumentou a carga de trabalho em vez de reduzi-la](https://diar.ia.br/p/profissionais-brasileiros-de-ti-sao-os-menos-preocupados-com-impacto-da-ia-na-carreira-fe0ef8033adea). Entre os funcionários em tempo integral, [65% relataram dificuldade em cumprir as metas de produtividade estabelecidas pelos empregadores](https://forbes.com.br/carreira/2025/09/77-dos-profissionais-relatam-que-a-ia-aumentou-a-carga-de-trabalho-e-prejudicou-a-produtividade/). Em 12 de fevereiro de 2026, [a Harvard Business Review analisou oito meses de adoção de IA numa empresa de tecnologia com 200 funcionários e confirmou o padrão: o trabalho quase não diminui, ele acelera e se espalha](https://diar.ia.br/p/ia-nao-reduz-trabalho-ela-acelera-o-burnout) — mais tarefas simultâneas, expediente estendido, fadiga cognitiva e risco de burnout como efeito colateral do ganho inicial de produtividade.',
          'Em 3 de junho de 2026, [a OpenAI ampliou o escopo do Codex de acelerador de código para copiloto de trabalho analítico e de conhecimento em geral](https://diar.ia.br/p/github-copilot-cre-ditos-mensais-acabam-em-horas), mirando analista e consultor como público-alvo direto. A disputa por ocupar o centro do trabalho intelectual nas empresas foi além da engenharia.',
          'Cinco dias depois, em 8 de junho, [uma reportagem descreveu o dano ainda por vir aos empregos de entrada](https://diar.ia.br/p/a-ia-se-reescreve-e-a-anthropic-pede-um-freio). Oito dias depois, em 16 de junho, [uma pesquisa da Glean com profissionais do Reino Unido mediu 6,3 horas por semana gastas supervisionando e corrigindo erro de ferramenta de IA](https://diar.ia.br/p/sp-vai-mapear-surtos-de-dengue-por-bairro) [fonte primária](https://canaltech.com.br/inteligencia-artificial/funcionarios-perdem-mais-de-6-horas-por-semana-corrigindo-erros-de-ia/), e 77% dos respondentes disseram ter tido retrabalho por falha de IA no último mês.',
          'Oito dias depois, [a Tigre revelou que a EducaTigre, sua plataforma de capacitação, já emitiu 200 mil certificados pra driblar o que a empresa chama de "apagão de competências"](https://diar.ia.br/p/a-anthropic-coloca-claude-dentro-do-slack) [fonte primária](https://exame.com/carreira/tigre-aposta-em-capacitacao-e-ia-para-driblar-o-apagao-de-competencias-e-transformar-carreiras/), mão de obra qualificada faltando num ambiente cada vez mais automatizado. Em 8 de julho, [um podcast da MIT Technology Review Brasil questionou chamar agente autônomo de "colega de trabalho"](https://diar.ia.br/p/claude-cowork-chega-ao-celular-e-a-web): a metáfora carrega expectativa de julgamento e responsabilidade que nenhum sistema atual sustenta. Um dia depois, [a mesma publicação descreveu a IA esvaziando o primeiro degrau da carreira](https://diar.ia.br/p/openai-lanca-gpt-live-para-voz-natural).',
          'Em 28 de agosto de 2026, [um estudo de Stanford identificou queda de emprego entre jovens americanos de 22 a 25 anos concentrada justamente nas ocupações mais expostas à automação por IA](https://diar.ia.br/p/tem-22-a-25-anos-a-ia-ja-pode-afetar-seu-emprego). O desenho do levantamento é o que dá peso: cruza emprego por faixa etária com o grau de exposição de cada ocupação a tarefas que modelos de linguagem já executam, e a queda aparece nas funções suscetíveis, não no mercado como um todo. A base são dados de folha de pagamento da ADP, e os autores ressalvam que a associação não prova que a IA seja a única causa.',
        ],
      },
      {
        heading: "A narrativa do apocalipse do emprego se sustenta, ou os dados a contrariam?",
        paragraphs: [
          'Em 7 de janeiro de 2025, o relatório Jobs on the Rise do LinkedIn, restrito aos Estados Unidos, [pôs engenheiro e consultor de IA no topo das funções que mais cresciam](https://www.linkedin.com/pulse/linkedin-jobs-rise-2025-25-fastest-growing-us-linkedin-news-gryie/), alta que voltou ao noticiário [em 5 de novembro de 2025](https://diar.ia.br/p/data-centers-no-espaco): o contraponto de criação de emprego que a narrativa de substituição tende a ofuscar. Em 22 de dezembro de 2025, [uma edição levantou expectativas de impacto da IA no trabalho para 2026](https://diar.ia.br/p/bootcamp-5-mil-bolsas-para-curso-de-ia), e sete dias depois, em 29 de dezembro, [outra descreveu a IA transformando o trabalho rapidamente](https://diar.ia.br/p/manoel-de-no-brega-volta-a-tv).',
          'Em 5 de fevereiro de 2026, [a OpenAI apresentou o Frontier posicionando a própria IA como "colega de trabalho"](https://diar.ia.br/p/a-escolha-da-anthropic-por-um-claude-sem-anu-ncios) — a moldura otimista do lado das empresas de IA. Cinco dias depois, em 10 de fevereiro, veio o contraponto cético: [uma edição questionou quando a IA é usada como desculpa pra cortar emprego que seria cortado de qualquer forma](https://diar.ia.br/p/openai-vs-anthropic-a-batalha-de-ia-no-super-bowl), sem atribuir a automação sozinha à decisão.',
          'Em 5 de junho de 2026, [a MIT Technology Review Brasil separou pânico de dado real no mercado americano](https://diar.ia.br/p/empregos-e-automa-o-p-nico-vs-dados): a IA tira tarefa dentro de uma função, raramente a função inteira, e a velocidade real da disrupção segue abaixo do alarme público. Outras revoluções tecnológicas já mostraram novo emprego surgindo em setor diferente, com atraso. Em 12 de junho veio a voz mais dura do período: [Dario Amodei, CEO da Anthropic, disse que a perda de emprego causada por IA pode ser permanente, não uma fase de transição](https://diar.ia.br/p/amodei-desemprego-pode-ser-permanente) [fonte primária](https://exame.com/inteligencia-artificial/ia-pode-acabar-com-empregos-de-forma-permanente-e-isso-pode-ser-inevitavel-diz-ceo-da-anthropic/), recusando a promessa padrão do setor de que emprego novo compensa o posto eliminado, e defendendo redistribuição de renda em vez de aposta só na tecnologia.',
          'Em 1º de julho de 2026 veio o caso mais concreto de recuo: [a Ford contratou cerca de 350 inspetores de qualidade veteranos, muitos deles ex-funcionários, depois que a automação não deu conta do padrão de inspeção humana](https://diar.ia.br/p/anthropic-lan-a-sonnet-5). No dia seguinte, [um levantamento da Ramp e da Revelio Labs, noticiado pelo TechCrunch, mediu crescimento de 10,2% no quadro de empresas que adotam IA de forma intensa](https://diar.ia.br/p/claude-fable-5-volta-apos-bloqueio-nos-eua) [fonte primária](https://techcrunch.com/2026/06/29/the-ai-jobs-debate-just-got-messier/), contrariando a narrativa de extinção em massa — com a ressalva dos próprios autores de que o estudo não mostra que a IA cria empregos em toda parte.',
          'Em 24 de julho, [saiu que a Centrica, dona da British Gas, vai cortar 1.300 vagas em centrais de atendimento](https://diar.ia.br/p/reddit-e-jornais-cogitam-banir-o-google), 800 delas ligadas à adoção de ferramentas de IA; o CEO, Chris O’Shea, nega que a IA seja a causa direta dos cortes e aponta como principal razão a mudança de comportamento dos clientes, que começam pelos canais digitais [fonte primária](https://www.digitaltrends.com/computing/humans-actually-prefer-talking-to-an-ai-than-a-support-person-says-gas-giant-as-it-cuts-jobs/). Em 5 de agosto, [câmeras com visão computacional assumiram a gestão e o faturamento de tarifa operacional em dois aeroportos brasileiros](https://diar.ia.br/p/ia-por-tras-de-50-dos-cibercrimes-africanos), tarefa administrativa de retaguarda que raramente entra na discussão sobre IA e emprego, mais focada no atendimento ao público.',
          'Em 13 de agosto, [a previsão mais dura do próprio Amodei, a de que metade das vagas de entrada em escritórios sumiria em poucos anos, foi checada](https://diar.ia.br/p/amodei-previu-colapso-do-emprego-nao-veio). Em julho, o chefe de economia da Anthropic, Peter McCrory, já tinha dito não ver impacto significativo da IA no mercado de trabalho americano, embora a contratação de jovens em funções expostas tivesse esfriado [fonte primária](https://fortune.com/2026/07/24/anthropic-peter-mccrory-dario-amodei-why-hasnt-it-killed-jobs/). Em maio, Sam Altman disse que esperava mais cortes de vagas de entrada em escritórios do que houve [fonte primária](https://time.com/article/2026/05/26/sam-altman-ai-job-losses-openAI-/).',
          'Em 26 de agosto de 2026, [Bill Gates propôs o conceito de "Human Reserved": atividades que a sociedade escolhe manter só para pessoas, mesmo quando uma máquina daria conta](https://diar.ia.br/p/gates-propoe-empregos-so-para-humanos). O exemplo dele é o cuidado que o pai recebeu antes de morrer de Alzheimer, em 2020, e a proposta vem com taxar tokens de IA, para encarecer a troca de gente por máquina, e rever impostos sobre robôs [fonte primária](https://www.cnbc.com/2026/08/26/why-we-need-human-reserved-jobs-bill-gates-ai-memo.html). É resposta da mesma família da redistribuição de renda de Amodei, com a pergunta deslocada: em vez de quantos empregos a IA consegue tirar, quais a sociedade decide não deixar que ela tire. Uma é previsão técnica; a outra, escolha política.',
        ],
      },
    ],
    faq: buildMercadoTrabalhoFaq(SOURCES),
    sourceEditions: toSourceEditions(SOURCES),
    publishedDate: PUBLISHED_DATE,
    updatedDate: UPDATED_DATE,
    footerNavUtm: hubFooterNavUtm("mercado-trabalho"),
    methodologyNote: defaultMethodologyNote(SOURCES),
  };
}
