/**
 * workers/apoiador/src/index.ts (#15950)
 *
 * Página do apoiador em `apoiador.diar.ia.br`: um link por pessoa que mostra os
 * bônus do nível e a central de preferências de e-mail.
 *
 * Rotas:
 *   GET  /?t=TOKEN → resolve o token, mostra bônus + preferências
 *   POST /?t=TOKEN → grava a escolha de e-mails (única rota que escreve)
 *
 * GET nunca grava: scanners de link de e-mail (Gmail, Outlook) fazem GET
 * sozinhos, e um GET que gravasse mudaria a escolha de alguém sem clique.
 *
 * Identidade: `resolveApoiadorIdentity` (`scripts/lib/shared/apoiador-token.ts`).
 * Token único primeiro, depois os antigos (`pref_token`, `apoio_token`), cada um
 * lido do KV do seu Worker de origem. O `voto_token` fica de fora de propósito
 * (ver o docblock do módulo). Qualquer dúvida não identifica ninguém.
 *
 * O nível vem de `apoio:{sha256(email)}` no KV `ARTIGOS_APOIO_NIVEL`. Esse sync
 * grava uma linha por e-mail do contato, então quem apoia com um e-mail e lê com
 * outro tem nível pelo e-mail do Kit, que é o do token.
 */
import {
  buildPrefRecord,
  isApoioEmailKind,
  isPrefDiariaAtiva,
  maskEmail,
  parsePrefRecord,
  prefRecordKvKey,
  visibleApoioEmailKinds,
  type ApoioEmailKind,
} from "../../../scripts/lib/shared/apoio-preferencias.ts";
import { verifyApoioLevelViaKv } from "../../../scripts/lib/shared/apoio-level-verify.ts";
import type { ApoioNivel } from "../../../scripts/lib/shared/apoio-nivel-types.ts";
import {
  APOIADOR_TOKEN_QUERY_PARAM,
  apoiadorTokenKvKey,
  resolveApoiadorIdentity,
  type ApoiadorIdentity,
  type ApoiadorToken,
  type ApoiadorTokenReaders,
} from "../../../scripts/lib/shared/apoiador-token.ts";
import { APOIO_GATE_TOKEN_KV_PREFIX } from "../../../scripts/lib/shared/apoio-gate-token.ts";
import { kindsDoNivel } from "../../../scripts/lib/shared/apoiador-beneficios.ts";
import type { ApoiadorTokenOrigem } from "../../../scripts/lib/shared/apoiador-token.ts";
import { renderCuradoriaRobotsTxt } from "../../../scripts/lib/shared/robots-txt.ts"; // #4777
import { renderApoiadorErroPage, renderApoiadorPage } from "./pagina.ts";

export interface Env {
  /** `apoiadortoken:` e `preftoken:` (entradas reversas) e `apoiopref:` (a escolha). */
  POLL: KVNamespace;
  /** `apoio:{sha256(email)}` → nível. */
  ARTIGOS_APOIO_NIVEL: KVNamespace;
  /** `apoiotoken:` (compatibilidade com o `apoio_token`). Opcional: sem ele só
   *  esse token antigo deixa de resolver. */
  ALLOWLIST?: KVNamespace;
  /** `"1"` mostra a edição diária na página (#15389). */
  PREF_DIARIA_ATIVA?: string;
}

const HTML_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
} as const;

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: HTML_HEADERS });
}

const MSG_SEM_TOKEN = "Link inválido: falta a identificação. Abra o link direto do e-mail do apoio.";
const MSG_NAO_SUBSTITUIDO =
  "Este link ainda tem uma tag de e-mail não resolvida. Abra o e-mail original (não uma prévia ou e-mail de teste) e clique no link.";
const MSG_MALFORMADO = "Link malformado. Abra o link direto do e-mail do apoio.";
const MSG_DESCONHECIDO = "Este link não é reconhecido. Abra o link do e-mail do apoio mais recente.";
const MSG_INDISPONIVEL = "Não consegui confirmar o seu link agora. Tente de novo em alguns minutos.";

const ERROS: Record<Extract<ApoiadorIdentity, { ok: false }>["reason"], { msg: string; status: number }> = {
  ausente: { msg: MSG_SEM_TOKEN, status: 400 },
  "nao-substituido": { msg: MSG_NAO_SUBSTITUIDO, status: 400 },
  malformado: { msg: MSG_MALFORMADO, status: 400 },
  desconhecido: { msg: MSG_DESCONHECIDO, status: 403 },
  "kv-indisponivel": { msg: MSG_INDISPONIVEL, status: 503 },
};

function readers(env: Env): ApoiadorTokenReaders {
  return {
    unico: (t) => env.POLL.get(apoiadorTokenKvKey(t as ApoiadorToken)),
    pref: (t) => env.POLL.get(`preftoken:${t}`),
    gate: env.ALLOWLIST ? (t) => env.ALLOWLIST!.get(`${APOIO_GATE_TOKEN_KV_PREFIX}${t}`) : undefined,
  };
}

type Resolved =
  | { ok: true; email: string; token: string; origem: ApoiadorTokenOrigem; nivel: ApoioNivel | null }
  | { ok: false; response: Response };

async function resolveRequest(request: Request, env: Env): Promise<Resolved> {
  const raw = new URL(request.url).searchParams.get(APOIADOR_TOKEN_QUERY_PARAM);
  const identity = await resolveApoiadorIdentity(raw, readers(env));
  if (!identity.ok) {
    const e = ERROS[identity.reason];
    return { ok: false, response: html(renderApoiadorErroPage(e.msg), e.status) };
  }
  let nivel: ApoioNivel | null = null;
  try {
    nivel = (await verifyApoioLevelViaKv(env.ARTIGOS_APOIO_NIVEL, identity.email)).level;
  } catch (e) {
    // Nível ilegível = "não encontrei": a página abre só com as escolhas de
    // e-mail e nunca mostra bônus que não conseguiu confirmar.
    console.error(`[apoiador] falha lendo o nível: ${e instanceof Error ? e.message : e}`);
  }
  return { ok: true, email: identity.email, token: (raw as string).trim().toLowerCase(), origem: identity.origem, nivel };
}

/** Os e-mails que a página mostra para a pessoa. Sem nível conhecido, só a
 *  diária (que vale para todos), quando ela está ligada. */
function kindsFor(env: Env, nivel: ApoioNivel | null): ApoioEmailKind[] {
  const visiveis = visibleApoioEmailKinds({ diariaAtiva: isPrefDiariaAtiva(env.PREF_DIARIA_ATIVA) });
  return nivel ? kindsDoNivel(nivel, visiveis) : visiveis.filter((k) => k === "diaria");
}

async function readOptouts(env: Env, email: string): Promise<ApoioEmailKind[]> {
  return parsePrefRecord(await env.POLL.get(await prefRecordKvKey(email)))?.optouts ?? [];
}

export async function handleGet(request: Request, env: Env): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;
  return html(
    renderApoiadorPage({
      emailMascarado: maskEmail(resolved.email),
      nivel: resolved.nivel,
      token: resolved.token,
      origem: resolved.origem,
      optouts: await readOptouts(env, resolved.email),
      kinds: kindsFor(env, resolved.nivel),
      salvo: false,
    }),
  );
}

export async function handlePost(
  request: Request,
  env: Env,
  now: () => Date = () => new Date(),
): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;

  const naoRecebi = () =>
    html(renderApoiadorErroPage("Não recebi o formulário. Volte e clique em Salvar escolhas."), 400);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return naoRecebi();
  }
  // O campo oculto `enviado` separa "desmarcou tudo" (legítimo: vira opt-out de
  // todos) de um POST vazio que não veio do formulário, que nunca grava.
  if (form.get("enviado") !== "1") return naoRecebi();

  // Só conta como mostrada a caixa que ESTE nível vê nesta versão do Worker
  // (#14679 item 6, #15389): POST com `mostrado` de e-mail que o nível não tem
  // ou que está oculto não grava opt-out dele.
  const servidos: readonly string[] = kindsFor(env, resolved.nivel);
  const mostrados = form
    .getAll("mostrado")
    .filter((k): k is string => typeof k === "string" && servidos.includes(k) && isApoioEmailKind(k));
  if (mostrados.length === 0) {
    return html(
      renderApoiadorErroPage("A página mudou desde que você a abriu. Recarregue o link e salve suas escolhas de novo."),
      409,
    );
  }
  const record = buildPrefRecord(form.getAll("receber"), now(), {
    mostrados,
    anteriores: await readOptouts(env, resolved.email),
  });
  await env.POLL.put(await prefRecordKvKey(resolved.email), JSON.stringify(record));
  return html(
    renderApoiadorPage({
      emailMascarado: maskEmail(resolved.email),
      nivel: resolved.nivel,
      token: resolved.token,
      origem: resolved.origem,
      optouts: record.optouts,
      kinds: kindsFor(env, resolved.nivel),
      salvo: true,
    }),
  );
}

// #4777: robots.txt próprio (sem ele o host serviria o default da Cloudflare, que
// bloqueia crawlers de IA). Política vigente: crawlers de IA liberados; a página
// é por token e já sai com `noindex, nofollow` (meta + X-Robots-Tag no 404), então
// o robots não precisa esconder nada. Sem sitemap: não há páginas públicas a listar.
const ROBOTS_TXT = renderCuradoriaRobotsTxt();

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(ROBOTS_TXT, {
        status: 200,
        headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }
    if (url.pathname !== "/" && url.pathname !== "") {
      return new Response("Not found", { status: 404, headers: { "X-Robots-Tag": "noindex" } });
    }
    if (request.method === "GET" || request.method === "HEAD") return handleGet(request, env);
    if (request.method === "POST") return handlePost(request, env);
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
  },
};
