/**
 * workers/cursos — Cloudflare Worker (#4052, converte de static-assets-only
 * pra scripted worker + assets).
 *
 * Gate PARCIAL (decisão do editor, ver #4052 e o follow-up #4305): os cursos
 * ABERTOS são `openCourseCount()` do catálogo — 20% arredondado pra baixo,
 * hoje 6 de 31 —, com os marcados `teaser: true` no seed ocupando as vagas
 * primeiro (`selectOpenCourses`, em `scripts/build-cursos-page.ts`). Ficam
 * completos e indexáveis no HTML público (`workers/cursos/public/index.html`,
 * servido via `env.ASSETS`). Os demais NÃO são renderizados de forma alguma —
 * nem título, nem plataforma, nem tema/contagem nos filtros — até o leitor
 * verificar assinatura ativa OU se cadastrar; só a contagem agregada aparece
 * no banner de gate. A CTA é um convite, não uma parede — nunca 403.
 *
 * Dois caminhos de entrada:
 *   A. `?email=` na URL (merge-tag da newsletter, `{{email}}`/`{{ contact.EMAIL }}`
 *      já resolvidos pelo Beehiiv/Brevo antes de chegar aqui como query
 *      param) — verifica, seta cookie, serve o conteúdo COMPLETO direto,
 *      sem nunca mostrar a tela de gate.
 *   B. Sem `?email=` e sem cookie válido — serve o teaser normal (estático);
 *      o leitor clica no banner/CTA → `GET /gate` → `POST /gate/verify` (já
 *      assinante) ou `POST /gate/subscribe` (cadastro inline, #3580 reuse).
 *
 * Rotas:
 *   GET  /                → teaser (asset estático) OU full (dinâmico, se
 *                           `?email=` válido ou cookie válido)
 *   GET  /gate             → tela de gate (gate-page.ts)
 *   POST /gate/verify      → { email } → verifica assinante ativo, seta cookie
 *   POST /gate/subscribe   → cadastro inline (honeypot+opt-in, #3580 reuse)
 *   *                       → fallback pro asset estático (env.ASSETS)
 *
 * Secrets (via `wrangler secret put`, ver PR body pro passo-a-passo):
 *   BEEHIIV_API_KEY, BEEHIIV_PUBLICATION_ID — verificação secundária
 *     (by_email, NÃO confirmada ao vivo — ver subscriber-verify.ts) e
 *     cadastro inline (subscribe.ts).
 *   COOKIE_HMAC_SECRET — assina o cookie de sessão (cookie.ts).
 *
 * KV: `CURSOS_SUBSCRIBERS` — populado por `scripts/sync-cursos-subscribers-kv.ts`
 * (chave `subscriber:{sha256(email)}`, ver `lib/shared/subscriber-verify.ts`).
 */
import { clientIpFromRequest } from "../../../scripts/lib/shared/rate-limit.ts"; // #16373
import { CURSOS_FULL_HTML } from "./courses-full.generated.ts";
import {
  CURSOS_FECHADOS_KV_KEY,
  injectClosedCourses,
  parseClosedCourses,
} from "../../../scripts/lib/shared/cursos-fechados.ts"; // #16884
import { renderGatePage } from "./gate-page.ts";
import { checkGateRateLimit, checkGateSubscriber, shouldRecheckEmailVerification } from "./gate.ts";
import { clearSessionCookieHeader, CURSOS_SESSION_COOKIE, issueSessionCookie, readSession } from "./cookie.ts";
import { handleGateSubscribe, isValidEmailFormat } from "./subscribe.ts";
import { CURSOS_ALARM_COUNTER_KEYS, incrementKvCounter } from "../../../scripts/lib/shared/cursos-alarm-counters.ts";
import { matchAiReferrerHost, logAiReferrerHit } from "../../../scripts/lib/shared/ai-referrer-log.ts"; // #4558 Parte C
import { resolveWorkersDevRedirect } from "../../../scripts/lib/shared/workers-dev-redirect.ts"; // #5097 item D
import { DIARIA_CURSOS_URL } from "../../../scripts/lib/canonical-urls.ts"; // #5097 item D
import { matchIndexNowKeyPath } from "../../../scripts/lib/shared/indexnow-key-route.ts"; // #5703
import { hasEventHighlight, stripExpiredEventHighlights } from "../../../scripts/lib/shared/cursos-event-highlight.ts"; // #15178

export interface Env {
  ASSETS: Fetcher;
  /** Chave IndexNow (#5703, mesmo padrão de `workers/arquivo/src/index.ts`
   * #4909 item 2) — string opaca gerada pelo editor em
   * indexnow.org/documentation, provisionada como Worker secret (`wrangler
   * secret put INDEXNOW_KEY`, fora deste repo). Serve o arquivo de chave em
   * `GET /{INDEXNOW_KEY}.txt` — é assim que o Bing confirma que quem pinga
   * `api.indexnow.org` é dono do host. `undefined`/ausente: a rota
   * simplesmente não casa com nenhum path (nenhum comportamento novo) —
   * permite o Worker rodar sem a var configurada até o editor provisionar a
   * chave (ver PR do #5703 pro estado de provisionamento).
   */
  INDEXNOW_KEY?: string;
  /** #4052: KV do sync de assinantes ativos — chave `subscriber:{sha256(email)}`.
   * Criar via `wrangler kv namespace create CURSOS_SUBSCRIBERS` (ver PR body). */
  CURSOS_SUBSCRIBERS: KVNamespace;
  /** Secret — assina/verifica o cookie de sessão (`cookie.ts`). SEM ela o
   * worker não consegue emitir sessão nenhuma; configurar antes do deploy. */
  COOKIE_HMAC_SECRET: string;
  /** Secrets opcionais — verificação secundária + cadastro inline via Beehiiv
   * (mesmo padrão de `workers/poll/src/index.ts` #3580: ausentes → endpoint
   * responde `subscribe_unavailable`/só usa o path KV, nunca quebra). */
  BEEHIIV_API_KEY?: string;
  BEEHIIV_PUBLICATION_ID?: string;
  BEEHIIV_API_URL?: string;
  BEEHIIV_NAME_FIELD?: string;
  /**
   * #6048 (Fase 2/2, migração Beehiiv → Kit, #461/#463): seleção de backend
   * do cadastro inline — mesmo padrão de `workers/poll/src/index.ts` (Fase
   * 1, #6082). Ausente/qualquer valor != "kit" → Beehiiv (default,
   * comportamento de hoje). Nenhum dispatch externo lê esta var ainda —
   * switchover manual do editor.
   */
  SUBSCRIBE_BACKEND?: string;
  /** Secret — `wrangler secret put KIT_API_KEY`. Sem ela, `subscribeToKit`
   * retorna `not_configured` mesmo com `SUBSCRIBE_BACKEND === "kit"` (mesmo
   * padrão de `BEEHIIV_API_KEY` ausente). */
  KIT_API_KEY?: string;
  /** Override só pra teste (mock server local) — default `https://api.kit.com/v4`. */
  KIT_API_URL?: string;
  /** #7723: designer form do Kit com "Send confirmation email" ligado. É o
   * VÍNCULO a ele que dispara o e-mail de confirmação — sem isso, criar
   * `inactive` prende o assinante para sempre. VAR, não secret (id de form
   * não é sensível). Ver `scripts/lib/shared/kit-doi.ts`. */
  KIT_DOI_FORM_ID?: string;
  /** Nome do custom field Kit onde gravar o nome capturado (mesmo papel de
   * `BEEHIIV_NAME_FIELD`) — nenhum criado em produção ainda, degrade gracioso. */
  KIT_NAME_FIELD?: string;
  /** Nomes dos custom fields Kit onde gravar UTM/referring-site (Kit não tem
   * atribuição nativa — achado ao vivo #6048) — nenhum criado em produção
   * ainda, degrade gracioso (fields simplesmente não vão no corpo). */
  KIT_UTM_SOURCE_FIELD?: string;
  KIT_UTM_MEDIUM_FIELD?: string;
  KIT_UTM_CAMPAIGN_FIELD?: string;
  KIT_REFERRING_SITE_FIELD?: string;
  /** #6048 — nome do custom field Kit que recebe o marcador de "entrou pelo
   *  funil" (`KIT_NATIVE_SIGNUP_MARKER`, scripts/lib/shared/kit-signup-origin.ts).
   *  VAR, não secret (mesmo tratamento dos demais `KIT_*_FIELD` acima —
   *  nome de custom field não é sensível, ver SECRETS.md do poll). Já
   *  criado em produção (`origem_cadastro`, 25/08/2026) — falta só setar a
   *  var pra ligar. Mesmo degrade gracioso ausente dos demais `KIT_*_FIELD`
   *  acima. */
  KIT_ORIGEM_CADASTRO_FIELD?: string;
  /** #7535 (Camada 1) — nome do custom field Kit onde gravar `origem_paga`
   * (canal pago do cliente que chegou ao gate de cursos via querystring —
   * ver `subscribe.ts`). Mesmo campo/id da conta de produção usado pelo
   * worker `poll` (id 1358403, key "origem_paga"). Mesmo degrade gracioso
   * ausente dos demais `KIT_*_FIELD` acima. */
  KIT_ORIGEM_PAGA_FIELD?: string;
  /** #7535 (Camada 1) — nome do custom field Beehiiv onde gravar
   * `origem_paga`. Mesmo degrade gracioso ausente de `BEEHIIV_NAME_FIELD`
   * acima — nenhum criado em produção ainda. */
  BEEHIIV_ORIGEM_PAGA_FIELD?: string;
  /** #8003: nome do custom field Beehiiv onde gravar `document.referrer` cru
   * do cliente — sinal SEPARADO do triplo UTM/`origem_paga` acima. NENHUM
   * criado ainda em produção (tentativa via Kit MCP gated por plano pago —
   * este campo em si é da Beehiiv, mas o mesmo padrão de criação manual se
   * aplica — e via REST direto com a key do `.env` respondeu 401 "invalid" —
   * criação fica pendente pro editor). Mesmo degrade gracioso ausente dos
   * demais campos acima. */
  BEEHIIV_ORIGEM_REFERRER_FIELD?: string;
  /** #8003: nome do custom field Beehiiv onde gravar o click ID de ads
   * (`gclid:...`/`fbclid:...`/`msclkid:...`) — mesmo racional/degrade
   * gracioso de `BEEHIIV_ORIGEM_REFERRER_FIELD` acima. */
  BEEHIIV_ORIGEM_CLICKID_FIELD?: string;
  /** #8978: nome do custom field Beehiiv onde gravar o `external_id`
   * first-party (`_dia_vid`) — mesmo racional/degrade gracioso de
   * `BEEHIIV_ORIGEM_REFERRER_FIELD` acima. Ainda não criado em produção. */
  BEEHIIV_ORIGEM_EXTERNALID_FIELD?: string;
  /** #8003: nome do custom field Kit onde gravar `document.referrer` cru do
   * cliente — sinal SEPARADO do triplo UTM/`origem_paga` acima. NENHUM
   * criado ainda em produção. Mesmo degrade gracioso ausente dos demais
   * `KIT_*_FIELD` acima. */
  KIT_ORIGEM_REFERRER_FIELD?: string;
  /** #8003: nome do custom field Kit onde gravar o click ID de ads
   * (`gclid:...`/`fbclid:...`/`msclkid:...`) — mesmo racional/degrade
   * gracioso de `KIT_ORIGEM_REFERRER_FIELD` acima. */
  KIT_ORIGEM_CLICKID_FIELD?: string;
  /** #8978: nome do custom field Kit onde gravar o `external_id` first-party
   * (`_dia_vid`) — mesmo racional/degrade gracioso de `KIT_ORIGEM_REFERRER_FIELD`
   * acima. Reusado depois por `SubscriptionConfirmed`/`Reactivation` a partir
   * do snapshot Kit. Ainda não criado em produção. */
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
  ALLOWED_ORIGINS?: string;
  _requestOrigin?: string | null;
  /** #5504: Meta Conversions API — mesmo secret/mecanismo de
   * `workers/poll/src/index.ts` (ver docstring lá). OPCIONAL — ausente =
   * `sendCompleteRegistrationEvent` é no-op silencioso. */
  META_CAPI_ACCESS_TOKEN?: string;
}

export function corsHeaders(env: Env): Record<string, string> {
  const base = { "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type" };
  const configured = (env.ALLOWED_ORIGINS ?? "").trim();
  if (configured === "" || configured === "*") return { "Access-Control-Allow-Origin": "*", ...base };
  const allowed = configured.split(",").map((o) => o.trim()).filter(Boolean);
  const origin = env._requestOrigin;
  if (origin && allowed.includes(origin)) return { "Access-Control-Allow-Origin": origin, Vary: "Origin", ...base };
  return base;
}

export function json(data: unknown, status = 200, env?: Env, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...(env ? corsHeaders(env) : {}), ...extraHeaders },
  });
}

function html(body: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, { headers: { "Content-Type": "text/html;charset=utf-8", ...extraHeaders } });
}

/** #4305: paths que servem o MESMO asset (`public/index.html`) e portanto
 * precisam passar pelo gate. Tem que casar com o `run_worker_first` do
 * `wrangler.toml` — declarar lá um path que `fetch` não roteia pra
 * `handleIndex` faz o script rodar só pra devolver o teaser cru, um gate que
 * promete cobertura e não entrega (travado por `test/cursos-worker-first.test.ts`). */
export const GATED_INDEX_PATHS = ["/", "/index.html"];

/** #16373: limite por IP do `?email=` em `/`. Fecha em erro do KV, sem
 * derrubar o caminho do cookie de quem já tem sessão. */
async function emailParamAllowed(request: Request, env: Env): Promise<boolean> {
  try {
    const rl = await checkGateRateLimit(env.CURSOS_SUBSCRIBERS, clientIpFromRequest(request));
    if (!rl.allowed) console.warn("[cursos] ?email= acima do limite por IP — servindo teaser");
    return rl.allowed;
  } catch (err) {
    console.error("[cursos] rate limit do ?email= indisponível — servindo teaser:", err);
    return false;
  }
}

/** #16884: página completa com os cursos fechados do KV. Falha no KV ou valor
 * inválido nunca tira o conteúdo de quem passou no gate: serve o embutido. */
async function fullPageHtml(env: Env): Promise<string> {
  try {
    const raw = await env.CURSOS_SUBSCRIBERS.get(CURSOS_FECHADOS_KV_KEY);
    if (!raw) return CURSOS_FULL_HTML;
    const { courses, invalid } = parseClosedCourses(raw);
    if (invalid > 0) console.error(`[cursos] ${CURSOS_FECHADOS_KV_KEY}: ${invalid} curso(s) inválido(s) fora da página`);
    return injectClosedCourses(CURSOS_FULL_HTML, courses);
  } catch (err) {
    console.error("[cursos] cursos fechados do KV indisponíveis — servindo só o catálogo embutido:", err);
    return CURSOS_FULL_HTML;
  }
}

/** #16371: com o conteúdo liberado, o e-mail sai da URL — 303 para a página
 * limpa, que abre pelo cookie de sessão. */
async function fullPageResponse(request: Request, env: Env, setCookie: string | null): Promise<Response> {
  const url = new URL(request.url);
  if (url.searchParams.has("email") && (request.method === "GET" || request.method === "HEAD")) {
    return redirectToCleanUrl(url, ["email"], setCookie, { checkCookie: true });
  }
  return html(await fullPageHtml(env), { "Cache-Control": PRIVATE_CACHE_CONTROL, ...(setCookie ? { "Set-Cookie": setCookie } : {}) });
}

/** Handler do index — resolve qual variante servir. Path A (`?email=`) tem
 * prioridade sobre o cookie (a newsletter é a fonte de verdade mais fresca);
 * cookie é o fallback pra navegação subsequente na mesma sessão.
 *
 * #4305: fail-soft. Antes do `run_worker_first`, o asset era servido sem o
 * script rodar, então nada aqui podia derrubar a home. Agora TODA visita a
 * `/` depende deste handler terminar — um throw do KV (`kv.get` não é
 * envolvido em try/catch em lugar nenhum da cadeia) passaria direto pro
 * `fetch` e derrubaria a página inteira. O catch devolve o teaser: degradar
 * pra "todo mundo vê o teaser" é aceitável, derrubar a home não.
 *
 * O custo disso é observabilidade — 200 silencioso não aparece no gráfico de
 * erro nativo do Cloudflare como um 500 apareceria. Mitigado desde #4320:
 * todo caminho de degradação deste handler loga, `[observability]` está
 * ligado no `wrangler.toml`. Até #6798 (01/09/2026) `scripts/cursos-error-alarm.ts`
 * consumia esses logs (Cloudflare GraphQL Analytics API) numa cadência
 * agendada (task "Diaria-Cursos-Error-Alarm", a cada 2h) e alarmava o
 * editor por e-mail quando uma linha fatal aparecia ou a taxa de `?email=
 * não confirmado` estourava o limiar — **removido** nessa mesma issue
 * (279 execuções, 0 disparos, 24 dias de vida; ver
 * `docs/cursos-worker-alarm-setup.md`). Os contadores KV que alimentavam
 * esse alarme (`incrementKvCounter`, comentários abaixo) continuam
 * gravando — sem leitor hoje, mas prontos pra um alarme futuro com
 * critério diferente. Ainda vale a ressalva de que Workers Logs amostra
 * sob volume alto (o sinal pode degradar justo durante uma pane total),
 * mas o caminho de descoberta deixou de ser "um leitor reclamar". */
async function handleIndex(request: Request, env: Env): Promise<Response> {
  try {
    const url = new URL(request.url);
    const emailParam = (url.searchParams.get("email") || "").trim();

    // #4305: sem o secret do HMAC não dá pra emitir nem ler sessão — a
    // assinatura em si NÃO fica fraca (`TextEncoder().encode(undefined)`
    // devolve buffer vazio sem lançar, mas o `crypto.subtle.importKey`
    // seguinte rejeita chave de tamanho zero com `DataError`, por spec da
    // WebCrypto — verificado). Ou seja: sem o guard isto QUEBRA, não vaza. O
    // guard troca esse throw por degradação explícita e logada. Mesmo guard de
    // `workers/poll/src/web-gate.ts`.
    const canIssueSession = Boolean(env.COOKIE_HMAC_SECRET);
    if (!canIssueSession) {
      // Este ramo é a única degradação que NÃO passa pelo catch abaixo (é
      // desvio de fluxo, não exceção) — sem log próprio, um deploy sem o
      // secret serviria teaser pra assinante ativo vindo da newsletter com
      // zero sinal em qualquer camada: nem status HTTP, nem log.
      console.error("[cursos] COOKIE_HMAC_SECRET ausente — servindo teaser; NINGUÉM consegue desbloquear");
      // #4382: contraparte em KV do log acima. `scripts/cursos-error-alarm.ts`
      // lia este contador até ser removido em #6798 (01/09/2026, sem leitor
      // hoje — ver docs/cursos-worker-alarm-setup.md); o incremento continua
      // porque é instrumentação do worker, não do alarme que a consumia.
      await incrementKvCounter(env.CURSOS_SUBSCRIBERS, CURSOS_ALARM_COUNTER_KEYS.fatalCookieHmacSecretAusente);
    }

    // #4305: os dois ramos abaixo logam SEM o endereço. O anti-probing do
    // #4052 exige que a RESPOSTA não distinga os casos — o log do servidor é
    // invisível pro visitante e não enfraquece nada disso. Sem ele, uma
    // merge tag quebrada (Beehiiv mandando `{{email}}` cru, lista errada
    // sincronizada pro KV) produz exatamente este caminho em 100% dos cliques
    // da newsletter e fica indistinguível do tráfego normal de quem não
    // assina. O e-mail em si fica DE FORA destes dois `console.warn` — eles
    // não interpolam `emailParam` em lugar nenhum. Isso vale só pra estes
    // dois ramos: o handler como um todo (incluindo o `catch` genérico lá
    // embaixo, que loga `request.url` cru) também garante isso, mas por outro
    // mecanismo — redação explícita do param `email` antes de logar, não
    // ausência de interpolação. Despejar endereço em log de plataforma é
    // vazamento de PII a troco de nada — a contagem é o que importa, não
    // quem.
    if (canIssueSession && emailParam && !isValidEmailFormat(emailParam)) {
      console.warn("[cursos] ?email= presente mas malformado — provável merge tag não resolvida");
    }

    // #4390: mesmo gap de rate-limit corrigido no #4387 pro cookie `pending` —
    // um link de newsletter salvo/repassado com `?email=` re-dispara
    // `checkGateSubscriber` (e o fallback ao vivo da Beehiiv, se o KV ainda
    // não sincronizou) a cada reload, sem nenhum throttle. Cooldown
    // COMPARTILHADO com o branch `pending` abaixo (mesma chave por hash de
    // e-mail, ver docstring de `shouldRecheckEmailVerification` em
    // `gate.ts`) — dentro da janela, este branch simplesmente não chama
    // `checkGateSubscriber` e cai pro bloco de sessão/cookie logo abaixo
    // (que serve o conteúdo completo se já houver cookie confirmado, ou o
    // teaser caso contrário) — nunca um throw, nunca resposta diferente.
    if (canIssueSession && emailParam && isValidEmailFormat(emailParam)) {
      const shouldRecheck = await shouldRecheckEmailVerification(env.CURSOS_SUBSCRIBERS, emailParam);
      // #16373: mesmo balde por IP do `/gate/verify`. Estourado (ou KV com
      // erro), não consulta nem emite sessão: segue para o cookie e o teaser.
      if (shouldRecheck && (await emailParamAllowed(request, env))) {
        const outcome = await checkGateSubscriber(env, emailParam);
        if (outcome.status === "active") {
          // #4320: contraparte do log de "não confirmado" logo abaixo — sem
          // este log, o caminho de SUCESSO nunca aparecia em nenhuma linha,
          // e o alarme de taxa (scripts/cursos-error-alarm.ts, removido em
          // #6798) não tinha denominador pra calcular "% não confirmado"
          // (só o numerador).
          // Mesmo cuidado de redação dos dois `console.warn` logo abaixo:
          // NUNCA interpola `emailParam` — a contagem é o que importa, não
          // quem.
          console.log("[cursos] ?email= confirmado como assinante ativo — desbloqueado");
          // #4382: denominador da taxa "?email= não confirmado" que o alarme lê.
          await incrementKvCounter(env.CURSOS_SUBSCRIBERS, CURSOS_ALARM_COUNTER_KEYS.emailGateConfirmed);
          const setCookie = await issueSessionCookie(env.COOKIE_HMAC_SECRET, emailParam);
          return fullPageResponse(request, env, setCookie);
        }
        // #4052: e-mail na URL mas não confirmado ativo — NUNCA vaza esse sinal
        // pro leitor (poderia ser link velho/editado à mão); cai pro teaser
        // normal, igual a não ter mandado `?email=` nenhum. Do lado do servidor,
        // porém, isto é o sinal de saúde do caminho A: taxa baixa é normal, taxa
        // de 100% é o gate quebrado de novo.
        //
        // #4321: `reason` distingue "verificamos e não é assinante" (warn, taxa
        // é o sinal) de "não conseguimos verificar" (error — Beehiiv fora do
        // ar/key rotacionada/rate-limit; sinal distinto, não deve se misturar
        // com a taxa de negativo confirmado nem no alarme nem no dashboard de
        // logs). A resposta ao visitante não muda em nenhum dos dois ramos.
        if (outcome.reason === "verification_failed") {
          console.error(
            "[cursos] ?email= — verificação Beehiiv falhou (rede/401/403/429/5xx) — servindo teaser mesmo assim",
          );
          // #4321/#4382: `verification_failed` fica DE FORA de ambos os
          // contadores da taxa (nem confirmed nem not-confirmed) — não deve se
          // misturar com o sinal de negativo confirmado.
        } else {
          console.warn("[cursos] ?email= não confirmado como assinante ativo — servindo teaser");
          await incrementKvCounter(env.CURSOS_SUBSCRIBERS, CURSOS_ALARM_COUNTER_KEYS.emailGateNotConfirmed);
        }
      }
    }

    if (canIssueSession) {
      const session = await readSession(env.COOKIE_HMAC_SECRET, request.headers.get("Cookie"));
      if (session && !session.pending) return fullPageResponse(request, env, null);
      // #4323: sessão `pending` (cadastro feito via /gate/subscribe, Beehiiv
      // ainda não tinha confirmado `status: "active"` na hora) — reconsulta
      // o mesmo `checkGateSubscriber` do path `?email=`/`gate/verify`; se já
      // confirmou ativo, promove pra sessão completa nesta visita (mesmo
      // mecanismo de promoção do `workers/poll/src/web-gate.ts`, #4121: "na
      // próxima visita ou no /gate/verify seguinte"). Sem isso, quem assinou
      // e cujo double opt-in não confirmou na mesma resposta ficaria preso
      // no teaser mesmo depois de confirmar, até refazer o cadastro.
      // #4387: sem isto, TODO reload de `/` com sessão pending disparava
      // `checkGateSubscriber` de novo — que cai pra uma chamada AO VIVO da
      // Beehiiv quando o KV ainda não sincronizou (sync roda só 1x/dia).
      // Cooldown por e-mail, não por IP, e COMPARTILHADO com o branch
      // `?email=` acima (#4390) — ver docstring de
      // `shouldRecheckEmailVerification` em gate.ts pro porquê.
      if (session && session.pending) {
        const shouldRecheck = await shouldRecheckEmailVerification(env.CURSOS_SUBSCRIBERS, session.email);
        if (shouldRecheck) {
          const outcome = await checkGateSubscriber(env, session.email);
          if (outcome.status === "active") {
            const setCookie = await issueSessionCookie(env.COOKIE_HMAC_SECRET, session.email);
            return fullPageResponse(request, env, setCookie);
          }
        }
      }
    }
  } catch (err) {
    // Contexto no log: sem ele não dá pra distinguir "um request com azar" de
    // "100% dos requests falhando" num `wrangler tail`. `?email=` é redigido
    // antes de logar — este catch é genérico (qualquer exceção não tratada
    // no bloco acima) e uma URL com e-mail de assinante real não pode virar
    // PII em log de plataforma. Se o próprio `new URL(request.url)` lançar
    // (URL malformada — não deveria, o runtime já validou pra chegar aqui),
    // cai no fallback com a URL inteira omitida, nunca com o cru.
    const safeUrl = (() => {
      try {
        const u = new URL(request.url);
        if (u.searchParams.has("email")) u.searchParams.set("email", "[redacted]");
        return u.toString();
      } catch {
        return "[url indisponível]";
      }
    })();
    console.error(
      `[cursos] handleIndex falhou (url=${safeUrl}, cookie=${request.headers.has("Cookie")}) — degradando pro teaser:`,
      err,
    );
  }

  return env.ASSETS.fetch(request);
}

/**
 * #15178: tira do HTML da home o destaque de evento vencido (marcadores de
 * `scripts/lib/shared/cursos-event-highlight.ts`). Vale para as duas variantes
 * (teaser do `env.ASSETS` e `CURSOS_FULL_HTML`), porque `handleIndex` devolve
 * qualquer uma. Página com destaque sai sem `ETag`/`Last-Modified`: com o
 * validador, o navegador revalidaria depois da data e o asset responderia 304,
 * reexibindo a cópia em cache com o destaque. Resposta que não é HTML 200, ou
 * HTML sem marcador, passa intacta. Falha ao ler o corpo nunca derruba a home:
 * nesse caso o bloco segue com o script inline, que o esconde no navegador.
 */
export async function applyEventHighlightExpiry(res: Response, nowMs: number): Promise<Response> {
  if (res.status !== 200 || !(res.headers.get("Content-Type") || "").includes("text/html")) return res;
  let body: string;
  try {
    body = await res.clone().text();
  } catch (err) {
    console.error("[cursos] destaque de evento: falha ao ler o HTML da home — servindo sem filtrar:", err);
    return res;
  }
  if (!hasEventHighlight(body)) return res;
  const { html: out } = stripExpiredEventHighlights(body, nowMs);
  const headers = new Headers(res.headers);
  headers.delete("ETag");
  headers.delete("Last-Modified");
  headers.delete("Content-Length");
  return new Response(out, { status: res.status, statusText: res.statusText, headers });
}

/** Handler `POST /gate/verify` — só verificação (sem criar assinante). */
async function handleGateVerify(request: Request, env: Env): Promise<Response> {
  // #4305: fail-closed — sem o secret do HMAC a emissão de sessão quebra (ver
  // `handleIndex`). 503 explícito em vez de exceção não-tratada: o front
  // distingue os dois (`gate_unavailable` vira aviso de indisponibilidade, não
  // "e-mail não encontrado" — culpar o e-mail da pessoa por erro nosso é pior
  // que não responder).
  if (!env.COOKIE_HMAC_SECRET) {
    console.error("[cursos] COOKIE_HMAC_SECRET ausente — /gate/verify indisponível");
    await incrementKvCounter(env.CURSOS_SUBSCRIBERS, CURSOS_ALARM_COUNTER_KEYS.fatalCookieHmacSecretAusente);
    return json({ ok: false, error: "gate_unavailable" }, 503, env);
  }

  // #4322 item 1: rate-limit consumido SÓ depois de corpo/formato validados —
  // antes disso, um typo de e-mail repetido 8× trancava o IP por 1h sem que
  // nenhuma tentativa tivesse chegado a consultar um assinante de verdade
  // (aconteceu ao vivo com o editor testando o #4305). O limite existe contra
  // força-bruta de e-mail; requisição que nem chega a `checkGateSubscriber`
  // não é tentativa de força-bruta.
  let body: { email?: unknown; website?: unknown };
  try {
    body = (await request.json()) as { email?: unknown; website?: unknown };
  } catch {
    return json({ ok: false, error: "invalid_body" }, 400, env);
  }
  // Honeypot silencioso (mesmo padrão de subscribe.ts #3580) — bot que
  // preenche o campo invisível recebe 200 fake-fail, não sinaliza detecção.
  if (typeof body.website === "string" && body.website.trim() !== "") {
    return json({ ok: false, error: "not_active" }, 200, env);
  }
  const email = typeof body.email === "string" ? body.email.trim() : "";
  if (!email || !isValidEmailFormat(email)) return json({ ok: false, error: "invalid_email" }, 400, env);

  const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  const rl = await checkGateRateLimit(env.CURSOS_SUBSCRIBERS, ip);
  if (!rl.allowed) return json({ ok: false, error: "rate_limited" }, 429, env);

  const outcome = await checkGateSubscriber(env, email);
  if (outcome.status !== "active") {
    // #4321: mesma distinção de `handleIndex` — resposta ao visitante
    // inalterada (anti-probing #4052), só o log distingue "confirmado
    // negativo" de "não conseguimos verificar".
    if (outcome.reason === "verification_failed") {
      console.error(
        "[cursos] /gate/verify — verificação Beehiiv falhou (rede/401/403/429/5xx) — respondendo not_active mesmo assim",
      );
    }
    return json({ ok: false, error: "not_active" }, 200, env);
  }

  const setCookie = await issueSessionCookie(env.COOKIE_HMAC_SECRET, email);
  return json({ ok: true }, 200, env, { "Set-Cookie": setCookie });
}

import { withPageUsage } from "../../../scripts/lib/shared/page-usage.ts";
import { hardenIdentityResponse, logRequestWithoutIdentity } from "../../../scripts/lib/shared/identity-request.ts";
import { cookieLooksBlocked, redirectToCleanUrl, withCookieBlockedNotice } from "../../../scripts/lib/shared/identity-cookie.ts";
import { PRIVATE_CACHE_CONTROL, withSecurityHeaders, withVaryCookie } from "../../../scripts/lib/shared/security-headers.ts"; // #16389
export default withSecurityHeaders(withPageUsage("cursos", {
  // #5504 hotfix: `ctx` (ExecutionContext) OPCIONAL — 3º parâmetro padrão do
  // runtime Workers, threadeado até `handleGateSubscribe` pra habilitar
  // `ctx.waitUntil()` no disparo CAPI sem atrasar a resposta ao usuário.
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    // #16371: no lugar do log de invocação, desligado no wrangler.toml.
    logRequestWithoutIdentity("cursos_request", request);
    // #16371: resposta a URL com e-mail sai sem GTM e sem Referer.
    return hardenIdentityResponse(request, await routeRequest(request, env, ctx));
  },
}));

async function routeRequest(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
  // #5097 item D: fecha o host genérico `cursos.diaria.workers.dev` —
  // confirmado ao vivo (#5097) servindo 200 com o conteúdo INTEIRO em
  // paralelo ao host canônico. Redirect ANTES de qualquer outra lógica
  // (gate, cookie, CORS) — nenhuma delas deveria rodar quando a resposta
  // certa é só redirecionar. #5104: método explícito — `POST /gate/verify`/
  // `/gate/subscribe`/`/gate/logout` precisam de 308 (preserva corpo no
  // retry do cliente), não 301 (vira GET sem corpo por spec HTTP).
  const redirect = resolveWorkersDevRedirect(request.url, new URL(DIARIA_CURSOS_URL).host, request.method);
  if (redirect.shouldRedirect) {
    return Response.redirect(redirect.location, redirect.status);
  }

  const url = new URL(request.url);
  const runtimeEnv: Env = { ...env, _requestOrigin: request.headers.get("Origin") };

  // #4558 Parte C: log estruturado (Workers Logs) quando o Referer aponta
  // pra um dos 4 assistentes de IA — complemento barato ao monitor de
  // citação (scripts/geo-citation-monitor.ts). Nunca bloqueia a resposta.
  try {
    const aiHost = matchAiReferrerHost(request.headers.get("Referer"));
    if (aiHost) logAiReferrerHit("cursos", aiHost, url.pathname);
  } catch {
    // logging nunca derruba a página.
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(runtimeEnv) });
  }

  // #5703: arquivo de chave do IndexNow — mesmo padrão de
  // `workers/arquivo/src/index.ts` (#4909 item 2). Só casa quando
  // `env.INDEXNOW_KEY` está configurada; ausente, este `if` nunca é
  // verdadeiro e o path cai no fallback normal (`env.ASSETS.fetch`),
  // idêntico ao comportamento anterior a esta rota existir.
  const indexNowKey = matchIndexNowKeyPath(url.pathname, env.INDEXNOW_KEY);
  if (indexNowKey) {
    return new Response(indexNowKey, {
      status: 200,
      headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" },
    });
  }

  if (GATED_INDEX_PATHS.includes(url.pathname) && request.method === "GET") {
    // #16389: o que sai neste caminho varia pelo cookie de sessão.
    let page = await applyEventHighlightExpiry(await handleIndex(request, runtimeEnv), Date.now());
    // #16821: veio de um login e o cookie de sessão não voltou.
    if (cookieLooksBlocked(request, CURSOS_SESSION_COOKIE)) page = await withCookieBlockedNotice(page);
    return withVaryCookie(page);
  }
  if (url.pathname === "/gate" && request.method === "GET") {
    return html(renderGatePage());
  }
  if (url.pathname === "/gate/verify" && request.method === "POST") {
    return handleGateVerify(request, runtimeEnv);
  }
  if (url.pathname === "/gate/subscribe" && request.method === "POST") {
    return handleGateSubscribe(request, runtimeEnv, {}, ctx);
  }
  if (url.pathname === "/gate/logout" && request.method === "POST") {
    return json({ ok: true }, 200, runtimeEnv, { "Set-Cookie": clearSessionCookieHeader() });
  }

  return env.ASSETS.fetch(request);
}
