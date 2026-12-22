/**
 * daily-carousel-card.ts (#6005 Parte B)
 *
 * Transforma D1/D2/D3 do feed diário do Instagram de post estático (1 card
 * 4:5) em carrossel de 5 slides, benchmark "1 slide = 1 batida" (#6005,
 * padrões 1/7/9/11/12 de `context/instagram-benchmarks-5815.md`). Decisão do
 * editor (sessão 260824, issue #6005): **5 slides fixos**, 1 bloco de texto
 * por card. Desde o #12094 o texto dos cards é a seção `## d{N}-cards` que o
 * `social-writer` escreve à parte (3 blocos), separada da legenda `## d{N}`
 * (texto corrido do post); edição anterior ao #12094, sem `-cards`, cai na
 * legenda `## d{N}` como antes (`extractCarouselCardsBlock`,
 * `scripts/lib/extract-section.ts`).
 *
 * Composição fixa dos 5 slides:
 *   1. Capa — `04-{destaque}-4x5.jpg`, já gerado por `gen-social-card-4x5.ts`
 *      (foto + título overlay). Este módulo NÃO regenera esse arquivo — só
 *      referencia a URL já publicada pra ele (ver `resolveCarouselImageUrls`).
 *   2-4. 3 cards de parágrafo — texto puro (sem foto), 1 bloco de
 *      `## d{destaque}-cards` (fallback `## d{destaque}`) por card
 *      (`splitIntoParagraphCards`), quebrado em
 *      até 2 blocos visuais DENTRO do mesmo card quando houver ponto de corte
 *      viável (`splitParagraphIntoTwoBlocks`, #6136 item 2).
 *   5. CTA — texto puro, `DAILY_CAROUSEL_CTA_TITLE` (#14841; até 05/12/2026 era o copy de `INSTAGRAM_CTA_LINE`)
 *      — a legenda segue com `INSTAGRAM_CTA_LINE` (`social-cta-lines.ts`), o card não.
 *
 * Os 4 slides SEM foto (2-5) reusam o layout `buildFlatCardSvg`/`renderFlatCard`
 * de `weekly-flat-card.ts` (paleta clara canônica; título/corpo em TAMANHO
 * FIXO desde o #6078 — ver `DAILY_CAROUSEL_LAYOUT`. O auto-size continua
 * sendo o default do módulo e segue valendo pro carrossel SEMANAL)
 * — já é genérico o bastante (kicker/title/footer), não específico do
 * carrossel semanal apesar do nome do arquivo. Evita reimplementar SVG novo,
 * seguindo a própria recomendação do #6005 ("conferir antes de reimplementar
 * do zero").
 *
 * Diferente do carrossel semanal (upload direto pro KV, `resolveOrGenerate*`
 * com cache próprio): os cards diários são gerados como arquivo LOCAL na
 * pasta da edição (`04-{destaque}-carousel-{slot}-4x5.jpg`) por
 * `scripts/gen-carousel-cards.ts` no Stage 3, e sobem pro KV depois pelo
 * mesmo `upload-images-public.ts` (Stage 5c-pre) que já cuida dos demais
 * assets da edição — consistência com o resto do pipeline diário, que nunca
 * faz upload direto de dentro do Stage 3.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  renderFlatCard,
  measureFlatCardBody,
  stripInlineBold,
  type FlatCardText,
  type FlatCardLayout,
} from "./weekly-flat-card.ts";
import { splitBodyAndTags } from "./social-cta-lines.ts";
import { DAILY_CAROUSEL_BODY_SIZE } from "./daily-carousel-body-size.ts";
import type { CarouselCtaOverride } from "./instagram-test-override.ts"; // #8681
import { acquireLock, releaseLock } from "./file-lock.ts";
import { isCarouselSwipeIndicatorEnabled } from "./carousel-swipe-indicator.ts"; // #14861

// `DAILY_CAROUSEL_BODY_SIZE` mora em `daily-carousel-body-size.ts` (#11329):
// o critério do título do card 4x5 (`card-title-wrap.ts`) precisa dele sem
// carregar este módulo, que traz o `sharp` via `weekly-flat-card.ts`.
export { DAILY_CAROUSEL_BODY_SIZE };

/** Layout dos 4 slides sem foto do carrossel diário. */
export const DAILY_CAROUSEL_LAYOUT: FlatCardLayout = { mode: "fixed", size: DAILY_CAROUSEL_BODY_SIZE };

/**
 * Orientação de tamanho passada ao `social-writer` (`.claude/agents/`).
 * DELIBERADAMENTE abaixo do máximo que coube no histórico (321): o limite
 * real depende de quais palavras caem na quebra de linha, então o prompt
 * pede folga e o guard mecânico (`findOverflowingCarouselSlides`) é quem
 * decide de fato. Um número no prompt não substitui a medição.
 *
 * Reduzido de 300 para 260 no #6136 item 2: a quebra do corpo em 2 blocos
 * (`splitParagraphIntoTwoBlocks`) consome 1 das 12 linhas do teto do #6078
 * como respiro entre os blocos (11 restantes pro texto em vez de 12) — sem
 * reduzir a folga, a mesma contagem de caracteres que cabia em 62px antes
 * passaria a estourar com mais frequência. ~13% de corte (11/12) sobre 300
 * arredonda pra 260; não é uma remedição dos 219 parágrafos históricos do
 * #6078 (esse dado não muda retroativamente), é a mesma folga proporcional
 * aplicada ao espaço vertical que sobrou. Reavaliar com dado real (nova
 * medição de taxa de reescrita) é trabalho futuro, não bloqueante aqui.
 */
export const DAILY_CAROUSEL_PARAGRAPH_CHAR_TARGET = 260;

export const CAROUSEL_SLIDE_SLOTS = ["p1", "p2", "p3", "cta"] as const;
export type CarouselSlideSlot = (typeof CAROUSEL_SLIDE_SLOTS)[number];

/**
 * Destaques possíveis numa edição diária (2 ou 3, nunca 4 — regra editorial
 * do #3369). Union fechado pelo mesmo motivo que `CarouselSlideSlot`: chave
 * de carimbo digitada errada vira erro de compilação em vez de entrada órfã
 * que nunca mais é lida (review de tipos do #6068).
 */
export const DAILY_DESTAQUE_IDS = ["d1", "d2", "d3"] as const;
export type DailyDestaqueId = (typeof DAILY_DESTAQUE_IDS)[number];

/**
 * Capa do carrossel — slide 1, gerado por `gen-social-card-4x5.ts`, NUNCA por
 * este módulo. Existe aqui pra quem cruza os 5 slides (invariantes de Stage 4)
 * não remontar o nome à mão.
 */
export function carouselCoverFilename(destaque: string): string {
  return `04-${destaque}-4x5.jpg`;
}

/**
 * Pure: divide o corpo de um texto (sem hashtags — já passado por
 * `splitBodyAndTags`) em exatamente `target` parágrafos-card.
 *
 * Caso comum (texto do `social-writer` desde #6005 Parte B: exatamente 3
 * parágrafos separados por linha em branco) → passthrough direto, 1:1.
 *
 * Resiliente a desvio (edições antigas, texto editado manualmente no Studio):
 *   - MAIS parágrafos que `target`: mantém os primeiros `target - 1`, junta o
 *     resto num último parágrafo (nunca descarta conteúdo).
 *   - MENOS parágrafos que `target`: quebra o(s) parágrafo(s) mais longo(s)
 *     em sentenças, alternando o mais longo a cada iteração, até atingir
 *     `target` — quando não há mais sentenças pra dividir (texto de 1 frase
 *     só), para e retorna o que der, sempre menos que `target`, nunca vazio.
 *
 * (#14019) A divisão em sentenças corta a string ORIGINAL nos índices de fim
 * de sentença (`sentenceCutPositions`), nunca rejunta matches de regex: a
 * versão anterior remontava os cards só com os trechos que
 * `/[^.!?]+[.!?]+(?:\s+|$)/` casava, e tudo que a regex não casava sumia em
 * silêncio (resto sem ponto final, frase fechada por `."`/`.)`, trecho antes
 * de "GPT-5.5" ou "1.500"). Depois da divisão, `assertCardsCoverBody` confere
 * que os cards somam exatamente as palavras do corpo e lança se não somarem.
 *
 * Este caminho de redistribuição só vale para a legenda `## d{N}` usada como
 * fallback (edição sem `-cards`) e para os outros carrosséis que reusam o
 * módulo. O `## d{N}-cards` da diária precisa ter EXATAMENTE 3 parágrafos:
 * `gen-carousel-cards.ts` e o invariante `carousel-text-overflow` recusam
 * outra contagem antes de chegar aqui (`carouselCardsParagraphCountProblem`).
 */
export function splitIntoParagraphCards(body: string, target = 3): string[] {
  let paras = splitCardParagraphs(body);

  if (paras.length === 0) return [];
  if (paras.length === target) return paras;

  if (paras.length > target) {
    const head = paras.slice(0, target - 1);
    const tail = paras.slice(target - 1).join(" ");
    return [...head, tail];
  }

  // paras.length < target — divide o parágrafo mais longo em sentenças até
  // atingir target (ou esgotar sentenças divisíveis).
  while (paras.length < target) {
    let longestIdx = 0;
    for (let i = 1; i < paras.length; i++) {
      if (paras[i].length > paras[longestIdx].length) longestIdx = i;
    }
    const para = paras[longestIdx];
    const cuts = sentenceCutPositions(para);
    if (cuts.length === 0) break; // 1 sentença só — não dá pra dividir mais
    // Mesma regra de antes: com N sentenças, as ceil(N/2) primeiras ficam no 1º lado.
    const cutAt = cuts[Math.ceil((cuts.length + 1) / 2) - 1];
    const first = para.slice(0, cutAt).trim();
    const second = para.slice(cutAt).trim();
    if (!first || !second) break;
    paras.splice(longestIdx, 1, first, second);
  }
  assertCardsCoverBody(body, paras);
  return paras;
}

/** Pure: parágrafos do corpo (separados por linha em branco), com espaços colapsados. */
function splitCardParagraphs(body: string): string[] {
  return body
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * (#14019) Pure: índices (no próprio `text`) logo depois de cada fim de
 * sentença: `.`/`!`/`?`, com aspas ou parênteses de fechamento colados, seguido
 * de espaço. Mesma fronteira de `splitParagraphIntoTwoBlocks`, inclusive os
 * pontos que não fecham frase (abreviação, próxima palavra em minúscula,
 * #9790). Ponto colado em dígito ("GPT-5.5", "1.500") não é fronteira porque
 * não tem espaço depois. Nunca inclui o fim do texto.
 */
function sentenceCutPositions(text: string): number[] {
  const re = /[.!?]+(?:["'”’)\]]*)\s+/g;
  const cuts: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const pos = m.index + m[0].length;
    if (pos >= text.length) break;
    if (isNonTerminalPeriod(text, m.index, m[0], pos)) continue;
    cuts.push(pos);
  }
  return cuts;
}

/**
 * (#14019) Lança se os cards não somam exatamente as palavras do corpo. É a
 * rede contra a classe de bug que perdeu frases em silêncio: qualquer divisão
 * futura que descarte texto falha aqui, alto, em vez de rasterizar o card
 * cortado (o overflow media o texto já cortado e não acusava nada).
 */
function assertCardsCoverBody(body: string, cards: string[]): void {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const expected = norm(splitCardParagraphs(body).join(" "));
  const actual = norm(cards.join(" "));
  if (actual !== expected) {
    throw new Error(
      `splitIntoParagraphCards perderia texto ao dividir em cards (#14019): ` +
        `${expected.length} caracteres no corpo, ${actual.length} nos cards. ` +
        `Nenhum card foi montado; reparagrafar o texto em 03-social.md.`,
    );
  }
}

/** Quantos parágrafos o `## d{N}-cards` precisa ter: 1 por card (#12094, #14019). */
export const DAILY_CAROUSEL_CARD_PARAGRAPHS = 3;

/**
 * (#14019) Pure: parágrafos (separados por linha em branco) do texto dos
 * cards, sem o bloco de hashtags. É a contagem que
 * `carouselCardsParagraphCountProblem` confere.
 */
export function countCarouselCardParagraphs(text: string): number {
  return splitCardParagraphs(splitBodyAndTags(text).body).length;
}

/**
 * (#14019) Pure: mensagem de erro quando o texto do `## d{N}-cards` não tem
 * exatamente `DAILY_CAROUSEL_CARD_PARAGRAPHS` parágrafos; `null` quando tem.
 * Mesma filosofia do overflow (#6078): o texto que não se encaixa no formato
 * é REESCRITO pelo editor ou pelo `social-writer`, nunca redistribuído nem
 * cortado pelo código, porque isso muda o que o leitor vê no card sem
 * ninguém aprovar. Consumida por `gen-carousel-cards.ts` (aborta o Stage 3) e
 * pelo invariante `carousel-text-overflow` (Stages 2 e 4, antes do gate).
 */
export function carouselCardsParagraphCountProblem(destaque: string, sectionId: string, text: string): string | null {
  const n = countCarouselCardParagraphs(text);
  if (n === DAILY_CAROUSEL_CARD_PARAGRAPHS) return null;
  return (
    `${destaque}: '## ${sectionId}' tem ${n} parágrafo(s), e o carrossel precisa de exatamente ` +
    `${DAILY_CAROUSEL_CARD_PARAGRAPHS} (1 por card, separados por linha em branco). ` +
    `${n < DAILY_CAROUSEL_CARD_PARAGRAPHS ? "Dividir o texto em" : "Juntar ou reescrever o texto em"} ` +
    `${DAILY_CAROUSEL_CARD_PARAGRAPHS} parágrafos; o código não redistribui nem corta frases do card sozinho (#14019).`
  );
}

/**
 * Handle + micro-CTA dos slides de PARÁGRAFO do carrossel diário (#6086
 * itens a/b — padrões 7/8 de `context/instagram-benchmarks-5815.md`, que o
 * #6005 Parte B não implementou). Nunca aplicados ao slide de CTA — lá o
 * handle já aparece no corpo (`DAILY_CAROUSEL_CTA_TITLE`, #14841), e um segundo
 * convite a seguir seria redundante (a própria issue #6086 pede isso).
 *
 * Copy do micro-CTA é autoral deste projeto (não copiado de nenhuma conta de
 * benchmark) — curto o bastante pra não competir com o corpo do texto,
 * cabendo no canto inferior direito da MESMA linha do rodapé (sem consumir
 * espaço vertical novo, ver `buildFlatCardSvg`).
 */
export const DAILY_CAROUSEL_HANDLE = "@diar.ia.br";
export const DAILY_CAROUSEL_MICRO_CTA = "Segue pra não perder amanhã";

/**
 * Kicker do slide de CTA final. #14841 (05/12/2026): volta a ser só o rótulo
 * "Newsletter grátis"; o pedido de assinatura foi para o corpo
 * (`DAILY_CAROUSEL_CTA_TITLE`). De #6136 item 3 até ali o kicker era
 * "Assine grátis, direto no seu e-mail" e o corpo repetia `INSTAGRAM_CTA_LINE`.
 */
export const DAILY_CAROUSEL_CTA_KICKER = "Newsletter grátis";

/**
 * (#14841) Corpo do slide de CTA final, desde 05/12/2026: UM pedido só
 * (assinar), o motivo (o que chega, com que frequência, quanto tempo) e o @ em
 * negrito, porque quem recebe o carrossel por DM/Stories vê o card sem a
 * legenda. Substitui `INSTAGRAM_CTA_LINE` no CARD (a legenda segue com ela):
 * o card antigo fazia três pedidos ao mesmo tempo (assine, link da bio,
 * segue). Sem linha secundária de "salvar" (decisão do editor no gate do
 * 26w49). Já vem com a quebra de parágrafo explícita, então não passa por
 * `splitParagraphIntoTwoBlocks`. Vale pro diário e pra retro semanal (fonte
 * única desde 25/10/2026).
 */
export const DAILY_CAROUSEL_CTA_TITLE =
  "As notícias de IA que importam, no seu e-mail todo dia útil. 5 minutos de leitura.\n\nAssine pelo link no perfil **@diar.ia.br**.";

/** (#16031) 1º parágrafo do CTA, igual em todas as redes (o motivo de assinar). */
export const DAILY_CAROUSEL_CTA_REASON = DAILY_CAROUSEL_CTA_TITLE.split("\n\n")[0];

/**
 * (#16031, decisão do editor no briefing de 21/12/2026) Redes cujo slide final
 * (CTA) tem texto PRÓPRIO, 1 arquivo por edição e por rede (o texto não depende
 * do destaque, então D1/D2/D3 compartilham a arte). Instagram e Threads NÃO
 * estão aqui: a bio das duas contas tem o link, e o slide por destaque
 * (`{d}_carousel_cta`, `DAILY_CAROUSEL_CTA_TITLE`) segue valendo para elas, e
 * para o que mais reusar esse slide (X, retro semanal).
 *
 *  - TikTok (#14859): a bio não tem link (#13709) → "Assine em diar.ia.br.".
 *  - LinkedIn: "Assine em diar.ia.br." (domínio em texto, sem link clicável;
 *    a regra #595/#3627 de não levar URL/domínio no CORPO vale para os posts
 *    diários e não muda: só o texto do card).
 *  - Facebook: o link clicável vem na legenda, não no card →
 *    "O link para assinar está na legenda deste post.".
 *
 * Os nomes de arquivo/chave do TikTok são os de antes (#14859): edições já
 * geradas seguem válidas.
 */
export const CAROUSEL_CTA_VARIANT_NETWORKS = ["tiktok", "linkedin", "facebook"] as const;
export type CarouselCtaVariantNetwork = (typeof CAROUSEL_CTA_VARIANT_NETWORKS)[number];

export interface CarouselCtaVariant {
  network: CarouselCtaVariantNetwork;
  /** Arquivo local (raiz da edição), um por edição. */
  filename: string;
  /** Chave em `06-public-images.json` (`images`). */
  imageKey: string;
  /** Corpo do slide (2 blocos; `**` = negrito). */
  title: string;
}

export const CAROUSEL_CTA_VARIANTS: Readonly<Record<CarouselCtaVariantNetwork, CarouselCtaVariant>> = {
  tiktok: {
    network: "tiktok",
    filename: "04-carousel-cta-tiktok-4x5.jpg",
    imageKey: "carousel_cta_tiktok",
    title: `${DAILY_CAROUSEL_CTA_REASON}\n\nAssine em **diar.ia.br**.`,
  },
  linkedin: {
    network: "linkedin",
    filename: "04-carousel-cta-linkedin-4x5.jpg",
    imageKey: "carousel_cta_linkedin",
    title: `${DAILY_CAROUSEL_CTA_REASON}\n\nAssine em **diar.ia.br**.`,
  },
  facebook: {
    network: "facebook",
    filename: "04-carousel-cta-facebook-4x5.jpg",
    imageKey: "carousel_cta_facebook",
    title: `${DAILY_CAROUSEL_CTA_REASON}\n\nO link para assinar está na legenda deste post.`,
  },
};

/** Pure: a variante do slide de CTA da rede, ou `null` quando ela usa o slide por destaque. */
export function carouselCtaVariantFor(network: string): CarouselCtaVariant | null {
  return (CAROUSEL_CTA_VARIANT_NETWORKS as readonly string[]).includes(network)
    ? CAROUSEL_CTA_VARIANTS[network as CarouselCtaVariantNetwork]
    : null;
}

/**
 * (#14859, decisão do editor de 06/12/2026) Corpo do slide de CTA na variante
 * do TikTok (alias de `CAROUSEL_CTA_VARIANTS.tiktok.title`, #16031).
 */
export const DAILY_CAROUSEL_CTA_TITLE_TIKTOK = CAROUSEL_CTA_VARIANTS.tiktok.title;

/**
 * (#14859) Arquivo local (raiz da edição) do slide de CTA do TikTok. UM por
 * edição, não por destaque: o texto não depende do destaque, então D1/D2/D3
 * compartilham a mesma arte (e reordenar/trocar destaque não a invalida).
 */
export const TIKTOK_CAROUSEL_CTA_FILENAME = CAROUSEL_CTA_VARIANTS.tiktok.filename;

/** (#14859) Chave do slide de CTA do TikTok em `06-public-images.json` (`images`). */
export const TIKTOK_CAROUSEL_CTA_IMAGE_KEY = CAROUSEL_CTA_VARIANTS.tiktok.imageKey;

/**
 * (#9790) Tamanho mínimo, em caracteres visíveis (sem os `**` de marcação),
 * de cada um dos 2 blocos que `splitParagraphIntoTwoBlocks` produz. Abaixo
 * disso o corte é descartado — rede de segurança contra qualquer "N." ou
 * abreviação que escape das regras específicas e vire bloco isolado.
 */
export const MIN_CAROUSEL_BLOCK_CHARS = 12;

/**
 * (#9790) Abreviações comuns em PT-BR (e algumas em inglês que aparecem em
 * notícia de tecnologia) cujo ponto NÃO fecha frase. Comparação em
 * minúsculas, sem o ponto final.
 */
const NON_TERMINAL_ABBREVIATIONS = new Set([
  "dr", "dra", "drs", "dras", "sr", "sra", "srs", "sras", "srta", "prof", "profa",
  "eng", "adv", "gen", "cel", "cap", "ten", "sto", "sta", "st", "jr", "mr", "mrs", "ms",
  "etc", "ex", "obs", "p", "pág", "pag", "pp", "vol", "inc", "ltd", "ltda",
  "corp", "vs", "aprox", "núm", "n", "nº", "tel", "av",
]);

function visibleLength(s: string): number {
  return s.replace(/\*\*/g, "").trim().length;
}

/**
 * (#9790) Pure: o match `punct` de `sentenceRe` em `index` (terminando em
 * `end`) é um ponto que NÃO fecha frase? Duas regras, ambas conservadoras
 * (na dúvida, não cortar — bloco único é sempre preferível a frase partida,
 * #7253):
 *   1. a palavra imediatamente antes de um `.` simples é abreviação conhecida
 *      ("Dr. Fulano", "p. ex.", "etc. e outros");
 *   2. a próxima letra depois do espaço é minúscula ("... etc. e outros",
 *      "GPT-6 vs. o rival") — frase em português não começa em minúscula.
 */
function isNonTerminalPeriod(text: string, index: number, punct: string, end: number): boolean {
  const next = text.slice(end).replace(/^[*"'“‘(\[]+/, "").charAt(0);
  if (next && next !== next.toUpperCase() && next === next.toLowerCase()) return true;
  if (!/^\.(?:\s|$)/.test(punct)) return false; // só `.` simples, sem `!`/`?`/aspas
  const before = text.slice(0, index);
  const word = /([\p{L}º]+)$/u.exec(before)?.[1];
  if (!word) return false;
  return NON_TERMINAL_ABBREVIATIONS.has(word.toLowerCase());
}

/**
 * (#6136 item 2) Pure: divide um bloco de texto em 2 sub-blocos, separados
 * por `\n\n`, pra abrir um respiro visual DENTRO do mesmo card de parágrafo
 * (não confundir com os 3 cards-parágrafo já existentes — isto é uma quebra
 * dentro de CADA um deles).
 *
 * ÚNICO ponto de corte aceito (#7253, decisão do editor 08/09/2026— remove
 * o nível de fronteira de ORAÇÃO que existiu aqui): fronteira de SENTENÇA,
 * fim de `.`/`!`/`?` seguido de espaço. Sem essa fronteira → **não divide**,
 * retorna o texto inteiro. Cortar por vírgula/ponto-e-vírgula/dois-pontos/
 * travessão (nível intermediário testado antes) ainda partia frase única de
 * forma visível ("...num site alemão," | "incluindo mensagens...") — não é
 * fronteira legível o bastante pro leitor, mesmo sendo sintaticamente real.
 * Um card com 1 bloco só (texto ancorado no topo desde o #6078) é sempre
 * preferível a um card com 2 blocos que partem a frase no meio.
 *
 * Nunca corta DENTRO de um trecho `**marcado**` (#6086 item c) — um corte
 * ali quebraria o par de delimitadores, deixando `**` órfão na saída
 * (regressão fácil de não perceber num teste que não testa marcação). Texto
 * sem nenhum ponto de corte viável fora de um trecho marcado volta
 * INALTERADO — nunca produz um segundo bloco vazio.
 *
 * Ponto que não fecha frase não é fronteira: marcador de lista "N." (#9675),
 * abreviação ("Dr. Fulano") ou ponto seguido de minúscula (#9790). E nenhum
 * dos 2 blocos pode ficar abaixo de `MIN_CAROUSEL_BLOCK_CHARS` (#9790).
 */
export function splitParagraphIntoTwoBlocks(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return trimmed;

  // Trechos `**...**` são intocáveis — nenhum candidato de corte pode cair
  // dentro do intervalo [start, end) de um trecho marcado.
  const boldRanges: [number, number][] = [];
  {
    const re = /\*\*[^*]+\*\*/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(trimmed)) !== null) boldRanges.push([m.index, m.index + m[0].length]);
  }
  const insideBold = (pos: number): boolean => boldRanges.some(([start, end]) => pos > start && pos < end);

  const mid = trimmed.length / 2;
  const candidates: number[] = [];

  // Fronteira de sentença: fim de `.`/`!`/`?` (+ fechamento de aspas/parênteses) seguido de espaço.
  // ÚNICO nível de corte aceito (#7253, decisão do editor 08/09/2026): um
  // fallback pra fronteira de oração (vírgula/ponto-e-vírgula/dois-pontos/
  // travessão) existiu aqui, mas ainda partia frase única no meio de forma
  // visível ("...num site alemão," | "incluindo mensagens..."). Medição sobre
  // as 12 edições com carrossel diário (260824+): restringir a só este nível
  // faz 23,6% dos parágrafos (26/110) virarem bloco único em vez de 2 blocos,
  // sem aumentar overflow (1 caso antes, 1 caso depois) — o respiro perdido é
  // absorvido pela linha em branco que o bloco único não precisa mais gastar.
  const sentenceRe = /[.!?]+(?:["'”’)\]]*)\s+/g;
  // #9675: o ponto de um marcador de lista numerada ("1. Dar instruções…")
  // casa `sentenceRe`, mas não é fim de frase — cortar ali deixava "1."
  // sozinho no 1º bloco (ou pendurado no fim dele, no caso "…algo. 2. Outro").
  // Candidato cujo trecho anterior (desde a fronteira de sentença anterior, ou
  // o início do texto) seja só o marcador é descartado.
  const listMarkerRe = /^\d+[.)]$/;
  let prevEnd = 0;
  let sm: RegExpExecArray | null;
  while ((sm = sentenceRe.exec(trimmed)) !== null) {
    const pos = sm.index + sm[0].length;
    // #9790: ponto que não fecha frase — abreviação ("Dr. Fulano", "etc. e")
    // ou próxima palavra em minúscula. Não é fronteira: nem candidato, nem
    // início de segmento pro teste de marcador de lista abaixo.
    if (isNonTerminalPeriod(trimmed, sm.index, sm[0], pos)) continue;
    const segment = trimmed.slice(prevEnd, pos).trim();
    prevEnd = pos;
    if (listMarkerRe.test(segment)) continue;
    if (pos > 0 && pos < trimmed.length && !insideBold(pos)) candidates.push(pos);
  }

  // #9790: nunca produzir um bloco quase vazio ("5." sozinho, "Sim.") — o
  // respiro visual não compensa um bloco que não se lê como frase. Candidato
  // que deixaria qualquer lado abaixo do limiar (texto visível, sem `**`) é
  // descartado; sem candidato restante, o texto volta inteiro (#7253).
  const viable = candidates.filter(
    (pos) =>
      visibleLength(trimmed.slice(0, pos)) >= MIN_CAROUSEL_BLOCK_CHARS &&
      visibleLength(trimmed.slice(pos)) >= MIN_CAROUSEL_BLOCK_CHARS,
  );
  if (viable.length === 0) return trimmed; // sem fronteira de sentença — não divide (#7253)

  const splitAt = viable.reduce((best, pos) => (Math.abs(pos - mid) < Math.abs(best - mid) ? pos : best));
  const first = trimmed.slice(0, splitAt).trim();
  const second = trimmed.slice(splitAt).trim();
  if (!first || !second) return trimmed;
  return `${first}\n\n${second}`;
}

/**
 * Pure: monta o `FlatCardText` de cada um dos 4 slides sem foto (3
 * parágrafos + CTA), a partir do texto JÁ EXTRAÍDO por
 * `extractCarouselCardsBlock` (`## d{N}-cards`, fallback `## d{N}`, #12094)
 * (com ou sem bloco de hashtags — `splitBodyAndTags` remove antes de
 * dividir). `paragraphCount` no kicker ("02 / 03") dá orientação de posição
 * no carrossel — o mesmo padrão "1 batida por slide" dos benchmarks.
 */
export function buildCarouselSlideTexts(
  genericText: string,
  /** #8681: override de TESTE do slide CTA por edição (`_internal/instagram-test.json`). */
  ctaOverride?: CarouselCtaOverride | null,
  /**
   * #14861: indicador de deslize nos slides de parágrafo (nunca no CTA, o
   * último). Omitido = o flag de `platform.config.json`
   * (`isCarouselSwipeIndicatorEnabled`), pra render, carimbo e overflow
   * lerem sempre o mesmo valor.
   */
  swipeIndicator: boolean = isCarouselSwipeIndicatorEnabled(),
): Record<CarouselSlideSlot, FlatCardText> {
  const { body } = splitBodyAndTags(genericText);
  const paragraphs = splitIntoParagraphCards(body, 3);
  // Preenche até 3 com string vazia só na borda degenerada (texto vazio) —
  // `renderFlatCard`/`buildFlatCardSvg` lidam com título vazio sem lançar,
  // e este caso não deveria acontecer em produção (guard fica no chamador).
  while (paragraphs.length < 3) paragraphs.push("");

  const total = paragraphs.length;
  const entries = paragraphs.map((title, i): [CarouselSlideSlot, FlatCardText] => [
    (`p${i + 1}` as CarouselSlideSlot),
    {
      kicker: `${String(i + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`,
      // #6136 item 2: quebra visual em 2 blocos dentro do MESMO card.
      title: splitParagraphIntoTwoBlocks(title),
      footer: "diar.ia.br",
      handle: DAILY_CAROUSEL_HANDLE,
      // #6136 item 1: rodapé compacto (só o handle, "@" em brand) — nunca
      // wordmark + handle juntos, que repetia "diar.ia.br" na mesma linha.
      compactHandle: true,
      microCta: DAILY_CAROUSEL_MICRO_CTA,
      ...(swipeIndicator ? { swipeIndicator: true } : {}),
    },
  ]);

  return {
    ...(Object.fromEntries(entries) as Record<"p1" | "p2" | "p3", FlatCardText>),
    // CTA final: sem handle/microCta — redundante ali (ver comentário acima).
    // #14841: corpo próprio (DAILY_CAROUSEL_CTA_TITLE, já em 2 blocos); só o
    // override de teste (#8681) passa por splitParagraphIntoTwoBlocks (#7676).
    cta: buildDailyCarouselCtaText(ctaOverride),
  };
}

/**
 * Pure: texto do slide de CTA final do carrossel diário. Exportado à parte
 * porque o carrossel SEMANAL (`publish-weekly-social.ts`, retro) usa o MESMO
 * card de CTA desde 25/10/2026 (pedido do editor: "deixe o último card dos
 * posts de retro iguais aos dos diários") — fonte única, pra os dois nunca
 * divergirem de novo.
 */
export function buildDailyCarouselCtaText(ctaOverride?: CarouselCtaOverride | null): FlatCardText {
  return {
    kicker: ctaOverride?.kicker ?? DAILY_CAROUSEL_CTA_KICKER,
    // #14841: override de teste (#8681) segue passando pela quebra em 2 blocos;
    // o texto padrão já traz a quebra explícita. Teste truthy (não `??`): o
    // parser do override já recusa title vazio; chamador direto com "" cai no
    // padrão em vez de card vazio. O kicker segue com `??` ("" remove a faixa).
    title: ctaOverride?.title ? splitParagraphIntoTwoBlocks(ctaOverride.title) : DAILY_CAROUSEL_CTA_TITLE,
    footer: "diar.ia.br",
  };
}

/**
 * (#14859) Texto do slide de CTA na variante do TikTok: mesmo kicker, rodapé
 * e layout do CTA diário, corpo `DAILY_CAROUSEL_CTA_TITLE_TIKTOK`. Sem
 * override de teste (#8681): o teste A/B do CTA é do Instagram.
 */
export function buildTikTokCarouselCtaText(): FlatCardText {
  return buildCarouselCtaVariantText("tiktok");
}

/** (#16031) Texto do slide de CTA de uma rede com variante própria (mesmo kicker/rodapé/layout). */
export function buildCarouselCtaVariantText(network: CarouselCtaVariantNetwork): FlatCardText {
  return { ...buildDailyCarouselCtaText(), title: CAROUSEL_CTA_VARIANTS[network].title };
}

/**
 * (#6064 item 1) Carimbo de "com QUAL texto estes slides foram rasterizados".
 *
 * Os cards são imagem: o texto do `## d{N}-cards` (fallback `## d{N}`,
 * #12094) vira pixel no Stage 3 e não
 * acompanha mais nenhuma edição posterior do `03-social.md` — e o editor edita
 * exatamente esse arquivo no painel Revisão do Stage 4, DEPOIS do Stage 3.
 * Sem carimbo, a legenda sai com o texto novo e a arte com o velho, em
 * silêncio (a idempotência de `gen-carousel-cards.ts` era por EXISTÊNCIA de
 * arquivo, não por conteúdo).
 *
 * Mesma ideia do `.social-source-hash.json` (#1413) uma camada acima: hash
 * pequeno, determinístico, gravado por quem produz e comparado por quem
 * publica.
 *
 * Hasheia os TEXTOS RENDERIZADOS (kicker + título de cada um dos 4 slides),
 * não o bloco cru: assim uma edição que não muda o que aparece no card —
 * mexer só nas hashtags, por exemplo — não força regeneração à toa.
 *
 * #6086 item c: o `title` entra CRU (com a marcação `**...**`), então mudar
 * SÓ o negrito muda o hash e regenera a arte — exatamente o que se quer,
 * mesma classe do layoutTag abaixo.
 */
export function hashCarouselSlideTexts(
  genericText: string,
  ctaOverride?: CarouselCtaOverride | null,
  swipeIndicator: boolean = isCarouselSwipeIndicatorEnabled(), // #14861: mesmo default do render
): string {
  // #8681: o override entra via o texto RENDERIZADO do slide cta — mudar o
  // override muda o carimbo e regera a arte, sem caminho paralelo.
  const texts = buildCarouselSlideTexts(genericText, ctaOverride, swipeIndicator);
  const canonical = CAROUSEL_SLIDE_SLOTS.map(
    // #6086: handle/microCta entram no rasterizado (rodapé) mas não em
    // `body`/`title` — precisam estar no carimbo, senão a introdução dos
    // itens a/b não invalida a arte já gerada com o rodapé antigo (mesma
    // classe de silêncio que o `layoutTag` abaixo já corrige pro layout).
    // #14861: o indicador de deslize é pixel do card — entra no carimbo, mas
    // SÓ quando ligado, pra que o flag desligado não invalide a arte já gerada.
    (slot) =>
      `${texts[slot].kicker} || ${texts[slot].title} || ${texts[slot].handle ?? ""} || ${texts[slot].microCta ?? ""}` +
      (texts[slot].swipeIndicator ? " || swipe" : ""),
  ).join(" ~~ ");
  // #6078: o carimbo precisa cobrir o LAYOUT também, não só o texto. Sem isto,
  // uma edição cujos slides foram rasterizados com o auto-size antigo tem
  // carimbo batendo com o texto atual, `shouldRenderCarouselSlides` PULA o
  // destaque, e a mudança de tipografia nunca chega na arte — silenciosamente,
  // que é a falha que o #6064 existiu pra matar. Mudar tamanho/modo aqui
  // invalida o carimbo de propósito: a arte antiga É velha em relação ao
  // desenho atual, e regerar é barato.
  const layoutTag = `layout:${DAILY_CAROUSEL_LAYOUT.mode}:${DAILY_CAROUSEL_LAYOUT.mode === "fixed" ? DAILY_CAROUSEL_LAYOUT.size : "auto"}`;
  return createHash("sha256").update(`${canonical} ~~ ${layoutTag}`).digest("hex").slice(0, 16);
}

/**
 * (#6064 item 1) Decisão pura de re-renderizar os slides de um destaque.
 *
 * Regra: `--force` sempre renderiza; slide faltando sempre renderiza; e —
 * o ponto da issue — arquivo presente só é PULADO quando o carimbo bate com
 * o texto atual. Carimbo ausente (edição anterior ao #6064) conta como
 * divergente: regerar é barato, publicar arte defasada não.
 */
export function shouldRenderCarouselSlides(opts: {
  allSlidesExist: boolean;
  storedHash?: string;
  currentHash: string;
  force?: boolean;
}): boolean {
  if (opts.force) return true;
  if (!opts.allSlidesExist) return true;
  return opts.storedHash !== opts.currentHash;
}

/** Caminho do carimbo (um por edição, uma entrada por destaque). */
export function carouselSourceHashPath(editionDir: string): string {
  return resolve(editionDir, "_internal", ".carousel-source-hash.json");
}

export type CarouselSourceHashes = Partial<Record<DailyDestaqueId, string>>;

/**
 * Lê o carimbo. Ausente/ilegível → `{}` — quem chama distingue "sem entrada
 * pra este destaque" (não dá pra verificar) de "entrada diferente"
 * (stale de verdade); nenhum dos dois é motivo pra lançar aqui.
 */
export function readCarouselSourceHashes(editionDir: string): CarouselSourceHashes {
  const path = carouselSourceHashPath(editionDir);
  if (!existsSync(path)) return {}; // nunca gerado — normal, não loga
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { hashes?: CarouselSourceHashes };
    return data.hashes && typeof data.hashes === "object" ? data.hashes : {};
  } catch (err) {
    // Arquivo EXISTE mas não leu/parseou: escrita interrompida, conflito de
    // sync do Google Drive, permissão. O fallback é seguro (regenera tudo), mas
    // engolir sem log esconderia uma corrupção recorrente — mesmo padrão de
    // `refreshSocialSourceHash` (reorder-destaques.ts). #6068.
    console.warn(
      `daily-carousel-card: warn — ${path} existe mas não parseou ` +
        `(${(err as Error).message}); tratando como carimbo ausente (regenera os slides).`,
    );
    return {};
  }
}

/**
 * Grava o carimbo. Por padrão MESCLA com o que já existe — um destaque pulado
 * nesta rodada (texto inalterado) mantém a entrada anterior em vez de sumir.
 *
 * `replace: true` grava exatamente o mapa passado. Necessário para quem
 * precisa REMOVER entradas (`reindexCarouselSourceHashes` no reorder): com o
 * merge, um `delete` feito no objeto em memória era desfeito na escrita, que
 * ressuscitava a entrada antiga vinda do disco. #6068.
 */
export function writeCarouselSourceHashes(
  editionDir: string,
  hashes: CarouselSourceHashes,
  opts: { replace?: boolean } = {},
): void {
  // #6447 review (code-reviewer, P2): lock adicionado porque o painel de
  // Revisão do Studio (studio-images.ts, "Regenerar" por destaque) agora
  // pode disparar 2+ processos `gen-carousel-cards.ts` CONCORRENTES pra
  // mesma edição (um clique em D1, outro em D2 poucos segundos depois) —
  // cenário que não existia quando este read-modify-write foi escrito
  // originalmente (`gen-carousel-cards.ts` só rodava 1x por invocação
  // serial do Stage 3 real). Sem lock, o merge de 2 escritas concorrentes
  // pode perder a mudança de uma delas (last-writer-wins sobre o
  // `readCarouselSourceHashes` já lido antes da outra escrever). Mesmo
  // primitivo de `stage4-capture-state.ts`/`stage4-decision.ts` (lock +
  // tmp + rename) — path do lock é o mesmo arquivo + `.lock`.
  const path = carouselSourceHashPath(editionDir);
  const lockPath = path + ".lock";
  acquireLock(lockPath);
  try {
    const merged = opts.replace ? { ...hashes } : { ...readCarouselSourceHashes(editionDir), ...hashes };
    const tmpPath = path + ".tmp";
    writeFileSync(tmpPath, JSON.stringify({ hashes: merged, generated_at: new Date().toISOString() }, null, 2) + "\n", "utf8");
    renameSync(tmpPath, path);
  } finally {
    releaseLock(lockPath);
  }
}

/**
 * (#11211) Quebra/espaçamento do texto do POST independente da divisão dos
 * CARDS do carrossel.
 *
 * Até o #12094 o texto dos cards saía do mesmo `## d{N}` da legenda, dividido
 * em 3 pelas linhas em branco (`splitIntoParagraphCards`), e isso amarrava a
 * paragrafação do post à do carrossel: o editor reparagrafar a legenda no
 * gate 4 (caso da edição 261027 — d2 em 4 parágrafos, d3 em 5, mesmas
 * palavras) fazia o gerador juntar os parágrafos extras no 3º card, que
 * estourava, e mudava o carimbo, que acusava a arte de velha. Desde o #12094
 * os cards saem de `## d{N}-cards` e a legenda não os afeta mais; o mecanismo
 * abaixo segue valendo para o texto dos cards (seção `-cards`, ou a legenda
 * `## d{N}` na edição sem ela, via `extractCarouselCardsBlock`).
 *
 * Mecanismo: quando os slides são gerados, a divisão em cards usada no render
 * é gravada aqui (`_internal/.carousel-card-paragraphs.json`). Depois, se o
 * texto dos cards tem EXATAMENTE as mesmas palavras de uma divisão gravada
 * (diferença só de espaço em branco/quebra de linha/parágrafo), os cards usam
 * a divisão gravada — a arte, o carimbo e a checagem de overflow ficam
 * idênticos aos do render, e a legenda segue com a quebra que o editor quis.
 *
 * Qualquer mudança de palavra, pontuação ou negrito (`**`, que é renderizado
 * no card) não casa e cai no comportamento de sempre: o carimbo diverge, a
 * arte é regerada a partir dos parágrafos do texto novo, e parágrafo que não
 * couber continua sendo REESCRITO, nunca truncado nem encolhido (#6078).
 *
 * A busca é por conteúdo, não pela posição: um `reorder-destaques`/`swap`
 * que muda a história de `d2` não faz a divisão velha valer pra outra
 * história (o texto não casaria), e por isso o arquivo não precisa ser
 * reindexado junto com os slides.
 */
export function carouselCardParagraphsPath(editionDir: string): string {
  return resolve(editionDir, "_internal", ".carousel-card-paragraphs.json");
}

export type CarouselCardParagraphs = Partial<Record<DailyDestaqueId, string[]>>;

/** Pure: os parágrafos-card (até 3) que `buildCarouselSlideTexts` usaria para `genericText`. */
export function carouselCardParagraphs(genericText: string): string[] {
  return splitIntoParagraphCards(splitBodyAndTags(genericText).body, 3);
}

function normalizeCardWords(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * Pure (#11211): o texto que vira card. Se o corpo de `genericText` (sem as
 * hashtags) tem exatamente as mesmas palavras de alguma divisão gravada em
 * `stored`, devolve essa divisão (parágrafos separados por linha em branco);
 * senão devolve `genericText` como veio. Entrada malformada em `stored` é
 * ignorada (nunca lança — o pior caso é o comportamento de antes do #11211).
 */
export function resolveCarouselCardText(genericText: string, stored?: CarouselCardParagraphs | null): string {
  if (!stored) return genericText;
  const body = normalizeCardWords(splitBodyAndTags(genericText).body);
  if (!body) return genericText;
  for (const paragraphs of Object.values(stored)) {
    if (!Array.isArray(paragraphs) || paragraphs.length === 0) continue;
    if (!paragraphs.every((p) => typeof p === "string" && p.trim())) continue;
    if (normalizeCardWords(paragraphs.join(" ")) === body) return paragraphs.join("\n\n");
  }
  return genericText;
}

/** Lê a divisão gravada. Ausente → `{}`; ilegível → `{}` com aviso (fallback seguro: comportamento de antes). */
export function readCarouselCardParagraphs(editionDir: string): CarouselCardParagraphs {
  const path = carouselCardParagraphsPath(editionDir);
  if (!existsSync(path)) return {};
  try {
    const data = JSON.parse(readFileSync(path, "utf8")) as { paragraphs?: CarouselCardParagraphs };
    return data.paragraphs && typeof data.paragraphs === "object" && !Array.isArray(data.paragraphs) ? data.paragraphs : {};
  } catch (err) {
    console.warn(
      `daily-carousel-card: warn — ${path} existe mas não parseou ` +
        `(${(err as Error).message}); cards voltam a seguir a paragrafação do 03-social.md (#11211).`,
    );
    return {};
  }
}

/** Grava (mesclando por destaque) a divisão usada no render. Mesmo lock + tmp + rename do carimbo. */
export function writeCarouselCardParagraphs(editionDir: string, paragraphs: CarouselCardParagraphs): void {
  const path = carouselCardParagraphsPath(editionDir);
  const lockPath = path + ".lock";
  acquireLock(lockPath);
  try {
    const merged = { ...readCarouselCardParagraphs(editionDir), ...paragraphs };
    const tmpPath = path + ".tmp";
    writeFileSync(tmpPath, JSON.stringify({ paragraphs: merged, generated_at: new Date().toISOString() }, null, 2) + "\n", "utf8");
    renameSync(tmpPath, path);
  } finally {
    releaseLock(lockPath);
  }
}

/** Nome do arquivo local (raiz da edição) de um slide sem foto do carrossel. */
export function carouselSlideFilename(destaque: string, slot: CarouselSlideSlot): string {
  return `04-${destaque}-carousel-${slot}-4x5.jpg`;
}

/** Os 4 slides sem foto do carrossel de `destaque` existem no disco (#11210). */
export function carouselSlidesOnDisk(editionDir: string, destaque: string): boolean {
  return CAROUSEL_SLIDE_SLOTS.every((slot) => existsSync(resolve(editionDir, carouselSlideFilename(destaque, slot))));
}

/**
 * Renderiza os 4 slides sem foto de um destaque (3 parágrafos + CTA) em
 * `outPaths[slot]` — wrapper fino sobre `renderFlatCard`, 1 call por slot.
 * `outPaths` já resolvido pelo chamador (`gen-carousel-cards.ts`) via
 * `carouselSlideFilename` + `editionDir`.
 */
export async function renderCarouselSlides(
  genericText: string,
  outPaths: Record<CarouselSlideSlot, string>,
  ctaOverride?: CarouselCtaOverride | null, // #8681
  swipeIndicator: boolean = isCarouselSwipeIndicatorEnabled(), // #14861: mesmo default do carimbo
): Promise<Record<CarouselSlideSlot, string>> {
  const texts = buildCarouselSlideTexts(genericText, ctaOverride, swipeIndicator);
  const result = {} as Record<CarouselSlideSlot, string>;
  for (const slot of CAROUSEL_SLIDE_SLOTS) {
    result[slot] = await renderFlatCard(texts[slot], outPaths[slot], DAILY_CAROUSEL_LAYOUT);
  }
  return result;
}

/**
 * Pure: quais slides de um destaque NÃO cabem no card com o tamanho fixo.
 *
 * Existe porque a política de overflow do carrossel diário é REESCREVER o
 * texto (decisão do editor, #6078) — e uma política de reescrita só funciona
 * se alguém FICAR SABENDO que estourou. Sem isto, o tamanho fixo degradaria
 * exatamente como o auto-size degradava antes: em silêncio, na arte
 * publicada.
 *
 * Consumido por `gen-carousel-cards.ts` (bloqueia o render) e pelo invariante
 * `carousel-text-overflow` do Stage 4 (pega o caso do editor ter editado o
 * social DEPOIS do Stage 3, quando o gen não roda de novo sozinho).
 *
 * `excess` é quanto o bloco passou do espaço, em px — serve pra estimar
 * quanto texto precisa sair; `chars` é o tamanho do parágrafo, que é o que o
 * editor de fato manipula.
 */
export function findOverflowingCarouselSlides(
  genericText: string,
  ctaOverride?: CarouselCtaOverride | null, // #8681
): { slot: CarouselSlideSlot; chars: number; lines: number; excessPx: number }[] {
  const texts = buildCarouselSlideTexts(genericText, ctaOverride);
  const out: { slot: CarouselSlideSlot; chars: number; lines: number; excessPx: number }[] = [];
  for (const slot of CAROUSEL_SLIDE_SLOTS) {
    const m = measureFlatCardBody(texts[slot].title, DAILY_CAROUSEL_LAYOUT);
    if (m.overflows) {
      out.push({
        slot,
        // #6086 item c: chars é o que o editor manipula — texto visível, sem
        // os delimitadores `**` (que não ocupam largura no card).
        chars: stripInlineBold(texts[slot].title).length,
        lines: m.lines.length,
        excessPx: m.blockHeight - m.availableHeight,
      });
    }
  }
  return out;
}

/**
 * Chaves esperadas em `06-public-images.json` (`images`) pra um destaque com
 * carrossel completo: capa (`{destaque}_4x5`, já existente antes deste
 * módulo) + os 4 slides sem foto. `swipeCover` (#14893) é a capa PRÓPRIA do
 * carrossel, com o indicador de deslize (`04-{destaque}-carousel-cover-4x5.jpg`):
 * opcional, preferida só pelos canais que deslizam e só com o flag ligado
 * (`resolveCarouselImageUrls`), sempre com fallback para `cover`.
 */
export function carouselImageKeys(destaque: string): {
  cover: string;
  swipeCover: string;
  slides: Record<CarouselSlideSlot, string>;
} {
  return {
    cover: `${destaque}_4x5`,
    swipeCover: `${destaque}_carousel_cover`,
    slides: Object.fromEntries(CAROUSEL_SLIDE_SLOTS.map((slot) => [slot, `${destaque}_carousel_${slot}`])) as Record<
      CarouselSlideSlot,
      string
    >,
  };
}

/**
 * Resolve a lista ORDENADA de URLs pública do carrossel de um destaque
 * (capa → p1 → p2 → p3 → cta) a partir do mapa `images` de
 * `06-public-images.json`. `null` se QUALQUER slide estiver ausente — a
 * carga é tudo-ou-nada: publicar um carrossel incompleto (menos batidas que
 * o prometido, ou faltando o CTA) é pior que cair pro post single-image de
 * sempre. O caller (`publish-instagram.ts`) trata `null` como "sem
 * carrossel disponível — fallback pro card 4:5 único", nunca como erro.
 *
 * `swipeCover` (#14893): o canal mostra o carrossel como slides que deslizam
 * (Instagram, Threads, documento do LinkedIn, TikTok) e o indicador de deslize
 * está ligado — a capa vem de `{destaque}_carousel_cover` (o card com a seta),
 * caindo para `{destaque}_4x5` quando ela não subiu. Omitido/`false` = a capa
 * de sempre, sem seta: grade de imagens (X, Facebook) e imagem única nunca
 * levam o indicador. O carimbo do flag fica com o chamador, pra que uma capa
 * velha no cache nunca saia com o flag desligado.
 */
export function resolveCarouselImageUrls(
  images: Record<string, { url?: string }> | undefined,
  destaque: string,
  opts: { swipeCover?: boolean; warn?: (msg: string) => void; ctaNetwork?: CarouselCtaVariantNetwork } = {},
): string[] | null {
  if (!images) return null;
  const { cover, swipeCover, slides } = carouselImageKeys(destaque);
  const swipeUrl = opts.swipeCover ? images[swipeCover]?.url : undefined;
  const coverUrl = swipeUrl ?? images[cover]?.url;
  if (!coverUrl) return null;
  const urls: string[] = [coverUrl];
  for (const slot of CAROUSEL_SLIDE_SLOTS) {
    let url = images[slides[slot]]?.url;
    if (!url) return null;
    // #16031: a rede com slide de CTA próprio usa o dela; sem ele (edição
    // anterior à variante, geração falhou), fail-soft para o slide por
    // destaque, com aviso — nunca derruba o carrossel de 5 slides.
    if (slot === "cta" && opts.ctaNetwork) {
      const variant = CAROUSEL_CTA_VARIANTS[opts.ctaNetwork];
      const variantUrl = images[variant.imageKey]?.url;
      if (variantUrl) url = variantUrl;
      else
        (opts.warn ?? defaultSwipeWarn)(
          `[carousel-cta] ${destaque}: ${variant.imageKey} ausente em 06-public-images.json — ${opts.ctaNetwork} sai com o slide de CTA padrão (link no perfil) (#16031). ` +
            `Regerar com gen-carousel-cards.ts e subir com upload-images-public.ts --mode social.`,
        );
    }
    urls.push(url);
  }
  // #15052 item 1: flag ligado e a capa com seta não subiu — o carrossel sai
  // com seta nos slides e capa sem. Nunca em silêncio. #15086: só depois de
  // confirmar os slides — carrossel incompleto cai na imagem única, e aí o
  // aviso de "capa sem seta" descreveria um carrossel que não saiu.
  if (opts.swipeCover && !swipeUrl) (opts.warn ?? defaultSwipeWarn)(swipeCoverFallbackMessage(destaque));
  return urls;
}

/**
 * #15052 item 1: aviso de quando o indicador de deslize está ligado e a capa
 * PRÓPRIA do carrossel (`{destaque}_carousel_cover`) falta em
 * `06-public-images.json`: o canal cai no `{destaque}_4x5`, e o carrossel sai
 * com a seta nos slides do meio e a capa sem. Usado também pelo TikTok
 * (`resolveTikTokCarouselImages`).
 */
export function swipeCoverFallbackMessage(destaque: string): string {
  const { cover, swipeCover } = carouselImageKeys(destaque);
  return (
    `[carousel-swipe] ${destaque}: indicador de deslize ligado, mas ${swipeCover} ausente em 06-public-images.json — ` +
    `a capa do carrossel cai em ${cover} (sem a seta) e os slides do meio saem com ela. ` +
    `Regerar com gen-social-card-4x5.ts e subir com upload-images-public.ts --mode social (#15052).`
  );
}

function defaultSwipeWarn(msg: string): void {
  console.warn(msg);
}
