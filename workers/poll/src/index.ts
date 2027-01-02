/**
 * poll — Cloudflare Worker (#469)
 *
 * Sistema de votação É IA? com leaderboard.
 *
 * Endpoints:
 *   GET  /vote?email=X&edition=AAMMDD&choice=A|B&sig=HMAC  → grava voto
 *   GET  /stats?edition=AAMMDD                             → { total, correct_pct, voted_a, voted_b }
 *   GET  /editions?brand=diaria|clarice                    → { editions: string[] } — #3257, edições/ciclos com stats
 *   GET  /leaderboard                                      → HTML público com ranking
 *   POST /admin/correct?edition=AAMMDD&answer=A|B&sig=S   → define resposta correta
 *
 * KV schema:
 *   vote:{edition}:{email}   = { choice, ts, correct }
 *   score:{email}            = { total, correct, streak, last_edition }
 *   correct:{edition}        = "A" | "B"
 *   stats:{edition}          = { total, voted_a, voted_b, correct_count } (espelho, fonte de /editions)
 *
 * Secrets (via wrangler secret put):
 *   POLL_SECRET   → HMAC key para assinar/verificar URLs de votação
 *   ADMIN_SECRET  → HMAC key para endpoint admin
 */

import { isBotSignup, PROVEN_EMAIL_COUNTRY, signupCountry } from "../../../scripts/lib/shared/signup-policy.ts"; // #8548
import { rankEntries, type LeaderboardEntry } from "./leaderboard";
import {
  currentYearBrt, // achado no review de PR #4441: nomeia o caso "só quero o ano em BRT", antes duplicado via .slice(0,4)
  editionToMonthSlug,
  monthSlugCompare,
  parseMonthSlug,
  MONTH_NAMES_PT,
  validateNickname,
  normalizeNickname,
  renderPostButtonPage, // #16370
  type Brand,
  BRAND_INFO,
  parseBrandParam,
  brandKvPrefix,
  leaderboardHref,
  renderNicknameFormHtml, // #4232: extraído pra reuso no leaderboard
  renderNicknameFormStyles, // #4232: CSS do .nick-box, idem
  renderSubscribeBoxHtml, // #4418 §2b: Caixa B (assinatura pra quem já tem apelido)
  resolveVoteSignupPlacement, // #12040: teste de ordem do pedido de cadastro
  VOTE_SIGNUP_PLACEMENT_PARAM, // #12040: hidden `pos` lido no /set-name
  type VoteSignupPlacement, // #12040
  type SubscribeBoxState, // #4418 §2b — a decisão A/B/nenhuma (resolveVoteIdentityBoxKind) mora em vote.ts, não aqui
  renderArchiveButtonStyles, // #4420: CSS do botão do link de arquivo
  buildBrandSiteUrl, // #3978: href com UTM do rodapé de /vote
  lightboxScript, // #4007: script do lightbox de zoom — reusado nas 5 superfícies do par de imagens (#4125 item 3: quiz incluído)
  renderLightboxMarkup, // #4007: markup do <dialog> de zoom
  renderLightboxStyles, // #4007: CSS do lightbox + badge de lupa
  renderBrandShellStyles, // #4110: mesma régua+rodapé de leaderboard/arquivo — /vote era a única página pública sem shell
  renderBrandFooter, // #4110
  isOwnWorkOnlyCredit, // #4258 item 2: suprime "Own work" cru gravado no KV de edições antigas
} from "./lib";
import { renderCuradoriaRobotsTxt } from "../../../scripts/lib/shared/robots-txt.ts"; // #4777
// #7657: miolo de /img/{key} compartilhado com workers/site, que serve as
// MESMAS imagens em diar.ia.br/img/{key} (mesma origem do documento da home).
import { imageKeyFromPath, serveKvImage, type R2ImageStore } from "../../../scripts/lib/shared/kv-image.ts";
// #3111: tokens do DS canônico gerados por scripts/generate-worker-tokens.ts a
// partir de scripts/lib/shared/design-tokens.ts — nunca hardcodear valores de
// cor/fonte inline aqui (ver test/poll-ds-tokens.test.ts para a trava).
import { DS_COLORS, DS_FONTS } from "./ds-tokens.generated";
export { VoteDedup } from "./vote-dedup";
export { StatsCounter } from "./stats-counter";
import { subtractStats } from "./stats-counter"; // #17331
import type { StatsCounterData } from "./stats-counter"; // #4563
export { ScoreCounter } from "./score-counter";

export interface Env {
  POLL: KVNamespace;
  /** #11412: bucket R2 de mídia (`diaria-shorts`, `media.diar.ia.br`) — as
   * imagens novas da edição vivem em `img/{AAMMDD}/…` e `/img/{key}` cai nele
   * quando a key não está no KV. Opcional: sem o binding declarado no
   * `wrangler.toml`, `/img/` serve só o KV, como antes. Tipado pelo
   * subconjunto que `serveKvImage` usa (um `R2Bucket` encaixa). */
  MEDIA?: R2ImageStore;
  /** #2187: Durable Object namespace para serialização de dedup de voto por email.
   * Opcional para compat com testes que não passam o binding (falha graciosamente
   * para KV-only dedup quando VOTE_DEDUP não está disponível). */
  VOTE_DEDUP?: DurableObjectNamespace;
  /** #2223: Durable Object namespace para serialização do contador stats edition-wide.
   * Opcional para compat com testes sem binding (fallback para KV read-modify-write
   * quando STATS_COUNTER não está disponível — mantém comportamento anterior).
   *
   * Instanciado por `{brand}:{edition}` — brand incluído para isolamento entre
   * diaria×clarice (mesmo padrão do VOTE_DEDUP). */
  STATS_COUNTER?: DurableObjectNamespace;
  /** #4169: Durable Object namespace para serialização do read-modify-write
   * de `score:{email}` (global) e `score-by-month:{month}:{email}` (mensal).
   * Opcional para compat com testes que não passam o binding (fallback
   * gracioso para KV read-modify-write quando SCORE_COUNTER não está
   * disponível — mesma race residual que existia antes deste fix).
   *
   * Instanciado por `{brand}:{email}` — brand incluído para isolamento entre
   * diaria×clarice×web (mesmo padrão do VOTE_DEDUP/STATS_COUNTER). Classe
   * `ScoreCounter` exportada de src/score-counter.ts (re-exportada acima). */
  SCORE_COUNTER?: DurableObjectNamespace;
  POLL_SECRET: string;
  ADMIN_SECRET: string;
  ALLOWED_ORIGINS: string;
  /** #3521: allowlist de origens autorizadas a embutir `/embed` via iframe
   * (CSP `frame-ancestors`, ver embed.ts). Opcional — vazio/ausente é
   * tratado como "ninguém autorizado" (fail-closed), nunca "todos". Mesmo
   * formato CSV de `ALLOWED_ORIGINS`. `?: string` (não `string`) pra não
   * quebrar as dezenas de fixtures de teste que constroem `Env` sem este
   * campo (opt-in, não regride nenhum teste existente). */
  EMBED_ALLOWED_ORIGINS?: string;
  /** #3580: credenciais da API pública da Beehiiv usadas pelo cadastro inline
   * (`POST /jogar/subscribe`, ver subscribe.ts). OPCIONAIS — o worker `poll`
   * NÃO tem esses secrets hoje (ver SECRETS.md); sem eles o endpoint responde
   * 503 amigável e o form cai no fallback "assine pela página". Configurar via
   * `wrangler secret put BEEHIIV_API_KEY` / `BEEHIIV_PUBLICATION_ID` pra ativar
   * a assinatura direta (padrão apoia.se — nunca hardcode). */
  BEEHIIV_API_KEY?: string;
  BEEHIIV_PUBLICATION_ID?: string;
  /** #3580: override da base da API Beehiiv — só pra teste (mock server local),
   * mesmo padrão de `BEEHIIV_API_URL` nos scripts. Default
   * `https://api.beehiiv.com/v2`. */
  BEEHIIV_API_URL?: string;
  /** #3580: nome do custom field da Beehiiv onde gravar o nome do assinante
   * (a API de criação não tem campo nativo de nome). Ausente → nome não é
   * enviado (assinatura segue só com e-mail + UTM, sem falhar). */
  BEEHIIV_NAME_FIELD?: string;
  /** #7535 (Camada 1): nome do custom field da Beehiiv onde gravar
   * `origem_paga` (canal pago do cliente — ver `SubscribeUtm.origemPaga`,
   * subscribe.ts). Mesmo degrade gracioso de `BEEHIIV_NAME_FIELD` acima —
   * ausente, cadastro segue normal sem essa atribuição gravada. */
  BEEHIIV_ORIGEM_PAGA_FIELD?: string;
  /** #8003: nome do custom field da Beehiiv onde gravar `document.referrer`
   * cru do cliente (ver `SubscribeOrigin`, subscribe.ts) — sinal SEPARADO do
   * triplo UTM/`origem_paga`, nunca varia por `source`. **NENHUM foi criado
   * ainda na conta de produção** — tentativa de criar via MCP falhou (gated
   * por plano pago do Kit — este campo em si é da Beehiiv, mas o mesmo
   * padrão de criação manual se aplica) e via REST direto com a key do
   * `.env` respondeu 401 "invalid"; criação fica pendente pro editor.
   * Ausente → cadastro segue normal, só sem essa atribuição gravada (mesmo
   * degrade gracioso de `BEEHIIV_NAME_FIELD` acima). */
  BEEHIIV_ORIGEM_REFERRER_FIELD?: string;
  /** #8003: nome do custom field da Beehiiv onde gravar o click ID de ads
   * (`gclid:...`/`fbclid:...`/`msclkid:...`) — mesmo racional/degrade
   * gracioso de `BEEHIIV_ORIGEM_REFERRER_FIELD` acima. Ainda não criado em
   * produção. */
  BEEHIIV_ORIGEM_CLICKID_FIELD?: string;
  /** #8978: nome do custom field da Beehiiv onde gravar o `external_id`
   * first-party (`_dia_vid`, cookie lido do request de cadastro — ver
   * `SubscribeOrigin`/`visitor-id.ts`) — mesmo racional/degrade gracioso de
   * `BEEHIIV_ORIGEM_REFERRER_FIELD` acima. Reusado depois por
   * `SubscriptionConfirmed`/`Reactivation` (eventos só-servidor, sem sinal
   * de browser próprio). Ainda não criado em produção. */
  BEEHIIV_ORIGEM_EXTERNALID_FIELD?: string;
  /** #6048 (migração Beehiiv → Kit, #461/#463): seletor de backend do
   * cadastro inline — `"beehiiv"` (default, ausente/desconhecido = beehiiv)
   * ou `"kit"` (parse tolerante a espaço/capitalização, ver `resolveBackend`
   * em subscribe.ts). O #6048 original tinha 5 handlers ramificando cada um
   * seu próprio ternário `env.SUBSCRIBE_BACKEND === "kit" ? ... : ...` — 4
   * deles esqueceram, e um guard de regex detectava a regressão sem
   * IMPEDI-la (um 6º call site novo continuava alcançando as funções cruas).
   * #6291: os 5 handlers (`handleJogarSubscribe` em subscribe.ts,
   * `handleJogarGateSubscribe` em web-gate.ts, `handleJogarIdentify` em
   * identify.ts, `handleSetName` neste arquivo, `handleConfirmMerge` em
   * magic-link.ts) chamam todos `subscribeViaConfiguredBackend` (subscribe.ts)
   * — a ÚNICA função exportada que toca o backend; `subscribeToBeehiiv`/
   * `subscribeToKit` não são mais exportadas, então um 6º handler que
   * tentasse pular a ramificação não compila. (Mesmo estado do #464 pro
   * publisher da newsletter: existe o código, o switchover é manual.) */
  SUBSCRIBE_BACKEND?: string;
  /** #6048 — API key do Kit (`X-Kit-Api-Key`), só relevante quando
   * `SUBSCRIBE_BACKEND === "kit"` PRA CADASTRO. **#6048: também é consumida
   * INCONDICIONALMENTE pela leitura** — `checkWebSubscriberDetailed`
   * (`web-gate.ts`) usa esta key pra verificar se quem vota é assinante do
   * Kit, independente de `SUBSCRIBE_BACKEND`. Ligar a key só pra testar o
   * funil de cadastro ativa, junto, esse segundo consumidor. Ausente →
   * `subscribeToKit` retorna
   * `not_configured` (mesmo contrato de `subscribeToBeehiiv`). */
  KIT_API_KEY?: string;
  /** #6048 — override da base da API do Kit, só pra teste (mock server
   * local). Default `https://api.kit.com/v4`. */
  KIT_API_URL?: string;
  /**
   * #6048 — nomes dos custom fields do Kit (criados manualmente no
   * dashboard, mesmo padrão de `BEEHIIV_NAME_FIELD`) onde gravar
   * atribuição UTM na criação do subscriber. **NENHUM foi criado ainda na
   * conta de produção** — a API v4 do Kit não tem UTM/referring-site
   * nativo na criação de subscriber (achado ao vivo #6048), só via
   * `fields` customizado. Ausentes → o cadastro segue normalmente, só sem
   * essa atribuição gravada (mesmo degrade gracioso de `BEEHIIV_NAME_FIELD`
   * ausente) — decisão de criar os campos (e o custo de manutenção deles)
   * fica pro editor, no momento do switchover de verdade.
   */
  KIT_NAME_FIELD?: string;
  KIT_UTM_SOURCE_FIELD?: string;
  KIT_UTM_MEDIUM_FIELD?: string;
  KIT_UTM_CAMPAIGN_FIELD?: string;
  KIT_REFERRING_SITE_FIELD?: string;
  /** #6048 — nome do custom field Kit que recebe o marcador de "entrou pelo
   *  funil" (`KIT_NATIVE_SIGNUP_MARKER`, scripts/lib/shared/kit-signup-origin.ts).
   *  VAR, não secret (mesmo tratamento dos demais `KIT_*_FIELD` acima —
   *  nome de custom field não é sensível, ver SECRETS.md). Já criado em
   *  produção (`origem_cadastro`, 25/08/2026) — falta só setar a var pra
   *  ligar. Mesmo degrade gracioso ausente dos demais `KIT_*_FIELD` acima. */
  KIT_ORIGEM_CADASTRO_FIELD?: string;
  /** #7535 (Camada 1) — nome do custom field Kit onde gravar `origem_paga`
   * (canal pago do cliente, `SubscribeUtm.origemPaga` em subscribe.ts) —
   * criado em produção (`origem_paga`, id 1358403, 06/09/2026, ver issue).
   * Mesmo degrade gracioso ausente dos demais `KIT_*_FIELD` acima. */
  KIT_ORIGEM_PAGA_FIELD?: string;
  /** #8003: nome do custom field Kit onde gravar `document.referrer` cru do
   * cliente (ver `SubscribeOrigin`, subscribe.ts) — sinal SEPARADO do triplo
   * UTM/`origem_paga` acima, nunca varia por `source`. **NENHUM foi criado
   * ainda na conta de produção** — tentativa de criar via Kit MCP falhou
   * (gated por plano pago do Kit) e via REST direto com a key do `.env`
   * respondeu 401 "invalid"; criação fica pendente pro editor. Ausente →
   * cadastro segue normal, só sem essa atribuição gravada (mesmo degrade
   * gracioso dos demais `KIT_*_FIELD` acima). */
  KIT_ORIGEM_REFERRER_FIELD?: string;
  /** #8003: nome do custom field Kit onde gravar o click ID de ads
   * (`gclid:...`/`fbclid:...`/`msclkid:...`) — mesmo racional/degrade
   * gracioso de `KIT_ORIGEM_REFERRER_FIELD` acima. Ainda não criado em
   * produção. */
  KIT_ORIGEM_CLICKID_FIELD?: string;
  /** #8978: nome do custom field Kit onde gravar o `external_id` first-party
   * (`_dia_vid`, cookie lido do request de cadastro — ver
   * `SubscribeOrigin`/`visitor-id.ts`) — mesmo racional/degrade gracioso de
   * `KIT_ORIGEM_REFERRER_FIELD` acima. Reusado depois por
   * `SubscriptionConfirmed`/`Reactivation` (`scripts/lib/meta-capi-confirmation-batch.ts`)
   * a partir do snapshot Kit (`SubscriberStateRecord.fields`, mesmo caminho
   * de `KIT_CLICK_ID_FIELD_NAME`). Ainda não criado em produção. */
  KIT_ORIGEM_EXTERNALID_FIELD?: string;
  /** #8543 (EMQ): nomes dos custom fields Kit onde gravar os sinais de match
   * do cadastro (IP, user agent, `_fbp`) pro `SubscriptionConfirmed` reusar —
   * chaves `origem_client_ip`/`origem_user_agent`/`origem_fbp`
   * (`KIT_CLIENT_IP_FIELD_NAME` e vizinhos). Ausente = não grava (mesmo
   * degrade gracioso dos `KIT_ORIGEM_*` acima). Só grava o que
   * `selectPersistableMatchSignals` (meta-capi.ts) deixa passar. */
  KIT_ORIGEM_CLIENTIP_FIELD?: string;
  KIT_ORIGEM_USERAGENT_FIELD?: string;
  KIT_ORIGEM_FBP_FIELD?: string;
  /** #6340 — ID do form do Kit usado pro double opt-in (`vincularKitDoiForm`,
   * `subscribe.ts`): vincular o subscriber recém-criado a este form dispara
   * o e-mail de confirmação "Important: confirm your subscription" quando o
   * form tem "Send confirmation email" ligado no dashboard do Kit (ação
   * OPERACIONAL, fora do alcance deste repo — mesmo form usado pela
   * atribuição do #6318, ver rationale completo na docstring de
   * `subscribeToKit`). Só consultado quando `DOUBLE_OPT_IN_FLAG` está
   * ativo pra este worker (`scripts/lib/shared/kit-doi.ts`). Ausente → subscriber
   * ainda é criado `inactive`, mas nenhum e-mail de confirmação é
   * disparado por este caminho — fail-soft, nunca bloqueia a criação. */
  KIT_DOI_FORM_ID?: string;
  /** #6508 — ID da sequence de boas-vindas do Kit (sequence `Boas-vindas`,
   * id `2876508`, criada 28/08/2026). Usado em `subscribeToKit`
   * (`subscribe.ts`) pra adicionar o subscriber criado via API direta
   * (`POST /v4/subscribers`, worker `poll`) à sequence — quem passa pelo
   * FORM `9839463` já entra automaticamente via Automation Rule do Kit
   * (rule id `5578342`, trigger "Subscribes to a form" → action
   * "Subscribe to an email sequence"), mas o worker `poll` cria
   * subscriber SEM passar pelo form, então precisa do vínculo explícito
   * aqui. Best-effort: nunca falha a assinatura, só loga — mesmo padrão
   * de `vincularKitDoiForm`. Ausente → cadastro entra na sequence só
   * se passar pelo form (comportamento atual), sem erro. */
  KIT_WELCOME_SEQUENCE_ID?: string;
  /** #3996: secret PRÓPRIO do worker `poll` pra API transacional da Brevo
   * (`POST /v3/smtp/email`, ver magic-link.ts `sendMagicLinkEmail`) — usado
   * pelo e-mail de confirmação de merge cross-device do jogo `web`.
   * SEPARADO de `BREVO_CLARICE_API_KEY` (env dos scripts Node, processo
   * diferente) — o editor pode configurar com o MESMO valor (mesma conta
   * Brevo), desde que a key tenha permissão de "transactional emails" (não
   * verificável a partir deste ambiente de desenvolvimento). OPCIONAL — sem
   * ela, `sendMagicLinkEmail` retorna `not_configured` e o merge fica
   * pendente indefinidamente até o secret ser configurado (fail-closed do
   * lado do merge — nunca mergeia sem confirmação). Ver SECRETS.md. */
  BREVO_API_KEY?: string;
  /** #3996: e-mail remetente do e-mail de confirmação (precisa ser um
   * domínio/e-mail verificado na conta Brevo). OPCIONAL — ausente também
   * produz `not_configured` (mesmo guard de BREVO_API_KEY acima). */
  BREVO_SENDER_EMAIL?: string;
  /** #3996: nome de exibição do remetente. OPCIONAL — default "diar.ia.br — É
   * IA?" quando ausente (ver sendMagicLinkEmail). */
  BREVO_SENDER_NAME?: string;
  /** #3116: origin da request atual (`request.headers.get("Origin")`),
   * extraído 1x no entrypoint `fetch()` e propagado via spread de `env` (e
   * `brandedEnv`, que também espalha `env`) por toda a árvore de handlers que
   * termina em `corsHeaders()`/`json()` sem precisar re-threadear `request`
   * por cada assinatura (handleVote, handleStats, handleAdminCorrect, etc.).
   * Runtime-only — nunca setado por `wrangler secret`/vars; opcional pra não
   * quebrar fixtures de teste existentes que constroem `Env` sem esse campo
   * (nesse caso corsHeaders() trata como request sem Origin). */
  _requestOrigin?: string | null;
  /** #4054: KV do sync de assinantes ATIVOS da diar.ia.br (mesma população de
   * `CURSOS_SUBSCRIBERS`, #4052 — chave `subscriber:{sha256(email)}`, ver
   * `scripts/lib/shared/subscriber-verify.ts`). Verificação PRIMÁRIA de "?jogar=" quem chegou por
   * fora já é assinante" (`web-gate.ts`, `checkWebSubscriber`). OPCIONAL — sem
   * este binding, `checkWebSubscriber` cai direto no fallback Beehiiv
   * (`BEEHIIV_API_KEY`/`BEEHIIV_PUBLICATION_ID`) ou, sem os dois, trata todo
   * mundo como "não verificado" (nunca lança, nunca bloqueia o cadastro
   * inline). Criar via `wrangler kv namespace create SUBSCRIBERS_KV` — mesmo
   * sync (`scripts/sync-cursos-subscribers-kv.ts`) pode popular os dois KVs
   * (rodar 2x com bindings diferentes, ou apontar os dois workers pro MESMO
   * namespace id — a população é idêntica, "assinante ativo da diar.ia.br" não
   * depende de qual worker está perguntando). */
  SUBSCRIBERS_KV?: KVNamespace;
  /** #4054: assina/verifica o cookie de sessão do caminho `/jogar` (brand
   * `web`), mesmo primitivo de `workers/cursos` (#4052, ver
   * `scripts/lib/shared/session-cookie.ts`). OPCIONAL SÓ pra não quebrar fixtures de teste
   * que não testam o gate — em produção, sem este secret, `/jogar/gate/verify`
   * e `/jogar/gate/subscribe` NUNCA emitem sessão (nenhum cookie sai sem
   * segredo pra assiná-lo). Configurar via `wrangler secret put
   * COOKIE_HMAC_SECRET` (gerar: `openssl rand -hex 32`) — pode reusar o MESMO
   * valor do secret homônimo em `workers/cursos`, são worker/domínio
   * diferentes, a chave só precisa ser secreta, não compartilhada por design. */
  COOKIE_HMAC_SECRET?: string;
  /** #5504: Meta Conversions API — system user token com permissão no
   * dataset `1285191740325112` (`META_CAPI_DEFAULT_DATASET_ID`,
   * `scripts/lib/shared/meta-capi.ts`). OPCIONAL — sem este secret,
   * `sendCompleteRegistrationEvent` retorna `not_configured` e NÃO envia
   * nada (fail-soft, nunca bloqueia o cadastro em si). Configurar via
   * `wrangler secret put META_CAPI_ACCESS_TOKEN` quando o editor gerar o
   * token no Events Manager — mesmo padrão de "armamento pendente" já
   * usado pros outros secrets deste arquivo. */
  META_CAPI_ACCESS_TOKEN?: string;
}

// ── Brand namespacing (#1905) ─────────────────────────────────────────────────

/**
 * #1905: embrulha `env.POLL` prefixando TODA chave com `prefix` (ex: `clarice:`).
 * Prefix vazio (diaria) retorna o KV original — chaves legadas 100% intactas.
 *
 * `list()` injeta o prefixo na query E o stripa dos `name`s retornados — assim
 * a lógica dos handlers (que faz `key.replace(localPrefix, "")` e
 * `env.POLL.get(key)` com o name listado) continua byte-idêntica, sem precisar
 * conhecer o brand. Threading do brand fica isolado à camada de acesso ao KV.
 */
export function brandedNamespace(kv: KVNamespace, prefix: string): KVNamespace {
  if (!prefix) return kv;
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const wrapped = {
    get: (key: string, opts?: any) => kv.get(prefix + key, opts),
    getWithMetadata: (key: string, opts?: any) => kv.getWithMetadata(prefix + key, opts),
    put: (key: string, value: any, opts?: any) => kv.put(prefix + key, value, opts),
    delete: (key: string) => kv.delete(prefix + key),
    list: async (opts?: any) => {
      const res = await kv.list({ ...opts, prefix: prefix + (opts?.prefix ?? "") });
      return {
        ...res,
        keys: res.keys.map((k: any) => ({ ...k, name: k.name.slice(prefix.length) })),
      };
    },
  };
  /* eslint-enable @typescript-eslint/no-explicit-any */
  return wrapped as unknown as KVNamespace;
}

/** #1905: env com `POLL` embrulhado no namespace do brand. */
function brandedEnv(env: Env, brand: Brand): Env {
  return { ...env, POLL: brandedNamespace(env.POLL, brandKvPrefix(brand)) };
}

// ── HMAC helpers ─────────────────────────────────────────────────────────────

export async function hmacSign(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacVerify(secret: string, message: string, sig: string): Promise<boolean> {
  const expected = await hmacSign(secret, message);
  // Constant-time comparison
  if (expected.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

// ── CORS helper ───────────────────────────────────────────────────────────────

/**
 * #3116: `Access-Control-Allow-Origin` só aceita UM valor (ou `*`) pela spec de
 * CORS — ecoar `ALLOWED_ORIGINS` (`"https://diar.ia.br,https://diaria.beehiiv.com"`,
 * ver `wrangler.toml`) inteiro como string concatenada por vírgula produz um
 * header inválido; navegadores tratam isso como mismatch e bloqueiam a resposta,
 * quebrando CORS exatamente pras origens que deveria permitir.
 *
 * Fix: split de `ALLOWED_ORIGINS` por vírgula; se a `Origin` da request
 * (`env._requestOrigin`, ver `Env`) estiver na lista, ecoa SOMENTE ela + `Vary:
 * Origin` (evita que caches intermediários sirvam a resposta de uma origem
 * pra outra). Se não estiver (ou a request não mandar `Origin`), omite o
 * header por completo — nunca vaza a allowlist nem ecoa uma origem arbitrária.
 *
 * `ALLOWED_ORIGINS` vazio ou `"*"` preserva o comportamento anterior de
 * allow-all (não há allowlist real a validar contra Origin).
 */
export function corsHeaders(env: Env): Record<string, string> {
  const base = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  };

  const configured = (env.ALLOWED_ORIGINS ?? "").trim();
  if (configured === "" || configured === "*") {
    return { "Access-Control-Allow-Origin": "*", ...base };
  }

  const allowed = configured.split(",").map((o) => o.trim()).filter(Boolean);
  const origin = env._requestOrigin;
  if (origin && allowed.includes(origin)) {
    return { "Access-Control-Allow-Origin": origin, "Vary": "Origin", ...base };
  }

  return base;
}

export function json(data: unknown, status = 200, env?: Env): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...(env ? corsHeaders(env) : {}) },
  });
}

// ── Framing policy (#3521) ───────────────────────────────────────────────────

/**
 * #3521: cabeçalhos padrão de "nunca embutível" — aplicados a TODA resposta
 * do worker EXCETO `/embed` (que declara sua própria allowlist via CSP
 * `frame-ancestors`, ver `embed.ts`). Achado de self-review #2038 CORRIGIDO
 * (não só comentado, mesmo precedente #3117/#3120): introduzir o widget
 * embutível expôs que NENHUMA rota deste worker jamais restringiu framing —
 * `X-Frame-Options`/CSP `frame-ancestors` nunca foram emitidos por handler
 * nenhum, então TODA página (inclusive `/vote`, que executa uma escrita real
 * a partir de 1 clique) podia ser embutida por QUALQUER site terceiro sem
 * consentimento — vetor clássico de clickjacking. Ao introduzir o conceito
 * de política de framing (que não existia), o correto é fechar essa
 * exposição em tudo que NÃO pediu pra ser embutível, não só abrir a rota
 * nova.
 *
 * `X-Frame-Options: DENY` cobre browsers legados sem suporte a CSP
 * `frame-ancestors`; a diretiva CSP é a moderna e tem precedência quando
 * ambas presentes na mesma resposta. Mutação in-place de `response.headers`
 * é segura aqui — nenhuma resposta que chega neste ponto do `fetch()` foi
 * construída via `Response.redirect()`/`Response.error()` (guard
 * "immutable" nesses 2 construtores): o único `Response.redirect()` do
 * worker (301 de trailing-slash) retorna ANTES deste ponto; os demais
 * redirects internos (`/share`, `/quiz-share`, auto-heal de
 * `/leaderboard/{YYYY-MM}`) usam `new Response(null, {status, headers})` —
 * guard "response" (mutável), não "immutable".
 */
export function applyFrameDenyHeaders(response: Response): Response {
  response.headers.set("X-Frame-Options", "DENY");
  response.headers.set("Content-Security-Policy", "frame-ancestors 'none'");
  return response;
}

// ── Secrets guard (#1420) ─────────────────────────────────────────────────────

/**
 * #1420: declara quais secrets cada rota precisa (path + method tuple).
 * Quando uma rota sensível é chamada sem o secret correspondente, retorna
 * 503 com diagnóstico em vez de deixar o handler crashar com 500 + error
 * 1101 do Cloudflare (sem stack).
 *
 * Method-aware (não só path) pra evitar regressão de mensagem em método
 * errado — GET /admin/correct continua caindo no fallback 404, não 503.
 *
 * Rotas públicas (não listadas aqui) — `/img`, `/stats`, `/leaderboard*` —
 * continuam funcionando mesmo sem secrets.
 */
export function requiredSecretsForRoute(
  path: string,
  method: string,
): Array<"POLL_SECRET" | "ADMIN_SECRET"> {
  if (path === "/vote" && method === "GET") return ["POLL_SECRET"];
  if (path === "/set-name" && method === "POST") return ["POLL_SECRET"]; // #16370: GET só mostra o botão
  if (path === "/admin/correct" && method === "POST") return ["ADMIN_SECRET"];
  if (path === "/admin/eiameta" && method === "POST") return ["ADMIN_SECRET"]; // #3984
  if (path === "/admin/purge-score-do" && method === "POST") return ["ADMIN_SECRET"]; // #4474
  if (path === "/admin/stats-resync" && method === "POST") return ["ADMIN_SECRET"]; // #17331
  return [];
}

/**
 * #1420: retorna lista de secrets faltando pra atender (path, method). Vazio = OK.
 * Trata string vazia como missing (deploy esquecido de `wrangler secret put`
 * vs accidentalmente set como `""`).
 */
export function missingSecretsForRoute(env: Env, path: string, method: string): string[] {
  const normalizedPath = /^\/vote\/(?:\d{6}|\d{4}-\d{2})\/[AB]$/.test(path) ? "/vote" : path;
  const required = requiredSecretsForRoute(normalizedPath, method);
  return required.filter((name) => {
    const v = env[name];
    return typeof v !== "string" || v.length === 0;
  });
}

// #1083: helpers puros extraídos pra `./lib.ts` pra ficarem testáveis em
// Node sem mock do Worker runtime. Re-exportados aqui pra back-compat de
// consumers externos (se algum dia houver) e pra leitura linear do código.
import {
  formatEditionDate,
  htmlEscape,
  parseValidEditions,
  isValidEdition,
  isUnsubstitutedMergeTag,
  redirectTargetForTrailingSlash,
  classify403Reason,
  isValidVoteEditionFormat, // #3294 item 2: handleAdminCorrect também precisa validar a forma do edition
  isValidVoteEmailFormat, // #3294 item 3: handleSetName também precisa validar a forma do email
  safeParseKv, // #3298: parse seguro de JSON vindo do KV
  AAMMDD_RE, // #4157: handleAdminCorrect precisa distinguir AAMMDD de ciclo pro guard brand×formato
} from "./lib";
export { formatEditionDate, htmlEscape, parseValidEditions, isValidEdition, isUnsubstitutedMergeTag, redirectTargetForTrailingSlash, classify403Reason } from "./lib";

// ── /vote ─────────────────────────────────────────────────────────────────────

/**
 * #1805: TODA resposta do /vote sai com `Cache-Control: no-store` (+ Pragma).
 * Voto é estado mutável por-usuário e os erros transitórios são cacheáveis por
 * padrão (HTTP 410/403 — RFC 7231 §6.5.9). Sem o header, o navegador do leitor
 * cacheia o 410/403 pra URL exata do voto e re-clicar o MESMO link serve a
 * resposta stale — sem nem bater no worker (incident 260604). Centralizar aqui
 * garante que nenhum dos ramos (400/403/410/200) escape do no-store.
 */
export function voteHtmlResponse(html: string, status: number): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html;charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate",
      "Pragma": "no-cache",
    },
  });
}

export * from "./vote";
export * from "./leaderboard-routes";
import {
  handleVote,
  handleStats,
  handleEditions,
  adjustScoreCorrectOnly,
  adjustScoreByMonthCorrectOnly,
} from "./vote";
import {
  handleLeaderboard,
  handleLeaderboardTop1,
  handleLeaderboardByMonth,
  handleLeaderboardByMonthJson,
  handleLeaderboardByYear,
  handleLeaderboardArchive,
  handleArchiveVotePage,
  invalidateSnapshot,
  listAllKeys,
  archiveHref, // achado ao vivo 260801: botão "Jogar edições passadas" do /vote (clarice) linkava pro sistema errado
} from "./leaderboard-routes";
// #3516: página jogável standalone (EPIC #3514) — brand fixo "web", ver
// rationale completo no header de jogar.ts.
// #3519: handleJogarArchivePage — arquivo de pares passados, mesmo módulo.
// #3520: handleJogarQuizPage/handleQuizAnswer/handleQuizResult — quiz relâmpago.
// #3595: handleJogarSeqState — skip-and-credit da sequência (rework
// "Suspense" pós-#3589, ver header de jogar.ts).
import { handleJogarArchivePage, handleJogarPage, handleJogarQuizPage, handleJogarSeqState, handleQuizAnswer, handleQuizResult } from "./jogar";
// #3580: cadastro inline pós-jogo (POST /jogar/subscribe) — assina direto na
// Beehiiv sem sair da página. Ciclo index↔subscribe (subscribe importa `json`
// de index; index importa o handler de volta) é o mesmo padrão seguro já usado
// por vote.ts/jogar.ts — valores só usados em request-time.
// #4418: `subscribeToBeehiiv` também importado direto — `handleSetName`
// (abaixo) chama o mesmo mecanismo de assinatura quando a Caixa A/B da tela
// de resultado do voto (`/set-name?...&optin=on`) é submetida, mesmo padrão
// de UTM próprio (`VOTE_CLARICE_INLINE_UTM`, ./utm-registry) que o CTA
// inline antigo usava via `resolveSubscribeUtm("vote-clarice")`.
import { handleJogarSubscribe, subscribeViaConfiguredBackend, VOTE_CLARICE_SET_NAME_REFERRING_SITE, VOTE_CLARICE_SET_NAME_TOPO_REFERRING_SITE } from "./subscribe"; // #6291: função única, ramifica por SUBSCRIBE_BACKEND internamente
import { VOTE_CLARICE_INLINE_UTM } from "./utm-registry";
// #5167 item 7: destino do double opt-in (opt_in_redirect_url, ver docstring
// de confirmado.ts). #7737: a página real mudou pro apex (Worker `site`) —
// esta rota agora só devolve 301 pra lá, mas fica no ar (link já entregue
// em e-mails de confirmação).
import { handleConfirmadoRedirect } from "./confirmado";
// #4054: gate por rodada do caminho de fora — tela + verify + subscribe.
import { clearWebSessionCookieHeader, handleJogarGateSubscribe, handleJogarGateVerify, renderJogarGatePage } from "./web-gate";
// #3975: identidade por e-mail no leaderboard do brand web (POST
// /jogar/identify) — mesmo padrão de ciclo de import seguro de subscribe.ts
// acima (identify.ts importa `json`/`corsHeaders` de index; index importa o
// handler de volta), valores só usados em request-time.
import { handleJogarIdentify } from "./identify";
// #3996: confirmação de merge cross-device via link mágico (GET
// /confirm-merge) — Fase B do #3975. Mesmo padrão de ciclo de import seguro
// de identify.ts/subscribe.ts acima (magic-link.ts importa `identify.ts`
// pra reusar `performIdentifyMerge`; `identify.ts` importa magic-link.ts
// pra `hasOrphanHistory`/etc — ver rationale completo no header de
// magic-link.ts).
import { handleConfirmMerge, handleConfirmMergePage } from "./magic-link";
import { verifySetNameSig } from "./setname-sig"; // #16370
// #3521: widget embutível (iframe) pro EPIC #3514 — sites parceiros. Ver
// rationale completo no header de embed.ts.
import { handleEmbedPage } from "./embed";
// #3517: share card pós-jogo (OG image dinâmica) — motor de divulgação do
// EPIC #3514, construído sobre o slot `#jogar-result-slot` que o #3516 deixou
// reservado. Rationale completo no header de share.ts.
// #3520: decodeQuizShareToken/renderQuizShareCardSvg/renderQuizSharePageHtml —
// variante do motor de share pro score do quiz relâmpago (payload/rotas
// próprios, ver rationale no header de share.ts).
import {
  decodeQuizShareToken,
  decodeShareToken,
  renderQuizShareCardSvg,
  renderQuizSharePageHtml,
  renderShareCardBlock,
  renderShareCardSvg,
  renderSharePageHtml,
  shareButtonScript,
  type SharePayload,
} from "./share";

// ── /og/{token} + /share/{token} (#3517) ─────────────────────────────────────

/** `decodeURIComponent` do token do path; `null` em `%` malformado (`%`,
 * `%zz`, UTF-8 truncado), que antes lançava `URIError` e virava 500 (#14137).
 * Os callers tratam `null` como token inválido (404 na imagem, 302 na página). */
function safeDecodeToken(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch (err) {
    if (err instanceof URIError) return null;
    throw err;
  }
}

/** `GET /og/{token}` — imagem SVG determinística do card de resultado (ver
 * rationale sobre SVG-vs-PNG no header de share.ts). Token inválido/
 * adulterado → 404 (diferente de `/share`, que faz 302: aqui é um `<img src>`
 * embutido, um 404 de imagem é o comportamento HTTP correto). */
export async function handleOgImage(path: string, env: Env): Promise<Response> {
  const corsHeaders = { "Access-Control-Allow-Origin": "*" };
  const token = safeDecodeToken(path.slice("/og/".length));
  const payload = token === null ? null : await decodeShareToken(env.POLL_SECRET, token);
  if (token === null || !payload) return new Response("not found", { status: 404, headers: corsHeaders });
  return new Response(renderShareCardSvg(payload), {
    headers: {
      ...corsHeaders,
      "Content-Type": "image/svg+xml",
      // Conteúdo é função pura e determinística do payload assinado no token
      // — o MESMO token sempre produz a MESMA imagem, então immutable é seguro.
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

/** `GET /share/{token}` — página de destino que os unfurlers buscam ao
 * expandir o link compartilhado (meta tags OG/Twitter, agora com og:image
 * populado — ver #3106 em lib.ts). Token inválido/adulterado → 302 pra
 * `/jogar` (nunca dead-end, ver rationale no header de share.ts). */
export async function handleSharePage(url: URL, path: string, env: Env): Promise<Response> {
  const token = safeDecodeToken(path.slice("/share/".length));
  const payload = token === null ? null : await decodeShareToken(env.POLL_SECRET, token);
  if (token === null || !payload) {
    return new Response(null, { status: 302, headers: { Location: "/jogar", "Cache-Control": "no-store" } });
  }
  const utmMedium = url.searchParams.get("utm_medium") ?? "link";
  return new Response(renderSharePageHtml({ token, payload, utmMedium }), {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "public, max-age=86400" },
  });
}

// ── /quiz-og/{token} + /quiz-share/{token} (#3520) ───────────────────────────
// Espelho estrutural de /og + /share acima, pro payload do quiz relâmpago
// (score/total em vez de edition/correct) — ver rationale de payload
// dedicado no header de share.ts.

/** `GET /quiz-og/{token}` — imagem SVG determinística do card de resultado do
 * quiz. Token inválido/adulterado → 404 (mesmo racional do `/og/{token}`). */
export async function handleQuizOgImage(path: string, env: Env): Promise<Response> {
  const corsHeaders = { "Access-Control-Allow-Origin": "*" };
  const token = safeDecodeToken(path.slice("/quiz-og/".length));
  const payload = token === null ? null : await decodeQuizShareToken(env.POLL_SECRET, token);
  if (token === null || !payload) return new Response("not found", { status: 404, headers: corsHeaders });
  return new Response(renderQuizShareCardSvg(payload), {
    headers: {
      ...corsHeaders,
      "Content-Type": "image/svg+xml",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

/** `GET /quiz-share/{token}` — página de destino dos unfurlers pro resultado
 * do quiz. Token inválido/adulterado → 302 pra `/jogar/quiz` (nunca
 * dead-end, mesmo racional do `/share/{token}`). */
export async function handleQuizSharePage(url: URL, path: string, env: Env): Promise<Response> {
  const token = safeDecodeToken(path.slice("/quiz-share/".length));
  const payload = token === null ? null : await decodeQuizShareToken(env.POLL_SECRET, token);
  if (token === null || !payload) {
    return new Response(null, { status: 302, headers: { Location: "/jogar/quiz", "Cache-Control": "no-store" } });
  }
  const utmMedium = url.searchParams.get("utm_medium") ?? "link";
  return new Response(renderQuizSharePageHtml({ token, payload, utmMedium }), {
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "public, max-age=86400" },
  });
}

// ── /admin/correct ────────────────────────────────────────────────────────────

// #4038: `rawEnv` — env CRU (sem prefixo de brand), usado SÓ pra gravar
// `correct:{edition}` (gabarito, fato compartilhado entre brands — mesmo
// racional de `rawEnv` em vote.ts, #3600). `env` (branded — o `bEnv` do
// router) continua usado pro backfill de scores (`vote:{edition}:*`,
// `score:*`), que É brand-scoped. Achado: antes desta correção, chamar
// `/admin/correct?brand=web` (mirror do close-poll.ts, #3516) gravava
// `web:correct:{edition}` em vez da chave crua compartilhada — nunca lida
// por handleVote/jogar.ts/leaderboard-routes.ts (todos leem `correct:*` via
// env cru). Mascarado em produção porque close-poll.ts sempre chama
// primeiro `/admin/correct` SEM `&brand=` (fecha a diária, grava a chave
// crua correta) antes do mirror — mas era uma escrita morta com risco real
// de virar bug ativo se esse fluxo mudasse (issue #4038, mesma classe do
// #3600/#4035).
async function handleAdminCorrect(url: URL, env: Env, brand: Brand = "diaria", rawEnv: Env = env): Promise<Response> {
  const edition = url.searchParams.get("edition");
  const answer = url.searchParams.get("answer")?.toUpperCase();
  const sig = url.searchParams.get("sig");

  if (!edition || !answer || !sig) return json({ error: "missing params" }, 400, env);
  // #3294 (item 2): handleAdminCorrect nunca validava a FORMA de `edition`
  // antes de usá-lo no prefix-scan `vote:{edition}:` (listAllKeys abaixo) e na
  // chave `correct:{edition}`. Severidade menor que o item 1 (`/stats`) — esta
  // rota exige HMAC válido (`hmacVerify` logo abaixo) — mas o sig cobre só
  // AUTENTICIDADE do request, não a FORMA do `edition` assinado; um operador
  // com acesso ao ADMIN_SECRET que cometesse um typo de `edition` malformado
  // ainda produziria uma chave KV fora do padrão esperado. Mesmo gate
  // `isValidVoteEditionFormat` de `handleVote`/`handleStats`, aplicado antes
  // de qualquer uso de `edition` em chave KV.
  if (!isValidVoteEditionFormat(edition)) return json({ error: "invalid edition format" }, 400, env);
  if (!["A", "B"].includes(answer)) return json({ error: "answer must be A or B" }, 400, env);

  // #3118 (item 8): brand incluído no material assinado — antes era só
  // `${edition}:${answer}`, tornando o sig replayable pra sempre E válido
  // CROSS-BRAND (um sig gerado pra brand=diaria também validava com
  // `?brand=clarice`, gravando o gabarito no namespace da Clarice). Impacto
  // baixo (rota só chamada pelo editor via close-poll.ts/publish-monthly.ts),
  // fix de 2 linhas: incluir `brand` na mensagem — aqui, em close-poll.ts e em
  // publish-monthly.ts (que também assina `/admin/correct`, sempre `brand=clarice`).
  const valid = await hmacVerify(env.ADMIN_SECRET, `${brand}:${edition}:${answer}`, sig);
  if (!valid) return json({ error: "invalid signature" }, 403, env);

  // #4157: guard de isolação brand×formato — o #4038 tornou a escrita de
  // `correct:{edition}` incondicionalmente crua (linha abaixo), o que era
  // correto pro bug QUE ele resolvia (ver rationale no header desta função),
  // mas removeu de quebra o isolamento que impedia o gabarito da mensal
  // (brand `clarice`, ciclo `YYMM-MM`) de sobrescrever o de uma edição
  // diária real quando alguém chama com o identificador legado AAMMDD do
  // ciclo mensal (ex: `--brand clarice --edition 260531`, forma que
  // `close-poll.ts` ainda aceita e documenta) — `correct:260531` É a chave
  // do gabarito da edição diária de 31/05, e o backfill de scores rodaria só
  // sobre `clarice:vote:260531:*`, deixando `vote:260531:*` (diária)
  // pontuado contra o gabarito errado sem nenhum sinal de erro.
  //
  // Guard vale SÓ pra ESCRITA aqui — nunca pra leitura de gabaritos legados
  // da Clarice já gravados sob AAMMDD em produção (`clarice:correct:260531`
  // existe e handleStats/handleVote continuam lendo essas chaves
  // normalmente; não tocamos leitura nenhuma). `isValidVoteEditionFormat`
  // acima já garantiu que `edition` é AAMMDD OU ciclo — aqui checamos a
  // COMBINAÇÃO brand×formato: AAMMDD com um brand anual (`leaderboardPeriod
  // === "year"`, hoje só `clarice`) é a combinação suspeita.
  if (AAMMDD_RE.test(edition) && BRAND_INFO[brand].leaderboardPeriod === "year") {
    return json({
      error: `edition "${edition}" está no formato diário (AAMMDD) mas brand "${brand}" é anual — use o formato de ciclo (YYMM-MM) pra não sobrescrever o gabarito de uma edição diária real`,
    }, 400, env);
  }

  // #4038: sempre via rawEnv — ver rationale no header da função.
  await rawEnv.POLL.put(`correct:${edition}`, answer);

  // Retroativamente atualizar scores dos votos já gravados.
  // #1345 followup: paginado via listAllKeys — em edição com >1000 votos,
  // sem cursor entries silenciosamente ficavam fora do backfill.
  // #2202: re-avalia TODAS as entradas (null, undefined, false E true) contra
  // o novo gabarito. O guard anterior `else if (vote.correct === true)` só
  // contava, nunca re-pontuava — quando gabarito muda A→B, quem escolheu A
  // (antes correct=true) ficava com score errado permanentemente.
  // Usa adjustScoreCorrectOnly (não updateScore) para NÃO re-incrementar total/streak.
  const prefix = `vote:${edition}:`;
  let updated = 0;
  let correctCount = 0;
  // #4563: reconciliação completa do agregado — total/voted_a/voted_b
  // recomputados do ZERO a partir dos registros vote:{edition}:* (fonte de
  // verdade), o mesmo tratamento que correctCount já recebia. Achado ao vivo
  // (ciclo Clarice 2607-08): o DO/KV total/voted_b podiam divergir por +1 dos
  // registros reais (increment "órfão" — updateStatsCounter roda ANTES de
  // POLL.put(voteKey) em vote.ts, uma interrupção entre as duas deixa o
  // agregado com um voto sem registro individual correspondente). Só
  // correct_count tinha esse caminho de auto-correção; agora os 4 campos têm.
  //
  // Trade-off aceito (achado do review fleet do #4614): `listAllKeys` lê o
  // KV, que é eventualmente consistente — um voto que acabou de incrementar
  // o DO (`handleIncrement`, vote.ts) mas cujo `POLL.put(voteKey)` ainda não
  // propagou (ou que chegou DEPOIS deste snapshot mas ANTES da chamada a
  // `/adjust-correct` abaixo) fica de fora desta contagem, e a reconciliação
  // vai sobrescrever o DO/KV pra baixo, "perdendo" esse voto até a PRÓXIMA
  // correção bem-sucedida (self-healing, mas não imediato). Isso troca o bug
  // original (drift nunca se autocorrige) por uma janela de subcontagem
  // MUITO mais estreita — só existe entre o snapshot deste loop e o retorno
  // desta função, tipicamente sub-segundo, e só se materializa se um voto
  // real coincidir exatamente com essa janela. `close-poll.ts` só chama
  // `/admin/correct` depois do envio, quando o volume de votos concorrentes
  // é baixo — não implementamos lock/serialização adicional contra o `/vote`
  // endpoint porque o custo (mais uma barreira de concorrência) não parece
  // justificado por esse risco residual; se isso incomodar na prática, o
  // log de delta abaixo é o sinal a observar.
  let totalFromVotes = 0;
  let votedAFromVotes = 0;
  let votedBFromVotes = 0;
  // #4614 (achado 2 do review fleet): registros com `choice` fora de A/B são
  // excluídos da reconciliação (ver comentário #4563 abaixo) mas isso
  // acontecia sem nenhum sinal — diferente do branch de parse-error logo
  // acima, que já loga. Conta quantos foram pulados por esse motivo e loga
  // 1x ao final do loop (se > 0) pra não perder o sinal silenciosamente caso
  // um bug futuro grave `choice` malformado em volume.
  let skippedInvalidChoice = 0;

  for await (const keyName of listAllKeys(env, prefix)) {
    const raw = await env.POLL.get(keyName);
    if (!raw) continue;
    // #3118 (item 4): guard por registro — replica o padrão try/catch+continue+log
    // que computeSnapshotEntries já usa (#1349 fix A). Sem isso, 1 voto corrompido
    // no meio do backfill lançava um JSON.parse não-capturado que abortava a rota
    // INTEIRA com 500 — deixando `correct:{edition}` já gravado (linha acima) mas
    // scores de votos AINDA NÃO PROCESSADOS no loop permanentemente desatualizados
    // (o admin não tem como saber que o backfill parou no meio).
    let vote: { choice?: string; correct?: boolean | null };
    try {
      vote = JSON.parse(raw);
    } catch (e) {
      console.error(JSON.stringify({ event: "admin_correct_backfill_parse_error", key: keyName, edition, error: String(e) }));
      continue;
    }
    // #4563: só conta pra reconciliação um registro com choice reconhecido —
    // um registro corrompido (JSON válido, choice fora de A/B) não deve
    // inflar total sem inflar voted_a+voted_b também (quebraria o invariante
    // total = voted_a + voted_b que o DO agora valida em /adjust-correct).
    if (vote.choice === "A" || vote.choice === "B") {
      totalFromVotes++;
      if (vote.choice === "A") votedAFromVotes++;
      else votedBFromVotes++;
    } else {
      skippedInvalidChoice++;
    }

    const prevCorrect = vote.correct ?? null;
    const newCorrect = vote.choice === answer;

    // Re-avalia sempre: cobre null→true, false→true, true→false, true→true.
    // Só escreve e conta updated_votes quando o valor realmente muda.
    const changed = prevCorrect !== newCorrect;
    if (changed) {
      await env.POLL.put(keyName, JSON.stringify({ ...vote, correct: newCorrect }));
      const email = keyName.replace(prefix, "");
      // #2202: adjustScoreCorrectOnly — ajusta apenas `correct`, NUNCA total/streak.
      // #4169: `brand` passado explicitamente — mantém o DO ScoreCounter (se
      // presente) sincronizado com a correção de gabarito, senão o cache do
      // DO ficaria stale e o PRÓXIMO voto incrementaria a partir da base
      // errada (ver rationale completo no header de score-counter.ts).
      await adjustScoreCorrectOnly(env, email, prevCorrect, newCorrect, brand);
      // #2206: adjustScoreByMonthCorrectOnly — espelha a bidirecionalidade no mensal.
      // Decrementa em true→false (antes era increment-only, causando acerto fantasma).
      await adjustScoreByMonthCorrectOnly(env, email, edition, prevCorrect, newCorrect, brand);
      updated++;
    }
    if (newCorrect) correctCount++;
  }

  if (skippedInvalidChoice > 0) {
    console.error(JSON.stringify({
      event: "admin_correct_backfill_invalid_choice",
      edition,
      skipped: skippedInvalidChoice,
    }));
  }

  // #1348: invalida snapshot do mês UMA vez após o loop — todos os votos acima
  // pertencem à mesma edição (mesmo monthSlug). N× invalidações dentro do loop
  // são no-op deletes; uma única após o loop economiza subrequests (escrito no
  // free tier; a conta hoje é Workers Paid, #12533).
  // (adjustScoreByMonthCorrectOnly não chama mais invalidateSnapshot internamente.)
  const monthSlugForEdition = editionToMonthSlug(edition);
  if (monthSlugForEdition !== null && updated > 0) {
    await invalidateSnapshot(env, monthSlugForEdition);
  }

  // Fix #2: atualizar correct_count no DO StatsCounter (fonte autoritativa do /stats)
  // ANTES de atualizar o KV espelho. Sem isso, /stats lê do DO e retorna o valor
  // stale pré-correção, mesmo após o admin definir o gabarito correto.
  //
  // Consistência DO×KV: DO é atualizado primeiro; falha do DO é logada mas não
  // bloqueia o update do KV espelho (melhor ter KV correto e DO stale do que nenhum).
  //
  // #4125 (item 2): a falha do DO aqui, sozinha, mascarava o correct_count
  // ERRADO pra sempre em /stats — `mergeStatsWithKvFallback` (stats-counter.ts)
  // só preferia o KV quando `total` divergia, e (até #4563) uma correção de
  // gabarito nunca mudava `total` (empate sempre devolvia o DO stale, sem
  // nenhum caminho de auto-correção). Fix: `stats-do-stale:{edition}` (branded
  // — mesmo espaço de `stats:{edition}`) marca explicitamente "DO
  // desatualizado aqui" quando a chamada falha, e é limpo quando uma correção
  // subsequente tem sucesso (self-healing). `fetchEditionStatsAndCorrect`
  // (vote.ts) lê essa flag e repassa pro merge, que hoje (#4563) usa o objeto
  // KV inteiro quando ela está setada — não só `correct_count` — porque desde
  // #4563 a correção TAMBÉM reconcilia `total`/`voted_a`/`voted_b`, então o
  // DO stale pode estar errado nesses 3 campos também, não só em
  // `correct_count` (ver `mergeStatsWithKvFallback`, stats-counter.ts). Ambas
  // as operações são fail-soft (nunca bloqueiam a resposta 200 do admin nem a
  // atualização do espelho KV logo abaixo).
  if (env.STATS_COUNTER) {
    const staleFlagKey = `stats-do-stale:${edition}`;
    try {
      const doId = env.STATS_COUNTER.idFromName(`${brand}:${edition}`);
      const doStub = env.STATS_COUNTER.get(doId);
      const doResp = await doStub.fetch("https://internal/adjust-correct", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // #4563: total/voted_a/voted_b viajam junto — reconciliação completa,
        // não só correct_count (ver rationale no header de AdjustCorrectPayload,
        // stats-counter.ts).
        body: JSON.stringify({
          correct_count: correctCount,
          total: totalFromVotes,
          voted_a: votedAFromVotes,
          voted_b: votedBFromVotes,
        }),
      });
      if (!doResp.ok) {
        console.error(JSON.stringify({ event: "stats_counter_adjust_correct_error", status: doResp.status, edition }));
        await env.POLL.put(staleFlagKey, "1").catch(() => {});
      } else {
        // Sucesso — limpa uma marca stale de uma correção ANTERIOR que
        // tivesse falhado (self-healing; delete de chave ausente é no-op).
        await env.POLL.delete(staleFlagKey).catch(() => {});
        await env.POLL.delete(`stats-do-pending:${edition}`).catch(() => {}); // #17331
      }
    } catch (e) {
      console.error(JSON.stringify({ event: "stats_counter_adjust_correct_error", edition, error: String(e) }));
      await env.POLL.put(staleFlagKey, "1").catch(() => {});
    }
  }

  // Atualizar counter agregado KV com o agregado reconciliado (espelho para compat)
  //
  // #4563: escreve os 4 campos (total/voted_a/voted_b/correct_count), não só
  // correct_count — o espelho anterior lia o `stats:{edition}` existente e só
  // sobrescrevia correct_count nele (preservando total/voted_a/voted_b como
  // estavam, mesmo quando esses 3 tinham divergido dos registros
  // vote:{edition}:* reais — a fonte de verdade, já integralmente recontada
  // no loop acima). O valor gravado agora é sempre o agregado RECONCILIADO
  // do zero (nunca um patch sobre o estado anterior) — a escrita em si não
  // depende mais do valor anterior, mas ainda o lemos abaixo, só pra fins de
  // AUDITORIA (achado do review fleet do #4614): sem isso, uma reconciliação
  // que reduz `total` (o "voto órfão perdido" documentado acima, ou —
  // teoricamente — a janela de corrida com um voto concorrente) fica
  // completamente invisível nos logs. `safeParseKv` também cobre o caso do
  // #3298 (espelho corrompido) — se `prevStats` vier null por parse-error, o
  // evento de erro correspondente já foi logado dentro dela.
  const prevStatsRaw = await env.POLL.get(`stats:${edition}`);
  const prevStats = safeParseKv<{ total?: number; [k: string]: unknown }>(prevStatsRaw, "admin_correct_stats_mirror_parse_error", edition);
  const reconciledStats: StatsCounterData = {
    total: totalFromVotes,
    voted_a: votedAFromVotes,
    voted_b: votedBFromVotes,
    correct_count: correctCount,
  };
  if (prevStats && typeof prevStats.total === "number" && prevStats.total > reconciledStats.total) {
    // Não é necessariamente um bug — pode ser o próprio "voto órfão"
    // documentado no header desta função sendo corrigido, o comportamento
    // ESPERADO. Mas se este evento aparecer com frequência/magnitude maior
    // que a de um voto órfão ocasional, é sinal de que a janela de corrida
    // documentada acima está se materializando na prática.
    console.warn(JSON.stringify({
      event: "admin_correct_stats_reconciled_total_shrank",
      edition,
      brand,
      prev_total: prevStats.total,
      new_total: reconciledStats.total,
    }));
  }
  // #4614 (achado 1 do review fleet, HIGH): antes do #4563 este write era
  // CONDICIONAL (só rodava se `stats:{edition}` já existisse) — agora roda
  // sempre, incondicional, e é a ÚLTIMA operação de `handleAdminCorrect`.
  // Toda outra escrita desta função (staleFlagKey acima, fetch da DO) está
  // em try/catch com log estruturado; esta não estava. Sem o guard, uma
  // falha transitória de KV (outage, quota) propagava como exceção não
  // tratada — um 500 cru sem o log estruturado do resto do arquivo, mesmo
  // depois de `correct:{edition}` já ter sido gravado com sucesso e a DO já
  // ter reconciliado. Fail-soft aqui: loga e retorna 200 de qualquer forma
  // (mesma filosofia do resto da função — `stats-do-stale:{edition}` já
  // cobre o caso do DO estar à frente do KV; se o mirror falhar também, o
  // próximo `/stats` cai no fallback normal, não trava a resposta ao admin).
  try {
    await env.POLL.put(`stats:${edition}`, JSON.stringify(reconciledStats));
  } catch (e) {
    console.error(JSON.stringify({
      event: "admin_correct_stats_mirror_write_error",
      edition,
      error: String(e),
    }));
  }

  return json({ ok: true, edition, answer, updated_votes: updated }, 200, env);
}

// ── /admin/eiameta ───────────────────────────────────────────────────────────

/**
 * #3984: descrição + crédito da imagem real do par "É IA?" — gravados em
 * `eiameta:{edition}`, chave COMPARTILHADA sem prefixo de brand (mesmo
 * racional de `correct:{edition}`: é um fato público sobre a edição, não
 * dado de brand). Chamado por `scripts/close-poll.ts` (best-effort,
 * fail-soft) logo depois de `/admin/correct` fechar o gabarito da diária, e
 * por `scripts/backfill-eia-meta.ts` (one-time, edições retroativas).
 *
 * JSON body (não query params como `/admin/correct`) — descrição é texto
 * livre potencialmente longo, mais robusto como body do que serializado em
 * querystring. `sig` viaja no MESMO body, HMAC sobre `eiameta:{edition}:
 * {description}:{credit}` (conteúdo INTEIRO assinado, não só edition — mesma
 * disciplina de integridade de `handleAdminCorrect`, #3118 item 8; espelhado
 * em `scripts/close-poll.ts` → `adminEiaMetaSig`).
 *
 * Anti-spoiler (item 3 da issue): NÃO escreve `correct:{edition}` nem
 * verifica sua existência aqui — a defesa em profundidade fica no lado da
 * LEITURA (`handleVote`/`handleVoteFastPath`, vote.ts, só repassam eiameta
 * pro cliente quando `correct:{edition}` já existe). Escrever eiameta ANTES
 * do gabarito fechar é inofensivo (nada lê essa chave até o gabarito abrir).
 */
async function handleAdminEiaMeta(request: Request, env: Env): Promise<Response> {
  let body: { edition?: unknown; description?: unknown; credit?: unknown; sig?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json body" }, 400, env);
  }
  const edition = typeof body.edition === "string" ? body.edition : "";
  const description = typeof body.description === "string" ? body.description : "";
  const credit = typeof body.credit === "string" ? body.credit : "";
  const sig = typeof body.sig === "string" ? body.sig : "";

  if (!edition || !sig || (!description && !credit)) {
    return json({ error: "missing params" }, 400, env);
  }
  if (!isValidVoteEditionFormat(edition)) {
    return json({ error: "invalid edition format" }, 400, env);
  }

  const valid = await hmacVerify(env.ADMIN_SECRET, `eiameta:${edition}:${description}:${credit}`, sig);
  if (!valid) return json({ error: "invalid signature" }, 403, env);

  await env.POLL.put(`eiameta:${edition}`, JSON.stringify({ description, credit }));

  return json({ ok: true, edition }, 200, env);
}

// ── /admin/purge-score-do ────────────────────────────────────────────────────

/**
 * #4474: apaga o storage interno do DO `ScoreCounter` de uma identidade —
 * nenhum endpoint deste worker jamais tocava esse storage; só o KV era
 * purgado por `scripts/purge-leaderboard.ts` (score, score-by-month, vote,
 * counted, seq). Sem isso, uma identidade purgada que vote de novo numa
 * edição do MESMO mês civil já purgado faz `handleUpdateMonth`
 * (score-counter.ts) ler o storage `seq:{monthSlug}` (nunca apagado) e
 * ressuscitar votos supostamente apagados de volta pro KV via
 * `updateScoreByMonth` (vote.ts) — ver rationale completo no header de
 * score-counter.ts, bloco "Purge".
 *
 * JSON body: { email, brand?, sig }. `brand` ausente/inválido cai em
 * "diaria" (mesmo default de `parseBrandParam`) — o sig é verificado contra
 * esse valor JÁ NORMALIZADO, então o caller (`purge-leaderboard.ts`) precisa
 * assinar com o MESMO brand normalizado que já resolveu do seu `--brand`.
 * `sig` assina `purge-score-do:{brand}:{email}` com `ADMIN_SECRET` (mesmo
 * padrão HMAC de `handleAdminEiaMeta` acima).
 *
 * `env.SCORE_COUNTER` ausente → 503 fail-soft (nunca lança) — mesmo padrão
 * de `missingSecretsForRoute`, mas aqui é um binding de infra, não um secret.
 * `doStub.fetch()` LANÇAR (timeout, DO indisponível) também é fail-soft →
 * 502 `score_counter_do_unreachable`, mesmo padrão dos `doStub.fetch()` de
 * `vote.ts` (self-review #4474).
 */
async function handleAdminPurgeScoreDo(request: Request, env: Env): Promise<Response> {
  let body: { email?: unknown; brand?: unknown; sig?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid json body" }, 400, env);
  }
  const email = typeof body.email === "string" ? body.email : "";
  const brand = parseBrandParam(typeof body.brand === "string" ? body.brand : null);
  const sig = typeof body.sig === "string" ? body.sig : "";

  if (!email || !sig) {
    return json({ error: "missing params" }, 400, env);
  }

  const valid = await hmacVerify(env.ADMIN_SECRET, `purge-score-do:${brand}:${email}`, sig);
  if (!valid) return json({ error: "invalid signature" }, 403, env);

  if (!env.SCORE_COUNTER) {
    return json({ ok: false, error: "SCORE_COUNTER binding indisponível" }, 503, env);
  }

  const doId = env.SCORE_COUNTER.idFromName(`${brand}:${email}`);
  const doStub = env.SCORE_COUNTER.get(doId);
  try {
    const doResp = await doStub.fetch("https://internal/purge", { method: "POST" });
    // #4477 (fleet review #4383, achado 2): o catch de parse antes descartava
    // o erro em silêncio (`.catch(() => ({}))`), o que fazia `doData.error`
    // ficar sempre ausente e o caller (`purgeScoreCounterDo`) cair no
    // fallback `HTTP ${status}` — contraditório quando doResp.status=200 mas
    // o corpo veio corrompido ("falhou (status 200)"). Agora loga (mesmo
    // padrão estruturado do catch abaixo) e devolve um `error` explícito.
    let doData: { ok?: boolean; purged?: boolean; error?: string };
    try {
      doData = (await doResp.json()) as { ok?: boolean; purged?: boolean };
    } catch (parseErr) {
      console.error(JSON.stringify({ event: "admin_purge_score_do_parse_error", brand, email_domain: email.split("@")[1] ?? "unknown", error: String(parseErr) }));
      doData = { ok: false, error: "do_response_parse_error" };
    }

    return json(
      { ok: doResp.ok && doData.ok === true, purged: doData.purged === true, ...(doData.error ? { error: doData.error } : {}) },
      doResp.status,
      env,
    );
  } catch (e) {
    // #4474 self-review: doStub.fetch() pode LANÇAR (timeout de rede, DO
    // indisponível), não só retornar !ok — mesmo padrão de todos os outros
    // doStub.fetch() em vote.ts (ex: score_counter_adjust_month_correct_error).
    // Sem este catch, a exceção propagava sem captura (sem catch-all top-level
    // neste worker) e o caller recebia erro genérico da Cloudflare em vez do
    // fail-soft { ok: false, error } que esta rota promete.
    console.error(JSON.stringify({ event: "admin_purge_score_do_error", brand, email_domain: email.split("@")[1] ?? "unknown", error: String(e) }));
    return json({ ok: false, error: "score_counter_do_unreachable" }, 502, env);
  }
}

// ── /admin/stats-resync ──────────────────────────────────────────────────────

/**
 * #17331: lê, desconta ou regrava o DO `StatsCounter` depois de uma remoção de
 * votos, e mantém o espelho KV (scripts/lib/stats-do-resync.ts). Body
 * `{ payload, sig }`: `sig` assina `stats-resync:{payload}` com `ADMIN_SECRET`.
 * Repetir o mesmo pedido é inofensivo: `subtract` tem `opId` e `set` exige o
 * estado anterior.
 */
async function handleAdminStatsResync(request: Request, env: Env): Promise<Response> {
  let payload = "";
  let sig = "";
  let req: Record<string, unknown>;
  try {
    const body = (await request.json()) as { payload?: unknown; sig?: unknown };
    payload = String(body.payload ?? "");
    sig = String(body.sig ?? "");
    req = (JSON.parse(payload) ?? {}) as Record<string, unknown>;
  } catch {
    return json({ error: "invalid json body" }, 400, env);
  }
  if (!sig || !(await hmacVerify(env.ADMIN_SECRET, `stats-resync:${payload}`, sig))) {
    return json({ error: "invalid signature" }, 403, env);
  }
  const edition = typeof req.edition === "string" ? req.edition : "";
  const brand = parseBrandParam(typeof req.brand === "string" ? req.brand : null);
  const action = req.action;
  if (!isValidVoteEditionFormat(edition) || (action !== "read" && action !== "subtract" && action !== "set")) {
    return json({ error: "invalid params" }, 400, env);
  }
  if (!env.STATS_COUNTER) {
    return json({ ok: false, error: "STATS_COUNTER binding indisponível" }, 503, env);
  }
  const kv = brandedEnv(env, brand).POLL;
  const statsKey = `stats:${edition}`;
  try {
    const doStub = env.STATS_COUNTER.get(env.STATS_COUNTER.idFromName(`${brand}:${edition}`));
    const post = (path: string, body: unknown) =>
      doStub.fetch(`https://internal/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    if (action === "read") {
      const res = await doStub.fetch("https://internal/raw", { method: "GET" });
      if (!res.ok) return json({ ok: false, error: "stats_counter_do_rejected" }, res.status, env);
      return json({ ok: true, stats: ((await res.json()) as { stats: StatsCounterData | null }).stats }, 200, env);
    }

    if (action === "subtract") {
      const delta = req.delta as StatsCounterData;
      const kvStats = safeParseKv<StatsCounterData>(await kv.get(statsKey), "admin_stats_resync_kv_parse_error", edition);
      const res = await post("subtract", { opId: req.opId, delta, kvBaseline: kvStats });
      if (!res.ok) return json({ ok: false, error: "stats_counter_do_rejected" }, res.status, env);
      const { stats, applied } = (await res.json()) as { stats: StatsCounterData | null; applied: boolean };
      // Com pendência antiga o DO ainda está inflado: desconta do KV em vez de espelhar o DO.
      const stale = await kv.get(`stats-do-stale:${edition}`);
      const mirror = stale ? (applied && kvStats ? subtractStats(kvStats, delta) : null) : stats;
      if (mirror) await kv.put(statsKey, JSON.stringify(mirror));
      return json({ ok: true }, 200, env);
    }

    const stats = (req.stats ?? {}) as StatsCounterData;
    const res = await post("adjust-correct", { ...stats, expected: req.expected ?? null });
    if (!res.ok) return json({ ok: false, error: "stats_counter_do_rejected" }, res.status, env);
    await kv.put(statsKey, JSON.stringify(((await res.json()) as { stats: StatsCounterData }).stats));
    await kv.delete(`stats-do-stale:${edition}`);
    await kv.delete(`stats-do-pending:${edition}`);
    return json({ ok: true }, 200, env);
  } catch (e) {
    console.error(JSON.stringify({ event: "admin_stats_resync_error", brand, edition, action, error: String(e) }));
    return json({ ok: false, error: "stats_resync_failed" }, 502, env);
  }
}

// ── Vote page HTML ────────────────────────────────────────────────────────────

/**
 * #1351: imagens A/B no resultado do vote. Quando o gabarito existe
 * (correct ∈ {true, false}), mostrar as duas imagens com label "🤖 IA" /
 * "📷 Real" + highlight da que o leitor clicou.
 */
export interface VoteResultImages {
  edition: string;
  aiSide: "A" | "B";
  clickedSide: "A" | "B";
}

export function votePageHtml(
  message: string,
  success: boolean,
  nicknameForm?: { email: string; sig: string } | null,
  resultImages?: VoteResultImages | null,
  leaderboardSlug?: string | null,
  brand: Brand = "diaria",
  /** #2113(a): cache-buster timestamp pro link "Ver leaderboard" logo após o voto.
   * Quando fornecido, apêndice `&v={cacheBusterTs}` só neste link — quebra o
   * cache do navegador que cacheou a página de leaderboard antes do voto.
   * Só passado por handleVote no resultado do voto (não afeta tráfego orgânico). */
  cacheBusterTs?: string | null,
  /** #3517 / #4065: card de compartilhamento pós-jogo. Passado por handleVote
   * pra TODOS os brands (antes só brand === "web" — premissa errada, ver
   * rationale no header de vote.ts / issue #4065). Renderizado como bloco
   * visível `#jogar-share-card` (progressive enhancement: funciona mesmo sem
   * JS, pra quem navega direto até /vote) — /jogar (jogar.ts) extrai o MESMO
   * bloco via DOMParser quando intercepta o voto via fetch, sem sair da
   * página. */
  shareCard?: { token: string; payload: SharePayload } | null,
  /** #3984: descrição + crédito da imagem real do par, lidos de
   * `eiameta:{edition}` (KV compartilhado, brand-independente) — só passado
   * por handleVote/handleVoteFastPath quando `correct !== null` E o Worker
   * tem `eiameta:{edition}` gravado (close-poll.ts, best-effort). Ausência é
   * o caso comum pra edições antigas sem backfill — o bloco simplesmente não
   * renderiza, nada quebra (fallback silencioso, ver rationale em vote.ts). */
  eiaMeta?: { description: string; credit: string } | null,
  /** #4418 §2b: "Caixa B" — oferta de assinatura pra quem já tem apelido
   * salvo mas ainda não confirmou o opt-in (brand clarice). Mutuamente
   * exclusivo com `nicknameForm` por construção do caller (vote.ts —
   * `resolveVoteIdentityBoxKind`): nunca os dois presentes na mesma chamada. */
  subscribeBox?: SubscribeBoxState | null,
  /** #4418 §2: mostra o checkbox de opt-in de newsletter dentro da Caixa A
   * (`nicknameForm`) — só quando o caller está montando a caixa em contexto
   * de SUCESSO pós-voto (brand clarice), nunca em retry de erro
   * (`handleSetName`, mais abaixo, nunca passa isto — #1774 preservado).
   * Default `false`: nenhum caller pré-#4418 passava isto. */
  offerNicknameSubscribe: boolean = false,
): string {
  // #1083: htmlEscape no email (user-controlled) previne XSS via attribute
  // break. Sig é hex HMAC controlado pelo Worker — escape por consistência.
  // #1353: prompt recorrente até subscriber definir nickname.
  // handleVote já chama votePageHtml com nicknameForm sempre que
  // !scoreObj?.nickname — então este form aparece em CADA vote até ser
  // preenchido. Texto explícito sobre consequência (aparecer como email
  // mascarado no leaderboard) incentiva preenchimento.
  // #3109/#4232: "mensal"/"anual" (BRAND_INFO.leaderboardPeriod) e o markup do
  // form em si agora vivem em renderNicknameFormHtml (lib.ts) — extraído pra
  // ser reusado por renderLeaderboardHtml (leaderboard-routes.ts, #4232).
  // #4418 §2/§2b: caixa fundida — Caixa B (subscribeBox) tem prioridade
  // sobre a Caixa A (nicknameForm) quando ambas seriam tecnicamente
  // aplicáveis (não deveria acontecer — mutuamente exclusivas por
  // construção — mas subscribeBox vence em caso de erro de chamador).
  // #12040 item 2: teste de ordem do pedido de cadastro (brand clarice) —
  // metade dos leitores vê a caixa logo depois da mensagem, antes das imagens.
  // Só quando a caixa pede cadastro (Caixa B, ou Caixa A com o checkbox de
  // opt-in); o form de retry do /set-name (offerNicknameSubscribe=false) e as
  // outras marcas ficam sempre "abaixo". Racional em resolveVoteSignupPlacement.
  const signupIdentity = subscribeBox ?? (nicknameForm && offerNicknameSubscribe ? nicknameForm : null);
  const signupPlacement: VoteSignupPlacement = signupIdentity
    ? resolveVoteSignupPlacement(signupIdentity.email, brand, true)
    : "abaixo";
  const identityBoxHtml = subscribeBox
    ? renderSubscribeBoxHtml(subscribeBox, brand, signupPlacement)
    : nicknameForm
    ? renderNicknameFormHtml(nicknameForm, brand, offerNicknameSubscribe, "vote", signupPlacement)
    : "";
  const identityBoxTopHtml = signupPlacement === "topo" ? identityBoxHtml : "";
  const identityBoxBottomHtml = signupPlacement === "topo" ? "" : identityBoxHtml;

  // #1351: HTML pra mostrar imagens A e B com labels + highlight da clicada
  const imagesHtml = renderResultImagesHtml(resultImages);

  // #3984: descrição + crédito da imagem real, quando disponíveis. Bloco tem
  // `id="jogar-eia-meta"` — jogar.ts (voteAndReveal/onChoice, sequência e par
  // único) extrai esse MESMO bloco via DOMParser quando intercepta o voto via
  // fetch, mesma técnica já usada pra `.result-images`/`#jogar-share-card`.
  const eiaMetaHtml = renderEiaMetaHtml(eiaMeta);

  // #3517 / #4065: card de compartilhamento (todos os brands desde #4065). O
  // script de wiring dos botões (Web Share API + fallback copiar-link) é
  // reusado literalmente do mesmo helper que /jogar usa pro bloco injetado
  // dinamicamente — ver rationale em share.ts.
  const shareCardHtml = shareCard
    ? `${renderShareCardBlock(shareCard.token, shareCard.payload, brand)}\n${shareButtonScript("#jogar-share-card")}`
    : "";

  // #2113(a): link do leaderboard com cache-buster quando vindo do resultado do voto.
  const leaderboardBase = leaderboardHref(brand, leaderboardSlug);
  const appendLeaderboardQueryParam = (href: string, key: string, rawValue: string): string =>
    `${href}${href.includes("?") ? "&" : "?"}${key}=${rawValue}`;
  // #2113(a) preservado: cacheBusterTs NUNCA passou por encodeURIComponent (o
  // timestamp ISO só tem `:`/`.`/`T`/`Z`/dígitos/hífen — travado byte-a-byte
  // pelos testes de test/poll-vote-cache-buster.test.ts). `email`/`sig`
  // (abaixo, #4232) SÃO encodados — carregam `@` e outros caracteres que
  // `:`/`.` não têm.
  let leaderboardLink = cacheBusterTs
    ? appendLeaderboardQueryParam(leaderboardBase, "v", cacheBusterTs)
    : leaderboardBase;
  // #4232: carrega email+sig assinados (mesmo par de `nicknameForm` — sig
  // HMAC de `setname:${email}`, ver #1078) no link "Ver leaderboard" SÓ
  // quando o leitor ainda não definiu nickname. `handleLeaderboardByMonth`/
  // `handleLeaderboardByYear` (leaderboard-routes.ts) verificam a sig e
  // renderizam o mesmo form ali — antes só existia na tela de resultado do
  // voto, obrigando o leitor a votar de novo pra ver o form (issue #4232).
  // #4232 (escopo): só brands com voto por e-mail assinado (diaria/clarice) —
  // brand "web" já resolve nickname via identidade local (`eia_web_identified_email`,
  // #3975) + form de identificação inline; não precisa (nem deveria) deste
  // mecanismo baseado em link assinado por e-mail.
  // #4418 §2c: `subscribeBox` também carrega email+sig do MESMO leitor
  // identificado — mesma lógica se aplica (self-highlight no leaderboard).
  const identity = nicknameForm ?? subscribeBox;
  if (identity && brand !== "web") {
    leaderboardLink = appendLeaderboardQueryParam(leaderboardLink, "email", encodeURIComponent(identity.email));
    leaderboardLink = appendLeaderboardQueryParam(leaderboardLink, "sig", encodeURIComponent(identity.sig));
  }

  // #3578 (correção do #3524, feedback do editor 260716): este botão só
  // aparece pra brand `clarice` (É IA? MENSAL — já podia voltar em edições
  // anteriores antes do #3524, continua). `diaria` foi removida do gate: a
  // diária só vota no par do dia, sem arquivo/jogar edições passadas — regra
  // de produto (#3578). Brand "web" (jogo standalone) já tem seu próprio
  // link de arquivo no rodapé de `/jogar/quiz` (jogar.ts
  // `renderJogarQuizPageHtml` — a sequência default de `/jogar`,
  // `renderJogarSequencePageHtml`, NÃO linka o arquivo desde #4030);
  // duplicar aqui seria redundante.
  // #4420: sai de dentro de `.footer-links` — vira bloco/botão próprio,
  // acima da linha de links (pedido do editor: "texto maior e com cara de
  // botão"). Copy inalterada ("Jogar edições passadas"), só o tratamento
  // visual muda.
  // Achado ao vivo 260801: até aqui o botão linkava pra `jogarArchiveHref()`
  // — a ponte cross-canal do #3524/EPIC #3514 pro arquivo do brand `web`
  // (`/jogar/arquivo`), sistema diferente do leaderboard/arquivo da própria
  // clarice. Pra quem vota como clarice, "edições passadas" deveria ser o
  // arquivo DA CLARICE (`/leaderboard/{year}/arquivo?brand=clarice`, mesmo
  // destino que o botão equivalente do leaderboard já usa via `archiveHref`,
  // leaderboard-routes.ts:1170) — não o arquivo do jogo standalone. `year`
  // é sempre o corrente (BRT) — este botão não está associado a uma edição
  // específica, é navegação geral pro arquivo. `archiveHref`/`withBrandQuery`
  // não carregam UTM (mesmo comportamento do botão irmão do leaderboard,
  // sem tracking próprio) — `jogarArchiveHref()` carregava
  // utm_source=newsletter/etc., perdido aqui de propósito (consistência com
  // o botão análogo), não por descuido.
  const archiveButtonHtml = brand === "clarice"
    ? `<p class="archive-cta"><a class="archive-btn" href="${archiveHref(brand, currentYearBrt(new Date()))}">Jogar edições passadas</a></p>`
    : "";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>É IA? | ${BRAND_INFO[brand].name}</title>
<style>
  /* #1936: design system canônico — papel + tinta + serif Georgia + sans Geist +
     acento teal, importados de ds-tokens.generated.ts (#3111 — antes hardcoded
     inline aqui). #3111 também removeu o @import do webfont Geist (Google
     Fonts): Cursos/Livros (as outras 2 páginas do mesmo DS) já não carregavam
     o arquivo da fonte — cai pra system sans nas 3 igual, sem 3ª origem
     externa/latência extra no worker de maior tráfego. */
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 560px; margin: 40px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  /* #4110: mesmo kicker+régua de leaderboard/arquivo (leaderboard-routes.ts) —
     /vote era a única página pública do worker sem esse shell mínimo de
     identidade de marca (achado do editor testando o fluxo de assinante,
     260727: "não tem cabeçalho nem rodapé", comparando com /jogar). */
  .kicker { font-family: ${DS_FONTS.sans}; font-size: 0.72rem; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: ${DS_COLORS.ink}; margin: 0 0 12px 0; }
  .msg { font-family: ${DS_FONTS.serif}; font-size: 1.5rem; line-height: 1.4; margin: 20px 0; letter-spacing: -0.01em; }
  a { color: ${DS_COLORS.ink}; text-decoration: underline; }
  .result-images { display: flex; gap: 12px; margin: 24px 0; justify-content: center; flex-wrap: wrap; }
  .result-image { box-sizing: border-box; flex: 1 1 240px; max-width: 260px; padding: 8px; border: 2px solid transparent; border-radius: 8px; background: ${DS_COLORS.paper}; }
  /* #1894: accent verde da marca (--brand-bright) — sinal da imagem clicada. */
  .result-image.clicked { border-color: ${DS_COLORS.brand}; box-shadow: 0 0 0 2px rgba(0,160,160,.28); }
  .result-image img { width: 100%; height: auto; aspect-ratio: 16 / 9; border-radius: 6px; display: block; }
  /* #3113 item 6: cinzas via opacity sobre ink aboliram — texto secundário é
     SEMPRE ink sólido, hierarquia vem de tamanho/peso (DS canônico). */
  .result-image .label { font-family: ${DS_FONTS.sans}; font-size: 0.95rem; margin-top: 8px; color: ${DS_COLORS.ink}; font-weight: 600; }
  /* #3110: fundo ink em vez de teal — teal+onInk dava
     ~3:1 de contraste (abaixo de AA 4.5:1); ink+onInk dá ~15:1. Teal é SÓ
     texto no design system (design-tokens.ts) — botões/badges cheios usam ink. */
  .result-image .you { display: inline-block; padding: 2px 8px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border-radius: 4px; font-size: 0.75rem; font-weight: 700; margin-left: 6px; }
  /* #3984: descrição + crédito da foto real, exibidos na revelação. */
  .eia-meta { margin: 16px auto; max-width: 420px; font-family: ${DS_FONTS.sans}; }
  .eia-meta-description { font-size: 0.95rem; margin: 0 0 6px 0; line-height: 1.5; }
  .eia-meta-credit { font-size: 0.82rem; margin: 0; color: ${DS_COLORS.ink}; }
  /* #3517: card de compartilhamento pós-jogo — mesmo padrão visual de
     .nick-box (fundo paperAlt, cantos arredondados). */
  .share-card { margin: 24px auto; padding: 18px 20px; background: ${DS_COLORS.paperAlt}; border-radius: 8px; max-width: 420px; }
  .share-text { font-family: ${DS_FONTS.serif}; font-size: 1.05rem; margin: 0 0 14px 0; line-height: 1.4; }
  .share-actions { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
  .share-actions button { padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
${renderNicknameFormStyles()}
  .footer-links { font-size: 0.95rem; }
  .footer-links a { display: inline-block; padding: 6px 4px; }
  /* #1675: tráfego majoritariamente mobile. Abaixo de 480px: menos margem topo,
     form empilhado, botão full-width, tap targets ~44px. */
  /* #1779: tráfego majoritariamente mobile. Breakpoint 600px cobre celulares
     grandes/landscape também. Aqui AMPLIAMOS texto/elementos (a queixa do editor
     era "miúdo") — antes o #1675 encolhia .msg (de 1.3 para 1.15), contraproducente. */
  @media (max-width: 600px) {
    body { margin: 24px auto; padding: 0 16px; font-size: 18px; }
    .msg { font-size: 1.5rem; }
    /* Empilha A/B full-width: imagens GRANDES e legíveis em vez de 2-up minúsculo. */
    .result-image { flex-basis: 100%; max-width: 100%; }
    .result-image .label { font-size: 1.05rem; }
    .footer-links { font-size: 1.05rem; }
    .footer-links a { padding: 12px 10px; }
    .share-card { max-width: 100%; padding: 20px 18px; }
    .share-actions { flex-direction: column; }
    .share-actions button { width: 100%; padding: 14px 16px; font-size: 1.05rem; }
  }
${renderLightboxStyles()}
${renderArchiveButtonStyles()}
${renderBrandShellStyles()}
</style>
</head>
<body>
<p class="kicker">É IA?</p>
<hr class="rule">
<p class="msg">${htmlEscape(message)}</p>
${identityBoxTopHtml}
${imagesHtml}
${eiaMetaHtml}
${identityBoxBottomHtml}
${shareCardHtml}
${archiveButtonHtml}
<p class="footer-links"><a href="${htmlEscape(buildBrandSiteUrl(brand, "vote-voltar", "eia-vote-voltar"))}">Voltar para a ${BRAND_INFO[brand].name}</a> &nbsp;|&nbsp; <a href="${leaderboardLink}">Ver ranking</a></p>
${renderLightboxMarkup()}
${lightboxScript()}
${renderBrandFooter(brand)}
</body>
</html>`;
}

/**
 * Pure (#1351): renderiza HTML das imagens A e B com labels e highlight da
 * clicada. Retorna "" quando `resultImages` é null/undefined (sem gabarito).
 *
 * Image URL pattern: poll.diaria.workers.dev/img/img-{AAMMDD}-01-eia-{A|B}.jpg
 * — mesma URL servida pelo handler /img que o newsletter HTML usa.
 *
 * Exportado pra teste.
 */
export function renderResultImagesHtml(resultImages: VoteResultImages | null | undefined): string {
  if (!resultImages) return "";
  const { edition, aiSide, clickedSide } = resultImages;
  const renderSide = (side: "A" | "B"): string => {
    const isAi = side === aiSide;
    const isClicked = side === clickedSide;
    const label = isAi ? "🤖 Gerada por IA" : "📷 Foto real";
    // #3113 (item 7): alt genérico ("Imagem A/B") só faz sentido no PRÉ-voto
    // (anti-gaming — não revelar a resposta antes do clique). Aqui é o
    // RESULTADO pós-voto, onde o label visível já revela qual é qual — um
    // leitor de tela com alt genérico perde essa informação por completo.
    // Sem emoji no alt (o emoji já é decorativo/visual só no `.label`) —
    // texto puro é o que um leitor de tela precisa.
    const altText = isAi ? "Gerada por IA" : "Foto real";
    const youBadge = isClicked
      ? `<span class="you">Você clicou</span>`
      : "";
    // #3118 (item 9): htmlEscape no edition interpolado — defesa em
    // profundidade (não explorável hoje: só chega aqui quando `correct:{edition}`
    // existe no KV, chave só criada pelo admin via /admin/correct — mas era o
    // único ponto do arquivo que fugia do padrão htmlEscape-em-tudo).
    const imgUrl = `/img/img-${htmlEscape(edition)}-01-eia-${side}.jpg`;
    return `<div class="result-image${isClicked ? " clicked" : ""}">
  <img src="${imgUrl}" width="800" height="450" alt="${altText}" loading="lazy">
  <div class="label">${label}${youBadge}</div>
</div>`;
  };
  return `<div class="result-images">
${renderSide("A")}
${renderSide("B")}
</div>`;
}

/**
 * Pure (#3984): HTML da descrição + crédito da imagem REAL do par, exibido
 * na revelação (junto com `.result-images`). Crédito é sempre da foto real —
 * a imagem gerada por IA não tem fotógrafo (nota do editor na issue).
 * `null`/campos ambos vazios → "" (fallback silencioso — edições sem
 * backfill de #3984 continuam revelando normalmente, só sem este bloco).
 */
export function renderEiaMetaHtml(eiaMeta: { description: string; credit: string } | null | undefined): string {
  if (!eiaMeta) return "";
  const { description } = eiaMeta;
  // #4258 item 2: "Own work" cru (edições antigas, gravado no KV antes do fix
  // na origem — scripts/eia-compose.ts) não é crédito nenhum pro leitor.
  // Defensivo aqui pra suprimir independente de quando a edição foi composta.
  const credit = isOwnWorkOnlyCredit(eiaMeta.credit) ? "" : eiaMeta.credit;
  if (!description && !credit) return "";
  const descriptionHtml = description ? `<p class="eia-meta-description">${htmlEscape(description)}</p>` : "";
  const creditHtml = credit ? `<p class="eia-meta-credit">${htmlEscape(credit)}</p>` : "";
  return `<div class="eia-meta" id="jogar-eia-meta">
${descriptionHtml}
${creditHtml}
</div>`;
}

// ── /set-name — leitor escolhe nickname pra leaderboard (#1078) ─────────────

/** #16370: resposta do GET `/set-name`: repete os parâmetros num POST. */
export function renderSetNameButtonPage(url: URL): Response {
  const name = url.searchParams.get("name")?.trim().slice(0, 40) ?? "";
  if (!url.searchParams.get("email") || !url.searchParams.get("sig") || !name) {
    return new Response(votePageHtml("Link inválido — parâmetros ausentes.", false, null, null, null, parseBrandParam(url.searchParams.get("brand"))), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }
  return renderPostButtonPage({
    title: "É IA? — salvar apelido",
    message: `Salvar o apelido ${name} no ranking?`,
    action: "/set-name",
    hidden: [...url.searchParams],
    button: "Salvar apelido",
  });
}

export async function handleSetName(url: URL, env: Env, brand: Brand = "diaria", request?: Request): Promise<Response> {
  const email = url.searchParams.get("email")?.toLowerCase().trim();
  const name = url.searchParams.get("name")?.trim();
  const sig = url.searchParams.get("sig");

  if (!email || !name || !sig) {
    return new Response(votePageHtml("Link inválido — parâmetros ausentes.", false, null, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  // #3294 (item 3): `email` vira componente das chaves KV `score:{email}`,
  // `nickname:{normalizado}` e do prefixo `score-by-month:*:{email}` escaneado
  // por propagateNicknameByMonth — mas nunca passava por isValidVoteEmailFormat
  // aqui (só em handleVote). Hoje só "seguro por raciocínio transitivo" (o sig
  // HMAC vem de `setname:${email}` gerado por handleVote/buildAlreadyVotedResponse,
  // que só constroem esse sig para um email que JÁ passou pelo gate — mas nada
  // impede um `email` malformado com sig válido pra ELE MESMO chegar direto via
  // URL manual). Defesa em profundidade — mesmo gate usado no `/vote`.
  if (!isValidVoteEmailFormat(email)) {
    return new Response(votePageHtml("Link inválido — parâmetros ausentes.", false, null, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  // #16370: assinatura amarrada a marca e validade, com janela para o formato
  // antigo (ver setname-sig.ts).
  const sigLevel = await verifySetNameSig(env.POLL_SECRET, brand, email, sig);
  if (!sigLevel) {
    return new Response(votePageHtml("Link inválido ou expirado.", false, null, null, null, brand), {
      status: 403, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  // Sanitize name: max 40 chars, strip HTML
  const cleanName = name.slice(0, 40).replace(/[<>]/g, "");
  if (!cleanName) {
    return new Response(votePageHtml("Nome vazio — tente novamente.", false, null, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  // Form de re-tentativa: o sig recebido já passou no hmacVerify acima, então
  // pode ser reusado pra re-renderizar o input e o leitor corrigir o apelido
  // sem voltar pro email (#1758 review #1774 — senão rejeição vira beco sem saída).
  const retryForm = { email, sig };

  // #1758: rejeita apelido vazio-de-conteúdo (emoji-only) ou na blacklist ("eu").
  const validationError = validateNickname(cleanName);
  if (validationError) {
    return new Response(votePageHtml(validationError, false, retryForm, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  const scoreKey = `score:${email}`;
  const raw = await env.POLL.get(scoreKey);
  if (!raw) {
    return new Response(votePageHtml("Vote primeiro antes de definir nickname.", false, null, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }

  // #1758/#3117: sem apelidos duplicados — outro email já usando o mesmo
  // apelido (comparação normalizada, case/acento-insensitive) → rejeita.
  // Dedup via índice `nickname:{normalizado}` → email (1 get), NÃO mais um
  // scan de score:* (era O(N) sobre todo votante all-time — já ~60+ hoje,
  // na zona de estouro do teto de 50 subrequests/request do Workers free
  // plan, o plano da conta na época; ver #3117 — hoje Workers Paid, #12533).
  // O índice precisa ser populado 1x via
  // scripts/migrate-nickname-index.ts antes deste código ir ao ar — sem
  // isso o dedup fica cego pros nicknames já existentes (índice vazio).
  const targetNorm = normalizeNickname(cleanName);
  const indexKey = `nickname:${targetNorm}`;
  const existingOwner = await env.POLL.get(indexKey);
  if (existingOwner && existingOwner !== email) {
    return new Response(
      votePageHtml("Esse apelido já está em uso. Escolha outro.", false, retryForm, null, null, brand),
      { status: 409, headers: { "Content-Type": "text/html;charset=utf-8" } },
    );
  }

  // #3298: score:{email} corrompido lançava aqui um JSON.parse desguardado —
  // 500 pro leitor que só está tentando salvar o nickname (voto original já
  // registrado com sucesso; só o campo nickname ficaria inacessível).
  const score = safeParseKv<{ nickname?: string | null; optin?: boolean; [k: string]: unknown }>(raw, "set_name_score_parse_error", email);
  if (!score) {
    return new Response(votePageHtml("Algo deu errado — tente votar novamente.", false, null, null, null, brand), {
      status: 400, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }
  const oldNickname: string | null | undefined = score.nickname;
  // #16370: sem prova de identidade só se define o primeiro apelido; um
  // existente fica como está (o mesmo apelido é aceito, para o opt-in).
  if (sigLevel !== "proven" && oldNickname && normalizeNickname(oldNickname) !== targetNorm) {
    return new Response(votePageHtml("Este e-mail já tem um apelido no ranking.", false, null, null, null, brand), {
      status: 403, headers: { "Content-Type": "text/html;charset=utf-8" }
    });
  }
  score.nickname = cleanName;

  // #4438 (fleet review oficial, achado 1 — silent-failure-hunter): o apelido
  // é persistido AQUI, ANTES de qualquer tentativa de cadastro na Beehiiv —
  // nunca depois. Antes deste fix, o `env.POLL.put(scoreKey, ...)` só
  // acontecia DEPOIS do bloco de opt-in logo abaixo; um HANG (não só um erro)
  // na chamada `subscribeToBeehiiv` — sem timeout algum no fetch antes deste
  // fix, ver SUBSCRIBE_FETCH_TIMEOUT_MS em subscribe.ts — deixava o `await`
  // preso indefinidamente DENTRO desta função, e o apelido nunca chegava a
  // ser gravado: violação direta do requisito da issue #4418 ("o apelido
  // nunca se perde por causa do cadastro"). Persistir aqui garante que a
  // gravação do apelido nunca depende do resultado/tempo da chamada Beehiiv;
  // o opt-in bem-sucedido faz um 2º `put` mais abaixo, só acrescentando
  // `optin: true` ao mesmo objeto já salvo.
  await env.POLL.put(scoreKey, JSON.stringify(score));

  // #4418 (§2/§2b/§2c): opt-in de newsletter (checkbox da Caixa A ou botão
  // primário da Caixa B) — SÓ brand clarice (diaria já é assinante, web não
  // oferece isto aqui). Cadastro é fail-soft: falha (ou timeout, #4438) da
  // Beehiiv NUNCA derruba o salvamento do apelido — já persistido acima,
  // antes deste bloco sequer começar — só fica sem marcar `score.optin`, o
  // que reoferece a Caixa B no PRÓXIMO voto (decisão do editor: "reoferecer
  // cadastro pra quem já assina é aceitável" — o inverso, declarar sucesso
  // sem ter assinado de fato, não é). `signupOutcome` alimenta a faixa de
  // confirmação no leaderboard (resolveSetNameConfirmationBanner, lib.ts —
  // consumida por leaderboard-routes.ts).
  // #8548: só a assinatura `proven` prova a posse do e-mail. A `first` sai no
  // HTML do voto para qualquer e-mail digitado, então segue o país do request e
  // o bloqueio de robô (#16560), como os outros formulários.
  const signupCountryCode = sigLevel === "proven" ? PROVEN_EMAIL_COUNTRY : request ? signupCountry(request) : "";
  const blockedBot = sigLevel !== "proven" && !!request && isBotSignup(request);
  const optinMarked = brand === "clarice" && url.searchParams.get("optin") === "on";
  const optinRequested = optinMarked && !blockedBot;
  let signupOutcome: "subscribed" | "failed" | null = null;
  // #16560: barrado não vira silêncio; pessoa real vê a faixa de falha.
  if (optinMarked && blockedBot) {
    console.log(JSON.stringify({ event: "signup_blocked_bot", country: signupCountry(request!) }));
    signupOutcome = "failed";
  }
  if (optinRequested) {
    try {
      // #4530 Parte B: `referringSite` PRÓPRIO — este é a caixa clarice do
      // `/set-name` (tela de resultado do voto), distinto de qualquer outro
      // call site que compartilhe o mesmo `VOTE_CLARICE_INLINE_UTM`.
      // #12040: o braço "topo" do teste de ordem grava referringSite próprio.
      // Só o valor exato "topo" conta; qualquer outra coisa é controle.
      const placement: VoteSignupPlacement = url.searchParams.get(VOTE_SIGNUP_PLACEMENT_PARAM) === "topo" ? "topo" : "abaixo";
      const referringSite = placement === "topo" ? VOTE_CLARICE_SET_NAME_TOPO_REFERRING_SITE : VOTE_CLARICE_SET_NAME_REFERRING_SITE;
      const utm = { ...VOTE_CLARICE_INLINE_UTM, referringSite, origemPaga: "" };
      // #6291: seleção de backend via a ÚNICA função exportada — ver
      // docstring de `subscribeViaConfiguredBackend` em subscribe.ts.
      const result = await subscribeViaConfiguredBackend(env, { name: cleanName, email, country: signupCountryCode }, fetch, utm);
      if (result.ok) {
        score.optin = true;
        signupOutcome = "subscribed";
        // #4438: 2º put — só grava `optin: true` DEPOIS do sucesso
        // confirmado. O apelido em si já está seguro no KV desde o put
        // acima; este put reusa o mesmo objeto `score` (só ganhou o campo
        // `optin`), nunca reintroduz uma dependência do timing da Beehiiv
        // pra persistir o nickname.
        await env.POLL.put(scoreKey, JSON.stringify(score));
      } else {
        console.error(JSON.stringify({
          // #6048 (achado do fleet review): nome neutro — com
          // SUBSCRIBE_BACKEND="kit" em produção, um evento nomeado
          // "beehiiv" some de qualquer grep por "kit" durante investigação.
          // Mesmo padrão de `identify_optin_not_subscribed` (identify.ts).
          event: "set_name_subscribe_failed",
          backend: env.SUBSCRIBE_BACKEND ?? "beehiiv",
          email_domain: email.split("@")[1] ?? "unknown",
          status: result.status,
          reason: result.reason,
        }));
        signupOutcome = "failed";
      }
    } catch (e) {
      console.error(JSON.stringify({
        event: "set_name_subscribe_exception",
        backend: env.SUBSCRIBE_BACKEND ?? "beehiiv",
        email_domain: email.split("@")[1] ?? "unknown",
        error: String(e),
      }));
      signupOutcome = "failed";
    }
  }

  // Libera o índice do apelido antigo (se houver e for diferente do novo) —
  // senão o apelido anterior fica "preso" pra sempre, impedindo outro leitor
  // de usá-lo mesmo após este usuário trocar de nickname.
  //
  // Self-review #3117 (finding #2): checa ownership antes do delete — não
  // basta "oldNickname != targetNorm", precisa confirmar que o índice antigo
  // AINDA aponta pro `email` atual. Se entre a leitura do score (linha acima)
  // e este ponto outro leitor já reivindicou esse mesmo apelido normalizado
  // (race: outro /set-name concorrente passou pelo dedup-check antes deste
  // `put` acontecer), o índice já pertence a esse terceiro — deletar às cegas
  // apagaria a reivindicação legítima dele, reabrindo o apelido pra reuso
  // indevido. Só deleta se o dono ainda for este mesmo email.
  if (oldNickname && normalizeNickname(oldNickname) !== targetNorm) {
    const oldIndexKey = `nickname:${normalizeNickname(oldNickname)}`;
    const oldIndexOwner = await env.POLL.get(oldIndexKey);
    if (oldIndexOwner === email) {
      await env.POLL.delete(oldIndexKey);
    }
  }
  await env.POLL.put(indexKey, email);

  // #1345: propaga nickname em todas as `score-by-month:*:{email}` keys.
  // Sem isso, leaderboard mensal mostra nickname antigo (ou null) até nova
  // vote criar entry com nickname atualizado.
  await propagateNicknameByMonth(env, email, cleanName);

  // #4418 (§2c/§3): sucesso NAVEGA pro leaderboard da marca — comportamento
  // novo (antes esta rota nunca redirecionava, só respondia uma página
  // "Pronto, ...", ver histórico completo na issue #4418 §2c/§3). `email`+
  // `sig` viajam pra que o leitor chegue lá já IDENTIFICADO (self-highlight,
  // #4418 §2c — resolveLeaderboardViewerEmail em leaderboard-routes.ts) e
  // `#self-row` rola direto até a própria linha num ranking longo. `name`+
  // `signup`+`saved` alimentam a faixa de confirmação no topo (ver
  // resolveSetNameConfirmationBanner, lib.ts) — a mesma mensagem "Pronto,
  // {nome}!" de antes, só que agora renderizada lá, não aqui.
  const target = new URL(leaderboardHref(brand), url);
  target.searchParams.set("email", email);
  target.searchParams.set("sig", sig);
  target.searchParams.set("name", cleanName);
  target.searchParams.set("saved", "1");
  if (signupOutcome) target.searchParams.set("signup", signupOutcome);
  target.hash = "self-row";
  return new Response(null, {
    status: 302,
    headers: { Location: target.toString(), "Cache-Control": "no-store" },
  });
}

/** #16388: primeiro mês consultado. Anterior a qualquer voto no índice mensal. */
const FIRST_SCORE_MONTH = { year: 2024, month: 1 };

/** Slugs `AAAA-MM` de `FIRST_SCORE_MONTH` até 2 meses depois de `now`. */
export function scoreMonthSlugs(now: Date = new Date()): string[] {
  const end = now.getUTCFullYear() * 12 + now.getUTCMonth() + 2;
  const slugs: string[] = [];
  for (let n = FIRST_SCORE_MONTH.year * 12 + FIRST_SCORE_MONTH.month - 1; n <= end; n++) {
    slugs.push(`${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`);
  }
  return slugs;
}

/**
 * #1345: atualiza o nickname em cada `score-by-month:{slug}:{email}` do
 * assinante. #16388: lê as chaves por nome, mês a mês, em vez de listar o
 * prefixo inteiro (custo que crescia com o total de jogadores).
 */
async function propagateNicknameByMonth(
  env: Env,
  email: string,
  nickname: string,
): Promise<void> {
  const slugsTouched = new Set<string>();
  const found = await Promise.all(
    scoreMonthSlugs().map(async (slug) => {
      const keyName = `score-by-month:${slug}:${email}`;
      return { slug, keyName, raw: await env.POLL.get(keyName) };
    }),
  );
  for (const { slug, keyName, raw } of found) {
    if (!raw) continue;
    // #3298: 1 entry mensal corrompida derrubava a propagação INTEIRA de
    // nickname (loop inteiro abortado por 1 registro malformado) — skip
    // só a entry afetada e segue pras próximas.
    const entry = safeParseKv<{ nickname?: string | null; [k: string]: unknown }>(raw, "propagate_nickname_parse_error", keyName);
    if (!entry) continue;
    if (entry.nickname === nickname) continue; // no-op
    entry.nickname = nickname;
    await env.POLL.put(keyName, JSON.stringify(entry));
    slugsTouched.add(slug);
  }
  // #1348: invalidate snapshot de cada slug afetado. Próximo read recompute fresh.
  for (const slug of slugsTouched) {
    await invalidateSnapshot(env, slug);
  }
}

// ── /img/{key} — serve imagens armazenadas no KV ─────────────────────────────

/**
 * #7657: o corpo desta função (allowlist de key #4112, ETag SHA-256 +
 * `If-None-Match` #5136, `Cache-Control` por classe de key #5136, CORS em
 * todos os paths #1132 P2.4) virou `serveKvImage` em
 * `scripts/lib/shared/kv-image.ts`, pra que `workers/site` sirva as MESMAS
 * imagens em `diar.ia.br/img/{key}` — mesma origem do documento da home,
 * fora do alcance de um bloqueador de conteúdo por hostname (o modo de
 * falha medido ao vivo em 08/09/2026; ver docstring do módulo).
 *
 * Esta rota (`eia.diar.ia.br/img/{key}`) NÃO está depreciada e não vai sair:
 * toda edição já enviada por e-mail e todas as páginas `/p/{slug}` do acervo
 * carregam esta URL. As duas leem o mesmo KV e devolvem a mesma resposta.
 *
 * A assinatura fica como estava — `handleImage` é exportada e usada por
 * `test/worker-img-cors.test.ts` / `test/poll-img-key-allowlist-*.test.ts`.
 */
export async function handleImage(path: string, env: Env, request?: Request): Promise<Response> {
  const key = imageKeyFromPath(path);
  if (key === null) {
    return new Response("not found", { status: 404, headers: { "Access-Control-Allow-Origin": "*" } });
  }
  return serveKvImage(key, env.POLL, request?.headers.get("If-None-Match"), env.MEDIA, request?.method);
}

// ── /sitemap.xml (#5135 item 2) ──────────────────────────────────────────────
/** Host de marca deste Worker — usado pra montar `Sitemap:` no robots.txt e
 * as `<loc>` do sitemap próprio abaixo. */
const EIA_HOST = "https://eia.diar.ia.br";

/**
 * `<lastmod>` do sitemap (#5135 item 2) — data ESTÁTICA/commitada (dia em
 * que o sitemap entrou no ar), não `new Date()`: mesma disciplina de
 * `ROOT_LASTMOD`/`HUB_LASTMOD` em `workers/arquivo/src/index.ts` — um valor
 * dinâmico aqui declararia "mudou hoje" em todo deploy que não tocou
 * conteúdo nenhum. As 3 páginas listadas (`/`, `/jogar`, `/leaderboard`) são
 * dinâmicas por natureza (jogo/ranking mudam a cada edição/voto), mas o
 * VALOR do sitemap como estrutura de descoberta não muda com essa
 * dinâmica — bump manual desta constante só quando as próprias páginas
 * mudarem de forma que valha re-sinalizar ao crawler.
 */
const EIA_SITEMAP_LASTMOD = "2026-08-12";

/**
 * Sitemap PRÓPRIO de `eia.diar.ia.br` (#5135 item 2 — antes deste Worker
 * não tinha nenhum `/sitemap.xml`, apesar de ter 3 páginas públicas
 * estáveis). Lista só as 3 superfícies navegáveis por link (não o jogo
 * dinâmico por edição inteiro, que não tem índice — ver `extraDisallowPaths:
 * ["/vote"]` abaixo, que já bloqueia a única superfície de alto-volume/baixo-
 * valor de índice). `/` está incluída de propósito mesmo redirecionando pra
 * `/jogar` (301) — é o host raiz, e crawlers seguem o redirect normalmente;
 * omiti-la deixaria o domínio nu fora do próprio sitemap.
 */
const EIA_SITEMAP_XML = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${EIA_HOST}/</loc><lastmod>${EIA_SITEMAP_LASTMOD}</lastmod></url>
  <url><loc>${EIA_HOST}/jogar</loc><lastmod>${EIA_SITEMAP_LASTMOD}</lastmod></url>
  <url><loc>${EIA_HOST}/leaderboard</loc><lastmod>${EIA_SITEMAP_LASTMOD}</lastmod></url>
</urlset>
`;

function handleSitemapXml(): Response {
  return new Response(EIA_SITEMAP_XML, {
    status: 200,
    headers: { "Content-Type": "application/xml;charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

// ── /robots.txt (#4777) ──────────────────────────────────────────────────────
/**
 * `robots.txt` PRÓPRIO pro domínio de marca `eia.diar.ia.br` — mesmo
 * mecanismo/racional de `workers/arquivo` (`renderCuradoriaRobotsTxt`,
 * `scripts/lib/shared/robots-txt.ts`, #4546). **Correção (#4910): este
 * bloco NÃO substitui o robots.txt DEFAULT gerenciado pela Cloudflare — é
 * ANEXADO depois dele no mesmo arquivo servido, e como grupo nomeado vence
 * o curinga `*` (RFC 9309) os 7 crawlers de assistente/treino continuam
 * bloqueados pelo bloco da Cloudflare independente deste código.** Ver a
 * docstring completa em `scripts/lib/shared/robots-txt.ts` pro achado ao
 * vivo e por que isso não quebra o objetivo de citação da decisão do
 * editor de 03/ago (CLAUDE.md, "Crawlers de IA ficam liberados nas nossas
 * superfícies").
 *
 * `Sitemap:` aponta pro `/sitemap.xml` próprio acima (#5135 item 2 — antes
 * este Worker não declarava nenhum, apesar de já ter 3 páginas públicas
 * estáveis; a issue original datava de quando o jogo era só dinâmico por
 * edição, sem índice nenhum a listar).
 *
 * `extraDisallowPaths: ["/vote"]`: URLs de voto
 * (`/vote?email=...&edition=...&choice=...`) são rastreáveis a partir da
 * versão web do post (foi assim que o Googlebot chegou numa delas, ver
 * issue #4777) e não têm valor de índice nenhum — só gastam rastreamento
 * num site onde boa parte do sitemap nunca foi rastreada.
 */
const EIA_ROBOTS_TXT = renderCuradoriaRobotsTxt(`${EIA_HOST}/sitemap.xml`, { extraDisallowPaths: ["/vote"] });

function handleRobotsTxt(): Response {
  return new Response(EIA_ROBOTS_TXT, {
    status: 200,
    headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

// ── Main handler ──────────────────────────────────────────────────────────────
// #1239: /html/{key} handlers moved to dedicated Worker `draft` (deployed
// at https://draft.diaria.workers.dev/{edition}). Removed here pós grace
// period — todos URLs antigos com TTL 12h já expiraram. Keys no KV ainda
// existem mas inacessíveis via Worker (KV TTL eventually expira sozinho).

import { checkKvRateLimit, rateLimitIpKey } from "../../../scripts/lib/shared/rate-limit.ts"; // #16388
import { withPageUsage } from "../../../scripts/lib/shared/page-usage.ts";
import {
  hardenIdentityResponse,
  logRequestWithoutIdentity,
} from "../../../scripts/lib/shared/identity-request.ts";
import { identityCookie, redirectToCleanUrl, urlWithCookieIdentity } from "../../../scripts/lib/shared/identity-cookie.ts";
import { SETNAME_SIG_TTL_SEC } from "./setname-sig";

/** #16371: identidade do link "Ver leaderboard", fora da URL. */
export const LEADERBOARD_ID_COOKIE = "__Host-diaria_lb_id";
const LEADERBOARD_ID_PARAMS = ["email", "sig"] as const;
/** #16821: um cookie por brand; a assinatura de um não vale no outro. O da
 * `diaria` mantém o nome antigo, para não derrubar quem já tem. */
export function leaderboardIdCookie(brand: string): string {
  return brand === "diaria" ? LEADERBOARD_ID_COOKIE : `${LEADERBOARD_ID_COOKIE}_${brand}`;
}
/** Só as páginas HTML que leem `email`+`sig`. */
const LEADERBOARD_PAGE_RE = /^\/leaderboard(\/\d{4}(-\d{2})?)?$/;
import { withSecurityHeaders, withVaryCookie } from "../../../scripts/lib/shared/security-headers.ts"; // #16389
export default withSecurityHeaders(withPageUsage("poll", {
  // #3983: 3º parâmetro `ctx` (ExecutionContext), OPCIONAL — o Workers
  // runtime sempre injeta um real em produção; testes (Node, sem runtime CF)
  // já chamam `worker.fetch(request, env)` sem ele (dezenas de call sites
  // preexistentes na suíte), ou `worker.fetch(request, env, {} as
  // ExecutionContext)` (cast de tipo sem método real) — `?` aqui é o que
  // preserva os DOIS padrões sem tocar nenhum teste existente (`ctx`
  // obrigatório quebraria "Expected 3 arguments" em toda chamada de 2
  // argumentos). `ctx` só é de fato usado (threadeado até handleVote) quando
  // tem `waitUntil` de verdade (ver guard em vote.ts) — nenhum comportamento
  // muda pra rotas que não `/vote`.
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    let url = new URL(request.url);
    const path = url.pathname;
    // #16371: no lugar do log de invocação, desligado no wrangler.toml.
    logRequestWithoutIdentity("poll_request", request);

    // #3116: extrai a Origin da request 1x aqui e anexa a `env` (spread) —
    // corsHeaders()/json() downstream (chamados por handleVote, handleStats,
    // handleAdminCorrect etc., nenhum dos quais recebe `request`) conseguem
    // ecoar o valor exato sem re-threadear `request` por toda a árvore.
    env = { ...env, _requestOrigin: request.headers.get("Origin") };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    // #1319: trailing slash → 301 redirect pra versão canonical.
    // Router usa strict equality, então `/leaderboard/` dava 404. Lógica pura
    // em lib.ts pra ser testável.
    const stripped = redirectTargetForTrailingSlash(path);
    if (stripped !== null) {
      const target = new URL(request.url);
      target.pathname = stripped;
      return Response.redirect(target.toString(), 301);
    }

    // #3701: raiz (`/`) → 301 pra `/jogar`. O aceite da issue #3701 assume
    // que `eia.diar.ia.br/` já cai no jogo do dia ("comportamento atual do
    // root, confirmado") — mas antes desta linha o router não tinha NENHUM
    // handler pra `path === "/"` (nem em poll.diaria.workers.dev/, nunca
    // usado por link nenhum até agora), então o custom domain novo caía
    // direto no 404 JSON genérico do fim do dispatcher. Sem host-gating: o
    // redirect é universal (GET, qualquer host) — mais simples de testar/
    // manter, e inofensivo em poll.diaria.workers.dev/ (nenhum link aponta
    // pra lá hoje).
    // #4125 (item 6): HEAD aceito pelo mesmo racional já aplicado a
    // `/leaderboard`/`/img/*` (#3998) — geradores de preview e uptime checks
    // fazem HEAD antes de seguir o link, e a raiz é o link mais
    // compartilhado (é o próprio domínio eia.diar.ia.br). `Response.redirect`
    // não distingue método — funciona idêntico pra HEAD.
    if (path === "/" && (request.method === "GET" || request.method === "HEAD")) {
      const target = new URL(request.url);
      target.pathname = "/jogar";
      return Response.redirect(target.toString(), 301);
    }

    // #1420: fail-loud com 503 quando secrets ausentes (em vez de 500
    // generic crash). Diagnóstico explícito facilita debug pós-deploy
    // sem secrets re-setados (#1415). Method-aware pra não regredir
    // mensagem de 404 → 503 em métodos errados (ex: GET /admin/correct).
    const missingSecrets = missingSecretsForRoute(env, path, request.method);
    if (missingSecrets.length > 0) {
      return json({
        error: "server_misconfigured",
        missing_secrets: missingSecrets,
        action: `Re-set secrets via: cd workers/poll && wrangler secret put ${missingSecrets[0]}`,
      }, 503, env);
    }

    // #1905: brand isola o leaderboard (diaria diário vs clarice mensal). `env`
    // embrulhado prefixa as chaves KV; handlers de display recebem o brand.
    // Imagens (/img) usam o `env` original — keys de imagem são compartilhadas.
    const brand = parseBrandParam(url.searchParams.get("brand"));
    const bEnv = brandedEnv(env, brand);

    // #16371: link com assinatura válida → 303 para a URL limpa, com a
    // identidade em cookie; na URL limpa o cookie volta só por dentro.
    const leaderboardPage = LEADERBOARD_PAGE_RE.test(path) && (request.method === "GET" || request.method === "HEAD");
    if (leaderboardPage && brand !== "web") {
      const email = url.searchParams.get("email")?.toLowerCase().trim();
      const sig = url.searchParams.get("sig");
      if (email && sig && env.POLL_SECRET && (await verifySetNameSig(env.POLL_SECRET, brand, email, sig))) {
        const cookie = identityCookie(leaderboardIdCookie(brand), url, LEADERBOARD_ID_PARAMS, SETNAME_SIG_TTL_SEC);
        return applyFrameDenyHeaders(redirectToCleanUrl(url, LEADERBOARD_ID_PARAMS, cookie));
      }
      url = urlWithCookieIdentity(request, leaderboardIdCookie(brand), LEADERBOARD_ID_PARAMS) ?? url;
    }

    const response = await routeRequest(request, url, path, env, bEnv, brand, ctx);
    // #3521: `/embed` declara sua PRÓPRIA política de embutimento (allowlist
    // de parceiros via CSP `frame-ancestors`, ver embed.ts); toda outra rota
    // recebe "nunca embutível" por padrão — ver rationale completo em
    // `applyFrameDenyHeaders` acima.
    // #16371: URL com e-mail ou assinatura → sem GTM e sem Referer.
    // A página identificada pelo cookie traz o e-mail no HTML: mesma regra.
    const safe = await hardenIdentityResponse(url.href === request.url ? request : new Request(url, request), response);
    if (path === "/embed") return safe;
    const framed = applyFrameDenyHeaders(safe);
    // #16389: `/jogar` troca a página pelo gate conforme o cookie.
    return path === "/jogar" || leaderboardPage ? withVaryCookie(framed) : framed;
  },
  // #1077 → #1345: cron de reset mensal removido. Leaderboard agora é
  // indexado por publication date (score-by-month:{YYYY-MM}:{email}); reset
  // não é mais necessário — meses são naturalmente isolados.
}), { identityParams: ["token"] });

/** #16388: pedidos por IP por minuto em `/vote` e `/set-name` (um balde cada).
 * Folgado de propósito: o voto da newsletter chega de redes corporativas e de
 * proxies de e-mail, com muita gente atrás do mesmo IP. */
export const VOTE_RATE_LIMIT_PER_MIN = 60;

/** #16388: contagem do minuto corrente neste isolate (ver `isIpRateLimited`). */
const isolateHits = { minute: -1, counts: new Map<string, number>() };

/**
 * #16388: `true` quando o IP estourou o limite do minuto corrente. Janela FIXA
 * (o minuto vai na chave): com a janela deslizante de `checkKvRateLimit`, um IP
 * compartilhado com tráfego contínuo nunca zeraria.
 *
 * Dois contadores. O do KV vale entre isolates, mas o KV aceita cerca de 1
 * escrita por segundo na mesma chave e lê com atraso: numa rajada ele conta a
 * menos. O do isolate cobre a rajada. Ambos são aproximados. Sem IP, ou com o
 * KV falhando, o pedido passa: perder voto legítimo é pior que deixar passar
 * excesso.
 */
export async function isIpRateLimited(request: Request, kv: KVNamespace, route: "vote" | "setname", now: number = Date.now()): Promise<boolean> {
  const ip = rateLimitIpKey(request.headers.get("CF-Connecting-IP") ?? ""); // #17248: IPv6 por /64
  if (!ip) return false;
  const minute = Math.floor(now / 60_000);
  if (isolateHits.minute !== minute) {
    isolateHits.minute = minute;
    isolateHits.counts.clear();
  }
  const local = (isolateHits.counts.get(`${route}:${ip}`) ?? 0) + 1;
  isolateHits.counts.set(`${route}:${ip}`, local);
  if (local > VOTE_RATE_LIMIT_PER_MIN) return true;
  try {
    const { allowed } = await checkKvRateLimit(kv, `rl:${route}:${ip}:${minute}`, VOTE_RATE_LIMIT_PER_MIN, 120);
    return !allowed;
  } catch (e) {
    console.error(JSON.stringify({ event: "poll_rate_limit_unavailable", route, error: String(e) }));
    return false;
  }
}

function rateLimitedResponse(brand: Brand): Response {
  return new Response(votePageHtml("Muitas tentativas seguidas. Aguarde um minuto e clique de novo.", false, null, null, null, brand), {
    status: 429,
    headers: { "Content-Type": "text/html;charset=utf-8", "Retry-After": "60", "Cache-Control": "no-store" },
  });
}

/**
 * #3521: dispatch de rotas extraído de `fetch()` pra permitir pós-processar
 * a `Response` (aplicar headers de framing) num único ponto central, sem
 * duplicar a lógica em cada `return` do router (que já tinha ~35 pontos de
 * saída). Comportamento idêntico ao `fetch()` anterior — puramente uma
 * extração mecânica de função, nenhuma rota mudou de lugar/ordem/guarda.
 *
 * #3983: `ctx` (ExecutionContext, opcional — mesmo racional de `fetch()`
 * acima) threadeado desde `fetch()` — hoje só consumido por `/vote`
 * (fast-path, ver handleVote em vote.ts), mas fica no nível do router pra
 * qualquer rota futura que precise de `waitUntil()`.
 */
async function routeRequest(request: Request, url: URL, path: string, env: Env, bEnv: Env, brand: Brand, ctx?: ExecutionContext): Promise<Response> {
    // #4777: /robots.txt não depende de brand/KV — resolvido antes de
    // qualquer outra rota, mesmo padrão de topo-de-router de workers/arquivo.
    if (path === "/robots.txt" && request.method === "GET") return handleRobotsTxt();
    // #5135 item 2: /sitemap.xml, mesmo nível de prioridade do /robots.txt
    // acima — estático, não depende de brand/KV.
    if (path === "/sitemap.xml" && request.method === "GET") return handleSitemapXml();
    // #3516: /jogar é standalone e sempre brand="web" (ignora `?brand=` da
    // request — a rota já implica a marca). Usa `env` CRU (não `bEnv`) — a
    // página só lê o gabarito PÚBLICO compartilhado (`correct:{edition}`,
    // mesmo padrão de `handleImage`/`/img/*`); voto/score/nickname passam
    // pelos endpoints normais (`/vote?brand=web` etc.), que já branding via
    // `bEnv` quando `?brand=web` é passado por eles.
    // #4054: 3º arg `request` — habilita o gate por rodada (contador de
    // rodadas jogadas, #4253 item 3 + checagem de sessão), ver rationale em jogar.ts.
    if (path === "/jogar" && request.method === "GET") return handleJogarPage(url, env, request);
    // #5167 item 7: destino do double opt-in da Beehiiv/Kit. #7737: 301 pro
    // apex (Worker `site`) — a página real não mora mais aqui, só o
    // redirect (ver docstring de confirmado.ts). #8554: o apex renomeou
    // `/confirmado` → `/confirmada`; esta rota (`eia.diar.ia.br/confirmado`)
    // permanece com o path antigo (link já entregue em e-mails), só o
    // DESTINO do 301 muda — encadeia com o 301 próprio do apex.
    if (path === "/confirmado" && request.method === "GET") return handleConfirmadoRedirect(request.url);
    // #3519: arquivo de pares passados (índice) — mesmo racional acima:
    // `env` cru, lê `correct:{edition}` compartilhado, não `bEnv`.
    if (path === "/jogar/arquivo" && request.method === "GET") return handleJogarArchivePage(url, env);
    // #3520: quiz relâmpago — `env` CRU (mesmo racional acima: lê
    // `correct:{edition}` compartilhado pra montar as rodadas/revelar
    // respostas; score nunca é escrito no KV, ver rationale em jogar.ts).
    if (path === "/jogar/quiz" && request.method === "GET") return handleJogarQuizPage(url, env);
    if (path === "/jogar/quiz/answer" && request.method === "GET") return handleQuizAnswer(url, env);
    if (path === "/jogar/quiz/result" && request.method === "GET") return handleQuizResult(url, env);
    // #3595: skip-and-credit — reporta voted/correct por edição pro token
    // consultante (mesma chave `vote:{edition}:{email}` de vote.ts). `env`
    // CRU (mesmo racional do resto de /jogar*, ver rationale em jogar.ts).
    // #4115: 3º arg `request` — habilita a identidade pós-gate (cookie de
    // sessão) na leitura do estado de votos, espelhando o override que
    // `handleVote` já aplica na ESCRITA desde o #4054. Sem isso o endpoint
    // lia só a chave do token anônimo e reportava "não votado" pra tudo que
    // o jogador votou depois de se identificar no gate.
    if (path === "/jogar/seq-state" && request.method === "GET") return handleJogarSeqState(url, env, request);
    // #3580: cadastro inline pós-jogo — POST público que cria assinante direto
    // na Beehiiv. `env` CRU (o rate-limit usa `env.POLL` sem prefixo de brand;
    // a assinatura é do brand `web`). Anti-abuso (honeypot + rate-limit +
    // validação server-side) dentro do handler, ver subscribe.ts.
    // #5504 hotfix: `ctx` (ExecutionContext) propagado — habilita
    // `ctx.waitUntil()` no disparo CompleteRegistration da Meta CAPI dentro
    // de handleJogarSubscribe, ver rationale em subscribe.ts.
    if (path === "/jogar/subscribe" && request.method === "POST") return handleJogarSubscribe(request, env, {}, ctx);
    // #4054: gate por rodada do caminho de fora — `env` CRU (mesmo racional
    // do resto de /jogar*: rate-limit/subscriber-check/cookie de sessão não
    // dependem de brand namespacing). Ver web-gate.ts.
    if (path === "/jogar/gate" && request.method === "GET") {
      return new Response(renderJogarGatePage(url.searchParams.get("edition")), {
        // #4160: mesmo header dedicado do outro call site (handleJogarPage,
        // jogar.ts) — o client detecta a página de gate por ISSO, nunca por
        // busca textual no corpo (ver rationale completo no header do fix).
        headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store", "X-Eia-Gate": "1" },
      });
    }
    if (path === "/jogar/gate/verify" && request.method === "POST") return handleJogarGateVerify(request, env);
    if (path === "/jogar/gate/subscribe" && request.method === "POST") return handleJogarGateSubscribe(request, env);
    // #4054: encerra a sessão do caminho de fora (mesmo padrão de
    // `POST /gate/logout` em workers/cursos, #4052) — útil pra debug/teste
    // manual e pra um eventual link "sair"/"trocar de conta" na tela de gate.
    if (path === "/jogar/gate/logout" && request.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json", ...corsHeaders(env), "Set-Cookie": clearWebSessionCookieHeader() },
      });
    }
    // #3521: widget embutível (iframe) pra sites parceiros — `env` CRU
    // (mesmo racional acima: só lê `correct:{edition}` compartilhado); a
    // allowlist de embutimento (EMBED_ALLOWED_ORIGINS) é independente de
    // brand. Ver rationale completo em embed.ts.
    if (path === "/embed" && request.method === "GET") return handleEmbedPage(url, env);

    // #3517: share card pós-jogo. `env` CRU (não `bEnv`) — o token já carrega
    // seu próprio payload assinado (edition + correct), sem depender de
    // namespace de brand; card sempre representa o jogo `web`.
    if (path.startsWith("/og/") && request.method === "GET") return handleOgImage(path, env);
    if (path.startsWith("/share/") && request.method === "GET") return handleSharePage(url, path, env);
    // #3520: share card do quiz relâmpago — mesmo racional acima, payload
    // próprio (score/total).
    if (path.startsWith("/quiz-og/") && request.method === "GET") return handleQuizOgImage(path, env);
    if (path.startsWith("/quiz-share/") && request.method === "GET") return handleQuizSharePage(url, path, env);

    // #3600: 4º arg `env` (CRU) — handleVote lê o gabarito `correct:{edition}`
    // dele (brand-independente), mantendo voto/score/dedup/stats via `bEnv`.
    // #3983: 5º arg `ctx` (ExecutionContext real do Workers runtime) — habilita
    // o fast-path (responde o veredito na hora, adia contabilidade pesada pra
    // ctx.waitUntil()). Ver rationale completo em vote.ts (handleVote/
    // handleVoteFastPath).
    // #4054: 6º arg `request` — habilita a identidade pós-gate do caminho de
    // fora (cookie de sessão, brand "web"), ver rationale em vote.ts.
    // #5675: ESP quoted-printable encoders can corrupt query values such as
    // `edition=260819` (`=26` becomes `&`). Accept /vote/{edition}/{choice}
    // as a transport-safe equivalent and feed the canonical params to the
    // existing handler, preserving all validation and accounting behavior.
    const votePathMatch = path.match(/^\/vote\/(\d{6}|\d{4}-\d{2})\/([AB])$/);
    if (votePathMatch && request.method === "GET") {
      const canonicalVoteUrl = new URL(url);
      canonicalVoteUrl.pathname = "/vote";
      if (await isIpRateLimited(request, env.POLL, "vote")) return rateLimitedResponse(brand);
      canonicalVoteUrl.searchParams.set("edition", votePathMatch[1]);
      canonicalVoteUrl.searchParams.set("choice", votePathMatch[2]);
      return handleVote(canonicalVoteUrl, bEnv, brand, env, ctx, request);
    }
    if (path === "/vote" && request.method === "GET") {
      if (await isIpRateLimited(request, env.POLL, "vote")) return rateLimitedResponse(brand);
      return handleVote(url, bEnv, brand, env, ctx, request);
    }
    // #4118: 4º arg `env` (cru) — handleStats lê o gabarito `correct:{edition}`
    // dele (brand-independente, mesmo padrão de handleVote/#3600 e
    // handleAdminCorrect/#4038); `stats:{edition}` continua via `bEnv` (branded).
    if (path === "/stats" && request.method === "GET") return handleStats(url, bEnv, brand, env);
    // #3257: lista as edições/ciclos com stats registrados neste brand — usado
    // pelo botão "Atualizar" da aba Engajamento do clarice-dashboard pra
    // enumerar quais edições consultar via /stats sem depender de
    // data/editions/ local (inacessível a um Worker). Ver handleEditions.
    if (path === "/editions" && request.method === "GET") return handleEditions(bEnv, brand);
    // #3998: mesmo racional do #HEAD em /img/* abaixo — link-preview
    // generators/crawlers (Beehiiv, clientes de e-mail, uptime checks) fazem
    // HEAD antes de seguir o link do rodapé pro leaderboard e recebiam 404
    // mesmo com o GET retornando 200 (a guarda só aceitava GET). Runtime do
    // Workers descarta o body automaticamente em respostas a HEAD.
    if (path === "/leaderboard" && (request.method === "GET" || request.method === "HEAD")) {
      // #2006/#2018: período canônico do leaderboard vem de BRAND_INFO.leaderboardPeriod.
      // "year" → visão anual (clarice: 1 voto/mês, faz sentido agregar ano inteiro).
      // "month" → visão mensal (diária: votos diários, ranking mês corrente).
      if (BRAND_INFO[brand].leaderboardPeriod === "year") {
        return handleLeaderboardByYear(currentYearBrt(new Date()), bEnv, brand, url);
      }
      return handleLeaderboard(bEnv, brand, url);
    }
    if (path === "/leaderboard/top1" && (request.method === "GET" || request.method === "HEAD")) return handleLeaderboardTop1(url, bEnv);
    // #1345: /leaderboard/{YYYY-MM} — URL única por mês de publicação
    // #3998: HEAD aceito pelo mesmo racional acima.
    if (path.startsWith("/leaderboard/") && (request.method === "GET" || request.method === "HEAD")) {
      // #2867: /leaderboard/{YYYY}/arquivo[/{AAMMDD|YYMM-MM}] — arquivo
      // retroativo do ano. Checado ANTES do monthMatch/yearMatch abaixo
      // (regex mais específica).
      // #4117: `env` CRU pros dois handlers pra ler `correct:{edition}`/
      // `correct:{yy}*` (gabarito compartilhado, mesma chave CRUA em todo
      // brand — ver #3600/#4038). `bEnv` prefixaria essa leitura (ex:
      // `clarice:correct:260101`), que nunca existe — `close-poll.ts` sempre
      // grava `correct:` sem prefixo.
      // #4419: `handleLeaderboardArchive` agora recebe TAMBÉM `bEnv` (4º
      // arg) — pra brand com leaderboard ANUAL (só clarice, #3615), a
      // listagem precisa enumerar `stats:{edition}` BRANDED (mesmo padrão de
      // `handleEditions` acima) pra saber quais edições pertencem à marca
      // ANTES de intersectar com o `correct:` cru — sem isso o arquivo
      // listava as edições DIÁRIAS que também vivem em `correct:{yy}*`
      // (bug raiz do #4419). `handleArchiveVotePage` continua só com `env`
      // cru — a checagem de gabarito de 1 edição não precisa enumerar nada.
      // Regex de edição aceita AAMMDD (diária) OU ciclo Clarice `YYMM-MM`
      // (#4419) — a listagem agora gera hrefs em formato de ciclo pra clarice.
      const archiveVoteMatch = path.match(/^\/leaderboard\/(\d{4})\/arquivo\/(\d{6}|\d{4}-\d{2})$/);
      if (archiveVoteMatch) return handleArchiveVotePage(archiveVoteMatch[1], archiveVoteMatch[2], env, brand);
      const archiveListMatch = path.match(/^\/leaderboard\/(\d{4})\/arquivo$/);
      if (archiveListMatch) return handleLeaderboardArchive(archiveListMatch[1], env, brand, bEnv);

      const monthMatch = path.match(/^\/leaderboard\/(\d{4}-\d{2})$/);
      // #2114(b): auto-heal: links mensais já enviados com leaderboardPeriod="year"
      // redirecionam pra URL canônica anual. Antes renderizava in-place
      // (barra de endereço mostrava /leaderboard/2026-05 com título "Leaderboard
      // de 2026" — inconsistente). Com redirect, emails antigos também ficam corrigidos.
      // #2123: 302 (não 301) — leaderboardPeriod pode mudar em brands futuros e
      // a URL canônica do mês não é permanentemente inválida, apenas não-canônica
      // para brands com period="year". Um 301 é cacheado permanentemente pelos
      // navegadores; se o brand mudar de "year" pra "month", leitores com cache
      // 301 ficariam presos na URL anual indefinidamente sem nenhuma forma de
      // autocorreção. 302 (temporário) permite que o Worker altere o redirect
      // futuramente sem quebrar leitores já cacheados.
      if (monthMatch && BRAND_INFO[brand].leaderboardPeriod === "year") {
        const yearStr = monthMatch[1].slice(0, 4);
        const target = new URL(request.url);
        target.pathname = `/leaderboard/${yearStr}`;
        // #2130: Cache-Control: no-store evita que proxies/link-preview cacheiem o
        // redirect e sirvam destino stale se leaderboardPeriod mudar no futuro.
        // Response.redirect() não aceita headers — usamos Response manual com 302.
        return new Response(null, {
          status: 302,
          headers: { Location: target.toString(), "Cache-Control": "no-store" },
        });
      }
      const jsonMonthMatch = path.match(/^\/leaderboard\/(\d{4}-\d{2})\.json$/);
      if (jsonMonthMatch) return handleLeaderboardByMonthJson(jsonMonthMatch[1], bEnv, brand);
      // #4232: `url` repassado (5º arg, canonicalPath fica `undefined`, o
      // default de handleLeaderboardByMonth) pra resolver o form de nickname
      // a partir de email+sig na query string do link "Ver leaderboard".
      if (monthMatch) return handleLeaderboardByMonth(monthMatch[1], bEnv, brand, undefined, url);
      const yearMatch = path.match(/^\/leaderboard\/(\d{4})$/); // #2006: rota anual explícita (ambas as marcas)
      if (yearMatch) return handleLeaderboardByYear(yearMatch[1], bEnv, brand, url);
    }
    // #16370: GET não grava; abre uma página com o botão que faz o POST.
    if (path === "/set-name" && request.method === "GET") return renderSetNameButtonPage(url);
    if (path === "/set-name" && request.method === "POST") {
      if (await isIpRateLimited(request, env.POLL, "setname")) return rateLimitedResponse(brand);
      // O formulário manda os campos no corpo; a marca sai deles.
      const target = new URL(url);
      for (const [key, value] of new URLSearchParams(await request.text())) target.searchParams.set(key, value);
      const formBrand = parseBrandParam(target.searchParams.get("brand"));
      return handleSetName(target, brandedEnv(env, formBrand), formBrand, request);
    }
    // #4038: 4º arg `env` (cru) — mesmo padrão de handleVote (rawEnv, #3600) —
    // handleAdminCorrect precisa dele pra gravar correct:{edition} na chave
    // compartilhada, não branded.
    if (path === "/admin/correct" && request.method === "POST") return handleAdminCorrect(url, bEnv, brand, env);
    // #3984: `env` CRU (não `bEnv`) — eiameta é brand-independente, mesmo
    // racional de `correct:{edition}` (ver handleAdminEiaMeta acima).
    if (path === "/admin/eiameta" && request.method === "POST") return handleAdminEiaMeta(request, env);
    // #4474: purge do storage interno do DO ScoreCounter — brand-independente
    // no sentido de que o body carrega o brand explicitamente (não vem de
    // ?brand=), mesmo racional de handleAdminEiaMeta acima.
    if (path === "/admin/purge-score-do" && request.method === "POST") return handleAdminPurgeScoreDo(request, env);
    // #17331: como acima, o brand vem no body assinado, não de ?brand=.
    if (path === "/admin/stats-resync" && request.method === "POST") return handleAdminStatsResync(request, env);
    // #3975: identidade por e-mail no leaderboard do brand web. `bEnv` (não
    // `env` cru) — precisa dos scores BRANDED (`web:score:*`), mesmo padrão
    // de `/vote`/`/set-name`. Client sempre chama com `?brand=web` (ver
    // identityFormScript em jogar.ts) — `bEnv` já reflete isso via
    // `parseBrandParam` no topo de `fetch()`.
    // #16370: identidade do jogo é só da marca web; `?brand=` é ignorado.
    if (path === "/jogar/identify" && request.method === "POST") return handleJogarIdentify(request, brandedEnv(env, "web"));
    // #3996: confirmação do link mágico de merge cross-device — `bEnv` pelo
    // mesmo racional de `/jogar/identify` acima (client sempre gera o link
    // com `?brand=web`, ver buildConfirmMergeUrl/magic-link.ts).
    // #16370: GET mostra o botão (scanner de e-mail não confirma sozinho); o
    // POST consome o token.
    if (path === "/confirm-merge" && request.method === "GET") return handleConfirmMergePage(url, brandedEnv(env, "web"), request);
    if (path === "/confirm-merge" && request.method === "POST") return handleConfirmMerge(url, brandedEnv(env, "web"));
    // #HEAD: clientes que fazem preflight HEAD antes de baixar a imagem (ex: Make.com/LinkedIn
    // ao validar a URL antes do upload) recebiam 404 aqui mesmo com o GET retornando 200 —
    // a rota só aceitava GET. O runtime do Workers descarta o body automaticamente em respostas
    // a HEAD, então basta aceitar o método na guarda; handleImage não precisa mudar.
    if (path.startsWith("/img/") && (request.method === "GET" || request.method === "HEAD")) return handleImage(path, env, request);
    // #1239: /html/{key} migrado pra Worker draft (https://draft.diaria.workers.dev/{edition})

    return json({ error: "not found", endpoints: ["/robots.txt", "/jogar", "/confirmado", "/jogar/arquivo", "/jogar/quiz", "/jogar/quiz/answer", "/jogar/quiz/result", "/jogar/seq-state", "/jogar/subscribe", "/jogar/gate", "/jogar/gate/verify", "/jogar/gate/subscribe", "/jogar/gate/logout", "/jogar/identify", "/confirm-merge", "/embed", "/share/{token}", "/og/{token}", "/quiz-share/{token}", "/quiz-og/{token}", "/vote", "/stats", "/editions", "/leaderboard", "/leaderboard/{YYYY-MM}", "/leaderboard/{YYYY-MM}.json", "/leaderboard/{YYYY}/arquivo", "/leaderboard/{YYYY}/arquivo/{AAMMDD}", "/leaderboard/top1", "/set-name", "/admin/correct", "/admin/eiameta", "/admin/purge-score-do", "/admin/stats-resync", "/img/{key}"] }, 404, env);
}
