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
 *     último dado bom, e as outras seguem (`mesclarColeta`).
 *
 * Página nativa do menu (`nav-core.js`, grupo "📊 Negócio"), com a mesma
 * barra de status e os tokens do design system. Sessão sem `data/` (cloud)
 * renderiza "sem dados" e nunca coleta.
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
import {
  FONTES_ANUNCIOS,
  gravarSnapshot,
  lerSnapshot,
  mesclarColeta,
  type AnunciosSnapshot,
  type FonteAnuncios,
} from "../lib/anuncios-snapshot.ts";
import { buscarJanelaHotmart, coletarAnuncios, type FontesColeta } from "../lib/anuncios-coleta.ts";
import {
  PERIODOS,
  ROTULO_FONTE,
  fmtDiaHoraBrt,
  fontesUsadas,
  linhaDeFrescor,
  parsePeriodoId,
  resumirProduto,
  type FaixaMeta,
  type PeriodoId,
  type ResumoProduto,
} from "../lib/anuncios-painel-core.ts";
import { brtDay } from "../lib/shared/hotmart-abandono.ts";
import { META_ADS_AD_ACCOUNT_ID } from "../lib/meta-ads-ingest.ts";
import { loadKitCursosConfig, resolveKitCursosApiKey } from "../lib/kit-cursos-utm.ts";
import { listAllFormSubscribers } from "../lib/kit-subscribers.ts";
import { listAllTagSubscriberEmails } from "../lib/kit-broadcasts.ts";

/** Intervalo mínimo entre duas coletas ao vivo (proteção contra cliques repetidos). */
export const FRESH_MIN_INTERVAL_MS = 5 * 60 * 1000;
const HOTMART_BASE_URL_PADRAO = "https://diar.ia.br";

// ── fontes reais (rede, só leitura) ──────────────────────────────────────

/**
 * Liga os clientes reais. Credencial ausente vira `{ indisponivel }` na fonte
 * dela (aviso só na seção), nunca exceção. Só presença: o valor do token
 * nunca vai para a página.
 */
export function fontesReais(config: AnunciosConfig, env: Record<string, string | undefined> = process.env): FontesColeta {
  const tokenMeta = env.META_ADS_ACCESS_TOKEN?.trim() || env.FB_ACCESS_TOKEN_PERMANENTE?.trim();
  const meta: FontesColeta["meta"] = tokenMeta
    ? { fetchImpl: fetch, accessToken: tokenMeta, contaId: config.contaMeta ?? META_ADS_AD_ACCOUNT_ID }
    : { indisponivel: "META_ADS_ACCESS_TOKEN (ou FB_ACCESS_TOKEN_PERMANENTE) ausente no ambiente" };

  const tokenHotmart = env.HOTMART_VENDAS_TOKEN?.trim();
  const baseHotmart = env.HOTMART_VENDAS_BASE_URL?.trim() || HOTMART_BASE_URL_PADRAO;
  const hotmart: FontesColeta["hotmart"] = tokenHotmart
    ? { buscarJanela: (de, ate) => buscarJanelaHotmart(fetch, baseHotmart, tokenHotmart, de, ate) }
    : { indisponivel: "HOTMART_VENDAS_TOKEN ausente no ambiente" };

  let kit: FontesColeta["kit"];
  try {
    const key = resolveKitCursosApiKey(loadKitCursosConfig(), env);
    kit = key.ok
      ? {
          listarFormulario: (formId) => listAllFormSubscribers(formId, { apiKey: key.apiKey }, { status: "all" }),
          listarEmailsDaTag: (tagId) => listAllTagSubscriberEmails(tagId, { apiKey: key.apiKey }),
        }
      : { indisponivel: key.reason };
  } catch (e) {
    kit = { indisponivel: `configuração kit_cursos inválida: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { meta, hotmart, kit };
}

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
    const coleta = await coletarAnuncios(config, fontes(), agora);
    // Relê o snapshot logo antes de mesclar: a tarefa agendada pode ter gravado no meio.
    const base = lerSnapshot(rootDir).snapshot ?? anterior;
    gravarSnapshot(rootDir, mesclarColeta(base, coleta, agora.toISOString()));
    const falhas = FONTES_ANUNCIOS.filter((f) => !coleta[f].ok);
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
};

const ROTULO_RESULTADO = { venda_hotmart: "vendas (src=meta)", inscricao_kit: "inscrições" } as const;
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
  return `<article class="panel an-card an-faixa-${r.faixa}" data-produto="${escHtml(p.id)}">
  <h2>${escHtml(p.nome)}</h2>
  <p class="hint">${escHtml(periodo)} · ${escHtml(meta)}</p>
  <dl class="an-numeros">
    <div><dt>Gasto</dt><dd>${brl(r.gasto)}</dd></div>
    <div><dt>${escHtml(ROTULO_RESULTADO[p.resultado])}</dt><dd>${r.resultados === null ? "—" : INT.format(r.resultados)}</dd></div>
    <div><dt>${escHtml(ROTULO_CUSTO[p.resultado])}</dt><dd>${brl(r.custoPorResultado)}</dd></div>
  </dl>
  <p class="an-faixa">${escHtml(ROTULO_FAIXA[r.faixa])}</p>
  ${teste}${campanhas}${avisos}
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

export interface AnunciosView {
  semData: boolean;
  configAvisos: string[];
  config: AnunciosConfig | null;
  snapshot: AnunciosSnapshot | null;
  snapshotAviso: string | null;
  periodo: PeriodoId;
  hoje: string;
  nota: string | null;
}

/** Monta o HTML completo da página. @pure (dado o `view`) */
export function renderAnunciosHtml(v: AnunciosView): string {
  const blocos: string[] = [];
  if (v.semData) {
    blocos.push(
      `<section class="panel"><p class="hint" id="anuncios-nodata">Sem dados nesta sessão (<code>data/</code> ausente, sessão cloud). O painel lê <code>data/anuncios/</code> do servidor.</p></section>`,
    );
  } else {
    const produtos = v.config?.produtos ?? [];
    const fontes = fontesUsadas(produtos);
    const frescor = v.snapshot ? linhaDeFrescor(v.snapshot, fontes) : "nenhuma coleta gravada ainda";
    const linkFresh = `?fresh=1&amp;periodo=${escHtml(v.periodo)}`;
    blocos.push(
      `<div class="panel an-banner" role="status">Mostrando a última coleta salva: ${escHtml(frescor)}. Nenhuma chamada à Meta, à Hotmart ou ao Kit nesta abertura. <a href="${linkFresh}" class="an-fresh">Atualizar agora</a> busca ao vivo.</div>`,
    );
    if (v.nota) blocos.push(`<div class="panel an-nota" role="status">${escHtml(v.nota)}</div>`);
    const avisos = [...v.configAvisos, ...(v.snapshotAviso ? [v.snapshotAviso] : []), ...avisosDeSecao(v.snapshot, fontes)];
    if (avisos.length) {
      blocos.push(`<div class="panel alert-banner an-avisos-topo" role="alert"><ul>${avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul></div>`);
    }
    const seletor = PERIODOS.map((p) =>
      p.id === v.periodo
        ? `<strong aria-current="true">${escHtml(p.rotulo)}</strong>`
        : `<a href="?periodo=${escHtml(p.id)}">${escHtml(p.rotulo)}</a>`,
    ).join(" · ");
    blocos.push(`<nav class="an-periodo" aria-label="Período">Período: ${seletor}</nav>`);
    if (!v.config) {
      blocos.push(`<section class="panel"><p class="hint">Sem produtos configurados.</p></section>`);
    } else if (!v.snapshot) {
      blocos.push(`<section class="panel"><p class="hint">Sem dados ainda: clique em "Atualizar agora" para a primeira coleta.</p></section>`);
    } else {
      const snap = v.snapshot;
      blocos.push(`<section class="an-cards">${v.config.produtos.map((p) => renderCard(resumirProduto(p, snap, v.periodo, v.hoje))).join("\n")}</section>`);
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
    .an-periodo { margin: 0.5rem 0 1rem; font-size: 0.9rem; }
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
      <p class="hint">Gasto na Meta contra o resultado que vale (venda na Hotmart com origem Meta, ou inscrição no Kit sem a equipe). O custo por leitor da newsletter continua em <a href="/ads">Ads</a>. Configuração em <code>data/anuncios/produtos.json</code>.</p>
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
    hoje,
    nota,
  });
}

function sendPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

/** `GET /painel/anuncios[?periodo=hoje|7d|30d|teste][&fresh=1]`. */
export function handlePainelAnuncios(req: IncomingMessage, res: ServerResponse, rootDir: string): void {
  let fresh = false;
  let periodo: string | null = null;
  try {
    const url = new URL(req.url ?? "/painel/anuncios", "http://localhost");
    fresh = url.searchParams.get("fresh") === "1";
    periodo = url.searchParams.get("periodo");
  } catch {
    // URL malformada: cai no default (mesmo padrão de dashboard-tokens.ts).
  }
  buildAnunciosPage({ rootDir, fresh, periodo })
    .then((html) => sendPage(res, 200, html))
    .catch((e) => {
      sendPage(res, 500, `<!doctype html><html><body><h1>Painel de anúncios — erro</h1><p>${escHtml(e instanceof Error ? e.message : String(e))}</p></body></html>`);
    });
}
