/**
 * build-cursos-page.ts (#1745)
 *
 * Gera a página "Cursos sobre IA" da diar.ia.br a partir de
 * `seed/courses/cursos-ia.json` (curadoria do editor, derivada do doc de
 * pesquisa "Busca Cursos Gratuitos IA"). Emite um HTML self-contained (dados +
 * filtros client-side inline) servido pelo Worker `cursos`.
 *
 * Espelha `build-livros-page.ts` (#1744) — mesmo design editorial diar.ia.br
 * (#1936/#1935: DS canônico — Georgia serif, accent teal #00A0A0, papel #FBFAF6,
 * molduras bege #EBE5D0, texto ink), cards text-focused — mas com o
 * conjunto completo de filtros: idioma, nível, custo, formato, duração,
 * plataforma, certificado e tema. Cada dropdown só aparece se houver ≥2 valores
 * distintos (ex: se todos os cursos forem gratuitos, o filtro de custo some).
 *
 * Uso:
 *   npx tsx scripts/build-cursos-page.ts --out workers/cursos/public/index.html
 *   npx tsx scripts/build-cursos-page.ts --check       # só valida
 *
 * #4641/#8470: a prosa GEO (H1/H2 + FAQ, em `renderGeoIntro`/`buildCursosFaq`)
 * passou por Humanizador + `mcp__clarice__correct_text` em 260807 e de novo
 * em 260919 (#8470: FAQ 8→7 perguntas + 3 filtros que sumiam no teaser) —
 * mesmo padrão do Stage 2 da diária (Skill("humanizador", ...) seguido de
 * correct_text, aplicando sugestões exceto o que quebra marca/identificador
 * ou hardcoda um valor hoje dinâmico). Em 260919 o Humanizador não achou
 * padrão de IA a corrigir (prosa já curta/factual, sem gerúndio em cascata,
 * travessão ou vocabulário inflado); `mcp__clarice__correct_text` retornou
 * HTTP 401 no momento da rodada — não bloqueou o merge (não é MCP de stage
 * de pipeline, #738 não se aplica aqui), mas repetir o passe na próxima
 * reescrita substancial. Não roda automaticamente a cada build (o seed muda
 * por curadoria manual, não diariamente) — ao reescrever essa prosa de forma
 * substancial no futuro, repetir os dois passes antes de commitar, e bump
 * `GEO_CONTENT_DATE` abaixo. As PERGUNTAS do FAQ (e o H2, que espelha a
 * pergunta principal) ficam fora do escopo do Humanizador de propósito — são
 * fraseado GEO calibrado para bater com busca real do leitor (#4558 Parte B).
 *
 * #10497 (261019): respostas 1, 2 e 4 do FAQ e a intro reescritas sem a
 * contagem de "acesso gratuito ou auditoria livre"/"certificado sem custo"
 * (a aula paga Conteúdo Autêntico entrou como 1º card, `featured`). Passe do
 * Humanizador feito à mão sobre as frases novas (curtas, sem gerúndio,
 * travessão ou vocabulário inflado); `mcp__clarice__correct_text` retornou
 * HTTP 401 na rodada overnight que fez a mudança (mesmo sintoma de 260919) —
 * repetir o passe da Clarice na próxima revisão da prosa.
 */

import { mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "./lib/atomic-write.ts";
import { isMainModule } from "./lib/cli-args.ts";
import { slugify } from "./lib/slug.ts"; // #1989: single source
import { escHtml as esc } from "./lib/html-escape.ts"; // #3118 item 13: era uma 3ª cópia idêntica local
import { FONTS } from "./lib/shared/design-tokens.ts"; // #1936/#1935: DS canônico
import { renderSeoMeta, renderAnalyticsHead } from "./lib/shared/seo-meta.ts"; // #3106: meta description/OG/Twitter/canonical/favicon; #5498: container GTM
import {
  renderCuradoriaRootStyles,
  renderCuradoriaHeaderStyles,
  renderCuradoriaFiltersBaseStyles,
  renderCuradoriaGridCardStyles,
  renderCuradoriaFooterStyles,
  renderCuradoriaFooter,
} from "./lib/shared/curadoria-page.ts"; // #3113: CSS/footer comuns com build-livros-page.ts
import { injectSiteNavAfterBodyOpen, DIARIA_APEX_URL } from "./lib/shared/site-nav.ts"; // #8497 residual: menu global — host irmão, URLs absolutas via apexBase
import {
  isSafeUrl,
  availableThemes,
  distinctThemes,
  loadSeedItems,
  type ValidationResult,
} from "./lib/shared/curadoria-data.ts"; // #3118 item 13: layer de dados comum com build-livros-page.ts
import { CURSOS_FOOTER_NAV_UTM, CURSOS_FEATURED_CARD_UTM } from "./lib/shared/utm-registry.ts"; // #4295 — link de rodapé sem UTM (assimetria com Livros/#4051); #10497 — card em destaque
import {
  CURSOS_EVENT_HIGHLIGHT,
  renderEventHighlight,
  renderEventHighlightStyles,
} from "./lib/shared/cursos-event-highlight.ts"; // #15178: destaque de evento com validade (o Worker remove depois da data)
import {
  formatMonthYear,
  renderGeoByline,
  renderGeoFaqSection,
  renderGeoFaqStyles,
  renderGeoJsonLd,
  type GeoFaqItem,
} from "./lib/shared/geo-faq.ts"; // #4558 Parte B: estrutura GEO (FAQ + JSON-LD FAQPage/Article + autoria)
export { esc, isSafeUrl, availableThemes, distinctThemes, type ValidationResult };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SEED_PATH = resolve(ROOT, "seed/courses/cursos-ia.json");
const DEFAULT_OUT = resolve(ROOT, "data/cursos/index.html");
// #3106: URL pública canônica — Worker de assets estáticos servido em
// cursos.diar.ia.br (domínio de marca, Workers Custom Domain, #3698;
// cursos.diaria.workers.dev segue ativo só por compat de links já enviados
// em edições passadas — ver FOOTER_DOMAINS em scripts/lib/canonical-urls.ts).
// Exportado (não só usado localmente) pra permitir o teste de acoplamento
// contra CURADORIA_NAV_LINKS em scripts/lib/shared/curadoria-page.ts (#3113)
// — sem isso, mudar este domínio no futuro e esquecer o footer causaria
// exatamente o tipo de drift silencioso que essa issue existe pra eliminar.
export const PAGE_URL = "https://cursos.diar.ia.br/";
const PAGE_TITLE = "Cursos sobre IA · diar.ia.br";
const PAGE_DESCRIPTION =
  "Cursos gratuitos e pagos sobre inteligência artificial, com filtros por idioma, nível, formato, duração e plataforma — curadoria da diar.ia.br.";

/** #4558 Parte B: data ESTÁTICA (não `new Date()`) do Article JSON-LD — um
 * valor dinâmico quebraria `test/cursos-asset-drift.test.ts`/
 * `test/cursos-full-drift.test.ts` (comparam o HTML committed contra um
 * render fresco; "hoje" nunca bate com o commit de ontem). Bump manual
 * quando o conteúdo GEO (intro/FAQ) for reescrito de forma substancial —
 * não a cada atualização rotineira do seed de cursos. */
const GEO_CONTENT_DATE = "2026-10-19"; // #10506 (mesmo dia): perguntas 1/2/4 do FAQ sem "gratuito", badge "Certificado"; #10497: intro + FAQ sem a contagem de "acesso gratuito"/"certificado sem custo" (aula paga em destaque); antes 2026-09-19 (#8470)

// #1936/#1935: DS canônico (vjpixel/diaria-design via lib/shared/design-tokens.ts).
// Era ad-hoc (Newsreader + paleta #F5F1E8/#FFFDF8/#1A1A1A divergente do canvas
// antigo) — agora os MESMOS tokens da diária/mensal/É IA?: teal #00A0A0,
// Georgia, papel #FBFAF6, tinta #171411, molduras bege #EBE5D0.
// #3113: a maior parte do CSS (root/header/filtros-base/grid/card/footer) foi
// extraída pra scripts/lib/shared/curadoria-page.ts — só SANS segue local,
// usado no bloco de filtros mobile (#3107) e em `.platform`, que continuam
// inline aqui por serem específicos de cursos.
const SANS = FONTS.sans; // Geist → cai pra system sans

export type Language = "pt-br" | "en";
export type Level = "iniciante" | "intermediario" | "avancado";
export type Cost = "free" | "paid" | "subscription";
export type Format = "video" | "texto" | "hands-on";

export interface Course {
  id: string;
  title: string;
  platform: string;
  url: string;
  language: Language;
  level: Level;
  format: Format;
  duration_hours: number;
  duration_estimated?: boolean;
  cost: Cost;
  certificate: boolean;
  themes: string[];
  summary: string;
  /** #4052: PREFERÊNCIA de curadoria pra vaga de curso aberto — não a
   * decisão final. Quantos ficam abertos é `openCourseCount()` (20% do
   * total, decisão do editor em #4052); os marcados `true` ocupam as vagas
   * primeiro, na ordem do seed, e o restante das vagas é preenchido pelos
   * demais cursos, também na ordem do seed. Marcar mais que o teto não abre
   * mais cursos; marcar menos não deixa vaga vazia. */
  teaser?: boolean;
  /** #10497: card em DESTAQUE — sempre o 1º da grade (independente da posição
   * no seed), com estilo próprio, e sempre aberto no teaser FORA da cota de
   * `openCourseCount` (não tira vaga dos cursos curados abertos, rebalanceados
   * no #8470). O link de saída ganha `CURSOS_FEATURED_CARD_UTM`. Hoje é a
   * aula paga da própria diar.ia.br (Conteúdo Autêntico com IA, #10403). */
  featured?: boolean;
}

/** #4052: modo de render — `"teaser"` é o HTML PÚBLICO/estático (asset), só
 * com os cursos abertos (`selectOpenCourses`); os gated NÃO são renderizados
 * de forma alguma — nem título, nem plataforma, nem tema/contagem nos
 * filtros, só a chamada agregada "mais N cursos" (decisão do editor em
 * #4052: "o título É o produto da curadoria" — título visível já basta pra
 * pessoa googlar e achar o curso). `"full"` é o HTML servido pelo Worker SÓ
 * depois do gate passar (nunca committed como asset estático) — todos os
 * cursos completos, igual ao comportamento pré-#4052. */
export type CursosRenderMode = "teaser" | "full";

/** #4052 (decisão do editor, 260727): fração do catálogo que fica aberta sem
 * e-mail. Calculada dinamicamente sobre o total — pra o número de abertos
 * acompanhar o catálogo em vez de ficar fixo no código/seed. */
export const TEASER_OPEN_RATIO = 0.2;

/** Quantos cursos ficam abertos no HTML público, dado o tamanho do catálogo. */
export function openCourseCount(total: number): number {
  return Math.floor(total * TEASER_OPEN_RATIO);
}

/**
 * Subconjunto que fica ABERTO no modo teaser: os marcados `teaser: true`
 * primeiro, depois os demais na ordem do seed, cortando em
 * `openCourseCount(total)`. Pure.
 *
 * Nota pra quem cura o seed: ao marcar `teaser: true`, prefira cobrir pt-br/en
 * e plataformas distintas — é o que os marcados de hoje fazem, mas o código
 * não impõe nada disso.
 */
export function selectOpenCourses(courses: Course[]): Course[] {
  // #10497: `featured` fica aberto SEMPRE e FORA da cota — a cota é calculada
  // só sobre os cursos curados (não-featured), então incluir a aula em
  // destaque não muda quais curados ficam abertos.
  const featured = courses.filter((c) => c.featured);
  const curated = courses.filter((c) => !c.featured);
  const limit = openCourseCount(curated.length);
  const marked = curated.filter((c) => c.teaser);
  const rest = curated.filter((c) => !c.teaser);
  return [...featured, ...[...marked, ...rest].slice(0, limit)];
}

/** #10497: ordem de render — `featured` primeiro (na ordem do seed entre si),
 * depois o resto na ordem do seed. Pure. */
export function orderForRender(courses: Course[]): Course[] {
  return [...courses.filter((c) => c.featured), ...courses.filter((c) => !c.featured)];
}

/** #10497: URL de saída do card em destaque com o UTM do registry (nunca
 * literal no call site). Preserva path/hash; UTM que já viesse na URL do seed
 * é sobrescrito pelo do registry. URL inválida volta intacta. Pure. */
export function featuredCourseUrl(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", CURSOS_FEATURED_CARD_UTM.source);
    u.searchParams.set("utm_medium", CURSOS_FEATURED_CARD_UTM.medium);
    u.searchParams.set("utm_campaign", CURSOS_FEATURED_CARD_UTM.campaign);
    return u.toString();
  } catch {
    return url;
  }
}

const LEVEL_LABEL: Record<Level, string> = {
  iniciante: "Iniciante",
  intermediario: "Intermediário",
  avancado: "Avançado",
};
const LANG_LABEL: Record<Language, string> = { "pt-br": "Português", en: "Inglês" };
const COST_LABEL: Record<Cost, string> = { free: "Gratuito", paid: "Pago", subscription: "Assinatura" };
const FORMAT_LABEL: Record<Format, string> = { video: "Vídeo", texto: "Texto", "hands-on": "Hands-on" };

/** Bin de duração (#1745): curto <5h, médio 5–20h, longo >20h. */
export type DurationBin = "curto" | "medio" | "longo";
export function durationBin(hours: number): DurationBin {
  if (hours < 5) return "curto";
  if (hours <= 20) return "medio";
  return "longo";
}
const DURATION_LABEL: Record<DurationBin, string> = {
  curto: "Curto (<5h)",
  medio: "Médio (5–20h)",
  longo: "Longo (>20h)",
};

// #1989: slugify movido pra scripts/lib/slug.ts (single source — cursos page +
// slug SEO de post). Import local (usado abaixo) + re-export back-compat.
export { slugify };

/** Duração "1h 15m" / "4h 45m" / "30h". Pure. */
export function fmtDuration(h: number, estimated?: boolean): string {
  // #3118 (item 5, relacionado): duration_hours ausente/inválida (NaN, undefined
  // via JSON solto sem checagem de tipo em runtime) renderizava "NaNh" — vazio é
  // um fallback mais honesto que um número quebrado visível ao leitor. A ausência
  // já é só warning (não bloqueia o build), então o card renderiza sem a duração.
  if (!Number.isFinite(h)) return "";
  let whole = Math.floor(h);
  let mins = Math.round((h - whole) * 60);
  // #3118 (item 5): rounding sem carry — h=5.995 dava whole=5, mins=Math.round(0.995*60)=60,
  // emitindo "5h 60m" (60 minutos não é uma duração válida). Carrega pra hora
  // seguinte quando o arredondamento de mins bate exatamente 60.
  if (mins === 60) {
    whole += 1;
    mins = 0;
  }
  const base = mins > 0 ? `${whole}h ${mins}m` : `${whole}h`;
  return estimated ? `~${base}` : base;
}

/**
 * Valida a lista de cursos. Pure — testável sem IO.
 * Erros (bloqueiam): campos obrigatórios, id duplicado, enums inválidos.
 * Warnings: url com esquema inválido, duração ausente/≤0.
 */
export function validateCourses(courses: Course[]): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const c of courses) {
    const where = c.id || c.title || "(sem id)";
    if (!c.id) errors.push(`curso sem id: "${c.title ?? where}"`);
    else if (seen.has(c.id)) errors.push(`id duplicado: ${c.id}`);
    else seen.add(c.id);
    if (!c.title) errors.push(`${where}: title ausente`);
    if (!c.summary) errors.push(`${where}: summary ausente`);
    if (!c.platform) errors.push(`${where}: platform ausente`);
    if (!c.url) errors.push(`${where}: url ausente`);
    else if (!isSafeUrl(c.url)) warnings.push(`${where}: url com esquema inválido: ${c.url}`);
    if (c.language !== "pt-br" && c.language !== "en") errors.push(`${where}: language inválida (${c.language})`);
    if (!(c.level in LEVEL_LABEL)) errors.push(`${where}: level inválido (${c.level})`);
    if (!(c.cost in COST_LABEL)) errors.push(`${where}: cost inválido (${c.cost})`);
    if (!(c.format in FORMAT_LABEL)) errors.push(`${where}: format inválido (${c.format})`);
    if (typeof c.certificate !== "boolean") errors.push(`${where}: certificate deve ser boolean`);
    if (c.featured !== undefined && typeof c.featured !== "boolean") errors.push(`${where}: featured deve ser boolean`);
    if (!Array.isArray(c.themes)) errors.push(`${where}: themes deve ser array`);
    if (typeof c.duration_hours !== "number" || c.duration_hours <= 0) {
      warnings.push(`${where}: duration_hours ausente/inválida`);
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Plataformas distintas (ordenadas). Pure. */
export function distinctPlatforms(courses: Course[]): string[] {
  return [...new Set(courses.map((c) => c.platform).filter(Boolean))].sort((a, b) => a.localeCompare(b, "pt-BR"));
}

/** Lê e valida o seed. Lança em JSON inválido / erros de schema. */
export function loadCourses(seedPath = SEED_PATH): Course[] {
  return loadSeedItems<Course>(seedPath, "courses", validateCourses);
}

/**
 * Monta as perguntas/respostas do FAQ a partir do dataset REAL de cursos —
 * nunca números inventados (#4558 item 6). Usa o CATÁLOGO COMPLETO (não só
 * os abertos no teaser) pras CONTAGENS agregadas — o banner de gate já
 * expõe a contagem total de cursos fechados pro mesmo leitor, então uma
 * contagem a mais não vaza nada que a página já não diga. NUNCA nomeia
 * plataforma/tema/curso específico aqui (#4052/#4305, `test/cursos-teaser-leak.test.ts`):
 * um nome de plataforma pode ser EXCLUSIVO de um curso gated (ex:
 * "Fundação Bradesco (Escola Virtual)"), e a composição de quais cursos
 * ficam abertos no teaser muda conforme o seed — um número é seguro em
 * qualquer composição, um nome não é. Pure.
 */
export function buildCursosFaq(courses: Course[]): GeoFaqItem[] {
  const total = courses.length;
  const plataformas = distinctPlatforms(courses).length;
  const ptBr = courses.filter((c) => c.language === "pt-br").length;
  const en = total - ptBr;
  const iniciante = courses.filter((c) => c.level === "iniciante").length;
  // #10497: quantos ficam abertos de fato na página (curados na cota + o card
  // em destaque, que fica fora dela) — não só `openCourseCount(total)`.
  const open = selectOpenCourses(courses).length;
  const curto = courses.filter((c) => durationBin(c.duration_hours) === "curto").length;
  const medio = courses.filter((c) => durationBin(c.duration_hours) === "medio").length;
  const longo = courses.filter((c) => durationBin(c.duration_hours) === "longo").length;
  const semCodigo = courses.filter((c) => c.format === "video" || c.format === "texto").length;
  const handsOn = total - semCodigo;

  // #8470 (comentário Parte F + decisão do editor, 19/09/2026): 8 → 7
  // perguntas. Removidas 4 sem demanda real de busca (quantas plataformas,
  // como desbloquear, links levam à origem, lista é atualizada — as 4
  // saíram TAMBÉM do JSON-LD, mesma fonte alimenta os dois). #4 reescrita
  // (deixa de ser anafórica: "Esses cursos..." não funciona quando o par é
  // extraído isolado da página). #1 mantida como pergunta (a duplicação com
  // o H2 da intro foi resolvida mudando o H2, não a pergunta — ver
  // `renderGeoIntro`). 3 adicionadas, todas numéricas/agregadas — nenhuma
  // nomeia curso/plataforma (sobrevivem ao anti-leak,
  // `test/cursos-teaser-leak.test.ts`): a query monitorada por
  // `GEO_QUESTIONS` (0/29 citações medidas em 19/09/2026,
  // `scripts/lib/geo-citation-monitor.ts`), "quanto tempo leva" (bin de
  // duração, dado que só a diar.ia.br tem) e "preciso saber programar"
  // (cruza formato × pré-requisito).
  //
  // #4641: respostas revisadas por Humanizador + Clarice (mcp__clarice__correct_text) —
  // travessão de conector/definição removido (regra #20 do humanizador), gerúndio em
  // cascata evitado, contrações formalizadas conforme sugestão da Clarice. As
  // PERGUNTAS ficam intocadas de propósito: são fraseado GEO calibrado pra bater com
  // busca real do leitor (#4558 Parte B) — reescrevê-las é decisão editorial, não
  // higienização de prosa.
  //
  // #10497 (decisão do editor, 19/10/2026): com uma aula paga como 1º card,
  // saíram das respostas 1, 2 e 4 as contagens de "acesso gratuito ou
  // auditoria livre" e de "certificado sem custo ao concluir" — custo e
  // certificado de cada curso ficam no card e nos filtros "Custo"/
  // "Certificado", não numa afirmação agregada. As PERGUNTAS seguem as
  // mesmas (fraseado GEO, #4558 Parte B — mexer nelas é decisão editorial).
  //
  // #10506 (decisão do editor, briefing overnight 261019c): as PERGUNTAS 1, 2
  // e 4 também perderam a promessa de "gratuito" — a decisão editorial que o
  // #10497 deixou em aberto. A pergunta 2 do instrumento GEO
  // (`GEO_QUESTIONS`, `scripts/lib/geo-citation-monitor.ts`) continua com o
  // fraseado antigo de propósito: ali ela é demanda de busca medida em série
  // desde 07/ago, não promessa desta página.
  return [
    {
      question: "Quais são os melhores cursos de inteligência artificial?",
      answer: `Esta curadoria reúne ${total} cursos sobre inteligência artificial, de ${plataformas} plataformas diferentes. Use o filtro de "Custo" para ver só os gratuitos. ${open} ficam abertos diretamente na página, e o restante é desbloqueado para assinantes da diar.ia.br.`,
    },
    {
      question: "Onde encontro uma lista de cursos de inteligência artificial em português?",
      answer: `Aqui: a curadoria da diar.ia.br reúne ${ptBr} cursos em português, organizados por nível, formato, custo e plataforma nesta página.`,
    },
    {
      question: "Tem curso de inteligência artificial em português?",
      answer: `Sim, ${ptBr} dos ${total} cursos da lista são em português, cobrindo desde fundamentos de IA até IA generativa e ética. Os outros ${en} estão em inglês, geralmente cursos mais técnicos.`,
    },
    {
      question: "Tem curso de IA com certificado?",
      answer: `Use o filtro de "Certificado" na página para ver os cursos que emitem certificado ao concluir. As condições de cada certificado ficam na plataforma de origem do curso.`,
    },
    {
      question: "Tem curso de IA pra iniciante, sem experiência técnica?",
      answer: `Sim, ${iniciante} dos ${total} cursos são classificados como nível iniciante, sem pré-requisito de programação. Use o filtro de "Nível" para visualizar apenas esses títulos.`,
    },
    {
      question: "Quanto tempo leva pra fazer um curso de IA?",
      answer: `Depende do curso: ${curto} são curtos (menos de 5 horas), ${medio} têm duração média (5 a 20 horas) e ${longo} são mais longos (acima de 20 horas). Use o filtro de "Duração" para escolher pelo tempo que você tem disponível.`,
    },
    {
      question: "Preciso saber programar pra estudar inteligência artificial?",
      answer: `Não necessariamente: ${semCodigo} dos cursos são em vídeo ou texto, sem exigir escrever código, e ${handsOn} são hands-on, com exercícios práticos de programação. Use o filtro de "Formato" para escolher o estilo que combina com você.`,
    },
  ];
}

/** pt-BR "a, b e c" — join simples, sem lib externa (lista curta e fixa, ≤5 itens). */
function joinPtBr(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} e ${items[items.length - 1]}`;
}

/** Parágrafo introdutório (issue #4558 item 1: responde a pergunta principal
 * por inteiro nos primeiros ~200 palavras, sem enrolação) + H2 em formato de
 * pergunta literal (item 2). Fica no header, antes dos filtros. Mesma
 * disciplina de `buildCursosFaq`: só contagens agregadas, nunca nome de
 * plataforma/tema específico (poderia ser exclusivo de um curso gated).
 *
 * #8470 Parte C: a prosa NUNCA deve assumir que um filtro existe —
 * `availableFilterLabels` já vem do caller filtrada pelo mesmo critério ≥2
 * valores distintos de `renderFilter`, em vez de hardcodar a lista de 5. O H2
 * mudou de texto (#8470 comentário Parte F, item "Q1 desduplicada") pra não
 * repetir literalmente a pergunta 1 do FAQ logo abaixo. */
function renderGeoIntro(courses: Course[], availableFilterLabels: string[]): string {
  const total = courses.length;
  const plataformas = distinctPlatforms(courses).length;
  const filtrosSentence =
    availableFilterLabels.length > 0
      ? `Filtre por ${joinPtBr(availableFilterLabels)} logo abaixo, ou role até o final`
      : "Role até o final";
  return `    <div class="geo-intro-wrap">
      <h2 class="geo-h2">O que você encontra na curadoria de cursos de IA da diar.ia.br?</h2>
      <p class="geo-intro">Esta página reúne ${total} cursos sobre inteligência artificial de ${plataformas} plataformas diferentes. A curadoria abrange desde fundamentos de IA e IA generativa até especializações técnicas, em português e inglês. ${filtrosSentence} para as perguntas frequentes com os números completos da curadoria.</p>
${renderGeoByline(undefined, `atualizado em ${formatMonthYear(GEO_CONTENT_DATE)}`)}
    </div>`;
}

function renderCard(c: Course): string {
  const dur = `<span class="note">${esc(fmtDuration(c.duration_hours, c.duration_estimated))}</span>`;
  // #10497: card em destaque leva o UTM do registry e CTA próprio; sem preço
  // (decisão do editor — o valor fica só na página de vendas).
  const href = c.featured ? featuredCourseUrl(c.url) : c.url;
  const cta = isSafeUrl(c.url)
    ? `<a class="cta" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${c.featured ? "Saiba mais" : "Ver curso"}</a>`
    : `<span class="cta cta--off" aria-disabled="true">Link em breve</span>`;
  const titleInner = isSafeUrl(c.url)
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(c.title)}</a>`
    : esc(c.title);
  const featuredTag = c.featured ? `\n        <p class="featured-tag">Curso em destaque</p>` : "";
  // #10506: rótulo neutro ("Certificado", como o filtro "Com certificado") —
  // a página não afirma gratuidade de certificado; as condições ficam na
  // plataforma de origem.
  const certBadge = c.certificate ? `<span class="badge badge--cert">Certificado</span>` : "";
  const badges = [
    `<span class="badge badge--lang">${esc(LANG_LABEL[c.language])}</span>`,
    `<span class="badge">${esc(LEVEL_LABEL[c.level])}</span>`,
    `<span class="badge">${esc(COST_LABEL[c.cost])}</span>`,
    `<span class="badge">${esc(FORMAT_LABEL[c.format])}</span>`,
    certBadge,
    ...c.themes.map((t) => `<span class="badge">${esc(t)}</span>`),
  ].join("");
  return `      <article class="card${c.featured ? " card--featured" : ""}"
        data-lang="${esc(c.language)}"
        data-level="${esc(c.level)}"
        data-cost="${esc(c.cost)}"
        data-format="${esc(c.format)}"
        data-duration="${esc(durationBin(c.duration_hours))}"
        data-platform="${esc(slugify(c.platform))}"
        data-cert="${c.certificate ? "sim" : "nao"}"
        data-themes="${esc(c.themes.map(slugify).join(" "))}">${featuredTag}
        <div class="title-row">
          <h2>${titleInner}</h2>
          ${dur}
        </div>
        <p class="platform">${esc(c.platform)}</p>
        <p class="badges">${badges}</p>
        <p class="summary">${esc(c.summary)}</p>
        ${cta}
      </article>`;
}

/** Monta um <select> de filtro. Retorna "" se houver <2 opções (dropdown inútil). */
function renderFilter(id: string, label: string, opts: Array<{ value: string; label: string }>): string {
  if (opts.length < 2) return "";
  const options = opts.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join("");
  return `      <label>${esc(label)}
        <select id="${id}"><option value="">Todos</option>${options}</select>
      </label>`;
}

/** Opções de faceta de ENUM FECHADO (idioma, nível, custo, formato, duração,
 * certificado) — nunca plataforma/tema, que podem ser exclusivos de um curso
 * gated. #8470: derivadas do CATÁLOGO COMPLETO, não do recorte visível do
 * teaser — um valor de enum já está hardcoded no código-fonte (LEVEL_LABEL,
 * FORMAT_LABEL etc.), então listar que ele existe não vaza nada sobre QUAIS
 * cursos gated o têm (mesma disciplina de `buildCursosFaq`: só agregado,
 * nunca curso individual). Antes do #8470 essas 6 opções eram derivadas de
 * `visible` dentro de `renderPageBody` — como o teaser mostra só ~20% do
 * catálogo, uma composição pouco diversa nesse recorte fazia até 4 dos 8
 * dropdowns sumirem (regra de `renderFilter`: <2 valores distintos = "" ),
 * mesmo quando o catálogo completo tinha variedade real. */
export interface FacetOpts {
  lang: Array<{ value: string; label: string }>;
  level: Array<{ value: string; label: string }>;
  cost: Array<{ value: string; label: string }>;
  format: Array<{ value: string; label: string }>;
  duration: Array<{ value: string; label: string }>;
  cert: Array<{ value: string; label: string }>;
}

function computeFacetOpts(courses: Course[]): FacetOpts {
  const distinct = <T extends string>(vals: T[]) => [...new Set(vals)];
  return {
    lang: distinct(courses.map((c) => c.language)).map((v) => ({ value: v, label: LANG_LABEL[v] })),
    level: (["iniciante", "intermediario", "avancado"] as Level[])
      .filter((l) => courses.some((c) => c.level === l))
      .map((v) => ({ value: v, label: LEVEL_LABEL[v] })),
    cost: (["free", "paid", "subscription"] as Cost[])
      .filter((x) => courses.some((c) => c.cost === x))
      .map((v) => ({ value: v, label: COST_LABEL[v] })),
    format: (["video", "texto", "hands-on"] as Format[])
      .filter((f) => courses.some((c) => c.format === f))
      .map((v) => ({ value: v, label: FORMAT_LABEL[v] })),
    duration: (["curto", "medio", "longo"] as DurationBin[])
      .filter((d) => courses.some((c) => durationBin(c.duration_hours) === d))
      .map((v) => ({ value: v, label: DURATION_LABEL[v] })),
    cert: [
      { value: "sim", label: "Com certificado" },
      { value: "nao", label: "Sem certificado" },
    ].filter((o) => courses.some((c) => (c.certificate ? "sim" : "nao") === o.value)),
  };
}

/**
 * Renderiza a página completa no design editorial diar.ia.br. Pure — recebe os
 * cursos, devolve HTML 100% self-contained (Georgia é system font — sem fonte externa).
 */
export function renderCursosPage(courses: Course[], mode: CursosRenderMode = "full"): string {
  // #4052/#4305: no teaser, os cursos gated NÃO entram no render de forma
  // alguma — nem título, nem plataforma, nem tema/contagem nos filtros. O
  // catálogo completo morre AQUI: `renderPageBody` recebe só os visíveis e a
  // contagem dos escondidos, então nenhuma derivação lá dentro consegue
  // alcançar um curso fechado nem por engano — `courses` não existe naquele
  // escopo. A primeira versão do gate errou exatamente assim (condicional
  // repetida em cada derivação, uma delas esquecida), e comentário não segura
  // isso; escopo segura.
  //
  // #4558 Parte B: intro/FAQ GEO são a ÚNICA exceção deliberada — contagens
  // AGREGADAS do catálogo completo (idioma, certificado, plataforma), nunca
  // título/link/tema de curso individual. Mesma categoria de informação que
  // o banner de gate já expõe ("Mais N cursos curados"), só que quebrada em
  // mais dimensões. Por isso são computadas AQUI (onde `courses` completo
  // ainda existe) e passadas como STRING/array já pronto pra
  // `renderPageBody` — o boundary de "curso individual nunca atravessa"
  // continua intacto, só o agregado atravessa.
  const openIds = new Set((mode === "teaser" ? selectOpenCourses(courses) : courses).map((c) => c.id));
  // #10497: `featured` sempre como 1º card (nos dois modos), mesmo que o seed
  // o coloque em outra posição. O filtro client-side só alterna `display`,
  // nunca reordena — então, com qualquer filtro que o inclua, ele segue 1º.
  const visible = orderForRender(courses).filter((c) => openIds.has(c.id));
  // #8470: opções de faceta de ENUM (idioma/nível/custo/formato/duração/cert)
  // vêm do CATÁLOGO COMPLETO, não de `visible` — ver `computeFacetOpts`.
  const facetOpts = computeFacetOpts(courses);
  // #8470 Parte C: a prosa GEO só cita um filtro que de fato renderiza — mesmo
  // critério ≥2 valores distintos de `renderFilter`. Plataforma usa `visible`
  // (o mesmo recorte que alimenta o dropdown de fato); os outros 4 usam
  // `facetOpts` (catálogo completo).
  const availableFilterLabels = [
    facetOpts.lang.length >= 2 && "idioma",
    facetOpts.level.length >= 2 && "nível",
    facetOpts.cost.length >= 2 && "custo", // #10497: aponta pro filtro no lugar da contagem de gratuitos que saiu da prosa
    facetOpts.format.length >= 2 && "formato",
    facetOpts.duration.length >= 2 && "duração",
    distinctPlatforms(visible).length >= 2 && "plataforma",
  ].filter((v): v is string => typeof v === "string");
  const geoIntroHtml = renderGeoIntro(courses, availableFilterLabels);
  const geoFaq = buildCursosFaq(courses);
  return renderPageBody(visible, courses.length - visible.length, mode, geoIntroHtml, geoFaq, facetOpts);
}

/**
 * Corpo do render. Recebe SÓ os cursos visíveis — nunca o catálogo completo
 * (ver `renderCursosPage`). `hiddenCount` é a única informação NUMÉRICA
 * sobre os fechados que atravessa a fronteira; `geoIntroHtml`/`geoFaq` são
 * agregados GEO já renderizados/computados no caller (ver nota acima) —
 * strings/estruturas prontas, nunca objetos `Course` individuais. `facetOpts`
 * (#8470) é a 2ª exceção deliberada do mesmo tipo: as 6 opções de ENUM
 * FECHADO (idioma/nível/custo/formato/duração/certificado), computadas no
 * caller a partir do catálogo completo — plataforma e tema continuam
 * derivados de `visible` aqui dentro, porque esses dois podem ser exclusivos
 * de um curso gated (mesma fronteira anti-leak de sempre).
 */
function renderPageBody(
  visible: Course[],
  hiddenCount: number,
  mode: CursosRenderMode,
  geoIntroHtml: string,
  geoFaq: GeoFaqItem[],
  facetOpts: FacetOpts,
): string {
  const cards = visible.map(renderCard).join("\n");
  // #4052: banner de gate — só no modo teaser, e só quando há pelo menos 1
  // curso fechado (se um dia o catálogo couber inteiro na cota aberta, o
  // banner não faz sentido e não aparece).
  const gateBanner =
    mode === "teaser" && hiddenCount > 0
      ? `  <div class="gate-banner">
    <div class="wrap gate-banner-wrap">
      <p>🔒 Mais ${hiddenCount} ${hiddenCount === 1 ? "curso curado" : "cursos curados"} para assinantes da diar.ia.br.</p>
      <form id="gate-banner-form" class="gate-banner-form" novalidate>
        <input type="email" id="gate-banner-email" name="email" placeholder="seu@email.com" aria-label="E-mail" autocomplete="email" required>
        <input type="text" name="website" class="gate-banner-hp" tabindex="-1" autocomplete="off" aria-hidden="true">
        <button type="submit" id="gate-banner-submit">Desbloquear</button>
      </form>
      <p class="gate-banner-msg" id="gate-banner-msg" role="status"></p>
      <p class="gate-banner-alt"><a href="/gate">Ainda não assina a diar.ia.br? Cadastre-se aqui</a></p>
    </div>
  </div>
`
      : "";

  // #8470 (decisão do editor, 19/09/2026): com as opções de faceta vindo do
  // catálogo completo, um filtro (ex: Nível → Avançado) pode zerar a lista
  // de cursos ABERTOS no teaser mesmo quando o catálogo completo tem cursos
  // com esse valor. Estado vazio vira gancho de conversão em vez de dead
  // end — nunca marca a <option> como "(só para assinantes)" (decisão
  // descartada: vazaria em que dimensões existe conteúdo gated, mais do que
  // o banner de topo já diz). No modo `full` (pós-gate) o comportamento é
  // idêntico a antes — não há filtro que zere sem realmente não haver curso.
  const emptyMessageHtml =
    mode === "teaser" && hiddenCount > 0
      ? `Nenhum dos cursos abertos bate com esses filtros. O catálogo completo tem ${
          visible.length + hiddenCount
        } cursos. <a href="/gate">Assine para ver todos</a>`
      : "Nenhum curso com esses filtros.";

  // #8470: as 6 opções de enum fechado vêm do CATÁLOGO COMPLETO (`facetOpts`,
  // computado no caller) — só plataforma/tema seguem derivados de `visible`,
  // porque só esses dois podem ser exclusivos de um curso gated.
  const { lang: langOpts, level: levelOpts, cost: costOpts, format: formatOpts, duration: durOpts, cert: certOpts } =
    facetOpts;
  const platOpts = distinctPlatforms(visible).map((p) => ({ value: slugify(p), label: p }));
  const themeOpts = distinctThemes(visible).map((t) => ({ value: slugify(t), label: t }));
  // review #1891: mapa COMPLETO slug→label (todos os temas) embutido no script.
  // Sem ele, rebuildThemes lia o label das <option> ATUAIS — que encolhem a cada
  // rebuild — e um narrow-then-widen (ex: idioma EN→PT) mostrava o slug cru.
  const themeLabelJson = JSON.stringify(Object.fromEntries(themeOpts.map((o) => [o.value, o.label]))).replaceAll(
    "<",
    "\\u003c",
  ); // </script>-safe embed

  const filters = [
    renderFilter("f-lang", "Idioma", langOpts),
    renderFilter("f-level", "Nível", levelOpts),
    renderFilter("f-cost", "Custo", costOpts),
    renderFilter("f-format", "Formato", formatOpts),
    renderFilter("f-duration", "Duração", durOpts),
    renderFilter("f-platform", "Plataforma", platOpts),
    renderFilter("f-cert", "Certificado", certOpts),
    renderFilter("f-theme", "Tema", themeOpts),
  ]
    .filter(Boolean)
    .join("\n");

  const html = `<!DOCTYPE html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${PAGE_TITLE}</title>
${renderSeoMeta({ title: PAGE_TITLE, description: PAGE_DESCRIPTION, url: PAGE_URL })}
${renderAnalyticsHead()}
${renderGeoJsonLd({
  pageUrl: PAGE_URL,
  headline: PAGE_TITLE,
  description: PAGE_DESCRIPTION,
  datePublished: GEO_CONTENT_DATE,
  dateModified: GEO_CONTENT_DATE,
  faq: geoFaq,
})}
<style>
${renderCuradoriaRootStyles()}

${renderCuradoriaHeaderStyles()}

${renderCuradoriaFiltersBaseStyles()}
  .filters .wrap { padding-top: 0; padding-bottom: 0; }
  .filters-summary { display: none; }
  .filters-body { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 22px; padding-top: 16px; padding-bottom: 16px; }

  /* #3107: abaixo de ~700px os 8 dropdowns empilhavam em 5-6 linhas (~330px)
     sticky permanentemente no topo — ~40% da tela do mobile durante todo o
     scroll da lista. Colapsa num <details>/botão "Filtrar (N cursos)" de 1
     linha, sticky, expandindo só ao toque. Acima de 700px (desktop),
     comportamento inalterado — .filters-body sempre visível via a regra base
     acima, a media query abaixo só se aplica no recorte mobile. */
  @media (max-width: 700px) {
    .filters-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px;
      cursor: pointer; list-style: none; padding: 14px 0;
      font-family: ${SANS}; font-size: 13px; font-weight: 700; letter-spacing: 0.04em; color: var(--ink); }
    .filters-summary::-webkit-details-marker { display: none; }
    .filters-summary::after { content: '\\25BE'; color: var(--teal); font-size: 12px; }
    .filters-details[open] .filters-summary::after { content: '\\25B4'; }
    .filters-body { display: none; flex-direction: column; align-items: stretch; gap: 16px; padding: 4px 0 16px; }
    .filters-details[open] .filters-body { display: flex; }
    .filters-body .count { display: none; } /* contagem já aparece no botão "Filtrar (N cursos)" */
  }

${renderCuradoriaGridCardStyles()}
  .platform { font-family: ${SANS}; font-size: 12px; letter-spacing: 0.04em; color: var(--ink); margin: 6px 0 0; }
  .badge--cert { border-color: var(--ink); color: var(--ink); }
  /* #10497: card em destaque (sempre o 1º da grade). Contorno interno pra não
     mexer na métrica da grade (gap de 1px sobre o fundo --rule). */
  .card--featured { box-shadow: inset 0 0 0 2px var(--teal); }
  .featured-tag { font-family: ${SANS}; font-size: 11px; font-weight: 700; letter-spacing: 0.1em;
    text-transform: uppercase; color: var(--teal); margin: 0 0 10px; }
  /* #8470: estado vazio do teaser (filtro sem match) vira gancho de
     assinatura em vez de dead end — link precisa do mesmo tratamento visual
     dos outros CTAs de texto da página. */
  .empty a { color: var(--teal); font-weight: 700; text-decoration: underline; }

  /* #4052: banner de gate (teaser). Não existe estilo de "card bloqueado" —
     curso gated não é renderizado, só contabilizado no banner. */
  .gate-banner { background: var(--teal); color: #FFFFFF; padding: 14px 0; }
  .gate-banner .wrap { max-width: 1120px; }
  .gate-banner p { margin: 0; font-family: ${SANS}; font-size: 13px; }
  .gate-banner a { color: #FFFFFF; text-decoration: underline; font-weight: 700; }
  .gate-banner-wrap { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
  .gate-banner-form { display: flex; gap: 8px; flex: none; }
  .gate-banner-form input[type="email"] { padding: 7px 10px; border: 0; border-radius: 4px; font-size: 13px; font-family: ${SANS}; width: 220px; max-width: 46vw; }
  .gate-banner-form button { padding: 7px 14px; border: 0; border-radius: 4px; background: var(--ink); color: #FFFFFF; font-weight: 700; font-size: 13px; font-family: ${SANS}; cursor: pointer; }
  .gate-banner-form button:disabled { opacity: 0.6; cursor: default; }
  .gate-banner-hp { position: absolute !important; left: -9999px !important; width: 1px; height: 1px; overflow: hidden; }
  .gate-banner-msg { margin: 0; font-family: ${SANS}; font-size: 12px; min-height: 0; flex-basis: 100%; }
  .gate-banner-alt { margin: 0; font-family: ${SANS}; font-size: 12px; opacity: 0.9; }
  @media (max-width: 640px) { .gate-banner-wrap { flex-direction: column; align-items: flex-start; } .gate-banner-form { width: 100%; } .gate-banner-form input[type="email"] { width: auto; flex: 1; max-width: none; } }

${renderGeoFaqStyles()}

${CURSOS_EVENT_HIGHLIGHT ? renderEventHighlightStyles(SANS) : ""}

${renderCuradoriaFooterStyles()}
</style>
</head>
<body>
${gateBanner}  <header>
    <div class="wrap">
      <p class="eyebrow">diar.ia.br · Curadoria</p>
      <hr class="rule">
      <h1>Cursos sobre IA<span class="dot" aria-hidden="true">.</span></h1>
      <p class="tagline">5 minutos diários pra se manter atualizado e usar melhor as IAs</p>
${geoIntroHtml}
      <p class="lede">Todos os links levam direto à plataforma, onde ficam as condições de acesso e de certificado de cada curso.</p>
    </div>
  </header>
${renderEventHighlight(CURSOS_EVENT_HIGHLIGHT)}  <div class="filters">
    <div class="wrap">
      <details class="filters-details" id="filters-details">
        <summary class="filters-summary"><span id="filters-summary-label">Filtrar (${visible.length}${
          visible.length === 1 ? " curso" : " cursos"
        })</span></summary>
        <div class="filters-body">
${filters}
          <span class="count" id="count"></span>
        </div>
      </details>
    </div>
  </div>
  <main>
    <div class="wrap">
      <div class="grid" id="grid">
${cards}
        <p class="empty" id="empty" style="display:none">${emptyMessageHtml}</p>
      </div>
${renderGeoFaqSection(geoFaq, { sectionId: "faq-cursos" })}
    </div>
  </main>
  ${renderCuradoriaFooter(
    "diar.ia.br — curadoria de cursos sobre IA",
    `utm_source=${CURSOS_FOOTER_NAV_UTM.source}&utm_medium=${CURSOS_FOOTER_NAV_UTM.medium}`,
  )}
<script>
  (function () {
    var THEME_LABELS = ${themeLabelJson};
    var cards = Array.prototype.slice.call(document.querySelectorAll('.card'));
    var countEl = document.getElementById('count');
    var emptyEl = document.getElementById('empty');
    // #3107: label do botão mobile "Filtrar (N cursos)" — mesma contagem
    // filtrada de countEl, reusada abaixo em apply().
    var summaryLabelEl = document.getElementById('filters-summary-label');
    // Filtros simples (1 valor por card): id do select -> dataset key.
    var SIMPLE = { 'f-lang': 'lang', 'f-level': 'level', 'f-cost': 'cost', 'f-format': 'format', 'f-duration': 'duration', 'f-platform': 'platform', 'f-cert': 'cert' };
    function el(id) { return document.getElementById(id); }
    function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
    var fTheme = el('f-theme');
    // #1745: dropdown de Tema dinâmico — só temas com >=1 curso no recorte dos
    // outros filtros ativos, pra nenhuma opção zerar a lista. Preserva seleção.
    function matchesExceptTheme(c) {
      for (var id in SIMPLE) {
        var sel = el(id);
        if (sel && sel.value && c.dataset[SIMPLE[id]] !== sel.value) return false;
      }
      return true;
    }
    function rebuildThemes() {
      if (!fTheme) return;
      var set = {};
      cards.forEach(function (c) {
        if (matchesExceptTheme(c)) (c.dataset.themes || '').split(' ').forEach(function (t) { if (t) set[t] = 1; });
      });
      // value -> label vem do mapa COMPLETO embutido (THEME_LABELS), não das options
      // atuais — senão um rebuild anterior que encolheu as options apagaria o label.
      var themes = Object.keys(set).sort(function (a, b) { return (THEME_LABELS[a] || a).localeCompare(THEME_LABELS[b] || b, 'pt-BR'); });
      var cur = fTheme.value;
      var keep = themes.indexOf(cur) >= 0 ? cur : '';
      fTheme.innerHTML = '<option value="">Todos</option>' + themes.map(function (t) { return '<option value="' + esc(t) + '">' + esc(THEME_LABELS[t] || t) + '</option>'; }).join('');
      fTheme.value = keep;
    }
    function apply() {
      var theme = fTheme ? fTheme.value : '', visible = 0;
      cards.forEach(function (c) {
        var ok = matchesExceptTheme(c)
          && (!theme || (' ' + (c.dataset.themes || '') + ' ').indexOf(' ' + theme + ' ') !== -1);
        c.style.display = ok ? '' : 'none';
        if (ok) visible++;
      });
      countEl.textContent = visible + (visible === 1 ? ' curso' : ' cursos');
      emptyEl.style.display = visible === 0 ? '' : 'none';
      if (summaryLabelEl) summaryLabelEl.textContent = 'Filtrar (' + visible + (visible === 1 ? ' curso)' : ' cursos)');
    }
    Object.keys(SIMPLE).forEach(function (id) {
      var sel = el(id);
      if (sel) sel.addEventListener('change', function () { rebuildThemes(); apply(); });
    });
    if (fTheme) fTheme.addEventListener('change', apply);
    apply();
  })();
  // #4052 (banner de gate): tenta /gate/verify (assinante já ativo ->
  // desbloqueia sem sair da página). Sem match, manda pro /gate completo
  // (que tem o form de cadastro com opt-in) em vez de tentar caber o
  // cadastro inteiro no banner.
  (function () {
    var form = document.getElementById('gate-banner-form');
    if (!form) return;
    var msg = document.getElementById('gate-banner-msg');
    var btn = document.getElementById('gate-banner-submit');
    function setMsg(text) { msg.textContent = text; }
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      btn.disabled = true;
      var email = document.getElementById('gate-banner-email').value.trim();
      var website = form.website.value;
      setMsg('Verificando…');
      fetch('/gate/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, website: website }),
      }).then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (r) {
          btn.disabled = false;
          if (r.data && r.data.ok) { setMsg('Verificado! Redirecionando…'); window.location.href = '/'; return; }
          if (r.status === 429) { setMsg('Muitas tentativas. Tente novamente em alguns minutos.'); return; }
          // #4305: 503 é erro NOSSO (gate mal configurado), não e-mail errado
          // da pessoa. Sem este ramo, uma falha de config manda o leitor
          // assinar de novo achando que o e-mail dele é que não presta.
          if (r.status === 503) { setMsg('O desbloqueio está temporariamente indisponível. Tente daqui a pouco.'); return; }
          setMsg('Não encontramos assinatura ativa com esse e-mail. Use o link abaixo pra assinar e desbloquear.');
        })
        .catch(function () { btn.disabled = false; setMsg('Erro de rede. Tente novamente.'); });
    });
  })();
</script>
</body>
</html>
`;
  // #8497 residual (host irmão): nav global no topo, URLs absolutas pro apex.
  return injectSiteNavAfterBodyOpen(html, {
    apexBase: DIARIA_APEX_URL,
    inheritHostTokens: true,
    ariaLabel: "Navegação principal",
  });
}

// #4052: módulo TS gerado (committed, mesmo padrão de
// workers/poll/src/ds-tokens.generated.ts) com o HTML FULL pré-renderizado —
// o Worker importa a constante em runtime, nunca re-renderiza a partir do
// seed (que não é lido em runtime Workers — sem fs). Regenerar junto do
// asset teaser sempre que o seed mudar; test/cursos-full-drift.test.ts
// trava o drift no CI.
const DEFAULT_GEN_FULL = resolve(ROOT, "workers/cursos/src/courses-full.generated.ts");

function renderGenFullModule(courses: Course[]): string {
  const html = renderCursosPage(courses, "full");
  return `/**
 * courses-full.generated.ts (#4052) — GERADO, NÃO EDITAR À MÃO.
 *
 * Fonte: seed/courses/cursos-ia.json -> scripts/build-cursos-page.ts --gen-full.
 * HTML completo (todos os cursos, sem gate) servido pelo Worker cursos SÓ
 * depois que o gate passa (verificação de assinante ativo ou cookie de
 * sessão válido) — nunca exposto como asset estático fetchable. Regenerar:
 *
 *   npx tsx scripts/build-cursos-page.ts --out workers/cursos/public/index.html --gen-full workers/cursos/src/courses-full.generated.ts
 *
 * test/cursos-full-drift.test.ts garante que este arquivo reflete o seed.
 */
export const CURSOS_FULL_HTML = ${JSON.stringify(html)};
`;
}

function main(): void {
  const argv = process.argv.slice(2);
  const check = argv.includes("--check");
  const outIdx = argv.indexOf("--out");
  const outPath = outIdx >= 0 ? resolve(argv[outIdx + 1]) : DEFAULT_OUT;
  const genFullIdx = argv.indexOf("--gen-full");
  const genFullPath = genFullIdx >= 0 ? resolve(argv[genFullIdx + 1]) : DEFAULT_GEN_FULL;

  let courses: Course[];
  try {
    courses = loadCourses();
  } catch (e) {
    console.error(`[build-cursos] ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }

  const v = validateCourses(courses);
  for (const w of v.warnings) process.stderr.write(`[build-cursos] ⚠ ${w}\n`);
  const open = selectOpenCourses(courses);
  process.stderr.write(
    `[build-cursos] ${courses.length} cursos (${open.length} abertos no teaser = ${courses.filter((c) => c.featured).length} em destaque + floor(${TEASER_OPEN_RATIO}×${courses.filter((c) => !c.featured).length} curados); ${courses.length - open.length} só pra assinante); ${distinctThemes(courses).length} temas; ${distinctPlatforms(courses).length} plataformas.\n`,
  );

  if (check) {
    process.stderr.write("[build-cursos] --check: não escreve.\n");
    return;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileAtomic(outPath, renderCursosPage(courses, "teaser"));
  process.stderr.write(`[build-cursos] escrito (teaser): ${outPath}\n`);

  mkdirSync(dirname(genFullPath), { recursive: true });
  writeFileAtomic(genFullPath, renderGenFullModule(courses));
  process.stderr.write(`[build-cursos] escrito (full, gerado): ${genFullPath}\n`);

  console.log(outPath);
}

if (isMainModule(import.meta.url)) {
  main();
}
