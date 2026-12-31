/**
 * edition-cache-reader.ts (#6187 item 3 — camada de leitura unificada Beehiiv → Kit)
 *
 * ## O problema que este módulo resolve
 *
 * O cache local de edições publicadas é **híbrido permanente**, não
 * transitório (achado central do #6187): `data/beehiiv-cache/` tem os
 * posts publicados na Beehiiv até o cutover (264 arquivos medidos em
 * 02/09/2026 — 258 `confirmed` + 6 `draft`, último `publish_date`
 * 2026-09-02; `#7182` corrige a contagem "259" e a moldura "congelado" que
 * este cabeçalho carregava antes — o arquivo continua CRESCENDO: cada
 * edição publicada via Beehiiv grava um novo arquivo aqui, mesmo depois do
 * cutover, não é um snapshot fixo do momento do corte), read-only só no
 * sentido de "este módulo não escreve nele"; um cache Kit paralelo
 * (`data/kit-cache/broadcasts/`) cresce a partir do cutover. "Reconstruir
 * o cache Beehiiv a partir do Kit" é impossível por construção — a conta
 * Kit foi criada em 2026 e não tem (nem vai ter) as edições antigas.
 *
 * Em vez de fazer os ~38 consumidores que varrem "todas as edições" (dedup,
 * arquivo, hubs, entidades, cobertura de corpus) saberem sobre as DUAS
 * origens, este módulo lê as duas e devolve **uma lista só**, ordenada por
 * data, normalizada pro mesmo shape (`UnifiedCachedPost`) — os consumidores
 * não precisam saber de qual origem veio cada edição.
 *
 * ## O que este módulo NÃO faz
 *
 * - Não escreve nenhum cache (nem Beehiiv nem Kit) — é só leitura. O
 *   escritor do lado Beehiiv já existe (`scripts/beehiiv-sync.ts`); um
 *   escritor equivalente pro lado Kit (`kit-sync.ts`) é trabalho futuro,
 *   fora do escopo desta unidade — `loadKitCache` já está pronto pra ler o
 *   diretório quando esse escritor existir (ver nota abaixo sobre
 *   `data/kit-cache/` ainda não existir na prática).
 * - Não decide nada de escrita/publicação — o envio é só Kit desde o
 *   #11225 (a chave `publishing.newsletter.backend`, #464, saiu), ortogonal
 *   a este módulo de LEITURA histórica.
 * - Não BUSCA cliques por link em nenhuma API — do lado Kit isso é
 *   `getBroadcastClicks` (`kit-client.ts`); do lado Beehiiv, ninguém busca
 *   mais desde o #11225 (o `beehiiv-clicks-enricher` foi aposentado e o
 *   cache é arquivo histórico). Este módulo só
 *   NORMALIZA o que já está em disco pro shape unificado — ver `stats`
 *   abaixo (#6185, item 2 reescrito).
 *
 * ## Cliques por link (`stats`, #6185)
 *
 * `UnifiedCachedPost.stats.clicks` resolve a ORIGEM da edição (mesma
 * partição do resto da migração — Beehiiv para a base legada congelada no
 * corte, Kit para quem se cadastrou depois) e devolve os cliques por link
 * JÁ NO VOCABULÁRIO BEEHIIV (`NormalizedLinkClick`, ver abaixo) —
 * consumidor não precisa saber de qual origem veio.
 *
 * - **Beehiiv**: `stats.clicks` já vem nesse vocabulário no cache real
 *   (escrito por `apply-mcp-clicks.ts`, que mapeia a resposta do MCP
 *   `list_post_clicks`) — passthrough direto, sem transformação.
 * - **Kit**: `getBroadcastClicks` (`kit-client.ts`, campos confirmados
 *   contra clique real em 26/08/2026, #6185) devolve `{id, url,
 *   unique_clicks, click_to_delivery_rate, click_to_open_rate}` — SEM a
 *   distinção verified/unverified que a Beehiiv tem (bot-filtering).
 *   `normalizeKitClick` aproxima: usa `unique_clicks` pros três campos de
 *   contagem (`unique_clicks`, `unique_verified_clicks`, `verified_clicks`)
 *   e `click_to_open_rate` pros dois campos de taxa. **É uma aproximação
 *   documentada, não um dado que o Kit reporta separado** — se algum
 *   consumidor um dia precisar distinguir "clique verificado" no Kit, a
 *   resposta é "o Kit não tem esse conceito", não um bug de mapeamento
 *   aqui.
 * - **Não há escritor do cache Kit ainda** (mesma ressalva de
 *   `loadKitCache` abaixo) — `normalizeKitBroadcast` já sabe ler `clicks`
 *   E `stats` (abertura, #6344) se o raw file carregar esses campos
 *   (contrato pronto pro futuro `kit-sync.ts`/`apply-kit-clicks.ts`), mas
 *   hoje nenhum arquivo real tem isso — `stats` fica `undefined` pra todo
 *   broadcast Kit até esse escritor existir.
 *
 * ## Shape normalizado
 *
 * `UnifiedCachedPost` é estruturalmente compatível com `RawCachedPost`
 * (`scripts/generate-arquivo-titles.ts`) — mesmos nomes de campo
 * (`slug`, `title`, `subtitle`, `subject`, `web_url`, `publish_date`,
 * `status`, `thumbnail_url`, `content.free.web`), então qualquer consumidor
 * que já aceita `RawCachedPost[]` aceita `UnifiedCachedPost[]` sem
 * import cruzado (TypeScript estrutural — este módulo mora em `lib/shared/`
 * e não importa nada de `scripts/generate-arquivo-titles.ts`, que é
 * "legado não-classificado" na raiz de `lib/`, ver `test/lib-boundary.test.ts`).
 *
 * ## Normalização Kit → shape unificado (pontos que exigem cuidado)
 *
 * - **`web_url` ausente é esperado, nunca um bug** (achado medido do
 *   #6096/#6184): `KitBroadcastDetail.public_url` é `string | undefined`.
 *   Quando ausente, `slug` também fica `undefined` — os consumidores já
 *   tratam "post sem slug resolvível" como skip-com-warning (mesmo
 *   comportamento que já tinham pra um post Beehiiv sem `web_url`), nunca
 *   um crash.
 * - **Status**: o Kit usa `draft|scheduled|sending|completed|aborted`; a
 *   Beehiiv usa `confirmed` para "publicado" (é o valor que todo consumidor
 *   filtra). Sem mapear, um broadcast Kit `completed` nunca apareceria como
 *   "confirmado" pra nenhum consumidor — bug silencioso que faria a camada
 *   unificada, na prática, continuar só-Beehiiv mesmo depois do cutover.
 *   `KIT_STATUS_TO_BEEHIIV_STATUS` faz esse mapeamento explícito e testado.
 * - **`publish_date`**: Beehiiv usa Unix seconds; Kit usa ISO 8601
 *   (`published_at`/`send_at`). Convertido pra Unix seconds na normalização
 *   — os consumidores (via `beehiiv-publish-date.ts`) só entendem esse
 *   formato.
 * - **`content`**: Kit devolve `content: string | null` (HTML já
 *   renderizado); mapeado pra `content.free.web` pra casar o shape que
 *   `generate-hub-sources.ts`/`entity-page.ts` já leem.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  kitBroadcastCtrPct,
  type KitBroadcastClick,
  type KitBroadcastDetail,
  type KitBroadcastStats,
  type KitBroadcastSummary,
} from "../kit-client.ts";
import { hasKitTestSubjectPrefix } from "./kit-test-broadcast.ts";

const MODULE_DIR = resolve(dirname(fileURLToPath(import.meta.url)));
const ROOT = resolve(MODULE_DIR, "..", "..", "..");

export const DEFAULT_BEEHIIV_POSTS_DIR = resolve(ROOT, "data/beehiiv-cache/posts");
/**
 * Ainda não populado na prática — nenhum `kit-sync.ts` existe até esta
 * unidade (escritor do lado Kit é trabalho futuro, ver docstring do
 * módulo). `loadKitCache` trata diretório ausente como "0 edições Kit
 * ainda", não como erro — ao contrário do lado Beehiiv, onde o diretório
 * ausente É um erro real (é a fonte primária hoje, tem que existir).
 */
export const DEFAULT_KIT_BROADCASTS_DIR = resolve(ROOT, "data/kit-cache/broadcasts");

export type EditionOrigin = "beehiiv" | "kit";

/** Shape normalizado — ver docstring do módulo. Estruturalmente compatível
 * com `RawCachedPost` (`scripts/generate-arquivo-titles.ts`); todo campo
 * além de `origin` é opcional, então um objeto que satisfaz isto satisfaz
 * `RawCachedPost` também (e vice-versa, salvo `origin`). */
export interface UnifiedCachedPost {
  /** De qual cache esta edição veio — nenhum consumidor hoje precisa ler
   *  isto (o objetivo do módulo é justamente esconder a origem), mas fica
   *  disponível pra debug/auditoria e pro tie-break determinístico do sort. */
  origin: EditionOrigin;
  slug?: string;
  title?: string;
  subtitle?: string;
  /** Só Kit: o teaser "D2 | D3" do envio (`preview_text`). No Kit,
   *  `subtitle` vem de `description`, que na edição diária é `null`, então é
   *  aqui que o 2º e o 3º destaques aparecem (#17016). */
  preview_text?: string;
  subject?: string;
  web_url?: string;
  /** Unix seconds — sempre, independente da origem (ver conversão do Kit
   *  na docstring do módulo). */
  publish_date?: number | null;
  /**
   * Data EDITORIAL, quando a plataforma sabe que ela difere de
   * `publish_date` (#7569). Só existe do lado Beehiiv, e só nas edições
   * **importadas**: as primeiras edições da diar.ia.br (a partir de
   * 27/08/2025) foram importadas em bloco em 04/09/2025, e todas carregam
   * a data da IMPORTAÇÃO em `publish_date` — ordenar/recortar por
   * `publish_date` faz o projeto parecer ter começado em 03/09/2025 e joga
   * agosto/2025 inteiro dentro de setembro. `null`/ausente no resto do
   * cache Beehiiv e em todo broadcast Kit.
   *
   * **Não leia este campo direto pra datar uma edição — use
   * `editorialDate()`**, que aplica a precedência certa. Passthrough puro
   * aqui: este módulo normaliza, não decide.
   */
  displayed_date?: number | null;
  /** Normalizado pro vocabulário Beehiiv (`confirmed` = publicado) — ver
   *  `KIT_STATUS_TO_BEEHIIV_STATUS`. */
  status?: string;
  thumbnail_url?: string;
  content?: { free?: { web?: string; email?: string } };
  /** Cliques por link, já resolvidos pra fonte certa — ver seção "Cliques
   *  por link" na docstring do módulo. `undefined` = nunca buscado (mesma
   *  semântica de `never_enriched`, ver `enrichment-state.ts`); presente
   *  com `clicks: []` = buscado e confirmado zero. */
  stats?: UnifiedClickStats;
  /**
   * Discriminador "é edição real, não probe/teste" (#6184 — item exigido
   * pelo consumidor que este campo foi adicionado pra servir,
   * `gen-archive-pages.ts`). Só existe no vocabulário Kit
   * (`KitBroadcastSummary.public`, confirmado no #6323: "Kit broadcast real
   * precisa de `public: true` pra virar página pública") — Beehiiv não tem
   * conceito equivalente, `normalizeBeehiivPost` sempre deixa `undefined`.
   * Mesmo discriminador que `collectAllCompletedKitPosts` já usa em
   * `newsletter-read-source.ts` (#6362 item 2) — duplicado aqui, não
   * importado de lá, porque aquele módulo é leitura REST ao vivo e este é
   * leitura de cache em arquivo; nenhum dos dois importa do outro.
   * **Caller decide o que fazer com isto** — este módulo só passa o valor
   * adiante, nunca filtra sozinho (mesma filosofia de `status`: normaliza,
   * não decide "publicado o suficiente pra quê").
   */
  public?: boolean;
  /** #16309: id do broadcast Kit, o mesmo que o Stage 5 grava em
   *  `_internal/newsletter-kit-published.json`. Ausente no lado Beehiiv. */
  broadcast_id?: number;
}

/** Cliques por link no vocabulário Beehiiv — shape estruturalmente
 * compatível com `LegacyClick` (`apply-mcp-clicks.ts`), **incluindo o
 * aninhamento sob `email`**: `build-link-ctr.ts::matchClick` lê
 * `c.email?.verified_clicks` etc., não campos soltos. Duplicado aqui em
 * vez de importado (mesma razão de `slugFromUrl` abaixo: `lib/shared/` não
 * importa de `scripts/` raiz, ver `test/lib-boundary.test.ts` — a fronteira
 * não PROÍBE esse import especificamente, mas manter os módulos de
 * `lib/shared/` sem dependência de scripts CLI da raiz evita que um
 * refactor de CLI arraste este módulo de leitura junto). */
export interface NormalizedLinkClick {
  url: string;
  url_hash?: string;
  email: {
    verified_clicks: number;
    unique_verified_clicks: number;
    unique_clicks: number;
    click_rate?: number;
    click_rate_verified?: number;
  };
  web?: { total_clicked?: number; total_unique_clicked?: number };
}

/** Shape de `stats` no cache normalizado — `email.unique_opens` é
 *  passthrough do Beehiiv OU derivado de `KitBroadcastStats.emails_opened`
 *  do lado Kit (#6344 — ver `normalizeKitBroadcast`). `enrichment_state` é
 *  passthrough de `scripts/lib/shared/enrichment-state.ts`.
 *
 *  `recipients`, `unsubscribes` e `spam_reports` (#6186, #7182) saem
 *  populados dos DOIS lados — corrigido depois de medir (02/09/2026) que
 *  os 264 arquivos de `data/beehiiv-cache/posts/*.json` têm os três em
 *  `stats.email` (soma 93 `unsubscribes`, 1 `spam_reports` no acervo),
 *  contrariando uma afirmação anterior desta docstring de que só o lado
 *  Kit os populava — `normalizeBeehiivPost` já fazia passthrough do objeto
 *  `stats` inteiro (nunca fez picking de campos), então o dado sempre
 *  chegou ao consumidor; a interface é que não nomeava `spam_reports`, e
 *  ninguém tinha lido nenhum dos três. Só `ctr_pct` é mesmo exclusivo do
 *  Kit — o post cache Beehiiv não guarda uma taxa agregada pronta (mas é
 *  derivável de `delivered` + `unique_clicks`, ambos presentes; **nunca**
 *  de `click_rate`, que é click-to-open, a mesma armadilha que
 *  `scripts/lib/leitor.ts` evita pro CTR de leitor). `ctr_pct` do lado Kit
 *  usa `kitBroadcastCtrPct` (`unique_clicked / delivered`, semântica
 *  confirmada #6186) — **nunca** `click_rate` cru. */
export interface UnifiedClickStats {
  email?: {
    unique_opens?: number;
    recipients?: number;
    ctr_pct?: number;
    unsubscribes?: number;
    /** Passthrough do Beehiiv (`stats.email.spam_reports`, presente em
     *  264/264 arquivos medidos em 02/09/2026, soma 1 no acervo) — sinal
     *  de reputação por edição (#7182, insumo da onda 2 do #7172). Nunca
     *  populado do lado Kit hoje (`KitBroadcastStats` não tem campo
     *  equivalente); fica `undefined` nesse caso, nunca `0` inventado. */
    spam_reports?: number;
  };
  clicks?: NormalizedLinkClick[];
  enrichment_state?: string;
}

/** Shape mínimo lido de cada `data/beehiiv-cache/posts/{id}.json` — mesmos
 * campos de `RawCachedPost`, mais `id` (não lido por `RawCachedPost` mas
 * presente no cache real e útil pro tie-break de sort). Passthrough tipado
 * fracamente de propósito (o cache real tem bem mais campos). */
interface RawBeehiivPostFile {
  id?: string;
  slug?: string;
  title?: string;
  subtitle?: string;
  subject?: string;
  web_url?: string;
  publish_date?: number | null;
  displayed_date?: number | null;
  status?: string;
  thumbnail_url?: string;
  content?: { free?: { web?: string; email?: string } };
  stats?: UnifiedClickStats;
}

/** Shape de 1 broadcast Kit em cache, estendido com campos `clicks` e
 * `stats` FUTUROS (ver docstring do módulo — nenhum escritor grava isto
 * ainda). `KitBroadcastSummary`/`KitBroadcastDetail` (`kit-client.ts`) não
 * têm campo de cliques nem de stats de abertura; este é o contrato que um
 * `apply-kit-clicks.ts`/`kit-sync.ts` futuro seguiria pra anexar essa
 * informação ao arquivo de cache do broadcast — `stats` é exatamente o
 * retorno de `getBroadcastStats` (`kit-client.ts`), sem transformação. */
type RawKitBroadcastFile = KitBroadcastSummary &
  Partial<Pick<KitBroadcastDetail, "content" | "public_url">> & {
    clicks?: KitBroadcastClick[];
    stats?: KitBroadcastStats;
  };

/**
 * Normaliza 1 click do Kit (`getBroadcastClicks`, campos confirmados
 * #6185) pro vocabulário Beehiiv. O Kit não distingue clique
 * verificado/não-verificado (bot-filtering) — `unique_clicks` é usado pros
 * três campos de contagem, e `click_to_open_rate` pros dois de taxa. Ver
 * ressalva completa na docstring do módulo ("Cliques por link").
 */
export function normalizeKitClick(c: KitBroadcastClick): NormalizedLinkClick {
  return {
    url: c.url,
    email: {
      unique_clicks: c.unique_clicks,
      unique_verified_clicks: c.unique_clicks,
      verified_clicks: c.unique_clicks,
      click_rate: c.click_to_open_rate,
      click_rate_verified: c.click_to_open_rate,
    },
  };
}

/**
 * Mapeamento de status Kit → vocabulário Beehiiv. Só `completed` (envio
 * concluído) vira `confirmed` (o valor que os consumidores filtram como
 * "edição publicada de verdade"); os demais ficam como estão — nenhum
 * consumidor hoje precisa distinguir `draft`/`scheduled`/`sending`/`aborted`
 * do lado Kit, mas preservar o valor original (em vez de apagá-lo) evita
 * perder informação de debug à toa.
 */
export const KIT_STATUS_TO_BEEHIIV_STATUS: Readonly<Record<KitBroadcastSummary["status"], string>> = {
  completed: "confirmed",
  draft: "draft",
  scheduled: "scheduled",
  sending: "sending",
  aborted: "aborted",
};

/** Extrai o último segmento não-vazio do path de uma URL — mesma lógica de
 * `slugFromUrl` em `generate-arquivo-titles.ts` (não importada de lá — ver
 * nota de fronteira no topo do módulo: duplicada de propósito, é utilitário
 * de 4 linhas, não vale o acoplamento cruzado por isso). Devolve `null` pra
 * URL ausente/inválida — nunca lança. */
function slugFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const path = new URL(url).pathname;
    const parts = path.split("/").filter(Boolean);
    return parts[parts.length - 1] || undefined;
  } catch {
    return undefined;
  }
}

/** ISO 8601 → Unix seconds. `undefined`/inválido devolve `undefined` (nunca
 * `NaN` silencioso — um `publish_date: NaN` passaria despercebido por
 * comparações numéricas e quebraria o sort de forma difícil de notar). */
function isoToUnixSeconds(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return undefined;
  return Math.floor(ms / 1000);
}

/**
 * Erro factual em edição já publicada, corrigido sem errata por decisão do
 * editor: slug -> pares [errado, certo]. O cache em `data/` guarda o texto
 * como foi enviado, então a correção é aplicada em toda LEITURA dele.
 * O certo não pode conter o errado (senão reaplicar acumula).
 */
export const PUBLISHED_TEXT_CORRECTIONS: Readonly<Record<string, ReadonlyArray<readonly [string, string]>>> = {
  "cfm-normatiza-o-uso-da-ia-na-medicina": [["R$ 42,8 milhões", "R$ 4,28 milhões por ano"]], // #17254
  // #18126: o Senado aprovou o PL 2338/2023 em 10/12/2024, não na semana da edição.
  "soberania-ia-pu-blica-nacional": [
    ["Senado aprova marco legal da IA no Brasil", "Marco legal da IA, aprovado no Senado, está na Câmara"],
    [
      "O Plenário do Senado aprovou o PL 2338/2023 e mandou o texto para a Câmara",
      "O Plenário do Senado aprovou o PL 2338/2023 em dezembro de 2024, e o texto está na Câmara",
    ],
    ["a parte difícil só começa agora na Câmara", "a parte difícil está na Câmara"],
  ],
  "deepseek-corta-75-do-pre-o-da-api": [
    ["Nova lei classifica sistemas de IA por risco", "Projeto de lei classifica sistemas de IA por risco"],
    ["A lei brasileira de regulação", "O projeto de lei brasileiro de regulação"],
  ],
  // #18128. Chave é o slug do cache (o antigo, antes de LEGACY_SLUG_CORRECTIONS).
  "claude-code-afunda-ac-o-es-da-ibm": [
    ["Canadá intima OpenAI", "Canadá convoca OpenAI"],
    ["governo canadense intimou", "governo canadense convocou"],
  ],
  "brasil-emprega-mais-em-cargos-que-somem": [
    [
      "O Brasil bateu em março o maior nível de emprego formal da história.",
      "O Brasil encerrou 2025 com a menor taxa de desemprego da série histórica, 5,1%.",
    ],
    [
      "a maioria das admissões de jovens de 18 a 24 anos concentra-se em funções de alta exposição à automação:",
      "metade dos jovens de 18 a 24 anos está em 20 ocupações, e entre elas há funções de alta exposição à automação:",
    ],
    ["Crescimento formal agora", "Desemprego baixo agora"],
    ["Recorde de emprego e destruição", "Desemprego em mínima histórica e destruição"],
  ],
  "advogadas-paraenses-multadas-por-burlar-ia": [
    [
      "para manipular o sistema de triagem automatizada do tribunal.",
      "que pedia uma contestação superficial. O alvo podia ser a IA da outra parte ou a do tribunal, e as advogadas negam ter tentado manipular o juiz.",
    ],
    ["modelo de linguagem usado na triagem.", "modelo de linguagem que lê o documento."],
    ["por tentativa de manipulação de triagem por prompt", "por tentativa de manipulação de IA por prompt"],
    ["punir manipulação de sistemas automatizados do Estado", "punir manipulação de sistemas automatizados"],
    ["inserir instruções para manipular triagem é", "inserir instruções escondidas para uma IA é"],
  ],
  "anthropic-lan-a-o-claude-opus-5": [
    ["EUA fiscalizam GPT-5.6 e Claude antes do lançamento", "EUA fiscalizam GPT-5.6 e Claude"],
    ["O GPT-5.6 Sol, da OpenAI, e o Claude Fable 5, da Anthropic, chegaram ao público só depois", "O GPT-5.6 Sol, da OpenAI, chegou ao público só depois"],
    ["anterior ao lançamento amplo.", "anterior ao lançamento amplo do modelo. O Claude Fable 5, da Anthropic, saiu em 09/06 e foi bloqueado três dias depois."],
    ["barrado de chegar ao público por decisão regulatória", "tirado do ar por decisão regulatória"],
  ],
};

/** Aplica os pares nas formas NFC e NFD do errado: o cache mistura as duas
 * (título e subtítulo da edição de 24/02/2026 vêm decompostos, #18128). */
export function applyPublishedPairs(text: string, pairs: ReadonlyArray<readonly [string, string]>): string {
  return pairs.reduce((out, [wrong, right]) => out.replaceAll(wrong, right).replaceAll(wrong.normalize("NFD"), right), text);
}

const CORRECTABLE_FIELDS = ["title", "subtitle", "subject", "preview_text", "meta_default_title", "meta_default_description"] as const;

/**
 * Devolve o post com as correções do slug nos textos e no HTML (o mesmo objeto
 * quando o slug não tem correção). Quem lê `posts/*.json` cru, sem passar por
 * `loadBeehiivCache`/`loadKitCache`, chama isto no ponto de leitura (#17450).
 */
export function correctPublishedPost<T extends { slug?: string | null; content?: { free?: object | null } | null }>(post: T): T {
  const pairs = post.slug ? PUBLISHED_TEXT_CORRECTIONS[post.slug] : undefined;
  if (!pairs) return post;
  const fix = (value: unknown): unknown =>
    typeof value === "string" ? applyPublishedPairs(value, pairs) : value;
  const out: Record<string, unknown> = { ...post };
  for (const field of CORRECTABLE_FIELDS) if (field in out) out[field] = fix(out[field]);
  const free = post.content?.free;
  if (free) {
    out.content = {
      ...post.content,
      free: Object.fromEntries(Object.entries(free).map(([k, v]) => [k, fix(v)])),
    };
  }
  return out as T;
}

/** Normaliza 1 arquivo do cache Beehiiv pro shape unificado. Passthrough
 * dos campos já no vocabulário certo — só adiciona `origin` e as correções
 * publicadas (`correctPublishedPost`). */
export function normalizeBeehiivPost(raw: RawBeehiivPostFile): UnifiedCachedPost {
  return correctPublishedPost<UnifiedCachedPost>({
    origin: "beehiiv",
    slug: raw.slug,
    title: raw.title,
    subtitle: raw.subtitle,
    subject: raw.subject,
    web_url: raw.web_url,
    publish_date: raw.publish_date,
    displayed_date: raw.displayed_date,
    status: raw.status,
    thumbnail_url: raw.thumbnail_url,
    content: raw.content,
    stats: raw.stats,
  });
}

/**
 * Normaliza 1 broadcast do Kit pro shape unificado. `public_url` ausente é
 * tratado explicitamente (ver docstring do módulo) — nunca um `!`/cast que
 * assumiria presença. `stats.clicks` só aparece se o raw file carregar
 * `clicks` (ver `RawKitBroadcastFile`) — hoje isso nunca acontece na
 * prática (sem escritor, ver docstring do módulo), mas o mapeamento já
 * fica pronto.
 *
 * `stats.email.unique_opens` (#6344): derivado de `b.stats.emails_opened`
 * — `KitBroadcastStats.emails_opened` (`getBroadcastStats`, `kit-client.ts`)
 * é a contagem de destinatários únicos que abriram, o mesmo conceito que
 * `unique_opens` representa do lado Beehiiv (denominador do CTR, ver
 * `build-link-ctr.ts`). Sem `stats` no raw file (nenhum escritor grava isto
 * ainda — mesma ressalva de `clicks`), `email` fica `undefined`; com
 * `stats` mas sem `clicks`, `stats.clicks` fica omitido (nunca `[]`
 * inventado) mas `stats.email.unique_opens` já sai populado — os dois
 * campos são escritos por escritores independentes e não dependem um do
 * outro pra existir.
 *
 * `stats.email.recipients`/`ctr_pct`/`unsubscribes` (#6186): mesmo raw
 * `b.stats` que alimenta `unique_opens` acima já carrega `recipients` e
 * `unsubscribes` (passthrough direto) e `click_rate` — `ctr_pct` usa
 * `kitBroadcastCtrPct(b.stats)`, NUNCA lê `click_rate` cru neste módulo
 * (mesma disciplina de nomear a função em vez de inline, ver docstring de
 * `kitBroadcastCtrPct`). Os 3 saem junto de `unique_opens` (mesmo gate
 * `hasOpens` — todos vêm do mesmo objeto `b.stats`, não têm motivo pra
 * divergir em presença).
 */
export function normalizeKitBroadcast(b: RawKitBroadcastFile): UnifiedCachedPost {
  const webUrl = b.public_url; // pode ser undefined — não assumir presença (#6096)
  const hasClicks = b.clicks !== undefined;
  const hasOpens = b.stats?.emails_opened !== undefined;
  const stats: UnifiedClickStats | undefined =
    hasClicks || hasOpens
      ? {
          ...(hasOpens
            ? {
                email: {
                  unique_opens: b.stats!.emails_opened,
                  recipients: b.stats!.recipients,
                  ctr_pct: kitBroadcastCtrPct(b.stats!),
                  unsubscribes: b.stats!.unsubscribes,
                },
              }
            : {}),
          ...(hasClicks ? { clicks: b.clicks!.map(normalizeKitClick) } : {}),
        }
      : undefined;
  return correctPublishedPost<UnifiedCachedPost>({
    origin: "kit",
    slug: slugFromUrl(webUrl),
    // Kit não tem campo "title" separado de "subject". A versão anterior
    // deixava `title: undefined` assumindo que os consumidores fazem
    // `title ?? subject` — **eles não fazem**. `collectHubSources`
    // (`scripts/generate-hub-sources.ts`) monta os destaques como
    // `[post.title, ...subtitle.split("|")].filter(...)`, direto e sem
    // fallback: com `title` undefined, o filter descarta e TODA edição de
    // origem Kit fica invisível pro matching de hubs/entidades — em
    // silêncio, sem erro em lugar nenhum. Hoje o efeito é zero porque o
    // cache Kit está vazio; a falha apareceria exatamente no cutover, que é
    // quando menos se olha pra isso. Mapear `subject` → `title` é a
    // aproximação correta: no Kit o `subject` É a manchete da edição.
    title: b.subject,
    // `description` é metadado interno (marca os envios extras, ver
    // `kit-extra-send.ts`); o teaser D2|D3 vai em `preview_text` (#17016).
    subtitle: b.description ?? undefined,
    preview_text: b.preview_text ?? undefined,
    subject: b.subject,
    web_url: webUrl,
    publish_date: isoToUnixSeconds(b.published_at ?? b.send_at),
    status: KIT_STATUS_TO_BEEHIIV_STATUS[b.status] ?? b.status,
    thumbnail_url: b.thumbnail_url ?? undefined,
    content: b.content ? { free: { web: b.content } } : undefined,
    stats,
    public: b.public,
    broadcast_id: b.id,
  });
}

/** Lê `data/beehiiv-cache/posts/*.json` (exclui `index.json`, que tem outro
 * shape) e normaliza. Isola falha de parse POR ARQUIVO — um JSON
 * corrompido não pode abortar a leitura inteira sem dizer qual arquivo é o
 * culpado (mesmo padrão de `generate-hub-sources.ts::loadPosts`).
 *
 * Lança se o diretório não existir — é a fonte PRIMÁRIA hoje (259 edições
 * confirmadas), diferente do lado Kit (ver `loadKitCache`).
 */
/**
 * Data EDITORIAL de uma edição, em Unix seconds — `displayed_date` quando a
 * plataforma o preencheu, senão `publish_date` (#7569). Devolve `undefined`
 * quando nenhum dos dois existe (rascunho sem data), nunca `NaN`.
 *
 * Esta é a única forma correta de datar uma edição do cache. Ler
 * `publish_date` direto data as edições importadas de agosto/início de
 * setembro de 2025 pelo dia da importação (04/09/2025) — ver a docstring de
 * `UnifiedCachedPost.displayed_date`. `mergeEditionsByDate` **não** usa esta
 * função de propósito: a ordenação lá é do cache inteiro e mudar o critério
 * mexeria na saída dos ~38 consumidores existentes; quem precisa da data
 * editorial (recorte por mês, arquivo, retrospectiva) chama isto.
 */
export function editorialDate(post: Pick<UnifiedCachedPost, "displayed_date" | "publish_date">): number | undefined {
  return post.displayed_date ?? post.publish_date ?? undefined;
}

/**
 * Uma edição é PÚBLICA quando aparece legitimamente numa superfície aberta
 * do projeto (página de hub, página de entidade, arquivo, retrospectiva).
 * Duas classes de edição vivem no mesmo cache e **não** são públicas:
 *
 * - **`teste-*`** — o envio de teste do loop de revisão do Stage 5
 *   (`review-test-email`). Vira um broadcast real no ESP, com `status:
 *   "confirmed"` e 1 destinatário (o editor), e por isso é indistinguível
 *   de uma edição de verdade por status. Medição de 17/09/2026: 20 no cache
 *   unificado.
 * - **`*-patronos`** — a variante Patronos de uma edição que JÁ está no
 *   cache sob o slug canônico (#4275). Não é uma edição a mais: incluí-la
 *   duplica a mesma matéria na superfície pública.
 *
 * Por que não por `stats.email.recipients`: a contagem de destinatários
 * descreve o ENVIO, não a natureza da edição — uma edição real com base
 * pequena teria o mesmo perfil numérico de um teste. O prefixo `teste-` do
 * slug sozinho também não basta: ele sai do título, e uma manchete que começa
 * com "Teste" produz o mesmo prefixo (ver `isTestSendPost`, #17145).
 *
 * **Não é filtrado por `loadUnifiedEditionCache` por default, de propósito.**
 * Os consumidores se dividem: quem gera superfície pública precisa excluir
 * estas edições; quem mede ENVIO (cliques por link, CTR, relatório de box)
 * precisa incluir o `-patronos`, que foi um envio real a 5 apoiadores.
 * Filtrar na raiz apagaria esse dado em silêncio — então o predicado é
 * explícito no ponto de uso.
 */
export function isPublicEdition(post: EditionSignals): boolean {
  return nonPublicEditionReason(post) === null;
}

/** Campos que decidem se o post é público. Só `slug` é garantido. */
type EditionSignals = Pick<UnifiedCachedPost, "slug"> &
  Partial<Pick<UnifiedCachedPost, "public" | "subject" | "title">>;

/**
 * Slug `teste-*` que de fato é envio de teste (#17145). O prefixo só é
 * desmentido por evidência positiva: `public: true` E assunto/título sem o
 * `[teste…]` que o `--send-test` grava. Sem essa evidência (post Beehiiv, sem
 * `public`; objeto só com slug) continua sendo teste.
 */
export function isTestSendPost(post: EditionSignals): boolean {
  if (!/^teste-/.test(post.slug ?? "")) return false;
  if (post.public !== true || !(post.subject || post.title)) return true;
  return hasKitTestSubjectPrefix(post.subject) || hasKitTestSubjectPrefix(post.title);
}

/**
 * Por que `isPublicEdition` recusou o post (#12469) — `null` quando ele é
 * público. Mesma decisão de `isPublicEdition` (que é definido em cima disto),
 * só que nomeando o motivo, pra o aviso de `filterPublicEditionsWithWarning`
 * não chamar de "envio de teste / Patronos" o que é outra coisa:
 *
 * - **`kit-nao-publico`** — slug vazio E `public: false`. É o broadcast Kit
 *   que nunca virou página: sem `public_url`, `normalizeKitBroadcast` não
 *   tem de onde tirar slug. Medição de 08/11/2026 (`data/kit-cache/
 *   broadcasts/`, 168 arquivos): os 106 sem `public_url` têm todos `public:
 *   false` e nenhum é edição diária — envio de teste `[teste]` do Stage 5,
 *   broadcasts da sequência de boas-vindas ("Você está dentro", "Tem um erro
 *   de propósito em toda edição", "Por que a diar.ia.br pede apoio"),
 *   Retrospectiva dos apoiadores (`public: false` de propósito, #7633) e a
 *   votação do Artigo Especial. Eram 104 dos 114 `(sem slug)` do aviso da
 *   issue.
 * - **`sem-slug`** — slug vazio sem o `public: false` que explicaria. É o
 *   caso suspeito (edição real que perdeu o slug na normalização) e por
 *   isso vai listado por título/data no aviso.
 * - **`teste`** / **`patronos`** — ver `isTestSendPost` / sufixo `-patronos`.
 */
export type NonPublicEditionReason = "kit-nao-publico" | "sem-slug" | "teste" | "patronos";

export function nonPublicEditionReason(post: EditionSignals): NonPublicEditionReason | null {
  const slug = post.slug ?? "";
  if (slug === "") return post.public === false ? "kit-nao-publico" : "sem-slug";
  if (isTestSendPost(post)) return "teste";
  if (/-patronos$/.test(slug)) return "patronos";
  return null;
}

/** Campos opcionais que o aviso usa pra identificar um post sem slug. */
type WarnablePost = Pick<UnifiedCachedPost, "slug"> &
  Partial<Pick<UnifiedCachedPost, "public" | "title" | "subject" | "publish_date" | "displayed_date">>;

/** Identificador legível de um post sem slug: data editorial (AAAA-MM-DD,
 *  UTC) + título/assunto. Nunca vazio — cai em "(sem título)". */
function describeSluglessPost(p: WarnablePost): string {
  const ts = p.displayed_date ?? p.publish_date ?? undefined;
  const date = typeof ts === "number" && Number.isFinite(ts) ? new Date(ts * 1000).toISOString().slice(0, 10) : "sem data";
  const title = (p.title ?? p.subject ?? "").trim() || "(sem título)";
  return `${date} "${title}"`;
}

/** Quantos exemplos o aviso mostra do grupo `kit-nao-publico` — esse grupo é
 *  esperado e grande (100+), listar tudo era o ruído da #12469. */
const KIT_NAO_PUBLICO_SAMPLE = 3;

/**
 * `isPublicEdition` aplicado + WARNING AGREGADO no drop (#8233), pra
 * consumidor que filtra fora do fluxo já instrumentado de
 * `generate-hub-sources.ts::collectHubSources` (que monta seu próprio
 * warning agregado dentro de um array de retorno já existente). Sem essa
 * variante, os 4 consumidores migrados no #8233
 * (`select-linkedin-weekly.ts`, `publish-weekly-social.ts`,
 * `prep-weekly-twitter.ts`, `publish-annual-kit.ts`) teriam o mesmo drop
 * MUDO que motivou o cuidado de `collectHubSources` (#4558) — sem sinal
 * nenhum se `isPublicEdition` errar por falso positivo (edição real cujo
 * título/slug começa com "Teste").
 *
 * `console.error` (não `warnings[]` de retorno) porque nenhum destes 4
 * consumidores tem hoje um canal de warning agregado pro caller — a
 * alternativa seria mudar a assinatura de 4 funções só pra propagar um
 * array, custo desproporcional ao ganho aqui (estes scripts já imprimem
 * avisos ad-hoc via stderr em vários outros pontos, mesma convenção).
 * `label` identifica o call site na saída (ex: "select-linkedin-weekly").
 *
 * **O aviso separa os motivos (#12469)** — ver `nonPublicEditionReason`.
 * Antes, todo post recusado entrava numa lista só, rotulada "envio de teste /
 * variante Patronos", e os broadcasts Kit sem página saíam como `(sem slug)`
 * repetido 104 vezes: ninguém conseguia conferir nada e o aviso virava
 * ruído. Agora: teste/Patronos listados por slug; `sem-slug` (o caso
 * suspeito) listado por data + título; `kit-nao-publico` (esperado) só com
 * contagem e alguns exemplos.
 */
export function filterPublicEditionsWithWarning<T extends WarnablePost>(
  posts: readonly T[],
  label: string,
): T[] {
  const byReason: Record<NonPublicEditionReason, T[]> = {
    teste: [],
    patronos: [],
    "sem-slug": [],
    "kit-nao-publico": [],
  };
  const kept = posts.filter((p) => {
    const reason = nonPublicEditionReason(p);
    if (reason === null) return true;
    byReason[reason].push(p);
    return false;
  });
  const total = posts.length - kept.length;
  if (total === 0) return kept;

  const parts: string[] = [];
  const testePatronos = [...byReason.teste, ...byReason.patronos];
  if (testePatronos.length > 0) {
    parts.push(
      `${testePatronos.length} envio(s) de teste do Stage 5 / variante Patronos: ` +
        `${testePatronos.map((p) => p.slug).join(", ")} — se alguma for uma edição REAL, conferir ` +
        `public/assunto dela (slug "teste-*" só é liberado com public:true e assunto sem "[teste]") ou o ` +
        `sufixo "-patronos" (#8233, #17145)`,
    );
  }
  if (byReason["sem-slug"].length > 0) {
    parts.push(
      `${byReason["sem-slug"].length} post(s) SEM SLUG e sem public:false que explique: ` +
        `${byReason["sem-slug"].map(describeSluglessPost).join(", ")} — se algum for edição real, ela sumiu da ` +
        `superfície pública por falta de slug (#12469)`,
    );
  }
  const kitNaoPublico = byReason["kit-nao-publico"];
  if (kitNaoPublico.length > 0) {
    const sample = kitNaoPublico.slice(0, KIT_NAO_PUBLICO_SAMPLE).map(describeSluglessPost).join(", ");
    const rest = kitNaoPublico.length - KIT_NAO_PUBLICO_SAMPLE;
    parts.push(
      `${kitNaoPublico.length} broadcast(s) Kit sem página pública (public:false, sem public_url — teste, ` +
        `boas-vindas, apoiadores; esperado), ex.: ${sample}${rest > 0 ? ` (+${rest})` : ""}`,
    );
  }
  process.stderr.write(`[${label}] ${total} edição(ões) excluída(s) por isPublicEdition: ${parts.join("; ")}.\n`);
  return kept;
}

/**
 * `-safeBackup-*` (cópia de conflito de escrita concorrente do OneDrive,
 * mesmo mecanismo documentado em `scripts/lib/session-registry.ts` §151
 * para `data/sessions/`) é excluído do glob — sem isso, um post com backup
 * presente conta DUAS vezes em qualquer consumidor desta camada (achado
 * ao vivo #7101/#7103, 260910 (anterior ao rename da máquina #7682 — o
 * arquivo real leva o nome antigo): `post_{id}.json` +
 * `post_{id}-helios-safeBackup-0001.json` duplicaram a mesma edição nos
 * datasets de hub gerados por `generate-hub-sources.ts`).
 */
export function loadBeehiivCache(dir: string = DEFAULT_BEEHIIV_POSTS_DIR): UnifiedCachedPost[] {
  if (!existsSync(dir)) {
    throw new Error(
      `[edition-cache-reader] ${dir} ausente — precisa do link data/ (Google Drive) populado por ` +
        `beehiiv-sync.ts. Ver CLAUDE.md sobre a junction data/.`,
    );
  }
  const posts: UnifiedCachedPost[] = [];
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".json") && f !== "index.json" && !f.includes("-safeBackup-"),
  );
  for (const f of files) {
    try {
      const raw = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as RawBeehiivPostFile;
      posts.push(normalizeBeehiivPost(raw));
    } catch (e) {
      process.stderr.write(
        `[edition-cache-reader] ⚠ falha ao parsear ${f} (Beehiiv): ${e instanceof Error ? e.message : e}\n`,
      );
    }
  }
  return posts;
}

/**
 * Lê `data/kit-cache/broadcasts/*.json` e normaliza. **Diretório ausente
 * devolve `[]`, nunca lança** — diferente do lado Beehiiv, porque o
 * escritor deste cache (`kit-sync.ts`) ainda não existe (trabalho futuro,
 * ver docstring do módulo); "ainda não há edição Kit" é o estado ESPERADO
 * hoje, não um erro. Mesmo isolamento de falha por-arquivo do lado Beehiiv.
 */
export function loadKitCache(dir: string = DEFAULT_KIT_BROADCASTS_DIR): UnifiedCachedPost[] {
  if (!existsSync(dir)) return [];
  const posts: UnifiedCachedPost[] = [];
  const files = readdirSync(dir).filter(
    (f) => f.endsWith(".json") && f !== "index.json" && !f.includes("-safeBackup-"),
  );
  for (const f of files) {
    try {
      const raw = JSON.parse(readFileSync(resolve(dir, f), "utf8")) as RawKitBroadcastFile;
      posts.push(normalizeKitBroadcast(raw));
    } catch (e) {
      process.stderr.write(
        `[edition-cache-reader] ⚠ falha ao parsear ${f} (Kit): ${e instanceof Error ? e.message : e}\n`,
      );
    }
  }
  return posts;
}

/**
 * Funde as duas listas já normalizadas, ordenadas por `publish_date`
 * DESCENDENTE (mais recente primeiro — mesma convenção que
 * `list_posts`/`listBroadcasts` já devolvem por padrão nas duas APIs).
 *
 * **Determinístico mesmo com datas iguais/ausentes** (achado do self-review
 * pedido pelo dispatch): duas edições no mesmo dia, uma de cada origem, não
 * têm uma ordem "correta" única — o que importa é que o resultado seja
 * SEMPRE o mesmo pro mesmo input, independente da ordem de chegada dos
 * arrays. Critério de desempate, em ordem: (1) `publish_date` desc; (2)
 * ausente vai por ÚLTIMO (nunca interpretado como "0" — misturaria com
 * 1970, e nunca no topo — misturaria com "mais recente"); (3) `origin`
 * (beehiiv antes de kit, alfabético); (4) `slug` (alfabético, string vazia
 * por último).
 */
export function mergeEditionsByDate(
  beehiiv: readonly UnifiedCachedPost[],
  kit: readonly UnifiedCachedPost[],
): UnifiedCachedPost[] {
  const all = [...beehiiv, ...kit];
  return all.sort((a, b) => {
    const da = a.publish_date;
    const db = b.publish_date;
    const aMissing = da === null || da === undefined;
    const bMissing = db === null || db === undefined;
    if (aMissing && bMissing) {
      // segue pro desempate abaixo
    } else if (aMissing) {
      return 1; // a sem data vai depois
    } else if (bMissing) {
      return -1; // b sem data vai depois
    } else if (da !== db) {
      return db - da; // desc
    }
    if (a.origin !== b.origin) return a.origin < b.origin ? -1 : 1;
    const sa = a.slug ?? "";
    const sb = b.slug ?? "";
    if (sa !== sb) return sa < sb ? -1 : 1;
    return 0;
  });
}

export interface LoadUnifiedEditionsOptions {
  beehiivPostsDir?: string;
  kitBroadcastsDir?: string;
}

/**
 * Ponto de entrada único: lê os dois caches em disco e devolve a lista
 * unificada, ordenada por data — a "camada de leitura unificada" do #6187
 * item 3. Todo consumidor que hoje só lê `data/beehiiv-cache/posts/*.json`
 * (via `generate-hub-sources.ts::loadPosts` e vizinhos) migra pra isto sem
 * precisar saber nada sobre a existência do cache Kit.
 *
 * **Não filtra por `isPublicEdition` — nunca filtrou, de propósito (ver a
 * docstring de `isPublicEdition` acima).** Cada consumidor decide. Registro
 * (#8233) de como os 8 call sites conhecidos (diretos desta função OU dos
 * 3 primitivos que ela combina — `loadBeehiivCache`+`loadKitCache`+
 * `mergeEditionsByDate` reimplementados manualmente por um wrapper
 * fail-soft próprio) classificaram, pra não precisar auditar todo o
 * `scripts/` de novo pra saber o estado:
 *
 * - **Superfície pública (`isPublicEdition` aplicado):**
 *   `generate-hub-sources.ts::loadPosts`, `select-linkedin-weekly.ts::
 *   loadUnifiedPostsForRanking`, `publish-weekly-social.ts::
 *   loadUnifiedPostsForRanking`, `prep-weekly-twitter.ts::
 *   loadUnifiedPostsForRanking`, `publish-annual-kit.ts` (posts passados
 *   pro relink de `annual-relink.ts`).
 * - **Medição de envio (sem filtro, `-patronos` é envio real a preservar):**
 *   `build-link-ctr.ts`, `box-click-report.ts::loadUnifiedPostsCache`.
 * - **Já filtrado por mecanismo PRÓPRIO, não por `isPublicEdition`:**
 *   `collect-annual.ts` → `collectAnnual`/`groupPostsByMonth` usa
 *   `isRealEditionTitle` (`lib/anual/annual-collect.ts`, #8035) — filtro
 *   por TÍTULO, não por slug; as duas listas de exclusão coincidem hoje mas
 *   não há teste cruzado garantindo que nunca divirjam (gap aceito, ver
 *   comentário no call site).
 *
 * Um novo consumidor entra nesta lista ao ser escrito — decidir a
 * classificação no ponto de uso (comentário no call site), não aqui
 * primeiro; este bloco é registro depois do fato, não checklist prévio.
 */
export function loadUnifiedEditionCache(opts: LoadUnifiedEditionsOptions = {}): UnifiedCachedPost[] {
  const beehiiv = loadBeehiivCache(opts.beehiivPostsDir);
  const kit = loadKitCache(opts.kitBroadcastsDir);
  return mergeEditionsByDate(beehiiv, kit);
}
