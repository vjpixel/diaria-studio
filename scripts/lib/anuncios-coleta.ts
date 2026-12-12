/**
 * scripts/lib/anuncios-coleta.ts (#15349)
 *
 * Coleta ao vivo do painel de anúncios ("Atualizar agora", `?fresh=1`): Meta
 * (insights por campanha e dia), Hotmart (vendas pela rota autenticada
 * `GET /hotmart/vendas` do Worker `diaria-site`, a mesma do
 * `sync-hotmart-vendas.ts`) e Kit dos cursos (inscrições no formulário).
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
  ColetaAnuncios,
  HotmartDados,
  HotmartLinha,
  KitDados,
  KitLinha,
  MetaDados,
  MetaLinha,
  ResultadoColeta,
} from "./anuncios-snapshot.ts";
import { brtDay } from "./shared/hotmart-abandono.ts";
import { HOTMART_VENDAS_PATH, type VendaRecord } from "./shared/hotmart-vendas.ts";
import { parseRespostaVendas, planejarJanelas } from "./hotmart-vendas-espelho.ts";
import { META_ADS_GRAPH_VERSION, metaGraphBase } from "./shared/meta-graph.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Teto de páginas da Graph API por coleta (cada página traz até 500 linhas). */
export const META_INSIGHTS_MAX_PAGES = 40;
/** Janela padrão quando nenhum produto tem teste ativo mais antigo. */
export const COLETA_DIAS_PADRAO = 30;
/** Teto de dias da coleta (mantém a chamada à Meta e à rota da Hotmart pequenas). */
export const COLETA_DIAS_MAX = 90;

/** Inscrito como o endpoint de formulário do Kit devolve (só o que se lê aqui). */
export interface KitInscritoBruto {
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

interface MetaInsightsRow {
  campaign_id?: unknown;
  campaign_name?: unknown;
  date_start?: unknown;
  spend?: unknown;
  impressions?: unknown;
  inline_link_clicks?: unknown;
}

function numero(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
}

/** Normaliza as linhas cruas de `act_{id}/insights` (level=campaign, time_increment=1). @pure */
export function agregarInsightsMeta(rows: readonly MetaInsightsRow[]): MetaLinha[] {
  const out: MetaLinha[] = [];
  for (const r of rows) {
    const campanhaId = typeof r.campaign_id === "string" ? r.campaign_id : typeof r.campaign_id === "number" ? String(r.campaign_id) : null;
    const dia = typeof r.date_start === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.date_start) ? r.date_start : null;
    if (!campanhaId || !dia) continue;
    out.push({
      campanhaId,
      campanhaNome: typeof r.campaign_name === "string" ? r.campaign_name : "",
      dia,
      gasto: numero(r.spend),
      impressoes: numero(r.impressions),
      cliquesLink: numero(r.inline_link_clicks),
    });
  }
  return out;
}

/** Troca o valor do token por `***` num texto que vai para a página ou o snapshot. @pure */
export function semToken(s: string, token: string): string {
  return token ? s.split(token).join("***") : s;
}

export async function coletarMeta(
  fonte: FontesColeta["meta"],
  periodo: { de: string; ate: string },
): Promise<ResultadoColeta<MetaDados>> {
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  const base = fonte.apiBase ?? metaGraphBase(META_ADS_GRAPH_VERSION);
  const timeRange = encodeURIComponent(JSON.stringify({ since: periodo.de, until: periodo.ate }));
  const fields = "campaign_id,campaign_name,spend,impressions,inline_link_clicks";
  let url = `${base}/act_${fonte.contaId}/insights?level=campaign&time_increment=1&time_range=${timeRange}&fields=${fields}&limit=500`;
  // Token no header, nunca na query (#7893); o `paging.next` não o reintroduz.
  const headers = { Authorization: `Bearer ${fonte.accessToken}` };
  const rows: MetaInsightsRow[] = [];
  for (let pagina = 1; ; pagina++) {
    if (pagina > META_INSIGHTS_MAX_PAGES) {
      return { ok: false, erro: `Meta: mais de ${META_INSIGHTS_MAX_PAGES} páginas de insights; coleta abortada` };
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
    if (Array.isArray(payload?.data)) rows.push(...(payload.data as MetaInsightsRow[]));
    const next = payload?.paging?.next;
    if (typeof next !== "string" || !next) break;
    url = next;
  }
  return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: agregarInsightsMeta(rows) } };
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
 * Inscrições por dia (Brasília) no formulário, sem quem tem a tag de equipe.
 * Usa `added_at` (entrada NESTE formulário); sem ele, `created_at`. @pure
 */
export function agregarInscricoes(
  formId: number,
  inscritos: readonly KitInscritoBruto[],
  emailsEquipe: ReadonlySet<string>,
  periodo: { de: string; ate: string },
): { linhas: KitLinha[]; equipeDescontada: number } {
  const porDia = new Map<string, number>();
  let equipeDescontada = 0;
  for (const s of inscritos) {
    const quando = Date.parse(s.added_at ?? s.created_at ?? "");
    if (Number.isNaN(quando)) continue;
    const dia = brtDay(quando);
    if (dia < periodo.de || dia > periodo.ate) continue;
    if (emailsEquipe.has(s.email_address.trim().toLowerCase())) {
      equipeDescontada++;
      continue;
    }
    porDia.set(dia, (porDia.get(dia) ?? 0) + 1);
  }
  const linhas = [...porDia.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([dia, inscricoes]) => ({ formId, dia, inscricoes }));
  return { linhas, equipeDescontada };
}

export async function coletarKit(
  fonte: FontesColeta["kit"],
  config: AnunciosConfig,
  periodo: { de: string; ate: string },
): Promise<ResultadoColeta<KitDados>> {
  const formularios = config.produtos.filter((p) => p.kit).map((p) => p.kit!);
  if (formularios.length === 0) return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: [], equipeDescontada: 0 } };
  if ("indisponivel" in fonte) return { ok: false, erro: fonte.indisponivel };
  try {
    const linhas: KitLinha[] = [];
    let equipeDescontada = 0;
    const tagsLidas = new Map<number, ReadonlySet<string>>();
    for (const f of formularios) {
      let equipe: ReadonlySet<string> = new Set();
      if (f.tagEquipeId) {
        if (!tagsLidas.has(f.tagEquipeId)) {
          const emails = await fonte.listarEmailsDaTag(f.tagEquipeId);
          tagsLidas.set(f.tagEquipeId, new Set(emails.map((e) => e.trim().toLowerCase())));
        }
        equipe = tagsLidas.get(f.tagEquipeId)!;
      }
      const r = agregarInscricoes(f.formId, await fonte.listarFormulario(f.formId), equipe, periodo);
      linhas.push(...r.linhas);
      equipeDescontada += r.equipeDescontada;
    }
    return { ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas, equipeDescontada } };
  } catch (e) {
    return { ok: false, erro: `Kit: ${e instanceof Error ? e.message : String(e)}` };
  }
}

// ── orquestração ─────────────────────────────────────────────────────────

/** Coleta as três fontes em paralelo. Nunca lança. */
export async function coletarAnuncios(
  config: AnunciosConfig,
  fontes: FontesColeta,
  agora: Date = new Date(),
): Promise<ColetaAnuncios> {
  const periodo = periodoDeColeta(config, brtDay(agora.getTime()));
  const precisaHotmart = config.produtos.some((p) => p.hotmart);
  const [meta, hotmart, kit] = await Promise.all([
    coletarMeta(fontes.meta, periodo).catch((e): ResultadoColeta<MetaDados> => ({ ok: false, erro: `Meta: ${String(e)}` })),
    precisaHotmart
      ? coletarHotmart(fontes.hotmart, periodo).catch((e): ResultadoColeta<HotmartDados> => ({ ok: false, erro: `Hotmart: ${String(e)}` }))
      : Promise.resolve<ResultadoColeta<HotmartDados>>({ ok: true, dados: { de: periodo.de, ate: periodo.ate, linhas: [] } }),
    coletarKit(fontes.kit, config, periodo).catch((e): ResultadoColeta<KitDados> => ({ ok: false, erro: `Kit: ${String(e)}` })),
  ]);
  return { meta, hotmart, kit };
}
