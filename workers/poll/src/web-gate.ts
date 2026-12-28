/**
 * workers/poll/src/web-gate.ts (#4054)
 *
 * Tela de entrada do caminho B do "É IA?" (`/jogar`, brand `web`, visitante
 * de fora — social, busca, link compartilhado, leaderboard, bookmark).
 * Mesmo padrão de `workers/cursos/src/gate.ts`/`cookie.ts` (#4052, PR #4088):
 * cookie de sessão HMAC-assinado + verificação de assinante (KV primário +
 * Beehiiv `by_email` secundário) + cadastro inline (honeypot + rate-limit +
 * double opt-in via Beehiiv). Os PRIMITIVOS (assinatura de cookie, hash de
 * e-mail, rate-limit por KV) vêm direto de `scripts/lib/shared/`
 * (`session-cookie.ts`, `subscriber-verify.ts`, `rate-limit.ts`). Até o
 * #14053 eram cópias locais neste diretório, travadas por teste de espelho.
 *
 * Diferença de #4052 (cursos, gate PARCIAL: teaser sempre visível, cadastro é
 * convite): aqui o gate é POR RODADA — nunca é preciso e-mail pra JOGAR
 * (qualquer número de rodadas), só pra entrar no ranking público e guardar o
 * histórico entre sessões. O client (`jogar.ts`, `renderJogarPageHtml`/
 * `renderJogarSequencePageHtml`) mantém um cookie NÃO-httponly
 * `eia_web_rounds_played` (contador, 1 ano) incrementado a cada voto;
 * `handleJogarPage` (jogar.ts) o gateia pra esta tela quando o valor cruza um
 * múltiplo de `ROUNDS_NUDGE_INTERVAL` (#4253 item 3 — nudge recorrente a cada
 * 5 rodadas, não bloqueio na 1ª) E não há sessão válida.
 *
 * Identidade pós-gate: o cookie de sessão emitido aqui é uma origem de
 * identidade PARALELA ao token anônimo (`isValidWebToken`) em `/vote` —
 * NUNCA substitui o guard que rejeita `?email=` cru no brand `web` (#3976/
 * #4011, `vote.ts`). Ver o bloco "identidade pós-gate" em `handleVote`
 * (vote.ts) pro mecanismo de override.
 *
 * #4253 item 6 (bugfix): cadastrar/identificar pelo gate agora TAMBÉM aciona
 * `POST /jogar/identify` (mesmo endpoint que o form de identidade do jogo já
 * usa, #3975/identify.ts) — client-side, logo após verify/subscribe
 * responder ok (ver script de `renderJogarGatePage`). Isso mergeia o
 * histórico anônimo pro e-mail, grava o nickname a partir do `name` do form,
 * e persiste `localStorage["eia_web_identified_email"]` — sem isso (bug
 * original), quem se cadastrava pelo gate nunca aparecia no ranking nem
 * usava o nome digitado, porque `handleJogarGateSubscribe`/`handleJogarGateVerify`
 * só emitiam o cookie de sessão (que só decide se o gate reaparece, nunca
 * mergeia score nem seta identidade local). Reusar `/jogar/identify` (em vez
 * de duplicar a lógica de merge aqui) preserva a proteção contra histórico
 * órfão (#3996, link mágico de confirmação cross-device) — MAS só porque o
 * campo "Nome" do gate é `required` (achado do review consolidado: era
 * "opcional" na 1ª versão deste PR). `identify.ts` só roda a checagem de
 * histórico órfão quando `name` não é vazio (a premissa de #3996 é que
 * `name === ""` só vem do re-sync silencioso automático de um device JÁ
 * linkado, nunca de um submit humano explícito) — um campo opcional aqui
 * teria reaberto exatamente o que o #3996 fechou, só que através de uma UI
 * normal em vez de uma chamada de API forjada.
 */
import { isBotSignup, signupCountry } from "../../../scripts/lib/shared/signup-policy.ts"; // #8548
import type { Env } from "./index";
import { brandedNamespace, corsHeaders, json } from "./index";
import {
  verifySubscriberViaBeehiivByEmail,
  verifySubscriberViaKitByEmail,
  verifySubscriberViaKv,
} from "../../../scripts/lib/shared/subscriber-verify.ts";
import { checkKvRateLimit, clientIpFromRequest, type RateLimitResult } from "../../../scripts/lib/shared/rate-limit.ts";
import {
  buildClearCookieHeader,
  buildSetCookieHeader,
  parseCookieHeader,
  signSessionCookie,
  verifySessionCookie,
} from "../../../scripts/lib/shared/session-cookie.ts";
import { AAMMDD_RE, jsonForScript, brandKvPrefix, isValidVoteEmailFormat, isAnonymousWebIdentity, WEB_TOKEN_DOMAIN } from "./lib"; // #4121: isAnonymousWebIdentity fecha o gap do domínio reservado no gate
import { subscribeViaConfiguredBackend, resolveSubscribeUtm, type SubscribeDeps } from "./subscribe"; // #6291: função única, ramifica por SUBSCRIBE_BACKEND internamente
import { hasDevicePossessionProof, POSSESSION_NONCE_COOKIE } from "./magic-link"; // #6293/#14138: só o navegador que pediu o link E teve o clique confirmado vira "confirmed"
import { DS_COLORS, DS_FONTS } from "./ds-tokens.generated";
// #4797: wordmark da marca (negrito + `.`/`.br` teal) em prosa corrida — módulo
// puro sem I/O, seguro de importar direto no bundle do Worker (mesmo padrão de
// `robots-txt.ts`, #4777 — ver docstring de `brand-wordmark.ts`).
import { applyBrandWordmark } from "../../../scripts/lib/shared/brand-wordmark.ts";
// #6048: união das fontes de verificação (KV/Beehiiv legado + Kit). Puro,
// sem I/O — importado direto pelo mesmo motivo de `brand-wordmark` acima, em
// vez de virar mais um espelho a manter em sincronia.
import {
  resolveSubscriberUnionDetailed,
  type SourceResult,
  type SubscriberVerifyState,
  type UnionOutcome,
} from "../../../scripts/lib/shared/subscriber-union.ts";

/** Nome do cookie de sessão do caminho `/jogar` — namespace próprio, distinto
 * de `diaria_cursos_session` (#4052): domínios/workers diferentes, mas o
 * nome não precisaria colidir mesmo se fossem o mesmo domínio (path `/` de
 * cada worker é o seu próprio host). */
export const WEB_SESSION_COOKIE = "diaria_jogar_session";
/** ~30 dias — mesma decisão de #4052 (sessão longa, verificação já é
 * soft-gate; re-gatear a cada visita destruiria a UX do nudge periódico
 * (#4253 item 3) pra quem já se identificou). */
export const WEB_SESSION_TTL_SEC = 30 * 24 * 60 * 60;

/**
 * #4121: estado da sessão embutido no PAYLOAD assinado (não um cookie
 * separado — decisão do editor, "pra não multiplicar superfície"). `pending`
 * = existe cadastro pra este e-mail (Beehiiv/KV), mas ninguém provou posse
 * dele; `confirmed` = posse PROVADA — único critério, desde o #6293, é o
 * clique no link mágico enviado àquele endereço (`handleConfirmMerge`), e
 * desde o #14138 a prova vale só para o navegador que clicou e para o que
 * pediu o link (`hasDevicePossessionProof`, magic-link.ts), nunca para
 * qualquer navegador que digite o mesmo e-mail.
 *
 * #6293 (correção de vulnerabilidade): até aqui, `handleJogarGateVerify`
 * promovia a `confirmed` qualquer e-mail que `checkWebSubscriber` visse como
 * "active" — o que soava como verificação real antes do #5095, mas deixou de
 * ser: `subscribeToBeehiiv` manda `double_opt_override: "off"` desde então
 * (subscribe.ts), então "existe e está active" hoje só prova que ALGUÉM
 * digitou aquele e-mail e marcou a caixinha de opt-in (consentimento LGPD),
 * nunca que essa pessoa é a dona dele. Herdar `confirmed` daí permitia
 * assumir a identidade de voto de qualquer e-mail alheio em duas chamadas
 * públicas ao gate, sem nunca provar posse — exatamente a vulnerabilidade
 * que o #4121 achou que tinha fechado. Ver docstring de `handleJogarGateVerify`.
 *
 * Isto NÃO é uma regressão específica da Beehiiv, nem algo que reverter o
 * #5095 resolveria: `checkWebSubscriber`/`checkWebSubscriberDetailed` (#6048)
 * unem 3 fontes (KV, Beehiiv, Kit) e a fonte Kit (`verifySubscriberViaKitByEmail`,
 * subscriber-verify.ts) nunca teve conceito de opt-in ou posse — estar no Kit
 * já basta pra "active" lá, com ou sem #5095. O problema é estrutural:
 * NENHUMA fonte de "active" prova posse, então o marcador de posse (magic
 * link) tinha que existir de qualquer forma.
 *
 * Mecanismo: `pending` prefixa o e-mail com `PENDING_PREFIX` ANTES de assinar
 * (`pending:{email}`) — `:` nunca aparece num e-mail válido
 * (`isValidVoteEmailFormat`, lib.ts, rejeita `:` nos dois lados do `@`), então
 * o prefixo nunca colide com um e-mail real e não precisa de campo extra no
 * payload de `signSessionCookie` (que é genérico/compartilhado com
 * `workers/cursos`, #4052 — não convém acoplar um conceito exclusivo do
 * brand `web` ali). Sem o prefixo, a sessão é `confirmed`, exceto o cookie no
 * formato sem contexto (#16374), que vale só como `pending` até a janela
 * fechar (`LEGACY_SESSION_COOKIE_ACCEPT_UNTIL`).
 */
export type WebSessionState = "pending" | "confirmed";
const PENDING_PREFIX = "pending:";

export async function issueWebSessionCookie(
  secret: string,
  email: string,
  state: WebSessionState,
): Promise<string> {
  const payload = state === "pending" ? `${PENDING_PREFIX}${email}` : email;
  const value = await signSessionCookie(secret, "poll-web", payload, WEB_SESSION_TTL_SEC);
  return buildSetCookieHeader(WEB_SESSION_COOKIE, value, WEB_SESSION_TTL_SEC);
}

/**
 * #14138: sessão `confirmed` emitida no navegador que CLICOU no link mágico
 * (`handleConfirmMerge`, magic-link.ts). Mora aqui, e não lá, pra manter o
 * invariante do #6293: `issueWebSessionCookie` só é chamado neste arquivo.
 * O único chamador é `handleConfirmMerge`, depois de consumir o token
 * one-time-use — o clique em si é a prova de posse.
 */
export function issueConfirmedSessionAfterMagicLink(secret: string, email: string): Promise<string> {
  return issueWebSessionCookie(secret, email, "confirmed");
}

export interface WebSession {
  email: string;
  /** true = e-mail sem posse provada — a identidade NÃO deve sobrepor o
   * token anônimo em `handleVote` (vote.ts), mas AINDA libera o jogo no gate
   * (`handleJogarPage`, jogar.ts). Vira `false` (`confirmed`) só quando
   * houver prova de posse deste navegador (`hasDevicePossessionProof`,
   * magic-link.ts, #6293/#14138) —
   * NUNCA por a Beehiiv/KV/Kit reportarem "active" (nenhuma dessas fontes
   * prova posse, ver docstring de `WebSessionState` acima). */
  pending: boolean;
}

/**
 * #4121: lê a sessão completa (e-mail + estado). `cookieHeader`
 * pode ser `null`/ausente (request sem `Cookie`, ou secret ausente — sem
 * `COOKIE_HMAC_SECRET` NUNCA há sessão válida, fail-closed).
 */
export async function readWebSession(
  secret: string | undefined,
  cookieHeader: string | null,
): Promise<WebSession | null> {
  if (!secret) return null;
  const raw = parseCookieHeader(cookieHeader, WEB_SESSION_COOKIE);
  if (!raw) return null;
  const result = await verifySessionCookie(secret, "poll-web", raw);
  if (!result.ok) return null;
  if (result.email.startsWith(PENDING_PREFIX)) {
    return { email: result.email.slice(PENDING_PREFIX.length), pending: true };
  }
  // #16374: assinatura sem contexto pode ter saído de outro Worker com o mesmo
  // segredo — libera o jogo, mas não vale como prova de posse.
  return { email: result.email, pending: result.legacy };
}

/**
 * Retrocompat: só o e-mail, independente do estado pending/confirmed — usado
 * pelos call sites que só precisam saber "existe sessão" (o gate por rodada
 * em `handleJogarPage`, jogar.ts, que libera o jogo pros dois estados) ou
 * exibir o e-mail sem aplicar override de identidade em escrita. NUNCA usar
 * este helper onde a distinção pending/confirmed importa (ex: override de
 * identidade em `handleVote`, vote.ts) — usar `readWebSession` ali.
 */
export async function readWebSessionEmail(
  secret: string | undefined,
  cookieHeader: string | null,
): Promise<string | null> {
  const session = await readWebSession(secret, cookieHeader);
  return session ? session.email : null;
}

export function clearWebSessionCookieHeader(): string {
  return buildClearCookieHeader(WEB_SESSION_COOKIE);
}

/** Cookie NÃO-httponly, lido/escrito pelo próprio JS de `jogar.ts` — conta
 * quantas rodadas este navegador já jogou (incrementado a cada voto, nunca
 * resetado). Não é sessão nem prova de identidade nenhuma, só um contador
 * client-controlled (o pior caso de abuso — limpar cookies pra "resetar" a
 * contagem — é exatamente o mesmo custo/benefício de qualquer paywall soft
 * baseado em localStorage; não é o mecanismo que protege o ranking,
 * `isValidWebToken`/o dedup por edição continuam sendo a defesa real).
 *
 * #4253 item 3: substitui o antigo `FREE_ROUND_COOKIE` (binário, "rodada
 * livre já usada", gate na transição rodada 1→2). O gate original (#4054)
 * era agressivo demais — cobrava e-mail a cada 1 rodada. Agora o servidor
 * decide pelo VALOR do contador (`roundsHitNudgeThreshold` abaixo) em vez de
 * só presença/ausência do cookie: 1ª cobrança só depois da 5ª rodada, e daí
 * em diante a cada 5 (10ª, 15ª...) — "nudge recorrente", nunca bloqueio
 * permanente (mesmo espírito do skip de #4109). */
export const ROUNDS_PLAYED_COOKIE = "eia_web_rounds_played";

/** A cada quantas rodadas o gate volta a aparecer (#4253 item 3). */
export const ROUNDS_NUDGE_INTERVAL = 5;

/** Pure: decide se a contagem de rodadas jogadas cruza um múltiplo do
 * intervalo de nudge — mesma checagem usada pelo servidor (`handleJogarPage`,
 * jogar.ts) e espelhada no client (`goNext`, renderJogarSequencePageHtml). */
export function roundsHitNudgeThreshold(count: number): boolean {
  return count > 0 && count % ROUNDS_NUDGE_INTERVAL === 0;
}

/** Cadastro/verificação: N tentativas por IP por janela — mesmo teto de
 * `GATE_RATE_LIMIT` (#4052, `workers/cursos/src/gate.ts`). */
export const GATE_RATE_LIMIT = 8;
export const GATE_RATE_WINDOW_SEC = 3600; // 1h

export function checkGateRateLimit(kv: KVNamespace, ip: string): Promise<RateLimitResult> {
  return checkKvRateLimit(kv, `rl:jogar-gate:${ip}`, GATE_RATE_LIMIT, GATE_RATE_WINDOW_SEC);
}

/** `json()` de `index.ts` não aceita headers extras (diferente do homônimo em
 * `workers/cursos/src/index.ts`, #4052) — este worker nunca precisou setar
 * cookie antes do gate. Wrapper local só pra esses 2 call sites que precisam
 * de `Set-Cookie` junto com o corpo JSON. */
function jsonWithCookie(data: unknown, status: number, env: Env, setCookie: string): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env), "Set-Cookie": setCookie },
  });
}

export type GateCheckResult = "active" | "not_active";

/**
 * Verifica se `email` é assinante ATIVO da diar.ia.br.
 *
 * **#6048 — não é mais primário/secundário.** Consulta as TRÊS fontes
 * configuradas (KV, Beehiiv, Kit) em paralelo e une os vereditos: qualquer
 * uma dizendo "active" basta, e nenhuma é pulada — ver
 * `checkWebSubscriberDetailed` abaixo pro porquê e pra semântica de falha.
 *
 * A fonte Kit é o que faz quem cadastrou pelos funis migrados (#6127/#6131)
 * parar de votar como não-assinante.
 *
 * Nunca lança; ausência de qualquer verificação disponível cai em
 * `"not_active"` — o form de cadastro inline cobre esse caso (#4052).
 */
export async function checkWebSubscriber(env: Env, email: string): Promise<GateCheckResult> {
  const { state } = await checkWebSubscriberDetailed(env, email);
  return state === "active" ? "active" : "not_active";
}

/**
 * #6048 — a mesma verificação, preservando de ONDE veio a resposta e quais
 * fontes falharam.
 *
 * Existe separado de `checkWebSubscriber` porque o `GateCheckResult` binário
 * ("active"/"not_active") apaga a distinção que a decisão do editor exige
 * registrar: **fonte fora do ar não é "não-assinante"**. O gate em si segue
 * binário (o fallback documentado do #4052 — mostrar o form de cadastro — é
 * seguro e não muda), mas quem quiser logar/medir degradação usa esta.
 *
 * Consulta as TRÊS fontes sempre, sem curto-circuito no primeiro `active`:
 * o custo é uma requisição a mais num caminho já assíncrono, e em troca o
 * `failedSources` não mente por omissão — curto-circuitar esconderia uma
 * fonte quebrada justamente nos casos em que tudo pareceu funcionar.
 */
export async function checkWebSubscriberDetailed(env: Env, email: string): Promise<UnionOutcome> {
  const tarefas: { source: string; run: () => Promise<SubscriberVerifyState> }[] = [];

  if (env.SUBSCRIBERS_KV) {
    const kv = env.SUBSCRIBERS_KV;
    tarefas.push({ source: "kv", run: () => verifySubscriberViaKv(kv, email) });
  }

  if (env.BEEHIIV_API_KEY && env.BEEHIIV_PUBLICATION_ID) {
    const key = env.BEEHIIV_API_KEY;
    const pub = env.BEEHIIV_PUBLICATION_ID;
    const baseUrl = env.BEEHIIV_API_URL;
    tarefas.push({ source: "beehiiv", run: () => verifySubscriberViaBeehiivByEmail(key, pub, email, { baseUrl }) });
  }

  // #6048 — sem esta fonte, quem cadastrou pelo Kit (funis já migrados em
  // #6127/#6131) vota como não-assinante. Era o buraco que fechava a issue.
  if (env.KIT_API_KEY) {
    const key = env.KIT_API_KEY;
    tarefas.push({ source: "kit", run: () => verifySubscriberViaKitByEmail(key, email) });
  }

  // Em PARALELO (achado P2 do review da PR #6208). "Nunca curto-circuitar" —
  // que é o ponto da issue — NÃO implica correr em série: as 3 fontes são
  // independentes, nenhuma decide se a próxima roda. Em série pagávamos a
  // SOMA das latências em todo gate check, inclusive no caso mais comum
  // (assinante já no KV, que antes nem tocava a rede).
  //
  // `allSettled` e não `all`: uma rejeição não pode derrubar as outras duas.
  // `verifySubscriberViaKv` é a única que ainda pode lançar (não tem
  // try/catch próprio, ao contrário das duas de rede) — aqui ela degrada pra
  // `verification_failed`, coerente com o invariante desta issue: fonte
  // quebrada nunca vira "não-assinante".
  const settled = await Promise.allSettled(tarefas.map((t) => t.run()));
  const results: SourceResult[] = settled.map((r, i) => ({
    source: tarefas[i].source,
    state: r.status === "fulfilled" ? r.value : "verification_failed",
  }));

  return resolveSubscriberUnionDetailed(results);
}

/** Mesmo regex de forbidden-chars/formato de `isValidVoteEmailFormat` (lib.ts)
 * — reusado direto (já é local a este worker, sem necessidade de espelho). */
export const isValidEmailFormat = isValidVoteEmailFormat;

/**
 * Handler `POST /jogar/gate/verify` — só verificação (sem criar assinante).
 * Honeypot silencioso (mesmo padrão de `subscribe.ts` #3580): campo `website`
 * preenchido devolve `not_active` fake, sem sinalizar detecção ao bot.
 *
 * #6293: `checkWebSubscriber` retornando "active" só prova que o e-mail EXISTE
 * como contato ativo (Beehiiv/KV) — desde o #5095 (`double_opt_override: "off"`
 * em `subscribeToBeehiiv`), isso não exige nenhuma confirmação de posse, então
 * não é mais base pra `confirmed`. `confirmed` agora exige prova de posse
 * DESTE navegador (`hasDevicePossessionProof`, magic-link.ts, #14138): o
 * cookie de nonce recebido ao pedir o link precisa ter sido confirmado por um
 * clique no link, para o mesmo e-mail. Sem a prova, o gate
 * ainda libera o jogo normalmente (`pending` já libera — `handleJogarPage`),
 * só não sobrepõe a identidade de voto em `vote.ts`.
 */
export async function handleJogarGateVerify(request: Request, env: Env): Promise<Response> {
  const ip = clientIpFromRequest(request);
  const rl = await checkGateRateLimit(env.POLL, ip);
  if (!rl.allowed) return json({ ok: false, error: "rate_limited" }, 429, env);

  let body: { email?: unknown; website?: unknown };
  try {
    body = (await request.json()) as { email?: unknown; website?: unknown };
  } catch {
    return json({ ok: false, error: "invalid_body" }, 400, env);
  }
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return json({ ok: false, error: "not_active" }, 200, env);
  }
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!email || !isValidEmailFormat(email)) return json({ ok: false, error: "invalid_email" }, 400, env);
  // #4121 (achado relacionado, mesma issue): domínio reservado da identidade
  // anônima do brand `web` (`@web.eia.diaria.local`) nunca pode virar
  // identidade "verificada" pelo gate — mesmo guard que `vote.ts`/#3976/#4011
  // já aplicam na ESCRITA do voto. `isValidEmailFormat` só valida a FORMA
  // genérica, não distingue esse domínio reservado de um e-mail comum.
  if (isAnonymousWebIdentity(email)) return json({ ok: false, error: "invalid_email" }, 400, env);

  const result = await checkWebSubscriber(env, email);
  if (result !== "active") return json({ ok: false, error: "not_active" }, 200, env);

  if (!env.COOKIE_HMAC_SECRET) return json({ ok: false, error: "gate_unavailable" }, 503, env);
  // #6293: "active" na Beehiiv/KV deixou de provar posse (#5095) — só a
  // sessão CONFIRMED quando há prova de posse (magic link, #3996); caso
  // contrário `pending`, que já libera o gate (handleJogarPage) mas nunca
  // sobrepõe identidade em vote.ts.
  //
  // #14138: a prova é do DISPOSITIVO, não do e-mail. Antes, um marcador por
  // e-mail (sem TTL) fazia qualquer navegador que digitasse um e-mail que já
  // provou posse uma vez receber `confirmed` — tomada de identidade. Agora
  // só promove quando o cookie de nonce DESTE navegador (recebido ao pedir o
  // link, `handleOrphanIdentify`) foi provado, pelo clique, para ESTE e-mail.
  // Leitura pelo prefixo do brand `web`: `/confirm-merge?brand=web` grava a
  // prova com `bEnv`, e esta rota recebe o `env` cru.
  //
  // Achado do review: `checkWebSubscriber` (acima) é documentado como
  // "nunca lança" — a leitura da prova de posse não tinha essa garantia, e um
  // KV.get que lançasse derrubava o endpoint inteiro com 500, inclusive o
  // caminho que só emitiria `pending` (que é o que deixa a pessoa continuar
  // jogando). Falha aqui sempre degrada pro lado seguro: nunca emite
  // `confirmed` sem prova, só perde a promoção nesta chamada (a próxima
  // visita ao gate tenta de novo).
  let possessionProven = false;
  try {
    const nonce = parseCookieHeader(request.headers.get("Cookie"), POSSESSION_NONCE_COOKIE);
    possessionProven = await hasDevicePossessionProof(brandedNamespace(env.POLL, brandKvPrefix("web")), nonce, email);
  } catch (e) {
    console.error(JSON.stringify({ event: "gate_possession_check_failed", error: String(e) }));
  }
  const setCookie = await issueWebSessionCookie(env.COOKIE_HMAC_SECRET, email, possessionProven ? "confirmed" : "pending");
  return jsonWithCookie({ ok: true }, 200, env, setCookie);
}

export interface GateSubscribeDeps extends SubscribeDeps {}

/**
 * Handler `POST /jogar/gate/subscribe` — cadastro inline no MESMO mecanismo
 * de `POST /jogar/subscribe` (#3580: honeypot + rate-limit + double opt-in
 * via Beehiiv), aqui com `source` (UTM próprio, `resolveSubscribeUtm`) e
 * emissão de cookie de sessão IMEDIATA no sucesso — a confirmação da Beehiiv
 * segue em paralelo (double opt-in), o cookie NÃO espera por ela (decisão do
 * editor, #4054: a fricção de esperar clique em e-mail mataria a conversão
 * do gate).
 *
 * #4578: `source` no corpo do POST (opcional, default `"jogar-gate"`) —
 * antes era FIXO `"jogar-gate"` porque só a tela de gate por rodada
 * (`renderJogarGatePage`) chamava este endpoint. A caixa unificada do gate
 * no pós-voto de `/jogar?from=post-web` (`renderJogarGateBoxBlock` abaixo)
 * reusa o MESMO endpoint mas manda `source: "jogar-postweb"` — dois pontos
 * de entrada, atribuição separada. Igual a `resolveSubscribeUtm` (subscribe.ts),
 * `source` desconhecido/ausente nunca lança — cai no default explícito deste
 * handler (não no default GENÉRICO `"jogar"` de `resolveSubscribeUtm`, que
 * mediria errado o funil da tela de gate por rodada).
 *
 * #4253 item 4: `optin` deixa de ser pré-requisito. Identidade de ranking
 * (a promessa do gate) e assinatura da newsletter são coisas DIFERENTES —
 * amarrar as duas fazia quem só queria continuar jogando (sem newsletter)
 * ficar barrado sem saída real. Sem `optin`: pula a Beehiiv inteiramente e
 * emite sessão `pending` (NUNCA `confirmed` — achado do review consolidado:
 * `confirmed` é o marcador que `handleVote`/vote.ts usa pra SOBREPOR a
 * identidade do voto pelo e-mail da sessão, sem exigir o token anônimo de
 * novo — reservado, desde o #6293, pra quando o e-mail PROVOU posse de
 * verdade via magic link (`hasDevicePossessionProof`, magic-link.ts, #14138).
 * `checkWebSubscriber` achando "active"/a Beehiiv aceitar o cadastro NÃO
 * conta mais — desde o #5095 (`double_opt_override: "off"`) isso só prova
 * que existe um contato com aquele endereço, nunca que quem cadastrou é o
 * dono dele. Sem `optin` não existe verificação NENHUMA — nenhum contato foi
 * criado, nenhum e-mail foi enviado, é só um e-mail digitado. Emitir
 * `confirmed` aqui reabriria a vulnerabilidade que o #4121 fechou: qualquer
 * um digitando o e-mail de outra pessoa herdaria a identidade de voto dela
 * sem nunca provar posse. `pending` ainda libera o gate normalmente — ver
 * `handleJogarPage`/#4121, que já trata pending e confirmed igual pra esse
 * fim — a identidade de RANKING de verdade vem do merge via
 * `POST /jogar/identify` (`identifyAfterGate`, #4253 item 6), que não
 * depende do estado desta sessão). Com `optin`: tenta a Beehiiv; a sessão
 * sai `pending` e FICA `pending` mesmo depois da Beehiiv aceitar o cadastro
 * — a única promoção pending→confirmed é via magic link (#6293, ver bloco
 * abaixo e a docstring de `WebSessionState`).
 */
export async function handleJogarGateSubscribe(
  request: Request,
  env: Env,
  deps: GateSubscribeDeps = {},
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const raw = await request.text();
  let parsed: { name?: unknown; email?: unknown; optin?: unknown; website?: unknown; source?: unknown };
  const ct = (request.headers.get("Content-Type") ?? "").toLowerCase();
  if (ct.includes("application/json")) {
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      parsed = {};
    }
  } else {
    const params = new URLSearchParams(raw);
    parsed = {
      name: params.get("name") ?? "",
      email: params.get("email") ?? "",
      optin: params.get("optin") ?? "",
      website: params.get("website") ?? "",
      source: params.get("source") ?? "",
    };
  }

  const honeypot = typeof parsed.website === "string" ? parsed.website.trim() : "";
  if (honeypot) return json({ ok: true }, 200, env);

  const optinRaw = parsed.optin;
  const optin = optinRaw === true || optinRaw === "on" || optinRaw === "true" || optinRaw === "1" || optinRaw === "yes";

  const email = typeof parsed.email === "string" ? parsed.email.trim().toLowerCase() : "";
  if (!isValidEmailFormat(email)) return json({ ok: false, error: "invalid_email" }, 400, env);
  // #4121 (achado relacionado): mesmo guard do handler de verify acima —
  // sem ele, se a Beehiiv aceitasse criar assinatura pra este domínio
  // reservado (validação só de sintaxe, sem checar MX), o atacante receberia
  // um cookie "confirmado" cujo e-mail herda o domínio da identidade anônima.
  if (isAnonymousWebIdentity(email)) return json({ ok: false, error: "invalid_email" }, 400, env);
  const name = typeof parsed.name === "string" ? parsed.name.trim().slice(0, 100) : "";

  // #16560: só o opt-in dispara e-mail a terceiros; jogar sem assinar segue livre.
  if (optin && isBotSignup(request)) {
    console.log(JSON.stringify({ event: "signup_blocked_bot", country: signupCountry(request) }));
    return json({ ok: false, error: "signup_blocked" }, 403, env);
  }

  const ip = clientIpFromRequest(request);
  const rl = await checkGateRateLimit(env.POLL, ip);
  if (!rl.allowed) return json({ ok: false, error: "rate_limited" }, 429, env);

  // #4253 item 4: sem opt-in, pula a Beehiiv inteiramente — identidade de
  // ranking não depende de assinar a newsletter. Sessão sai `pending`, NUNCA
  // `confirmed` (achado do review consolidado — ver docstring da função):
  // sem qualquer verificação, `confirmed` sobreporia a identidade do voto
  // (vote.ts) pra um e-mail nunca provado. `pending` já libera o gate
  // normalmente; a identidade de ranking de verdade vem do merge via
  // /jogar/identify (item 6), independente deste cookie.
  if (!optin) {
    if (!env.COOKIE_HMAC_SECRET) return json({ ok: false, error: "gate_unavailable" }, 503, env);
    const setCookie = await issueWebSessionCookie(env.COOKIE_HMAC_SECRET, email, "pending");
    return jsonWithCookie({ ok: true }, 200, env, setCookie);
  }

  // #4578: `source` do corpo do POST, default "jogar-gate" (tela de gate por
  // rodada, comportamento pré-#4578 preservado — não manda esse campo).
  const sourceRaw = typeof parsed.source === "string" ? parsed.source.trim() : "";
  const utm = resolveSubscribeUtm(sourceRaw || "jogar-gate");
  // #6291: seleção de backend via a ÚNICA função exportada — ver docstring
  // de `subscribeViaConfiguredBackend` em subscribe.ts.
  const result = await subscribeViaConfiguredBackend(env, { name, email, country: signupCountry(request) }, fetchImpl, utm);
  if (!result.ok) {
    if (result.reason === "not_configured") return json({ ok: false, error: "subscribe_unavailable" }, 503, env);
    return json({ ok: false, error: "subscribe_failed" }, 502, env);
  }

  if (!env.COOKIE_HMAC_SECRET) {
    // Assinou de verdade na Beehiiv, mas o worker não consegue emitir sessão
    // (secret ausente) — ainda assim 200 (o cadastro FOI feito), sem cookie.
    // O leitor precisa confirmar o opt-in E revisitar depois que o editor
    // configurar o secret pra ver a sessão persistir.
    return json({ ok: true, sessionUnavailable: true }, 200, env);
  }
  // #4121: `subscribeToBeehiiv` só confirma sucesso HTTP da CRIAÇÃO — o
  // status real ainda pode não ser `active`. #5095: este fluxo manda
  // `double_opt_override: "off"`, então a Beehiiv não exige confirmação por
  // e-mail pra ativar o contato — mas isso deixou de ser prova de posse
  // (#6293): o cookie sai "pending" e FICA pending mesmo depois da Beehiiv
  // confirmar "active" — libera continuar jogando (o gate só quer saber
  // "existe sessão"), mas nunca sobrepõe a identidade em `/vote` (vote.ts)
  // sozinho. A única promoção pending→confirmed é via magic link (#3996):
  // a pessoa clica no link de `/jogar/identify` (`handleConfirmMerge`,
  // magic-link.ts): o navegador que clicou já sai `confirmed`, e o que
  // pediu o link é promovido numa revisita a `/jogar/gate/verify` pelo
  // cookie de nonce (`hasDevicePossessionProof`, #14138).
  const setCookie = await issueWebSessionCookie(env.COOKIE_HMAC_SECRET, email, "pending");
  return jsonWithCookie({ ok: true }, 200, env, setCookie);
}

/**
 * Pure: HTML da tela de entrada do caminho B — mesmo form serve os dois
 * fluxos (login OU cadastro): o JS tenta `/jogar/gate/verify` primeiro; se
 * `not_active`, re-submete o MESMO e-mail (+ nome opcional + opt-in) pra
 * `/jogar/gate/subscribe`. Mesmo DS canônico (`ds-tokens.generated.ts`) do
 * resto do worker.
 */
export function renderJogarGatePage(
  identifyContextEdition: string | null,
  navigationTargetEdition: string | null = null,
): string {
  // #4253 item 6: repassado pro script (via JSON.stringify abaixo) como
  // `edition` do POST /jogar/identify — deriva o índice MENSAL do merge
  // (score-by-month:{slug}:{email}), que é o que o leaderboard público
  // (period="month") de fato lê. Sem isso o merge ainda funciona (só o score
  // GLOBAL é migrado na hora; o mensal se autocorrige no próximo voto via
  // sync(), ver identityFormScript/jogar.ts), mas o jogador veria "você ainda
  // não aparece no ranking" por mais 1 rodada — o mesmo sintoma do bug
  // original, só que temporário em vez de permanente.
  // #16369: os dois chamadores (handleJogarPage e /jogar/gate) passam valor de
  // query string; fora do formato de edição, é tratado como ausente.
  const gateEdition = identifyContextEdition && AAMMDD_RE.test(identifyContextEdition) ? identifyContextEdition : "";
  // #4268 (achado ao vivo, editor, 260728): o gate encontrado NO MEIO da
  // sequência (goNext em jogar.ts) repassa `edition=editions[0]` pra cá —
  // mas isso é só o contexto do identify acima (GATE_EDITION), NUNCA deveria
  // ir pro alvo de navegação abaixo. `handleJogarPage` roda o check de gate
  // PRIMEIRO — só depois, se o gate liberar a request (skip_gate=1 OU
  // sessão já válida), despacha pra página de UMA edição só (sem
  // next-round) sempre que a URL tiver `?edition=`, sem saber se esse valor
  // veio de um link legítimo pra uma edição específica ou só do contexto do
  // identify que acabou de passar pelo gate. Antes deste fix, a navegação
  // pós-gate (skip OU sucesso) ainda carregava `edition=editions[0]` —
  // exatamente a request seguinte que o gate libera — então caía direto
  // nesse dispatch de edição única, jogando o jogador pra fora da sequência
  // de 23 rodadas. Se editions[0] já tinha voto de uma sessão anterior (bem
  // provável pra quem testa o jogo com frequência), o /vote respondia "já
  // votou" sem nenhum caminho de volta — dead end reproduzido ao vivo. Fix:
  // a navegação pós-gate (skip OU sucesso) volta SEMPRE pra `/jogar` puro
  // (sequência), nunca carrega `edition` — só GATE_EDITION (acima) continua
  // levando o contexto pro identify, que é o único lugar que precisa dele.
  // Parâmetro renomeado de `edition` pra `identifyContextEdition`
  // (achado do review consolidado): o nome genérico convidava reincidência
  // — nada no tipo distinguia "contexto do identify" de "destino de
  // navegação", e o único guard contra reusar o valor errado era este
  // comentário.
  //
  // #4271 (fix — resolve o tradeoff aceito no #4268/#4269): quem chega no
  // gate via um link de edição única de verdade (ponte clarice/arquivo,
  // jogar.ts ~linha 2190, #3524/#3578) precisa voltar pra ESSA edição
  // específica pós-skip/cadastro, não pra sequência genérica. `handleJogarPage`
  // agora diferencia as duas origens na URL de entrada por NOME de param, não
  // mais reusando `edition=` pros dois papéis: `seq_ctx_edition=` (setado só
  // por goNext(), jogar.ts, quando o gate dispara NO MEIO da sequência) é
  // SÓ contexto do identify, nunca destino de navegação — preserva o fix do
  // #4268 (nunca reabre o dead end); `edition=` sobrevive na request de
  // entrada SÓ quando a navegação já era, de fato, pra uma edição única (sem
  // `seq_ctx_edition=` concorrente) — nesse caso é ao mesmo tempo o contexto
  // do identify E o destino que `navigationTargetEdition` (parâmetro novo
  // desta função) propaga pro skip-link e pro goToGame() abaixo.
  // `navigationTargetEdition` nulo (default, e sempre o caso da sequência)
  // preserva 100% o comportamento do #4268/#4269 sem mudança nenhuma.
  // #4109 (achado ao vivo 260727, editor): o gate original (#4054) bloqueava
  // sem saída — quem não queria assinar ficava travado na tela. Link de skip
  // manda `skip_gate=1`, único-uso por navegação (handleJogarPage abaixo só
  // lê esse param nesta request específica, não grava cookie/sessão nenhuma)
  // — a próxima transição de rodada volta a checar o servidor e pode gatear
  // de novo (nudge recorrente, não permanente; decisão do editor).
  const navSuffix = navigationTargetEdition && AAMMDD_RE.test(navigationTargetEdition) ? `&edition=${encodeURIComponent(navigationTargetEdition)}` : "";
  const skipHref = `/jogar?v=${Date.now()}&skip_gate=1${navSuffix}`;
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>É IA? | Entrar no ranking</title>
<style>
  body { font-family: ${DS_FONTS.sans}; font-size: 17px; max-width: 480px; margin: 60px auto; padding: 0 20px; text-align: center; color: ${DS_COLORS.ink}; background: ${DS_COLORS.paper}; }
  h1 { font-family: ${DS_FONTS.serif}; font-size: 1.5rem; line-height: 1.4; margin: 0 0 12px 0; }
  p.explain { font-size: 0.95rem; line-height: 1.5; margin: 0 0 24px 0; }
  form { display: flex; flex-direction: column; gap: 10px; text-align: left; }
  input[type=email], input[type=text] { padding: 10px 12px; border: 1px solid ${DS_COLORS.rule}; border-radius: 4px; font-size: 0.95rem; font-family: ${DS_FONTS.sans}; }
  label.optin { font-size: 0.85rem; display: flex; gap: 6px; align-items: flex-start; }
  button { padding: 10px 16px; background: ${DS_COLORS.ink}; color: ${DS_COLORS.paper}; border: none; border-radius: 4px; font-weight: 600; cursor: pointer; font-family: ${DS_FONTS.sans}; }
  .website { position: absolute; left: -9999px; }
  #gate-msg { margin-top: 10px; min-height: 1.2em; }
  #gate-msg.err { padding: 12px 14px; font-size: 0.95rem; font-weight: 700; color: ${DS_COLORS.ink}; background: #FBECEC; border: 1px solid #E3B4B4; border-radius: 4px; }
  #gate-msg.info { font-size: 0.9rem; color: ${DS_COLORS.ink}; opacity: 0.75; }
  .skip-link { display: block; margin-top: 18px; font-size: 0.9rem; opacity: 0.75; }
</style>
</head>
<body>
<h1>Quer disputar o ranking?</h1>
<p class="explain">Com seu e-mail a gente guarda seus acertos e te coloca no ranking público do mês. Já assina a ${applyBrandWordmark("diar.ia.br")}? Entre direto. Continuar jogando sem cadastrar também vale. É só seguir.</p>
<form id="gate-form">
  <input type="text" name="website" class="website" tabindex="-1" autocomplete="off">
  <input type="text" name="name" placeholder="Seu nome ou apelido" required>
  <input type="email" name="email" placeholder="seu@email.com" required>
  <label class="optin"><input type="checkbox" name="optin" value="1"> Quero receber a ${applyBrandWordmark("diar.ia.br")} — newsletter diária e gratuita que resume as principais notícias e tutoriais de IA em 5 minutos de leitura, direto no seu e-mail.</label>
  <button type="submit">Entrar no ranking</button>
</form>
<p id="gate-msg"></p>
<a class="skip-link" href="${skipHref}">Continuar sem cadastrar</a>
<script>
(function () {
  var form = document.getElementById("gate-form");
  var msg = document.getElementById("gate-msg");
  var GATE_EDITION = ${jsonForScript(gateEdition)};
  function setMsg(text, cls) {
    msg.textContent = text;
    msg.className = cls || "";
  }
  // #4253 item 6: token anônimo é read-ONLY aqui (nunca cria um novo) —
  // quem chega no gate já votou pelo menos 1 rodada, então o token já
  // existe (mesmo padrão de leitura de /jogar/arquivo, jogar.ts).
  function readCookie(name) {
    var m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  }
  function getAnonEmail() {
    var token = null;
    try { token = window.localStorage.getItem("eia_web_token"); } catch (e) {}
    if (!token) token = readCookie("eia_web_token");
    return token ? token + "@" + ${jsonForScript(WEB_TOKEN_DOMAIN)} : "";
  }
  // #4253 item 6 (bugfix): aciona a MESMA máquina de identificação que o
  // form de identidade do jogo já usa (POST /jogar/identify, identify.ts) —
  // mergeia o histórico anônimo pro e-mail, grava o nickname a partir do
  // nome, e preserva a proteção contra histórico órfão (#3996: se este
  // e-mail já tem ranking sob outro device/token, NÃO mergeia na hora — a
  // resposta vem com pending=true e um e-mail de confirmação é enviado
  // separadamente). optin é SEMPRE false aqui — o opt-in de newsletter já
  // foi resolvido por gate/verify ou gate/subscribe antes desta chamada;
  // repassar true duplicaria a tentativa de assinatura na Beehiiv.
  // Retorna { pending: boolean } — nunca lança. pending=true só quando o
  // servidor confirmou histórico órfão (#3996); qualquer falha de rede/parse
  // vira pending=false (achado do review consolidado: antes o caller não
  // tinha como diferenciar "confirmação por e-mail pendente" de "deu erro,
  // mas segue o jogo igual" — os dois casos redirecionavam em silêncio pro
  // jogo sem explicar nada, mesmo já existindo a mensagem certa pra isso em
  // identityFormScript/jogar.ts).
  // #16370: apelido recusado não perde a identificação; repete sem nome.
  function identifyAfterGate(email, name) {
    var anonEmail = getAnonEmail();
    if (!anonEmail || typeof window.fetch !== "function") return Promise.resolve({ pending: false });
    return window.fetch("/jogar/identify?brand=web", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, email: email, anonEmail: anonEmail, optin: false, edition: GATE_EDITION }),
    }).then(function (res) {
      return res.json().then(function (d) { return d; }, function () { return null; });
    }).then(function (d) {
      if (name && d && (d.error === "nickname_taken" || d.error === "invalid_name")) return identifyAfterGate(email, "");
      // pending=true = histórico órfão detectado, merge aguardando
      // confirmação por link mágico — NÃO marca como identificado ainda
      // (mesma disciplina de identityFormScript/jogar.ts).
      if (d && d.ok && d.pending) return { pending: true };
      if (d && d.ok) {
        try { window.localStorage.setItem("eia_web_identified_email", email); } catch (e) {}
      }
      return { pending: false };
    }).catch(function () { return { pending: false }; });
  }
  function goToGame() {
    // #4271: mesmo navSuffix computado server-side acima (embutido como
    // string literal via JSON.stringify) — vazio na sequência (#4268 intocado),
    // "&edition=X" só quando o gate foi alcançado via link de edição única
    // de verdade.
    window.location.href = "/jogar?v=" + Date.now() + ${jsonForScript(navSuffix)};
  }
  // Achado do review consolidado: sem isso, um histórico órfão (#3996)
  // redirecionava em silêncio pro jogo, sem avisar que o merge ficou
  // pendente de confirmação por e-mail — mesma mensagem que
  // identityFormScript (jogar.ts) já usa pro caso equivalente. A sessão do
  // gate (verify/subscribe) já libera o jogo de qualquer forma — quem quiser
  // seguir sem esperar clica no link de skip abaixo.
  function afterIdentify(result) {
    if (result && result.pending) {
      setMsg("Quase lá! Enviamos um e-mail de confirmação: clique no link pra migrar seu histórico e entrar no ranking. Enquanto isso, toque em 'Continuar sem cadastrar' abaixo pra seguir jogando.", "info");
      return;
    }
    goToGame();
  }
  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var email = form.email.value.trim();
    var name = form.name.value.trim();
    var optin = form.optin.checked;
    var website = form.website.value;
    // #4253 (achado do review consolidado): nome é OBRIGATÓRIO (atributo
    // required acima cobre o caminho normal do navegador, este check cobre
    // qualquer submit programático que pule a validação nativa). Sem isso,
    // identifyAfterGate chamaria /jogar/identify com name="" pra uma
    // identificação de PRIMEIRA VEZ — e identify.ts só roda a checagem de
    // histórico órfão (#3996) quando name não é vazio (a premissa lá é que
    // name="" só vem do re-sync silencioso automático de um device JÁ
    // linkado, nunca de um submit humano explícito). Sem esta validação, um
    // e-mail já identificado sob OUTRO device seria mergeado na hora, sem
    // confirmação por link mágico — reabrindo exatamente o que o #3996 fechou.
    if (!name) { setMsg("Digite seu nome ou apelido.", "err"); return; }
    setMsg("Verificando…", "info");
    // #4253 item 6: handleJogarGateVerify (web-gate.ts) não LÊ o campo name —
    // vai só pra identifyAfterGate logo abaixo, se a verificação der certo.
    // Mantido no corpo por paridade com o subscribe (mesmo shape nos 2 POSTs).
    fetch("/jogar/gate/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email, name: name, website: website }),
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (data.ok) { return identifyAfterGate(email, name).then(afterIdentify); }
      // #4253 item 4: opt-in deixa de ser pré-requisito pra continuar — sem
      // e-mail assinante confirmado, tenta cadastrar (com ou sem newsletter,
      // gate/subscribe decide server-side a partir de optin).
      return fetch("/jogar/gate/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email, name: name, optin: optin, website: website }),
      }).then(function (r2) { return r2.json(); }).then(function (data2) {
        if (data2 && data2.ok && !data2.sessionUnavailable) { return identifyAfterGate(email, name).then(afterIdentify); }
        if (data2 && data2.ok && data2.sessionUnavailable) { setMsg("Assinatura feita! Confirme o e-mail que te enviamos, depois é só voltar aqui pra continuar jogando.", "err"); return; }
        setMsg("Não deu, tente de novo em instantes.", "err");
      });
    }).catch(function () { setMsg("Erro de conexão. Tente de novo.", "err"); });
  });
})();
</script>
</body>
</html>`;
}

/**
 * Pure (#4578): HTML da CAIXA UNIFICADA do gate revelada no pós-voto de
 * `/jogar?from=post-web` — MESMO form de `renderJogarGatePage` acima (nome
 * obrigatório + e-mail + checkbox OPCIONAL de newsletter), mas como bloco
 * EMBUTIDO na página de voto único (`renderJogarPageHtml`, jogar.ts) em vez
 * de página inteira: aqui o gate vem DEPOIS do voto (a pessoa já jogou),
 * nunca antes (mostrar antes seria pedir e-mail de quem ainda nem votou —
 * mesma disciplina anti-spoiler do resto do produto).
 *
 * ids PRÓPRIOS (`jogar-gate-box`/`jogar-gate-box-note`) — deliberadamente
 * DISTINTOS do form de identidade (#3975, `jogar-identity-form`/
 * `jogar-identified-note`, `renderIdentityFormBlock` em jogar.ts): a página
 * só renderiza UM dos dois por vez (nunca os dois — decisão do editor #4578,
 * "não consolidar os 3 blocos atuais em todo pós-voto", só substituir NESTE
 * caminho específico quando `from=post-web`), e ids distintos deixam
 * inequívoco no DOM/nos testes qual dos dois foi de fato renderizado. O
 * script PRINCIPAL de `renderJogarPageHtml` resolve QUAL id observar
 * server-side (`postWeb ? "jogar-gate-box" : "jogar-identity-form"`) — o
 * resto da lógica de reveal/hide/sync é idêntica nos 2 casos.
 *
 * Wiring client-side em `jogarGateBoxScript()` abaixo — verify→subscribe→
 * identify, reusando os MESMOS 3 endpoints do gate por rodada
 * (`/jogar/gate/verify`, `/jogar/gate/subscribe` com `source: "jogar-postweb"`,
 * `/jogar/identify`) — nunca duplica a lógica de verificação/cadastro, só a
 * apresentação (bloco embutido vs. página inteira) e o `source` de UTM.
 */
export function renderJogarGateBoxBlock(): string {
  return `<form id="jogar-gate-box" class="signup-form" hidden novalidate>
  <p class="signup-text">Quer entrar no ranking? Deixe seu nome e e-mail — se você já assina a ${applyBrandWordmark("diar.ia.br")}, é só isso.</p>
  <label class="signup-field"><span>Nome ou apelido</span><input type="text" name="name" autocomplete="name" maxlength="100" required></label>
  <label class="signup-field"><span>E-mail</span><input type="email" name="email" autocomplete="email" maxlength="254" required></label>
  <div class="signup-hp" aria-hidden="true"><label>Deixe em branco<input type="text" name="website" tabindex="-1" autocomplete="off"></label></div>
  <label class="signup-optin"><input type="checkbox" name="optin" value="on"> Quero receber a ${applyBrandWordmark("diar.ia.br")} — newsletter gratuita com as novidades de IA e como usar melhor as IAs, 5 minutos por dia, seg-sex.</label>
  <button type="submit" class="signup-btn">Entrar no ranking</button>
  <p class="signup-note">Já assina? Some com o mesmo e-mail e pronto — sem cadastrar de novo.</p>
  <p class="signup-status" role="status" aria-live="polite" hidden></p>
</form>
<p id="jogar-gate-box-note" class="identified-note" hidden></p>`;
}

/**
 * Pure (#4578): script (IIFE) da caixa unificada do gate embutida no pós-voto
 * de `/jogar?from=post-web` (`renderJogarGateBoxBlock` acima). Encadeia
 * verify → subscribe → identify — mesma sequência de `renderJogarGatePage`
 * (página inteira), aqui SEM navegação (goToGame()/skip-link não fazem
 * sentido: a pessoa já está na página certa, já votou, só falta confirmar o
 * cadastro — sucesso só esconde o form e mostra uma nota, mesmo padrão do
 * `identityFormScript` que este bloco substitui nesse caminho).
 *
 * Reusa a mesma classe "signup-*"/mesma `IDENTITY_KEY` de localStorage do
 * form de identidade (#3975, `identityFormScript` em jogar.ts) — só os ids
 * do form/nota são PRÓPRIOS (`jogar-gate-box`/`jogar-gate-box-note`, ver
 * rationale em `renderJogarGateBoxBlock` acima). O chamador
 * (`renderJogarPageHtml`) escolhe UM dos dois scripts, nunca os dois juntos.
 *
 * `source` (default "jogar-postweb") — parametrizado como
 * `inlineSignupScript` (jogar.ts), mesmo padrão do resto do arquivo, embora
 * hoje só exista 1 call site real.
 */
export function jogarGateBoxScript(source: string = "jogar-postweb"): string {
  return `<script>
(function () {
  var IDENTITY_KEY = "eia_web_identified_email";
  function getIdentifiedEmail() {
    try { return window.localStorage.getItem(IDENTITY_KEY); } catch (e) { return null; }
  }
  function setIdentifiedEmail(email) {
    try { window.localStorage.setItem(IDENTITY_KEY, email); } catch (e) {}
  }
  var form = document.getElementById("jogar-gate-box");
  var note = document.getElementById("jogar-gate-box-note");
  if (!form) return;

  var identified = getIdentifiedEmail();
  if (identified) {
    form.hidden = true;
    if (note) { note.hidden = false; note.textContent = "Você está no ranking como " + identified + "."; }
  }

  var status = form.querySelector(".signup-status");
  function setStatus(msg, ok) {
    if (!status) return;
    status.hidden = false;
    status.textContent = msg;
    status.className = "signup-status" + (ok ? " ok" : " err");
  }
  function val(sel) { var el = form.querySelector(sel); return el ? el.value : ""; }

  // Merge do histórico anônimo pro e-mail (POST /jogar/identify) — mesma
  // chamada que renderJogarGatePage faz (identifyAfterGate) depois de
  // verify/subscribe darem certo. optin SEMPRE false aqui: o opt-in de
  // newsletter já foi resolvido por gate/verify (assinante existente) ou
  // gate/subscribe (cadastro novo) antes desta chamada.
  // #16370: apelido recusado não perde a identificação; repete sem nome.
  function identifyAfterGate(email, name) {
    var anonEmail = window.__jogarSessionEmail || "";
    var edition = window.__jogarRepresentativeEdition || "";
    if (!anonEmail || typeof window.fetch !== "function") return Promise.resolve({ pending: false });
    return window.fetch("/jogar/identify?brand=web", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: name, email: email, anonEmail: anonEmail, optin: false, edition: edition })
    }).then(function (res) {
      return res.json().then(function (d) { return d; }, function () { return null; });
    }).then(function (d) {
      if (name && d && (d.error === "nickname_taken" || d.error === "invalid_name")) return identifyAfterGate(email, "");
      if (d && d.ok && d.pending) return { pending: true };
      return { pending: false };
    }).catch(function () { return { pending: false }; });
  }

  function afterIdentify(email, result) {
    var btn = form.querySelector('button[type="submit"]');
    if (result && result.pending) {
      setStatus("Enviamos um e-mail de confirmação: clique no link pra migrar seu histórico e entrar no ranking.", true);
      if (btn) btn.disabled = false;
      return;
    }
    setIdentifiedEmail(email);
    form.hidden = true;
    if (note) { note.hidden = false; note.textContent = "Pronto! Você está no ranking como " + email + "."; }
  }

  form.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var email = (val('input[name="email"]') || "").trim();
    var name = (val('input[name="name"]') || "").trim();
    if (!name) { setStatus("Digite seu nome ou apelido.", false); return; }
    if (!email || email.indexOf("@") < 0) { setStatus("Digite um e-mail válido.", false); return; }
    var optinEl = form.querySelector('input[name="optin"]');
    var optin = !!(optinEl && optinEl.checked);
    var website = val('input[name="website"]') || "";
    var btn = form.querySelector('button[type="submit"]');
    if (btn) btn.disabled = true;
    setStatus("Verificando…", true);

    window.fetch("/jogar/gate/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: email, name: name, website: website })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (data && data.ok) { return identifyAfterGate(email, name).then(function (r) { afterIdentify(email, r); }); }
      // Não é assinante confirmado — cadastra (com ou sem newsletter,
      // gate/subscribe decide server-side a partir de optin), mesmo padrão
      // de renderJogarGatePage. source próprio (#4578) pra medir esta origem.
      return window.fetch("/jogar/gate/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email, name: name, optin: optin, website: website, source: ${jsonForScript(source)} })
      }).then(function (r2) { return r2.json(); }).then(function (data2) {
        if (data2 && data2.ok && !data2.sessionUnavailable) { return identifyAfterGate(email, name).then(function (r) { afterIdentify(email, r); }); }
        // sessionUnavailable: a Beehiiv aceitou a assinatura, mas o worker não
        // conseguiu emitir cookie de sessão (COOKIE_HMAC_SECRET ausente —
        // config de servidor, não erro do leitor). Mesmo padrão de
        // renderJogarGatePage acima: mostra a mensagem e PARA aqui, sem
        // chamar identifyAfterGate — senão o then() seguinte sobrescreveria
        // esta mensagem antes de dar tempo de ler (achado do self-review).
        if (data2 && data2.ok && data2.sessionUnavailable) {
          setStatus("Assinatura feita! Confirme o e-mail que te enviamos — o que você já jogou continua contando.", true);
          if (btn) btn.disabled = false;
          return;
        }
        setStatus("Não deu, tente de novo em instantes.", false);
        if (btn) btn.disabled = false;
      });
    }).catch(function () { setStatus("Erro de conexão. Tente de novo.", false); if (btn) btn.disabled = false; });
  });
})();
</script>`;
}
