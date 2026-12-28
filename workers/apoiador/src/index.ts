/**
 * workers/apoiador/src/index.ts (#15950)
 *
 * Página do apoiador em `apoiador.diar.ia.br`: um link por pessoa que mostra os
 * bônus do nível e a central de preferências de e-mail.
 *
 * Rotas:
 *   GET  /?t=TOKEN → resolve o token, mostra bônus + preferências
 *   GET  /votar?t=TOKEN → 303 de volta à página, sem votar (aba reaberta)
 *   POST /?t=TOKEN → grava a escolha de e-mails
 *   POST /votar?t=TOKEN → grava o voto do tema do mês (as duas únicas rotas que escrevem)
 *
 * GET nunca grava: scanners de link de e-mail (Gmail, Outlook) fazem GET
 * sozinhos, e um GET que gravasse mudaria a escolha de alguém sem clique.
 *
 * Dois escopos (#16024): o token de ESCRITA (rodapé) grava preferência e voto; o
 * de CONTEÚDO (links de conteúdo, encaminháveis) e o `apoio_token` legado só LEEM:
 * a página mostra os bônus, sem formulário, sem voto e sem e-mail, e os dois POST
 * respondem 403 antes de ler o formulário. Os links do arquivo na página levam
 * sempre o token de conteúdo, nunca o de escrita.
 *
 * Identidade: `resolveApoiadorIdentity` (`scripts/lib/shared/apoiador-token.ts`).
 * Token único primeiro, depois os antigos (`pref_token`, `apoio_token`), cada um
 * lido do KV do seu Worker de origem. O `voto_token` fica de fora de propósito
 * (ver o docblock do módulo). Qualquer dúvida não identifica ninguém.
 *
 * Voto do tema (`POST /votar`, `voto.ts`) e contagem de meses do Núcleo
 * (`apoiodesde:{sha256(email)}`, `apoiador-meses.ts`) entram na mesma página.
 *
 * O nível vem de `apoio:{sha256(email)}` no KV `ARTIGOS_APOIO_NIVEL`. Esse sync
 * grava uma linha por e-mail do contato, então quem apoia com um e-mail e lê com
 * outro tem nível pelo e-mail do Kit, que é o do token.
 */
import {
  buildPrefRecord,
  caixasDesmarcadas,
  isApoioEmailKind,
  isPrefDiariaAtiva,
  maskEmail,
  parsePrefRecord,
  prefRecordKvKey,
  visibleApoioEmailKinds,
  type ApoioEmailKind,
  type ApoioPrefRecord,
} from "../../../scripts/lib/shared/apoio-preferencias.ts";
// #17315: a chave do resumo semanal é a mesma do sync e do envio. Import
// nomeado: o bundle leva só este bloco do config.
import { apoio_preferencias } from "../../../platform.config.json";
import { verifyApoioLevelViaKv } from "../../../scripts/lib/shared/apoio-level-verify.ts";
import type { ApoioNivel } from "../../../scripts/lib/shared/apoio-nivel-types.ts";
import {
  APOIADOR_TOKEN_QUERY_PARAM,
  apoiadorConteudoKvKey,
  apoiadorConteudoPorEmailKvKey,
  apoiadorTokenKvKey,
  isValidApoiadorTokenFormat,
  podeEscreverPreferencias,
  resolveApoiadorIdentity,
  type ApoiadorIdentity,
  type ApoiadorToken,
  type ApoiadorTokenReaders,
} from "../../../scripts/lib/shared/apoiador-token.ts";
import { APOIO_GATE_TOKEN_KV_PREFIX } from "../../../scripts/lib/shared/apoio-gate-token.ts";
import { kindsDoNivel } from "../../../scripts/lib/shared/apoiador-beneficios.ts";
import type { ApoiadorTokenOrigem } from "../../../scripts/lib/shared/apoiador-token.ts";
import { parseCicloVotacao } from "../../../scripts/lib/shared/voto-tema-core.ts";
import { renderCuradoriaRobotsTxt } from "../../../scripts/lib/shared/robots-txt.ts"; // #4777
import {
  apoioDesdeKvKey,
  hojeBrasilia,
  nucleoContagem,
  type NucleoContagem,
} from "../../../scripts/lib/shared/apoiador-meses.ts";
import { BENEFICIO_SEMANAL, beneficiosDoNivel, type SemanaisIndice } from "../../../scripts/lib/shared/apoiador-beneficios.ts";
import { parseSemanalIndex, semanalIndexKvKey } from "../../../scripts/lib/shared/semanais-apoio.ts"; // #16298
import { renderApoiadorErroPage, renderApoiadorPage, type AvisoVoto, type VotacaoPagina } from "./pagina.ts";
import { lerVotacaoAberta, lerVotacaoDoCiclo, registrarVoto } from "./voto.ts";

export interface Env {
  /** `apoiadortoken:`, `apoiadorconteudo:` e `preftoken:` (entradas reversas),
   *  `apoiadorconteudo-de:` (e-mail → token de conteúdo) e `apoiopref:` (a escolha). */
  POLL: KVNamespace;
  /** `apoio:{sha256(email)}` → nível. */
  ARTIGOS_APOIO_NIVEL: KVNamespace;
  /** `apoiotoken:` (compatibilidade com o `apoio_token`). Opcional: sem ele só
   *  esse token antigo deixa de resolver. */
  ALLOWLIST?: KVNamespace;
  /** Só leitura: `semanal:{produto}:index`, as edições do Atualiza AI e do Claude
   *  em Dia (#16298). Sem ele a página sai sem essas duas listas. */
  ARTICLES?: KVNamespace;
  /** `"1"` mostra a edição diária na página (#15389). */
  PREF_DIARIA_ATIVA?: string;
  /** Só para teste: substitui a chave `apoio_preferencias.semanal.enabled` do
   *  `platform.config.json` embutido no Worker. Nunca definir no wrangler. */
  SEMANAL_ATIVA_TESTE?: boolean;
}

const HTML_HEADERS = {
  "Content-Type": "text/html;charset=utf-8",
  "Cache-Control": "private, no-store",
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
    conteudo: (t) => env.POLL.get(apoiadorConteudoKvKey(t as ApoiadorToken)),
    pref: (t) => env.POLL.get(`preftoken:${t}`),
    gate: env.ALLOWLIST ? (t) => env.ALLOWLIST!.get(`${APOIO_GATE_TOKEN_KV_PREFIX}${t}`) : undefined,
  };
}

type Resolved =
  | {
      ok: true;
      email: string;
      token: string;
      origem: ApoiadorTokenOrigem;
      /** Pode gravar preferência e voto (token de escrita)? */
      escrita: boolean;
      /** Token que vai nos links do arquivo; `null` = sem token de leitura conhecido. */
      tokenConteudo: string | null;
      nivel: ApoioNivel | null;
      /** A leitura do nível lançou (#16046): `nivel` é `null` por falha, não por ausência. */
      nivelIndisponivel: boolean;
    }
  | { ok: false; response: Response };
type ResolvedOk = Extract<Resolved, { ok: true }>;

const MSG_SO_LEITURA =
  "Este link é só de leitura e não altera preferências nem voto. Para mudar suas escolhas, abra o link “Seus benefícios e preferências de e-mail” no rodapé de um e-mail da diar.ia.br.";

function somenteLeitura(): Response {
  return html(renderApoiadorErroPage(MSG_SO_LEITURA), 403);
}

/** O token de conteúdo que os links do arquivo levam. Link de leitura usa o
 *  próprio token (32 hex, já conhecido); link de escrita procura o de conteúdo
 *  pela entrada direta e, sem ele, não monta link nenhum: o token de escrita
 *  NUNCA vai para a URL de outro Worker. Leitura que falha vira "sem token". */
async function lerTokenConteudo(env: Env, email: string, token: string, escrita: boolean): Promise<string | null> {
  if (!escrita) return isValidApoiadorTokenFormat(token) ? token : null;
  try {
    const t = (await env.POLL.get(await apoiadorConteudoPorEmailKvKey(email)))?.trim().toLowerCase() ?? "";
    return isValidApoiadorTokenFormat(t) && t !== token ? t : null;
  } catch (e) {
    console.error(`[apoiador] falha lendo o token de conteúdo: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

async function resolveRequest(request: Request, env: Env): Promise<Resolved> {
  const raw = new URL(request.url).searchParams.get(APOIADOR_TOKEN_QUERY_PARAM);
  const identity = await resolveApoiadorIdentity(raw, readers(env));
  if (!identity.ok) {
    const e = ERROS[identity.reason];
    return { ok: false, response: html(renderApoiadorErroPage(e.msg), e.status) };
  }
  let nivel: ApoioNivel | null = null;
  let nivelIndisponivel = false;
  try {
    nivel = (await verifyApoioLevelViaKv(env.ARTIGOS_APOIO_NIVEL, identity.email)).level;
  } catch (e) {
    // Nível ilegível = "não encontrei": a página abre só com as escolhas de
    // e-mail e nunca mostra bônus que não conseguiu confirmar.
    console.error(`[apoiador] falha lendo o nível: ${e instanceof Error ? e.message : e}`);
    nivelIndisponivel = true;
  }
  const token = (raw as string).trim().toLowerCase();
  const escrita = podeEscreverPreferencias(identity.origem);
  return {
    ok: true,
    email: identity.email,
    token,
    origem: identity.origem,
    escrita,
    tokenConteudo: await lerTokenConteudo(env, identity.email, token, escrita),
    nivel,
    nivelIndisponivel,
  };
}

/** Os e-mails que a página mostra para a pessoa. Sem nível conhecido, só a
 *  diária (que vale para todos), quando ela está ligada. */
function kindsFor(env: Env, nivel: ApoioNivel | null): ApoioEmailKind[] {
  const diariaAtiva = isPrefDiariaAtiva(env.PREF_DIARIA_ATIVA);
  // Sem a diária na página não há como escolher "só a semanal".
  const semanalAtiva = diariaAtiva && (env.SEMANAL_ATIVA_TESTE ?? apoio_preferencias.semanal.enabled === true);
  const visiveis = visibleApoioEmailKinds({ diariaAtiva, semanalAtiva });
  return nivel ? kindsDoNivel(nivel, visiveis) : visiveis.filter((k) => k === "diaria");
}

/** Meses do Núcleo e caneca: só para o Núcleo e só com o início gravado. Leitura
 *  que falha vira "sem contagem", nunca um número inventado nem página caída. */
async function lerContagem(
  env: Env,
  email: string,
  nivel: ApoioNivel | null,
  now: Date,
): Promise<NucleoContagem | null> {
  if (nivel !== "patrono") return null;
  try {
    return nucleoContagem(await env.ARTIGOS_APOIO_NIVEL.get(await apoioDesdeKvKey(email)), hojeBrasilia(now));
  } catch (e) {
    console.error(`[apoiador] falha lendo o início no Núcleo: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** Votação aberta para a pessoa. Falha de leitura esconde a seção (GET), nunca
 *  derruba a página de bônus e preferências. */
async function lerVotacao(
  env: Env,
  email: string,
  nivel: ApoioNivel | null,
  now: Date,
): Promise<VotacaoPagina | null> {
  // O eleitorado é o Conselho e o Núcleo (mantenedor/patrono). Quem tem outro
  // nível, ou nível ilegível, nunca é eleitor: nem chega a listar as cédulas
  // (`kv.list` é cobrado como escrita e toda visita à página passaria por ele, #16040).
  if (nivel !== "mantenedor" && nivel !== "patrono") return null;
  try {
    return await lerVotacaoAberta(env.POLL, email, now);
  } catch (e) {
    console.error(`[apoiador] falha lendo a votação: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** Convite do grupo da Sala do Núcleo, no KV `ARTICLES`. O repositório é público:
 *  o link nunca vai para o código (ver README). */
export const GRUPO_NUCLEO_KV_KEY = "apoiador:grupo-nucleo";

/** Pure: só um convite do WhatsApp vira link; qualquer outro valor, `null`. */
export function grupoNucleoUrl(raw: string | null | undefined): string | null {
  // O app copia o convite com `?mode=...`: a query não faz falta.
  const v = (raw ?? "").trim().split("?")[0];
  return /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]+$/.test(v) ? v : null;
}

/** Só para o Núcleo e só no link de escrita: o de conteúdo é encaminhável. */
async function lerGrupoNucleo(env: Env, nivel: ApoioNivel | null, escrita: boolean): Promise<string | null> {
  if (nivel !== "patrono" || !escrita || !env.ARTICLES) return null;
  try {
    const url = grupoNucleoUrl(await env.ARTICLES.get(GRUPO_NUCLEO_KV_KEY));
    if (!url) console.error("[apoiador] convite do grupo do Núcleo ausente ou inválido no KV");
    return url;
  } catch (e) {
    console.error(`[apoiador] falha lendo o convite do grupo do Núcleo: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/** Listas dos semanais a que o nível tem direito (#16298). Falha de leitura some
 *  com a lista daquele bônus, nunca com a página. */
async function lerSemanais(env: Env, nivel: ApoioNivel | null): Promise<SemanaisIndice> {
  const out: SemanaisIndice = {};
  if (!nivel) return out;
  if (!env.ARTICLES) {
    console.error("[apoiador] binding ARTICLES ausente: página sem as listas semanais");
    return out;
  }
  const kv = env.ARTICLES;
  await Promise.all(
    beneficiosDoNivel(nivel).map(async (b) => {
      const produto = BENEFICIO_SEMANAL[b.id];
      if (!produto) return;
      try {
        const raw = await kv.get(semanalIndexKvKey(produto));
        const indice = parseSemanalIndex(raw, (n) =>
          console.error(`[apoiador] índice de ${produto}: ${n} item(ns) malformado(s) fora da lista`));
        if (indice) out[produto] = indice;
        else console.error(`[apoiador] índice de ${produto} ${raw ? "ilegível" : "ausente"}`);
      } catch (e) {
        console.error(`[apoiador] falha lendo o índice de ${produto}: ${e instanceof Error ? e.message : e}`);
      }
    }),
  );
  return out;
}

async function readRecord(env: Env, email: string): Promise<ApoioPrefRecord | null> {
  return parsePrefRecord(await env.POLL.get(await prefRecordKvKey(email)));
}

interface VotoDaVisita {
  votacao: VotacaoPagina | null;
  aviso: AvisoVoto | null;
}

/**
 * A seção de voto de um GET (#15950). Com `ciclo`/`opcao` na URL (botão do e-mail
 * da votação), lê a cédula daquele ciclo e marca a opção; todo clique que não
 * pode virar voto ganha um aviso, inclusive falha de leitura, que nunca se passa
 * por votação encerrada. Sem o link, é a seção de sempre.
 *
 * `cedula` (sem `ciclo`/`opcao`) é a volta de quem já passou por `/votar`
 * (#16344): mostra aquela cédula sem aviso, e, como pelo link do e-mail, só a
 * cédula e o eleitorado decidem, mesmo sem o nível sincronizado.
 */
async function lerVotoDaVisita(url: URL, env: Env, resolved: ResolvedOk, now: Date): Promise<VotoDaVisita> {
  const ciclo = url.searchParams.get("ciclo");
  const opcao = url.searchParams.get("opcao");
  const porLink = ciclo !== null || opcao !== null;
  // Voto grava: sem escrita a seção nem é lida (#16024).
  if (!resolved.escrita) return { votacao: null, aviso: porLink ? "leitura" : null };
  const daPagina = () => lerVotacao(env, resolved.email, resolved.nivel, now);
  if (!porLink) {
    const cedula = url.searchParams.get("cedula");
    if (cedula === null) return { votacao: await daPagina(), aviso: null };
    try {
      const votacao = await lerVotacaoDoCiclo(env.POLL, resolved.email, cedula, now);
      return { votacao: votacao ?? (await daPagina()), aviso: null };
    } catch (e) {
      console.error(`[apoiador] falha lendo a cédula da volta: ${e instanceof Error ? e.message : e}`);
      return { votacao: await daPagina(), aviso: null };
    }
  }
  // Sem o ciclo não há cédula a julgar: nunca dizer que a votação fechou (#16344).
  if (!ciclo) return { votacao: await daPagina(), aviso: "incompleto" };
  let votacao: VotacaoPagina | null;
  try {
    votacao = await lerVotacaoDoCiclo(env.POLL, resolved.email, ciclo, now);
  } catch (e) {
    console.error(`[apoiador] falha lendo a votação do link: ${e instanceof Error ? e.message : e}`);
    return { votacao: null, aviso: "indisponivel" };
  }
  if (!votacao) return { votacao: await daPagina(), aviso: "fechada" };
  const escolha = votacao.opcoes.find((o) => String(o.n) === opcao);
  if (!escolha) return { votacao, aviso: "opcao" };
  return { votacao: { ...votacao, escolhaDoEmail: escolha.n }, aviso: null };
}

export async function handleGet(request: Request, env: Env, now: () => Date = () => new Date()): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;
  const agora = now();
  const voto = await lerVotoDaVisita(new URL(request.url), env, resolved, agora);
  return html(
    renderApoiadorPage({
      emailMascarado: maskEmail(resolved.email),
      nivel: resolved.nivel,
      token: resolved.token,
      tokenConteudo: resolved.tokenConteudo,
      somenteLeitura: !resolved.escrita,
      optouts: resolved.escrita ? caixasDesmarcadas(await readRecord(env, resolved.email)) : [],
      kinds: kindsFor(env, resolved.nivel),
      semanais: await lerSemanais(env, resolved.nivel),
      grupoNucleo: await lerGrupoNucleo(env, resolved.nivel, resolved.escrita),
      salvo: false,
      votacao: voto.votacao,
      avisoVoto: voto.aviso,
      // A data de entrada no Núcleo é dado pessoal: link de conteúdo encaminhado não a mostra (#16024).
      contagem: resolved.escrita ? await lerContagem(env, resolved.email, resolved.nivel, agora) : null,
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
  if (!resolved.escrita) return somenteLeitura();
  // #16046: sem o nível, `kindsFor` serviria só a diária e os opt-outs das
  // outras caixas seriam descartados com "Escolhas salvas". No GET degradar é
  // certo; no POST, recusar sem gravar nada.
  if (resolved.nivelIndisponivel) return html(renderApoiadorErroPage(MSG_INDISPONIVEL), 503);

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
  const anterior = await readRecord(env, resolved.email);
  const record = buildPrefRecord(form.getAll("receber"), now(), {
    mostrados,
    anteriores: anterior?.optouts,
    optinsAnteriores: anterior?.optins,
  });
  await env.POLL.put(await prefRecordKvKey(resolved.email), JSON.stringify(record));
  const agora = now();
  return html(
    renderApoiadorPage({
      emailMascarado: maskEmail(resolved.email),
      nivel: resolved.nivel,
      token: resolved.token,
      tokenConteudo: resolved.tokenConteudo,
      optouts: caixasDesmarcadas(record),
      kinds: kindsFor(env, resolved.nivel),
      semanais: await lerSemanais(env, resolved.nivel),
      grupoNucleo: await lerGrupoNucleo(env, resolved.nivel, resolved.escrita),
      salvo: true,
      votacao: await lerVotacao(env, resolved.email, resolved.nivel, agora),
      contagem: await lerContagem(env, resolved.email, resolved.nivel, agora),
    }),
  );
}

/** `POST /votar?t=TOKEN`: grava o voto do tema e devolve a página inteira. */
export async function handleVotar(
  request: Request,
  env: Env,
  now: () => Date = () => new Date(),
): Promise<Response> {
  const resolved = await resolveRequest(request, env);
  if (!resolved.ok) return resolved.response;
  if (!resolved.escrita) return somenteLeitura();
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return html(renderApoiadorErroPage("Não recebi o voto. Volte e clique em Votar."), 400);
  }
  const ciclo = form.get("ciclo");
  const opcao = form.get("opcao");
  if (typeof ciclo !== "string" || typeof opcao !== "string") {
    return html(renderApoiadorErroPage("Escolha uma opção antes de votar."), 400);
  }
  const agora = now();
  let resultado;
  try {
    resultado = await registrarVoto(env.POLL, resolved.email, ciclo, opcao, agora);
  } catch (e) {
    console.error(`[apoiador] falha gravando o voto: ${e instanceof Error ? e.message : e}`);
    return html(renderApoiadorErroPage("Não consegui registrar o voto agora. Tente de novo em alguns minutos."), 503);
  }
  if (!resultado.ok) return html(renderApoiadorErroPage(resultado.mensagem), resultado.status);
  return html(
    renderApoiadorPage({
      emailMascarado: maskEmail(resolved.email),
      nivel: resolved.nivel,
      token: resolved.token,
      tokenConteudo: resolved.tokenConteudo,
      // O voto já está gravado: releitura que falha não vira erro (#16047).
      optouts: await readRecord(env, resolved.email).then(caixasDesmarcadas).catch(() => caixasDesmarcadas(null)),
      kinds: kindsFor(env, resolved.nivel),
      semanais: await lerSemanais(env, resolved.nivel),
      grupoNucleo: await lerGrupoNucleo(env, resolved.nivel, resolved.escrita),
      salvo: false,
      votacao: resultado.votacao,
      votoSalvo: true,
      contagem: await lerContagem(env, resolved.email, resolved.nivel, agora),
    }),
  );
}

// #4777: robots.txt próprio (sem ele o host serviria o default da Cloudflare, que
// bloqueia crawlers de IA). Política vigente: crawlers de IA liberados; a página
// é por token e já sai com `noindex, nofollow` (meta + X-Robots-Tag no 404), então
// o robots não precisa esconder nada. Sem sitemap: não há páginas públicas a listar.
const ROBOTS_TXT = renderCuradoriaRobotsTxt();

import { withSecurityHeaders } from "../../../scripts/lib/shared/security-headers.ts"; // #16389
export default withSecurityHeaders({
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(ROBOTS_TXT, {
        status: 200,
        headers: { "Content-Type": "text/plain;charset=utf-8", "Cache-Control": "public, max-age=3600" },
      });
    }
    if (url.pathname === "/votar") {
      if (request.method === "POST") return handleVotar(request, env);
      // Aba restaurada ou endereço reaberto depois do voto: volta à página, sem votar.
      if (request.method === "GET" || request.method === "HEAD") {
        const t = url.searchParams.get(APOIADOR_TOKEN_QUERY_PARAM);
        const cedula = parseCicloVotacao(url.searchParams.get("cedula") ?? "");
        const volta = cedula ? `&cedula=${cedula}` : "";
        const destino = t === null ? "/" : `/?${APOIADOR_TOKEN_QUERY_PARAM}=${encodeURIComponent(t)}${volta}#voto`;
        return new Response(null, { status: 303, headers: { ...HTML_HEADERS, Location: destino } });
      }
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
    }
    if (url.pathname !== "/" && url.pathname !== "") {
      return new Response("Not found", { status: 404, headers: { "X-Robots-Tag": "noindex" } });
    }
    if (request.method === "GET" || request.method === "HEAD") return handleGet(request, env);
    if (request.method === "POST") return handlePost(request, env);
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD, POST" } });
  },
}, { identityParams: ["t"] });
