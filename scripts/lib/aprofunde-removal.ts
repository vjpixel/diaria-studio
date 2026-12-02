/**
 * Rede de segurança do bloco "Aprofunde:" aposentado (#14529, #14607).
 *
 * O prompt dos writers já proíbe o bloco; esta remoção só pega o que escapar.
 * Roda sobre os drafts por destaque (`stitch-newsletter.ts`) e sobre o draft
 * devolvido pelo `swap-destaque.ts --restore` (backup de antes da mudança).
 * No swap/promoção do gate 4, o draft do `writer-destaque` é colado à mão no
 * `02-reviewed.md`: o `next_steps` desses scripts manda passar
 * `scripts/strip-aprofunde.ts --file` no draft antes, e o invariante
 * `reviewed-no-aprofunde-block` do Stage 4 barra o bloco que escapar (#14657).
 * Nunca roda sobre o `02-reviewed.md`.
 *
 * Cabeçalho: linha que começa com `Aprofunde:` (ou `**Aprofunde:**`,
 * `**Aprofunde**:`), sem diferenciar maiúsculas, e que termina ali ou segue
 * com um link/URL (`Aprofunde: [x](url)`). Linha de prosa que só começa com a
 * palavra (`Aprofunde: o texto segue.`) não é cabeçalho e fica (#14607 item 4).
 *
 * Itens: depois do cabeçalho, toda linha em branco ou com link markdown/URL
 * crua sai, seja qual for o marcador (`*`, `-`, `1.`, `•`, `**[A](url)**`,
 * nenhum), porque é o link que não pode vazar para o "Por que isso importa"
 * (#14607 item 1). O bloco termina na 1ª linha com texto e sem link, ou num
 * delimitador de seção (`---`, `**DESTAQUE`, `Saiba mais:`, `Por que isso
 * importa:`), que fica.
 */

const HEADER_RE = /^[ \t]*(?:\*\*)?Aprofunde(?::\*\*|\*\*:|:)[ \t]*(.*?)[ \t]*\r?\n?$/i;
/** Resto do cabeçalho que ainda é fonte: link/URL logo no início, após marcador opcional. */
const LINK_START_RE = /^(?:[*\-•][ \t]+|\d+[.)][ \t]+)?(?:\*\*)?(?:\[[^\]\n]*\]\(|https?:\/\/|www\.)/i;
const HAS_LINK_RE = /\[[^\]\n]*\]\(|https?:\/\/|www\./i;
const STOP_RE = /^[ \t]*(?:-{3,}[ \t]*$|\*\*DESTAQUE\b|DESTAQUE\s+\d|(?:\*\*)?Saiba mais:|(?:\*\*)?Por que isso importa:)/i;

export interface AprofundeRemoval {
  text: string;
  /** Quantos blocos "Aprofunde:" foram removidos. */
  removed: number;
}

function isHeader(line: string): boolean {
  const m = HEADER_RE.exec(line);
  if (!m) return false;
  const rest = m[1] ?? "";
  return rest === "" || LINK_START_RE.test(rest);
}

/** Remove os blocos "Aprofunde:" e conta quantos saíram. Preserva os terminadores de linha (LF/CRLF). */
export function removeAprofundeBlocksCounted(md: string): AprofundeRemoval {
  // Segmentos com o terminador de linha incluso, para devolver o texto byte a byte.
  const lines = md.split(/(?<=\n)/);
  const out: string[] = [];
  let removed = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!isHeader(line)) {
      out.push(line);
      i++;
      continue;
    }
    removed++;
    i++;
    while (i < lines.length) {
      const next = lines[i];
      if (next.trim() === "") {
        i++;
        continue;
      }
      if (STOP_RE.test(next) || isHeader(next) || !HAS_LINK_RE.test(next)) break;
      i++;
    }
  }
  return { text: out.join(""), removed };
}

export function removeAprofundeBlocks(md: string): string {
  return removeAprofundeBlocksCounted(md).text;
}

/**
 * Sufixo do passo "writer-destaque" no `next_steps` de swap/promoção do gate 4
 * (#14657): o draft é colado à mão no `02-reviewed.md`, sem o stitch da
 * Etapa 2, então a limpeza do bloco aposentado vem antes da integração. @pure
 */
export function stripAprofundeHint(editionDir: string, position: number): string {
  const dir = editionDir.replace(/\/+$/, "");
  return ` — antes de integrar, tirar o bloco "Aprofunde:" aposentado (#14529): npx tsx scripts/strip-aprofunde.ts --file ${dir}/_internal/02-d${position}-draft.md (#14657)`;
}

/**
 * Linhas (1-based) dos cabeçalhos "Aprofunde:" que `removeAprofundeBlocks`
 * removeria. Mesmo critério de cabeçalho: prosa que só começa com a palavra
 * não conta. Usado pelo invariante `reviewed-no-aprofunde-block` (#14657). @pure
 */
export function findAprofundeHeaderLines(md: string): number[] {
  const out: number[] = [];
  const lines = md.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (isHeader(lines[i])) out.push(i + 1);
  }
  return out;
}
