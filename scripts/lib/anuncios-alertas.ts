/**
 * scripts/lib/anuncios-alertas.ts (#15349, fatia 3)
 *
 * Alertas de decisão do painel de anúncios (seção 5 da issue). SÓ LEITURA:
 * o painel sugere, nunca mexe na conta da Meta. Núcleo puro (sem fs, rede
 * ou relógio; `hoje` por parâmetro) sobre o snapshot já coletado.
 *
 * Réguas por estrutura da campanha (não se misturam):
 *   - A (1:3:1): gastou o PREÇO inteiro sem vender;
 *   - B (1:1:1): gastou 65% do preço sem vender.
 *   Com a coleta da Hotmart defasada ou venda sem src/src quebrado no
 *   período, o alerta cai de "ação" para "atenção", com o motivo (#15589).
 * Comuns:
 *   - dentro do CPA há 48 horas (hoje e ontem): pode subir 20% a 30%;
 *   - CTR do link abaixo de 1% e CPC acima de R$ 3 (por anúncio): trocar o gancho;
 *   - frequência 4 ou mais com CPM subindo: criativo saturado.
 * "Semana sem 3 anúncios novos" fica de fora: o snapshot não traz a data de
 * criação do anúncio (pendência registrada na issue).
 */
import { campanhaDoProduto, type ProdutoAnuncio } from "./anuncios-produtos-config.ts";
import type { AnunciosSnapshot } from "./anuncios-snapshot.ts";
import { resultadosNoPeriodo } from "./anuncios-painel-core.ts";

export const GASTO_SEM_VENDA_B = 0.65;
export const CTR_ALERTA = 0.01;
export const CPC_ALERTA = 3;
export const FREQUENCIA_ALERTA = 4;
export const IMPRESSOES_MIN_ALERTA = 500;
export const SUBIR_ORCAMENTO = "subir 20% a 30%";

export type Severidade = "acao" | "oportunidade" | "atencao";

export interface AlertaAnuncio {
  id: "gasto-sem-venda" | "dentro-do-cpa" | "trocar-gancho" | "criativo-saturado";
  severidade: Severidade;
  produtoId: string;
  titulo: string;
  /** O que fazer e onde. */
  acao: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
function somarDias(dia: string, n: number): string {
  return new Date(Date.parse(`${dia}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}
function r2(v: number): number {
  return Math.round(v * 100) / 100;
}
function brl(v: number): string {
  return `R$ ${v.toFixed(2).replace(".", ",")}`;
}

function gastoMeta(produto: ProdutoAnuncio, snap: AnunciosSnapshot, de: string, ate: string): { gasto: number; impressoes: number } | null {
  const d = snap.meta.dados;
  if (!d) return null;
  let gasto = 0;
  let impressoes = 0;
  for (const l of d.linhas) {
    if (l.dia < de || l.dia > ate) continue;
    if (!campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome })) continue;
    gasto += l.gasto;
    impressoes += l.impressoes;
  }
  return { gasto: r2(gasto), impressoes };
}

/** Janela do teste ativo até hoje; sem teste, os últimos 30 dias. @pure */
function janelaDoProduto(produto: ProdutoAnuncio, hoje: string): { de: string; ate: string } {
  const t = produto.teste;
  if (t && hoje >= t.inicio) return { de: t.inicio, ate: t.fim && t.fim < hoje ? t.fim : hoje };
  return { de: somarDias(hoje, -29), ate: hoje };
}

/**
 * Motivos para NÃO afirmar "gastou sem vender" com severidade de ação
 * (#15589): a coleta da Hotmart não cobre o trecho da janela que a Meta cobre
 * (rodada falhou e `mesclarColeta` manteve o último dado bom, com `ate`
 * antigo, enquanto o gasto segue acumulando), ou há venda no período que pode
 * ser da Meta sem ter sido contada (src vazio ou quebrado). @pure
 */
function motivosDeIncerteza(
  snap: AnunciosSnapshot,
  j: { de: string; ate: string },
  r: { srcQuebrado: number; semOrigem: number },
): string[] {
  const out: string[] = [];
  const hm = snap.hotmart.dados;
  const mt = snap.meta.dados;
  if (hm && mt) {
    // Só o trecho da janela que a Meta cobre: é nele que o gasto foi somado.
    const de = j.de > mt.de ? j.de : mt.de;
    const ate = j.ate < mt.ate ? j.ate : mt.ate;
    if (de <= ate && (hm.de > de || hm.ate < ate)) {
      out.push(`a coleta da Hotmart cobre ${hm.de} a ${hm.ate}, e o gasto da Meta vai de ${de} a ${ate}: venda fora desse trecho não foi contada`);
    }
  }
  if (r.srcQuebrado > 0) out.push(`${r.srcQuebrado} venda(s) no período com src quebrado`);
  if (r.semOrigem > 0) out.push(`${r.semOrigem} venda(s) no período sem src, que podem ter vindo dos anúncios`);
  return out;
}

function alertaGastoSemVenda(produto: ProdutoAnuncio, snap: AnunciosSnapshot, hoje: string): AlertaAnuncio | null {
  if (produto.resultado !== "venda_hotmart" || produto.preco === null || produto.preco <= 0 || !produto.estrutura) return null;
  const j = janelaDoProduto(produto, hoje);
  const g = gastoMeta(produto, snap, j.de, j.ate);
  const r = resultadosNoPeriodo(produto, snap, j);
  if (!g || !r || r.n > 0) return null;
  const limite = produto.estrutura === "A" ? produto.preco : r2(produto.preco * GASTO_SEM_VENDA_B);
  if (g.gasto < limite) return null;
  const regua = produto.estrutura === "A" ? "o preço inteiro" : "65% do preço";
  const titulo = `${produto.nome}: ${brl(g.gasto)} gastos sem venda (estrutura ${produto.estrutura}, limite ${regua} = ${brl(limite)})`;
  const incerteza = motivosDeIncerteza(snap, j, r);
  if (incerteza.length > 0) {
    // Rebaixado (#15589): o dado não sustenta "ação"; o editor confere antes.
    return {
      id: "gasto-sem-venda",
      severidade: "atencao",
      produtoId: produto.id,
      titulo: `${titulo}, sem confirmação`,
      acao: `Conferir as vendas na Hotmart antes de cortar: ${incerteza.join("; ")}.`,
    };
  }
  return {
    id: "gasto-sem-venda",
    severidade: "acao",
    produtoId: produto.id,
    titulo,
    acao: "Revisar a oferta e a página antes de gastar mais; rodar /trafego-otimizar.",
  };
}

function alertaDentroDoCpa(produto: ProdutoAnuncio, snap: AnunciosSnapshot, hoje: string): AlertaAnuncio | null {
  if (produto.metaCpr === null) return null;
  const j = { de: somarDias(hoje, -1), ate: hoje };
  const g = gastoMeta(produto, snap, j.de, j.ate);
  const r = resultadosNoPeriodo(produto, snap, j);
  if (!g || !r || g.gasto <= 0 || r.n <= 0) return null;
  const cpr = g.gasto / r.n;
  if (cpr > produto.metaCpr) return null;
  return {
    id: "dentro-do-cpa",
    severidade: "oportunidade",
    produtoId: produto.id,
    titulo: `${produto.nome}: custo por resultado ${brl(cpr)} dentro da meta (${brl(produto.metaCpr)}) nas últimas 48 horas`,
    acao: `Pode ${SUBIR_ORCAMENTO} o orçamento do conjunto que está entregando; rodar /trafego-otimizar.`,
  };
}

function alertasPorAnuncio(produto: ProdutoAnuncio, snap: AnunciosSnapshot, hoje: string): AlertaAnuncio[] {
  const d = snap.anuncios.dados;
  if (!d) return [];
  const out: AlertaAnuncio[] = [];
  const ativos = d.linhas.filter((l) => campanhaDoProduto(produto, { id: l.campanhaId, nome: l.campanhaNome }) && (l.status === null || l.status.toUpperCase() === "ACTIVE"));
  for (const l of ativos) {
    if (l.impressoesPrincipais >= IMPRESSOES_MIN_ALERTA) {
      const ctr = l.cliquesPrincipais / l.impressoesPrincipais;
      const cpc = l.cliquesLink > 0 ? l.gasto / l.cliquesLink : null;
      if (ctr < CTR_ALERTA && cpc !== null && cpc > CPC_ALERTA) {
        out.push({
          id: "trocar-gancho",
          severidade: "acao",
          produtoId: produto.id,
          titulo: `${l.nome}: CTR ${(ctr * 100).toFixed(2).replace(".", ",")}% e CPC ${brl(cpc)}`,
          acao: "Trocar o gancho do criativo (CTR abaixo de 1% com CPC acima de R$ 3).",
        });
      }
    }
  }
  const cpmSubindo = cpmSubiu(produto, snap, hoje);
  if (cpmSubindo) {
    for (const l of ativos) {
      if (l.frequencia !== null && l.frequencia >= FREQUENCIA_ALERTA) {
        out.push({
          id: "criativo-saturado",
          severidade: "atencao",
          produtoId: produto.id,
          titulo: `${l.nome}: frequência ${l.frequencia.toFixed(1).replace(".", ",")} com CPM subindo (${brl(cpmSubindo.antes)} para ${brl(cpmSubindo.depois)})`,
          acao: "Criativo saturado: renovar o criativo ou ampliar o público.",
        });
      }
    }
  }
  return out;
}

/** CPM dos 3 dias até hoje contra os 3 anteriores; `null` se não subiu ou sem dado. @pure */
export function cpmSubiu(produto: ProdutoAnuncio, snap: AnunciosSnapshot, hoje: string): { antes: number; depois: number } | null {
  const novo = gastoMeta(produto, snap, somarDias(hoje, -2), hoje);
  const velho = gastoMeta(produto, snap, somarDias(hoje, -5), somarDias(hoje, -3));
  if (!novo || !velho || novo.impressoes < 1000 || velho.impressoes < 1000) return null;
  const depois = (novo.gasto / novo.impressoes) * 1000;
  const antes = (velho.gasto / velho.impressoes) * 1000;
  return depois > antes ? { antes: r2(antes), depois: r2(depois) } : null;
}

const ORDEM: Record<Severidade, number> = { acao: 0, atencao: 1, oportunidade: 2 };

/** Todos os alertas de um produto, ações primeiro. @pure */
export function alertasDoProduto(produto: ProdutoAnuncio, snap: AnunciosSnapshot, hoje: string): AlertaAnuncio[] {
  const lista = [alertaGastoSemVenda(produto, snap, hoje), alertaDentroDoCpa(produto, snap, hoje), ...alertasPorAnuncio(produto, snap, hoje)].filter(
    (a): a is AlertaAnuncio => a !== null,
  );
  return lista.sort((a, b) => ORDEM[a.severidade] - ORDEM[b.severidade]);
}
