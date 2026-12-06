/**
 * scripts/lib/linkedin-paste-audit.ts (#5988)
 *
 * Auditoria pós-paste do artigo semanal do LinkedIn (`/diaria-linkedin-semanal`
 * Passo 8) — verifica se o corpo colado via `ClipboardEvent` no editor do
 * LinkedIn (`context/publishers/linkedin.md` §"Newsletter LinkedIn" §"Nota
 * técnica: colagem programática") preservou as âncoras e o texto do artefato
 * fonte (`ln-{cycle}.html`).
 *
 * PURO de propósito: recebe strings/objetos já extraídos pela sessão que
 * controla o browser (só o TOP-LEVEL do Claude Code tem `mcp__claude-in-
 * chrome__*` — subagentes comuns não têm) e devolve um veredito estruturado.
 * Nenhuma chamada de rede/disco/DOM aqui — quem lê o DOM ao vivo (via
 * `javascript_tool`) e decide o que fazer com o veredito é o Passo 8 da
 * skill, não este módulo.
 *
 * Contexto do bug que motivou a auditoria (achado ao vivo 260823, PR #5987,
 * ciclo `26w34` — 1ª execução real do paste assistido): colar uma âncora
 * cujo TEXTO COMEÇA com o wordmark "diar.ia.br" (a menção pré-linkada da
 * abertura, ver `linkifyWordmark` em `weekly-linkedin-render.ts`) faz o
 * auto-linkificador do LinkedIn reconhecer a substring "diar.ia.br" DENTRO
 * do texto colado e dividir a âncora em duas: uma só com "diar.ia.br"
 * apontando pra home CRUA (sem UTM), e o resto do texto ficando com a UTM
 * original. Resultado: nenhuma âncora colada tem mais o texto completo da
 * âncora fonte, e o pedaço mais clicável (a marca em si) perdeu tracking.
 * `looksLikeBareDomainAnchorText` + o hint em `auditLinkedinPaste` existem
 * especificamente pra sinalizar esse padrão quando ele acontece de novo.
 *
 * **#8819 (25/09/2026) corrige `linkifyWordmark` na raiz** — a âncora
 * produzida pro wordmark agora ancora só "diar.ia.br", sem continuação
 * dentro do mesmo `<a>` (a continuação vira texto puro fora dele). Sem
 * continuação pra dividir, o padrão descrito acima deixa de ser produzido
 * pelo caminho normal. `looksLikeBareDomainAnchorText` foi ajustado pra só
 * disparar quando o texto de âncora AINDA tem continuação após o wordmark
 * (o padrão problemático de verdade) — texto de âncora exatamente igual ao
 * wordmark é o formato esperado agora, não sinal de SPLIT (mas é sinal de
 * REESCRITA de href quando a UTM some, ver #10385 abaixo).
 *
 * **#10385 (18/10/2026): a premissa do #8819 não se sustentou.** No ciclo
 * `26w42` a âncora SÓ com "diar.ia.br" (o formato do #8819, sem continuação)
 * teve o href reescrito pelo editor do LinkedIn pra `http://diar.ia.br`, com
 * a UTM `mencao-abertura` perdida — é o caso (c) do playbook (âncora cujo
 * texto termina em domínio nu). O texto da âncora bate, então a checagem 3
 * já acusava a UTM divergente, mas sem nenhum hint que ligasse o achado ao
 * padrão conhecido. `isWordmarkAnchorText` + `WORDMARK_HREF_REWRITE_HINT`
 * fazem a auditoria acusar EXPLICITAMENTE qualquer âncora de wordmark sem a
 * UTM esperada, com ou sem continuação.
 *
 * Um perigo colateral relacionado (mesmo PR #5987): corrigir a âncora
 * dividida via clique direto sobre o link colado pode deslocar a seleção e
 * apagar OUTRO parágrafo em silêncio (na rodada real, sumiu o `<p><a>Quero
 * receber a edição diária →</a></p>` inteiro do bloco Use Melhor) — foi a
 * contagem de âncoras + `textContent.length` que pegou essa perda, dando
 * origem às checagens 1 e 4 abaixo.
 */

import { WORDMARK } from "./weekly-linkedin-render.ts";

/** Uma âncora lida de volta do editor do LinkedIn após o paste (extração ao vivo, via `javascript_tool`). */
export interface LinkedinPasteAuditPastedAnchor {
  href: string;
  /** Texto visível da âncora (`textContent`), como leu do DOM. */
  text: string;
}

export interface LinkedinPasteAuditInput {
  /**
   * Conteúdo de `ln-{cycle}.html` (a fonte de verdade — o mesmo payload que
   * foi montado pro `ClipboardEvent`, ANTES do parágrafo sentinela `<p>&nbsp;</p>`
   * que o Passo 8 acrescenta na hora do paste, ver armadilha (b) do playbook).
   */
  sourceHtml: string;
  /** Âncoras lidas de volta do corpo do editor após o paste (`document.querySelectorAll('a')` dentro do contenteditable). */
  pastedAnchors: LinkedinPasteAuditPastedAnchor[];
  /** `editor.textContent.length` lido do DOM do editor (ProseMirror) após o paste, depois de esperar estabilizar (ver "Cuidado ao inspecionar" no playbook — ler cedo demais engana). */
  pastedTextLength: number;
}

export interface LinkedinPasteAuditResult {
  ok: boolean;
  /** Mensagens em pt-BR, uma por achado — vazio quando `ok === true`. */
  issues: string[];
  /**
   * Avisos que NÃO reprovam a auditoria (#14850): hoje, o auto-link que o
   * LinkedIn cria ao colar um domínio escrito em texto puro na fonte
   * ("muse.ai", "Keeper.AI"). O conteúdo colado está certo, mas o link não
   * existe na fonte: cada aviso traz a instrução de remoção, pra repassar ao
   * editor antes de agendar.
   */
  warnings: string[];
}

/**
 * Tolerância relativa pra divergência de `textContent.length` (checagem 4).
 * Fonte (`ln-{cycle}.html`) e colado (ProseMirror) nunca batem byte-a-byte —
 * a marcação fonte usa `parts.join("\n")` entre blocos (cada `\n` vira nó de
 * texto real), o editor normaliza espaçamento entre blocos de forma própria,
 * e entidades HTML são re-codificadas. Pra um artigo semanal típico (~3-6 mil
 * caracteres), essa diferença estrutural fica bem abaixo de 5% do total —
 * 5% dá margem confortável acima desse ruído sem ficar cego a perda real de
 * um trecho substancial (uma seção inteira, um bloco Use Melhor).
 *
 * Deliberadamente NÃO é o detector primário de perda pontual: o parágrafo de
 * CTA perdido no incidente real do PR #5987 (~35 caracteres) é uma fração
 * ínfima do total do artigo — não teria cruzado nem uma tolerância bem mais
 * apertada. Perda de link/texto pontual é pega pelas checagens 1-3 (contagem
 * e texto de âncora); esta é um sinal secundário e grosso, útil pra pegar
 * corrupção maior (seção inteira sumida, paste duplicado).
 */
export const TEXT_LENGTH_TOLERANCE_RATIO = 0.05;

/** Regex de tag HTML — usado só pra strip determinístico, não é um parser de HTML de propósito geral. */
const TAG_RE = /<[^>]+>/g;

/** Decodifica o pequeno conjunto de entidades que `escapeHtml`/marcação deste projeto produzem (ver `weekly-linkedin-render.ts`). */
function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&amp;/gi, "&"); // por último — não pode decodificar antes das outras (evita dupla-decodificação de "&amp;lt;" etc.)
}

/** Pure: remove tags HTML e decodifica entidades — aproximação de `textContent` sobre a marcação fonte. */
export function stripHtmlToText(html: string): string {
  return decodeEntities(html.replace(TAG_RE, ""));
}

/** Uma âncora extraída de HTML fonte (`sourceHtml`). */
export interface ExtractedAnchor {
  href: string;
  text: string;
}

const ANCHOR_RE = /<a\s+[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;

/**
 * Pure: extrai todas as âncoras `<a href="...">texto</a>` de um HTML fonte.
 * Suficiente pro que `renderLinkedinWeeklyHtml` produz (rótulos sempre texto
 * plano, sem tag aninhada dentro de `<a>`) — não é um parser de HTML geral.
 */
export function extractAnchorsFromHtml(html: string): ExtractedAnchor[] {
  const out: ExtractedAnchor[] = [];
  for (const m of html.matchAll(ANCHOR_RE)) {
    // `href` também precisa de decodeEntities: `escapeHtml()` (weekly-linkedin-render.ts)
    // escapa TODO `&` do href pra `&amp;`, então uma URL com 2+ query params
    // sai como `?utm_source=x&amp;utm_campaign=y` no HTML fonte. Sem decodificar
    // aqui, `new URL()` (em `getUtm`, abaixo) vê o `&amp;` literal como separador
    // de query string, e o param seguinte vira `amp;utm_campaign` — nunca bate
    // com `utm_campaign`, derrubando silenciosamente as checagens 2-3 pra TODA
    // âncora real do artefato (achado no review desta PR — sem isso o módulo
    // nunca detectava o próprio bug que existe pra pegar).
    out.push({ href: decodeEntities(m[1]), text: decodeEntities(m[2].replace(TAG_RE, "")).trim() });
  }
  return out;
}

/** Normaliza espaçamento pra comparar texto de âncora (colapsa espaços internos, apara bordas). */
function normalizeText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

interface Utm {
  campaign: string | null;
  content: string | null;
  /**
   * `false` quando `href` não é uma URL parseável — distinto de "URL válida
   * sem esses params". Sem essa distinção, uma âncora com href quebrado
   * (fonte com regressão de render, ou LinkedIn corrompendo o href no paste)
   * ficaria indistinguível de "link legítimo sem UTM" e seria silenciosamente
   * pulada em vez de reportada (achado do review desta PR).
   */
  valid: boolean;
}

/** Extrai `utm_campaign`/`utm_content` de uma URL. `valid: false` (campos `null`) se `href` não for parseável como URL. */
function getUtm(href: string): Utm {
  try {
    const u = new URL(href);
    return { campaign: u.searchParams.get("utm_campaign"), content: u.searchParams.get("utm_content"), valid: true };
  } catch {
    return { campaign: null, content: null, valid: false };
  }
}

/**
 * Compara dois hrefs JÁ VALIDADOS como URL parseável (chamar só depois de
 * `getUtm(...).valid === true` nos dois lados) — usado pra âncoras da fonte
 * SEM UTM (achado do review desta PR, #5988: o link do bloco Use Melhor,
 * `um.url` em `weekly-linkedin-render.ts`, nunca carrega UTM — é a única URL
 * de conteúdo editorial externo real do artefato, e por isso a mais exposta
 * ao mesmo auto-linkificador do LinkedIn que causou o bug do PR #5987; sem
 * comparação alguma pro caso sem-UTM, um href corrompido nessa âncora
 * específica passava batido por TODAS as checagens 2-3). `new URL().toString()`
 * normaliza (scheme lowercase, encoding canônico) então diferenças puramente
 * de forma não disparam falso positivo.
 */
function hrefsEquivalent(a: string, b: string): boolean {
  return new URL(a).toString() === new URL(b).toString();
}

/**
 * Pure: detecta o padrão de texto que dispara o bug de split de âncora
 * (achado 260823, PR #5987) — texto de âncora que COMEÇA com o wordmark
 * "diar.ia.br" **seguido de continuação** (ex: "diar.ia.br, newsletter de
 * IA"). Não é o mesmo guard de `endsInBareDomainLabel` (`weekly-linkedin-render.ts`),
 * que cobre o caso construído-em-render de rótulo TERMINANDO no domínio nu —
 * este cobre o caso descoberto no PASTE, de rótulo COMEÇANDO no domínio.
 *
 * **#8819 (25/09/2026) reavalia o que este guard detecta.** Até então,
 * `linkifyWordmark` produzia âncoras estendidas ("diar.ia.br, newsletter de
 * IA") — o padrão problemático era justamente esse: wordmark + continuação
 * DENTRO da mesma âncora, que o auto-linkificador do LinkedIn dividia em
 * duas. O #8819 mudou `linkifyWordmark` pra ancorar SÓ o wordmark (a
 * continuação vira texto puro fora do `<a>`) — texto de âncora EXATAMENTE
 * igual ao wordmark deixou de ser o padrão problemático (é agora o formato
 * INTENCIONAL da fonte) e não deve mais disparar este guard, que existe só
 * pra sinalizar o cenário de divisão observado no paste — sem continuação
 * dentro do mesmo texto de âncora, não há o que dividir. Continua ativo
 * como defesa contra `ln-selection.json`/render antigo (âncora estendida
 * residual) ou uma regressão futura que reintroduza a extensão. A UTM
 * perdida na âncora SÓ com o wordmark (#10385) é outro padrão, coberto por
 * `isWordmarkAnchorText` logo abaixo.
 *
 * Regex (não enumeração de pontuação): `WORDMARK` seguido de qualquer
 * caractere que não seja letra/dígito — cobre vírgula, ponto, dois-pontos,
 * travessão, exclamação etc. sem precisar listar cada um (a abertura
 * semanal é reescrita a cada ciclo, a pontuação logo após a menção não é
 * previsível). Exige texto MAIS LONGO que o wordmark sozinho — é essa
 * checagem de comprimento que distingue "diar.ia.br" puro (esperado,
 * inofensivo) de "diar.ia.br + continuação" (padrão do bug).
 */
const BARE_DOMAIN_ANCHOR_TEXT_RE = new RegExp(`^${WORDMARK.replace(/\./g, "\\.")}(?![a-z0-9])`, "i");
export function looksLikeBareDomainAnchorText(text: string): boolean {
  const trimmed = text.trim();
  return BARE_DOMAIN_ANCHOR_TEXT_RE.test(trimmed) && trimmed.length > WORDMARK.length;
}

/**
 * Pure (#10385): texto de âncora que COMEÇA no wordmark "diar.ia.br", COM OU
 * SEM continuação — inclui o texto exatamente igual ao wordmark, que
 * `looksLikeBareDomainAnchorText` exclui de propósito. É o predicado da
 * acusação de UTM perdida: no ciclo `26w42` a âncora só com o wordmark (o
 * formato do #8819) teve o href reescrito pra `http://diar.ia.br` no paste
 * (caso (c) do playbook), então "sem continuação" não é mais sinal de
 * âncora segura. `looksLikeBareDomainAnchorText` continua separando o
 * padrão de SPLIT (#5987, só existe com continuação) do de REESCRITA.
 */
export function isWordmarkAnchorText(text: string): boolean {
  return BARE_DOMAIN_ANCHOR_TEXT_RE.test(text.trim());
}

const WORDMARK_IN_PROSE_RE = new RegExp(`(^|[^\\w./-])${WORDMARK.replace(/\./g, "\\.")}(?![\\w/-])`, "g");

/**
 * Pure (#12777): quantas menções ao wordmark ficam em TEXTO PURO na fonte
 * (fora de `<a>`). O editor do LinkedIn auto-linka cada uma pra home, então o
 * colado traz uma âncora a mais por menção. Corpo de manchete pode ter
 * menções assim. (A seção "Vídeo da semana" teve uma até o #13045, "no canal
 * da diar.ia.br"; desde então o wordmark fica dentro do link do vídeo.)
 */
export function countUnlinkedWordmarkMentions(sourceHtml: string): number {
  const text = stripHtmlToText(sourceHtml.replace(ANCHOR_RE, " "));
  return [...text.matchAll(WORDMARK_IN_PROSE_RE)].length;
}

/**
 * Pure (#12777): âncora colada que é o auto-link do LinkedIn sobre uma menção
 * em texto puro: texto exatamente igual ao wordmark e href na home do domínio,
 * sem UTM. Só é descontada da contagem quando sobra (não casou com âncora da
 * fonte) e até o número de menções em texto puro da fonte.
 */
export function isExpectedWordmarkAutoLink(a: LinkedinPasteAuditPastedAnchor): boolean {
  if (normalizeText(a.text).toLowerCase() !== WORDMARK) return false;
  try {
    const u = new URL(a.href);
    return u.hostname.replace(/^www\./, "") === WORDMARK && !u.searchParams.has("utm_content") && (u.pathname === "/" || u.pathname === "");
  } catch {
    return false;
  }
}

/** Texto de âncora com forma de domínio nu ("muse.ai", "Keeper.AI", "www.ex.com.br"), sem esquema nem caminho. */
const BARE_DOMAIN_TEXT_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i;

function stripWww(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

/**
 * Pure (#14850): se a âncora colada tem a cara do auto-link que o editor do
 * LinkedIn cria sobre um domínio escrito em texto puro ("muse.ai" vira
 * `<a href="http://muse.ai">muse.ai</a>`), devolve o domínio (minúsculo, sem
 * `www.`); senão `null`. Exige as três coisas juntas: texto exatamente com
 * forma de domínio, href http(s) cujo host é ESSE domínio, e href na raiz
 * (sem caminho, query nem fragmento). Âncora com texto de domínio mas href
 * pra outro lugar, ou com UTM, não é auto-link: continua contando como
 * âncora a mais. O wordmark fica de fora, coberto por
 * `isExpectedWordmarkAutoLink` (#12777).
 */
export function domainAutoLinkDomain(a: LinkedinPasteAuditPastedAnchor): string | null {
  const text = normalizeText(a.text);
  if (!BARE_DOMAIN_TEXT_RE.test(text)) return null;
  const domain = stripWww(text);
  if (domain === WORDMARK) return null;
  try {
    const u = new URL(a.href);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (stripWww(u.hostname) !== domain) return null;
    if ((u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.hash !== "") return null;
    return domain;
  } catch {
    return null;
  }
}

/**
 * Pure (#14850): quantas vezes `domain` aparece em TEXTO PURO na fonte (fora
 * de `<a>`), sem diferenciar maiúsculas ("Keeper.AI" conta pra "keeper.ai").
 * Não conta o domínio dentro de um maior ("keeper.ai.com"), de URL com
 * caminho ("muse.ai/x") nem de endereço de e-mail (domínio logo após arroba).
 */
export function countUnlinkedDomainMentions(sourceHtml: string, domain: string): number {
  const text = stripHtmlToText(sourceHtml.replace(ANCHOR_RE, " "));
  const esc = stripWww(domain).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(^|[^\\w./@-])(?:www\\.)?${esc}(?![\\w/@-])(?!\\.[\\w])`, "gi");
  return [...text.matchAll(re)].length;
}

/**
 * Aviso (#14850) do auto-link de domínio tolerado. Mesmo cuidado de UI dos
 * outros hints: nunca clicar direto sobre o link colado.
 */
export function domainAutoLinkWarning(a: LinkedinPasteAuditPastedAnchor): string {
  return (
    `Auto-link do LinkedIn em "${normalizeText(a.text)}" (${a.href}): o domínio está em texto puro na fonte e ` +
    `o editor do LinkedIn criou o link ao colar (#14850). O texto está certo; remover só o link na UI antes de ` +
    `agendar, selecionando o texto por teclado e usando o popup "Edit link" da toolbar, NUNCA clicando direto ` +
    `sobre o link colado.`
  );
}

/**
 * Hint anexado (#10385) a toda âncora de wordmark cuja UTM não sobreviveu ao
 * paste, ou que sumiu do colado sem continuação a dividir. Exportado pra
 * teste e pra quem montar mensagem ao editor a partir de `result.issues`.
 * Desde o #13049 a menção da abertura aponta para a página da diar.ia.br no
 * LinkedIn, sem UTM: o mesmo hint acompanha o href divergente dessa âncora
 * (o LinkedIn a reescreve pra `http://diar.ia.br` do mesmo jeito).
 */
export const WORDMARK_HREF_REWRITE_HINT =
  ` Âncora do wordmark "${WORDMARK}" sem o link esperado — padrão conhecido (#10385, caso (c) de ` +
  `context/publishers/linkedin.md §"Newsletter LinkedIn"): o editor do LinkedIn reescreve o href da âncora ` +
  `cujo texto termina no domínio nu pra http://${WORDMARK}, mesmo sem continuação (a premissa do #8819 não ` +
  `se sustentou). Corrigir na UI via seleção por teclado + popup "Edit link", NUNCA clicando direto sobre o ` +
  `link colado.`;

/**
 * Pure (#13049 item 3): texto de âncora que TERMINA no wordmark depois de
 * outra palavra ("YouTube da diar.ia.br", o link do vídeo da semana desde o
 * #13045). É o padrão inverso do `looksLikeBareDomainAnchorText`: no paste
 * real do 26w46 o LinkedIn partiu essa âncora em "YouTube da" (href do vídeo,
 * com UTM) + "diar.ia.br" (home, sem UTM).
 */
const TRAILING_WORDMARK_RE = new RegExp(`\\S\\s+${WORDMARK.replace(/\./g, "\\.")}$`, "i");
export function endsWithWordmarkAnchorText(text: string): boolean {
  return TRAILING_WORDMARK_RE.test(normalizeText(text));
}

/**
 * Hint (#13049 item 3) da âncora que termina no wordmark e foi dividida no
 * paste. A correção do 26w46: selecionar o texto inteiro da âncora por um
 * `Range` (via `javascript_tool`, sem clicar no link) e reaplicar o link pelo
 * botão de link da toolbar, colando o href da fonte. Vira 1 âncora com a UTM.
 */
export const TRAILING_WORDMARK_SPLIT_HINT =
  ` O texto termina em "${WORDMARK}" — padrão conhecido (#13049, ciclo 26w46): o LinkedIn divide a âncora ` +
  `em duas, o começo com o href da fonte e "${WORDMARK}" apontando pra home sem UTM, e a contagem de âncoras ` +
  `sobe 1. Corrigir selecionando o texto inteiro da âncora por Range (sem clicar no link) e reaplicando o link ` +
  `pelo botão de link da toolbar com o href da fonte (Passo 8c de /diaria-linkedin-semanal).`;

/**
 * Audita o resultado do paste do corpo do artigo semanal do LinkedIn contra
 * o HTML fonte (`ln-{cycle}.html`). Veredito estruturado — `ok: false` é o
 * sinal pro Passo 8 da skill PARAR antes de agendar (nunca agendar um artigo
 * com link perdido/sem UTM ou conteúdo faltando).
 *
 * Checagens, na ordem:
 *   0. `sourceHtml` produziu ao menos 1 âncora? Se não, o input provavelmente
 *      está errado (ver docstring do guard) — falha alto em vez de validar
 *      um conjunto vazio como "tudo ok".
 *   1. Contagem de âncoras — fonte vs colado, descontados os auto-links do
 *      LinkedIn sobre o wordmark (#12777) e sobre outros domínios em texto
 *      puro na fonte (#14850; estes saem em `warnings`, sem reprovar).
 *   2. Pra CADA âncora da fonte (com ou sem UTM — #5988 review: o link do
 *      Use Melhor, `um.url`, nunca carrega UTM e por isso ficava INTEIRAMENTE
 *      fora das checagens 2-3 antes desta correção): existe uma âncora colada
 *      com o MESMO TEXTO (normalizado)? Se não — perdida/dividida (chave é o
 *      TEXTO, não a URL base: várias âncoras deste artefato — os 3 CTAs de
 *      assinatura, a menção da abertura — compartilham a mesma base
 *      `https://diar.ia.br`, então casar por URL base seria ambíguo; o texto
 *      de cada uma é único). Href (fonte ou colado) que não parseia como URL
 *      vira issue própria, distinta de "sem UTM" — ver `Utm.valid`.
 *   3. Se encontrada por texto: âncora da fonte carrega `utm_campaign`/
 *      `utm_content`? Se sim, comparar com os da âncora colada. Se NÃO (ex:
 *      link Use Melhor) — não há UTM pra comparar, então compara o `href`
 *      bruto (normalizado, `hrefsEquivalent`) como único sinal disponível de
 *      que o link não foi trocado/corrompido no paste.
 *   4. `pastedTextLength` vs tamanho do texto da fonte, com tolerância (ver
 *      `TEXT_LENGTH_TOLERANCE_RATIO`) — sinal secundário e grosso. Um
 *      `pastedTextLength` não-finito (`NaN`/negativo) vira issue própria em
 *      vez de silenciosamente não disparar a comparação.
 */
export function auditLinkedinPaste(input: LinkedinPasteAuditInput): LinkedinPasteAuditResult {
  const issues: string[] = [];
  const sourceAnchors = extractAnchorsFromHtml(input.sourceHtml);
  const pasted = input.pastedAnchors;

  // 0. Fonte sem NENHUMA âncora é sinal de input errado, não de artigo sem
  // links: `ln-{cycle}.html` sempre tem pelo menos os 3 CTAs de assinatura
  // (ver `renderLinkedinWeeklyHtml`). Sem este guard, `sourceHtml` vazio/
  // errado por engano do caller produziria `ok: true` sem verificar nada —
  // as checagens 1-3 não têm o que iterar, e a 4 quase sempre cai dentro da
  // tolerância por coincidência de tamanhos pequenos.
  if (sourceAnchors.length === 0) {
    issues.push(
      "Nenhuma âncora encontrada em sourceHtml — confira se o conteúdo de ln-{cycle}.html foi passado " +
        "corretamente (o artefato sempre tem ao menos os 3 CTAs de assinatura). Sem âncoras de referência, " +
        "esta auditoria não valida nada.",
    );
  }

  // 2-3. Por âncora da FONTE (com ou sem UTM): achar por TEXTO no colado,
  // comparar UTM (se a fonte carrega) ou href bruto (se não carrega — #5988).
  const usedPastedIdx = new Set<number>();
  for (const sa of sourceAnchors) {
    const saUtm = getUtm(sa.href);
    if (!saUtm.valid) {
      issues.push(`Âncora "${sa.text}": href da FONTE não é uma URL válida ("${sa.href}") — não foi possível auditar esta âncora.`);
      continue;
    }

    const saTextNorm = normalizeText(sa.text);
    let matchIdx = -1;
    for (let i = 0; i < pasted.length; i++) {
      if (usedPastedIdx.has(i)) continue;
      if (normalizeText(pasted[i].text) === saTextNorm) {
        matchIdx = i;
        break;
      }
    }

    if (matchIdx === -1) {
      // Com continuação: padrão de SPLIT (#5987). Sem continuação (wordmark
      // exato, formato do #8819): padrão de REESCRITA do href (#10385).
      const bugHint = looksLikeBareDomainAnchorText(sa.text)
        ? ` Texto começa com "${WORDMARK}" — padrão conhecido do bug de split de âncora (PR #5987, ver ` +
          `context/publishers/linkedin.md §"Newsletter LinkedIn"): corrigir via seleção por teclado + popup ` +
          `"Edit link" da toolbar, NUNCA clicar direto sobre o link colado (risco de deslocar a seleção e ` +
          `apagar outro parágrafo em silêncio).`
        : isWordmarkAnchorText(sa.text)
          ? WORDMARK_HREF_REWRITE_HINT
          : endsWithWordmarkAnchorText(sa.text)
            ? TRAILING_WORDMARK_SPLIT_HINT
            : "";
      issues.push(`Âncora "${sa.text}" (${sa.href}) não foi encontrada no colado com o texto completo — UTM perdida ou âncora dividida.${bugHint}`);
      continue;
    }

    usedPastedIdx.add(matchIdx);
    const pastedUtm = getUtm(pasted[matchIdx].href);
    if (!pastedUtm.valid) {
      issues.push(`Âncora "${sa.text}": href COLADO não é uma URL válida ("${pasted[matchIdx].href}") — não foi possível confirmar o link.`);
      continue;
    }

    if (saUtm.campaign || saUtm.content) {
      const utmIssues: string[] = [];
      if (saUtm.campaign && saUtm.campaign !== pastedUtm.campaign) {
        utmIssues.push(`Âncora "${sa.text}": utm_campaign divergente — esperado "${saUtm.campaign}", colado "${pastedUtm.campaign ?? "(ausente)"}".`);
      }
      if (saUtm.content && saUtm.content !== pastedUtm.content) {
        utmIssues.push(`Âncora "${sa.text}": utm_content divergente — esperado "${saUtm.content}", colado "${pastedUtm.content ?? "(ausente)"}".`);
      }
      // #10385: âncora de wordmark com o texto intacto mas a UTM perdida é o
      // caso (c) do playbook (href reescrito pra http://diar.ia.br) — acusar
      // com o hint, com ou sem continuação. Hint só na 1ª mensagem da âncora,
      // pra não repetir o mesmo parágrafo em campaign e content.
      if (utmIssues.length > 0 && isWordmarkAnchorText(sa.text)) {
        utmIssues[0] += WORDMARK_HREF_REWRITE_HINT;
      }
      issues.push(...utmIssues);
    } else {
      // #5988 review: âncora da fonte SEM UTM (ex: link Use Melhor, `um.url`
      // em weekly-linkedin-render.ts) — nada de UTM pra comparar, então o
      // href bruto é o único sinal disponível de que o link não foi
      // trocado/corrompido no paste (sem isso, esta âncora ficava totalmente
      // fora da auditoria — achado do review desta PR).
      if (!hrefsEquivalent(sa.href, pasted[matchIdx].href)) {
        issues.push(
          `Âncora "${sa.text}": href colado diverge do esperado — esperado "${sa.href}", colado ` +
            `"${pasted[matchIdx].href}" (esta âncora não carrega UTM, o href bruto é o único sinal disponível).` +
            // #13049: a menção da abertura (página do LinkedIn, sem UTM) cai aqui quando o LinkedIn a reescreve.
            (isWordmarkAnchorText(sa.text) ? WORDMARK_HREF_REWRITE_HINT : ""),
        );
      }
    }
  }

  // 1. Contagem de âncoras (depois do casamento por texto, #12777: o auto-link
  // do LinkedIn sobre menção do wordmark em texto puro é âncora a mais
  // esperada, não perda nem duplicação — ver `isExpectedWordmarkAutoLink`).
  const unusedPasted = pasted.filter((_, i) => !usedPastedIdx.has(i));
  const toleratedAutoLinks = Math.min(
    unusedPasted.filter((a) => isExpectedWordmarkAutoLink(a)).length,
    countUnlinkedWordmarkMentions(input.sourceHtml),
  );
  // #14850: auto-link do LinkedIn sobre outro domínio escrito em texto puro
  // na fonte ("muse.ai", "Keeper.AI" no 26w49). Descontado da contagem até o
  // número de menções daquele domínio em texto puro, e reportado à parte em
  // `warnings` com a instrução de remoção — não reprova.
  const warnings: string[] = [];
  const domainAutoLinksSeen = new Map<string, number>();
  let toleratedDomainAutoLinks = 0;
  for (const a of unusedPasted) {
    const domain = domainAutoLinkDomain(a);
    if (domain === null) continue;
    const seen = domainAutoLinksSeen.get(domain) ?? 0;
    if (seen >= countUnlinkedDomainMentions(input.sourceHtml, domain)) continue;
    domainAutoLinksSeen.set(domain, seen + 1);
    toleratedDomainAutoLinks++;
    warnings.push(domainAutoLinkWarning(a));
  }
  if (sourceAnchors.length !== pasted.length - toleratedAutoLinks - toleratedDomainAutoLinks) {
    issues.push(
      `Contagem de âncoras diverge: fonte tem ${sourceAnchors.length}, colado tem ${pasted.length}` +
        (toleratedAutoLinks > 0 ? ` (${toleratedAutoLinks} auto-link(s) do wordmark descontado(s))` : "") +
        (toleratedDomainAutoLinks > 0 ? ` (${toleratedDomainAutoLinks} auto-link(s) de domínio em texto puro descontado(s))` : "") +
        `. Diferença sugere link perdido, duplicado ou dividido no paste.`,
    );
  }

  // 4. Tamanho do texto — sinal secundário, tolerância relativa (ver docstring da constante).
  // Valida finitude/não-negatividade primeiro: um `pastedTextLength` quebrado
  // (extração ao vivo falhou, DOM não achado, leitura antes do editor montar)
  // produziria `NaN`, e `NaN > tolerância` é `false` em JS — a checagem
  // passaria em silêncio em vez de sinalizar que não pôde rodar.
  if (!Number.isFinite(input.pastedTextLength) || input.pastedTextLength < 0) {
    issues.push(
      `pastedTextLength inválido (${JSON.stringify(input.pastedTextLength)}) — a extração de ` +
        `editor.textContent.length falhou ou não devolveu um número; não foi possível auditar o tamanho do texto colado.`,
    );
  } else {
    const sourceTextLength = stripHtmlToText(input.sourceHtml).length;
    if (sourceTextLength > 0) {
      const diffRatio = Math.abs(input.pastedTextLength - sourceTextLength) / sourceTextLength;
      if (diffRatio > TEXT_LENGTH_TOLERANCE_RATIO) {
        const direction = input.pastedTextLength < sourceTextLength ? "menor" : "maior";
        issues.push(
          `Tamanho do texto colado diverge do esperado: fonte tem ${sourceTextLength} caracteres, colado tem ` +
            `${input.pastedTextLength} (${direction}, ${(diffRatio * 100).toFixed(1)}% de diferença — tolerância ` +
            `${(TEXT_LENGTH_TOLERANCE_RATIO * 100).toFixed(0)}%). Sinal secundário e grosso — as checagens de âncora ` +
            `acima são o detector primário de perda pontual de conteúdo.`,
        );
      }
    }
  }

  return { ok: issues.length === 0, issues, warnings };
}
