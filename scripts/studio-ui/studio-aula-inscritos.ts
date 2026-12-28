/**
 * studio-aula-inscritos.ts (#15438, #15447)
 *
 * Página de inscritos das aulas do Delegue ao Claude no Studio, uma aula por
 * vez (`?turma=`, default a próxima; #16346):
 * `/painel/anuncios/inscritos`, no grupo "📊 Negócio" do menu e linkada do
 * `/painel/anuncios`. Decisão do editor (12/12/2026, comentário da #15438):
 * a lista, com nome, e-mail e WhatsApp, pode ficar no Studio, atrás do
 * Cloudflare Access de studio.diar.ia.br.
 *
 * Mesmo modelo do `/painel/anuncios` (#15349):
 *   - abrir a página NÃO chama API nenhuma: lê o último snapshot
 *     (`data/aula-delegue/inscritos.json`) e o mapa do grupo do WhatsApp;
 *   - "Atualizar agora" (`?fresh=1`) busca o Kit ao vivo pelo núcleo de
 *     `scripts/lib/aula-inscritos-atualizacao.ts` (o mesmo do `npm run
 *     inscritos` e das tasks agendadas), com cache de 5 minutos e uma
 *     atualização por vez (chamadas simultâneas esperam a mesma);
 *   - falha mostra o aviso com a hora do último dado bom e segue mostrando
 *     o snapshot anterior.
 *
 * Marcar quem entrou no grupo: checkbox por inscrito, que faz
 * `POST /api/aula-inscritos/grupo` e grava `grupo-whatsapp.json`
 * (`marcarNoGrupo`). A base visual é `scripts/aula-delegue/template.html`
 * (resumo, filtros e tabela), com os tokens do Studio.
 *
 * Sessão sem `data/` (cloud) mostra "sem dados" e nunca busca nada.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { escHtml } from "../lib/html-escape.ts";
import { toContatos, type Contato } from "../lib/aula-delegue.ts";
import {
  FRESH_MIN_INTERVAL_MS,
  atualizarInscritos,
  aulaAtual,
  aulaEncerrada,
  aulasDoForm,
  caminhosDaTurma,
  carregarGrupo,
  deOutrasTurmas,
  textoOutrasTurmas,
  lerInscritosSnapshot,
  lerInscritosStatus,
  marcarNoGrupo,
  hojeBrt,
  rotuloDaTurma,
  type AtualizarInscritosOpts,
  type InscritosStatus,
  type ResultadoAtualizacao,
} from "../lib/aula-inscritos-atualizacao.ts";
import { pickForm, type InscritosPayload } from "../lib/kit-cursos-inscritos.ts";
import { TURMA_SEM_CAMPO, ehTurmaValida, loadKitCursosConfig } from "../lib/kit-cursos-utm.ts";
import { loadAnunciosConfig } from "../lib/anuncios-produtos-config.ts";
import { readRequestBody, sendJson } from "./http-utils.ts";

const ROTA_AULA_INSCRITOS = "/painel/anuncios/inscritos";
const ROTA_API_GRUPO = "/api/aula-inscritos/grupo";

// ── atualização com espera compartilhada ─────────────────────────────────

const emCurso = new Map<string, Promise<ResultadoAtualizacao>>();

/** Só para teste: zera a atualização em curso entre casos. */
export function _resetAulaInscritosAtualizacao(): void {
  emCurso.clear();
}

/** Texto que a página mostra sobre o resultado de uma atualização. @pure */
export function notaDoResultado(r: ResultadoAtualizacao): string {
  if (r.estado === "ok") {
    const fora = textoOutrasTurmas(r.deOutrasTurmas);
    return `Lista atualizada agora: ${r.total} inscritos, ${r.noGrupo} no grupo.${fora ? ` ${fora}` : ""}`;
  }
  if (r.estado === "pulado") return r.nota;
  return `A atualização falhou: ${r.erro}. A página mostra o último dado gravado.`;
}

/**
 * Atualiza pelo Kit com o intervalo mínimo de 5 minutos. Chamadas
 * simultâneas no mesmo processo esperam a mesma atualização; entre
 * processos, a trava em arquivo do núcleo decide. Nunca lança.
 */
export async function atualizarPeloStudio(
  rootDir: string,
  extra: Pick<AtualizarInscritosOpts, "buscar" | "registrar" | "agora" | "turma"> = {},
): Promise<string> {
  const chave = extra.turma ?? "";
  const andamento = emCurso.get(chave);
  if (andamento) {
    await andamento.catch(() => undefined);
    return "Outra atualização já estava em andamento; a página mostra o resultado dela.";
  }
  const nova = atualizarInscritos({ root: rootDir, origem: "studio", intervaloMinimoMs: FRESH_MIN_INTERVAL_MS, ...extra });
  emCurso.set(chave, nova);
  try {
    return notaDoResultado(await nova);
  } catch (e) {
    return `A atualização falhou: ${e instanceof Error ? e.message : String(e)}. A página mostra o último dado gravado.`;
  } finally {
    emCurso.delete(chave);
  }
}

// ── render ───────────────────────────────────────────────────────────────

/** `dd/mm HH:MM` em Brasília. @pure */
export function fmtBrtCurto(iso: string): string {
  const d = new Date(Date.parse(iso) - 3 * 3600 * 1000);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} às ${p(d.getUTCHours())}h${p(d.getUTCMinutes())}`;
}

export interface AulaInscritosView {
  semData: boolean;
  snapshot: InscritosPayload | null;
  grupo: Record<string, boolean>;
  status: InscritosStatus;
  avisos: string[];
  nota: string | null;
  /** Aula mostrada (`sem-campo` ou `AAAA-MM-DD`). */
  turma: string;
  /** Aulas que o seletor oferece. */
  turmas: string[];
  /** A aula já passou: a lista não é mais buscada no Kit. */
  encerrada: boolean;
}

/** JSON seguro para `<script type="application/json">`. @pure */
const safeJson = (o: unknown): string => JSON.stringify(o).replace(/</g, "\\u003c");

/** Monta o HTML completo da página. @pure (dado o `view`) */
export function renderAulaInscritosHtml(v: AulaInscritosView): string {
  const blocos: string[] = [];
  let contatos: Contato[] = [];
  if (v.semData) {
    blocos.push(
      `<section class="panel"><p class="hint" id="aula-nodata">Sem dados nesta sessão (<code>data/</code> ausente, sessão cloud). A página lê <code>data/aula-delegue/</code> do servidor.</p></section>`,
    );
  } else {
    const frescor = v.status.coletadoEm
      ? `dados do Kit de ${fmtBrtCurto(v.status.coletadoEm)}`
      : v.snapshot
        ? `dados do Kit de ${fmtBrtCurto(v.snapshot.fetched_at)}`
        : "nenhuma atualização gravada ainda";
    blocos.push(
      `<div class="panel an-banner" role="status">Mostrando a última lista salva: ${escHtml(frescor)}. Nenhuma chamada ao Kit nesta abertura. ${
        v.encerrada && v.snapshot
          ? "A aula já passou: a lista fica como estava."
          : `<a href="?fresh=1&amp;turma=${escHtml(v.turma)}" class="aula-fresh">Atualizar agora</a> busca ao vivo.`
      }</div>`,
    );
    if (v.nota) blocos.push(`<div class="panel an-nota" role="status">${escHtml(v.nota)}</div>`);
    const avisos = [...v.avisos];
    if (v.status.erro) {
      const quando = v.status.tentativaEm ? ` em ${fmtBrtCurto(v.status.tentativaEm)}` : "";
      const bom = v.status.coletadoEm ? `mostrando o último dado bom, de ${fmtBrtCurto(v.status.coletadoEm)}` : "sem dado bom anterior";
      avisos.push(`A última atualização${quando} falhou (${v.status.erro}); ${bom}.`);
    }
    if (avisos.length) {
      blocos.push(`<div class="panel alert-banner an-avisos-topo" role="alert"><ul>${avisos.map((a) => `<li>${escHtml(a)}</li>`).join("")}</ul></div>`);
    }
    if (!v.snapshot) {
      blocos.push(`<section class="panel"><p class="hint">Sem dados ainda: clique em "Atualizar agora" para a primeira busca, ou rode <code>npm run inscritos -- --turma ${escHtml(v.turma)}</code>.</p></section>`);
    } else {
      contatos = toContatos(v.snapshot);
      const fora = textoOutrasTurmas(deOutrasTurmas(v.snapshot));
      if (fora) blocos.push(`<div class="panel an-nota" role="status">${escHtml(fora)}</div>`);
      blocos.push(`<section class="panel aula-lista">
      <div class="aula-kpis" id="aula-kpis"></div>
      <div class="aula-filtros" id="aula-filtros">
        <button type="button" data-f="todos" aria-pressed="true">Todos</button>
        <button type="button" data-f="semgrupo" aria-pressed="false">Fora do grupo</button>
        <button type="button" data-f="devolvido" aria-pressed="false">E-mail devolvido</button>
        <input type="search" id="aula-busca" placeholder="Buscar nome, e-mail ou WhatsApp" aria-label="Buscar" />
      </div>
      <p class="hint" id="aula-st" role="status"></p>
      <div class="an-tabela"><table><thead><tr><th>Nome</th><th>Inscrição</th><th>Origem</th><th>E-mail</th><th>WhatsApp</th><th>Situação no Kit</th><th>No grupo</th></tr></thead><tbody id="aula-tb" data-turma="${escHtml(v.turma)}"></tbody></table></div>
      <p class="hint">"Situação no Kit" só muda quando a lista é atualizada. "No grupo" é marcado aqui (grava <code>${escHtml(caminhosDaTurma(v.turma).grupo)}</code>) ou no arquivo; não há fonte automática para a entrada no grupo. A lista tem dados pessoais: fica só no Studio.</p>
    </section>`);
    }
  }

  const aula = escHtml(rotuloDaTurma(v.turma));
  const seletor = v.turmas
    .map((t) =>
      t === v.turma ? `<strong>${escHtml(rotuloDaTurma(t))}</strong>` : `<a href="?turma=${escHtml(t)}">${escHtml(rotuloDaTurma(t))}</a>`,
    )
    .join(" · ");

  return `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>diar.ia.br Studio — Inscritos da aula</title>
  <link rel="stylesheet" href="/tokens.generated.css" />
  <link rel="stylesheet" href="/style.css" />
  <link rel="stylesheet" href="/nav.css" />
  <style>
    .an-banner { border-color: var(--status-info); background: color-mix(in srgb, var(--status-info) 8%, transparent); margin-bottom: 0.75rem; }
    .an-nota, .an-avisos-topo { margin-bottom: 0.75rem; }
    .an-avisos-topo ul { margin: 0.25rem 0 0; padding-left: 1.1rem; font-size: 0.85rem; }
    .aula-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.75rem; margin-bottom: 1rem; }
    .aula-kpis div { border: 1px solid var(--border, rgba(127,127,127,0.25)); border-radius: 8px; padding: 0.75rem; }
    .aula-kpis b { display: block; font-size: 1.6rem; font-family: var(--font-mono); }
    .aula-filtros { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.5rem; }
    .aula-filtros button { min-height: 36px; padding: 0 0.9rem; border-radius: 18px; border: 1px solid var(--border, rgba(127,127,127,0.25)); background: transparent; color: inherit; cursor: pointer; font: inherit; }
    .aula-filtros button[aria-pressed="true"] { background: var(--status-info); color: #fff; border-color: var(--status-info); }
    .aula-filtros input { flex: 1 1 180px; min-height: 36px; padding: 0 0.75rem; border-radius: 18px; border: 1px solid var(--border, rgba(127,127,127,0.25)); background: transparent; color: inherit; font: inherit; }
    .an-tabela { overflow-x: auto; }
    .an-tabela table { border-collapse: collapse; font-size: 0.85rem; width: 100%; }
    .an-tabela th, .an-tabela td { padding: 0.3rem 0.5rem; text-align: left; border-bottom: 1px solid var(--border, rgba(127,127,127,0.25)); vertical-align: middle; }
    .aula-conf-sim { color: var(--status-ok); }
    .aula-conf-invalido, .aula-conf-cancelado { color: var(--status-danger); }
    .aula-conf-nao { color: var(--status-warn); }
    label.aula-g { display: inline-flex; align-items: center; gap: 0.4rem; min-height: 32px; cursor: pointer; }
    label.aula-g input { width: 18px; height: 18px; }
    @media (max-width: 600px) { .aula-kpis { grid-template-columns: 1fr 1fr; } }
  </style>
</head>
<body>
  <header class="statusbar">
    <nav id="app-nav" class="app-nav" aria-label="Navegação do Studio" data-studio-page="aula-inscritos"></nav>
    <div class="statusbar-item">
      <span class="label">Inscritos</span>
      <span class="value">aula ${aula}</span>
    </div>
  </header>
  <main>
    <section class="panel">
      <h1>Inscritos da aula de ${aula}</h1>
      <p class="hint">Delegue ao Claude · formulário da aula no Kit dos cursos. Aula: ${seletor}. A próxima atualiza sozinha às 8h e às 20h até o dia dela; no terminal, <code>npm run inscritos</code>. Anúncios da aula em <a href="/painel/anuncios">Anúncios</a>.</p>
    </section>
    ${blocos.join("\n    ")}
  </main>
  <script type="application/json" id="aula-dados">${safeJson(contatos)}</script>
  <script type="application/json" id="aula-grupo">${safeJson(v.grupo)}</script>
  <script>${SCRIPT_CLIENTE}</script>
  <script src="/nav.js" type="module"></script>
</body>
</html>`;
}

/**
 * Filtros, busca e checkbox do grupo (base: `scripts/aula-delegue/template.html`).
 * O checkbox volta ao estado anterior quando o POST falha.
 */
export const SCRIPT_CLIENTE = `(()=>{
const tb=document.getElementById('aula-tb');if(!tb)return;
const C=JSON.parse(document.getElementById('aula-dados').textContent||'[]');
let G=JSON.parse(document.getElementById('aula-grupo').textContent||'{}');
let filtro='todos',busca='';
const st=document.getElementById('aula-st');
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fone=w=>{const d=w.startsWith('55')&&w.length>11?w.slice(2):w;return d.length===11?'('+d.slice(0,2)+') '+d.slice(2,7)+'-'+d.slice(7):w;};
const CONF={sim:'Ativo',nao:'Não confirmado',invalido:'E-mail devolvido',cancelado:'Cancelou'};
function render(){
  const n=C.length,gr=C.filter(c=>G[c.id]).length;
  document.getElementById('aula-kpis').innerHTML='<div><b>'+n+'</b>inscritos</div><div><b>'+(n-gr)+'</b>fora do grupo</div><div><b>'+gr+'</b>no grupo do WhatsApp'+(n?' ('+Math.round(gr/n*100)+'%)':'')+'</div>';
  const q=busca.trim().toLowerCase(),qd=q.replace(/\\D/g,'');
  const L=C.filter(c=>(filtro!=='semgrupo'||!G[c.id])&&(filtro!=='devolvido'||c.conf==='invalido')&&(!q||c.nome.toLowerCase().includes(q)||c.email.toLowerCase().includes(q)||(qd&&c.whats.includes(qd))));
  tb.innerHTML=L.length?L.map(c=>'<tr><td>'+esc(c.nome)+'</td><td>'+esc(c.data)+'</td><td>'+esc(c.origem)+'</td><td>'+esc(c.email)+'</td><td>'+(c.whats?'<a href="https://wa.me/'+esc(c.whats)+'">'+esc(fone(c.whats))+'</a>':'—')+'</td><td class="aula-conf-'+esc(c.conf)+'">'+(CONF[c.conf]||esc(c.conf))+'</td><td>'+(c.id?'<label class="aula-g"><input type="checkbox" data-id="'+esc(c.id)+'"'+(G[c.id]?' checked':'')+'> '+(G[c.id]?'Sim':'Não')+'</label>':'—')+'</td></tr>').join(''):'<tr><td colspan="7">Ninguém neste filtro.</td></tr>';
}
document.getElementById('aula-filtros').addEventListener('click',e=>{const b=e.target.closest('button');if(!b)return;filtro=b.dataset.f;for(const x of document.querySelectorAll('#aula-filtros button'))x.setAttribute('aria-pressed',String(x===b));render();});
document.getElementById('aula-busca').addEventListener('input',e=>{busca=e.target.value;render();});
tb.addEventListener('change',async e=>{
  const cb=e.target.closest('input[type=checkbox][data-id]');if(!cb)return;
  const id=cb.dataset.id,noGrupo=cb.checked;cb.disabled=true;st.textContent='Gravando…';
  try{
    const r=await fetch('${ROTA_API_GRUPO}',{method:'POST',headers:{'Content-Type':'application/json','X-Studio-Request':'1'},body:JSON.stringify({id,noGrupo,turma:tb.dataset.turma})});
    const j=await r.json().catch(()=>({}));
    if(!r.ok||!j.ok)throw new Error(j.error||('HTTP '+r.status));
    G=j.grupo||G;st.textContent='Gravado.';render();
  }catch(err){cb.checked=!noGrupo;cb.disabled=false;st.textContent='Não gravou: '+err.message;}
});
render();
})();`;

// ── página ───────────────────────────────────────────────────────────────

export interface AulaInscritosPageOptions {
  rootDir: string;
  fresh?: boolean;
  /** `?turma=` cru; ausente ou inválido = a aula atual. */
  turma?: string | null;
  /** Injetável para teste; o default chama a API do Kit dos cursos. */
  atualizacao?: Pick<AtualizarInscritosOpts, "buscar" | "registrar" | "agora">;
}

/** Aula pedida (ou a atual) e as que o seletor oferece. Nunca lança. */
function escolherAula(
  rootDir: string,
  pedida: string | null | undefined,
  agora: Date,
): { turma: string; turmas: string[]; encerrada: boolean; aviso: string | null } {
  const valida = pedida && ehTurmaValida(pedida) ? pedida : null;
  try {
    const formId = pickForm(loadKitCursosConfig()).id;
    const config = loadAnunciosConfig(rootDir).config;
    const hoje = hojeBrt(agora);
    const turma = valida ?? aulaAtual(config, formId, hoje).turma;
    const turmas = [...new Set([TURMA_SEM_CAMPO, ...aulasDoForm(config, formId).map((a) => a.turma), turma])];
    return { turma, turmas, encerrada: aulaEncerrada(config, formId, turma, hoje), aviso: null };
  } catch (e) {
    const turma = valida ?? TURMA_SEM_CAMPO;
    return { turma, turmas: [turma], encerrada: false, aviso: `Aulas do form: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** Monta a página (lendo o snapshot; com `fresh`, atualiza antes). Nunca lança por fonte externa. */
export async function buildAulaInscritosPage(opts: AulaInscritosPageOptions): Promise<string> {
  const { turma, turmas, encerrada, aviso } = escolherAula(opts.rootDir, opts.turma, opts.atualizacao?.agora ?? new Date());
  const vazio: AulaInscritosView = {
    semData: true,
    snapshot: null,
    grupo: {},
    status: { tentativaEm: null, coletadoEm: null, erro: null, origem: null },
    avisos: [],
    nota: null,
    turma,
    turmas,
    encerrada,
  };
  if (!existsSync(resolve(opts.rootDir, "data"))) return renderAulaInscritosHtml(vazio);
  const nota = opts.fresh ? await atualizarPeloStudio(opts.rootDir, { ...opts.atualizacao, turma }) : null;
  const avisos: string[] = aviso ? [aviso] : [];
  const lido = lerInscritosSnapshot(opts.rootDir, turma);
  if (lido.aviso) avisos.push(lido.aviso);
  let grupo: Record<string, boolean> = {};
  try {
    grupo = carregarGrupo(opts.rootDir, { turma });
  } catch (e) {
    avisos.push(`Mapa do grupo do WhatsApp: ${e instanceof Error ? e.message : String(e)}`);
  }
  return renderAulaInscritosHtml({
    ...vazio,
    semData: false,
    snapshot: lido.snapshot,
    grupo,
    status: lerInscritosStatus(opts.rootDir, turma),
    avisos,
    nota,
  });
}

function sendPage(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(html);
}

/** `GET /painel/anuncios/inscritos[?turma=T][&fresh=1]`. */
export function handlePainelAulaInscritos(req: IncomingMessage, res: ServerResponse, rootDir: string): void {
  let fresh = false;
  let turma: string | null = null;
  try {
    const params = new URL(req.url ?? ROTA_AULA_INSCRITOS, "http://localhost").searchParams;
    fresh = params.get("fresh") === "1";
    turma = params.get("turma");
  } catch {
    // URL malformada: abre sem atualizar.
  }
  buildAulaInscritosPage({ rootDir, fresh, turma })
    .then((html) => sendPage(res, 200, html))
    .catch((e) => {
      sendPage(res, 500, `<!doctype html><html><body><h1>Inscritos da aula — erro</h1><p>${escHtml(e instanceof Error ? e.message : String(e))}</p></body></html>`);
    });
}

/**
 * Aplica um pedido de marcação do grupo. Corpo `{ "id": "<id do Kit>",
 * "noGrupo": true|false, "turma"?: "..." }`; o id precisa estar no último
 * snapshot da turma (ausente = `sem-campo`).
 */
export function aplicarMarcacaoGrupo(
  rootDir: string,
  corpo: unknown,
): { status: number; body: { ok: boolean; error?: string; grupo?: Record<string, boolean> } } {
  if (!existsSync(resolve(rootDir, "data"))) return { status: 409, body: { ok: false, error: "sessão sem data/: nada a gravar" } };
  if (corpo == null || typeof corpo !== "object" || Array.isArray(corpo)) {
    return { status: 400, body: { ok: false, error: "corpo precisa ser { id, noGrupo }" } };
  }
  const { id, noGrupo, turma = TURMA_SEM_CAMPO } = corpo as Record<string, unknown>;
  // A turma vira nome de arquivo: só o formato validado passa.
  if (typeof turma !== "string" || !ehTurmaValida(turma)) {
    return { status: 400, body: { ok: false, error: "turma precisa ser AAAA-MM-DD ou sem-campo" } };
  }
  if (typeof id !== "string" || typeof noGrupo !== "boolean") {
    return { status: 400, body: { ok: false, error: "corpo precisa ser { id: string, noGrupo: boolean }" } };
  }
  const { snapshot } = lerInscritosSnapshot(rootDir, turma);
  if (!snapshot) return { status: 409, body: { ok: false, error: "sem snapshot de inscritos: atualize a lista antes de marcar" } };
  const ids = new Set(snapshot.inscritos.map((i) => (i.kit_id == null ? "" : String(i.kit_id))).filter(Boolean));
  const r = marcarNoGrupo(rootDir, id, noGrupo, ids, turma);
  return r.ok ? { status: 200, body: { ok: true, grupo: r.grupo } } : { status: r.status, body: { ok: false, error: r.erro } };
}

/** `POST /api/aula-inscritos/grupo`. */
export async function handleApiAulaGrupo(req: IncomingMessage, res: ServerResponse, rootDir: string): Promise<void> {
  let corpo: unknown;
  try {
    corpo = JSON.parse((await readRequestBody(req, 4 * 1024)) || "{}");
  } catch (e) {
    sendJson(res, 400, { ok: false, error: `corpo inválido: ${(e as Error).message}` });
    return;
  }
  const r = aplicarMarcacaoGrupo(rootDir, corpo);
  sendJson(res, r.status, r.body);
}
