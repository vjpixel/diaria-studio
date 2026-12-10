/**
 * Destaque de evento com validade na home de cursos.diar.ia.br (#15178).
 *
 * O bloco é gerado por `scripts/build-cursos-page.ts` nos dois HTMLs (teaser
 * em `workers/cursos/public/index.html` e completo em
 * `workers/cursos/src/courses-full.generated.ts`), entre dois comentários
 * marcadores. O marcador de abertura carrega o fim da validade (`ate`, ISO
 * UTC). O Worker `cursos` passa toda resposta da home por
 * `stripExpiredEventHighlights`: depois de `ate`, o bloco sai do HTML sem
 * precisar de um segundo deploy. Um script inline no próprio bloco esconde o
 * destaque no navegador também (página que ficou aberta, bfcache).
 *
 * O render NÃO depende do relógio: o drift test (`test/cursos-asset-drift`)
 * compara o HTML commitado com um render fresco do seed, e um render que
 * sumisse sozinho depois da data quebraria o CI. Quem decide pela data é só o
 * Worker. Limpeza depois do evento: `CURSOS_EVENT_HIGHLIGHT = null` e
 * regenerar os dois HTMLs.
 *
 * Módulo puro, sem `node:*`: importado pelo Worker (runtime Cloudflare) e pelo
 * script de build.
 */
import { escHtml as esc } from "../html-escape.ts";
import { CURSOS_EVENT_HIGHLIGHT_UTM, DELEGUECLAUDE_AULA_URL } from "./utm-registry.ts";

export interface CursosEventHighlight {
  /** Rótulo curto acima do título (ex.: "Aula gratuita ao vivo"). */
  eyebrow: string;
  title: string;
  description: string;
  /** Texto do botão. Sem seta (#9721). */
  cta: string;
  /** URL absoluta do evento, já com UTM. */
  url: string;
  /** Fim da validade, ISO 8601 em UTC (`...Z`). A partir dele o Worker remove o bloco. */
  ate: string;
}

/** #15178: aula gratuita do Delegue ao Claude, 17/12/2026 às 19h BRT. Sai às 18h BRT (21:00Z), 1h antes da aula. */
export const CURSOS_EVENT_HIGHLIGHT: CursosEventHighlight | null = {
  eyebrow: "Aula gratuita ao vivo · quinta, 17/12, às 19h",
  title: "Delegue ao Claude a tarefa que você repete",
  description:
    "Em uma hora, você ensina ao Claude uma tarefa que repete toda semana e depois pede em uma linha, na conta gratuita.",
  cta: "Quero participar da aula",
  url: `${DELEGUECLAUDE_AULA_URL}?utm_source=${CURSOS_EVENT_HIGHLIGHT_UTM.source}&utm_medium=${CURSOS_EVENT_HIGHLIGHT_UTM.medium}&utm_campaign=${CURSOS_EVENT_HIGHLIGHT_UTM.campaign}`,
  ate: "2026-12-17T21:00:00Z",
};

export const EVENT_HIGHLIGHT_START_PREFIX = "<!-- destaque-evento:inicio ate=";
export const EVENT_HIGHLIGHT_END = "<!-- destaque-evento:fim -->";

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** CSS do bloco, injetado no `<style>` da página só quando há destaque. */
export function renderEventHighlightStyles(sans: string): string {
  return `  /* #15178: destaque de evento com validade (o Worker remove o bloco depois de \`ate\`). */
  .event-highlight { border-bottom: 1px solid var(--rule); }
  .event-highlight .wrap { padding-top: 22px; padding-bottom: 22px; }
  .event-highlight-box { box-shadow: inset 0 0 0 2px var(--teal); background: var(--card); padding: 22px 24px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px 28px; }
  .event-highlight-text { flex: 1 1 420px; }
  .event-highlight-eyebrow { font-family: ${sans}; font-size: 11px; font-weight: 700; letter-spacing: 0.1em;
    text-transform: uppercase; color: var(--teal); margin: 0 0 8px; }
  .event-highlight-title { font-size: 24px; line-height: 1.25; margin: 0; }
  .event-highlight-desc { font-size: 16px; line-height: 1.5; margin: 8px 0 0; }
  .event-highlight-cta { display: inline-block; padding: 11px 18px; border-radius: 4px; background: var(--ink); color: #FFFFFF;
    font-family: ${sans}; font-size: 14px; font-weight: 700; text-decoration: none; }
  .event-highlight-cta:hover { opacity: 0.9; }`;
}

/** Bloco HTML do destaque, entre os marcadores. String vazia sem destaque. */
export function renderEventHighlight(h: CursosEventHighlight | null): string {
  if (!h) return "";
  if (!ISO_UTC.test(h.ate) || Number.isNaN(Date.parse(h.ate))) {
    throw new Error(`[cursos-event-highlight] ate inválido (esperado ISO UTC terminado em Z): ${h.ate}`);
  }
  const ateMs = Date.parse(h.ate);
  return `  ${EVENT_HIGHLIGHT_START_PREFIX}${h.ate} -->
  <section class="event-highlight" id="event-highlight" data-ate="${h.ate}">
    <div class="wrap">
      <div class="event-highlight-box">
        <div class="event-highlight-text">
          <p class="event-highlight-eyebrow">${esc(h.eyebrow)}</p>
          <h2 class="event-highlight-title">${esc(h.title)}</h2>
          <p class="event-highlight-desc">${esc(h.description)}</p>
        </div>
        <a class="event-highlight-cta" href="${esc(h.url)}">${esc(h.cta)}</a>
      </div>
    </div>
  </section>
  <script>(function(){try{if(Date.now()>=${ateMs}){var e=document.getElementById('event-highlight');if(e)e.remove();}}catch(e){}})();</script>
  ${EVENT_HIGHLIGHT_END}
`;
}

/**
 * Remove do HTML todo bloco de destaque cujo `ate` já passou em `nowMs`.
 * Bloco com `ate` ilegível também sai (fail-closed: destaque sem validade
 * conhecida não fica no ar para sempre). Bloco sem marcador de fim fica
 * intocado (não dá para saber onde termina). Devolve o HTML e se mudou algo.
 */
export function stripExpiredEventHighlights(html: string, nowMs: number): { html: string; changed: boolean } {
  let out = html;
  let changed = false;
  let from = 0;
  for (;;) {
    const start = out.indexOf(EVENT_HIGHLIGHT_START_PREFIX, from);
    if (start < 0) break;
    const closeOfStart = out.indexOf("-->", start + EVENT_HIGHLIGHT_START_PREFIX.length);
    const end = out.indexOf(EVENT_HIGHLIGHT_END, start);
    if (closeOfStart < 0 || end < 0) break;
    const ate = out.slice(start + EVENT_HIGHLIGHT_START_PREFIX.length, closeOfStart).trim();
    const ateMs = ISO_UTC.test(ate) ? Date.parse(ate) : Number.NaN;
    if (Number.isNaN(ateMs) || nowMs >= ateMs) {
      // Remove também a indentação antes do marcador e a quebra de linha depois do fim.
      let cutStart = start;
      while (cutStart > 0 && (out[cutStart - 1] === " " || out[cutStart - 1] === "\t")) cutStart--;
      let cutEnd = end + EVENT_HIGHLIGHT_END.length;
      if (out[cutEnd] === "\n") cutEnd++;
      out = out.slice(0, cutStart) + out.slice(cutEnd);
      changed = true;
      from = cutStart;
    } else {
      from = end + EVENT_HIGHLIGHT_END.length;
    }
  }
  return { html: out, changed };
}

/** O HTML tem algum bloco de destaque (vencido ou não)? */
export function hasEventHighlight(html: string): boolean {
  return html.includes(EVENT_HIGHLIGHT_START_PREFIX);
}
