/**
 * kit-client.ts (#463 — migração Beehiiv → Kit, #461)
 *
 * Camada fina de REST sobre a API v4 do Kit — as operações de LEITURA que
 * `#463` precisa pros 6 consumidores hoje acoplados à Beehiiv
 * (`refresh-dedup.ts`, `refresh-past-editions.ts`, `fetch-monthly-posts.ts`,
 * `collect-edition-signals.ts`, `beehiiv-sync.ts`/cache, agente
 * `beehiiv-clicks-enricher`). Nasceu como fundação da migração; hoje o Kit
 * é o backend principal (envio só Kit desde o #11225; leitura via
 * `publishing.newsletter.read_backend` e assinantes via
 * `publishing.newsletter.subscriber_backend`, ambos `"kit"` em
 * `platform.config.json`). A antiga chave de topo `newsletter` saiu no #14123.
 *
 * ## Por que existe (achado do #6047/#463)
 *
 * O risco de abort original do #463 era "cliques por link podem não existir
 * no Kit" — **refutado ao vivo em 260824**: `GET /v4/broadcasts/{id}/clicks`
 * é REST público (não precisa de MCP, ao contrário da Beehiiv, onde só o
 * agente `beehiiv-clicks-enricher` via MCP expõe isso). `getBroadcastClicks`
 * abaixo é essa chamada.
 *
 * ## Rate limit (achado ao vivo, #6047)
 *
 * Endpoints singulares (`/v4/subscribers`, `/v4/broadcasts`) toleram só
 * dezenas de chamadas sequenciais sem espaçamento antes de 429 — confirmado
 * durante o import de 585 assinantes no #6047 (bateu em ~240 chamadas sem
 * espera). `kitFetch` usa `fetchWithRetry` com `isRetriableStatus` incluindo
 * 429 (além do default `>=500`), o que absorve um blip ISOLADO de 429 via o
 * backoff do `fetchWithRetry` (`KIT_RETRY_DEFAULTS`: 4 tentativas, ~1s/3s/9s,
 * respeitando `Retry-After` até 20s desde #9291) — **não é um
 * mecanismo geral de recuperação de rate limit**: não
 * garante que a janela de cooldown real do Kit caiba nesse backoff. Um
 * CALLER que itera sobre N broadcasts (1 chamada por post, sem fila) precisa
 * se auto-espaçar (mesmo padrão do import do #6047: ~350ms entre chamadas)
 * — não confiar só no retry deste módulo pra volume alto.
 *
 * ## O que este módulo NÃO faz
 *
 * Não sabe nada sobre o formato de dado da Beehiiv, nem sobre
 * `data/beehiiv-cache/`, nem sobre a lógica de dedup/extração de link — é
 * REST puro devolvendo o shape que a API do Kit devolve. A tradução pro
 * formato que os consumidores esperam é trabalho de cada migração
 * individual (#463 propriamente dito).
 */

import { kitApiBase, resolveKitConfig, type KitConfig } from "./kit-config.ts";
import { fetchWithRetry, parseRetryAfterMs, type FetchRetryOptions } from "./fetch-retry.ts";

export class KitApiError extends Error {
  constructor(
    public readonly path: string,
    public readonly status: number,
    public readonly body: string,
    /** Espera pedida pelo cabeçalho `Retry-After`, se veio (#16666). */
    public readonly retryAfterMs: number | null = null,
  ) {
    super(`Kit API ${path} -> ${status}: ${body}`);
    this.name = "KitApiError";
  }
}

/** #9291 — defaults de retry do Kit: 4 tentativas (1 a mais) e
 *  `Retry-After` respeitado no 429 (antes: 3 tentativas, esperas fixas ~1s/3s, que
 *  não cobriam a janela de cooldown quando `kit-roster-ingest` concorria).
 *  Não alonga mais o backoff base porque erro de rede também é retriável e
 *  callers com Kit inalcançável pagariam a espera inteira. Sobrescrevível
 *  por chamada via `opts.retry`. */
export const KIT_RETRY_DEFAULTS: Omit<FetchRetryOptions, "isRetriableStatus"> = {
  attempts: 4,
  backoffMs: [1000, 3000, 9000],
  honorRetryAfter: true,
  // Teto menor que o default (60s): estes defaults valem pra TODO kitFetch,
  // e 4 tentativas x 60s por chamada alongaria demais uma unit com N contatos.
  maxRetryAfterMs: 20_000,
};

/** 429 é retriável aqui além do default (>=500) — ver docstring do módulo
 *  sobre o rate limit dos endpoints singulares confirmado no #6047. */
function isRetriableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** #9315 — POST (criação: `POST /broadcasts` etc.) não é idempotente. 5xx,
 *  timeout ou erro de rede podem acontecer DEPOIS de o Kit gravar — reenviar
 *  criaria um 2º broadcast (envio duplo). Só 429 é seguro de retentar: o rate
 *  limit rejeita antes de processar. GET/PUT/DELETE seguem com o retry cheio;
 *  POSTs idempotentes (allowlist abaixo, #9452) também.
 *
 *  #9452 — POSTs que NÃO criam recurso novo a cada chamada: consulta
 *  read-only (`/subscribers/filter`), upsert por e-mail (`/subscribers`),
 *  tagging (`/tags/{id}/subscribers/{sid}`) e unsubscribe. Reenviar é seguro,
 *  então mantêm o backoff cheio. Todo o resto (sobretudo `POST /broadcasts`)
 *  segue não-idempotente por padrão — allowlist, não denylist, pra que um
 *  POST novo de criação nasça seguro. */
const IDEMPOTENT_POST_PATHS: RegExp[] = [
  /^\/subscribers\/filter(?:\?|$)/,
  /^\/subscribers(?:\?|$)/,
  /^\/tags\/\d+\/subscribers\/\d+(?:\?|$)/,
  /^\/subscribers\/\d+\/unsubscribe(?:\?|$)/,
];

export function isNonIdempotentRequest(
  method: string,
  path: string,
  idempotent?: boolean,
): boolean {
  if (idempotent !== undefined) return !idempotent;
  if (method.toUpperCase() !== "POST") return false;
  return !IDEMPOTENT_POST_PATHS.some((re) => re.test(path));
}

function isRetriableStatusNonIdempotent(status: number): boolean {
  return status === 429;
}

/**
 * GET/POST/PATCH/DELETE genérico contra a API do Kit — auth via header
 * `X-Kit-Api-Key`, retry com backoff (incluindo 429), parse de JSON. Lança
 * `KitApiError` pra qualquer status não-2xx que sobreviva ao retry, e um
 * `Error` com contexto (path + trecho do body) se o body de uma resposta 2xx
 * não for JSON válido — nunca deixa `JSON.parse` vazar um `SyntaxError` cru
 * sem dizer de qual chamada veio (achado do review do #6074).
 *
 * `config` é injetável (mesmo padrão de `resolveBeehiivConfig`) — pra
 * testes chamarem sem `KIT_API_KEY` real no ambiente. Default: resolve de
 * `process.env` via `resolveKitConfig()`, lançando se ausente (fail-fast —
 * este módulo não tem um modo "degrada silenciosamente sem key").
 *
 * `retry` é injetável (repassado direto pra `fetchWithRetry`) — sobretudo
 * pra testes passarem um `sleep` fake e não pagar o backoff real (~1s+) a
 * cada teste que exercita um caminho de retry, mesmo padrão já usado em
 * `test/fetch-retry.test.ts`. `isRetriableStatus` sempre inclui 429 (ver
 * docstring do módulo) — não é sobrescrevível via `retry`, só os outros
 * campos de `FetchRetryOptions` (`attempts`/`backoffMs`/`sleep`/`timeoutMs`).
 */
/**
 * ## ⚠️ Armadilhas da API v4 do Kit — resposta de sucesso ≠ efeito (#6181)
 *
 * Cinco comportamentos medidos ao vivo (quatro em 25/08/2026, o quinto em
 * 26/08), cada um responsável por pelo menos uma conclusão errada. **Nenhum é
 * bug do nosso código; todos são "a API respondeu OK e não fez o que diz".**
 *
 * | operação | responde | efeito real |
 * |---|---|---|
 * | `DELETE /v4/tags/{id}` | **204** | **não remove** — a tag continua na listagem |
 * | `GET /v4/tags/{id}` | **404** sempre | **a rota não existe** na v4; 404 não prova ausência |
 * | `GET /v4/tags` logo após criar | sem a tag | **atraso de ~90s** de propagação |
 * | `PATCH /v4/broadcasts/{id}` (subject) | **200** | **ZERA o `send_at`** — desagenda em silêncio |
 * | `GET /v4/tags/{id}/subscribers` logo após taguear | **sem o assinante**, `has_next_page: false` | **atraso de ~180s** — e mente com confiança: pagina como se a lista estivesse completa |
 *
 * ### Consequências práticas
 *
 * 1. **Nunca verificar tag por `GET /v4/tags/{id}`.** A listagem `GET /v4/tags`
 *    é a única fonte — respeitado o atraso.
 * 2. **`204` num `DELETE` não é prova de remoção.** Conferir pela listagem.
 * 3. **Tag recém-criada pode "não existir" por ~90s.** `findTagIdByName`
 *    devolvendo `null` logo após um `POST /tags` é esperado — esperar e
 *    re-rodar, não caçar bug. O caller pula o envio (falha segura), mas o
 *    estado confunde: "canal ligado, tag criada, e mesmo assim inativo".
 * 4. **Editar broadcast agendado desagenda.** Qualquer `PATCH` num broadcast
 *    com `send_at` exige reagendar depois — ver `schedule-kit-diaria.ts` (removido no #11225).
 *    Esta foi a mais cara: no piloto dos Patronos, mudar o assunto cancelou o
 *    envio do dia seguinte sem erro nenhum. **2ª ocorrência confirmada ao vivo
 *    (#8208, edição 260917):** o mesmo aconteceu no broadcast de PRODUÇÃO da
 *    newsletter Kit — reenviar o test email pós-Stage-6 (`publish-newsletter-kit.ts
 *    --send-test`) zerou `send_at` do broadcast real já agendado, mesmo sem
 *    `send_at` aparecer no corpo do PATCH. `updateExistingKitBroadcast`
 *    (`publish-newsletter-kit.ts`) agora reforça `send_at` explicitamente no
 *    PATCH quando o estado local diz `scheduled`, e relê + reagenda
 *    automaticamente se ainda assim vier `null` — a releitura é a defesa
 *    real (nunca confiar no 2xx da mutação, #573); o reforço explícito é
 *    só a 1ª camada, não confirmada suficiente sozinha ao vivo.
 * 5. **Nunca verificar quem está numa tag por `GET /tags/{id}/subscribers`.**
 *    Medido em 26/08: após taguear um assinante, essa listagem levou **180s**
 *    para incluí-lo — e no intervalo devolveu `has_next_page: false`, ou seja,
 *    afirmou que a lista estava completa sem estar. Uma verificação pós-mutação
 *    honesta (releitura, como manda a regra abaixo) produz **falso negativo**.
 *
 *    Duas leituras ficaram corretas **imediatamente** e são as que valem:
 *
 *    - `GET /subscribers/{id}/tags` — direção inversa, sem atraso observado
 *    - `GET /broadcasts/{id}/stats` → `recipients` — já contava o assinante
 *      novo (5) enquanto a listagem ainda dizia 4
 *
 *    **Para conferir a audiência de um broadcast, olhe `recipients`** — nunca
 *    conte linha de `/tags/{id}/subscribers`.
 *
 *    Limite do que foi medido, para ninguém esticar a conclusão: a leitura
 *    foi feita num broadcast **agendado, ainda não disparado**. Isso prova que
 *    `recipients` está mais atual que a listagem de tag — **não** prova que o
 *    envio resolve a audiência no instante do disparo. Se um dia importar
 *    saber se taguear DEPOIS do agendamento altera quem recebe, isso é uma
 *    medição nova (taguear, agendar, deixar disparar, conferir a entrega), e
 *    não uma consequência desta.
 *
 * Regra geral que resume as cinco: **nesta API, confirme por releitura, nunca
 * pelo status da mutação** — e, quando houver mais de um jeito de reler,
 * prefira o mais próximo do efeito que você quer confirmar. A #5 mostra que
 * releitura pelo caminho errado é tão enganosa quanto confiar no status.
 *
 * ---
 *
 * (Fundido com o docstring original de `kitFetch` abaixo — #6183, achado do
 * review: dois blocos JSDoc consecutivos fazem a IDE associar só o último, e
 * a explicação de retry/config/auth sumia do hover.)
 */
export async function kitFetch<T = unknown>(
  path: string,
  opts: {
    method?: string;
    body?: unknown;
    config?: KitConfig;
    retry?: Omit<FetchRetryOptions, "isRetriableStatus">;
    /** #9452 — classificação explícita de idempotência. Omitido: decide por
     *  método+path (`isNonIdempotentRequest`). `true` força o retry cheio
     *  (mesmo num POST fora da allowlist); `false` força o modo só-429. */
    idempotent?: boolean;
  } = {},
): Promise<T> {
  const config = opts.config ?? (() => {
    const resolved = resolveKitConfig();
    if (!resolved.ok) throw new Error(`[kit-client] ${resolved.reason}`);
    return resolved.config;
  })();

  const method = opts.method ?? "GET";
  const nonIdempotent = isNonIdempotentRequest(method, path, opts.idempotent);
  const res = await fetchWithRetry(
    (signal) =>
      fetch(`${kitApiBase()}${path}`, {
        method,
        signal,
        headers: {
          "X-Kit-Api-Key": config.apiKey,
          "Content-Type": "application/json",
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
    nonIdempotent
      ? {
          ...KIT_RETRY_DEFAULTS,
          ...opts.retry,
          isRetriableStatus: isRetriableStatusNonIdempotent,
          retryOnError: false,
        }
      : { ...KIT_RETRY_DEFAULTS, ...opts.retry, isRetriableStatus },
  );

  const text = await res.text();
  if (!res.ok) {
    throw new KitApiError(path, res.status, text, parseRetryAfterMs(res.headers?.get("retry-after")));
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new Error(
      `[kit-client] resposta 2xx de ${path} não é JSON válido: ${(e as Error).message} (body: ${text.slice(0, 200)})`,
      { cause: e },
    );
  }
}

// ---------------------------------------------------------------------------
// Broadcasts (equivalente a "posts" na Beehiiv)
// ---------------------------------------------------------------------------

export interface KitBroadcastSummary {
  id: number;
  subject: string;
  send_at: string | null;
  status: "draft" | "scheduled" | "sending" | "completed" | "aborted";
  public: boolean;
  published_at: string | null;
  created_at: string;
  preview_text: string | null;
  description: string | null;
  thumbnail_alt: string | null;
  thumbnail_url: string | null;
  publication_id: number;
}

export interface KitPagination {
  has_previous_page: boolean;
  has_next_page: boolean;
  start_cursor: string | null;
  end_cursor: string | null;
  per_page: number;
}

export interface ListBroadcastsOptions {
  status?: KitBroadcastSummary["status"];
  perPage?: number;
  after?: string;
  includeContent?: boolean;
  config?: KitConfig;
}

export async function listBroadcasts(
  opts: ListBroadcastsOptions = {},
): Promise<{ broadcasts: KitBroadcastSummary[]; pagination: KitPagination }> {
  const params = new URLSearchParams();
  if (opts.status) params.set("status", opts.status);
  if (opts.perPage) params.set("per_page", String(opts.perPage));
  if (opts.after) params.set("after", opts.after);
  if (opts.includeContent) params.set("include[]", "content");
  const qs = params.toString();
  return kitFetch(`/broadcasts${qs ? `?${qs}` : ""}`, { config: opts.config });
}

/** Teto padrão de páginas de `listAllBroadcasts` (×`perPage` 100 = 2.000 broadcasts). */
export const KIT_LIST_ALL_BROADCASTS_MAX_PAGES = 20;

/**
 * Pagina `GET /broadcasts` até o fim (#10400). A ordem da listagem do Kit não
 * é fixada em lugar nenhum do código nem da doc pública — quem precisa do
 * "mais recente" ou do "mais antigo" tem que ler TODAS as páginas e ordenar
 * no cliente, nunca confiar na 1ª página.
 *
 * `has_next_page=true` sem `end_cursor` é envelope malformado — lança (mesma
 * disciplina de `listAllCompletedBroadcasts`, #6491). Bater no teto de páginas
 * não lança: devolve `truncated: true` pro chamador decidir/relatar.
 */
export async function listAllBroadcasts(
  opts: Omit<ListBroadcastsOptions, "after" | "perPage"> & { maxPages?: number } = {},
  listFn: typeof listBroadcasts = listBroadcasts,
): Promise<{ broadcasts: KitBroadcastSummary[]; pages: number; truncated: boolean }> {
  const { maxPages = KIT_LIST_ALL_BROADCASTS_MAX_PAGES, ...rest } = opts;
  const out: KitBroadcastSummary[] = [];
  let after: string | undefined;
  let pages = 0;
  while (pages < maxPages) {
    const { broadcasts, pagination } = await listFn({ ...rest, perPage: 100, ...(after ? { after } : {}) });
    pages++;
    out.push(...broadcasts);
    if (!pagination?.has_next_page) return { broadcasts: out, pages, truncated: false };
    if (!pagination.end_cursor) {
      throw new Error(
        "[kit-client] listAllBroadcasts: has_next_page=true mas end_cursor ausente — lista truncada, abortando (#6491).",
      );
    }
    after = pagination.end_cursor;
  }
  // Truncamento visível (fixer do PR #10409): o chamador também recebe
  // `truncated`, mas nem todo chamador o relata — o aviso aqui vale pra todos.
  process.stderr.write(
    `[kit-client] listAllBroadcasts: teto de ${maxPages} página(s) atingido (${out.length} broadcasts lidos) — lista TRUNCADA; "mais recente"/"mais antigo" podem estar errados.\n`,
  );
  return { broadcasts: out, pages, truncated: true };
}

export interface KitBroadcastDetail extends KitBroadcastSummary {
  content: string | null;
  // #464 (achado do review, PR #6096): tipado `string` até aqui, mas nunca
  // confirmado ao vivo que o Kit sempre popula este campo — o único
  // consumidor (`publish-newsletter-kit.ts`) já trata como possivelmente
  // ausente em runtime (fail-soft, com teste dedicado pro caso ausente). O
  // tipo `string` fingia uma garantia que o próprio código não confiava —
  // `string | undefined` faz o compilador reforçar o mesmo guard que já
  // existia em runtime, em vez de deixá-lo acidentalmente correto.
  public_url: string | undefined;
  email_address: string;
  email_template: { id: number; name: string };
  // #6582 — usado pela verificação pós-dispatch do canal Kit paralelo
  // (`kit-diaria-stage5-dispatch.ts` (removido no #11225)): confirma que o `subscriber_filter`
  // enviado em `POST /broadcasts` "pegou" de verdade, mesma disciplina do
  // #573 (2xx não implica efeito) já aplicada ao resto deste módulo. **NÃO
  // confirmado ao vivo se `GET /broadcasts/{id}` ecoa este campo de volta**
  // — a doc pública não documenta o shape de leitura pra `subscriber_filter`,
  // só o de escrita. Por isso opcional e por isso o caller trata ausência
  // como "não confirmável ainda" (warning), não como divergência.
  subscriber_filter?: unknown;
}

export async function getBroadcast(id: number, config?: KitConfig): Promise<KitBroadcastDetail> {
  const data = await kitFetch<{ broadcast: KitBroadcastDetail } | undefined>(`/broadcasts/${id}`, { config });
  if (!data?.broadcast) {
    throw new Error(`[kit-client] getBroadcast(${id}): resposta 2xx sem o envelope "broadcast" esperado`);
  }
  return data.broadcast;
}

// ---------------------------------------------------------------------------
// Subscribers — leitura (#7357: `created_after` alimenta o resgate por data
// do canal `kit_diaria`, ver docstring de `kit-diaria-channel.ts` (removido no #11225))
// ---------------------------------------------------------------------------

/** Shape de `GET /v4/subscribers` com `include=tags` — só os campos que
 *  `listActiveSubscribersCreatedAfter` (`kit-broadcasts.ts`) usa. A API devolve
 *  mais campos (nome, custom fields etc.); não declarados aqui de propósito —
 *  este módulo é REST fino, não um espelho completo do schema (mesma
 *  convenção de `KitBroadcastSummary` acima). */
export interface KitSubscriberSummary {
  id: number;
  email_address: string;
  state: "active" | "inactive" | "bounced" | "complained" | "cancelled";
  created_at: string;
  /** Primeiro nome; `null`/ausente quando o inscrito não tem (#15701). */
  first_name?: string | null;
  /** Presente só quando `include=tags` é passado. */
  tags?: { id: number; name: string }[];
}

export interface ListSubscribersOptions {
  /** `yyyy-mm-dd` — doc oficial: "subscribers who have been created after
   *  this date". */
  createdAfter?: string;
  status?: KitSubscriberSummary["state"] | "all";
  /** `["tags"]` embute a tag membership na mesma chamada — evita 1 request
   *  extra por assinante pra decidir quem já tem a tag de audiência. */
  include?: ("attribution" | "tags" | "location" | "canceled_at")[];
  perPage?: number;
  after?: string;
  config?: KitConfig;
}

export async function listSubscribers(
  opts: ListSubscribersOptions = {},
): Promise<{ subscribers: KitSubscriberSummary[]; pagination: KitPagination }> {
  const params = new URLSearchParams();
  if (opts.createdAfter) params.set("created_after", opts.createdAfter);
  if (opts.status) params.set("status", opts.status);
  if (opts.include && opts.include.length > 0) params.set("include", opts.include.join(","));
  if (opts.perPage) params.set("per_page", String(opts.perPage));
  if (opts.after) params.set("after", opts.after);
  const qs = params.toString();
  const data = await kitFetch<{ subscribers: KitSubscriberSummary[]; pagination: KitPagination } | undefined>(
    `/subscribers${qs ? `?${qs}` : ""}`,
    { config: opts.config },
  );
  return { subscribers: data?.subscribers ?? [], pagination: data?.pagination ?? {
    has_previous_page: false,
    has_next_page: false,
    start_cursor: null,
    end_cursor: null,
    per_page: opts.perPage ?? 500,
  } };
}

/**
 * #15701 — o inscrito de um e-mail (qualquer estado), ou `null` se o Kit não o
 * conhece. `GET /subscribers?email_address=` é o filtro exato da v4; o e-mail
 * vai codificado e nunca é logado aqui (dado pessoal).
 */
export async function findSubscriberByEmail(email: string, config?: KitConfig): Promise<KitSubscriberSummary | null> {
  const qs = new URLSearchParams({ email_address: email, status: "all" }).toString();
  const data = await kitFetch<{ subscribers?: KitSubscriberSummary[] } | undefined>(`/subscribers?${qs}`, { config });
  const want = email.trim().toLowerCase();
  return (data?.subscribers ?? []).find((s) => s.email_address?.trim().toLowerCase() === want) ?? null;
}

// ---------------------------------------------------------------------------
// Cliques por link — o achado que destrava o #463 (ver docstring do módulo)
// ---------------------------------------------------------------------------

/**
 * **Confirmado com clique real em 26/08/2026** (#6185) — nome E tipo dos 4
 * campos, contra o broadcast `25609304` (piloto Patronos, 5 destinatários).
 * A ressalva que vivia aqui desde 24/08 ("nunca verificados, a conta não tem
 * envio") caiu: a sonda da #6185 (removido na #16520) devolveu exit 0 com os 4
 * presentes e bem tipados. Amostra travada em
 * `test/fixtures/kit-broadcast-click-6185.json`.
 *
 * O que isto destrava vai além do tipo: na Beehiiv, cliques por link só
 * existiam via MCP (`list_post_clicks`) — era a razão de o agente
 * `beehiiv-clicks-enricher` existir. No Kit é REST comum. O agente foi
 * aposentado no #11225 (a Beehiiv é só arquivo histórico e não publica
 * edição nova), então o Kit é o único caminho de clique por link.
 */
export interface KitBroadcastClick {
  /**
   * Identificador do link no Kit. Devolvido ao vivo e NÃO declarado até o
   * #6185 — descoberto pela sonda, que reporta campos inesperados justamente
   * pra tipo e realidade não divergirem em silêncio. Sem consumidor hoje;
   * é chave estável se um dia for preciso casar cliques entre execuções.
   */
  id: number;
  url: string;
  unique_clicks: number;
  click_to_delivery_rate: number;
  click_to_open_rate: number;
}

export async function getBroadcastClicks(
  id: number,
  opts: { perPage?: number; after?: string; config?: KitConfig } = {},
): Promise<{ clicks: KitBroadcastClick[]; pagination: KitPagination }> {
  const params = new URLSearchParams();
  if (opts.perPage) params.set("per_page", String(opts.perPage));
  if (opts.after) params.set("after", opts.after);
  const qs = params.toString();
  const data = await kitFetch<
    { broadcast: { id: number; clicks: KitBroadcastClick[] }; pagination: KitPagination } | undefined
  >(`/broadcasts/${id}/clicks${qs ? `?${qs}` : ""}`, { config: opts.config });
  if (!data?.broadcast) {
    throw new Error(`[kit-client] getBroadcastClicks(${id}): resposta 2xx sem o envelope "broadcast" esperado`);
  }
  return { clicks: data.broadcast.clicks, pagination: data.pagination };
}

// ---------------------------------------------------------------------------
// Stats (abertura, CTR) — equivalente a collect-edition-signals.ts
// ---------------------------------------------------------------------------

/**
 * ## `click_rate` do Kit — CONFIRMADO, e é o OPOSTO da armadilha da Beehiiv (#6186)
 *
 * Shape visto pela 1ª vez ao vivo em 260824 contra um draft (`{recipients:
 * 585, open_rate: 0, ...}` — 585 era o total da conta pro draft, não um
 * envio real). Na época `click_rate` era suspeito da MESMA armadilha
 * click-to-open documentada em `scripts/lib/leitor.ts` pra Beehiiv.
 *
 * **Medido contra o 1º envio real do Kit em 26/08/2026** (broadcast
 * `25609304`, piloto Patronos, `status: completed`):
 *
 * ```
 * recipients=5  emails_opened=3  total_clicks=3  click_rate=40.0
 * ```
 *
 * Testadas as duas fórmulas óbvias contra 40,0 — **nenhuma bate**:
 *
 * | fórmula | resultado | bate? |
 * |---|---|---|
 * | `total_clicks / recipients` (CTR sobre entregas ingênuo) | 60,0 | ❌ |
 * | `total_clicks / emails_opened` (click-to-open, a armadilha da Beehiiv) | 100,0 | ❌ |
 * | `2 clicadores únicos / 5 recipients` | **40,0** | ✅ |
 *
 * Só um numerador de **2** (pessoas distintas que clicaram, não `total_clicks`
 * = 3) fecha a conta. Ou seja: `click_rate` do Kit é
 * `unique_clicked / delivered` — exatamente a definição de CTR que
 * `scripts/lib/leitor.ts`/`docs/definicao-leitor.md` exigem, e o **oposto**
 * do `click_rate` da Beehiiv (que é click-to-open, `unique_clicked /
 * unique_opened` — infla ~7×, ver docstring de `leitor.ts`). Os dois campos
 * têm o MESMO nome e semânticas DIFERENTES entre os dois backends —
 * `kitBroadcastCtrPct` abaixo existe pra essa distinção nunca precisar ser
 * lembrada de memória por quem for ler stats agregado.
 *
 * Ressalva de amostra (n=5): a exclusão das duas hipóteses é ARITMÉTICA, não
 * estatística — com `total_clicks=3` e `click_rate=40%` sobre 5 entregas, as
 * duas fórmulas erradas ficam matematicamente impossíveis, não só
 * improváveis. Mas "numerador = 2 pessoas distintas" é deduzido (2 = 0,40 ×
 * 5), não observado pessoa a pessoa — reconfirmar no 1º envio com dezenas de
 * destinatários, quando um empate aritmético entre fórmulas se torna
 * impossível.
 */
export interface KitBroadcastStats {
  recipients: number;
  open_rate: number;
  emails_opened: number;
  click_rate: number;
  unsubscribe_rate: number;
  unsubscribes: number;
  total_clicks: number;
  show_total_clicks: boolean;
  status: string;
  progress: number;
  open_tracking_disabled: boolean;
  click_tracking_disabled: boolean;
}

export async function getBroadcastStats(id: number, config?: KitConfig): Promise<KitBroadcastStats> {
  const data = await kitFetch<{ broadcast: { id: number; stats: KitBroadcastStats } } | undefined>(
    `/broadcasts/${id}/stats`,
    { config },
  );
  if (!data?.broadcast?.stats) {
    throw new Error(`[kit-client] getBroadcastStats(${id}): resposta 2xx sem o envelope "broadcast.stats" esperado`);
  }
  return data.broadcast.stats;
}

/**
 * CTR sobre entregas de um broadcast do Kit — `unique_clicked / delivered`,
 * exatamente a definição que `leitor-v1` exige. **Único ponto de leitura de
 * `click_rate` recomendado** — ver a tabela de confirmação na docstring de
 * `KitBroadcastStats` acima antes de ler `click_rate` direto em qualquer
 * outro lugar.
 *
 * ## ⚠️ NÃO é a mesma coisa que `click_rate` da Beehiiv
 *
 * `stats.click_rate` da Beehiiv é click-to-open (`unique_clicked /
 * unique_opened`) e NUNCA deve ser usado como CTR — `scripts/lib/leitor.ts`
 * chega a omitir o campo do tipo estreito que aceita, de propósito, pra
 * forçar cálculo manual (`computeCtrPct`). Aqui é o INVERSO: o `click_rate`
 * do Kit **já é** a semântica certa (confirmado ao vivo, #6186) — não
 * recalcular à mão a partir de `total_clicks`, que conta CLIQUES, não
 * CLICADORES (a razão de `total_clicks / recipients` bater errado na
 * verificação: 3 cliques de 2 pessoas distintas, uma delas clicou 2×).
 *
 * Campo homônimo, semântica oposta entre os dois backends — é exatamente o
 * risco que esta função nomeada existe pra eliminar.
 */
export function kitBroadcastCtrPct(stats: Pick<KitBroadcastStats, "click_rate">): number {
  return stats.click_rate;
}

// ---------------------------------------------------------------------------
// Conta (#7362) — teto de assinantes do plano, invisível até aqui
// ---------------------------------------------------------------------------

/**
 * `GET /v4/account` (#7362) — 1ª leitura deste endpoint no repo. Confirmado
 * ao vivo via MCP em 03/09/2026 (`get_current_account`): `plan_type
 * "creator"`, `subscriber_limit 1000`, `renews_at` ISO. Este módulo é REST
 * puro (sem MCP) — a issue #7362 pede um alarme que rode via task agendada
 * (`scripts/kit-subscriber-limit-alarm.ts`), fora de uma sessão Claude Code
 * viva, então precisa do caminho REST, mesmo padrão de todo o resto deste
 * arquivo.
 *
 * **Shape do envelope confirmado ao vivo via REST direto em 05/09/2026
 * (#7411)** — diferente do que o MCP normalizava: `subscriber_limit` e
 * `renews_at` NÃO estão soltos em `account`, estão aninhados um nível
 * abaixo, em `account.plan`:
 *
 * ```json
 * { "account": { "name": "...", "plan_type": "creator",
 *     "plan": { "plan_type": "creator", "subscriber_limit": 1000, "renews_at": null } } }
 * ```
 *
 * (`account.plan_type` existe solto também, redundante com
 * `account.plan.plan_type` — por isso continua sendo lido de `raw` direto.)
 * Aceita ainda `{ account: {...} }` (padrão dos outros endpoints deste
 * módulo, `getBroadcast`/`getBroadcastStats`) ou o objeto FLAT direto na
 * raiz, sem lançar por causa da forma do envelope — e agora também aceita
 * `subscriber_limit`/`renews_at` soltos em `raw` OU aninhados em
 * `raw.plan`, nessa ordem de preferência. O que É fail-fast:
 * `subscriber_limit` ausente ou não-numérico nos dois lugares — sem ele o
 * alarme do #7362 não tem o que comparar, e fabricar um default (`?? 0` ou
 * similar) esconderia justamente o problema que a issue existe pra
 * resolver ("o teto é invisível pra maquinaria").
 */
export interface KitAccount {
  name: string;
  plan_type: string;
  subscriber_limit: number;
  /** ISO — próxima renovação do ciclo de cobrança do plano. */
  renews_at: string | null;
}

export async function getKitAccount(config?: KitConfig): Promise<KitAccount> {
  const data = await kitFetch<Record<string, unknown> | undefined>("/account", { config });
  const raw = (data && typeof data.account === "object" && data.account !== null
    ? (data.account as Record<string, unknown>)
    : data) as Record<string, unknown> | undefined;
  const plan =
    raw && typeof raw.plan === "object" && raw.plan !== null ? (raw.plan as Record<string, unknown>) : undefined;
  const limit = typeof raw?.subscriber_limit === "number" ? raw.subscriber_limit : plan?.subscriber_limit;
  if (typeof limit !== "number" || !Number.isFinite(limit)) {
    throw new Error(
      `[kit-client] getKitAccount(): resposta sem "subscriber_limit" numérico (recebido: ${JSON.stringify(data)}) — ` +
        "não é seguro assumir um teto pra comparação (#7362).",
    );
  }
  const renewsAt = typeof raw?.renews_at === "string" ? raw.renews_at : plan?.renews_at;
  return {
    name: typeof raw?.name === "string" ? raw.name : "",
    plan_type: typeof raw?.plan_type === "string" ? raw.plan_type : "",
    subscriber_limit: limit,
    renews_at: typeof renewsAt === "string" ? renewsAt : null,
  };
}
