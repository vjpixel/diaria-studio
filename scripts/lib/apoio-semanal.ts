/**
 * scripts/lib/apoio-semanal.ts (#17315)
 *
 * Conteúdo do resumo semanal dos apoiadores: seleção e HTML, sem I/O.
 *
 * A semana é SEMPRE a de segunda a sexta anterior ao sábado que a nomeia (o
 * envio é no domingo seguinte). Com
 * clique em mais da metade das edições encontradas, os destaques são os três
 * mais clicados (o mesmo recorte do LinkedIn semanal, com a sugestão
 * editorial decidindo empate). Sem isso a janela não muda: entram os D1 das
 * edições mais recentes e o título deixa de falar em "mais clicados".
 */
import { formatAAMMDD, parseAAMMDD, resolveWeeklyLinkedinCycle } from "./weekly-linkedin-cycle.ts";
import { normalizeUrl, uniqueOpensOf, type ClickWindowPost } from "./weekly-linkedin-clicks.ts";
import { dedupeCandidatesByUrl, useMelhorPool, type WeeklyRankedCandidate } from "./weekly-linkedin-select.ts";
import { EMPTY_OVERRIDES, buildSharedCandidates, buildSharedSelection } from "./weekly-shared-ranking.ts";
import { stripMarkdownLinks } from "./shared/markdown-links.ts";
import { stripMarkdownEmphasis } from "./strip-markdown-emphasis.ts";
import { COLORS } from "./shared/design-tokens.ts";

export const APOIO_SEMANAL_DESTAQUES = 3;
export const APOIO_SEMANAL_USE_MELHOR = 3;
export const APOIO_SEMANAL_RADAR = 5;

/** A semana de um sábado: segunda a sexta anteriores. */
export function apoioSemanalWindow(saturday: string): string[] {
  const d = parseAAMMDD(saturday);
  if (!d || d.getDay() !== 6) throw new Error(`"${saturday}" não é um sábado (AAMMDD).`);
  const monday = formatAAMMDD(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 2));
  return resolveWeeklyLinkedinCycle(monday)!.contentWindow;
}

/** Domingo 09:00 BRT (UTC-3, sem horário de verão), o dia seguinte ao sábado que nomeia a semana. */
export function apoioSemanalSendAt(saturday: string): string {
  return new Date(Date.UTC(2000 + +saturday.slice(0, 2), +saturday.slice(2, 4) - 1, +saturday.slice(4, 6) + 1, 12)).toISOString();
}

export interface ApoioSemanalSelection {
  porClique: boolean;
  destaques: WeeklyRankedCandidate[];
  useMelhor: WeeklyRankedCandidate[];
  radar: WeeklyRankedCandidate[];
  editionsFound: string[];
}

export function selectApoioSemanal(
  editions: ReadonlyArray<{ date: string; md: string }>,
  windowPosts: Map<string, ClickWindowPost>,
): ApoioSemanalSelection {
  const candidates = buildSharedCandidates([...editions], windowPosts);
  const comClique = new Set(
    candidates
      .filter((c) => {
        const post = windowPosts.get(c.editionDate);
        return post !== undefined && uniqueOpensOf(post) > 0 && c.uniqueVerifiedClicks + c.webUniqueClicks > 0;
      })
      .map((c) => c.editionDate),
  );
  const porClique = comClique.size * 2 > editions.length;
  const deduped = dedupeCandidatesByUrl(candidates).filter((c) => !c.excluded);
  const recentes = (a: WeeklyRankedCandidate, b: WeeklyRankedCandidate) => b.editionDate.localeCompare(a.editionDate);

  let destaques: WeeklyRankedCandidate[];
  if (porClique) {
    const { linkedin } = buildSharedSelection({ candidates, editionsFound: editions.length, overrides: EMPTY_OVERRIDES });
    destaques = linkedin.urls.flatMap((u) => deduped.filter((c) => normalizeUrl(c.url) === normalizeUrl(u)));
  } else {
    destaques = deduped
      .filter((c) => c.kind === "destaque" && c.destaqueN === 1)
      .sort(recentes)
      .slice(0, APOIO_SEMANAL_DESTAQUES);
  }

  const usados = new Set(destaques.map((c) => normalizeUrl(c.url)));
  const taxa = (a: WeeklyRankedCandidate, b: WeeklyRankedCandidate) =>
    (porClique ? b.ratePct - a.ratePct : 0) || recentes(a, b) || a.title.localeCompare(b.title);
  return {
    porClique,
    destaques,
    useMelhor: useMelhorPool(candidates, usados).sort(taxa).slice(0, APOIO_SEMANAL_USE_MELHOR),
    radar: deduped
      .filter((c) => c.section === "radar" && !usados.has(normalizeUrl(c.url)))
      .sort(taxa)
      .slice(0, APOIO_SEMANAL_RADAR),
    editionsFound: editions.map((e) => e.date),
  };
}

// ── render ────────────────────────────────────────────────────────────────

/** Texto da edição sem markdown: links viram o texto, ênfase e escapes saem. */
export function apoioSemanalPlain(s: string): string {
  return stripMarkdownEmphasis(stripMarkdownLinks(s)).replace(/\\([^\w\s])/g, "$1").trim();
}

/** Escapa HTML e `{`/`}` (o Kit interpreta Liquid no conteúdo). */
function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
    .replace(/\{/g, "&#123;")
    .replace(/\}/g, "&#125;");
}

const ddmm = (d: string) => `${d.slice(4, 6)}/${d.slice(2, 4)}`;

export interface ApoioSemanalEmail {
  subject: string;
  previewText: string;
  html: string;
  /** Texto de cada item por edição, para o guard do erro intencional. */
  segments: { edition: string | null; text: string }[];
}

export function renderApoioSemanalEmail(sel: ApoioSemanalSelection, saturday: string): ApoioSemanalEmail {
  if (sel.destaques.length === 0) throw new Error("nenhum destaque na semana: nada a montar.");
  apoioSemanalWindow(saturday); // lança se não for sábado
  const [primeira, ultima] = [sel.editionsFound[0], sel.editionsFound[sel.editionsFound.length - 1]];
  const { brand, ink, paperEmail, paperAlt } = COLORS;
  const sans = "-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif";
  const serif = "Georgia,'Times New Roman',serif";

  const segments: ApoioSemanalEmail["segments"] = [];
  const item = (c: WeeklyRankedCandidate) => {
    const title = apoioSemanalPlain(c.title);
    const body = c.body.split(/\n{2,}/).map(apoioSemanalPlain).filter(Boolean);
    const why = apoioSemanalPlain(c.why);
    segments.push({ edition: c.editionDate, text: [title, ...body, why].join("\n") });
    const p = (t: string) =>
      `<p style="margin:0 0 10px;font-family:${sans};font-size:15px;line-height:1.6;color:${ink};">${t}</p>`;
    return (
      `<h3 style="margin:22px 0 8px;font-family:${serif};font-size:19px;line-height:1.35;">` +
      `<a href="${esc(c.url)}" style="color:${ink};text-decoration:underline;text-decoration-color:${brand};">${esc(title)}</a></h3>` +
      body.map((t) => p(esc(t))).join("") +
      (why ? p(`<strong>Por que isso importa:</strong><br>${esc(why)}`) : "")
    );
  };
  const secao = (titulo: string, itens: WeeklyRankedCandidate[]) =>
    itens.length === 0
      ? ""
      : `<h2 style="margin:32px 0 0;padding-bottom:6px;border-bottom:2px solid ${brand};font-family:${sans};font-size:14px;` +
        `letter-spacing:.06em;text-transform:uppercase;color:${ink};">${titulo}</h2>${itens.map(item).join("")}`;

  const subject = `Resumo da semana: ${apoioSemanalPlain(sel.destaques[0].title)}`;
  const previewText = "Os destaques da semana, o Use Melhor e o Radar.";
  // As edições que de fato entraram, não a janela nominal (feriado, edição ausente).
  const intro =
    primeira === ultima
      ? `O que saiu na diar.ia.br em ${ddmm(primeira)}.`
      : `O que saiu na diar.ia.br de ${ddmm(primeira)} a ${ddmm(ultima)}.`;
  const rodape =
    "Você recebe este resumo porque apoia a diar.ia.br e marcou o resumo semanal na sua página de apoiador.";
  const corpo =
    `<p style="margin:0;font-family:${sans};font-size:15px;line-height:1.6;color:${ink};">${intro}</p>` +
    secao(sel.porClique ? "Destaques mais clicados da semana" : "Destaques da semana", sel.destaques) +
    secao("Use Melhor", sel.useMelhor) +
    secao("Radar", sel.radar) +
    `<p style="margin:32px 0 0;font-family:${sans};font-size:13px;line-height:1.6;color:${ink};opacity:.7;">${rodape}</p>`;
  // Cartão de 600px dentro do canvas: é a forma que `appendApoioPrefFooter` reconhece.
  const html =
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${paperAlt};">` +
    `<tr><td align="center" style="padding:24px 12px;">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:${paperEmail};">` +
    `<tr><td style="padding:28px 24px;">${corpo}</td></tr></table>` +
    `</td></tr></table>`;
  return { subject, previewText, html, segments };
}
