/**
 * workers/artigos/src/preferencias.ts (#14537, fatia 2)
 *
 * Handlers da central de preferências dos e-mails do apoio. A lógica (token,
 * chaves, registro) é do núcleo puro `scripts/lib/shared/apoio-preferencias.ts`;
 * este arquivo só lê e grava no KV `POLL` e monta a `Response`.
 *
 * Rotas (montadas em `index.ts`):
 *   GET  /preferencias?t=tok → resolve o token e mostra o formulário
 *   POST /preferencias?t=tok → grava a escolha (única rota que escreve)
 *
 * GET nunca grava: scanners de link de e-mail (Gmail, Outlook) fazem GET
 * sozinhos, e um GET que gravasse mudaria a escolha de alguém sem clique.
 *
 * Gate do piloto: a entrada reversa `preftoken:{token}` só existe para quem
 * está nos níveis do piloto (`apoio-preferencias-tokens.ts`). Token sem
 * entrada é recusado, então quem não está no piloto não grava nada.
 */
import {
  APOIO_PREF_PAGE_PATH,
  buildPrefRecord,
  isApoioEmailKind,
  isPrefDiariaAtiva,
  isUnsubstitutedPrefToken,
  isValidPrefTokenFormat,
  maskEmail,
  parsePrefRecord,
  prefRecordKvKey,
  prefTokenKvKey,
  visibleApoioEmailKinds,
  type ApoioEmailKind,
  type ApoioPrefRecord,
} from "../../../scripts/lib/shared/apoio-preferencias.ts";
import { renderPreferenciasErroPage, renderPreferenciasPage } from "./preferencias-page.ts";

export interface PreferenciasEnv {
  POLL: KVNamespace;
  /** #15389: `"1"` mostra a edição diária na página. Var do `wrangler.toml`,
   *  ligada só depois que o segmento da diária exclui a tag de opt-out. */
  PREF_DIARIA_ATIVA?: string;
}

function kindsFor(env: PreferenciasEnv): ApoioEmailKind[] {
  return visibleApoioEmailKinds({ diariaAtiva: isPrefDiariaAtiva(env.PREF_DIARIA_ATIVA) });
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "private, no-store" },
  });
}

/** Mensagem de erro do token, ou `null` se o formato é válido. */
export function prefTokenGuardError(token: string | null): string | null {
  if (!token) return "Link inválido: falta a identificação. Abra o link direto do e-mail do apoio.";
  if (isUnsubstitutedPrefToken(token)) {
    return "Este link ainda tem uma tag de e-mail não resolvida. Abra o e-mail original (não uma prévia ou e-mail de teste) e clique no link do rodapé.";
  }
  if (!isValidPrefTokenFormat(token)) return "Link de preferências malformado. Abra o link direto do e-mail do apoio.";
  return null;
}

type Resolved = { ok: true; email: string; token: string } | { ok: false; response: Response };

async function resolveRequest(request: Request, env: PreferenciasEnv): Promise<Resolved> {
  const token = new URL(request.url).searchParams.get("t");
  const tokenError = prefTokenGuardError(token);
  if (tokenError) return { ok: false, response: html(renderPreferenciasErroPage(tokenError), 400) };
  const email = await env.POLL.get(prefTokenKvKey(token as Parameters<typeof prefTokenKvKey>[0]));
  if (!email) {
    return {
      ok: false,
      response: html(
        renderPreferenciasErroPage(
          "Este link não é reconhecido. A escolha dos e-mails do apoio ainda está em fase de teste e abre só pelo link do rodapé dos e-mails de quem participa dela.",
        ),
        403,
      ),
    };
  }
  return { ok: true, email, token: token as string };
}

async function readRecord(env: PreferenciasEnv, email: string): Promise<ApoioPrefRecord | null> {
  return parsePrefRecord(await env.POLL.get(await prefRecordKvKey(email)));
}

function actionPath(token: string): string {
  return `${APOIO_PREF_PAGE_PATH}?t=${encodeURIComponent(token)}`;
}

export async function handlePreferenciasGet(request: Request, env: PreferenciasEnv): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;
  const optouts = (await readRecord(env, resolved.email))?.optouts ?? [];
  return html(
    renderPreferenciasPage({
      emailMascarado: maskEmail(resolved.email),
      optouts,
      actionPath: actionPath(resolved.token),
      salvo: false,
      kinds: kindsFor(env),
    }),
  );
}

export async function handlePreferenciasPost(
  request: Request,
  env: PreferenciasEnv,
  now: () => Date = () => new Date(),
): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return html(renderPreferenciasErroPage("Não recebi o formulário. Volte e clique em Salvar escolhas."), 400);
  }
  // O campo oculto `enviado` separa "desmarcou tudo" (legítimo: vira opt-out
  // de todos) de um POST vazio que não veio do formulário, que nunca grava.
  if (form.get("enviado") !== "1") {
    return html(renderPreferenciasErroPage("Não recebi o formulário. Volte e clique em Salvar escolhas."), 400);
  }

  // #14679 item 6: o opt-out é "mostrados menos marcados". Formulário sem o
  // campo `mostrado` veio de uma página servida pelo Worker antigo: recusar e
  // pedir para recarregar, em vez de virar opt-out de caixa que a pessoa não viu.
  // #15389: só conta como mostrada a caixa que esta versão do Worker serve —
  // POST com `mostrado=diaria` com a diária oculta não grava opt-out dela.
  const servidos: readonly string[] = kindsFor(env);
  const mostrados = form.getAll("mostrado").filter((k): k is string => typeof k === "string" && servidos.includes(k));
  if (!mostrados.some(isApoioEmailKind)) {
    return html(
      renderPreferenciasErroPage("A página mudou desde que você a abriu. Recarregue o link e salve suas escolhas de novo."),
      409,
    );
  }
  // Esta página nunca mostra o resumo semanal (#17315), mas tem que
  // preservar quem o marcou na página do apoiador.
  const anterior = await readRecord(env, resolved.email);
  const record = buildPrefRecord(form.getAll("receber"), now(), {
    mostrados,
    anteriores: anterior?.optouts,
    optinsAnteriores: anterior?.optins,
  });
  await env.POLL.put(await prefRecordKvKey(resolved.email), JSON.stringify(record));
  return html(
    renderPreferenciasPage({
      emailMascarado: maskEmail(resolved.email),
      optouts: record.optouts,
      actionPath: actionPath(resolved.token),
      salvo: true,
      kinds: kindsFor(env),
    }),
  );
}
