/**
 * studio-anuncios.ts (#15349)
 *
 * Painel de anúncios dos PRODUTOS em `/painel/anuncios` (aula Conteúdo
 * Autêntico, aula de 17/12 do Delegue ao Claude e o que vier depois). O
 * `/ads` continua medindo o custo por leitor da newsletter; os dois se
 * linkam.
 *
 * Modelo do `/painel/clarice` (`dashboard-clarice.ts`, #4206):
 *   - abrir o painel NÃO chama API nenhuma: lê `data/anuncios/snapshot.json`
 *     (último snapshot bom) e mostra um banner com a hora real da coleta de
 *     cada fonte;
 *   - "Atualizar agora" (`?fresh=1`) coleta ao vivo (Meta, Hotmart, Kit, só
 *     leitura), grava o snapshot e serve a página. Proteção contra cliques
 *     repetidos: uma coleta por vez (as chamadas simultâneas esperam a mesma)
 *     e nenhuma nova coleta dentro de 5 minutos da última tentativa;
 *   - fail-soft por seção: a fonte que falha mostra o aviso com o horário do
 *     último dado bom, e as outras seguem (`mesclarColeta`);
 *   - às 8h e às 20h a task `Diaria-Anuncios-Coleta{,-Noite}`
 *     (`scripts/anuncios-coleta-agendada.ts`) roda a mesma coleta
 *     (`coletarEGravar`, em `scripts/lib/anuncios-atualizacao.ts`) e grava o
 *     mesmo snapshot.
 *
 * Página nativa do menu (`nav-core.js`, grupo "📊 Negócio"), com a mesma
 * barra de status e os tokens do design system. Sessão sem `data/` (cloud)
 * renderiza "sem dados" e nunca coleta.
 *
 * Seções (fatia 2): resumo por produto (cards), funil por produto
 * (`anuncios-funil.ts`, régua do VTSD) e ranking de anúncios
 * (`anuncios-ranking.ts`, Wilson/Poisson a 85%). Cada seção monta dentro de
 * `secaoFailSoft`: exceção ou fonte sem dado vira aviso só nela.
 *
 * Dropdown de produto (#15444), ao lado do período: `?produto=<id>` filtra a
 * página inteira para um produto (cards, funil, ranking), compondo com
 * `periodo` e `fresh`. Filtra só o snapshot gravado; id desconhecido cai em
 * "Todos" com aviso (`filtrarProdutos`).
 *
 * `server.ts` só roteia. Os cálculos ficam no núcleo puro
 * `scripts/lib/anuncios-painel-core.ts`; a coleta em
 * `scripts/lib/anuncios-coleta.ts`; o snapshot em
 * `scripts/lib/anuncios-snapshot.ts`; a configuração em
 * `scripts/lib/anuncios-produtos-config.ts`.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { escHtml } from "../lib/html-escape.ts";
import { loadAnunciosConfig, type AnunciosConfig, type AnunciosConfigResult } from "../lib/anuncios-produtos-config.ts";
import { FONTES_ANUNCIOS, lerSnapshot, type AnunciosSnapshot, type FonteAnuncios } from "../lib/anuncios-snapshot.ts";
import type { FontesColeta } from "../lib/anuncios-coleta.ts";
import { coletarEGravar, fontesReais } from "../lib/anuncios-atualizacao.ts";
import {
  PERIODOS,
  PRODUTO_TODOS,
  ROTULO_FONTE,
  filtrarProdutos,
  fmtDiaHoraBrt,
  fontesUsadas,
  linhaDeFrescor,
  parsePeriodoId,
  queryDoPainel,
  resumirProduto,
  type FaixaMeta,
  type PeriodoId,
  type ResumoProduto,
} from "../lib/anuncios-painel-core.ts";
import { funilDoProduto, type FunilProduto, type SituacaoEtapa } from "../lib/anuncios-funil.ts";
import { alertasDoProduto, type AlertaAnuncio } from "../lib/anuncios-alertas.ts";
import { atribuicaoDoProduto, evolucaoDoProduto, ORIGENS_ORDEM, ROTULO_ORIGEM, type AtribuicaoProduto, type EvolucaoProduto } from "../lib/anuncios-atribuicao.ts";
import { checksDeSaude, type CheckSaude } from "../lib/anuncios-saude.ts";
import { corDoCtr, rankingDoProduto, type AnuncioRanqueado, type RankingProduto } from "../lib/anuncios-ranking.ts";
import type { ProdutoAnuncio } from "../lib/anuncios-produtos-config.ts";
import { brtDay } from "../lib/shared/hotmart-abandono.ts";

/** Intervalo mínimo entre duas coletas ao vivo (proteção contra cliques repetidos). */
export const FRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;

/** Reexportado para quem já importava daqui; a implementação mora em `anuncios-atualizacao.ts`. */
export { coletarEGravar, fontesReais };

// ── coleta com trava ─────────────────────────────────────────────────────

let coletaEmCurso: Promise<void> | null = null;

/** Só para teste: zera a trava de coleta entre casos. */
export function _resetAnunciosColeta(): void {
  coletaEmCurso = null;
}

function ultimaTentativaMs(s: AnunciosSnapshot | null): number | null {
  if (!s) return null;
  let max: number | null = null;
  for (const f of FONTES_ANUNCIOS) {
    const t = s[f].tentativaEm ? Date.parse(s[f].tentativaEm!) : NaN;
    if (!Number.isNaN(t) && (max === null || t > max)) max = t;
  }
  return max;
}

/**
 * Atualiza o snapshot ao vivo. Devolve a nota que a página mostra sobre o
 * que aconteceu. Nunca lança.
 */
export async function atualizarSnapshot(
  rootDir: string,
  config: AnunciosConfig,
  fontes: () => FontesColeta,
  agora: Date,
): Promise<string> {
  if (coletaEmCurso) {
    await coletaEmCurso.catch(() => undefined);
    return "Outra coleta já estava em andamento; a página mostra o resultado dela.";
  }
  const anterior = lerSnapshot(rootDir).snapshot;
  const ultima = ultimaTentativaMs(anterior);
  if (ultima !== null && agora.getTime() - ultima < FRESH_MIN_INTERVAL_MS) {
    const min = Math.max(0, Math.round((agora.getTime() - ultima) / 60_000));
    return `A última coleta foi há ${min} min: nova coleta só depois de 5 minutos (proteção contra cliques repetidos).`;
  }
  let nota = "Coleta ao vivo concluída.";
  coletaEmCurso = (async () => {
    const { falhas } = await coletarEGravar(rootDir, config, fontes(), agora, anterior);
    if (falhas.length > 0) nota = `Coleta ao vivo concluída com falha em: ${falhas.map((f) => ROTULO_FONTE[f]).join(", ")}.`;
  })();
  try {
    await coletaEmCurso;
  } catch (e) {
    nota = `A coleta ao vivo falhou: ${e instanceof Error ? e.message : String(e)}. A página mostra o último snapshot gravado.`;
  } finally {
    coletaEmCurso = null;
  }
  return nota;
}

// ── render ───────────────────────────────────────────────────────────────

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const INT = new Intl.NumberFormat("pt-BR");

function brl(v: number | null): string {
  return v === null ? "—" : BRL.format(v);
}

function fmtDia(dia: string): string {
  return `${dia.slice(8, 10)}/${dia.slice(5, 7)}`;
}

const ROTULO_FAIXA: Record<FaixaMeta, string> = {
  dentro: "dentro da meta",
  acima: "acima da meta, abaixo do teto",
  teto: "acima do teto",
  "sem-meta": "sem meta configurada",
  "sem-dado": "sem dado",
  "sem-gasto": "sem gasto no período",
};

const ROTULO_RESULTADO = { venda_hotmart: "vendas (src=meta)", inscricao_kit: "inscrições de anúncio" } as const;
const ROTULO_CUSTO = { venda_hotmart: "custo por venda", inscricao_kit: "custo por inscrição" } as const;

function renderCard(r: ResumoProduto): string {
  const p = r.produto;
  const periodo = r.periodo ? `${fmtDia(r.periodo.de)} a ${fmtDia(r.periodo.ate)}` : "—";
  const meta =
    p.metaCpr !== null
      ? `meta ${brl(p.metaCpr)}${p.tetoCpr !== null ? `, teto ${brl(p.tetoCpr)}` : ""}${p.estrutura ? ` · estrutura ${p.estrutura}` : ""}`
      : "sem meta de custo configurada";
  let teste = "";
  if (r.teste) {
    const t = r.teste;
    const orc = t.orcamento !== null ? ` de ${brl(t.orcamento)}` : "";
    const res =
      t.resultados !== null
        ? ` · ${INT.format(t.resultados)}${t.metaResultados !== null ? ` de ${INT.format(t.metaResultados)}` : ""} ${ROTULO_RESULTADO[p.resultado]}`
        : "";
    const ritmo = ` · ritmo ${brl(t.ritmoGastoDia)}/dia`;
    const necessario = t.ritmoNecessarioDia !== null ? ` (para fechar o orçamento: ${brl(t.ritmoNecessarioDia)}/dia em ${t.diasRestantes} dia(s))` : "";
    teste = `<p class="an-teste">Teste desde ${escHtml(fmtDia(t.inicio))}${t.fim ? ` até ${escHtml(fmtDia(t.fim))}` : ""}: gasto ${brl(t.gasto)}${orc}${res}${ritmo}${necessario}</p>`;
  }
  const avisos = r.avisos.length ? `<ul class="an-avisos">${r.avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>` : "";
  const campanhas = r.campanhas.length ? `<p class="hint">Campanhas: ${r.campanhas.map(escHtml).join(", ")}</p>` : "";
  const formKit = r.formKit
    ? `<p class="hint an-form-kit">No formulário: ${INT.format(r.formKit.total)} inscrições no período, ${INT.format(r.formKit.anuncio)} de anúncio e ${INT.format(r.formKit.organicas)} orgânicas (fora do custo).</p>`
    : "";
  return `<article class="panel an-card an-faixa-${r.faixa}" data-produto="${escHtml(p.id)}">
  <h2>${escHtml(p.nome)}</h2>
  <p class="hint">${escHtml(periodo)} · ${escHtml(meta)}</p>
  <dl class="an-numeros">
    <div><dt>Gasto</dt><dd>${brl(r.gasto)}</dd></div>
    <div><dt>${escHtml(ROTULO_RESULTADO[p.resultado])}</dt><dd>${r.resultados === null ? "—" : INT.format(r.resultados)}</dd></div>
    <div><dt>${escHtml(ROTULO_CUSTO[p.resultado])}</dt><dd>${brl(r.custoPorResultado)}</dd></div>
  </dl>
  <p class="an-faixa">${escHtml(ROTULO_FAIXA[r.faixa])}</p>
  ${teste}${formKit}${campanhas}${avisos}
</article>`;
}

function avisosDeSecao(snapshot: AnunciosSnapshot | null, fontes: readonly FonteAnuncios[]): string[] {
  if (!snapshot) return [];
  const out: string[] = [];
  for (const f of fontes) {
    const s = snapshot[f];
    if (!s.erro) continue;
    const quando = s.tentativaEm ? ` em ${fmtDiaHoraBrt(s.tentativaEm)}` : "";
    const bom = s.coletadoEm ? `mostrando o último dado bom, de ${fmtDiaHoraBrt(s.coletadoEm)}` : "sem dado bom anterior";
    out.push(`${ROTULO_FONTE[f]}: a última coleta${quando} falhou (${s.erro}); ${bom}.`);
  }
  return out;
}

// ── seções 3 e 4 (fatia 2) ───────────────────────────────────────────────

/**
 * Fail-soft POR SEÇÃO na montagem: uma exceção ao montar uma seção vira um
 * aviso dentro dela, e as outras seções saem normalmente.
 */
export function secaoFailSoft(id: string, titulo: string, corpo: () => string): string {
  let conteudo: string;
  try {
    conteudo = corpo();
  } catch (e) {
    conteudo = `<p class="alert-banner" role="alert">Esta seção falhou ao montar (${escHtml(e instanceof Error ? e.message : String(e))}); as outras seguem.</p>`;
  }
  return `<section class="panel an-secao" id="${escHtml(id)}"><h2>${escHtml(titulo)}</h2>${conteudo}</section>`;
}

function pct(v: number | null, casas = 1): string {
  return v === null ? "—" : `${(v * 100).toFixed(casas).replace(".", ",")}%`;
}

const ROTULO_SITUACAO: Record<SituacaoEtapa, string> = {
  ok: "dentro da régua",
  abaixo: "abaixo da régua",
  acima: "acima da régua",
  "sem-regua": "",
  "sem-dado": "",
  "volume-baixo": "volume baixo para julgar",
};

function renderFunil(f: FunilProduto): string {
  const periodo = f.periodo ? `${fmtDia(f.periodo.de)} a ${fmtDia(f.periodo.ate)}` : "—";
  const linhas = f.etapas
    .map((e) => {
      const trava = f.trava?.etapa === e.id ? " an-trava" : "";
      const numero = e.valor === null ? `<span class="hint">${escHtml(e.semValor ?? "sem dado")}</span>` : INT.format(e.valor);
      const situacao = ROTULO_SITUACAO[e.situacao];
      return `<tr class="an-etapa-${e.situacao}${trava}" data-etapa="${e.id}"><th scope="row">${escHtml(e.rotulo)}</th><td>${numero}</td><td>${pct(e.taxa)}</td><td>${e.regua ? escHtml(e.regua.rotulo) : "—"}</td><td>${pct(e.taxaRegua)}</td><td>${e.realizadoVsPlano === null ? "—" : pct(e.realizadoVsPlano, 0)}${situacao ? ` <span class="hint">${escHtml(situacao)}</span>` : ""}</td></tr>`;
    })
    .join("");
  const trava = f.trava
    ? `<p class="an-trava-leitura" role="status"><strong>Etapa que trava: ${escHtml(f.trava.rotulo)}.</strong> ${escHtml(f.trava.leitura)}.</p>`
    : f.etapas.length
      ? `<p class="hint">Nenhuma etapa com volume suficiente abaixo da régua.</p>`
      : "";
  const avisos = f.avisos.length ? `<ul class="an-avisos">${f.avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>` : "";
  const tabela = f.etapas.length
    ? `<div class="an-tabela"><table><thead><tr><th>Etapa</th><th>Número</th><th>Taxa sobre a anterior</th><th>Régua do VTSD</th><th>Taxa da régua</th><th>Realizado / plano</th></tr></thead><tbody>${linhas}</tbody></table></div>`
    : "";
  return `<article class="an-funil" data-produto="${escHtml(f.produto.id)}"><h3>${escHtml(f.produto.nome)} <span class="hint">${escHtml(periodo)}</span></h3>${tabela}${trava}${avisos}</article>`;
}

function renderAlertas(produto: ProdutoAnuncio, alertas: AlertaAnuncio[]): string {
  const corpo = alertas.length
    ? `<ul class="an-alertas">${alertas.map((a) => `<li class="an-alerta an-alerta-${a.severidade}" data-alerta="${escHtml(a.id)}"><strong>${escHtml(a.titulo)}</strong><br />${escHtml(a.acao)}</li>`).join("")}</ul>`
    : `<p class="hint">Nenhum alerta agora.</p>`;
  return `<article class="an-alertas-produto" data-produto="${escHtml(produto.id)}"><h3>${escHtml(produto.nome)}</h3>${corpo}</article>`;
}

function renderAtribuicao(a: AtribuicaoProduto): string {
  const avisos = a.avisos.length ? `<ul class="an-avisos">${a.avisos.map((x) => `<li>${escHtml(x)}</li>`).join("")}</ul>` : "";
  if (!a.porOrigem) return `<article class="an-atrib" data-produto="${escHtml(a.produto.id)}"><h3>${escHtml(a.produto.nome)}</h3>${avisos}</article>`;
  const linhas = ORIGENS_ORDEM.map((o) => `<tr><td>${escHtml(ROTULO_ORIGEM[o])}</td><td>${INT.format(a.porOrigem![o])}</td></tr>`).join("");
  const cmp = `<p>Compras que a Meta atribui: <strong>${a.comprasMeta === null ? "sem dado" : INT.format(a.comprasMeta)}</strong> · vendas com src=meta: <strong>${INT.format(a.vendasSrcMeta ?? 0)}</strong></p>`;
  return `<article class="an-atrib" data-produto="${escHtml(a.produto.id)}"><h3>${escHtml(a.produto.nome)}</h3><div class="an-tabela"><table><thead><tr><th>Origem</th><th>Vendas</th></tr></thead><tbody>${linhas}<tr><td><strong>Total</strong></td><td><strong>${INT.format(a.total)}</strong></td></tr></tbody></table></div>${cmp}${avisos}</article>`;
}

function renderEvolucao(e: EvolucaoProduto): string {
  const avisos = e.avisos.length ? `<ul class="an-avisos">${e.avisos.map((x) => `<li>${escHtml(x)}</li>`).join("")}</ul>` : "";
  const corpo = e.dias.length
    ? `<div class="an-tabela"><table><thead><tr><th>Dia</th><th>Gasto</th><th>Resultados</th><th>Custo por resultado</th><th>Marcas</th></tr></thead><tbody>${e.dias
        .map((d) => `<tr><td>${escHtml(d.dia)}</td><td>${brl(d.gasto)}</td><td>${d.resultados === null ? "—" : INT.format(d.resultados)}</td><td>${brl(d.custoPorResultado)}</td><td>${escHtml(d.marcas.join(", "))}</td></tr>`)
        .join("")}</tbody></table></div>`
    : `<p class="hint">Sem dias no período.</p>`;
  return `<article class="an-evolucao" data-produto="${escHtml(e.produto.id)}"><h3>${escHtml(e.produto.nome)}</h3>${corpo}${avisos}</article>`;
}

function renderSaude(checks: CheckSaude[]): string {
  const rot = { ok: "ok", alerta: "atenção", nao_coletado: "ainda não coletado" } as const;
  return `<ul class="an-saude">${checks.map((c) => `<li class="an-saude-${c.estado}" data-check="${escHtml(c.id)}"><strong>${escHtml(c.rotulo)}</strong>: ${rot[c.estado]}. ${escHtml(c.detalhe)}</li>`).join("")}</ul>`;
}

function renderLinhaRanking(a: AnuncioRanqueado, p: ProdutoAnuncio): string {
  const l = a.linha;
  const mini = l.miniatura ? `<img src="${escHtml(l.miniatura)}" alt="" width="48" height="48" loading="lazy" referrerpolicy="no-referrer" />` : "";
  const pago = p.resultado === "venda_hotmart";
  const faixa = a.faixa
    ? pago
      ? `${pct(a.faixa.piso)} a ${pct(a.faixa.teto)}`
      : `${brl(a.faixa.piso)} a ${Number.isFinite(a.faixa.teto) ? brl(a.faixa.teto) : "∞"}`
    : "—";
  return `<tr data-anuncio="${escHtml(l.anuncioId)}"><td>${mini}</td><td>${escHtml(l.nome)}</td><td>${escHtml(l.status ?? "—")}</td><td>${brl(l.gasto)}</td><td>${INT.format(l.impressoesPrincipais)}</td><td class="an-ctr-${corDoCtr(a.ctr)}">${pct(a.ctr, 2)}</td><td>${brl(a.cpc)}</td><td>${brl(a.cpm)}</td><td>${l.frequencia === null ? "—" : l.frequencia.toFixed(2).replace(".", ",")}</td><td>${INT.format(a.checkouts)}</td><td>${INT.format(a.resultados)}</td><td>${brl(a.custoPorResultado)}</td><td>${faixa}</td><td class="hint">${escHtml(a.motivo)}</td></tr>`;
}

function renderRanking(r: RankingProduto): string {
  const p = r.produto;
  const pago = p.resultado === "venda_hotmart";
  const periodo = r.periodo ? `coleta de ${fmtDia(r.periodo.de)} a ${fmtDia(r.periodo.ate)}` : "";
  const cab = `<thead><tr><th></th><th>Anúncio</th><th>Status</th><th>Gasto</th><th>Impr. principais</th><th>CTR</th><th>CPC</th><th>CPM</th><th>Freq.</th><th>Checkouts</th><th>${pago ? "Vendas (sck)" : "Inscrições (Meta)"}</th><th>${pago ? "Custo por venda" : "Custo por inscrição"}</th><th>Faixa 85% (${pago ? "CTR" : "custo"})</th><th>Por quê</th></tr></thead>`;
  const grupos: Array<[string, string, AnuncioRanqueado[]]> = [
    ["excelente", "Excelentes", r.excelentes],
    ["teste", "Em teste", r.emTeste],
    ["arquivado", "Arquivados", r.arquivados],
  ];
  const blocos = grupos
    .map(([id, rotulo, lista]) => {
      const corpo = lista.length
        ? `<div class="an-tabela"><table>${cab}<tbody>${lista.map((a) => renderLinhaRanking(a, p)).join("")}</tbody></table></div>`
        : `<p class="hint">Nenhum.</p>`;
      return `<div class="an-grupo an-grupo-${id}" data-grupo="${id}"><h4>${rotulo} (${lista.length})</h4>${corpo}</div>`;
    })
    .join("");
  const avisos = r.avisos.length ? `<ul class="an-avisos">${r.avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul>` : "";
  return `<article class="an-ranking" data-produto="${escHtml(p.id)}"><h3>${escHtml(p.nome)} <span class="hint">${escHtml(periodo)}</span></h3>${avisos}${blocos}</article>`;
}

export interface AnunciosView {
  semData: boolean;
  configAvisos: string[];
  config: AnunciosConfig | null;
  snapshot: AnunciosSnapshot | null;
  snapshotAviso: string | null;
  periodo: PeriodoId;
  /** `?produto=` cru da URL (#15444); ausente ou "todos" mostra todos. */
  produto?: string | null;
  hoje: string;
  nota: string | null;
  /** Ambiente só para a seção 8 checar PRESENÇA de credencial (nunca o valor). */
  env?: Record<string, string | undefined>;
}

/**
 * Dropdown de produto (#15444): formulário GET que leva o período junto, para
 * a troca compor com ele. Troca de produto só navega para a mesma página sem
 * `fresh`, logo nunca coleta. O `onchange` envia na hora; sem JS, o botão.
 */
function renderSeletorProduto(produtos: readonly ProdutoAnuncio[], selecionado: string | null, periodo: PeriodoId): string {
  const opcoes = [
    `<option value="${PRODUTO_TODOS}"${selecionado === null ? " selected" : ""}>Todos</option>`,
    ...produtos.map((p) => `<option value="${escHtml(p.id)}"${p.id === selecionado ? " selected" : ""}>${escHtml(p.nome)}</option>`),
  ].join("");
  return `<form class="an-produto" method="get" action=""><input type="hidden" name="periodo" value="${escHtml(periodo)}" /><label for="an-produto-sel">Produto:</label> <select id="an-produto-sel" name="produto" onchange="this.form.submit()">${opcoes}</select> <noscript><button type="submit">Filtrar</button></noscript></form>`;
}

/** Monta o HTML completo da página. @pure (dado o `view`) */
export function renderAnunciosHtml(v: AnunciosView): string {
  const blocos: string[] = [];
  if (v.semData) {
    blocos.push(
      `<section class="panel"><p class="hint" id="anuncios-nodata">Sem dados nesta sessão (<code>data/</code> ausente, sessão cloud). O painel lê <code>data/anuncios/</code> do servidor.</p></section>`,
    );
  } else {
    const todosProdutos = v.config?.produtos ?? [];
    // Dropdown de produto (#15444): filtra a página inteira, só sobre o snapshot já coletado.
    const filtro = filtrarProdutos(todosProdutos, v.produto);
    const produtos = filtro.produtos;
    const fontes = fontesUsadas(produtos);
    const frescor = v.snapshot ? linhaDeFrescor(v.snapshot, fontes) : "nenhuma coleta gravada ainda";
    const linkFresh = escHtml(queryDoPainel({ fresh: true, periodo: v.periodo, produto: filtro.selecionado }));
    blocos.push(
      `<div class="panel an-banner" role="status">Mostrando a última coleta salva: ${escHtml(frescor)}. Nenhuma chamada à Meta, à Hotmart ou ao Kit nesta abertura. <a href="${linkFresh}" class="an-fresh">Atualizar agora</a> busca ao vivo.</div>`,
    );
    if (v.nota) blocos.push(`<div class="panel an-nota" role="status">${escHtml(v.nota)}</div>`);
    const avisos = [
      ...v.configAvisos,
      ...(filtro.aviso ? [filtro.aviso] : []),
      ...(v.snapshotAviso ? [v.snapshotAviso] : []),
      ...avisosDeSecao(v.snapshot, fontes.filter((f) => f !== "anuncios")),
    ];
    if (avisos.length) {
      blocos.push(`<div class="panel alert-banner an-avisos-topo" role="alert"><ul>${avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul></div>`);
    }
    const seletor = PERIODOS.map((p) =>
      p.id === v.periodo
        ? `<strong aria-current="true">${escHtml(p.rotulo)}</strong>`
        : `<a href="${escHtml(queryDoPainel({ periodo: p.id, produto: filtro.selecionado }))}">${escHtml(p.rotulo)}</a>`,
    ).join(" · ");
    const seletorProduto = v.config ? renderSeletorProduto(todosProdutos, filtro.selecionado, v.periodo) : "";
    blocos.push(`<div class="an-filtros"><nav class="an-periodo" aria-label="Período">Período: ${seletor}</nav>${seletorProduto}</div>`);
    if (!v.config) {
      blocos.push(`<section class="panel"><p class="hint">Sem produtos configurados.</p></section>`);
    } else if (!v.snapshot) {
      blocos.push(`<section class="panel"><p class="hint">Sem dados ainda: clique em "Atualizar agora" para a primeira coleta.</p></section>`);
    } else {
      const snap = v.snapshot;
      blocos.push(`<section class="an-cards">${produtos.map((p) => renderCard(resumirProduto(p, snap, v.periodo, v.hoje))).join("\n")}</section>`);
      blocos.push(
        secaoFailSoft("an-funil", "Funil por produto", () => {
          const intro = `<p class="hint">Taxa de cada etapa sobre a anterior e contra a régua do VTSD (carregamento 60%, checkout 20%, compra de 4% a 9% das páginas). O realizado em relação ao plano é a taxa real dividida pela régua.</p>`;
          return intro + avisosDeSecao(snap, ["meta"]).map((a) => `<p class="alert-banner" role="alert">${escHtml(a)}</p>`).join("") + produtos.map((p) => renderFunil(funilDoProduto(p, snap, v.periodo, v.hoje))).join("");
        }),
      );
      blocos.push(
        secaoFailSoft("an-ranking", "Ranking de anúncios", () => {
          const intro = `<p class="hint">Pagos: CTR do link nos posicionamentos principais (feed, stories e reels), faixa de 85% de Wilson; Excelente com 500 impressões e a faixa inteira em 1,5% ou mais. Aula gratuita: custo por inscrição, faixa de 85% de Poisson contra o teto do produto. Pausado fora de Excelentes vai para Arquivados. O ranking usa a janela inteira da última coleta, não o período escolhido acima.</p>`;
          return intro + avisosDeSecao(snap, ["anuncios"]).map((a) => `<p class="alert-banner" role="alert">${escHtml(a)}</p>`).join("") + produtos.map((p) => renderRanking(rankingDoProduto(p, snap))).join("");
        }),
      );
      blocos.push(
        secaoFailSoft("an-alertas", "Alertas de decisão", () => {
          const intro = `<p class="hint">Só leitura: o painel sugere, nunca mexe na conta da Meta. Estrutura A: gasto do preço inteiro sem venda; B: 65% do preço. Dentro do CPA nas últimas 48 horas: pode subir 20% a 30%. CTR abaixo de 1% com CPC acima de R$ 3: trocar o gancho. Frequência 4 ou mais com CPM subindo: criativo saturado.</p>`;
          return intro + produtos.map((p) => renderAlertas(p, alertasDoProduto(p, snap, v.hoje))).join("");
        }),
      );
      blocos.push(
        secaoFailSoft("an-atribuicao", "Vendas reais e atribuição", () => {
          const intro = `<p class="hint">Vendas da Hotmart por origem (src). A compra que a Meta atribui pode ter vindo de outro canal: escolha anúncio pelas vendas com src=meta.</p>`;
          return intro + avisosDeSecao(snap, ["hotmart"]).map((a) => `<p class="alert-banner" role="alert">${escHtml(a)}</p>`).join("") + produtos.map((p) => renderAtribuicao(atribuicaoDoProduto(p, snap, v.periodo, v.hoje))).join("");
        }),
      );
      blocos.push(
        secaoFailSoft("an-evolucao", "Evolução diária", () => {
          const intro = `<p class="hint">Gasto, resultados e custo por resultado por dia. As marcas do diário de anúncios ainda não entram; só o início do teste ativo.</p>`;
          return intro + produtos.map((p) => renderEvolucao(evolucaoDoProduto(p, snap, v.periodo, v.hoje))).join("");
        }),
      );
      blocos.push(
        secaoFailSoft("an-saude", "Saúde da conta e da medição", () => {
          const intro = `<p class="hint">Credenciais: só presença, nunca o valor. Checks marcados como ainda não coletados dependem de dados que a coleta não traz; sem alerta ali não quer dizer que está tudo certo.</p>`;
          return intro + renderSaude(checksDeSaude(snap, v.env ?? {}));
        }),
      );
    }
  }

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>diar.ia.br Studio — Anúncios</title>
  <link rel="stylesheet" href="/tokens.generated.css" />
  <link rel="stylesheet" href="/style.css" />
  <link rel="stylesheet" href="/nav.css" />
  <style>
    .an-banner { border-color: var(--status-info); background: color-mix(in srgb, var(--status-info) 8%, transparent); margin-bottom: 0.75rem; }
    .an-nota { margin-bottom: 0.75rem; }
    .an-avisos-topo { margin-bottom: 0.75rem; }
    .an-avisos-topo ul, .an-avisos { margin: 0.25rem 0 0; padding-left: 1.1rem; font-size: 0.85rem; }
    .an-filtros { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 1.5rem; margin: 0.5rem 0 1rem; }
    .an-periodo { font-size: 0.9rem; }
    .an-produto { font-size: 0.9rem; margin: 0; }
    .an-produto select { font: inherit; max-width: 100%; }
    .an-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 1rem; }
    .an-card { border-left-width: 6px; }
    .an-faixa-dentro { border-left-color: var(--status-ok); }
    .an-faixa-acima { border-left-color: var(--status-warn); }
    .an-faixa-teto { border-left-color: var(--status-danger); }
    .an-numeros { display: flex; gap: 1.25rem; flex-wrap: wrap; margin: 0.5rem 0; }
    .an-numeros dt { font-size: 0.75rem; opacity: 0.7; }
    .an-numeros dd { margin: 0; font-size: 1.2rem; font-family: var(--font-mono); }
    .an-faixa { font-weight: 600; margin: 0.25rem 0; }
    .an-teste { font-size: 0.85rem; }
    .an-secao { margin-top: 1rem; }
    .an-tabela { overflow-x: auto; }
    .an-tabela table { border-collapse: collapse; font-size: 0.85rem; width: 100%; }
    .an-tabela th, .an-tabela td { padding: 0.25rem 0.5rem; text-align: left; border-bottom: 1px solid var(--border, rgba(127,127,127,0.25)); vertical-align: middle; }
    .an-tabela img { border-radius: 4px; object-fit: cover; }
    .an-etapa-abaixo td:last-child { color: var(--status-warn); }
    .an-trava { background: color-mix(in srgb, var(--status-danger) 10%, transparent); }
    .an-trava-leitura { margin: 0.5rem 0; }
    .an-ctr-bom { color: var(--status-ok); }
    .an-ctr-atencao { color: var(--status-warn); }
    .an-ctr-ruim { color: var(--status-danger); }
    .an-alertas { margin: 0.25rem 0; padding-left: 1.1rem; font-size: 0.9rem; }
    .an-alerta-acao { color: var(--status-danger); }
    .an-alerta-atencao { color: var(--status-warn); }
    .an-alerta-oportunidade { color: var(--status-ok); }
    .an-saude { margin: 0.25rem 0; padding-left: 1.1rem; font-size: 0.9rem; }
    .an-saude-alerta { color: var(--status-warn); }
    .an-saude-nao_coletado { opacity: 0.75; }
    .an-grupo h4 { margin: 0.75rem 0 0.25rem; }
  </style>
</head>
<body>
  <header class="statusbar">
    <nav id="app-nav" class="app-nav" aria-label="Navegação do Studio"></nav>
    <div class="statusbar-item">
      <span class="label">Anúncios</span>
      <span class="value">produtos</span>
    </div>
  </header>
  <main>
    <section class="panel">
      <h1>Anúncios dos produtos</h1>
      <p class="hint">Gasto na Meta contra o resultado que vale (venda na Hotmart com origem Meta, ou inscrição no Kit com origem de anúncio, sem a equipe). O custo por leitor da newsletter continua em <a href="/ads">Ads</a>. Inscritos da aula de 17/12, com quem está no grupo do WhatsApp, em <a href="/painel/anuncios/inscritos">Inscritos da aula</a>. Configuração em <code>data/anuncios/produtos.json</code>.</p>
    </section>
    ${blocos.join("\n    ")}
  </main>
  <script>window.STUDIO_PAGE = "anuncios";</script>
  <script src="/nav.js" type="module"></script>
</body>
</html>`;
}

export interface AnunciosPageOptions {
  rootDir: string;
  fresh?: boolean;
  periodo?: string | null;
  /** `?produto=` cru (#15444). */
  produto?: string | null;
  agora?: Date;
  /** Injetável para teste; o default liga os clientes reais. */
  fontes?: (config: AnunciosConfig) => FontesColeta;
}

/** Monta a página (lendo o snapshot; com `fresh`, coleta antes). Nunca lança por fonte externa. */
export async function buildAnunciosPage(opts: AnunciosPageOptions): Promise<string> {
  const agora = opts.agora ?? new Date();
  const periodo = parsePeriodoId(opts.periodo);
  const hoje = brtDay(agora.getTime());
  if (!existsSync(resolve(opts.rootDir, "data"))) {
    return renderAnunciosHtml({ semData: true, configAvisos: [], config: null, snapshot: null, snapshotAviso: null, periodo, hoje, nota: null });
  }
  const cfg: AnunciosConfigResult = loadAnunciosConfig(opts.rootDir);
  let nota: string | null = null;
  if (opts.fresh) {
    if (!cfg.config) {
      nota = "Sem configuração de produtos: nada foi coletado.";
    } else {
      const config = cfg.config;
      const criarFontes = opts.fontes ?? ((c: AnunciosConfig) => fontesReais(c));
      nota = await atualizarSnapshot(opts.rootDir, config, () => criarFontes(config), agora);
    }
  }
  const lido = lerSnapshot(opts.rootDir);
  return renderAnunciosHtml({
    semData: false,
    configAvisos: cfg.avisos,
    config: cfg.config,
    snapshot: lido.snapshot,
    snapshotAviso: lido.aviso,
    periodo,
    produto: opts.produto ?? null,
    hoje,
    nota,
    env: process.env,
  });
}

function sendPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

/** `GET /painel/anuncios[?periodo=hoje|7d|30d|teste][&produto=<id>|todos][&fresh=1]`. */
export function handlePainelAnuncios(req: IncomingMessage, res: ServerResponse, rootDir: string): void {
  let fresh = false;
  let periodo: string | null = null;
  let produto: string | null = null;
  try {
    const url = new URL(req.url ?? "/painel/anuncios", "http://localhost");
    fresh = url.searchParams.get("fresh") === "1";
    periodo = url.searchParams.get("periodo");
    produto = url.searchParams.get("produto");
  } catch {
    // URL malformada: cai no default (mesmo padrão de dashboard-tokens.ts).
  }
  buildAnunciosPage({ rootDir, fresh, periodo, produto })
    .then((html) => sendPage(res, 200, html))
    .catch((e) => {
      sendPage(res, 500, `<!doctype html><html><body><h1>Painel de anúncios — erro</h1><p>${escHtml(e instanceof Error ? e.message : String(e))}</p></body></html>`);
    });
}
