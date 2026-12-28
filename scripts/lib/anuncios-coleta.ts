/**
 * scripts/lib/anuncios-coleta.ts (#15349)
 *
 * Coleta ao vivo do painel de anúncios ("Atualizar agora", `?fresh=1`): Meta
 * (insights por campanha e dia, com as ações do funil; e, para o ranking,
 * insights por anúncio, por posicionamento e a lista de anúncios), Hotmart (vendas pela rota autenticada
 * `GET /hotmart/vendas` do Worker `diaria-site`, a mesma do
 * `sync-hotmart-vendas.ts`) e Kit dos cursos (inscrições no formulário,
 * separadas entre anúncio e orgânicas pela UTM, #15446).
 *
 * Só LEITURA, nas três: nenhuma chamada aqui escreve na Meta, na Hotmart ou
 * no Kit (o painel só sugere, fora de escopo da issue).
 *
 * Fail-soft POR FONTE: `coletarAnuncios` nunca lança; cada fonte devolve
 * `{ ok: false, erro }` (credencial ausente, rede, resposta estranha) sem
 * derrubar as outras, e `mesclarColeta` (anuncios-snapshot.ts) preserva o
 * último dado bom dela.
 *
 * As dependências de rede chegam por parâmetro (`FontesColeta`): o Studio
 * liga os clientes reais, os testes passam fakes. Os agregadores
 * (`agregarInsightsMeta`, `agregarVendas`, `agregarInscricoes`) são puros e
 * só guardam contagens, nunca e-mail ou nome.
 */
import type { AnunciosConfig } from "./anuncios-produtos-config.ts";
import type {
  AnuncioLinha,
  AnunciosDados,
  ColetaAnuncios,
  HotmartDados,
  HotmartLinha,
  KitDados,
  KitLinha,
  MetaDados,
  MetaLinha,
  ResultadoColeta,
} from "./anuncios-snapshot.ts";
import { KIT_CRITERIO } from "./anuncios-snapshot.ts";
import { brtDay } from "./shared/hotmart-abandono.ts";
import { HOTMART_VENDAS_PATH, type VendaRecord } from "./shared/hotmart-vendas.ts";
import { parseRespostaVendas, planejarJanelas } from "./hotmart-vendas-espelho.ts";
import { META_ADS_GRAPH_VERSION, metaGraphBase, safeNextPageUrl } from "./shared/meta-graph.ts";
import { acaoGuardada, acoesConfiguradas } from "./anuncios-funil.ts";
import { EFFECTIVE_STATUS_LISTAVEIS, ehPosicionamentoPrincipal } from "./meta-posicionamentos.ts";
import { ORIGENS_META } from "./anuncios-painel-core.ts";
import { extractFormSubscriberUtm, turmaDoInscrito, type KitFormSubscriberReferrer } from "./kit-cursos-utm.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Teto de páginas da Graph API por coleta (cada página traz até 500 linhas). */
export const META_INSIGHTS_MAX_PAGES = 40;
/** Janela padrão quando nenhum produto tem teste ativo mais antigo. */
export const COLETA_DIAS_PADRAO = 30;
/** Teto de dias da coleta (mantém a chamada à Meta e à rota da Hotmart pequenas). */
export const COLETA_DIAS_MAX = 90;

/** Inscrito como o endpoint de formulário do Kit devolve (só o que se lê aqui). */
export interface KitInscritoBruto extends KitFormSubscriberReferrer {
  /** Id do inscrito no Kit (é por ele que a equipe é descontada, `kit.equipe_ids`). */
  id?: number;
  email_address: string;
  added_at?: string | null;
  created_at?: string | null;
}

type Indisponivel = { indisponivel: string };

export interface FontesColeta {
  meta: { fetchImpl: FetchLike; accessToken: string; contaId: string; apiBase?: string } | Indisponivel;
  hotmart: { buscarJanela: (de: string, ate: string) => Promise<readonly VendaRecord[]> } | Indisponivel;
  kit: {
    listarFormulario: (formId: number) => Promise<readonly KitInscritoBruto[]>;
    listarEmailsDaTag: (tagId: number) => Promise<readonly string[]>;
  } | Indisponivel;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function somarDias(dia: string, n: number): string {
  return new Date(Date.parse(`${dia}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Período da coleta: do início de teste ativo mais antigo (ou dos últimos
 * `COLETA_DIAS_PADRAO` dias, o que vier antes) até hoje, nunca mais que
 * `COLETA_DIAS_MAX` dias. @pure
 */
export function periodoDeColeta(config: AnunciosConfig, hoje: string): { de: string; ate: string } {
  let de = somarDias(hoje, -(COLETA_DIAS_PADRAO - 1));
  for (const p of config.produtos) {
    if (p.teste && p.teste.inicio < de) de = p.teste.inicio;
  }
  const piso = somarDias(hoje, -(COLETA_DIAS_MAX - 1));
  if (de < piso) de = piso;
  if (de > hoje) de = hoje;
  return { de, ate: hoje };
}

// ── Meta ─────────────────────────────────────────────────────────────────

interface MetaAcaoBruta {
  action_type?: unknown;
  value?: unknown;
}

interface MetaInsightsRow {
  campaign_id?: unknown;
  campaign_name?: unknown;
  date_start?: unknown;
  spend?: unknown;
  impressions?: unknown;
  inline_link_clicks?: unknown;
  actions?: unknown;
}

function numero(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/**
 * Converte o `actions` da Graph API (`[{ action_type, value }]`) no mapa que
 * vai para o snapshot, só com os tipos que o funil e o ranking leem
 * (`acaoGuardada`). `null` quando a linha não trouxe `actions`. @pure
 */
export function agregarAcoes(actions: unknown, extras: ReadonlySet<string> = new Set()): Record<string, number> | null {
  if (!Array.isArray(actions)) return null;
  const out: Record<string, number> = {};
  for (const a of actions as MetaAcaoBruta[]) {
    if (!a || typeof a.action_type !== "string" || !acaoGuardada(a.action_type, extras)) continue;
    out[a.action_type] = (out[a.action_type] ?? 0) + numero(a.value);
  }
  return out;
}

/**
 * Normaliza as linhas cruas de `act_{id}/insights` (level=campaign,
 * time_increment=1). Linha sem nenhuma ação no dia vem sem `actions` da
 * Graph API: vira `acoes: {}` quando a coleta pediu o campo (`comAcoes`),
 * para o funil distinguir "zero" de "coleta antiga". @pure
 */
export function agregarInsightsMeta(rows: readonly MetaInsightsRow[], opts: { comAcoes?: boolean; extras?: ReadonlySet<string> } = {}): MetaLinha[] {
  const out: MetaLinha[] = [];
  for (const r of rows) {
    const campanhaId = typeof r.campaign_id === "string" ? r.campaign_id : typeof r.campaign_id === "number" ? String(r.campaign_id) : null;
    const dia = typeof r.date_start === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.date_start) ? r.date_start : null;
    if (!campanhaId || !dia) continue;
    const linha: MetaLinha = {
      campanhaId,
      campanhaNome: typeof r.campaign_name === "string" ? r.campaign_name : "",
      dia,
      gasto: numero(r.spend),
      impressoes: numero(r.impressions),
      cliquesLink: numero(r.inline_link_clicks),
    };
    const acoes = agregarAcoes(r.actions, opts.extras);
    if (acoes) linha.acoes = acoes;
    else if (opts.comAcoes) linha.acoes = {};
    out.push(linha);
  }
  return out;
}

/** Troca o valor do token por `***` num texto que vai para a página ou o snapshot. @pure */
export function semToken(s: string, token: string): string {
  return token ? s.split(token).join("***") : s;
}

type FonteMeta = Exclude<FontesColeta["meta"], Indisponivel>;

/**
 * GET paginado na Graph API (só leitura). Token no header, nunca na query
 * (#7893); o `paging.next` não o reintroduz. Erro vira `{ ok: false }` com o
 * token redigido.
 */
async function buscarPaginasMeta(fonte: FonteMeta, urlInicial: string, rotulo: string): Promise<{ ok: true; rows: any[] } | { ok: false; erro: string }> {
  const headers = { Authorization: `Bearer ${fonte.accessToken}` };
  const rows: any[] = [];
  let url = urlInicial;
  for (let pagina = 1; ; pagina++) {
    if (pagina > META_INSIGHTS_MAX_PAGES) {
      return { ok: false, erro: `Meta: mais de ${META_INSIGHTS_MAX_PAGES} páginas de ${rotulo}; coleta abortada` };
    }
    let res: Response;
    let payload: any;
    try {
      res = await fonte.fetchImpl(url, { headers });
      payload = await res.json();
    } catch (e) {
      return { ok: false, erro: semToken(`Meta: falha de rede ou corpo não-JSON (${e instanceof Error ? e.message : String(e)})`, fonte.accessToken) };
    }
    if (!res.ok || payload?.error) {
      const msg = typeof payload?.error?.message === "string" ? payload.error.message : JSON.stringify(payload ?? null).slice(0, 200);
      return { ok: false, erro: semToken(`Meta: HTTP ${res.status} (${msg})`, fonte.accessToken) };
    }
    // Lista vazia vem como `data: []` (conferido na API, #16949): sem `data`
    // é resposta truncada ou em outro formato, não "zero linhas".
    if (!Array.isArray(payload?.data)) return { ok: false, erro: `Meta: HTTP ${res.status} sem \`data\` em ${rotulo}` };
    rows.push(...payload.data);
    const next = payload?.paging?.next;
    if (typeof next !== "string" || !next) break;
    try {
      url = safeNextPageUrl(next, urlInicial); // #16393
    } catch (e) {
      return { ok: false, erro: semToken(`Meta: ${(e as Error).message}`, fonte.accessToken) };
    }
  }
  return { ok: true, rows };
}

function baseMeta(fonte: FonteMeta): string {
  return fonte.apiBase ?? metaGraphBase(META_ADS_GRAPH_VERSION);
}

function timeRange(periodo: { de: string; ate: string }): string {
  return encodeURIComponent(JSON.stringify({ since: periodo.de, until: periodo.ate }));
}

export async function coletarMeta(
  fonte: FontesColeta["meta"],
  periodo: { de: string; ate: string },
  extras: ReadonlySet<string> = new Set(),
): Promise<ResultadoColeta<MetaDados>> {
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  const fields = "campaign_id,campaign_name,spend,impressions,inline_link_clicks,actions";
  const url = `${baseMeta(fonte)}/act_${fonte.contaId}/insights?level=campaign&time_increment=1&time_range=${timeRange(periodo)}&fields=${fields}&limit=500`;
  const r = await buscarPaginasMeta(fonte, url, "insights");
  if (!r.ok) return r;
  return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: agregarInsightsMeta(r.rows, { comAcoes: true, extras }) } };
}

// ── Meta por anúncio (ranking) ───────────────────────────────────────────

function idTexto(v: unknown): string | null {
  return typeof v === "string" && v ? v : typeof v === "number" ? String(v) : null;
}

/**
 * Junta as três respostas da coleta por anúncio: insights sem quebra (gasto,
 * frequência, ações), insights quebrados por posicionamento (impressões e
 * cliques nos principais) e a lista de anúncios (status e miniatura). Só
 * entra anúncio que aparece nos insights do período. @pure
 */
export function agregarAnunciosMeta(
  totais: readonly any[],
  porPosicionamento: readonly any[],
  anuncios: readonly any[],
  extras: ReadonlySet<string> = new Set(),
): AnuncioLinha[] {
  const principais = new Map<string, { impressoes: number; cliques: number }>();
  for (const r of porPosicionamento) {
    const id = idTexto(r?.ad_id);
    if (!id) continue;
    if (!ehPosicionamentoPrincipal(r.publisher_platform, r.platform_position)) continue;
    const atual = principais.get(id) ?? { impressoes: 0, cliques: 0 };
    atual.impressoes += numero(r.impressions);
    atual.cliques += numero(r.inline_link_clicks);
    principais.set(id, atual);
  }
  const info = new Map<string, { status: string | null; miniatura: string | null }>();
  for (const a of anuncios) {
    const id = idTexto(a?.id);
    if (!id) continue;
    const thumb = a?.creative?.thumbnail_url;
    info.set(id, {
      status: typeof a.effective_status === "string" ? a.effective_status : null,
      miniatura: typeof thumb === "string" && thumb.startsWith("https://") ? thumb : null,
    });
  }
  const out: AnuncioLinha[] = [];
  for (const r of totais) {
    const anuncioId = idTexto(r?.ad_id);
    const campanhaId = idTexto(r?.campaign_id);
    if (!anuncioId || !campanhaId) continue;
    const p = principais.get(anuncioId) ?? { impressoes: 0, cliques: 0 };
    const i = info.get(anuncioId);
    const freq = numero(r.frequency);
    out.push({
      anuncioId,
      nome: typeof r.ad_name === "string" ? r.ad_name : anuncioId,
      campanhaId,
      campanhaNome: typeof r.campaign_name === "string" ? r.campaign_name : "",
      status: i?.status ?? null,
      miniatura: i?.miniatura ?? null,
      gasto: numero(r.spend),
      impressoes: numero(r.impressions),
      cliquesLink: numero(r.inline_link_clicks),
      frequencia: freq > 0 ? freq : null,
      impressoesPrincipais: p.impressoes,
      cliquesPrincipais: p.cliques,
      acoes: agregarAcoes(r.actions, extras) ?? {},
    });
  }
  return out;
}

/**
 * Coleta por anúncio para o ranking: três GETs de leitura na mesma conta
 * (insights `level=ad` sem quebra, insights `level=ad` por
 * `publisher_platform,platform_position`, e `act_{id}/ads` para status e
 * miniatura). Qualquer um falhando derruba só esta seção.
 */
export async function coletarAnunciosMeta(
  fonte: FontesColeta["meta"],
  periodo: { de: string; ate: string },
  extras: ReadonlySet<string> = new Set(),
): Promise<ResultadoColeta<AnunciosDados>> {
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  const base = `${baseMeta(fonte)}/act_${fonte.contaId}`;
  const tr = timeRange(periodo);
  const totais = await buscarPaginasMeta(
    fonte,
    `${base}/insights?level=ad&time_range=${tr}&fields=ad_id,ad_name,campaign_id,campaign_name,spend,impressions,inline_link_clicks,frequency,actions&limit=500`,
    "insights por anúncio",
  );
  if (!totais.ok) return totais;
  const porPos = await buscarPaginasMeta(
    fonte,
    `${base}/insights?level=ad&time_range=${tr}&breakdowns=publisher_platform,platform_position&fields=ad_id,impressions,inline_link_clicks&limit=500`,
    "insights por posicionamento",
  );
  if (!porPos.ok) return porPos;
  // Sem `effective_status` a listagem omite ARCHIVED, que os insights trazem com
  // gasto (#15508). DELETED não pode ser pedido aqui (#16917).
  const status = encodeURIComponent(JSON.stringify(EFFECTIVE_STATUS_LISTAVEIS));
  const anuncios = await buscarPaginasMeta(
    fonte,
    `${base}/ads?fields=id,effective_status,creative%7Bthumbnail_url%7D&effective_status=${status}&limit=500`,
    "anúncios",
  );
  if (!anuncios.ok) return anuncios;
  return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: agregarAnunciosMeta(totais.rows, porPos.rows, anuncios.rows, extras) } };
}

// ── Hotmart ──────────────────────────────────────────────────────────────

/**
 * Conta compras aprovadas por produto, oferta, dia, `src` e `sck`. Transação
 * com reembolso ou chargeback no mesmo conjunto não conta. Linhas fora do
 * período ficam de fora. @pure
 */
export function agregarVendas(registros: readonly VendaRecord[], periodo: { de: string; ate: string }): HotmartLinha[] {
  const desfeitas = new Set<string>();
  for (const r of registros) {
    if (r.evento === "reembolsada" || r.evento === "chargeback") desfeitas.add(r.transacao);
  }
  const contagem = new Map<string, HotmartLinha>();
  const vistas = new Set<string>();
  for (const r of registros) {
    if (r.evento !== "aprovada" || desfeitas.has(r.transacao) || vistas.has(r.transacao)) continue;
    if (r.dia < periodo.de || r.dia > periodo.ate) continue;
    vistas.add(r.transacao);
    const src = r.src ? r.src.trim().toLowerCase() : null;
    const chave = JSON.stringify([r.produto_id, r.oferta, r.dia, src, r.sck]);
    const atual = contagem.get(chave);
    if (atual) atual.vendas++;
    else contagem.set(chave, { produtoId: r.produto_id, oferta: r.oferta, dia: r.dia, src, sck: r.sck, vendas: 1 });
  }
  return [...contagem.values()].sort((a, b) => (a.dia < b.dia ? -1 : a.dia > b.dia ? 1 : 0));
}

/** Sem User-Agent a Cloudflare às vezes responde com challenge em vez da rota. */
const HOTMART_USER_AGENT = "diaria-studio-painel-anuncios/1.0 (+https://diar.ia.br)";
export const HOTMART_FETCH_TIMEOUT_MS = 30_000;

/**
 * Uma janela de `GET /hotmart/vendas` (rota autenticada do Worker
 * `diaria-site`, leitura). Mesma requisição de `buscarJanelaHttp` do
 * `sync-hotmart-vendas.ts`, repetida aqui porque `scripts/lib/` não importa
 * CLI de topo (regra 5 de `test/lib-boundary.test.ts`). Lança em erro: quem
 * chama (`coletarHotmart`) transforma em `{ ok: false }`.
 */
export async function buscarJanelaHotmart(
  fetchImpl: FetchLike,
  baseUrl: string,
  token: string,
  de: string,
  ate: string,
): Promise<readonly VendaRecord[]> {
  const u = new URL(HOTMART_VENDAS_PATH, baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`);
  u.searchParams.set("de", de);
  u.searchParams.set("ate", ate);
  const res = await fetchImpl(u.toString(), {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json", "User-Agent": HOTMART_USER_AGENT },
    signal: AbortSignal.timeout(HOTMART_FETCH_TIMEOUT_MS),
  });
  const texto = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(texto);
  } catch {
    throw new Error(`/hotmart/vendas ${de}..${ate}: HTTP ${res.status}, corpo não é JSON`);
  }
  if (!res.ok) throw new Error(`/hotmart/vendas ${de}..${ate}: HTTP ${res.status}`);
  return parseRespostaVendas(body).registros;
}

export async function coletarHotmart(
  fonte: FontesColeta["hotmart"],
  periodo: { de: string; ate: string },
): Promise<ResultadoColeta<HotmartDados>> {
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  try {
    const registros: VendaRecord[] = [];
    for (const janela of planejarJanelas(periodo.de, periodo.ate)) {
      registros.push(...(await fonte.buscarJanela(janela.de, janela.ate)));
    }
    return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: agregarVendas(registros, periodo) } };
  } catch (e) {
    return { ok: false, erro: `Hotmart: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ── Kit ──────────────────────────────────────────────────────────────────

/**
 * `utm_medium` de tráfego orgânico das redes da Meta: link da bio, post
 * orgânico, compartilhamento (`scripts/lib/shared/utm-registry.ts`,
 * `docs/utm-superficies-externas.md`). Com `utm_source=instagram` ou
 * `facebook`, eles separam o perfil do anúncio. `nextags` NÃO entra: a origem
 * do chatbot é mista (post orgânico e anúncio), e a convenção decidida pelo
 * editor é contá-lo como anúncio, igual à coleta da aula (`ehMediumPago`,
 * #15346). Ver `NEXTAGS_ATRIBUICAO` no `utm-registry.ts` (#15460).
 */
export const MEDIUMS_ORGANICOS: ReadonlySet<string> = new Set([
  "bio",
  "organic",
  "organico",
  "orgânico",
  "organic_social",
  "social",
  "comentario",
  "share",
  "referral",
]);

/**
 * Origem de uma inscrição do form (#15446): `anuncio` quando a UTM que o Kit
 * gravou (`referrer_utm_parameters`, com a query do `referrer` de reserva) tem
 * `utm_source` da Meta (`meta`, `facebook`, `instagram`, `fb`, `ig`...; o
 * mesmo conjunto do `src` da Hotmart) e um `utm_medium` que não é orgânico.
 * Sem UTM, ou com outra origem (diar.ia.br, grupo, indicação), é `organica`.
 * @pure
 */
export function origemDaInscricao(s: KitFormSubscriberReferrer): "anuncio" | "organica" {
  const utm = extractFormSubscriberUtm(s);
  const source = utm.utm_source?.trim().toLowerCase() ?? "";
  if (!ORIGENS_META.has(source)) return "organica";
  const medium = utm.utm_medium?.trim().toLowerCase() ?? "";
  return MEDIUMS_ORGANICOS.has(medium) ? "organica" : "anuncio";
}

/** Quem é da equipe: e-mails da tag (`kit.tag_equipe_id`) e ids do Kit (`kit.equipe_ids`). */
export interface EquipeKit {
  emails: ReadonlySet<string>;
  ids: ReadonlySet<number>;
}

/**
 * Inscrições por dia (Brasília) no formulário, sem a equipe, separadas por
 * origem (#15446): `inscricoes` são só as de anúncio (o resultado que entra
 * no custo) e `organicas` o resto do form. Usa `added_at` (entrada NESTE
 * formulário); sem ele, `created_at`. @pure
 */
export function agregarInscricoes(
  formId: number,
  inscritos: readonly KitInscritoBruto[],
  equipe: EquipeKit,
  periodo: { de: string; ate: string },
): { linhas: KitLinha[]; equipeDescontada: number } {
  const porDia = new Map<string, { inscricoes: number; organicas: number }>();
  let equipeDescontada = 0;
  for (const s of inscritos) {
    const quando = Date.parse(s.added_at ?? s.created_at ?? "");
    if (Number.isNaN(quando)) continue;
    const dia = brtDay(quando);
    if (dia < periodo.de || dia > periodo.ate) continue;
    if (equipe.emails.has(s.email_address.trim().toLowerCase()) || (typeof s.id === "number" && equipe.ids.has(s.id))) {
      equipeDescontada++;
      continue;
    }
    const atual = porDia.get(dia) ?? { inscricoes: 0, organicas: 0 };
    if (origemDaInscricao(s) === "anuncio") atual.inscricoes++;
    else atual.organicas++;
    porDia.set(dia, atual);
  }
  const linhas = [...porDia.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([dia, c]) => ({ formId, dia, inscricoes: c.inscricoes, organicas: c.organicas }));
  return { linhas, equipeDescontada };
}

export async function coletarKit(
  fonte: FontesColeta["kit"],
  config: AnunciosConfig,
  periodo: { de: string; ate: string },
): Promise<ResultadoColeta<KitDados>> {
  const formularios = config.produtos.filter((p) => p.kit).map((p) => p.kit!);
  const vazio: KitDados = { de: periodo.de, ate: periodo.ate, criterio: KIT_CRITERIO, linhas: [], equipeDescontada: 0 };
  if (formularios.length === 0) return { ok: true, dados: vazio };
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  try {
    const linhas: KitLinha[] = [];
    let equipeDescontada = 0;
    const tagsLidas = new Map<number, ReadonlySet<string>>();
    // #16356: dois produtos podem apontar o mesmo form. Uma leva de linhas por
    // (form, turma), senão quem consome somaria a mesma inscrição duas vezes.
    // A equipe da chave é a união das tags e dos ids de todos os produtos dela.
    type Chave = { formId: number; turma?: string; tagIds: Set<number>; equipeIds: number[] };
    const porChave = new Map<string, Chave>();
    for (const f of formularios) {
      const chave = `${f.formId}/${f.turma ?? ""}`;
      const c = porChave.get(chave) ?? { formId: f.formId, turma: f.turma, tagIds: new Set<number>(), equipeIds: [] };
      if (f.tagEquipeId) c.tagIds.add(f.tagEquipeId);
      c.equipeIds.push(...f.equipeIds);
      porChave.set(chave, c);
    }
    const inscritosDoForm = new Map<number, readonly KitInscritoBruto[]>();
    for (const f of porChave.values()) {
      const emails = new Set<string>();
      for (const tagId of f.tagIds) {
        if (!tagsLidas.has(tagId)) {
          const lidos = await fonte.listarEmailsDaTag(tagId);
          tagsLidas.set(tagId, new Set(lidos.map((e) => e.trim().toLowerCase())));
        }
        for (const e of tagsLidas.get(tagId)!) emails.add(e);
      }
      const equipe: EquipeKit = { emails, ids: new Set(f.equipeIds) };
      let inscritos = inscritosDoForm.get(f.formId);
      if (!inscritos) {
        inscritos = await fonte.listarFormulario(f.formId);
        inscritosDoForm.set(f.formId, inscritos);
      }
      const daTurma = f.turma === undefined ? inscritos : inscritos.filter((s) => turmaDoInscrito(s) === f.turma);
      const r = agregarInscricoes(f.formId, daTurma, equipe, periodo);
      linhas.push(...(f.turma === undefined ? r.linhas : r.linhas.map((l) => ({ ...l, turma: f.turma }))));
      equipeDescontada += r.equipeDescontada;
    }
    return { ok: true, dados: { ...vazio, linhas, equipeDescontada } };
  } catch (e) {
    return { ok: false, erro: `Kit: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ── orquestração ─────────────────────────────────────────────────────────

/** Coleta as fontes em paralelo (Meta por campanha e por anúncio, Hotmart, Kit). Nunca lança. */
export async function coletarAnuncios(
  config: AnunciosConfig,
  fontes: FontesColeta,
  agora: Date = new Date(),
): Promise<ColetaAnuncios> {
  const periodo = periodoDeColeta(config, brtDay(agora.getTime()));
  const precisaHotmart = config.produtos.some((p) => p.hotmart);
  const extras = acoesConfiguradas(config.produtos);
  const [meta, hotmart, kit, anuncios] = await Promise.all([
    coletarMeta(fontes.meta, periodo, extras).catch((e): ResultadoColeta<MetaDados> => ({ ok: false, erro: `Meta: ${String(e)}` })),
    precisaHotmart
      ? coletarHotmart(fontes.hotmart, periodo).catch((e): ResultadoColeta<HotmartDados> => ({ ok: false, erro: `Hotmart: ${String(e)}` }))
      : Promise.resolve<ResultadoColeta<HotmartDados>>({ ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: [] } }),
    coletarKit(fontes.kit, config, periodo).catch((e): ResultadoColeta<KitDados> => ({ ok: false, erro: `Kit: ${String(e)}` })),
    coletarAnunciosMeta(fontes.meta, periodo, extras).catch((e): ResultadoColeta<AnunciosDados> => ({ ok: false, erro: `Meta (anúncios): ${String(e)}` })),
  ]);
  return { meta, hotmart, kit, anuncios };
}
