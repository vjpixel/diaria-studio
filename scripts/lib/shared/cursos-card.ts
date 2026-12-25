/**
 * cursos-card.ts (#16884): tipos, rótulos e o card de curso.
 *
 * Saiu de `build-cursos-page.ts` porque o Worker `cursos` renderiza em runtime
 * os cursos fechados que vêm do KV. Precisa seguir puro: nada de API só do
 * Node, que quebra o bundle do Worker.
 */
import { slugify } from "../slug.ts";
import { escHtml as esc } from "../html-escape.ts";
import { isSafeUrl } from "./safe-url.ts";
import { CURSOS_FEATURED_CARD_UTM } from "./utm-registry.ts";

export type Language = "pt-br" | "en";
export type Level = "iniciante" | "intermediario" | "avancado";
export type Cost = "free" | "paid" | "subscription";
export type Format = "video" | "texto" | "hands-on";

export interface Course {
  id: string;
  title: string;
  platform: string;
  url: string;
  language: Language;
  level: Level;
  format: Format;
  duration_hours: number;
  duration_estimated?: boolean;
  cost: Cost;
  certificate: boolean;
  themes: string[];
  summary: string;
  /** #4052: PREFERÊNCIA de curadoria pra vaga de curso aberto — não a
   * decisão final. Quantos ficam abertos é `openCourseCount()` (20% do
   * total, decisão do editor em #4052); os marcados `true` ocupam as vagas
   * primeiro, na ordem do seed, e o restante das vagas é preenchido pelos
   * demais cursos, também na ordem do seed. Marcar mais que o teto não abre
   * mais cursos; marcar menos não deixa vaga vazia. */
  teaser?: boolean;
  /** #10497: card em DESTAQUE — sempre o 1º da grade (independente da posição
   * no seed), com estilo próprio, e sempre aberto no teaser FORA da cota de
   * `openCourseCount` (não tira vaga dos cursos curados abertos, rebalanceados
   * no #8470). O link de saída ganha `CURSOS_FEATURED_CARD_UTM`. Hoje é a
   * aula paga da própria diar.ia.br (Conteúdo Autêntico com IA, #10403). */
  featured?: boolean;
}

/** #10497: URL de saída do card em destaque com o UTM do registry (nunca
 * literal no call site). Preserva path/hash; UTM que já viesse na URL do seed
 * é sobrescrito pelo do registry. URL inválida volta intacta. Pure. */
export function featuredCourseUrl(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("utm_source", CURSOS_FEATURED_CARD_UTM.source);
    u.searchParams.set("utm_medium", CURSOS_FEATURED_CARD_UTM.medium);
    u.searchParams.set("utm_campaign", CURSOS_FEATURED_CARD_UTM.campaign);
    return u.toString();
  } catch {
    return url;
  }
}

export const LEVEL_LABEL: Record<Level, string> = {
  iniciante: "Iniciante",
  intermediario: "Intermediário",
  avancado: "Avançado",
};
export const LANG_LABEL: Record<Language, string> = { "pt-br": "Português", en: "Inglês" };
export const COST_LABEL: Record<Cost, string> = { free: "Gratuito", paid: "Pago", subscription: "Assinatura" };
export const FORMAT_LABEL: Record<Format, string> = { video: "Vídeo", texto: "Texto", "hands-on": "Hands-on" };

/** Bin de duração (#1745): curto <5h, médio 5–20h, longo >20h. */
export type DurationBin = "curto" | "medio" | "longo";
export function durationBin(hours: number): DurationBin {
  if (hours < 5) return "curto";
  if (hours <= 20) return "medio";
  return "longo";
}
export const DURATION_LABEL: Record<DurationBin, string> = {
  curto: "Curto (<5h)",
  medio: "Médio (5–20h)",
  longo: "Longo (>20h)",
};

/** Duração "1h 15m" / "4h 45m" / "30h". Pure. */
export function fmtDuration(h: number, estimated?: boolean): string {
  // #3118 (item 5, relacionado): duration_hours ausente/inválida (NaN, undefined
  // via JSON solto sem checagem de tipo em runtime) renderizava "NaNh" — vazio é
  // um fallback mais honesto que um número quebrado visível ao leitor. A ausência
  // já é só warning (não bloqueia o build), então o card renderiza sem a duração.
  if (!Number.isFinite(h)) return "";
  let whole = Math.floor(h);
  let mins = Math.round((h - whole) * 60);
  // #3118 (item 5): rounding sem carry — h=5.995 dava whole=5, mins=Math.round(0.995*60)=60,
  // emitindo "5h 60m" (60 minutos não é uma duração válida). Carrega pra hora
  // seguinte quando o arredondamento de mins bate exatamente 60.
  if (mins === 60) {
    whole += 1;
    mins = 0;
  }
  const base = mins > 0 ? `${whole}h ${mins}m` : `${whole}h`;
  return estimated ? `~${base}` : base;
}

export function renderCard(c: Course): string {
  const dur = `<span class="note">${esc(fmtDuration(c.duration_hours, c.duration_estimated))}</span>`;
  // #10497: card em destaque leva o UTM do registry e CTA próprio; sem preço
  // (decisão do editor — o valor fica só na página de vendas).
  const href = c.featured ? featuredCourseUrl(c.url) : c.url;
  const cta = isSafeUrl(c.url)
    ? `<a class="cta" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${c.featured ? "Saiba mais" : "Ver curso"}</a>`
    : `<span class="cta cta--off" aria-disabled="true">Link em breve</span>`;
  const titleInner = isSafeUrl(c.url)
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(c.title)}</a>`
    : esc(c.title);
  const featuredTag = c.featured ? `\n        <p class="featured-tag">Curso em destaque</p>` : "";
  // #10506: rótulo neutro ("Certificado", como o filtro "Com certificado") —
  // a página não afirma gratuidade de certificado; as condições ficam na
  // plataforma de origem.
  const certBadge = c.certificate ? `<span class="badge badge--cert">Certificado</span>` : "";
  const badges = [
    `<span class="badge badge--lang">${esc(LANG_LABEL[c.language])}</span>`,
    `<span class="badge">${esc(LEVEL_LABEL[c.level])}</span>`,
    `<span class="badge">${esc(COST_LABEL[c.cost])}</span>`,
    `<span class="badge">${esc(FORMAT_LABEL[c.format])}</span>`,
    certBadge,
    ...c.themes.map((t) => `<span class="badge">${esc(t)}</span>`),
  ].join("");
  return `      <article class="card${c.featured ? " card--featured" : ""}"
        data-lang="${esc(c.language)}"
        data-level="${esc(c.level)}"
        data-cost="${esc(c.cost)}"
        data-format="${esc(c.format)}"
        data-duration="${esc(durationBin(c.duration_hours))}"
        data-platform="${esc(slugify(c.platform))}"
        data-cert="${c.certificate ? "sim" : "nao"}"
        data-themes="${esc(c.themes.map(slugify).join(" "))}">${featuredTag}
        <div class="title-row">
          <h2>${titleInner}</h2>
          ${dur}
        </div>
        <p class="platform">${esc(c.platform)}</p>
        <p class="badges">${badges}</p>
        <p class="summary">${esc(c.summary)}</p>
        ${cta}
      </article>`;
}
