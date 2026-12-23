/**
 * scripts/lib/anuncios-atribuicao.ts (#15349, fatia 4)
 *
 * Seções 6 (vendas reais e atribuição) e 7 (evolução diária) do painel de
 * anúncios. Núcleo puro sobre o snapshot já coletado: sem fs, rede nem
 * relógio.
 *
 * - Vendas da Hotmart por origem (`src`): Meta, newsletter, LinkedIn, outros,
 *   sem origem. `src` quebrado com `&amp;` entra pela cabeça (LinkedIn) e
 *   conta como quebrado, para o painel avisar.
 * - "Compras que a Meta atribui" × "vendas com src=meta": a primeira soma as
 *   ações de compra do Meta nas campanhas do produto; sem essa ação no
 *   snapshot, vem `null` ("sem dado"), nunca zero.
 * - Evolução diária: gasto, resultados e custo por resultado por dia. As
 *   marcas do diário de anúncios (página nova, teste começando) não entram:
 *   o diário não é lido pelo Studio (pendência registrada na issue); o início
 *   do teste ativo, que está no `produtos.json`, vira marca.
 */
import { campanhaDoProduto, type ProdutoAnuncio } from "./anuncios-produtos-config.ts";
import { classificarSrc, resolverPeriodo, type OrigemVenda, type PeriodoId } from "./anuncios-painel-core.ts";
import { linhaDoKit, type AnunciosSnapshot } from "./anuncios-snapshot.ts";

export const ORIGENS_ORDEM: readonly OrigemVenda[] = ["meta", "newsletter", "linkedin", "outros", "sem_origem"];

export const ROTULO_ORIGEM: Record<OrigemVenda, string> = {
  meta: "Meta",
  newsletter: "Newsletter",
  linkedin: "LinkedIn (orgânico)",
  outros: "Outros orgânicos",
  sem_origem: "Sem origem",
};

/** `action_type` da Meta que contam como compra. */
export function ehAcaoDeCompra(tipo: string): boolean {
  const t = tipo.toLowerCase();
  return t === "purchase" || t === "omni_purchase" || t.endsWith(".purchase") || t.endsWith("_purchase");
}

export interface AtribuicaoProduto {
  produto: ProdutoAnuncio;
  periodo: { de: string; ate: string } | null;
  /** `null` = produto sem Hotmart ou fonte sem coleta. */
  porOrigem: Record<OrigemVenda, number> | null;
  total: number;
  srcQuebrado: number;
  /** Compras que a Meta atribui (soma das ações de compra); `null` sem dado. */
  comprasMeta: number | null;
  /** Vendas da Hotmart com `src=meta`. */
  vendasSrcMeta: number | null;
  avisos: string[];
}

const dentro = (dia: string, p: { de: string; ate: string }) => dia >= p.de && dia <= p.ate;

/** Vendas por origem e Meta × Hotmart no período. @pure */
export function atribuicaoDoProduto(produto: ProdutoAnuncio, snap: AnunciosSnapshot, periodoId: PeriodoId, hoje: string): AtribuicaoProduto {
  const periodo = resolverPeriodo(periodoId, produto, hoje);
  const base: AtribuicaoProduto = { produto, periodo, porOrigem: null, total: 0, srcQuebrado: 0, comprasMeta: null, vendasSrcMeta: null, avisos: [] };
  if (!periodo) return { ...base, avisos: ["sem período para este produto (sem teste ativo)"] };
  if (!produto.hotmart) return { ...base, avisos: ["produto de resultado por inscrição: sem vendas na Hotmart"] };
  const hm = snap.hotmart.dados;
  if (!hm) return { ...base, avisos: ["sem coleta da Hotmart"] };
  const { produtoId, ofertas } = produto.hotmart;
  const porOrigem = Object.fromEntries(ORIGENS_ORDEM.map((o) => [o, 0])) as Record<OrigemVenda, number>;
  let total = 0;
  let srcQuebrado = 0;
  for (const l of hm.linhas) {
    if (l.produtoId !== produtoId || !dentro(l.dia, periodo)) continue;
    if (ofertas.length > 0 && (!l.oferta || !ofertas.includes(l.oferta))) continue;
    const c = classificarSrc(l.src);
    porOrigem[c.origem] += l.vendas;
    total += l.vendas;
    if (c.quebrado) srcQuebrado += l.vendas;
  }
  const avisos: string[] = [];
  if (periodo.de < hm.de || periodo.ate > hm.ate) avisos.push(`a coleta da Hotmart cobre ${hm.de} a ${hm.ate}; o período passa disso`);
  if (srcQuebrado > 0) avisos.push(`${srcQuebrado} venda(s) com src quebrado (&amp;): contadas pela origem antes do &`);
  let comprasMeta: number | null = null;
  const meta = snap.meta.dados;
  if (meta) {
    let achou = false;
    let soma = 0;
    for (const l of meta.linhas) {
      if (!dentro(l.dia, periodo) || !campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome })) continue;
      for (const [tipo, n] of Object.entries(l.acoes ?? {})) {
        if (ehAcaoDeCompra(tipo)) {
          achou = true;
          soma += n;
        }
      }
    }
    comprasMeta = achou ? soma : null;
  }
  if (comprasMeta === null) avisos.push("a coleta da Meta não traz ação de compra: sem comparação Meta × Hotmart");
  else if (comprasMeta > porOrigem.meta) avisos.push(`a Meta atribui ${comprasMeta} compra(s) e a Hotmart tem ${porOrigem.meta} com src=meta: parte veio de outro canal`);
  return { produto, periodo, porOrigem, total, srcQuebrado, comprasMeta, vendasSrcMeta: porOrigem.meta, avisos };
}

export interface DiaEvolucao {
  dia: string;
  gasto: number;
  /** `null` sem fonte do resultado. */
  resultados: number | null;
  /** `null` quando não há resultado ou gasto no dia. */
  custoPorResultado: number | null;
  marcas: string[];
}

export interface EvolucaoProduto {
  produto: ProdutoAnuncio;
  periodo: { de: string; ate: string } | null;
  dias: DiaEvolucao[];
  avisos: string[];
}

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Gasto, resultados e custo por resultado por dia. @pure */
export function evolucaoDoProduto(produto: ProdutoAnuncio, snap: AnunciosSnapshot, periodoId: PeriodoId, hoje: string): EvolucaoProduto {
  const periodo = resolverPeriodo(periodoId, produto, hoje);
  if (!periodo) return { produto, periodo, dias: [], avisos: ["sem período para este produto (sem teste ativo)"] };
  const meta = snap.meta.dados;
  if (!meta) return { produto, periodo, dias: [], avisos: ["sem coleta da Meta"] };
  const gasto = new Map<string, number>();
  for (const l of meta.linhas) {
    if (!dentro(l.dia, periodo) || !campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome })) continue;
    gasto.set(l.dia, (gasto.get(l.dia) ?? 0) + l.gasto);
  }
  const res = new Map<string, number>();
  let fonteResultado = false;
  if (produto.hotmart && snap.hotmart.dados) {
    fonteResultado = true;
    const { produtoId, ofertas } = produto.hotmart;
    for (const l of snap.hotmart.dados.linhas) {
      if (l.produtoId !== produtoId || !dentro(l.dia, periodo)) continue;
      if (ofertas.length > 0 && (!l.oferta || !ofertas.includes(l.oferta))) continue;
      if (classificarSrc(l.src).origem === "meta") res.set(l.dia, (res.get(l.dia) ?? 0) + l.vendas);
    }
  } else if (produto.kit && snap.kit.dados) {
    fonteResultado = true;
    for (const l of snap.kit.dados.linhas) {
      if (linhaDoKit(l, produto.kit) && dentro(l.dia, periodo)) res.set(l.dia, (res.get(l.dia) ?? 0) + l.inscricoes);
    }
  }
  const diasSet = new Set<string>([...gasto.keys(), ...res.keys()]);
  const dias: DiaEvolucao[] = [...diasSet].sort().map((dia) => {
    const g = r2(gasto.get(dia) ?? 0);
    const n = fonteResultado ? (res.get(dia) ?? 0) : null;
    const marcas: string[] = [];
    if (produto.teste && produto.teste.inicio === dia) marcas.push("início do teste ativo");
    return { dia, gasto: g, resultados: n, custoPorResultado: n && n > 0 && g > 0 ? r2(g / n) : null, marcas };
  });
  const avisos: string[] = [];
  if (!fonteResultado) avisos.push("sem coleta da fonte do resultado: só o gasto por dia");
  return { produto, periodo, dias, avisos };
}
