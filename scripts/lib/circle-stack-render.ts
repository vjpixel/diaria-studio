/**
 * circle-stack-render.ts (#10904)
 *
 * Monta (em Markdown) o post da edição semanal da diar.ia.br para o espaço "Radar de
 * Notícias Stack" (Circle da Stack) a partir da seleção por interesse dos
 * alunos (`circle-stack-select.ts`, gravada em
 * `data/weekly/{cycle}/_internal/circle-stack-selection.json`).
 *
 * Estrutura (#11186): título = título do D1 · abertura (resumo da semana com
 * a 1ª frase de cada destaque, ver `circleStackSummaryOpening`) · principal vídeo
 * da semana, se medido (#12081), com descrição opcional · Destaques da semana (#14420: título sem link,
 * "Edição de DD/MM" com link para o destaque na edição da diar.ia.br e só o 1º parágrafo do corpo; o
 * e-mail aos apoiadores mantém o título com link da fonte) · Lançamentos · Use melhor · Radar (#14420:
 * título sem link da fonte, data com link para a edição; o e-mail mantém o link da fonte) ·
 * Outros destaques da semana (só o que não apareceu acima; o e-mail omite, #12550) · última linha ("Assine a diar.ia.br. Chega de segunda a
 * sexta...", link e fecho na mesma linha).
 *
 * Sem capa por destaque: o contrato do webhook da Stack não aceita imagem no
 * texto (`buildStackPostPayload` recusa `![](...)`, `stack-webhook.ts`). A capa
 * 2:1 da estrutura alvo do #11186 depende de a Stack aceitar imagem.
 *
 * `stackNote` (opcional, por item): texto escrito para o público da Stack
 * (o ângulo de quem constrói). Nos itens de lista, SUBSTITUI a descrição
 * (`body`). Nos destaques é ignorado: título e 1º parágrafo do corpo saem
 * iguais aos da diária (pedido do editor, 23/10/2026 — poupa revisão; #14420
 * cortou o resto do corpo e o "Por que isso importa").
 * Nunca é gerado aqui — vem preenchido na seleção.
 *
 * Regras herdadas da newsletter (context/editorial-rules.md):
 *   - "Por que isso importa" não sai mais em canal nenhum (#14420).
 *   - Nunca seta (→/←) em link ou CTA (#9721).
 *   - Título do item entra literal, exceto colchetes (viram parênteses) e barra
 *     invertida (escapada), para não quebrar o Markdown (rótulo de link no
 *     e-mail, negrito na lista do Circle).
 *
 * UTM do canal: `utm_source=stack&utm_medium=circle&
 * utm_campaign=stack-{cycle}&utm_content=edicao|cta-fim` — só nos links
 * para a diar.ia.br. Link de fonte (só no e-mail, #14420) sai sem UTM, como na newsletter.
 */
import { formatPlanoGratuitoSelo, type PlanoGratuitoSelo } from "./plano-gratuito-selo.ts";

export const CIRCLE_STACK_UTM_SOURCE = "stack";
export const CIRCLE_STACK_UTM_MEDIUM = "circle";
export const CIRCLE_STACK_SUBSCRIBE_BASE_URL = "https://diar.ia.br";

export type CircleStackUtmContent = "edicao" | "cta-fim" | "video";

/** #12081: título da seção do vídeo da semana (link no título do vídeo). #13023: apresentado como "principal vídeo da semana"; a seleção continua sendo o mais visto (`top-edition-video.ts`). */
/** Título da seção do vídeo: segue o formato das demais (## seção, ### título com link, parágrafo). */
export const CIRCLE_STACK_VIDEO_LEAD = "## Principal vídeo da semana";

/**
 * Abertura de reserva: só entra quando nenhum destaque rende uma frase de
 * resumo (`circleStackSummaryOpening` devolve null).
 */
export const DEFAULT_CIRCLE_STACK_OPENING =
  "A edição semanal da diar.ia.br para quem constrói com IA: o que saiu na semana sobre ferramentas, agentes, automação e produto.";

/** Fecho fixo do parágrafo de resumo da semana (#11186). */
export const CIRCLE_STACK_SUMMARY_TAIL = "Abaixo, o que importa para quem constrói com IA.";

/** Teto de uma frase de resumo; acima disso o destaque fica fora da abertura. */
export const CIRCLE_STACK_SUMMARY_SENTENCE_MAX = 280;

/** Cauda da última linha, logo depois de "[Assine a diar.ia.br](url). " — não é parágrafo solto. */
export const DEFAULT_CIRCLE_STACK_CLOSING =
  "Chega de segunda a sexta, de graça, no seu e-mail.";

/** Rótulo do link de assinatura; abre a última linha: "[Assine a diar.ia.br](url). {closing}". */
const CTA_FIM_LABEL = "Assine a diar.ia.br";

export interface CircleStackItem {
  editionDate: string;
  url: string;
  title: string;
  /** Título como veio da edição (#11005), para auditoria quando `title` foi traduzido. */
  titleOriginal?: string;
  /**
   * O editor confirmou o `title` como está mesmo sem sinal de português (nome
   * de produto, #11161). Sem isso, o `--publish` recusa título sem acento nem
   * palavra funcional do português ("Codex Launch Notes").
   */
  titleReviewed?: boolean;
  /**
   * #12553: título que o `stack-title-translator` gravou. Enquanto `title` for
   * igual a ele (e sem `titleReviewed`), o aviso "Título traduzido — revisar"
   * segue de pé; título reescrito à mão deixa de ser aviso.
   */
  titleTranslated?: string;
  body: string;
  why: string;
  stackNote?: string;
  /**
   * #14538: selo "Plano gratuito: sim/não" do item, gravado pelo `/diaria-stack`
   * só com o trecho literal da fonte oficial (`parseStackCopy` confere). Sai
   * no fim da descrição, no Circle e no e-mail (Atualiza AI).
   */
  planoGratuito?: PlanoGratuitoSelo;
  /**
   * Posição do destaque na edição de origem (1..3). Quando presente, o link
   * "Edição de DD/MM" do Circle (#14420) vai direto ao destaque (`/p/{slug}#dN`, #11003) em
   * vez do topo da página. Ausente (seleção antiga, item de seção) = topo.
   */
  destaqueN?: number;
  /** Item posto pelo editor com `publish-circle-stack.ts --swap/--with` (#14851), não pela seleção automática. */
  manual?: boolean;
}

export interface CircleStackEdition {
  editionDate: string;
  url: string;
  destaques: string[];
}

/** Shape de `circle-stack-selection.json` que o render consome. */
export interface CircleStackSelection {
  cycle: string;
  contentWindow: string[];
  destaques: CircleStackItem[];
  lancamentos: CircleStackItem[];
  useMelhor: CircleStackItem[];
  radar: CircleStackItem[];
  weeklyEditions: CircleStackEdition[];
  /**
   * Abertura escrita à mão na seleção (#11186). Vence o resumo automático;
   * perde para `--opening-file`. Ausente/vazia = resumo automático.
   */
  opening?: string;
  /**
   * #12081: o horizontal do D1 mais visto entre as edições da semana, medido
   * pela YouTube Data API ao montar a seleção (`top-edition-video.ts`).
   * Ausente = sem linha do vídeo (sem vídeo na semana, ou views não medidas).
   */
  video?: CircleStackVideo;
  /**
   * #12557: itens que o editor descartou da semana. Cada entrada casa por
   * `url` ou por `title` (comparado sem caixa e sem espaço repetido, também
   * contra `titleOriginal`). Sai de Destaques, Lançamentos, Use melhor, Radar
   * E de "Outros destaques da semana" — sem isso, o destaque diário tirado à
   * mão do Radar voltava ali. "Outros destaques" só tem títulos, então a
   * entrada só por `url` tira o item de lá enquanto ele ainda está numa seção
   * da seleção; para valer sempre, gravar o `title`.
   */
  excluded?: CircleStackExclusion[];
}

/** #12557: um item descartado — `url` e/ou `title` (pelo menos um). */
export interface CircleStackExclusion {
  url?: string;
  title?: string;
  /** Motivo, livre (só para o editor). */
  note?: string;
}

export interface CircleStackVideo {
  title: string;
  url: string;
  editionDate: string;
  views?: number;
  /** Texto curto sobre o que o vídeo entrega ao público (pedido do editor, 09/11/2026); opcional, escrito pelo `stack-writer` só com fatos do destaque comentado (#12549 item 6) e editável à mão. */
  description?: string;
}

/** #12538: canal de distribuição do post além do Circle (ver `CircleStackRenderOptions.channel`). */
export interface CircleStackChannel {
  utmSource: string;
  utmMedium: string;
  omitSubscribeCta?: boolean;
  /** Tira a seção "Outros destaques da semana" (pedido do editor, 09/11/2026, #12550): o e-mail aos apoiadores não a leva. */
  omitOtherHighlights?: boolean;
  /**
   * #14420: mantém o título de cada item linkando a FONTE original (formato
   * anterior). Só o e-mail aos apoiadores usa; no Circle (canal ausente) o
   * título sai sem link e a linha "Edição de DD/MM" leva à edição da diar.ia.br.
   */
  linkTitlesToSource?: boolean;
}

export interface CircleStackRenderOptions {
  opening?: string;
  closing?: string;
  /** Link de assinatura alternativo (ex: link rastreado da própria Stack). Sem UTM adicionada se informado. */
  subscribeUrl?: string;
  /**
   * #12538: canal do mesmo post fora do Circle (e-mail Kit aos apoiadores
   * Núcleo). Troca `utm_source`/`utm_medium` pelos do canal nos links que
   * levam UTM (edição e vídeo; `utm_campaign`/`utm_content` ficam) e, com
   * `omitSubscribeCta`, tira a última linha "Assine a diar.ia.br" — quem
   * recebe já é assinante e apoiador. Ausente = Circle, como sempre.
   */
  channel?: CircleStackChannel;
}

export interface CircleStackRendered {
  title: string;
  /** Corpo em Markdown — o webhook da Stack remove HTML. */
  markdown: string;
}

export function circleStackCampaign(cycle: string): string {
  return `stack-${cycle}`;
}

/**
 * Pure (#13105): textos da seleção que vêm de uma edição, com a edição — base
 * do guard escopado do erro intencional (`segmentTextByEdition`). Abertura e
 * fecho ficam de fora: não têm edição de origem.
 */
export function circleStackSelectionAttributedTexts(
  sel: CircleStackSelection,
): Array<{ edition: string; texts: string[] }> {
  const items = [...sel.destaques, ...sel.lancamentos, ...sel.useMelhor, ...sel.radar];
  return [
    ...items.map((it) => ({ edition: it.editionDate, texts: [it.title, it.body, it.why, it.stackNote ?? ""] })),
    ...sel.weeklyEditions.map((e) => ({ edition: e.editionDate, texts: e.destaques })),
    ...(sel.video ? [{ edition: sel.video.editionDate, texts: [sel.video.title, sel.video.description ?? ""] }] : []),
  ];
}

/** Pure: adiciona o triplo UTM do canal + `utm_content`. `channel` troca source/medium (#12538). */
export function buildCircleStackUrl(
  baseUrl: string,
  cycle: string,
  content: CircleStackUtmContent,
  channel?: Pick<CircleStackChannel, "utmSource" | "utmMedium">,
): string {
  const u = new URL(baseUrl);
  u.searchParams.set("utm_source", channel?.utmSource ?? CIRCLE_STACK_UTM_SOURCE);
  u.searchParams.set("utm_medium", channel?.utmMedium ?? CIRCLE_STACK_UTM_MEDIUM);
  u.searchParams.set("utm_campaign", circleStackCampaign(cycle));
  u.searchParams.set("utm_content", content);
  return u.toString();
}

/**
 * Pure: aponta a URL da edição para o destaque N (`#dN`, âncora gravada por
 * `site-destaque-anchors.ts`, #11003). Fora de 1..3 devolve a URL intacta —
 * âncora inexistente só deixaria o leitor no topo, mas não há por que gravar
 * um fragmento que a página não tem.
 */
export function withDestaqueAnchor(url: string, destaqueN: number | undefined): string {
  if (destaqueN === undefined || !Number.isInteger(destaqueN) || destaqueN < 1 || destaqueN > 3) return url;
  const u = new URL(url);
  u.hash = `d${destaqueN}`;
  return u.toString();
}

/** Pure: `AAMMDD` → `DD/MM`. */
export function ddmm(aammdd: string): string {
  if (!/^\d{6}$/.test(aammdd)) throw new Error(`AAMMDD inválido: ${aammdd}`);
  return `${aammdd.slice(4, 6)}/${aammdd.slice(2, 4)}`;
}

/**
 * Pure: título do post — repete o título do 1º destaque do post (`sel.destaques[0]`, ordem da seleção;
 * não é o `destaqueN === 1` da diária). Pedido do editor 26/10/2026, antes era "Semana de DD/MM".
 * Título vazio cai no "Semana de DD/MM" da segunda da semana de conteúdo.
 */
export function circleStackTitle(contentWindow: string[], d1Title?: string): string {
  if (contentWindow.length === 0) throw new Error("contentWindow vazio");
  const d1 = d1Title?.replace(/\s+/g, " ").trim();
  if (d1) return d1;
  return `Semana de ${ddmm(contentWindow[0])}`;
}

/** Pure: rótulo de link sem colchetes (quebrariam a sintaxe `[rótulo](url)`). */
function mdLabel(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\[/g, "(").replace(/\]/g, ")").replace(/\s+/g, " ").trim();
}

/** Pure: URL segura dentro de `( )` do Markdown. */
function mdUrl(u: string): string {
  return u.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/\s/g, "%20");
}

function link(href: string, label: string): string {
  return `[${mdLabel(label)}](${mdUrl(href)})`;
}

/** Pure: parágrafos separados por uma ou mais quebras de linha. */
function paragraphs(text: string): string[] {
  return text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
}

/** Pure: tira a marcação Markdown que não cabe numa frase corrida (negrito, itálico, link). */
function plainText(s: string): string {
  return s
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Pure (#11186): primeira frase do primeiro parágrafo de um texto. Corta no
 * primeiro `.`/`!`/`?`/`…` seguido de espaço e maiúscula (ou do fim do
 * parágrafo); "1.000" e "US$ 0,04" não cortam porque não têm espaço depois do
 * ponto. Acima de `CIRCLE_STACK_SUMMARY_SENTENCE_MAX` devolve null.
 */
export function firstSentence(text: string): string | null {
  const para = plainText(paragraphs(text)[0] ?? "");
  if (!para) return null;
  const m = /[.!?…](?=\s+["“(]?[A-ZÀ-ÖØ-Þ])/u.exec(para);
  let s = m ? para.slice(0, m.index + 1) : para;
  if (!/[.!?…]$/.test(s)) s += ".";
  return s.length <= CIRCLE_STACK_SUMMARY_SENTENCE_MAX ? s : null;
}

/**
 * Pure (#11186): parágrafo de abertura que resume a semana com os fatos dos
 * destaques — a primeira frase do corpo de cada um, na ordem do post, e o
 * fecho fixo. Determinístico de propósito (sem LLM): a frase de abertura do
 * corpo é a que o writer escreve para carregar o fato principal. Nenhum
 * destaque com frase utilizável = null (o render cai na abertura de reserva).
 */
export function circleStackSummaryOpening(destaques: Pick<CircleStackItem, "body">[]): string | null {
  const sentences = destaques.map((d) => firstSentence(d.body)).filter((s): s is string => s !== null);
  if (sentences.length === 0) return null;
  return [...sentences, CIRCLE_STACK_SUMMARY_TAIL].join(" ");
}

/** Pure: título normalizado para comparação (sem caixa, sem espaço repetido). */
export function normCircleStackTitle(t: string): string {
  return String(t).replace(/\s+/g, " ").trim().toLowerCase();
}

const EXCLUSION_SECTIONS = ["destaques", "lancamentos", "useMelhor", "radar"] as const;

/**
 * Pure (#12557): tira da seleção os itens de `excluded` — das quatro seções e
 * dos títulos de `weeklyEditions` (a fonte de "Outros destaques da semana").
 * Idempotente; sem `excluded` (ou lista vazia) devolve a própria seleção.
 * A entrada só por `url` também alcança "Outros destaques" quando o item ainda
 * está numa seção: o título dele (e o `titleOriginal`) entra no filtro.
 */
export function applyCircleStackExclusions<T extends CircleStackSelection>(sel: T): T {
  const ex = Array.isArray(sel.excluded) ? sel.excluded : [];
  if (ex.length === 0) return sel;
  const urls = new Set(ex.map((e) => e.url?.trim()).filter((u): u is string => !!u));
  const titles = new Set(ex.map((e) => (e.title ? normCircleStackTitle(e.title) : "")).filter(Boolean));
  const isExcluded = (it: CircleStackItem) =>
    urls.has(it.url.trim()) ||
    titles.has(normCircleStackTitle(it.title)) ||
    (typeof it.titleOriginal === "string" && titles.has(normCircleStackTitle(it.titleOriginal)));
  const dropTitles = new Set(titles);
  const next = { ...sel };
  for (const section of EXCLUSION_SECTIONS) {
    const items = sel[section] ?? [];
    for (const it of items) {
      if (!isExcluded(it)) continue;
      dropTitles.add(normCircleStackTitle(it.title));
      if (typeof it.titleOriginal === "string" && it.titleOriginal.trim()) dropTitles.add(normCircleStackTitle(it.titleOriginal));
    }
    next[section] = items.filter((it) => !isExcluded(it));
  }
  next.weeklyEditions = (sel.weeklyEditions ?? []).map((e) => ({
    ...e,
    destaques: e.destaques.filter((t) => !dropTitles.has(normCircleStackTitle(t))),
  }));
  return next;
}

/**
 * Pure (#11186): abertura do post — `--opening-file` > `opening` da seleção >
 * resumo dos destaques > reserva fixa. Exportada para a prévia HTML (#12555)
 * mostrar o mesmo texto que o post leva.
 */
export function resolveCircleStackOpening(sel: Pick<CircleStackSelection, "opening" | "destaques">, openingOverride?: string): {
  text: string;
  source: "arquivo" | "selecao" | "resumo" | "reserva";
} {
  const fromFile = openingOverride?.trim();
  if (fromFile) return { text: fromFile, source: "arquivo" };
  const fromSel = typeof sel.opening === "string" ? sel.opening.trim() : "";
  if (fromSel) return { text: fromSel, source: "selecao" };
  const summary = circleStackSummaryOpening(sel.destaques);
  if (summary) return { text: summary, source: "resumo" };
  return { text: DEFAULT_CIRCLE_STACK_OPENING, source: "reserva" };
}

/**
 * Pure: "Outros destaques da semana" (pedido do editor, 23/10/2026) — só os
 * destaques das edições que NÃO apareceram acima (comparação por título
 * normalizado). Data sem título restante some. Recebe a seleção já com as
 * exclusões aplicadas (#12557).
 */
export function circleStackOtherHighlights(sel: CircleStackSelection): { edition: CircleStackEdition; titles: string[] }[] {
  // #11186: o título da edição (weeklyEditions) é o original; item com `title` traduzido/reescrito
  // na seleção só é reconhecido pelo `titleOriginal` — sem ele, o D1 voltava em "Outros destaques".
  const shown = new Set(
    [...sel.destaques, ...sel.lancamentos, ...sel.useMelhor, ...sel.radar].flatMap((it) =>
      [it.title, it.titleOriginal].filter((t): t is string => typeof t === "string" && t.trim() !== "").map(normCircleStackTitle),
    ),
  );
  return sel.weeklyEditions
    .map((edition) => ({
      edition,
      titles: edition.destaques.map((t) => String(t).replace(/\s+/g, " ").trim()).filter((t) => t && !shown.has(normCircleStackTitle(t))),
    }))
    .filter((x) => x.titles.length > 0);
}

/**
 * Pure (#14420): URL da edição da diar.ia.br de onde o item saiu, casada por
 * `editionDate` em `weeklyEditions`. Null quando a edição não está na seleção
 * (o item então sai sem link nenhum, nunca com o da fonte).
 */
export function circleStackEditionUrl(sel: Pick<CircleStackSelection, "weeklyEditions">, editionDate: string): string | null {
  const e = (sel.weeklyEditions ?? []).find((x) => x.editionDate === editionDate);
  return e?.url?.trim() ? e.url.trim() : null;
}

/** Pure (#14420): "Edição de DD/MM", com link para a edição quando ela é conhecida. */
function editionLine(sel: CircleStackSelection, it: CircleStackItem, opts: CircleStackRenderOptions, destaqueN?: number): string {
  const label = `Edição de ${ddmm(it.editionDate)}`;
  const base = circleStackEditionUrl(sel, it.editionDate);
  if (!base) return label;
  return link(buildCircleStackUrl(withDestaqueAnchor(base, destaqueN), sel.cycle, "edicao", opts.channel), label);
}

/**
 * Pure (#14420): só o 1º parágrafo do corpo do destaque (Circle e e-mail).
 */
export function firstParagraph(text: string): string {
  return paragraphs(text)[0] ?? "";
}

function listSection(heading: string, items: CircleStackItem[], sel: CircleStackSelection, opts: CircleStackRenderOptions): string[] {
  if (items.length === 0) return [];
  const toSource = Boolean(opts.channel?.linkTitlesToSource);
  const lines = items.map((it) => {
    const base = (it.stackNote?.trim() || it.body.trim()).replace(/\s*\n+\s*/g, " ");
    // #14538: selo só com o trecho da fonte gravado (a seleção é validada antes do envio).
    const selo = it.planoGratuito?.trecho?.trim() ? formatPlanoGratuitoSelo(it.planoGratuito.valor, it.planoGratuito.planos) : null;
    const desc = selo ? `${base}${base && !/[.!?]$/.test(base) ? "." : ""}${base ? " " : ""}${selo}.` : base;
    if (toSource) return `- ${link(it.url, it.title)}${desc ? `: ${desc}` : ""}`;
    // #14420: no Circle o título não linka a fonte; a data leva à edição da diar.ia.br.
    // Título em negrito marca onde a descrição começa; o link da edição vem solto no fim,
    // sem parênteses em volta (formato que o conversor do webhook já reconhece: link precedido de espaço).
    return `- **${mdLabel(it.title)}**${desc ? `: ${desc}` : ""} ${editionLine(sel, it, opts)}`;
  });
  return [`## ${heading}`, lines.join("\n")];
}

/** Pure: monta título + corpo em Markdown do post (formato aceito pelo webhook da Stack). */
export function renderCircleStackPost(input: CircleStackSelection, opts: CircleStackRenderOptions = {}): CircleStackRendered {
  // #12557: item descartado pelo editor não sai em seção nenhuma, nem em "Outros destaques".
  const sel = applyCircleStackExclusions(input);
  if (sel.destaques.length === 0) throw new Error(`Seleção ${sel.cycle} sem destaques — nada a publicar`);

  const blocks: string[] = [];

  // #11186: --opening-file > `opening` da seleção > resumo dos destaques > reserva fixa.
  blocks.push(...paragraphs(resolveCircleStackOpening(sel, opts.opening).text));

  // #12081: o principal vídeo da semana (#13023; o mais visto, medido), como seção (## / ### com link / descrição), logo depois da abertura e antes dos destaques
  // (pedido do editor, 09/11/2026; antes ficava antes do CTA final).
  if (sel.video && sel.video.url.trim() && sel.video.title.trim()) {
    blocks.push(
      CIRCLE_STACK_VIDEO_LEAD,
      `### ${link(buildCircleStackUrl(sel.video.url, sel.cycle, "video", opts.channel), sel.video.title)}`,
    );
    if (sel.video.description?.trim()) blocks.push(...paragraphs(sel.video.description));
  }

  blocks.push(`## Destaques da semana`);
  for (const h of sel.destaques) {
    if (opts.channel?.linkTitlesToSource) {
      // E-mail aos apoiadores: título com link para a fonte, como antes (#14420 não muda o e-mail aqui).
      blocks.push(`### ${link(h.url, h.title)}`);
    } else {
      // #14420 (pedido do editor, 28/11/2026): no Circle o título não linka a fonte;
      // a linha "Edição de DD/MM" leva ao destaque na edição da diar.ia.br.
      blocks.push(`### ${mdLabel(h.title)}`, editionLine(sel, h, opts, h.destaqueN));
    }
    // #14420: só o 1º parágrafo do corpo, sem "Por que isso importa" (Circle e e-mail).
    const lead = firstParagraph(h.body);
    if (lead) blocks.push(lead);
  }

  blocks.push(...listSection("Lançamentos", sel.lancamentos, sel, opts));
  blocks.push(...listSection("Use melhor", sel.useMelhor, sel, opts));
  blocks.push(...listSection("Radar", sel.radar, sel, opts));

  // "Outros destaques da semana": só o que não apareceu acima (`circleStackOtherHighlights`).
  const others = circleStackOtherHighlights(sel);
  if (others.length > 0 && !opts.channel?.omitOtherHighlights) {
    blocks.push(`## Outros destaques da semana`);
    for (const { edition: e, titles } of others) {
      // Sem negrito em volta: o conversor do webhook da Stack não reconhece link dentro de **…**
      // e publica o Markdown cru (achado ao vivo, post de 23/10/2026).
      blocks.push(link(buildCircleStackUrl(e.url, sel.cycle, "edicao", opts.channel), ddmm(e.editionDate)));
      blocks.push(titles.map((t) => `- ${t}`).join("\n"));
    }
  }


  // Última linha do post: link de assinatura + ÚLTIMO parágrafo do fecho (pedido do editor, 23/10/2026).
  // Parágrafos anteriores do fecho (só com --closing-file de várias linhas) vêm antes, para o CTA
  // continuar sendo a última linha. `paragraphs()` nunca devolve vazio aqui (o default cobre fecho vazio).
  const title = circleStackTitle(sel.contentWindow, sel.destaques[0]?.title);
  if (opts.channel?.omitSubscribeCta) return { title, markdown: blocks.join("\n\n") };

  const subscribeHref = opts.subscribeUrl?.trim() || buildCircleStackUrl(CIRCLE_STACK_SUBSCRIBE_BASE_URL, sel.cycle, "cta-fim");
  const closingParas = paragraphs(opts.closing?.trim() || DEFAULT_CIRCLE_STACK_CLOSING);
  const closingLast = closingParas.pop() as string;
  blocks.push(...closingParas, `${link(subscribeHref, CTA_FIM_LABEL)}. ${closingLast}`);

  return { title, markdown: blocks.join("\n\n") };
}
