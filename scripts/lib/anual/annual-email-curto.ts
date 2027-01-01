/**
 * annual-email-curto.ts (#18120) — e-mail CURTO da retrospectiva anual:
 * abertura, temas com a data do episódio, redes e a linha de apoio. Puro.
 *
 * Não lê o `draft.md`: o texto completo fica só na página (#18119). Temas e
 * datas vêm da série (`serieAgenda`); o texto editorial vem de
 * `data/annual/{slug}/email-curto.json`, aprovado pelo editor.
 */
import { COLORS, FONTS, LAYOUT } from "../shared/design-tokens.ts";
import { buildDiariaStyleBlock } from "../shared/newsletter-styles.ts";
import { applyBrandWordmark } from "../shared/brand-wordmark.ts";
import {
  apoiaSeUrlForCampaign,
  DIARIA_FACEBOOK_PAGE_URL,
  DIARIA_INSTAGRAM_URL,
  DIARIA_LINKEDIN_PAGE_URL,
  DIARIA_THREADS_URL,
  DIARIA_TIKTOK_URL,
  DIARIA_X_URL,
  DIARIA_YOUTUBE_SUBSCRIBE_URL,
} from "../canonical-urls.ts";

/** Um link por rede, para o Kit contar os cliques de cada uma. Instagram e LinkedIn na frente. */
export const EMAIL_CURTO_REDES: readonly { nome: string; url: string }[] = [
  { nome: "Instagram", url: DIARIA_INSTAGRAM_URL },
  { nome: "LinkedIn", url: DIARIA_LINKEDIN_PAGE_URL },
  { nome: "YouTube", url: DIARIA_YOUTUBE_SUBSCRIBE_URL },
  { nome: "TikTok", url: DIARIA_TIKTOK_URL },
  { nome: "Threads", url: DIARIA_THREADS_URL },
  { nome: "X", url: DIARIA_X_URL },
  { nome: "Facebook", url: DIARIA_FACEBOOK_PAGE_URL },
];

export interface EmailCurtoTexto {
  assunto: string;
  preview: string;
  /** Uma ou duas frases. */
  abertura: string;
  /** Linha final sobre o texto completo na página dos apoiadores. */
  apoio: string;
  /** Só `true` depois do "sim" do editor ao texto; sem isso não há rascunho no Kit. */
  aprovado: boolean;
}

export interface EmailCurtoEpisodio {
  episodio: number;
  tema: string | null;
  data: string | null;
}

export function parseEmailCurtoTexto(raw: string): EmailCurtoTexto {
  const j = JSON.parse(raw) as Record<string, unknown>;
  const str = (k: string) => (typeof j?.[k] === "string" ? (j[k] as string).trim() : "");
  return {
    assunto: str("assunto"),
    preview: str("preview"),
    abertura: str("abertura"),
    apoio: str("apoio"),
    aprovado: j?.aprovado === true,
  };
}

/** Ponto de título ou abreviação, que não encerra frase. Sem `etc`, que costuma fechá-la. */
const ABREVIACAO = /(?:^|[\s(])(?:Drs?|Dras?|Srs?|Sras?|Srta|Profa?|Eng|Av|Sta|Sto|St|vs|[Ee]x)\.$/;

const LETRA_ISOLADA = /(?:^|[\s(])\p{Lu}\.$/u;

/** Capitalizadas que não são nome próprio antes de uma letra ("Depois C."). */
const NAO_E_NOME = /^(?:Depois|Antes|Agora|Ent\u00e3o|J\u00e1|Mas|Ou|Plano|Op\u00e7\u00e3o|Letra|Tipo|Gera\u00e7\u00e3o)$/;

/**
 * `true` se a maiúscula isolada no fim de `antes` é inicial de nome ("J. K.", "George W.", "de J."),
 * e não o fim da frase ("o plano B."). Nos casos ambíguos vale o que vem antes da letra.
 */
function ehInicial(antes: string, depois: string): boolean {
  if (/^\p{Lu}\./u.test(depois)) return true;
  const anterior = antes.split(/\s+/).at(-2)?.replace(/^\(/, "") ?? "";
  if (anterior === "" || /[.!?\u2026]$/.test(anterior) || /\(\p{Lu}\.$/u.test(antes)) return true;
  if (/^(?:de|com|por|segundo)$/.test(anterior)) return true;
  return /^\p{Lu}\p{Ll}+$/u.test(anterior) && !NAO_E_NOME.test(anterior);
}

/** Só há fim de frase quando o que segue não começa em minúscula (a marca "diar.ia.br" pode abrir frase). */
export function contarFrases(s: string): number {
  const partes = s.trim().split(/(?<=[.!?…])\s+(?=[^\p{Ll}\s]|diar\.ia)/u);
  const encerra = (i: number) => {
    if (i === partes.length - 1) return true;
    const antes = partes.slice(0, i + 1).join(" ");
    if (ABREVIACAO.test(antes)) return false;
    return !(LETRA_ISOLADA.test(antes) && ehInicial(antes, partes[i + 1]));
  };
  return partes.filter((p, i) => p && encerra(i)).length;
}

/** Falhas que impedem o e-mail curto (lista vazia = íntegro). */
export function lintEmailCurto(texto: EmailCurtoTexto, agenda: readonly EmailCurtoEpisodio[]): string[] {
  const errors: string[] = [];
  for (const k of ["assunto", "preview", "abertura", "apoio"] as const) {
    if (!texto[k]) errors.push(`email-curto.json: \`${k}\` vazio`);
    if (/[\u2192\u2190]/.test(texto[k])) errors.push(`email-curto.json: \`${k}\` tem seta`);
    if (/https?:\/\//.test(texto[k])) errors.push(`email-curto.json: \`${k}\` tem URL; os links são do template`);
  }
  const frases = contarFrases(texto.abertura);
  if (frases > 2) errors.push(`abertura com ${frases} frases (máximo 2)`);
  if (agenda.length === 0) errors.push("a série não tem episódio");
  for (const e of agenda) {
    if (!e.tema) errors.push(`episódio ${e.episodio}: sem \`tema\` na série`);
    if (e.tema && /[\u2192\u2190]|https?:\/\//.test(e.tema)) errors.push(`episódio ${e.episodio}: \`tema\` com seta ou URL`);
    if (!e.data) errors.push(`episódio ${e.episodio}: sem \`data\` na série`);
  }
  return errors;
}

/** `2027-01-10` → `10/01`. */
function diaMes(iso: string): string {
  const [, m, d] = iso.split("-");
  return `${d}/${m}`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderEmailCurto(
  texto: EmailCurtoTexto,
  agenda: readonly EmailCurtoEpisodio[],
  opts: { apoioCampaign: string },
): string {
  const brand = COLORS.brand;
  const prosa = (s: string) => applyBrandWordmark(escapeHtml(s));
  const base = `font-family:${FONTS.sans};font-size:16px;line-height:1.6;color:${COLORS.ink};`;
  const link = (url: string, label: string) =>
    `<a href="${escapeHtml(url)}" style="color:${brand};text-decoration:underline;">${label}</a>`;
  const temas = agenda
    .map((e) => `<li style="margin:0 0 8px;${base}"><strong>${diaMes(e.data ?? "")}</strong> · ${prosa(e.tema ?? "")}</li>`)
    .join("\n");
  const redes = EMAIL_CURTO_REDES.map((r) => link(r.url, r.nome)).join(" · ");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
${buildDiariaStyleBlock(COLORS.paperEmail, brand, LAYOUT.sidePad)}
</head>
<body style="margin:0;padding:0;background:${COLORS.paperEmail};">
<table role="presentation" class="container" width="${LAYOUT.containerWidth}" cellpadding="0" cellspacing="0" border="0" align="center" style="width:${LAYOUT.containerWidth}px;max-width:100%;background:${COLORS.paperEmail};">
<tr><td class="pad" style="padding:${LAYOUT.leadTop}px ${LAYOUT.sidePad}px 48px;">
<p style="margin:0 0 16px;${base}">${prosa(texto.abertura)}</p>
<ul style="margin:0 0 24px;padding:0 0 0 20px;">
${temas}
</ul>
<p style="margin:0 0 24px;${base}">${redes}</p>
<div style="border-top:1px solid ${COLORS.rule};padding-top:16px;">
<p style="margin:0;${base}">${prosa(texto.apoio)} ${link(apoiaSeUrlForCampaign(opts.apoioCampaign), `Apoie a ${applyBrandWordmark("diar.ia.br")}`)}</p>
</div>
</td></tr>
</table>
</body>
</html>`;
}
