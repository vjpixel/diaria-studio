/**
 * scripts/lib/anuncios-ranking.ts (#15349, fatia 2)
 *
 * Núcleo PURO da seção 4 do painel de anúncios ("Ranking de anúncios"):
 * três grupos (Excelentes, Em teste, Arquivados) com as regras da issue.
 *
 *   - Produto pago (`venda_hotmart`): CTR do link só nos posicionamentos
 *     principais, faixa de 85% de Wilson. Excelente com pelo menos 500
 *     impressões nos principais e a faixa inteira em 1,5% ou mais;
 *     Arquivado com a faixa inteira abaixo de 1,5%.
 *   - Aula gratuita (`inscricao_kit`): custo por inscrição com faixa de 85%
 *     de Poisson (intervalo exato de Garwood sobre a contagem de
 *     inscrições). Excelente com a faixa inteira abaixo do limite; Arquivado
 *     com a faixa inteira acima do limite e pelo menos R$ 25 gastos. Limite =
 *     `teto_cpr` do produto, R$ 5 quando ausente (o número da issue, que é o
 *     teto da aula de 17/12).
 *   - Anúncio pausado fora de Excelentes vai para Arquivados.
 *
 * Ordem dentro do grupo pelo PISO da faixa, lido como o lado pessimista
 * dela: no CTR, o limite inferior (maior primeiro); no custo, o limite
 * superior (menor primeiro). Ordenar custo pelo limite inferior poria no topo
 * um anúncio com R$ 2 gastos e nenhuma inscrição.
 *
 * Vendas por anúncio: venda aprovada na Hotmart com `src` de Meta cujo `sck`
 * é o código `ADnn` do nome do anúncio (ou o id dele). Inscrição por anúncio
 * na aula: a ação de cadastro que a Meta atribui ao anúncio (o Kit não sabe
 * de que anúncio veio cada inscrito).
 */
import type { ProdutoAnuncio } from "./anuncios-produtos-config.ts";
import { campanhaDoProduto } from "./anuncios-produtos-config.ts";
import type { AnuncioLinha, AnunciosSnapshot } from "./anuncios-snapshot.ts";
import { ACOES_PADRAO, valorAcao } from "./anuncios-funil.ts";
import { classificarSrc } from "./anuncios-painel-core.ts";

/** z de 85% bilateral (Φ⁻¹(0,925)). */
export const Z_85 = 1.4395314709384563;
export const CONFIANCA_RANKING = 0.85;
/** CTR que separa Excelente de Arquivado nos produtos pagos. */
export const CTR_LIMITE = 0.015;
/** Impressões nos principais para um anúncio pago ser Excelente. */
export const IMPRESSOES_MIN_EXCELENTE = 500;
/** Limite de custo por inscrição quando o produto não tem `teto_cpr`. */
export const CUSTO_INSCRICAO_LIMITE_PADRAO = 5;
/** Gasto mínimo para arquivar um anúncio da aula pelo custo. */
export const GASTO_MIN_ARQUIVAR = 25;

/**
 * Posicionamentos principais (`publisher_platform:platform_position` da
 * Meta): feed, stories e reels de Facebook e Instagram.
 */
export const POSICIONAMENTOS_PRINCIPAIS: ReadonlySet<string> = new Set([
  "facebook:feed",
  "facebook:story",
  "facebook:facebook_reels",
  "instagram:stream",
  "instagram:story",
  "instagram:reels",
]);

/** `effective_status` que contam como anúncio pausado. */
const STATUS_PAUSADO = new Set(["PAUSED", "ADSET_PAUSED", "CAMPAIGN_PAUSED", "ARCHIVED", "DELETED"]);

export interface Faixa {
  piso: number;
  teto: number;
}

/** Intervalo de Wilson para uma proporção. `null` sem tentativas. @pure */
export function wilson(sucessos: number, n: number, z: number = Z_85): Faixa | null {
  if (!(n > 0)) return null;
  const p = Math.min(1, Math.max(0, sucessos / n));
  const z2 = z * z;
  const den = 1 + z2 / n;
  const centro = (p + z2 / (2 * n)) / den;
  const meia = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / den;
  return { piso: Math.max(0, centro - meia), teto: Math.min(1, centro + meia) };
}

/** log P(X ≤ k) para X ~ Poisson(λ), estável para λ e k grandes. @pure */
function logCdfPoisson(k: number, lambda: number): number {
  if (lambda <= 0) return 0;
  const lnL = Math.log(lambda);
  let termo = -lambda;
  let max = termo;
  const termos = [termo];
  for (let i = 1; i <= k; i++) {
    termo += lnL - Math.log(i);
    termos.push(termo);
    if (termo > max) max = termo;
  }
  let soma = 0;
  for (const t of termos) soma += Math.exp(t - max);
  return max + Math.log(soma);
}

function bissecao(f: (x: number) => number, lo: number, hi: number): number {
  for (let i = 0; i < 200 && hi - lo > 1e-9 * Math.max(1, hi); i++) {
    const meio = (lo + hi) / 2;
    if (f(meio) > 0) lo = meio;
    else hi = meio;
  }
  return (lo + hi) / 2;
}

/**
 * Intervalo exato (Garwood) da taxa λ de Poisson dada a contagem `k`, com
 * a confiança pedida. Para k = 0 o piso é 0. @pure
 */
export function poissonFaixa(k: number, confianca: number = CONFIANCA_RANKING): Faixa {
  const n = Math.max(0, Math.floor(k));
  const caudaLn = Math.log((1 - confianca) / 2);
  const caudaAltaLn = Math.log(1 - (1 - confianca) / 2);
  const limite = n + 20 * Math.sqrt(n + 1) + 20;
  // Teto: P(X ≤ n; λ) = (1-c)/2, decrescente em λ.
  const teto = bissecao((l) => logCdfPoisson(n, l) - caudaLn, 0, limite);
  // Piso: P(X ≤ n-1; λ) = 1-(1-c)/2.
  const piso = n === 0 ? 0 : bissecao((l) => logCdfPoisson(n - 1, l) - caudaAltaLn, 0, limite);
  return { piso, teto };
}

/** Número do código `ADnn` num nome de anúncio ou num `sck`. @pure */
export function codigoAnuncio(s: string | null | undefined): number | null {
  if (!s) return null;
  const m = /(?:^|[^a-z0-9])ad[\s_-]?(\d{1,4})(?![0-9])/i.exec(s);
  return m ? Number(m[1]) : null;
}

export type GrupoRanking = "excelente" | "teste" | "arquivado";

export interface AnuncioRanqueado {
  linha: AnuncioLinha;
  grupo: GrupoRanking;
  motivo: string;
  /** CTR nos principais (pago) ou custo por inscrição (aula). */
  faixa: Faixa | null;
  /** Valor que ordena dentro do grupo (ver docblock). */
  ordem: number;
  ctr: number | null;
  cpc: number | null;
  cpm: number | null;
  checkouts: number;
  /** Pago: vendas pelo sck; aula: inscrições atribuídas pela Meta. */
  resultados: number;
  custoPorResultado: number | null;
}

export interface RankingProduto {
  produto: ProdutoAnuncio;
  periodo: { de: string; ate: string } | null;
  excelentes: AnuncioRanqueado[];
  emTeste: AnuncioRanqueado[];
  arquivados: AnuncioRanqueado[];
  avisos: string[];
}

function pausado(status: string | null): boolean {
  return status !== null && STATUS_PAUSADO.has(status.toUpperCase());
}

/** Vendas por código de anúncio (e por `sck` literal) no período. @pure */
export function vendasPorSck(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot, p: { de: string; ate: string }): { porCodigo: Map<number, number>; porSck: Map<string, number> } | null {
  const dados = snapshot.hotmart.dados;
  if (!dados || !produto.hotmart) return null;
  const { produtoId, ofertas } = produto.hotmart;
  const porCodigo = new Map<number, number>();
  const porSck = new Map<string, number>();
  for (const l of dados.linhas) {
    if (l.produtoId !== produtoId || l.dia < p.de || l.dia > p.ate || !l.sck) continue;
    if (ofertas.length > 0 && (!l.oferta || !ofertas.includes(l.oferta))) continue;
    if (classificarSrc(l.src).origem !== "meta") continue;
    const cod = codigoAnuncio(l.sck);
    if (cod !== null) porCodigo.set(cod, (porCodigo.get(cod) ?? 0) + l.vendas);
    else porSck.set(l.sck.trim(), (porSck.get(l.sck.trim()) ?? 0) + l.vendas);
  }
  return { porCodigo, porSck };
}

function arred(v: number): number {
  return Math.round(v * 100) / 100;
}

/** Classifica um anúncio de produto pago pelo CTR nos principais. @pure */
export function classificarPago(linha: AnuncioLinha): { grupo: GrupoRanking; motivo: string; faixa: Faixa | null; ordem: number } {
  const faixa = wilson(linha.cliquesPrincipais, linha.impressoesPrincipais);
  let grupo: GrupoRanking = "teste";
  let motivo = "faixa do CTR ainda cruza 1,5%";
  if (!faixa) motivo = "sem impressões nos posicionamentos principais";
  else if (linha.impressoesPrincipais >= IMPRESSOES_MIN_EXCELENTE && faixa.piso >= CTR_LIMITE) {
    grupo = "excelente";
    motivo = "CTR acima de 1,5% com 85% de confiança";
  } else if (faixa.teto < CTR_LIMITE) {
    grupo = "arquivado";
    motivo = "CTR abaixo de 1,5% com 85% de confiança";
  } else if (faixa.piso >= CTR_LIMITE) {
    motivo = `CTR acima de 1,5%, mas menos de ${IMPRESSOES_MIN_EXCELENTE} impressões nos principais`;
  }
  if (grupo !== "excelente" && pausado(linha.status)) {
    grupo = "arquivado";
    motivo = `pausado (${motivo})`;
  }
  return { grupo, motivo, faixa, ordem: faixa ? faixa.piso : -1 };
}

/** Classifica um anúncio da aula gratuita pelo custo por inscrição. @pure */
export function classificarAula(
  linha: AnuncioLinha,
  inscricoes: number,
  limite: number,
  semAtribuicao = false,
): { grupo: GrupoRanking; motivo: string; faixa: Faixa | null; ordem: number } {
  const lim = `R$ ${limite.toFixed(2).replace(".", ",")}`;
  let grupo: GrupoRanking = "teste";
  let motivo = `faixa do custo ainda cruza ${lim}`;
  let faixa: Faixa | null = null;
  if (linha.gasto <= 0) {
    motivo = "sem gasto no período";
  } else {
    const l = poissonFaixa(inscricoes);
    faixa = { piso: linha.gasto / l.teto, teto: l.piso > 0 ? linha.gasto / l.piso : Number.POSITIVE_INFINITY };
    if (faixa.teto < limite) {
      grupo = "excelente";
      motivo = `custo por inscrição abaixo de ${lim} com 85% de confiança`;
    } else if (semAtribuicao && faixa.piso > limite) {
      // Nenhum anúncio do produto recebeu inscrição da Meta: pixel sem sinal, não custo alto.
      motivo = "sem atribuição: a Meta não atribui inscrição a nenhum anúncio do produto (confira acoes_meta.resultado)";
    } else if (faixa.piso > limite && linha.gasto >= GASTO_MIN_ARQUIVAR) {
      grupo = "arquivado";
      motivo = `custo por inscrição acima de ${lim} com 85% de confiança`;
    } else if (faixa.piso > limite) {
      motivo = `custo acima de ${lim}, mas menos de R$ ${GASTO_MIN_ARQUIVAR} gastos`;
    }
  }
  if (grupo !== "excelente" && pausado(linha.status)) {
    grupo = "arquivado";
    motivo = `pausado (${motivo})`;
  }
  return { grupo, motivo, faixa, ordem: faixa ? faixa.teto : Number.POSITIVE_INFINITY };
}

/** Ranking dos anúncios de um produto (janela da coleta por anúncio). @pure */
export function rankingDoProduto(produto: ProdutoAnuncio, snapshot: AnunciosSnapshot): RankingProduto {
  const avisos: string[] = [];
  const dados = snapshot.anuncios.dados;
  if (!dados) {
    return { produto, periodo: null, excelentes: [], emTeste: [], arquivados: [], avisos: ["sem dado por anúncio da Meta: clique em Atualizar agora"] };
  }
  const periodo = { de: dados.de, ate: dados.ate };
  const linhas = dados.linhas.filter((l) => campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome }));
  const pago = produto.resultado === "venda_hotmart";
  const vendas = pago ? vendasPorSck(produto, snapshot, periodo) : null;
  if (pago && !vendas) avisos.push("sem dado da Hotmart: vendas por anúncio ficam em branco");
  const tiposCheckout = produto.acoesMeta.checkout ? [produto.acoesMeta.checkout] : ACOES_PADRAO.checkout;
  const tiposInscricao = produto.acoesMeta.resultado ? [produto.acoesMeta.resultado] : ACOES_PADRAO.inscricao;
  const limite = produto.tetoCpr ?? CUSTO_INSCRICAO_LIMITE_PADRAO;

  // Pixel sem sinal: a Meta não atribui inscrição a nenhum anúncio que gastou.
  const semAtribuicao = !pago && linhas.some((l) => l.gasto > 0) && linhas.every((l) => valorAcao(l.acoes, tiposInscricao) === 0);
  if (semAtribuicao) avisos.push("Meta não atribui inscrição a nenhum anúncio: configure acoes_meta.resultado; o custo por inscrição não arquiva nada");
  // Mesmo ADnn em vários anúncios: as vendas do sck se dividem entre eles.
  const anunciosPorCodigo = new Map<number, number>();
  for (const l of linhas) {
    const cod = codigoAnuncio(l.nome);
    if (cod !== null) anunciosPorCodigo.set(cod, (anunciosPorCodigo.get(cod) ?? 0) + 1);
  }
  if (pago && vendas) {
    for (const [cod, n] of anunciosPorCodigo) {
      if (n > 1) avisos.push(`sck compartilhado: AD${String(cod).padStart(2, "0")} está em ${n} anúncios; as vendas desse código foram divididas igualmente`);
    }
  }

  const out: AnuncioRanqueado[] = [];
  for (const l of linhas) {
    let resultados = 0;
    if (pago && vendas) {
      const cod = codigoAnuncio(l.nome);
      if (cod !== null) resultados += arred((vendas.porCodigo.get(cod) ?? 0) / (anunciosPorCodigo.get(cod) ?? 1));
      resultados += vendas.porSck.get(l.anuncioId) ?? 0;
    } else if (!pago) {
      resultados = valorAcao(l.acoes, tiposInscricao);
    }
    const c = pago ? classificarPago(l) : classificarAula(l, resultados, limite, semAtribuicao);
    out.push({
      linha: l,
      ...c,
      ctr: l.impressoesPrincipais > 0 ? l.cliquesPrincipais / l.impressoesPrincipais : null,
      cpc: l.cliquesLink > 0 ? arred(l.gasto / l.cliquesLink) : null,
      cpm: l.impressoes > 0 ? arred((l.gasto / l.impressoes) * 1000) : null,
      checkouts: valorAcao(l.acoes, tiposCheckout),
      resultados,
      custoPorResultado: resultados > 0 ? arred(l.gasto / resultados) : null,
    });
  }
  if (linhas.length === 0) avisos.push("nenhum anúncio de campanha deste produto na coleta");
  // Pago: maior piso de CTR primeiro. Aula: menor teto de custo primeiro.
  const cmp = pago ? (a: AnuncioRanqueado, b: AnuncioRanqueado) => b.ordem - a.ordem : (a: AnuncioRanqueado, b: AnuncioRanqueado) => a.ordem - b.ordem;
  const grupo = (g: GrupoRanking) =>
    out.filter((a) => a.grupo === g).sort((a, b) => {
      const d = cmp(a, b);
      return Number.isNaN(d) || d === 0 ? b.linha.gasto - a.linha.gasto : d;
    });
  return { produto, periodo, excelentes: grupo("excelente"), emTeste: grupo("teste"), arquivados: grupo("arquivado"), avisos };
}

/** Cor do CTR (aproximação da Régua Fluxo): abaixo de 1%, até 1,5%, acima. @pure */
export function corDoCtr(ctr: number | null): "ruim" | "atencao" | "bom" | "sem-dado" {
  if (ctr === null) return "sem-dado";
  if (ctr < 0.01) return "ruim";
  if (ctr < CTR_LIMITE) return "atencao";
  return "bom";
}
