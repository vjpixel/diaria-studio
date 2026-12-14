/**
 * scripts/lib/anuncios-painel-core.ts (#15349)
 *
 * Núcleo PURO do painel de anúncios (`/painel/anuncios`): recebe a
 * configuração dos produtos e o snapshot gravado e calcula o que a página
 * mostra (resumo por produto, faixa contra a meta, progresso do teste ativo,
 * linha de frescor). Sem fs, sem rede, sem relógio: `hoje` chega por
 * parâmetro. A montagem do HTML fica em `scripts/studio-ui/studio-anuncios.ts`.
 *
 * Resultado que vale (corpo da issue, seção 2):
 *   - produto pago (`venda_hotmart`): venda aprovada na Hotmart com origem
 *     Meta (`src`), descontada transação reembolsada;
 *   - aula gratuita (`inscricao_kit`): inscrição no formulário do Kit com
 *     origem de anúncio da Meta (UTM, #15446), sem a equipe. As orgânicas
 *     aparecem à parte (`ResumoProduto.formKit`), fora do custo.
 */
import { campanhaDoProduto, type ProdutoAnuncio } from "./anuncios-produtos-config.ts";
import type { AnunciosSnapshot, FonteAnuncios, SecaoSnapshot } from "./anuncios-snapshot.ts";

export type PeriodoId = "hoje" | "7d" | "30d" | "teste";

export const PERIODOS: ReadonlyArray<{ id: PeriodoId; rotulo: string }> = [
  { id: "hoje", rotulo: "Hoje" },
  { id: "7d", rotulo: "7 dias" },
  { id: "30d", rotulo: "30 dias" },
  { id: "teste", rotulo: "Teste ativo" },
];

export const PERIODO_PADRAO: PeriodoId = "7d";

/** @pure */
export function parsePeriodoId(v: string | null | undefined): PeriodoId {
  return PERIODOS.some((p) => p.id === v) ? (v as PeriodoId) : PERIODO_PADRAO;
}

/** Valor do dropdown de produto que mostra todos (#15444). Também o default. */
export const PRODUTO_TODOS = "todos";

export interface FiltroProduto<T> {
  /** Produtos que a página mostra: todos, ou só o escolhido. */
  produtos: T[];
  /** Id do produto escolhido; `null` em "Todos" (inclusive quando o id da URL não existe). */
  selecionado: string | null;
  /** Aviso quando o id da URL não bate com nenhum produto; `null` nos outros casos. */
  aviso: string | null;
}

/**
 * Filtro do dropdown de produto (#15444): `?produto=<id>` restringe a página
 * a um produto. Ausente, vazio ou "todos" mostra todos; id desconhecido cai
 * em "Todos" com aviso, sem quebrar a página. Só filtra o que já está na
 * configuração: nenhuma coleta. @pure
 */
export function filtrarProdutos<T extends { id: string }>(produtos: readonly T[], id: string | null | undefined): FiltroProduto<T> {
  const pedido = id?.trim() ?? "";
  if (!pedido || pedido === PRODUTO_TODOS) return { produtos: [...produtos], selecionado: null, aviso: null };
  const achado = produtos.find((p) => p.id === pedido);
  if (achado) return { produtos: [achado], selecionado: achado.id, aviso: null };
  return {
    produtos: [...produtos],
    selecionado: null,
    aviso: `produto "${pedido}" não existe em data/anuncios/produtos.json; mostrando todos`,
  };
}

/**
 * Query string do painel, compondo `fresh`, `periodo` e `produto` (#15444).
 * Produto `null` (Todos) fica fora da URL. Devolve o texto cru (com `&`),
 * para o chamador escapar ao pôr em atributo HTML. @pure
 */
export function queryDoPainel(o: { periodo: PeriodoId; produto: string | null; fresh?: boolean }): string {
  const partes: string[] = [];
  if (o.fresh) partes.push("fresh=1");
  partes.push(`periodo=${encodeURIComponent(o.periodo)}`);
  if (o.produto) partes.push(`produto=${encodeURIComponent(o.produto)}`);
  return `?${partes.join("&")}`;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function somarDias(dia: string, n: number): string {
  return new Date(Date.parse(`${dia}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function diasEntre(de: string, ate: string): number {
  return Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / DAY_MS) + 1;
}

/**
 * Período concreto (inclusivo) de um produto. "Teste ativo" sem teste
 * configurado devolve `null`; o teste vai do início até o fim configurado ou
 * hoje, o que vier antes. @pure
 */
export function resolverPeriodo(id: PeriodoId, produto: Pick<ProdutoAnuncio, "teste">, hoje: string): { de: string; ate: string } | null {
  switch (id) {
    case "hoje":
      return { de: hoje, ate: hoje };
    case "7d":
      return { de: somarDias(hoje, -6), ate: hoje };
    case "30d":
      return { de: somarDias(hoje, -29), ate: hoje };
    case "teste": {
      if (!produto.teste) return null;
      const ate = produto.teste.fim && produto.teste.fim < hoje ? produto.teste.fim : hoje;
      return ate < produto.teste.inicio ? null : { de: produto.teste.inicio, ate };
    }
  }
}

export type OrigemVenda = "meta" | "newsletter" | "linkedin" | "outros" | "sem_origem";

export const ORIGENS_META: ReadonlySet<string> = new Set(["meta", "facebook", "instagram", "fb", "ig", "meta-ads", "facebook-ads"]);
const ORIGENS_NEWSLETTER = new Set(["newsletter", "diaria", "diar.ia.br", "kit", "email", "e-mail"]);

/**
 * Classifica o `src` da Hotmart. `src` quebrado com `&amp;` (caso do
 * LinkedIn: `linkedin&amp;utm_medium=...`) vale pelo trecho antes do
 * `&`, com `quebrado: true` para o painel avisar. @pure
 */
export function classificarSrc(src: string | null): { origem: OrigemVenda; quebrado: boolean } {
  if (!src || !src.trim()) return { origem: "sem_origem", quebrado: false };
  const bruto = src.trim().toLowerCase();
  const quebrado = bruto.includes("&amp;");
  const cabeca = bruto.split(/&amp;|&/)[0].trim();
  if (!cabeca) return { origem: "sem_origem", quebrado };
  if (ORIGENS_META.has(cabeca)) return { origem: "meta", quebrado };
  if (ORIGENS_NEWSLETTER.has(cabeca)) return { origem: "newsletter", quebrado };
  if (cabeca === "linkedin" || cabeca.startsWith("linkedin")) return { origem: "linkedin", quebrado };
  return { origem: "outros", quebrado };
}

/** Faixa do custo por resultado contra a meta do produto. */
export type FaixaMeta = "dentro" | "acima" | "teto" | "sem-meta" | "sem-dado" | "sem-gasto";

/**
 * - `dentro`: custo por resultado ≤ meta;
 * - `acima`: acima da meta, até o teto;
 * - `teto`: acima do teto;
 * - `sem-gasto`: nada gasto no período (neutro: sem gasto não há custo a
 *   julgar, e um resultado sem gasto não veio dos anúncios).
 * Sem resultado ainda, o gasto inteiro é o piso do custo do 1º resultado:
 * gasto acima do teto já é `teto`, acima da meta é `acima`, senão `dentro`
 * (cedo demais para reprovar). @pure
 */
export function faixaDoCusto(gasto: number | null, resultados: number | null, metaCpr: number | null, tetoCpr: number | null): FaixaMeta {
  if (gasto === null || resultados === null) return "sem-dado";
  if (gasto <= 0) return "sem-gasto";
  if (metaCpr === null) return "sem-meta";
  const teto = tetoCpr ?? metaCpr;
  const custo = resultados > 0 ? gasto / resultados : gasto;
  if (custo > teto) return "teto";
  if (custo > metaCpr) return "acima";
  return "dentro";
}

export interface ProgressoTeste {
  inicio: string;
  fim: string | null;
  gasto: number;
  orcamento: number | null;
  resultados: number | null;
  metaResultados: number | null;
  diasDecorridos: number;
  /** Dias até o fim, contando hoje; `null` sem data de fim. */
  diasRestantes: number | null;
  /** Gasto médio por dia desde o início. */
  ritmoGastoDia: number;
  /** Gasto por dia que fecha o orçamento no fim; `null` sem orçamento ou fim. */
  ritmoNecessarioDia: number | null;
}

export interface ResumoProduto {
  produto: ProdutoAnuncio;
  periodo: { de: string; ate: string } | null;
  gasto: number | null;
  resultados: number | null;
  custoPorResultado: number | null;
  faixa: FaixaMeta;
  /** Campanhas da Meta que entraram pela regra do produto, no período. */
  campanhas: string[];
  teste: ProgressoTeste | null;
  /** Só em `inscricao_kit` (#15446): o form inteiro no período, separado por origem. */
  formKit: { total: number; anuncio: number; organicas: number } | null;
  avisos: string[];
}

function dentro(dia: string, p: { de: string; ate: string }): boolean {
  return dia >= p.de && dia <= p.ate;
}

function gastoNoPeriodo(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, p: { de: string; ate: string }): { gasto: number; campanhas: string[] } | null {
  const dados = snapshot.meta.dados;
  if (!dados) return null;
  let gasto = 0;
  const campanhas = new Set<string>();
  for (const l of dados.linhas) {
    if (!dentro(l.dia, p)) continue;
    if (!campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome })) continue;
    gasto += l.gasto;
    campanhas.add(l.campanhaNome || l.campanhaId);
  }
  return { gasto: Math.round(gasto * 100) / 100, campanhas: [...campanhas].sort() };
}

/** Resultados que valem do produto no período; `null` sem a fonte. @pure */
export function resultadosNoPeriodo(
  produto: ProdutoAnuncio,
  snapshot: AnunciosSnapshot,
  p: { de: string; ate: string },
): { n: number; srcQuebrado: number; semOrigem: number; organicas: number } | null {
  if (produto.hotmart) {
    const dados = snapshot.hotmart.dados;
    if (!dados) return null;
    const { produtoId, ofertas } = produto.hotmart;
    let n = 0;
    let srcQuebrado = 0;
    let semOrigem = 0;
    for (const l of dados.linhas) {
      if (l.produtoId !== produtoId || !dentro(l.dia, p)) continue;
      if (ofertas.length > 0 && (!l.oferta || !ofertas.includes(l.oferta))) continue;
      const c = classificarSrc(l.src);
      if (c.quebrado) srcQuebrado += l.vendas;
      if (c.origem === "sem_origem") semOrigem += l.vendas;
      if (c.origem === "meta") n += l.vendas;
    }
    return { n, srcQuebrado, semOrigem, organicas: 0 };
  }
  if (produto.kit) {
    const dados = snapshot.kit.dados;
    if (!dados) return null;
    const formId = produto.kit.formId;
    let n = 0;
    let organicas = 0;
    for (const l of dados.linhas) {
      if (l.formId !== formId || !dentro(l.dia, p)) continue;
      n += l.inscricoes;
      organicas += l.organicas;
    }
    return { n, srcQuebrado: 0, semOrigem: 0, organicas };
  }
  return null;
}

function fonteDoResultado(produto: ProdutoAnuncio): FonteAnuncios {
  return produto.resultado === "venda_hotmart" ? "hotmart" : "kit";
}

function coberturaCurta(secao: SecaoSnapshot<{ de: string; ate: string }>, p: { de: string; ate: string }): string | null {
  const d = secao.dados;
  if (!d) return null;
  if (p.de < d.de || p.ate > d.ate) return `a coleta cobre ${d.de} a ${d.ate}; o período pedido (${p.de} a ${p.ate}) passa disso`;
  return null;
}

/** Resumo de um produto no período escolhido. @pure */
export function resumirProduto(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, periodoId: PeriodoId, hoje: string): ResumoProduto {
  const avisos: string[] = [];
  const periodo = resolverPeriodo(periodoId, produto, hoje);
  let gasto: number | null = null;
  let resultados: number | null = null;
  let campanhas: string[] = [];
  let formKit: ResumoProduto["formKit"] = null;
  if (!periodo) {
    avisos.push("produto sem teste ativo configurado (teste.inicio): escolha outro período");
  } else {
    const g = gastoNoPeriodo(produto, snapshot, periodo);
    if (g) {
      gasto = g.gasto;
      campanhas = g.campanhas;
      const cob = coberturaCurta(snapshot.meta, periodo);
      if (cob) avisos.push(`Meta: ${cob}`);
    }
    const r = resultadosNoPeriodo(produto, snapshot, periodo);
    if (r) {
      resultados = r.n;
      if (produto.kit) formKit = { total: r.n + r.organicas, anuncio: r.n, organicas: r.organicas };
      if (r.srcQuebrado > 0) avisos.push(`${r.srcQuebrado} venda(s) com src quebrado por "&amp;" (contadas pelo trecho antes do &)`);
      const fonte = fonteDoResultado(produto);
      const cob = coberturaCurta(snapshot[fonte], periodo);
      if (cob) avisos.push(`${fonte === "hotmart" ? "Hotmart" : "Kit"}: ${cob}`);
    }
    if (g && g.campanhas.length === 0 && gasto === 0) {
      avisos.push("nenhuma campanha da Meta com gasto bate com a regra de nome deste produto no período");
    }
  }
  const custoPorResultado = gasto !== null && resultados ? Math.round((gasto / resultados) * 100) / 100 : null;
  return {
    produto,
    periodo,
    gasto,
    resultados,
    custoPorResultado,
    faixa: faixaDoCusto(gasto, resultados, produto.metaCpr, produto.tetoCpr),
    campanhas,
    teste: progressoDoTeste(produto, snapshot, hoje),
    formKit,
    avisos,
  };
}

/** Progresso do teste ativo (orçamento, ritmo, meta de resultados). @pure */
export function progressoDoTeste(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, hoje: string): ProgressoTeste | null {
  const t = produto.teste;
  if (!t || hoje < t.inicio) return null;
  const ate = t.fim && t.fim < hoje ? t.fim : hoje;
  const p = { de: t.inicio, ate };
  const g = gastoNoPeriodo(produto, snapshot, p);
  if (!g) return null;
  const r = resultadosNoPeriodo(produto, snapshot, p);
  const diasDecorridos = diasEntre(t.inicio, ate);
  const diasRestantes = t.fim ? Math.max(0, diasEntre(hoje, t.fim)) : null;
  const ritmoNecessarioDia =
    t.orcamento !== null && diasRestantes !== null && diasRestantes > 0
      ? Math.max(0, Math.round(((t.orcamento - g.gasto) / diasRestantes) * 100) / 100)
      : null;
  return {
    inicio: t.inicio,
    fim: t.fim,
    gasto: g.gasto,
    orcamento: t.orcamento,
    resultados: r ? r.n : null,
    metaResultados: t.metaResultados,
    diasDecorridos,
    diasRestantes,
    ritmoGastoDia: Math.round((g.gasto / diasDecorridos) * 100) / 100,
    ritmoNecessarioDia,
  };
}

/** "12/12 às 09h41" em Brasília. @pure */
export function fmtDiaHoraBrt(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const partes = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const v = (t: string) => partes.find((p) => p.type === t)?.value ?? "";
  return `${v("day")}/${v("month")} às ${v("hour")}h${v("minute")}`;
}

export const ROTULO_FONTE: Record<FonteAnuncios, string> = {
  meta: "dados da Meta",
  hotmart: "vendas da Hotmart",
  kit: "inscrições do Kit",
  anuncios: "anúncios da Meta",
};

/**
 * Linha do banner de frescor: "dados da Meta de 12/12 às 09h41, vendas da
 * Hotmart de 12/12 às 09h40, inscrições do Kit: ainda sem coleta". @pure
 */
export function linhaDeFrescor(snapshot: AnunciosSnapshot | null, fontes: readonly FonteAnuncios[] = ["meta", "hotmart", "kit"]): string {
  return fontes
    .map((f) => {
      const em = snapshot?.[f].coletadoEm;
      return em ? `${ROTULO_FONTE[f]} de ${fmtDiaHoraBrt(em)}` : `${ROTULO_FONTE[f]}: ainda sem coleta`;
    })
    .join(", ");
}

/** Fontes que os produtos configurados usam (a Meta, por campanha e por anúncio, sempre). @pure */
export function fontesUsadas(produtos: readonly ProdutoAnuncio[]): FonteAnuncios[] {
  const out: FonteAnuncios[] = ["meta", "anuncios"];
  if (produtos.some((p) => p.hotmart)) out.push("hotmart");
  if (produtos.some((p) => p.kit)) out.push("kit");
  return out;
}
