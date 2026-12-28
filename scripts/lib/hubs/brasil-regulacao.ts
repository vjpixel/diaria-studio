/**
 * brasil-regulacao.ts (#4558, 5º hub temático publicado)
 *
 * ⚠️ EDITOU ESTE ARQUIVO? Rode antes de commitar:
 *   npx tsx scripts/build-hub-page.ts --hub brasil-regulacao
 * Sem isso, `workers/arquivo/src/hubs/brasil-regulacao.generated.ts` fica
 * defasado e `test/hub-page-drift.test.ts` quebra o CI (mesmo aviso que já
 * mordeu os 4 hubs anteriores — ver docstring de `anthropic-claude.ts`).
 *
 * Conteúdo editorial do 1º hub TEMÁTICO transversal — os 4 anteriores
 * (`anthropic-claude`, `openai-chatgpt`, `google-gemini`, `meta-ai`) são
 * hubs de EMPRESA. Este cobre regulação e política pública de IA NO BRASIL:
 * o trâmite do Marco Legal da IA (PL 2338/23) entre Câmara e Senado, a lei
 * de classificação de sistemas por risco, as regras do TSE para a eleição
 * de 2026 e as normas setoriais do CFM (medicina) e da Anatel (nuvem
 * soberana). Mesmo critério de qualidade não-negociável da issue #4558: "cada
 * hub precisa carregar uma leitura que só existe porque alguém acompanhou o
 * tema por meses. Hub que reempacota manchete sem síntese própria é conteúdo
 * fino — não ganha citação e ainda arrasta o domínio."
 *
 * **Por que "brasil-regulacao" e não "brasil" genérico** — o candidato de
 * tema original (artefato da sessão 260804/260808) media "Brasil" como
 * substantivo solto, e uma sonda contra esse padrão estourou muito além do
 * lastro real do tema: casava estatística de adoção de mercado ("Brasil
 * potência em IA travada por falta de talentos"), investimento público em
 * infraestrutura sem caráter regulatório ("Brasil pretende investir R$ 23
 * bi") e cobertura de produto chegando ao país — nada disso é regulação. O
 * `HUB_KEYWORD_PATTERNS["brasil-regulacao"]` em
 * `scripts/generate-hub-sources.ts` é deliberadamente estreito: nomeia
 * órgão/mecanismo regulatório brasileiro específico (ANPD, Marco Legal,
 * STF, Congresso, CFM, Anatel, TSE), não o substantivo "Brasil"/"brasileiro"
 * isolado — ver o comentário completo da entrada no registry, incluindo a
 * verificação manchete a manchete contra o corpo de cada post antes de cada
 * uma entrar no pattern.
 *
 * **Fonte é a cobertura da diária, fato-checada contra o processo
 * legislativo oficial onde há contradição (#5060)** — este módulo sintetiza
 * o que a diar.ia.br noticiou sobre o tema, no vocabulário que a própria
 * diária usou, exceto num ponto: duas edições do corpus relataram ordens
 * opostas de tramitação do Marco Legal entre Câmara e Senado (a de
 * 06/05/2026 dizia que a Câmara votaria primeiro e "então seguiria ao
 * Senado"; a de 22/05/2026 dizia que o Senado tinha acabado de aprovar e
 * mandado o texto pra Câmara). Verificação em `senado.leg.br` (matéria
 * 157233) + CNN Brasil (01/06/2026) resolveu a contradição: o Senado é a
 * Casa Iniciadora do PL 2338/23 e já tinha aprovado o texto em 10/12/2024,
 * remetendo-o à Câmara em 17/03/2025 — a manchete de 22/05/2026 ("Senado
 * aprova marco legal da IA no Brasil") está incorreta: leu uma página de
 * status estático ("Aprovada pelo Plenário") como evento do dia, quando
 * essa aprovação já era passado havia mais de um ano. A tramitação real,
 * desde então, é NA Câmara (relator Aguinaldo Ribeiro, PP-PB), que só
 * devolve o texto ao Senado se o emendar. A prosa do hub abaixo — intro,
 * seção 1, seção 2 e FAQ — narra essa cronologia corrigida, com as fontes
 * oficiais linkadas.
 *
 * **#5630 — este hub NÃO ganhou a tabela de cronologia derivada (Onda 2/
 * #5260).** O padrão de maior volume, `MARCO_LEGAL_PATTERN`, tem 4
 * ocorrências no dataset — abaixo do piso de ≥6 documentado em
 * `buildLaunchChronologyTable` (`scripts/lib/shared/hub-page.ts`); os demais
 * padrões (`eleitoral`, `cfm`, `anatel`, `pbia`, `riscoLei`) têm ainda menos.
 * Tabela de 2-4 linhas não sustenta a mecânica — decisão registrada, não
 * esquecimento.
 *
 * Regenerar depois de qualquer `beehiiv-sync.ts` novo:
 *   npx tsx scripts/generate-hub-sources.ts --hub brasil-regulacao
 *   npx tsx scripts/build-hub-page.ts --hub brasil-regulacao
 */
import type { GeoFaqItem } from "../shared/geo-faq.ts";
import {
  hubCoverageWindow,
  hubTotals,
  hubMentionCadenceDays,
  countMatching,
  formatDateShort,
  defaultMethodologyNote,
  type HubContent,
  type HubSourceEdition,
} from "../shared/hub-page.ts";
import { hubFooterNavUtm } from "../shared/utm-registry.ts";
import sourcesRaw from "./brasil-regulacao-sources.generated.json" with { type: "json" };
import type { HubSourceEntry } from "../hub-sources.ts";

const SOURCES = sourcesRaw as HubSourceEntry[];

/** `YYYY-MM-DD` estático — dia em que a página nasceu. Ver nota de
 * `hub-page.ts` sobre por que não pode ser `new Date()`, e sobre por que é
 * campo SEPARADO de `UPDATED_DATE` (#4911). */
const PUBLISHED_DATE = "2026-08-11";

/** `YYYY-MM-DD` estático — dia em que o CORPO (síntese abaixo) foi revisado
 * por último. Bump manual quando a prosa for reescrita de forma
 * substancial — nunca cosmético. Nasce igual a `PUBLISHED_DATE` (hub recém-
 * criado, nunca revisado ainda).
 *
 * 2026-08-13 (#5124 item 5): busca manual ampliada no corpo de todas as 36
 * edições entre 25/06 e 13/08 (a `checkUpdatedDateCeiling` já tinha
 * sinalizado 48 dias de defasagem) achou 2 desenvolvimentos genuínos de
 * regulação — óculos inteligentes no trânsito e a Matriz de Competências em
 * IA do MGI, ambos de itens de RADAR fora do scan automático título/
 * subtítulo (ver comentário em `generate-hub-sources.ts`) — mas NENHUM
 * evento no nível de Marco Legal/TSE/CFM. A leitura de que a defasagem
 * remanescente reflete cobertura real mais rala do tema nesse intervalo
 * (a alternativa que a issue #5124 tinha levantado, mas o editor não
 * escolheu) fica parcialmente corroborada pelos dados: havia conteúdo pra
 * adicionar, mas não o bastante pra fechar os 21 dias do limiar.
 *
 * 2026-08-18 (#5627): reescrita substancial da errata do Marco Legal —
 * intro/seção 1/FAQ paravam de narrar a manchete errada 4x e passaram a
 * afirmar a cronologia corrigida direto, com a ressalva de procedência
 * movida pra `methodologyNote`. Bump por mudança de CORPO, não por fonte
 * nova — `sourceEditions[0].date` continua 2026-07-03, então o warning de
 * `checkUpdatedDateCeiling` (#5124) só cresce; é esperado até o #5632
 * regenerar `brasil-regulacao-sources.generated.json` com fontes mais
 * recentes.
 *
 * 2026-08-18 (#5632): `generate-hub-sources.ts --hub brasil-regulacao`
 * rodado — o regex casa só título/subtítulo (`destaques`), então ele
 * SOBRESCREVE o JSON inteiro sem merge (ver o comentário de
 * `HUB_KEYWORD_PATTERNS["brasil-regulacao"]` em `generate-hub-sources.ts`)
 * e apaga as 2 entradas manuais de RADAR já documentadas ali
 * (`como-ter-acesso-alexa`, `governo-dos-eua-pode-virar-socio-da-openai`).
 * Ambas foram re-adicionadas à mão no `.generated.json` depois do regen, e
 * uma 3ª entrada de RADAR entrou pela mesma via: a edição de 04/08/2026
 * (`hacker-chines-usa-deepseek-em-ataques-autonomos`) traz uma coluna sobre
 * a Resolução CFM nº 2.454/2026 — o mesmo evento regulatório já narrado em
 * `sections[3]`/FAQ #8 (edição de 27/02/2026), então não abriu seção nova:
 * é mais cobertura do MESMO fato, não um fato novo, e a prosa que cita esse
 * evento (`sections[3]`, FAQ #8) já descreve a resolução sem enumerar toda
 * cobertura que a cita — nada ficou desatualizado. O ganho real de
 * cobertura é a janela: `sourceEditions[0].date` avança de 2026-07-03 pra
 * 2026-08-04, fechando a defasagem de 46 dias que a issue mediu (nova
 * defasagem: 14 dias, abaixo do limiar de 21 do #5124). */
// 2026-08-27 (#6274): `generate-hub-sources.ts --all` trouxe 1 fonte nova
// (19/08/2026, "TSE exige aviso em propaganda eleitoral com IA"). Não abriu
// seção nova: é o MESMO fato já narrado em `sections[1]`/FAQ ("Que prazo o
// TSE deu para conteúdo gerado por IA nas eleições de 2026?") — a exigência
// de rotulagem/aviso em conteúdo sintético já está descrita ali desde a
// resolução de 22/04/2026; esta edição é cobertura de reforço perto da
// eleição de outubro, não uma regra nova. Já casa `ELEITORAL_PATTERN`
// (`tse`), então o número derivado do FAQ já reflete essa fonte sem
// reescrita de prosa. Bump por fonte nova.
// #17124: ajustes de precisão conferidos nas fontes em 26/12.
const UPDATED_DATE = "2026-12-26";

/** `matchedHeadlines` vem em NFD — ver a nota completa em `countMatching`,
 * em `scripts/lib/shared/hub-page.ts` (motor único reusado pelos 5 hubs). */
const MARCO_LEGAL_PATTERN = /marco (legal|de) (da )?ia\b/i;
const ELEITORAL_PATTERN = /\btse\b|eleitor|deepfake/i;
const CFM_PATTERN = /\bcfm\b|medicina/i;
const ANATEL_PATTERN = /\banatel\b/i;
const PBIA_PATTERN = /plano nacional|\bpbia\b/i;
const RISCO_LEI_PATTERN = /classifica.*risco|por risco/i;

/**
 * Fatos derivados de `sources` — objeto único que `buildIntro` e
 * `buildBrasilRegulacaoFaq` consomem, nunca recalculado em paralelo (mesma
 * disciplina de `deriveAnthropicClaudeFacts`).
 */
function deriveBrasilRegulacaoFacts(sources: HubSourceEntry[]) {
  const { totalEditions, totalMentions } = hubTotals(sources);
  const { firstDate: oldest, lastDate: newest } = hubCoverageWindow(sources);
  const cadenceDays = hubMentionCadenceDays(sources);
  const marcoLegal = countMatching(sources, MARCO_LEGAL_PATTERN);
  const eleitoral = countMatching(sources, ELEITORAL_PATTERN);
  const cfm = countMatching(sources, CFM_PATTERN);
  const anatel = countMatching(sources, ANATEL_PATTERN);
  const pbia = countMatching(sources, PBIA_PATTERN);
  const riscoLei = countMatching(sources, RISCO_LEI_PATTERN);
  return { totalEditions, totalMentions, oldest, newest, cadenceDays, marcoLegal, eleitoral, cfm, anatel, pbia, riscoLei };
}

/**
 * Monta o FAQ (issue #4558 item 3/6: 6-10 perguntas, números reais). Pure —
 * testável sem IO, opera inteiramente sobre o `sources` recebido (nunca lê
 * `SOURCES` do módulo direto — mesma disciplina dos 4 hubs anteriores).
 *
 * As perguntas abaixo não repetem o texto literal do H2 de nenhuma
 * `section` — onde o tema já tem seção de síntese, a pergunta do FAQ pega
 * um ângulo mais estreito (estatística rápida, recorte específico) e aponta
 * de volta pra seção pro relato completo.
 */
export function buildBrasilRegulacaoFaq(sources: HubSourceEntry[]): GeoFaqItem[] {
  const { totalEditions, totalMentions, oldest, newest, cadenceDays, marcoLegal } = deriveBrasilRegulacaoFacts(sources);

  return [
    {
      question: "Com que frequência a regulação de IA no Brasil vira notícia?",
      answer: `Entre ${formatDateShort(oldest ?? "")} e ${formatDateShort(newest ?? "")}, o tema apareceu em ${totalEditions} edições da diar.ia.br, somando ${totalMentions} manchetes. Em média, uma edição a cada ${cadenceDays} dias corridos.`,
    },
    {
      question: "Quantas manchetes acompanharam o trâmite do Marco Legal da IA entre a Câmara e o Senado?",
      answer: `Foram ${marcoLegal} manchetes só sobre a tramitação do Marco Legal (PL 2338/23) entre fevereiro e dezembro de 2026, entre elas: [Hugo Motta priorizando o texto](https://diar.ia.br/p/tse-avalia-forc-a-tarefa-para-coibir-deepfakes), [a Câmara agendando voto para 27 de maio](https://diar.ia.br/p/gpt-5-5-instant-chega-como-padr-o-do-chatgpt), [uma manchete sobre a aprovação do Senado no Marco Legal](https://diar.ia.br/p/soberania-ia-pu-blica-nacional), [a Câmara buscando nova data em junho](https://diar.ia.br/p/35-mil-bolsas-pra-virar-creator-com-ia) e [a aprovação do regime de urgência em dezembro](https://diar.ia.br/p/camara-acelera-marco-legal-da-ia-sem-relatorio) [fonte primária](https://www.cnnbrasil.com.br/politica/camara-aprova-urgencia-do-projeto-que-regulamenta-inteligencia-artificial/).`,
    },
    {
      question: "O Marco Legal da IA já tem autoridade reguladora definida?",
      answer:
        'No texto aprovado pelo Senado, sim, mas a Câmara ainda pode mudá-lo: [a proposta cria o Sistema Nacional de Regulação e Governança de Inteligência Artificial, coordenado pela Autoridade Nacional de Proteção de Dados (ANPD)](https://diar.ia.br/p/camara-acelera-marco-legal-da-ia-sem-relatorio) [fonte primária](https://www.cnnbrasil.com.br/politica/camara-aprova-urgencia-do-projeto-que-regulamenta-inteligencia-artificial/). Se os deputados alterarem o projeto, ele volta ao Senado.',
    },
    {
      question: "Que multas ou sanções o texto do Marco Legal da IA previa para quem descumprisse as regras?",
      answer:
        "O texto em tramitação previa [multas de até 2% do faturamento da empresa, com teto de R$ 50 milhões, e limites ao reconhecimento facial](https://diar.ia.br/p/tse-avalia-forc-a-tarefa-para-coibir-deepfakes). Na versão aprovada pelo Senado, [a responsabilidade civil por danos segue o Código de Defesa do Consumidor e o Código Civil, com o grau de risco entre os critérios, e parte do uso de IA por autoridades judiciárias é classificada como de alto risco](https://www.camara.leg.br/proposicoesWeb/prop_mostrarintegra?codteor=2868197).",
    },
    {
      question: "O que o Marco Legal da IA considera um sistema de alto risco?",
      answer:
        "[O projeto trata como de alto risco o sistema com potencial de impactar de forma adversa pessoas ou grupos](https://diar.ia.br/p/camara-acelera-marco-legal-da-ia-sem-relatorio) [fonte primária](https://www.cnnbrasil.com.br/politica/camara-aprova-urgencia-do-projeto-que-regulamenta-inteligencia-artificial/), como os usados em infraestruturas críticas, em processos de seleção e avaliação, na administração da justiça, em veículos autônomos em espaços públicos e na área da saúde.",
    },
    {
      question: "Que prazo o TSE deu para conteúdo gerado por IA nas eleições de 2026?",
      answer:
        "[Setenta e duas horas antes da eleição e vinte e quatro horas depois é a janela de silêncio que o TSE definiu para conteúdo sintético em vídeo, áudio ou imagem, criado ou alterado por IA, com a voz ou a figura de candidatos e pessoas públicas](https://diar.ia.br/p/brasil-regula-ia-eleitoral-antes-do-pleito-2026) [fonte primária](https://www.correio24horas.com.br/politica/eleicoes-2026-veja-como-o-tse-limitara-a-inteligencia-artificial-no-pleito-0426) [Senado Verifica](https://www12.senado.leg.br/verifica/materias-especiais/2026/inteligencia-artificial-nas-eleicoes-veja-o-que-ficou-decidido-pelo-tse), com rotulagem obrigatória de todo conteúdo de propaganda eleitoral gerado por síntese. As regras também [proíbem que sistemas de IA ranqueiem, recomendem ou favoreçam candidatos e partidos](https://diar.ia.br/p/brasil-regula-ia-eleitoral-antes-do-pleito-2026) [fonte primária](https://www12.senado.leg.br/verifica/materias-especiais/2026/inteligencia-artificial-nas-eleicoes-veja-o-que-ficou-decidido-pelo-tse).",
    },
    {
      question: "O que é o Plano Brasileiro de Inteligência Artificial (PBIA) e quem o elaborou?",
      answer:
        "[O Ministério da Ciência, Tecnologia e Inovação (MCTI), em parceria com o Centro de Gestão e Estudos Estratégicos (CGEE), elaborou o PBIA](https://diar.ia.br/p/restricoes-sora-2-hollywood), a política pública que a Comissão de Ciência, Tecnologia, Inovação e Informática do Senado Federal marcou de debater em audiência pública em 22 de outubro de 2025, para avaliar o impacto de políticas públicas de IA no país.",
    },
    {
      question: "O que a Resolução do CFM exige de médicos que usam IA no atendimento?",
      answer:
        "[A Resolução nº 2.454/2026 do Conselho Federal de Medicina trata a IA estritamente como ferramenta de apoio: a palavra final em diagnóstico e tratamento é sempre do médico, e o paciente tem direito de ser informado sempre que uma IA for usada em seu atendimento](https://diar.ia.br/p/cfm-normatiza-o-uso-da-ia-na-medicina).",
    },
    {
      question: "O Congresso já regulamentou o uso de óculos inteligentes com IA no trânsito?",
      answer:
        "Ainda não. Em 25 de junho de 2026, a Câmara noticiou que sua Comissão de Viação e Transportes aprovou [o PL 19/2026, que cria um \"modo de direção\" obrigatório para óculos inteligentes ao volante — restrito a navegação, assistência de direção e tecnologia assistiva](https://diar.ia.br/p/como-ter-acesso-alexa) [fonte primária](https://www.camara.leg.br/noticias/1285676-comissao-aprova-regras-para-o-uso-de-oculos-inteligentes-no-transito). Usar o dispositivo fora do modo de direção no trânsito vira infração gravíssima, com suspensão da CNH e multa triplicada; fabricantes precisam sinalizar quando o dispositivo está gravando, bloquear reconhecimento facial de terceiros por padrão e avaliar o impacto à proteção de dados antes de vender o produto no Brasil. O texto, do deputado Carlos Zarattini (PT-SP), ainda depende das comissões de Ciência, Tecnologia e Inovação e de Constituição e Justiça, do Plenário da Câmara e do Senado.",
    },
    {
      question: "Que passo concreto o governo federal deu para colocar o PBIA em prática dentro da própria administração pública?",
      answer:
        "Em notícia de 1º de julho de 2026, o Ministério da Gestão e da Inovação em Serviços Públicos (MGI), pela Secretaria de Governo Digital (SGD), [divulgou a Matriz de Competências em Inteligência Artificial do governo federal](https://diar.ia.br/p/governo-dos-eua-pode-virar-socio-da-openai) [fonte primária](https://www.gov.br/gestao/pt-br/assuntos/noticias/2026/Julho/gestao-lanca-matriz-de-competencias-em-inteligencia-artificial), referência alinhada ao PBIA 2024-2028 que orienta o desenvolvimento de competências em IA na administração federal com ênfase em ética, transparência, não-discriminação, segurança e soberania. A matriz define 6 perfis de servidor — de agente público a alta liderança — e alimenta 11 programas de formação gratuitos na Enap e no Serpro, cobrindo IA generativa, ética em IA, LGPD, automação de processos e governança de dados.",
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
 * `buildIntro` nos 4 hubs anteriores, que corrigiu o mesmo erro de janela
 * "digitada" em produção mais de uma vez). */
function buildIntro(sources: HubSourceEntry[]): [string, string] {
  const { between } = hubCoverageWindow(sources);
  const { totalEditions, totalMentions, cadenceDays } = deriveBrasilRegulacaoFacts(sources);
  // #5259: array de 2 elementos (orçamento não cabia numa unidade só) + a
  // correção do erro do Senado deixa de repetir o parágrafo inteiro que
  // também aparece em sections[0]/FAQ — vira 1 frase com ponteiro ("mais
  // adiante", não "seção acima/abaixo": HUB_PROSE_RULES id
  // prosa-sem-ponteiro-de-secao proíbe especificamente essa segunda forma).
  // O relato completo, com fonte oficial, mora só em sections[0].paragraphs[2].
  return [
    `Entre ${between}, a regulação de inteligência artificial no Brasil apareceu em ${totalEditions} edições da diar.ia.br, ${totalMentions} manchetes ao todo, uma edição a cada ${cadenceDays} dias corridos, em média. O fio mais longo é o Marco Legal da IA, o PL 2338/23: aprovado pelo Plenário do Senado em dezembro de 2024 e remetido à Câmara dos Deputados em março de 2025, o texto seguiu em revisão na Câmara ao longo de 2026, com um voto agendado para 27 de maio que não saiu, o relator articulando o texto com o Senado em junho e, em 16 de dezembro, o regime de urgência aprovado, no mesmo dia em que o relator apresentou pareceres preliminares de Plenário.`,
    `Fora do Marco Legal, o Conselho Federal de Medicina normatizou o uso de IA como apoio à decisão clínica, a Anatel contratou nuvem soberana para dados sob sigilo fiscal e bancário, e o TSE limitou conteúdo sintético nas 72 horas antes e nas 24 horas depois do voto de outubro de 2026, regras que, segundo a Lupa, não impediram conteúdo irregular de circular. Também apareceram temas mais pontuais: uma comissão da Câmara aprovou regras de trânsito específicas para óculos inteligentes com IA, e o governo federal publicou uma matriz de competências em IA para o funcionalismo público, alinhada ao PBIA.`,
  ];
}

export function getBrasilRegulacaoHub(): HubContent {
  const { since, until } = hubCoverageWindow(SOURCES);
  return {
    slug: "brasil-regulacao",
    title: "Regulação de IA no Brasil",
    // H1 carrega o intervalo coberto (o `<title>`/`og:title` continua só
    // `title`, montado em `renderHubPage` — não duplicam o período).
    h1: `Regulação de IA no Brasil — de ${since} a ${until}`,
    // ≤160 chars (validateHubContent) — trecho final enxuto de propósito.
    metaDescription: `Regulação de IA no Brasil no arquivo da diar.ia.br, de ${since} a ${until}: Marco Legal, eleições, saúde e classificação de risco.`,
    introHeading: `O que aconteceu com a regulação de IA no Brasil desde ${since}?`,
    introParagraph: buildIntro(SOURCES),
    sections: [
      {
        heading: "Como o Marco Legal da IA (PL 2338/23) andou entre a Câmara e o Senado desde setembro de 2025?",
        paragraphs: [
          "Em 9 de setembro de 2025, [a Comissão Especial de IA da Câmara dos Deputados realizou uma audiência pública sobre o PL 2338/23, que regulamenta o uso ético da IA generativa e os direitos autorais](https://diar.ia.br/p/estudo-de-harvard-estima-92-mi-de-empregos-esta-o-em-risco). O texto já classificava os sistemas de IA por risco. Nos direitos autorais, [a versão aprovada pelo Senado libera a mineração de textos e dados, sem fins comerciais e sob condições, para instituições científicas, de pesquisa e educacionais, museus, arquivos públicos e bibliotecas; nos demais casos, o titular pode proibir o uso, e quem usa conteúdo protegido em sistemas de IA deve remunerá-lo](https://www.camara.leg.br/proposicoesWeb/prop_mostrarintegra?codteor=2868197).",
          "Em 3 de fevereiro de 2026, saiu que [o projeto estava na fase final do Congresso, com votação prevista na Câmara e sanção presidencial ainda em 2026](https://diar.ia.br/p/tse-avalia-forc-a-tarefa-para-coibir-deepfakes), servindo de base para o Plano Brasileiro de Inteligência Artificial. O texto previa multas de até 2% do faturamento (teto de R$ 50 milhões). Na versão aprovada pelo Senado, [a responsabilidade civil por danos segue o Código de Defesa do Consumidor e o Código Civil, com o grau de risco entre os critérios, e parte do uso de IA por autoridades judiciárias é classificada como de alto risco](https://www.camara.leg.br/proposicoesWeb/prop_mostrarintegra?codteor=2868197). No mesmo dia saiu que Hugo Motta passou a priorizar o Marco Legal.",
          "Em 2 de maio de 2026, saiu que [a Câmara agendou para 27 de maio a votação do marco legal, com o relatório final saindo em 19 de maio](https://diar.ia.br/p/gpt-5-5-instant-chega-como-padr-o-do-chatgpt). O Senado não estava esperando esse resultado para votar — ele já tinha votado: o Plenário aprovou o PL 2338/23 em 10 de dezembro de 2024, com a consulta pública fechada em 35.806 votos a favor e 31.547 contra, e remeteu o texto à Câmara dos Deputados em 17 de março de 2025, com o desenho de uma autoridade reguladora para fiscalizar a lei [fonte primária](https://www25.senado.leg.br/web/atividade/materias/-/materia/157233).",
          "Em 1º de junho, [o texto ainda buscava nova data de votação](https://diar.ia.br/p/35-mil-bolsas-pra-virar-creator-com-ia) [fonte primária](https://www.cnnbrasil.com.br/politica/hugo-quer-votar-ia-em-junho-e-relator-busca-avanco-do-redata-no-senado/): o relator Aguinaldo Ribeiro (PP-PB) buscava um texto já negociado com os senadores, porque qualquer emenda da Câmara obriga o projeto a voltar ao Senado antes da sanção, e a articulação envolvia o Redata, o Regime Especial de Tributação para Serviços de Datacenter, que dependia do Senado.",
          "Em 16 de dezembro de 2026, [o Plenário da Câmara aprovou o regime de urgência do projeto, por 298 votos a 154](https://diar.ia.br/p/camara-acelera-marco-legal-da-ia-sem-relatorio) [fonte primária](https://www.cnnbrasil.com.br/politica/camara-aprova-urgencia-do-projeto-que-regulamenta-inteligencia-artificial/), o que permite votá-lo direto em plenário, sem passar pelas comissões. No mesmo dia, [o relator, Aguinaldo Ribeiro, apresentou pareceres preliminares de Plenário](https://www.camara.leg.br/proposicoesWeb/fichadetramitacao?idProposicao=2487262).",
        ],
      },
      {
        heading: "Como o Marco Legal da IA classifica os sistemas por risco?",
        paragraphs: [
          "[O projeto em análise na Câmara, com urgência aprovada em 16 de dezembro de 2026, define como de alto risco o sistema de IA com potencial de impactar de forma adversa pessoas ou grupos](https://diar.ia.br/p/camara-acelera-marco-legal-da-ia-sem-relatorio) [fonte primária](https://www.cnnbrasil.com.br/politica/camara-aprova-urgencia-do-projeto-que-regulamenta-inteligencia-artificial/): é o caso dos usados em infraestruturas críticas, em processos de seleção e avaliação, na administração da justiça, em veículos autônomos em espaços públicos e na área da saúde. O texto ainda não virou lei.",
          'O desenho de fiscalização do Marco Legal já aparecia delineado em 3 de fevereiro: [o texto então em tramitação previa multas de até 2% do faturamento, com teto de R$ 50 milhões, e limites ao reconhecimento facial](https://diar.ia.br/p/tse-avalia-forc-a-tarefa-para-coibir-deepfakes). Sobre danos, [valem o Código de Defesa do Consumidor e o Código Civil, com o grau de risco entre os critérios, e parte do uso de IA por autoridades judiciárias é classificada como de alto risco](https://www.camara.leg.br/proposicoesWeb/prop_mostrarintegra?codteor=2868197). Um Sistema Nacional de IA também estava previsto, mas seguia "em disputa quanto à autonomia". Até a aprovação da urgência, em dezembro de 2026, a Câmara não havia concluído sua revisão do texto.',
        ],
      },
      {
        heading: "Como o Brasil tentou blindar a eleição de 2026 contra deepfakes gerados por IA?",
        paragraphs: [
          "Em 3 de fevereiro de 2026, [o ministro do STF e ministro substituto do TSE, Gilmar Mendes, propôs a criação de uma força-tarefa técnico-pericial com especialistas e universidades para identificar rapidamente conteúdo sintético produzido com IA nas eleições, sobretudo deepfake em áudio, vídeo e imagem](https://diar.ia.br/p/tse-avalia-forc-a-tarefa-para-coibir-deepfakes), defendendo também acordos com empresas de IA para rastreabilidade e rotulagem, em paralelo a audiências públicas que atualizariam as normas eleitorais até 5 de março de 2026. Dois dias depois, em 5 de fevereiro, [o governo pediu ao TSE que ampliasse a remoção de perfis em redes sociais](https://diar.ia.br/p/li-deres-militares-evitam-regras-para-ia-em-guerras).",
          "Noticiada em 22 de abril de 2026, [a resolução do TSE fixou: proibição de conteúdo sintético gerado por IA nas 72 horas antes da eleição e nas 24 horas seguintes, em vídeo, áudio ou imagem criados ou alterados por modelos generativos com a voz ou a figura de candidatos e pessoas públicas](https://diar.ia.br/p/brasil-regula-ia-eleitoral-antes-do-pleito-2026) [fonte primária](https://www.correio24horas.com.br/politica/eleicoes-2026-veja-como-o-tse-limitara-a-inteligencia-artificial-no-pleito-0426) [Senado Verifica](https://www12.senado.leg.br/verifica/materias-especiais/2026/inteligencia-artificial-nas-eleicoes-veja-o-que-ficou-decidido-pelo-tse). A resolução também exige rotulagem de todo conteúdo de propaganda eleitoral gerado ou alterado por síntese e [proibiu que sistemas de IA ranqueiem, recomendem ou favoreçam candidatos e partidos](https://diar.ia.br/p/brasil-regula-ia-eleitoral-antes-do-pleito-2026) [fonte primária](https://www12.senado.leg.br/verifica/materias-especiais/2026/inteligencia-artificial-nas-eleicoes-veja-o-que-ficou-decidido-pelo-tse). O teste veio na eleição de outubro: [segundo balanço da Lupa, as regras não impediram conteúdos irregulares de circular](https://diar.ia.br/p/amodei-propoe-freio-legal-ao-ritmo-dos-modelos) [fonte primária](https://www.agencialupa.org/reportagem/2026/11/27/vigia-regras-do-tse-nao-impediram-conteudos-irregulares-de-circular-na-eleicao-de-2026/), e 57,32% das publicações com IA confirmada saíram sem aviso.",
        ],
      },
      {
        heading: "Que regras específicas de IA já valem para medicina e infraestrutura de telecom no Brasil?",
        paragraphs: [
          "A edição de 27 de fevereiro de 2026 reuniu duas medidas sobre IA em órgãos diferentes. [O Conselho Federal de Medicina publicou a Resolução nº 2.454/2026](https://diar.ia.br/p/cfm-normatiza-o-uso-da-ia-na-medicina): a IA é estritamente uma ferramenta de apoio à decisão clínica no Brasil. A palavra final em diagnóstico e tratamento continua sempre do médico, e o paciente tem direito a ser informado sempre que uma IA for usada em seu atendimento. [A Anatel, por sua vez, assinou com o Serpro um contrato de R$ 4,28 milhões por ano para adotar um modelo de Broker MultiCloud focado em nuvem de governo](https://diar.ia.br/p/cfm-normatiza-o-uso-da-ia-na-medicina) [fonte primária](https://convergenciadigital.com.br/internet/anatel-contrata-nuvem-do-serpro-por-r-428-milhoes-para-aplicacoes-de-inteligencia-artificial/), infraestrutura dedicada a dar suporte a soluções de dados e aplicações de IA da agência para que cargas de trabalho sob sigilo fiscal, bancário e regulatório operem em conformidade legal.",
        ],
      },
    ],
    faq: buildBrasilRegulacaoFaq(SOURCES),
    sourceEditions: toSourceEditions(SOURCES),
    publishedDate: PUBLISHED_DATE,
    updatedDate: UPDATED_DATE,
    footerNavUtm: hubFooterNavUtm("brasil-regulacao"),
    // #5627: ressalva de procedência da errata do Marco Legal — o único
    // lugar do hub que ainda menciona a manchete de 22/05/2026 que tratou a
    // aprovação do Senado como evento daquele mês (`prosa-sem-deixis` isenta
    // este campo, ver docstring de HUB_PROSE_RULES). Uma linha, não quatro —
    // a prosa de intro/seção/FAQ acima já narra só a cronologia corrigida.
    methodologyNote: `${defaultMethodologyNote(SOURCES)} Uma manchete de 22/05/2026 tratou a aprovação do Marco Legal da IA pelo Senado como evento daquele mês; o rastreamento oficial (senado.leg.br, matéria 157233) mostra que essa aprovação ocorreu em 10/12/2024, com remessa à Câmara em 17/03/2025 — a prosa acima usa a cronologia corrigida. Outra manchete, de 25/05/2026, falou em "nova lei" de classificação por risco, mas a fonte citada tratava de propostas ainda em debate.`,
  };
}
