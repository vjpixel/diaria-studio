/**
 * kit-subscribers.ts (#6091 — sync recorrente Beehiiv → Kit, #461)
 *
 * Camada fina de leitura/escrita sobre `/v4/subscribers` — `kit-client.ts`
 * cobre broadcasts, `kit-broadcasts.ts` cobre escrita de broadcast/tag; este
 * módulo é o análogo pro recurso subscriber, que nenhum dos dois cobria
 * ainda (só o Worker `subscribeToKit`, `workers/poll/src/subscribe.ts`,
 * tinha o `POST /v4/subscribers` — mas é código de Worker, não reusável
 * num script Node).
 *
 * ## Idempotência confirmada ao vivo (#6048, 24/08/2026)
 *
 * `POST /v4/subscribers` é idempotente por e-mail: 1º POST com um e-mail
 * novo devolve 201; POST subsequente com o MESMO e-mail devolve 200 (mesmo
 * `id`, atualiza `first_name`/`fields` se enviados). `createOrUpdateSubscriber`
 * abaixo depende disso — nunca verifica antes se o e-mail já existe, sempre
 * chama `POST` direto.
 *
 * ## `updateSubscriberFields`/`getSubscriberById` (#6049)
 *
 * `PATCH /v4/subscribers/{id}` grava custom fields por ID — mecanismo
 * do #6049, confirmado ao vivo no #6925, versionado aqui como função reusável em vez
 * de chamada ad-hoc. `getSubscriberById` é a releitura pós-escrita —
 * `sync-apoio-nivel-kit.ts` NUNCA confia só no status 2xx do PATCH pra
 * confirmar a mutação (mesma disciplina de `applyApoioTagEntry` na Beehiiv,
 * motivada pelo endpoint de tags que respondia 200 e silenciosamente não
 * fazia nada — ver `sync-apoio-nivel-beehiiv.ts`).
 *
 * `fields` no envelope de LEITURA (`KitSubscriberSummary.fields`) —
 * confirmado ao vivo em 02/09/2026 (#7174): drain de `status: "all"` (649
 * registros) devolveu `fields` preenchido em 649/649.
 */

import { kitFetch } from "./kit-client.ts";
import { assertNotForgotten } from "./lgpd-forget-ledger.ts";
import type { KitConfig } from "./kit-config.ts";
import type { KitPagination } from "./kit-client.ts";

/** Filtro `status` de `/v4/subscribers` (#6318). Omitir = só `active`. */
export type KitSubscriberListStatus =
  | "active"
  | "cancelled"
  | "bounced"
  | "complained"
  | "inactive"
  | "all";

/** Bloco `attribution` do subscriber quando pedido via `include[]=attribution`
 *  (#6425 Parte A). **Correção #7174 (medido ao vivo 02/09/2026, 649
 *  registros com `include[]=attribution`): o bloco VEM SEMPRE, inclusive
 *  para quem foi criado via API (`source_type: "api_subscription"`,
 *  `source_mechanism: "direct_api_call"`) — é o CONTEÚDO dele que é nulo
 *  pra esse caso: `utm_source` 0/649, `utm_medium` 0/649, `utm_campaign`
 *  0/649, `referrer` 4/649, `source_name` 8/649. Não é a fonte principal de
 *  UTM (ver `AcquisitionClassInput`/`kit-subscribers-ingest.ts`, que lê de
 *  `fields`, não deste bloco). */
export interface KitSubscriberAttribution {
  referrer: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  source_type: string | null;
  source_name: string | null;
  source_mechanism: string | null;
}

export interface KitSubscriberSummary {
  first_name?: string | null;
  id: number;
  email_address: string;
  state: string;
  created_at: string;
  /** Custom fields do assinante (`{apoio_nivel: "mantenedor", ...}`) — ver
   *  a nota sobre `fields` na docstring do módulo. */
  fields?: Record<string, string>;
  /** Só presente quando a chamada pediu `include[]=attribution` — ver
   *  `KitSubscriberAttribution`. */
  attribution?: KitSubscriberAttribution;
  /** Só em `GET /v4/forms/{id}/subscribers` (conferido ao vivo em 09/12/2026,
   *  #15012): o `referrer` enviado no POST do form e a UTM que o Kit derivou
   *  dele (string vazia quando ausente). Lido por `scripts/lib/kit-cursos-utm.ts`. */
  referrer?: string | null;
  referrer_utm_parameters?: Partial<Record<"source" | "medium" | "campaign" | "term" | "content", string | null>> | null;
}

export async function listKitSubscribersPage(
  opts: {
    perPage?: number;
    after?: string;
    status?: KitSubscriberListStatus;
    includeAttribution?: boolean;
    /** `GET /v4/subscribers?email_address=...` — lookup direto por e-mail
     *  (comma-separated pra até 100 no lado da API; este módulo só usa 1 por
     *  chamada, ver `getKitSubscriberByEmail` abaixo). Mais preciso/rápido
     *  que paginar tudo e filtrar em memória (#7359). */
    emailAddress?: string;
    config?: KitConfig;
  } = {},
): Promise<{ subscribers: KitSubscriberSummary[]; pagination: KitPagination }> {
  const params = new URLSearchParams();
  if (opts.perPage) params.set("per_page", String(opts.perPage));
  if (opts.after) params.set("after", opts.after);
  // Sem `status`, a API devolve só `active` — o default dela, preservado aqui
  // pra não mudar o resultado dos callers que existiam antes do #6318.
  if (opts.status) params.set("status", opts.status);
  // #6425 Parte A: só a LISTA aceita `include[]=attribution` (confirmado ao
  // vivo) — é o que destrava recuperar a atribuição nativa de quem entrou
  // pelo form hospedado no Kit sem passar por `subscribeToKit`.
  if (opts.includeAttribution) params.set("include[]", "attribution");
  if (opts.emailAddress) params.set("email_address", opts.emailAddress);
  const qs = params.toString();
  return kitFetch(`/subscribers${qs ? `?${qs}` : ""}`, { config: opts.config });
}

/**
 * Lookup direto de 1 assinante por e-mail (#7359) — `GET /v4/subscribers
 * ?email_address={email}&status=all` (o mesmo endpoint que a MCP `list_subscribers`
 * usa pra `email_address`). `status: "all"` é necessário aqui: sem ele a API
 * só busca entre `active`, e os cadastros de preflight que este helper existe
 * pra verificar podem estar `inactive` (double opt-in pendente) — omitir o
 * status faria um cadastro real de teste parecer "não encontrado".
 * `null` quando a API não devolve NENHUM assinante (ausência real). Se a API
 * devolver assinante(s) mas nenhum bater o e-mail exato, lança — nunca cai
 * silenciosamente pro 1º resultado da lista (#7373 review).
 */
export async function getKitSubscriberByEmail(
  email: string,
  config?: KitConfig,
): Promise<KitSubscriberSummary | null> {
  const { subscribers } = await listKitSubscribersPage({
    emailAddress: email,
    status: "all",
    includeAttribution: true,
    config,
  });
  // #7373 review: NUNCA cair pro 1º resultado da lista quando nenhum bate o
  // e-mail exato (era `?? subscribers[0] ?? null`) — este helper alimenta
  // `unsubscribeKitSubscriber` em `cleanup-preflight-subscribers.ts`, uma
  // mutação real; devolver um subscriber ERRADO silenciosamente cancelaria
  // um assinante alheio.
  const exactMatch = subscribers.find((s) => s.email_address.toLowerCase() === email.toLowerCase());
  if (exactMatch) return exactMatch;
  // Lista vazia é o "não encontrado" documentado (comportamento preservado).
  if (subscribers.length === 0) return null;
  // Lista NÃO vazia mas SEM match exato é um estado ambíguo — a API devolveu
  // assinante(s), só que nenhum bate o e-mail buscado. Nunca operar sobre um
  // registro possivelmente errado: lançar em vez de silenciosamente cair
  // pro primeiro resultado.
  const [first] = subscribers;
  throw new Error(
    `getKitSubscriberByEmail(${email}): API devolveu ${subscribers.length} assinante(s) mas nenhum bate o e-mail exato ` +
      `(ex: id=${first.id}, email_address="${first.email_address}") — abortando.`,
  );
}

/**
 * `POST /v4/subscribers/{id}/unsubscribe` — muda o estado pra `cancelled`
 * (confirmado pela doc oficial/MCP `unsubscribe`, #7359). Equivalente Kit do
 * `PUT .../subscriptions/by_email {unsubscribe:true}` da Beehiiv usado por
 * `cleanup-preflight-subscribers.ts` — mesma disciplina de nunca fazer
 * `DELETE` (o Kit nem expõe DELETE de subscriber na v4).
 */
export async function unsubscribeKitSubscriber(id: number, config?: KitConfig): Promise<void> {
  await kitFetch<void>(`/subscribers/${id}/unsubscribe`, { method: "POST", config });
}

/**
 * Pagina `/v4/subscribers` inteiro. Volume esperado (algumas centenas a
 * ~2 mil, ver #6047) — sem checkpoint/resumo, roda do zero a cada chamada
 * (barato o bastante pra não precisar).
 *
 * **Armadilha operacional (#6425 Parte C)**: este endpoint de LISTA serve
 * `fields` DEFASADO por um tempo depois de um `PATCH /v4/subscribers/{id}`
 * — medido ao vivo em 27/08/2026, logo após um `--push` que gravou 3/3 com
 * sucesso: o GET SINGULAR (`getSubscriberById`) já devolvia os campos
 * atualizados, mas esta listagem continuou devolvendo `null` nos mesmos
 * campos por um tempo. Consequência prática: rodar `backfill-kit-
 * attribution.ts`/`backfill-kit-native-attribution.ts` (que decidem
 * idempotência lendo `fields` DESTA listagem) logo depois de um `--push`
 * pode reportar "a gravar: N" pra quem já está gravado — inofensivo (o
 * PATCH reescreve o mesmo valor), mas engana quem confere achando que o
 * `--push` anterior não pegou. Não é bug deste módulo nem dos backfills —
 * é o comportamento medido da API. Se um dia isso importar (ex: um caller
 * que trata "a gravar > 0" como falha), reler via `getSubscriberById` antes
 * de contar como divergência real, em vez de confiar cegamente nesta lista
 * logo após uma escrita.
 *
 * **Guard anti-fabricação (#7200, mesma classe do #6491):** `has_next_page:
 * true` sem `end_cursor` é envelope malformado, NUNCA fim de lista
 * silencioso — antes deste guard, esta função tratava exatamente esse caso
 * como "acabou", que é o mesmo furo que `listAllCompletedBroadcasts`
 * (`diaria-subscribers-ingest-kit.ts`) e `drainPages`
 * (`kit-provider-split.ts`) já fecham. Este é o caminho que o roster do
 * Kit (`ingestKitRoster`, #7174) consome — uma resposta truncada aqui
 * silenciosamente subcontaria a base sem nenhum sinal de erro, o mesmo
 * risco que o guard anti-fabricação (#6496) existe pra prevenir nos outros
 * ingestores.
 */
export async function listAllKitSubscribers(
  config?: KitConfig,
  opts: { status?: KitSubscriberListStatus; includeAttribution?: boolean } = {},
): Promise<KitSubscriberSummary[]> {
  const all: KitSubscriberSummary[] = [];
  let after: string | undefined;
  let page = 0;
  for (;;) {
    page++;
    const { subscribers, pagination } = await listKitSubscribersPage({
      perPage: 500,
      after,
      status: opts.status,
      includeAttribution: opts.includeAttribution,
      config,
    });
    all.push(...subscribers);
    if (!pagination.has_next_page) return all;
    if (!pagination.end_cursor) {
      throw new Error(
        `[kit-subscribers] listAllKitSubscribers: página ${page} diz has_next_page=true mas não trouxe ` +
          `end_cursor — lista truncada, abortando em vez de tratar como fim de lista (#7200/#6491).`,
      );
    }
    after = pagination.end_cursor;
  }
}

/**
 * #18207 — chaves de custom field que o Kit avisou ter descartado num 2xx.
 * `warnings` é `string[]`, presente só quando o request citou chave que não
 * existe na conta; cada entrada nomeia a chave ignorada e o resto é gravado
 * (https://developers.kit.com/api-reference/subscribers/update-a-subscriber e
 * `.../create-a-subscriber`, conferidas em 01/01/2027). A doc não fixa o texto
 * da entrada: só nomes de chaves ENVIADAS saem daqui, nunca a string crua.
 * `null` = nada descartado (`warnings` ausente, vazio ou de outro formato).
 */
function discardedFieldKeys(warnings: unknown, sent: readonly string[]): string[] | null {
  if (!Array.isArray(warnings)) return null;
  const texts = warnings.filter((w): w is string => typeof w === "string" && w.trim() !== "");
  if (texts.length === 0) return null;
  const tokens = new Set(texts.flatMap((w) => w.split(/[^A-Za-z0-9_]+/)));
  const named = sent.filter((k) => tokens.has(k));
  // Nenhuma chave reconhecida no texto: o aviso ainda vale, citam-se as enviadas.
  return named.length > 0 ? named : [...sent];
}

/** Escrita aceita (2xx) com custom field descartado. Os demais campos do mesmo
 *  request FORAM gravados. A mensagem leva só o id e os nomes dos campos. */
export class KitDiscardedFieldsError extends Error {
  readonly fields: string[];
  constructor(id: number, fields: string[]) {
    super(
      `[kit-subscribers] updateSubscriberFields(${id}): Kit respondeu 2xx mas avisou campo(s) ignorado(s) ` +
        `(warnings): ${fields.join(", ")} — criar o custom field no Kit.`,
    );
    this.name = "KitDiscardedFieldsError";
    this.fields = fields;
  }
}

export interface CreateOrUpdateSubscriberInput {
  email_address: string;
  state?: "active" | "cancelled" | "bounced" | "complained" | "inactive";
  first_name?: string;
  fields?: Record<string, string>;
}

/**
 * `POST /v4/subscribers` — cria ou atualiza (idempotente por e-mail, ver
 * docstring do módulo). `state: "active"` bypassa qualquer confirmação
 * (achado do #6048).
 *
 * Campo descartado (#18207) aqui só gera `console.warn`, sem lançar: o
 * assinante já foi criado/atualizado, e um erro faria o caller tratar a
 * promoção como não feita com a pessoa já `active` no Kit.
 */
export async function createOrUpdateSubscriber(
  input: CreateOrUpdateSubscriberInput,
  config?: KitConfig,
): Promise<KitSubscriberSummary> {
  assertNotForgotten(input.email_address, "createOrUpdateSubscriber"); // #16384
  const data = await kitFetch<{ subscriber: KitSubscriberSummary; warnings?: unknown } | undefined>("/subscribers", {
    method: "POST",
    body: input,
    config,
  });
  if (!data?.subscriber) {
    throw new Error("[kit-subscribers] createOrUpdateSubscriber: resposta 2xx sem o envelope \"subscriber\" esperado");
  }
  const discarded = discardedFieldKeys(data.warnings, Object.keys(input.fields ?? {}));
  if (discarded) {
    console.warn(
      `[kit-subscribers] createOrUpdateSubscriber(id=${data.subscriber.id}): campo(s) ignorado(s) pelo Kit ` +
        `(warnings): ${discarded.join(", ")} — criar o custom field no Kit.`,
    );
  }
  return data.subscriber;
}

/** `GET /v4/subscribers/{id}` — releitura pós-escrita (ver docstring do
 *  módulo). Lança se o envelope `subscriber` não vier, mesma disciplina dos
 *  demais helpers deste módulo/`kit-client.ts`. */
export async function getSubscriberById(id: number, config?: KitConfig): Promise<KitSubscriberSummary> {
  const data = await kitFetch<{ subscriber: KitSubscriberSummary } | undefined>(`/subscribers/${id}`, { config });
  if (!data?.subscriber) {
    throw new Error(`[kit-subscribers] getSubscriberById(${id}): resposta 2xx sem o envelope "subscriber" esperado`);
  }
  return data.subscriber;
}

/**
 * `PATCH /v4/subscribers/{id}` — grava/atualiza custom fields de um
 * assinante já existente (ver docstring do módulo).
 *
 * O verbo diverge da doc oficial de propósito (#18203): ela descreve `PUT`
 * com `email_address` obrigatório e não cita `PATCH`, mas `PATCH` só com
 * `fields` funciona ao vivo (#6925, #18203). Se passar a falhar, tentar `PUT`
 * com o mesmo corpo antes de mexer nos callers: `PUT` só com `fields` devolveu
 * 200 em 25/08/2026 (#6047).
 *
 * Os callers contam com merge parcial de `fields` (a doc não especifica, e não
 * há teste ao vivo registrado da preservação das demais chaves). Para LIMPAR
 * um valor, passar `""` (ex.: `{apoio_nivel: ""}`) — o Kit não tem um
 * `delete: true` como o da Beehiiv; confirmado ao vivo em 02/09/2026 (#6925).
 *
 * Lança `KitDiscardedFieldsError` quando a resposta traz `warnings` (#18207;
 * ver `discardedFieldKeys`). A doc descreve `warnings` no `PUT`; que o `PATCH`
 * também os devolva não foi conferido ao vivo.
 */
export async function updateSubscriberFields(
  id: number,
  fields: Record<string, string>,
  config?: KitConfig,
): Promise<KitSubscriberSummary> {
  const data = await kitFetch<{ subscriber: KitSubscriberSummary; warnings?: unknown } | undefined>(`/subscribers/${id}`, {
    method: "PATCH",
    body: { fields },
    config,
  });
  if (!data?.subscriber) {
    throw new Error(`[kit-subscribers] updateSubscriberFields(${id}): resposta 2xx sem o envelope "subscriber" esperado`);
  }
  const discarded = discardedFieldKeys(data.warnings, Object.keys(fields));
  if (discarded) throw new KitDiscardedFieldsError(id, discarded);
  return data.subscriber;
}

// ---------------------------------------------------------------------------
// Assinantes por FORM (#6810 — guard de órfão do double opt-in)
// ---------------------------------------------------------------------------

/**
 * `GET /v4/forms/{form_id}/subscribers` — mesmo envelope/paginação de
 * `listKitSubscribersPage`, trocando o recurso pai (form em vez de conta
 * inteira). Usado por `scripts/kit-doi-orphan-guard.ts` (#6810) pra saber
 * quais `inactive` já foram vinculados ao form DOI via `vincularKitDoiForm`
 * (`workers/poll/src/subscribe.ts`) — um `inactive` fora desta lista nunca
 * recebeu o `POST /v4/forms/{form}/subscribers/{sub}` que dispara o e-mail
 * de confirmação, então nunca vai virar `active` sozinho.
 *
 * **`status` — confirmado via doc oficial (#6810, 02/09/2026), NÃO ao vivo
 * contra a conta real (sem `KIT_API_KEY` disponível na sessão que corrigiu
 * isto).** `developers.kit.com/api-reference/forms/list-subscribers-for-a-
 * form.md`, citação literal: *"By default only `active` subscribers are
 * returned — use `status` (`active`, `inactive`, `bounced`, `complained`,
 * `cancelled`, or `all`) to widen the search."* — MESMO enum e MESMO
 * default-`active` já documentado acima para `listKitSubscribersPage`
 * (`/v4/subscribers`); os dois endpoints REST puros compartilham a
 * convenção de filtro. **Este é o bug raiz do falso positivo sistemático
 * do guard #6810**: sem `status`, esta função só via devolve quem já
 * CONFIRMOU o double opt-in — um `inactive` vinculado ao form (aguardando
 * clique, caso legítimo) nunca aparece aqui, então "ausente desta lista"
 * nunca distinguia "nunca vinculado" (órfão real) de "vinculado, ainda não
 * clicou" (double opt-in normal) — o segundo caso sempre resultava ausente,
 * por construção, tornando o critério do guard equivalente a "qualquer
 * `inactive` há mais de 48h", que é a descrição de um double opt-in comum.
 * `scripts/kit-doi-orphan-guard.ts` passa `status: "all"` para corrigir.
 * Reverificar ao vivo assim que houver `KIT_API_KEY` disponível — mesma
 * ressalva "não confirmado ao vivo" do restante do módulo.
 */
export async function listFormSubscribersPage(
  formId: number | string,
  opts: { perPage?: number; after?: string; status?: KitSubscriberListStatus; config?: KitConfig } = {},
): Promise<{ subscribers: KitSubscriberSummary[]; pagination: KitPagination }> {
  const params = new URLSearchParams();
  if (opts.perPage) params.set("per_page", String(opts.perPage));
  if (opts.after) params.set("after", opts.after);
  if (opts.status) params.set("status", opts.status);
  const qs = params.toString();
  return kitFetch(`/forms/${formId}/subscribers${qs ? `?${qs}` : ""}`, { config: opts.config });
}

/** Pagina `/v4/forms/{form_id}/subscribers` inteiro — mesmo padrão de
 *  `listAllKitSubscribers`. Volume esperado: só quem passou pelo double
 *  opt-in de UM worker (`poll`, #6340) — pequeno, sem checkpoint/resumo
 *  necessário (mesmo racional do irmão). `status` repassado direto pra
 *  `listFormSubscribersPage` em cada página — ver a ressalva de default
 *  `active`-only na docstring dela (#6810). */
export async function listAllFormSubscribers(
  formId: number | string,
  config?: KitConfig,
  opts: { status?: KitSubscriberListStatus } = {},
): Promise<KitSubscriberSummary[]> {
  const all: KitSubscriberSummary[] = [];
  let after: string | undefined;
  let page = 0;
  for (;;) {
    page++;
    const { subscribers, pagination } = await listFormSubscribersPage(formId, {
      perPage: 500,
      after,
      status: opts.status,
      config,
    });
    all.push(...subscribers);
    if (!pagination.has_next_page) return all;
    if (!pagination.end_cursor) {
      // Mesmo guard anti-fabricação de listAllKitSubscribers acima (#7200/#6491).
      throw new Error(
        `[kit-subscribers] listAllFormSubscribers: página ${page} diz has_next_page=true mas não trouxe ` +
          `end_cursor — lista truncada, abortando em vez de tratar como fim de lista (#7200/#6491).`,
      );
    }
    after = pagination.end_cursor;
  }
}
