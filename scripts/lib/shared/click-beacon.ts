/**
 * scripts/lib/shared/click-beacon.ts (#8982)
 *
 * `CliqueIngresso` perdia quase todo o clique real: o listener de
 * `.checkout-link` em `workers/site/public/evento/agente-ia/script.js`
 * disparava `fbq('trackCustom', 'CliqueIngresso_{A|B}')` e o navegador
 * seguia o `href` pra Hotmart NO MESMO INSTANTE — a navegação cancelava a
 * requisição do pixel antes dela sair (medido no Events Manager, dataset
 * `1285191740325112`, 31/08–27/09/2026: 2 `CliqueIngresso` vs 98
 * `InitiateCheckout` disparado pela Hotmart do outro lado).
 *
 * Fix: o clique dispara TAMBÉM um beacon (`navigator.sendBeacon`, sobrevive
 * à navegação — é o ponto inteiro de existir) pro Worker `site`
 * (`POST /evento/agente-ia/clique`), que reenvia o MESMO evento via CAPI
 * com o MESMO `event_id` do `fbq(...)` client-side. A Meta dedupa os dois
 * lados pelo par (`event_name`, `event_id`) — o evento não é contado 2x, só
 * passa a CHEGAR de um jeito ou do outro, nunca de nenhum (mesmo mecanismo
 * de dedup client×server já documentado em `meta-capi.ts` pro
 * `CompleteRegistration`, #8572).
 *
 * Miolo PURO (parse + validação + resolução do nome do evento) — vive aqui,
 * não em `workers/site/src/index.ts`, pra ser testável sem `Request`/`Env`
 * reais, mesmo padrão de `parseSubscribeBody` (`workers/poll/src/subscribe.ts`).
 */

/**
 * Variantes publicadas em `workers/site/public/evento/agente-ia/` (o
 * `data-variante` que o `script.js` manda). Lista explícita porque o Worker não
 * lê o disco; `test/click-beacon-8982.test.ts` compara com as pastas
 * publicadas, então página nova sem entrada aqui reprova o CI (#9335, #16395).
 */
export const AGENTE_IA_VARIANTS: readonly string[] = ["a", "b", "c", "d", "e", "f"];

/** Mesmo teto de defesa em profundidade que `SUBSCRIBE_CLIENT_ORIGIN_MAX`
 * aplica a outros campos crus do cliente (workers/poll/src/subscribe.ts). */
export const CLICK_BEACON_FIELD_MAX = 300;

/** #10079: teto dos campos de origem da visita (`origem`, `utm_campaign`,
 * `utm_content`). Menor que `CLICK_BEACON_FIELD_MAX` porque viram parâmetro
 * de `custom_data` na Meta, usado em regra de conversão personalizada — um
 * UTM real nunca chega perto disso. O `script.js` corta no mesmo tamanho
 * antes de mandar (ver teste de drift). */
export const CLICK_BEACON_ORIGIN_FIELD_MAX = 100;

export interface ParsedClickBeacon {
  /** "" quando ausente/formato inválido — validação real em `validateClickBeacon`. */
  variant: string;
  posicao: string;
  eventId: string;
  externalId: string;
  fbc: string;
  fbp: string;
  /** #10079: origem da visita calculada pelo `script.js` (`utm_source`, ou
   * "meta" quando só há `fbclid`, ou "direto"). "" em beacon de script
   * antigo (cache do navegador) — aí o campo não vai pra Meta. */
  origem: string;
  utmCampaign: string;
  utmContent: string;
}

function asStr(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/**
 * Pure — parse do corpo do beacon (sempre JSON: `navigator.sendBeacon` com
 * um `Blob({type: "application/json"})`, ver `checkoutLinkClickHandlerJs`).
 * Nunca lança — corpo malformado vira input vazio, que `validateClickBeacon`
 * rejeita depois.
 */
export function parseClickBeaconBody(raw: string): ParsedClickBeacon {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      variant: asStr(o.variant).trim().slice(0, 4),
      posicao: asStr(o.posicao).trim().slice(0, CLICK_BEACON_FIELD_MAX),
      eventId: asStr(o.event_id).trim().slice(0, CLICK_BEACON_FIELD_MAX),
      externalId: asStr(o.external_id).trim().slice(0, CLICK_BEACON_FIELD_MAX),
      fbc: asStr(o.fbc).trim().slice(0, CLICK_BEACON_FIELD_MAX),
      fbp: asStr(o.fbp).trim().slice(0, CLICK_BEACON_FIELD_MAX),
      origem: asStr(o.origem).trim().slice(0, CLICK_BEACON_ORIGIN_FIELD_MAX),
      utmCampaign: asStr(o.utm_campaign).trim().slice(0, CLICK_BEACON_ORIGIN_FIELD_MAX),
      utmContent: asStr(o.utm_content).trim().slice(0, CLICK_BEACON_ORIGIN_FIELD_MAX),
    };
  } catch {
    return { variant: "", posicao: "", eventId: "", externalId: "", fbc: "", fbp: "", origem: "", utmCampaign: "", utmContent: "" };
  }
}

export type ClickBeaconValidation =
  | { ok: true; eventName: string; eventId: string; posicao: string }
  | { ok: false; error: "invalid_variant" | "missing_event_id" };

/**
 * Valida o corpo do beacon e resolve o NOME do evento — precisa casar
 * BYTE A BYTE com o `fbq('trackCustom', `${event}_${variant}`, ...)` que o
 * script.js já disparou client-side (mesmo prefixo `CliqueIngresso_`, mesma
 * variante em MAIÚSCULA), senão a dedup por (`event_name`, `event_id`) da
 * Meta não casa os dois lados e o clique volta a contar 2x. Pure.
 */
export function validateClickBeacon(p: ParsedClickBeacon): ClickBeaconValidation {
  if (!AGENTE_IA_VARIANTS.includes(p.variant.toLowerCase())) return { ok: false, error: "invalid_variant" };
  if (!p.eventId) return { ok: false, error: "missing_event_id" };
  return {
    ok: true,
    eventName: `CliqueIngresso_${p.variant.toUpperCase()}`,
    eventId: p.eventId,
    posicao: p.posicao || "sem-posicao",
  };
}

/**
 * #10079: `custom_data` do evento reenviado via CAPI — os MESMOS parâmetros
 * que o `fbq('trackCustom', ...)` client-side leva (`posicao` + origem da
 * visita), pra que as conversões personalizadas por origem casem dos dois
 * lados. Campo vazio é omitido (nunca manda `origem: ""`). Pure.
 */
export function clickBeaconCustomData(
  parsed: ParsedClickBeacon,
  v: Extract<ClickBeaconValidation, { ok: true }>,
): Record<string, string> {
  const data: Record<string, string> = { posicao: v.posicao };
  if (parsed.origem) data.origem = parsed.origem;
  if (parsed.utmCampaign) data.utm_campaign = parsed.utmCampaign;
  if (parsed.utmContent) data.utm_content = parsed.utmContent;
  return data;
}

/**
 * Comportamento do listener novo de `.checkout-link` em
 * `workers/site/public/evento/agente-ia/script.js` (JS estático, sem passo
 * de build — não gerado por um helper daqui, mas segue o MESMO contrato
 * destas 2 constantes, verificado por teste de drift). Decisão de robustez
 * (#8982, correção sugerida na issue):
 *
 * 1. Clique com modificador (botão do meio, Ctrl/Cmd/Shift/Alt) NUNCA sofre
 *    `preventDefault` — abrir em nova aba continua funcionando exatamente
 *    como um link normal. O pixel ainda dispara (sem `eventID`
 *    determinístico: não há navegação pra sobreviver, o beacon não é
 *    necessário nesse caminho).
 * 2. Clique normal: `preventDefault`, dispara `fbq('trackCustom', ...,
 *    {eventID})` E o beacon (mesmo `eventID`) EM PARALELO, navega depois de
 *    `CLICK_BEACON_NAV_DELAY_MS` (≤300ms) OU assim que `sendBeacon`
 *    retornar (fire-and-forget — "retornar" aqui é só o enqueue síncrono,
 *    nunca uma resposta HTTP) — o que vier primeiro. Nunca bloqueia a
 *    navegação indefinidamente: `sendBeacon` ausente (browser antigo) ou
 *    lançando cai direto pro `go()` sem esperar.
 * 3. `external_id`/`_fbc`/`_fbp` vão no corpo do beacon lidos do
 *    `document.cookie` da PRÓPRIA página — o beacon é same-origin
 *    (`diar.ia.br` → `diar.ia.br`, Worker `site`), então o cookie TAMBÉM
 *    chega no header `Cookie` do request; mandar os dois é defesa em
 *    profundidade (mesmo padrão do #8978), nunca a única fonte.
 */
export const CLICK_BEACON_NAV_DELAY_MS = 300;
export const CLICK_BEACON_ENDPOINT = "/evento/agente-ia/clique";
