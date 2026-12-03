/**
 * scripts/lib/mensal/monthly-video-do-mes.ts (#12081, #14708)
 *
 * "O vídeo do mês" na mensal: o horizontal do D1 mais visto entre as edições
 * do mês de conteúdo do ciclo (decisão do editor de 03/11/2026 na #12081).
 * Miolo PURO — quem mede as views e grava o arquivo é
 * `scripts/monthly-video-do-mes.ts`.
 *
 * Desde a #14708 (pedido do editor de 03/12/2026) o vídeo é o 1º conteúdo da
 * edição, numa seção própria no modelo da Stack (`circle-stack-render.ts`):
 * `**VÍDEO DO MÊS**`, o título do vídeo linkado e uma descrição de 1 a 3
 * frases, logo depois do resumo (INTRO) e antes do `**DESTAQUE 1`. Os renders
 * (e-mail em `monthly-render.ts`, página em `monthly-web-render.ts`)
 * reconhecem a seção pelo rótulo; o `draft.md` a mostra ao editor no gate da
 * Etapa 4, onde ela pode ser editada ou apagada.
 *
 * Antes da #14708 o vídeo entrava só como uma linha no início do
 * `**PARA ENCERRAR**` (`VIDEO_DO_MES_LEAD`). Um draft que ainda traz essa
 * linha a perde quando a seção é inserida: o vídeo não aparece duas vezes.
 *
 * Idempotente: se o draft já traz a seção com o mesmo vídeo (mesma URL), nada
 * muda, nem a descrição que o editor tenha reescrito; com outro vídeo (rodada
 * anterior, views mudaram), a seção é trocada.
 */

import { isSectionLabel } from "./monthly-render.ts";

/** Começo da linha legada no PARA ENCERRAR (#12081), removida na migração. */
export const VIDEO_DO_MES_LEAD = "O vídeo mais assistido do mês no canal da diar.ia.br foi";

/** Rótulo da seção no `draft.md` (#14708). */
export const VIDEO_DO_MES_SECTION_LABEL = "**VÍDEO DO MÊS**";

/**
 * Teto da descrição, o mesmo da descrição do vídeo da Stack
 * (`STACK_COPY_VIDEO_DESCRIPTION_MAX_CHARS`). A 1ª frase entra inteira mesmo
 * acima dele (ver `videoDoMesDescriptionFromParagraph`).
 */
export const VIDEO_DO_MES_DESCRIPTION_MAX_CHARS = 280;

/** Até quantas frases a descrição derivada do D1 leva (a issue pede 1 a 3). */
const DESCRIPTION_MAX_SENTENCES = 3;

export interface VideoDoMes {
  title: string;
  url: string;
  /**
   * Descrição de 1 a 3 frases, até `VIDEO_DO_MES_DESCRIPTION_MAX_CHARS`
   * caracteres, salvo 1ª frase mais longa (entra inteira); ausente, a seção
   * sai só com o título linkado.
   */
  description?: string;
}

/** Pure: título sem colchetes, que quebrariam o link markdown. */
function cleanTitle(title: string): string {
  return title.replace(/[[\]]/g, "").trim();
}

/**
 * Pure: descrição do vídeo a partir do 1º parágrafo do D1 que ele comenta.
 * Tira links e ênfase markdown (o link da seção é o do título, como na
 * Stack), junta as linhas e fica com as frases inteiras que cabem no teto, no
 * máximo 3. A 1ª frase entra mesmo acima do teto: frase cortada no meio é
 * pior que uma descrição longa, e o editor revê no gate.
 *
 * Fim de frase é `.`/`!`/`?` (com aspas ou parêntese de fecho opcionais)
 * seguido de espaço: ponto sem espaço depois ("GPT-5.5", "12.000",
 * "diar.ia.br") nunca separa, e ponto de abreviação comum ("Sr.", "Dr.",
 * "U.S.") também não. Antes da #14716 um casamento por regex PULAVA o trecho
 * antes de um ponto sem espaço e a descrição perdia o começo. Rede de
 * segurança: a descrição é sempre prefixo do parágrafo sem markdown; se não
 * for, sai vazia (o editor escreve no gate) e `warn` recebe o motivo.
 */
export function videoDoMesDescriptionFromParagraph(
  paragraph: string,
  warn: (m: string) => void = (m) => console.error(m),
): string {
  const plain = paragraph
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|__|`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  const sentences: string[] = [];
  for (const piece of plain.split(/(?<=[.!?]["”’)]*)\s+/)) {
    const prev = sentences.length - 1;
    if (prev >= 0 && ABBREVIATION_END_RE.test(sentences[prev])) sentences[prev] += ` ${piece}`;
    else sentences.push(piece);
  }
  let out = "";
  let count = 0;
  for (const raw of sentences) {
    const s = raw.trim();
    if (!s) continue;
    const next = out ? `${out} ${s}` : s;
    if (count > 0 && next.length > VIDEO_DO_MES_DESCRIPTION_MAX_CHARS) break;
    out = next;
    count++;
    if (count >= DESCRIPTION_MAX_SENTENCES) break;
  }
  if (!plain.startsWith(out)) {
    warn(`[video-do-mes] aviso: descrição derivada não é prefixo do 1º parágrafo do D1 — seção sai sem descrição; escrever no gate da Etapa 4`);
    return "";
  }
  return out;
}

/**
 * Frase que termina numa abreviação comum não fecha: "Sr. Altman", "Dr. Silva",
 * "U.S. Army". Lista curta de propósito (falso positivo só junta 2 frases).
 */
const ABBREVIATION_END_RE = /(?:^|\s)(?:Sr|Sra|Srs|Sras|Dr|Dra|Drs|Prof|Profa|Pres|Gov|Sen|Dep|Min|Gen|Cel|St|Mr|Mrs|Ms|Jr|Inc|Ltd|Co|vs|p\.ex|U\.S|U\.K|E\.U\.A)\.$/;

/** Linha do título linkado de um destaque (`**[Título](url)**`). */
const LINKED_TITLE_RE = /^\*\*\[[^\]]+\]\(/;

/**
 * Pure: 1º parágrafo de corpo do D1 num `02-reviewed.md` (o que vem depois da
 * linha do título linkado), ou null. Nunca atravessa para outra seção: o D1
 * sem título linkado, ou sem parágrafo antes do rótulo seguinte (`**DESTAQUE
 * 2`, qualquer `isSectionLabel`), dá null. Parágrafo que só COMEÇA com negrito
 * (`**OpenAI** lançou…`) é corpo, não fim.
 */
export function d1FirstParagraph(reviewedMd: string): string | null {
  const lines = reviewedMd.replace(/\r\n/g, "\n").split("\n");
  const d1 = lines.findIndex((l) => /^\*\*DESTAQUE\s+1\b/.test(l.trim()));
  if (d1 < 0) return null;
  let titleIdx = -1;
  for (let i = d1 + 1; i < lines.length; i++) {
    if (isSectionLabel(lines[i])) return null;
    if (LINKED_TITLE_RE.test(lines[i].trim())) {
      titleIdx = i;
      break;
    }
  }
  if (titleIdx < 0) return null;
  const para: string[] = [];
  for (let i = titleIdx + 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) {
      if (para.length > 0) break;
      continue;
    }
    if (t === "---" || isSectionLabel(t) || LINKED_TITLE_RE.test(t) || /^(?:\*\*)?Por que isso importa/i.test(t)) break;
    para.push(t);
  }
  return para.length > 0 ? para.join(" ") : null;
}

/** Pure: o bloco da seção (Markdown), sem linha em branco no fim. */
export function videoDoMesSection(video: VideoDoMes): string {
  const parts = [VIDEO_DO_MES_SECTION_LABEL, `[${cleanTitle(video.title)}](${video.url})`];
  const description = video.description?.trim();
  if (description) parts.push(description);
  return parts.join("\n\n");
}

export type InsertVideoDoMesResult =
  /** `legacy-dropped`: a seção já trazia este vídeo; só a linha antiga do PARA ENCERRAR saiu. */
  | { changed: true; draft: string; action: "inserted" | "replaced" | "legacy-dropped" }
  | { changed: false; draft: string; reason: string };

/** Motivo de `changed: false` quando o draft não tem onde receber a seção (a CLI loga como aviso). */
export const NO_D1_REASON = "draft sem **DESTAQUE 1**: não sei onde pôr a seção";

const SECTION_LABEL_RE = /^\**\s*V[ÍI]DEO\s+DO\s+M[ÊE]S\s*\**$/i;
const D1_LABEL_RE = /^\*\*\\?\[?DESTAQUE\s+1\b/;

/** Pure: tira a linha legada do PARA ENCERRAR (e a linha em branco que a seguia). */
function dropLegacyLine(lines: string[]): { lines: string[]; dropped: boolean } {
  const idx = lines.findIndex((l) => l.trim().startsWith(VIDEO_DO_MES_LEAD));
  if (idx < 0) return { lines, dropped: false };
  const out = [...lines];
  const extra = idx + 1 < out.length && !out[idx + 1].trim() ? 2 : 1;
  out.splice(idx, extra);
  return { lines: out, dropped: true };
}

/**
 * Pure: insere a seção do vídeo do mês antes do `**DESTAQUE 1` (seguida do
 * `---` que separa as seções no template), ou troca a seção existente quando
 * o vídeo mudou. Remove a linha legada do PARA ENCERRAR, se houver.
 */
export function insertVideoDoMesSection(draft: string, video: VideoDoMes): InsertVideoDoMesResult {
  const eol = draft.includes("\r\n") ? "\r\n" : "\n";
  const { lines, dropped } = dropLegacyLine(draft.replace(/\r\n/g, "\n").split("\n"));
  const join = (ls: string[]) => ls.join("\n").replace(/\n/g, eol);
  const section = videoDoMesSection(video).split("\n");

  const existing = lines.findIndex((l) => SECTION_LABEL_RE.test(l.trim()));
  if (existing >= 0) {
    let end = lines.length;
    for (let i = existing + 1; i < lines.length; i++) {
      if (lines[i].trim() === "---" || isSectionLabel(lines[i])) {
        end = i;
        break;
      }
    }
    const current = lines.slice(existing, end).join("\n");
    if (current.includes(`](${video.url})`)) {
      return dropped
        ? { changed: true, draft: join(lines), action: "legacy-dropped" }
        : { changed: false, draft, reason: "o draft já traz este vídeo do mês" };
    }
    const next = [...lines.slice(0, existing), ...section, "", ...lines.slice(end)];
    return { changed: true, draft: join(next), action: "replaced" };
  }

  const d1 = lines.findIndex((l) => D1_LABEL_RE.test(l.trim()));
  if (d1 < 0) return { changed: false, draft, reason: NO_D1_REASON };
  const next = [...lines.slice(0, d1), ...section, "", "---", "", ...lines.slice(d1)];
  return { changed: true, draft: join(next), action: "inserted" };
}
