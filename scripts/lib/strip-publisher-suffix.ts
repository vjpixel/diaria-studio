/**
 * strip-publisher-suffix.ts (#2140, extended in #2664 + #2672)
 *
 * Remove o sufixo de veículo que sites de imprensa embutem no título da página,
 * e remove ponto final residual de títulos de artigos.
 *
 * ## Sufixo de veículo (#2140, #2664)
 *
 * Separador ` | ` (pipe com espaços):
 *   "Especialistas criticam IA no Brasil | G1"
 *     → "Especialistas criticam IA no Brasil"
 *   "Gigantes da IA terão IPOs | Blogs | CNN Brasil"
 *     → "Gigantes da IA terão IPOs"
 *
 *   Regra: remover da 1ª ocorrência de " | " em diante. Anti-falso-positivo:
 *   se o prefixo antes do " | " tiver < MIN_PREFIX_LEN chars, manter original.
 *   Pipes sem espaços não são tocados.
 *
 * Separador ` - ` / ` — ` (traço / travessão) (#2664):
 *   "ChatGPT consegue fazer check-up do seu PC; veja como - Canaltech"
 *     → "ChatGPT consegue fazer check-up do seu PC; veja como"
 *
 *   Anti-falso-positivo: SOMENTE strip se o sufixo bate com KNOWN_DASH_PUBLISHERS.
 *   Títulos como "OpenAI lança GPT-5 - o maior modelo" NÃO são tocados porque
 *   "o maior modelo" não está na lista de veículos conhecidos.
 *   Verifica a ÚLTIMA ocorrência do separador (handle: "título - subtítulo - Veículo").
 *
 * ## Ponto final (#2672)
 *
 *   "OpenAI reports median Codex output tokens grew 56x since November 2025."
 *     → "OpenAI reports median Codex output tokens grew 56x since November 2025"
 *
 *   Preserva: `?`, `!`, `…`, `...` (reticências — intencionais).
 *   Strip: ponto único no fim (residual do og:title da fonte).
 *   Não aplica MIN_PREFIX_LEN guard — ponto em título curto também deve ser removido.
 *
 * ## Ordem das normalizações em normalizeItemTitle()
 *
 *   1. stripTrailingPeriod  → pre-pass: expõe sufixo de veículo grudado num ponto
 *      (ex: "...veja como - Canaltech." → "...veja como - Canaltech", senão
 *      "canaltech." não bate a allowlist de KNOWN_DASH_PUBLISHERS)
 *   2. stripPublisherSuffix → remove sufixo de veículo
 *   3. stripTrailingPeriod  → remove ponto residual exposto pelo strip de veículo
 *      (ex: "Evento ocorreu. - Canaltech" → strip Canaltech → "Evento ocorreu."
 *      → strip ponto → "Evento ocorreu")
 *
 *   Ver docstring de normalizeItemTitle() abaixo para os dois casos reais
 *   (#2664) que motivam o sandwich de 3 passos.
 *
 * ## Wrapper "Watch "..." on YouTube" (#4826)
 *
 *   Alguns scrapers/clientes de captura de link (inbox editorial, RSS de
 *   canal) embrulham o título de vídeo do YouTube num wrapper de client:
 *
 *     'Watch "AI just created a brand new virus. Should we be scared? | BBC News" on YouTube'
 *       → "AI just created a brand new virus. Should we be scared?"
 *
 *   `stripYoutubeWatchWrapper` remove o wrapper `Watch "..." on YouTube`
 *   (ou a variante sem o sufixo `on YouTube`, com o canal colado fora das
 *   aspas: `Watch "..." | Canal`), mantendo só o conteúdo entre aspas. O
 *   sufixo de canal colado DENTRO das aspas (` | BBC News` no exemplo acima)
 *   sobra exposto após esse strip e é removido pelo passo seguinte de
 *   `stripPublisherSuffix` (mesma pipeline de `normalizeItemTitle`) — não
 *   duplicamos a lógica de sufixo de canal aqui.
 *
 * ## Funções exportadas
 *   - `stripPublisherSuffix(title)` — sufixo ` | ` + ` - ` / ` — ` / ` • ` (lista, #2984)
 *   - `stripTrailingPeriod(title)` — ponto final único
 *   - `stripYoutubeWatchWrapper(title)` — wrapper `Watch "..." on YouTube` (#4826)
 *   - `stripClickbaitTail(title)` — "; entenda", "; veja como…", ": guia completo…" (#9380)
 *   - `normalizeBracketPrefix(title)` — "[AINews] X" → "AINews: X" (#9380)
 *   - `normalizeItemTitle(title)` — wrapper + prefixo + sufixo + cauda + ponto
 *
 * #9380: separadores ` · ` e ` / ` entram no strip por allowlist; sufixo com
 * cara de domínio (`claude.dev`) conta como veículo em todos os separadores
 * de traço. Aplicado a TODO item do pool em `categorize.ts`, não só no inbox.
 *
 * #10313: com `url` (opcional), sufixo de traço cujo nome compactado bate com
 * o domínio do item ("Saúde Digital News" ↔ saudedigitalnews.com.br) também
 * conta como veículo — cobre o veículo de nicho fora da allowlist.
 *   - `KNOWN_DASH_PUBLISHERS` — set de veículos (lowercase) para traço/travessão
 *   - `MIN_PREFIX_LEN` — constante de boundary para testes
 */

/**
 * Comprimento mínimo (em chars) do que sobra antes do separador para aceitar
 * o strip. Exportado para que os testes de boundary possam importar a
 * constante — qualquer ajuste futuro fica sincronizado automaticamente.
 */
export const MIN_PREFIX_LEN = 15;

/**
 * Veículos conhecidos (lowercase) para strip de traço/travessão (#2664).
 *
 * Pipe ` | ` usa heurística de comprimento (quase sempre é sufixo de veículo).
 * Traço/travessão ` - ` / ` — ` aparecem tanto em sufixo de veículo QUANTO
 * em conteúdo legítimo do título ("GPT-5 - o maior modelo"), então exigem
 * match contra esta lista para evitar falsos positivos.
 *
 * Match case-insensitive: sufixo é lowercased antes da busca no set.
 * Exportado para que testes possam verificar cobertura sem hardcodar nomes.
 */
export const KNOWN_DASH_PUBLISHERS = new Set([
  // Brasil
  "canaltech",
  "techtudo",
  "olhar digital",
  "exame",
  "g1",
  "infomoney",
  "gizmodo brasil",
  "cnn brasil",
  "uol",
  "folha de s.paulo",
  "folha de são paulo",
  "o globo",
  "agência brasil",
  "agencia brasil",
  "tecmundo",
  "metrópoles",
  "metropoles",
  "tabnews",
  "startups",
  "computerworld",
  "terra",
  "r7",
  "correio braziliense",
  "valor econômico",
  "valor economico",
  "estadão",
  "estadao",
  "band",
  "sbt news",
  "record",
  "meio&mensagem",
  "meio e mensagem",
  "mobile time",
  // Brasil (#2984)
  "squadhub",
  "tecnoblog",
  // Internacional
  "techcrunch",
  "the verge",
  "wired",
  "ars technica",
  "mit technology review",
  "mit tech review",
  "the new york times",
  "new york times",
  "nyt",
  "bloomberg",
  "reuters",
  "bbc",
  "bbc news",
  "bbc brasil",
  "financial times",
  "ft",
  "forbes",
  "fortune",
  "business insider",
  "engadget",
  "venturebeat",
  "9to5mac",
  "9to5google",
  "macrumors",
  "the guardian",
  "guardian",
  "washington post",
  "the washington post",
  "axios",
  "politico",
  "nature",
  "science",
  "ieee spectrum",
  "zdnet",
  "cnet",
  "pcmag",
  "tomshardware",
  "anandtech",
  "the information",
  "semafor",
  // #9380 — casos reais em que o editor limpou à mão
  "bbc news brasil",
  "muahoolab",
  "descomplicando sites",
  "elevenmind",
]);

/**
 * Sufixo com cara de domínio (`claude.dev`, `MachineLearningMastery.com`) — #9380.
 * Domínio como sufixo é sempre atribuição de site, nunca conteúdo do título.
 */
// TLDs restritos de propósito: `.js`/`.ai`/`.io` são nomes de produto
// (Next.js, Character.ai, Socket.io), não atribuição de site.
const DOMAIN_LIKE_SUFFIX_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(com|com\.br|br|dev|org|net)$/i;

// Marcas que só valem como sufixo no separador ` · ` (formato de página do
// Hugging Face) — com traço seriam sujeito do título ("acordo - Hugging Face").
const MIDDOT_ONLY_PUBLISHERS = new Set(["hugging face"]);

/** Comprimento mínimo do nome compactado pra casar com o domínio (#10313). */
const MIN_DOMAIN_MATCH_LEN = 4;

/** #15626: honoríficos/prefixos genéricos no início do sufixo de autor/veículo. */
const HONORIFIC_PREFIX_RE = /^\s*(?:(?:professor(?:a)?|prof\.?|dr\.?|dra\.?|blog|canal|portal|site)\s+)+/i;

/** Lowercase, sem diacríticos, só [a-z0-9] — "Saúde Digital News" → "saudedigitalnews". */
function compactName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

/**
 * #10313: o sufixo é o NOME do veículo do próprio item quando, compactado
 * (sem acento/espaço/pontuação), bate com um rótulo do hostname da URL
 * (ou com o hostname inteiro sem `www.` e sem os rótulos de TLD).
 * Ex: "Saúde Digital News" ↔ saudedigitalnews.com.br.
 * #15626: honorífico inicial (professor, dr, blog...) é descartado se o resto tiver ≥ 6 chars.
 * Sem URL (ou URL inválida) → false: o comportamento antigo fica intacto.
 *
 * @pure
 */
export function suffixMatchesUrlHost(suffix: string, url: string | undefined): boolean {
  if (!url) return false;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  const compactSuffix = compactName(suffix);
  if (compactSuffix.length < MIN_DOMAIN_MATCH_LEN) return false;
  // #15626: honorífico/prefixo genérico no INÍCIO do sufixo ("Professor Diogo
  // Puiatti" ↔ diogopuiatti.com.br). Só vale com o resto ≥ 6 caracteres.
  const stripped = compactName(suffix.replace(HONORIFIC_PREFIX_RE, ""));
  const labels = host.replace(/^www\./, "").split(".");
  // Descarta TLD (e o 2º nível genérico de ccTLD: com.br, co.uk, org.br...).
  const tldParts = new Set(["com", "org", "net", "gov", "edu", "co", "br", "uk", "pt", "io", "ai", "news", "info"]);
  let end = labels.length;
  while (end > 1 && tldParts.has(labels[end - 1])) end--;
  const nameLabels = labels.slice(0, end);
  const matches = (c: string): boolean =>
    nameLabels.some((l) => compactName(l) === c) || compactName(nameLabels.join("")) === c;
  if (matches(compactSuffix)) return true;
  return stripped !== compactSuffix && stripped.length >= 6 && matches(stripped);
}

function isKnownPublisherSuffix(suffix: string, middot: boolean, url?: string): boolean {
  return (
    KNOWN_DASH_PUBLISHERS.has(suffix) ||
    DOMAIN_LIKE_SUFFIX_RE.test(suffix) ||
    (middot && MIDDOT_ONLY_PUBLISHERS.has(suffix)) ||
    suffixMatchesUrlHost(suffix, url)
  );
}

/**
 * Strip sufixo via ` | ` (pipe separador — #2140).
 * Strip da 1ª ocorrência em diante. Anti-FP: prefixo < MIN_PREFIX_LEN → manter.
 */
function stripPipeSuffix(title: string): string {
  const trimmed = title.trim();
  const idx = trimmed.indexOf(" | ");
  if (idx === -1) {
    // Nenhum " | " no título — retornar intacto (sem alterar whitespace do chamador).
    return title;
  }
  const prefix = trimmed.slice(0, idx).trim();
  if (prefix.length < MIN_PREFIX_LEN) {
    // Anti-falso-positivo: prefixo muito curto — manter original.
    // Retorna `title` (não `trimmed`) para preservar espaços do chamador.
    return title;
  }
  return prefix;
}

/**
 * Strip sufixo via ` - `, ` — ` (traço/travessão — #2664) ou ` • ` (bullet — #2984).
 * SOMENTE strip se o sufixo bate com KNOWN_DASH_PUBLISHERS (case-insensitive).
 * Verifica a ÚLTIMA ocorrência do separador para handle de "título - sub - Veículo".
 * Anti-FP: prefixo < MIN_PREFIX_LEN → manter.
 */
function stripDashSuffix(title: string, url?: string): string {
  const trimmed = title.trim();

  const dashIdx = trimmed.lastIndexOf(" - ");     // espaço-hífen-espaço
  const emDashIdx = trimmed.lastIndexOf(" — ");   // espaço-travessão-espaço
  const bulletIdx = trimmed.lastIndexOf(" • ");   // espaço-bullet-espaço (#2984)
  const middotIdx = trimmed.lastIndexOf(" · ");   // espaço-middot-espaço (#9380)
  const slashIdx = trimmed.lastIndexOf(" / ");    // espaço-barra-espaço (#9380)

  // Escolhe o separador mais à direita
  let sepStart = -1;
  for (const idx of [dashIdx, emDashIdx, bulletIdx, middotIdx, slashIdx]) {
    if (idx >= 0 && idx > sepStart) sepStart = idx;
  }

  if (sepStart === -1) return title;

  // " - ", " — ", " • ", " · " e " / " têm todos 3 chars (travessão U+2014 e bullet U+2022
  // são 1 code unit cada em JS).
  const SEP_LEN = 3;
  // #9380: hífen residual pós-veículo ("Guia - Elevenmind -") é descartado.
  const suffix = trimmed
    .slice(sepStart + SEP_LEN)
    .trim()
    .replace(/\s*[-—]$/, "")
    .trim()
    .toLowerCase();

  // Anti-falso-positivo principal: só strip se o sufixo é veículo conhecido
  if (!isKnownPublisherSuffix(suffix, sepStart === middotIdx, url)) return title;

  const prefix = trimmed.slice(0, sepStart).trim();
  if (prefix.length < MIN_PREFIX_LEN) return title;

  return prefix;
}

/**
 * Remove o sufixo de atribuição de veículo de um título de artigo.
 * Handles: ` | ` (pipe) + ` - ` / ` — ` (traço/travessão) + ` • ` (bullet, #2984).
 *
 * @param title - Título bruto (ex: vindo de og:title / <title>).
 * @param url - (opcional, #10313) URL do item — sufixo de traço que bate com o
 *              domínio dela conta como veículo mesmo fora da allowlist.
 * @returns Título limpo, ou o original se o strip produziria prefixo muito curto
 *          ou o sufixo de traço/travessão não for veículo conhecido.
 *
 * @pure
 */
export function stripPublisherSuffix(title: string, url?: string): string {
  // Pipe primeiro (strip mais amplo — strip tudo após o 1º " | ")
  const afterPipe = stripPipeSuffix(title);
  // Depois traço/travessão (só se sufixo é veículo conhecido ou bate com o
  // domínio da URL do item, #10313)
  return stripDashSuffix(afterPipe, url);
}

/**
 * Remove ponto final único de um título de artigo (#2672).
 *
 * Manchetes NÃO terminam com ponto — mas og:title de muitos artigos
 * inclui ponto final (ex: feed RSS, sites internacionais).
 *
 * Preserva:
 *   - `?` e `!` — pontuação intencional
 *   - `…` (U+2026, reticências unicode)
 *   - `...` (3+ pontos consecutivos — reticências ascii)
 *
 * Não aplica MIN_PREFIX_LEN guard — título curto com ponto final também
 * deve ter o ponto removido (ex: "IA." → "IA").
 *
 * ## Whitespace asymmetry conhecida (#2693 item 4)
 *
 * Este método tem tratamento de whitespace ASSIMÉTRICO entre os dois ramos,
 * por design pinado em teste (não é um bug latente — é contrato):
 *
 *   - Ramo "sem ponto final" → retorna `title` intacto, preservando espaços
 *     de borda do chamador (mesma convenção de `stripPipeSuffix`/`stripDashSuffix`
 *     — "retorna `title`, não `trimmed`, pra preservar espaços do chamador").
 *     Ex: `stripTrailingPeriod("  Hello  ")` → `"  Hello  "` (inalterado).
 *
 *   - Ramo "com ponto final" → opera sobre `trimmed` (já sem espaços de
 *     borda) e retorna `trimmed.slice(0, -1).trimEnd()`, que também descarta
 *     o espaço de ABERTURA (não só o de fechamento). Ex:
 *     `stripTrailingPeriod("  Hello.  ")` → `"Hello"` (espaço de abertura
 *     também removido — ver teste "remove ponto final com espaços ao redor").
 *
 * Ou seja: o resultado preserva leading whitespace SOMENTE quando nada foi
 * strippado. Isso é inconsistente em teoria, mas o call-site real (og:title
 * de artigo, sempre `.trim()`-ado a montante no pipeline de scraping antes
 * de chegar aqui) nunca exercita a diferença — leading whitespace só
 * apareceria em input sintético/teste. Um fixer anterior (#2692 self-review)
 * julgou arriscado normalizar isso porque o ramo "com ponto" já tinha teste
 * de regressão travando o comportamento atual (`strip-publisher-suffix.test.ts`
 * — "remove ponto final com espaços ao redor (trimEnd() aplicado)"); mudar o
 * ramo "sem ponto" pra também descartar leading whitespace quebraria a
 * simetria com `stripPipeSuffix`/`stripDashSuffix` (que preservam por
 * contrato). Não tocado nesta passada pelo mesmo motivo — ver teste de
 * regressão dedicado em `test/strip-publisher-suffix.test.ts` que documenta
 * ambos os ramos lado a lado.
 *
 * @param title - Título (pode já ter passado por stripPublisherSuffix).
 * @returns Título sem ponto final, ou original se o ponto é parte de reticências.
 *
 * @pure
 */
export function stripTrailingPeriod(title: string): string {
  const trimmed = title.trim();
  // Reticências: 2+ pontos consecutivos no fim → preservar
  if (/\.{2,}$/.test(trimmed)) return title;
  // Reticências unicode → preservar
  if (trimmed.endsWith("…")) return title;
  // Ponto único no fim → strip
  if (trimmed.endsWith(".")) {
    return trimmed.slice(0, -1).trimEnd();
  }
  return title;
}

/**
 * Remove o wrapper `Watch "..." on YouTube` que alguns scrapers/clientes de
 * captura de link adicionam ao extrair metadata de vídeos do YouTube (#4826).
 * Mantém apenas o conteúdo entre aspas — qualquer texto após a aspa de
 * fechamento (` on YouTube`, ou um sufixo de canal colado fora das aspas,
 * ex: `Watch "..." | BBC News`) é boilerplate do wrapper e é descartado.
 *
 * Aceita aspas retas (`"`) e curvas (`"` `"`). Âncora a string INTEIRA
 * (início `^` e fim `$`) — um título real que só *começa* com `Watch "..."`
 * mas continua com prosa própria depois da aspa de fechamento (ex: título de
 * artigo sobre uma série chamada assim) não bate o padrão e fica intacto,
 * porque o texto remanescente não é nem `on YouTube` nem um sufixo `| Canal`.
 *
 * Sufixo de canal colado DENTRO das aspas (`Watch "Título | Canal" on
 * YouTube`) sobra exposto no resultado — removido depois por
 * `stripPublisherSuffix` dentro de `normalizeItemTitle`, não aqui (mantém
 * a lógica de sufixo de canal num único lugar).
 *
 * Títulos que não batem o padrão retornam inalterados.
 *
 * @pure
 */
export function stripYoutubeWatchWrapper(title: string): string {
  const trimmed = title.trim();
  const match = trimmed.match(
    /^watch\s+["“]([\s\S]+)["”]\s*(?:on\s+youtube\.?|\|\s*\S.*)?\s*$/i,
  );
  if (!match) return title;
  const inner = match[1].trim();
  return inner.length > 0 ? inner : title;
}

/**
 * Cauda de clickbait de portal (#9380): "; entenda", "; veja como…",
 * "; saiba mais…", ": guia completo…". Só remove se sobrar prefixo
 * ≥ MIN_PREFIX_LEN. Âncora no FIM do título.
 *
 * @pure
 */
const CLICKBAIT_TAIL_RES: RegExp[] = [
  /\s*;\s*(?:entenda|saiba|veja|confira)\b[^;]*$/i,
  /\s*:\s*(?:um\s+|o\s+)?guia\s+completo\b[^:]*$/i,
];

export function stripClickbaitTail(title: string): string {
  const trimmed = title.trim();
  for (const re of CLICKBAIT_TAIL_RES) {
    const m = trimmed.match(re);
    if (m && m.index !== undefined) {
      const prefix = trimmed.slice(0, m.index).trim();
      if (prefix.length >= MIN_PREFIX_LEN) return prefix;
    }
  }
  return title;
}

/**
 * Prefixo de newsletter entre colchetes (#9380): "[AINews] X" → "AINews: X".
 *
 * @pure
 */
export function normalizeBracketPrefix(title: string): string {
  const m = title.trim().match(/^\[([^\]\n]{2,40})\]\s+(\S[\s\S]*)$/);
  if (!m) return title;
  return `${m[1].trim()}: ${m[2]}`;
}

/**
 * Teto de iterações do loop de `normalizeItemTitle` (defensivo — nenhum título
 * real deveria ter dezenas de sufixos de veículo encadeados; existe só pra
 * nunca travar em input patológico).
 */
const MAX_NORMALIZE_ITERATIONS = 10;

/**
 * Normalização completa de título de item (#2664 + #2672 + #3647).
 *
 * Ordem por passada: ponto final → sufixo de veículo → ponto final (sandwich).
 * O ponto final pode aparecer de dois lados do separador de veículo, e os dois
 * casos precisam funcionar:
 *   - "Evento ocorreu. - Canaltech"  → o ponto vem ANTES do separador. O strip
 *     de veículo o expõe no fim ("Evento ocorreu.") e o segundo strip de ponto
 *     o remove → "Evento ocorreu".
 *   - "...veja como - Canaltech."    → o ponto vem DEPOIS do veículo, grudado
 *     no nome ("Canaltech."). Sem o PRIMEIRO strip de ponto, o lookup na
 *     allowlist falha ("canaltech." ∉ KNOWN_DASH_PUBLISHERS) e o sufixo
 *     sobrevive. O primeiro strip remove o ponto → "...veja como - Canaltech",
 *     daí o strip de veículo casa e remove → "...veja como" (caso real #2664).
 * `stripTrailingPeriod` é idempotente, então o duplo strip é seguro.
 *
 * #3647: `stripDashSuffix` (dentro de `stripPublisherSuffix`) só remove UMA
 * camada de sufixo por chamada — verifica só a ÚLTIMA ocorrência do separador.
 * Um título com sufixos de veículo ENCADEADOS (ex: "Título - Reuters - CNN
 * Brasil", ambos em `KNOWN_DASH_PUBLISHERS`) precisava de 2 chamadas externas
 * pra normalizar completamente, o que só acontecia por acidente quando o
 * chamador invocava a função 2x (`enrich-inbox-articles.ts` fazia isso sem
 * querer — 1x no worker, 1x no passe final sobre o array inteiro — e o
 * segundo strip saía sem entry correspondente no outcome log). A função
 * repete a passada completa até estabilizar, tornando-a de fato idempotente
 * numa única chamada — o contrato `@pure`/idempotente já documentado aqui
 * passa a valer sem depender de o chamador invocar 2x.
 *
 * #4826: `stripYoutubeWatchWrapper` roda PRIMEIRO, antes do sandwich de ponto
 * final / sufixo de veículo — o wrapper `Watch "..." on YouTube` embrulha o
 * título inteiro (não é um sufixo colado no fim), então precisa ser removido
 * antes que o resto da pipeline veja o título real. Um sufixo de canal colado
 * DENTRO das aspas do wrapper (`Watch "Título | Canal" on YouTube`) sobra
 * exposto após esse primeiro passo e é pego pelo `stripPublisherSuffix` na
 * mesma iteração do loop — sem precisar de uma segunda passada dedicada.
 *
 * @param title - Título bruto (de og:title / <title> / pipeline).
 * @param url - (opcional, #10313) URL do item, repassada a `stripPublisherSuffix`
 *              pra reconhecer o sufixo " - {Nome do veículo}" pelo domínio.
 * @returns Título normalizado (todas as camadas de sufixo de veículo removidas).
 *
 * @pure
 */
export function normalizeItemTitle(title: string, url?: string): string {
  let current = title;
  for (let i = 0; i < MAX_NORMALIZE_ITERATIONS; i++) {
    const next = stripTrailingPeriod(
      stripClickbaitTail(
        stripPublisherSuffix(
          stripTrailingPeriod(normalizeBracketPrefix(stripYoutubeWatchWrapper(current))),
          url,
        ),
      ),
    );
    if (next === current) return next;
    current = next;
  }
  return current;
}
