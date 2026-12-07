/**
 * lint-checks/use-melhor-tempo.ts (#2372, invertido no #14718)
 *
 * Até o #14718 este check EXIGIA a estimativa de tempo ("(N min)") no fim da
 * descrição de cada item do USE MELHOR. Pedido do editor (03/12/2026, edição
 * 261204): o tempo não aparece mais. O check agora acusa o item que AINDA
 * mostra tempo, e `stripUseMelhorTempo` é o que a pipeline usa pra tirá-lo
 * (stitch, writer-pool, move/add-pool-item).
 *
 * Formatos reconhecidos (os mesmos que a pipeline já escreveu em produção):
 *   - parênteses: `(15 min)`, `(~30 min)`, `(2 min de leitura)`
 *   - em/en dash: `— 5 min`, `– 8 min de leitura`
 *   - tilde solto: `~10 min`
 * Duração que é conteúdo ("aulas de ~10 min", "5 min cada") não é estimativa
 * e nem o check nem o strip mexem nela (#14822, `hasUseMelhorTempoEstimate`).
 *
 * Exposto via CLI `--check use-melhor-sem-tempo` (exit 1 quando algum item
 * ainda mostra o tempo; `--check use-melhor-tempo` segue como alias) e pelo
 * invariante `use-melhor-sem-tempo` do Stage 4 (warning). O nome antigo
 * (`use-melhor-tempo`, `checkUseMelhorTempo`) dizia o contrário do que o check
 * faz desde o #14718; renomeado no #14777, com alias pros chamadores antigos.
 *
 * Formatos de item suportados: link + descrição na mesma linha (canônico) e o
 * legado de 2 linhas (link numa linha, descrição na seguinte). A seção acaba
 * em `---` ou no próximo header de seção (#2396).
 */

import { sectionHeaderRegex, ALL_SECTION_NAMES_PATTERN } from "../section-naming.ts";
import { INLINE_LINK_ONLY_RE } from "./section-item-format.ts";

/** Regex que casa o header da seção USE MELHOR (com ou sem emoji, com ou sem bold). */
const USE_MELHOR_HEADER_RE = sectionHeaderRegex(String.raw`USE\s+MELHOR`, {
  capture: "none",
  flags: "u",
});

/**
 * Regex que casa QUALQUER header de seção (LANÇAMENTOS, RADAR, VÍDEOS, etc.).
 * Usado para encerrar o scan da seção USE MELHOR ao bater no próximo header,
 * mesmo quando o `---` separador está ausente (input malformado).
 *
 * Substitui o guard removido `t.startsWith("**") && !INLINE_LINK_ONLY_RE` que
 * encerrava em QUALQUER linha bold — esse guard tinha FP em descrições com
 * bold-leading (`**OpenAI** lança...`). Este só casa nomes de seção canônicos,
 * então não confunde uma descrição bold com um header (#2396 finding section-bleed).
 */
const ANY_SECTION_HEADER_RE = sectionHeaderRegex(ALL_SECTION_NAMES_PATTERN, {
  capture: "none",
  flags: "u",
});

/**
 * Padrão de estimativa de tempo. Aceita os formatos usados em produção real
 * (validado em 260615–260619):
 *   - `(15 min)` — parênteses, formato canônico documentado em writer.md:106
 *   - `(~15 min)` — parênteses com tilde aproximado (260616)
 *   - `— 5 min` / `– 8 min de leitura` — em/en dash, atalho aprovado 260612
 *   - `~10 min` / `~40 min` inline — tilde sem parênteses (260617, 260618)
 *
 * Casa: "(15 min)", "(~30 min)", "— 5 min", "– 8 min de leitura", "—5min",
 *        "(2 min de leitura)", "~10 min", "~40 min"
 * Não casa: "- 5 min" (hyphen sem parênteses), descrição sem estimativa, "(min)" sem número,
 *            "Módulos curtos, no seu ritmo." (sem nenhuma estimativa).
 */
export const USE_MELHOR_TEMPO_RE =
  /(\(\s*~?\s*\d+\s*min\b|[–—]\s*~?\s*\d+\s*min\b|~\s*\d+\s*min\b)/;

/**
 * Sub-pattern de URL que tolera UM nível de parênteses balanceados no path —
 * ex: `https://en.wikipedia.org/wiki/GPT-4_(model)`. Sem isso, `[^\s)]+` para
 * no primeiro `)` e a linha inteira falha o match → item silenciosamente
 * pulado (mesma classe de no-op de #2396). URLs de Wikipedia/MDN com `(...)`
 * no slug são comuns na curadoria de USE MELHOR.
 */
const URL_WITH_BALANCED_PARENS = String.raw`https?:\/\/[^\s)]*(?:\([^\s)]*\)[^\s)]*)*`;

/**
 * Formato CANÔNICO de produção (#2396): link **bold** seguido de descrição inline
 * na mesma linha. Ex: `**[Título](URL)** Descrição... (5 min)`
 *
 * Casa: `**[Foo](https://x.com)** Desc...`
 * Não casa: `**[Foo](https://x.com)**` (sem texto após — isso é INLINE_LINK_ONLY_RE)
 *
 * Grupo de captura 1: texto da descrição (tudo após o link bold).
 */
const INLINE_LINK_WITH_DESC_RE = new RegExp(
  String.raw`^\s*\*{0,2}\s*\[[^\]]+\]\(${URL_WITH_BALANCED_PARENS}\)\*{0,2}\s+(\S.*)$`,
);

/**
 * #14777: URL de link markdown que consome os parênteses do path como par
 * (`..._(model)`) antes de aceitar um `(` solto. Diferente de
 * `URL_WITH_BALANCED_PARENS`, cujo `[^\s)]*` engole o `(` e para no 1º `)`:
 * lá o `\s+` que vem depois força o backtrack, mas numa regex que aceita
 * qualquer resto (`(.*)`) a URL sai cortada no `)` de dentro.
 */
export const MD_LINK_URL_PATTERN = String.raw`https?:\/\/(?:[^\s()]|\([^\s()]*\)|\()*`;

/**
 * #14777: separa a linha de item em `[link]` + resto. O `\]\([^)]*\)` que o
 * `move-pool-item.ts` usava parava no 1º `)` da URL e deixava a cauda dela no
 * "resto", onde o strip do tempo podia comê-la (URL com `(5min)` no path).
 */
const INLINE_LINK_PREFIX_RE = new RegExp(String.raw`^(.*?\]\(${MD_LINK_URL_PATTERN}\)\**)(.*)$`);

/**
 * Pure (#14777): `{ link, rest }` da 1ª linha de um item (`**[T](URL)** desc`),
 * com a URL inteira em `link` mesmo quando ela tem parênteses no path. `null`
 * quando a linha não começa por um link markdown com URL http(s).
 */
export function splitInlineLinkLine(line: string): { link: string; rest: string } | null {
  const m = INLINE_LINK_PREFIX_RE.exec(line);
  return m ? { link: m[1], rest: m[2] } : null;
}

export interface UseMelhorTempoError {
  /** Item que AINDA mostra estimativa de tempo (#14718). Número sequencial do item na seção (1-based). */
  item: number;
  /** Número de linha do item (título ou linha combinada), 1-based. */
  titleLine: number;
  /** Linha de descrição (1-based), ou -1 se não encontrada (formato 2-linhas). */
  descLine: number;
  /** Trecho da linha de descrição (até 80 chars), ou "(sem descrição)". */
  excerpt: string;
}

export interface UseMelhorTempoReport {
  ok: boolean;
  errors: UseMelhorTempoError[];
  /** Total de itens USE MELHOR verificados. */
  checked: number;
}

/** Qualificador opcional da estimativa: "de leitura", "de vídeo", "de execução", "de prática". */
const TEMPO_QUALIFIER = String.raw`(?:\s+de\s+(?:leitura|v[ií]deo|execu[cç][aã]o|pr[aá]tica))?`;

/**
 * Preposição/artigo que, logo antes de um `~N min`, faz da duração um
 * complemento da frase ("aulas de ~10 min", "caiu para ~2 min", "em ~5 min
 * você configura"), não uma estimativa de tempo de leitura (#14822).
 */
const TEMPO_CONTENT_PREPOSITION = String.raw`(?:de|do|da|dos|das|para|pra|em|no|na|nos|nas|por|até|a|ao|aos|com|sem|entre|após|cerca|uns|umas)`;

/** "N min cada" é duração de conteúdo (aula, etapa, vídeo), nunca estimativa (#14822). */
const NOT_CADA = String.raw`(?!\s+cada\b)`;

/**
 * Estimativa de tempo (#14718, restrita no #14822). Até o #14822 o strip
 * apagava QUALQUER `~N min`/`(N min ...)`/`— N min`, e a duração que era
 * conteúdo saía mutilada ("Curso com aulas de ~10 min sobre prompts." virava
 * "Curso com aulas de sobre prompts."). Agora a duração fica quando:
 *   - vem seguida de "cada" (`— 5 min cada`, `(15 min cada)`), em qualquer forma;
 *   - na forma de tilde solto, vem logo depois de preposição/artigo
 *     (`aulas de ~10 min`, `caiu para ~2 min`).
 * O resto segue sendo estimativa e sai: `(15 min)`, `(2 min de leitura)`,
 * `— 5 min`, `Guia rápido ~3 min, com exemplos`, `Casual, ~10 min.`.
 * Captura o espaço antes do marcador pra não deixar espaço duplo.
 */
const USE_MELHOR_TEMPO_STRIP_SOURCE = [
  String.raw`\s*\(\s*~?\s*\d+\s*min\b(?![^)]*\bcada\b)[^)]*\)`,
  String.raw`\s*[–—]\s*~?\s*\d+\s*min\b${TEMPO_QUALIFIER}${NOT_CADA}`,
  String.raw`\s*(?<!(?:^|[^\p{L}])${TEMPO_CONTENT_PREPOSITION}\s+)~\s*\d+\s*min\b${TEMPO_QUALIFIER}${NOT_CADA}`,
].join("|");
const USE_MELHOR_TEMPO_STRIP_RE = new RegExp(USE_MELHOR_TEMPO_STRIP_SOURCE, "giu");
const USE_MELHOR_TEMPO_ESTIMATE_RE = new RegExp(USE_MELHOR_TEMPO_STRIP_SOURCE, "iu");

/**
 * Pure (#14822): a descrição traz uma estimativa de tempo que o
 * `stripUseMelhorTempo` tiraria. Duração que é conteúdo ("aulas de ~10 min
 * sobre prompts") não conta.
 */
export function hasUseMelhorTempoEstimate(text: string): boolean {
  return USE_MELHOR_TEMPO_ESTIMATE_RE.test(text);
}

/**
 * Pure (#14718, #14822): tira de uma descrição do USE MELHOR a estimativa de
 * tempo ("(30 min)", "— 5 min de leitura", "Guia ~10 min"). Duração que é
 * conteúdo ("aulas de ~10 min", "5 min cada") fica intacta, assim como texto
 * sem tempo.
 */
export function stripUseMelhorTempo(text: string): string {
  if (!hasUseMelhorTempoEstimate(text)) return text;
  return text
    .replace(USE_MELHOR_TEMPO_STRIP_RE, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([.,;:!?])/g, "$1")
    .replace(/,(?=[.;!?])/g, "")
    .replace(/^\s*[.,;:]\s*/, "")
    .trimEnd();
}

/**
 * #14718 (antes #2372/#2396): acusa cada item da seção USE MELHOR cuja
 * descrição AINDA traz estimativa de tempo. Item sem descrição não é
 * problema deste check (`secondary-items-have-summary` cuida disso).
 */
export function checkUseMelhorSemTempo(md: string): UseMelhorTempoReport {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const errors: UseMelhorTempoError[] = [];
  let inUseMelhor = false;
  let itemNum = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const t = raw.trim();

    if (USE_MELHOR_HEADER_RE.test(t)) {
      inUseMelhor = true;
      itemNum = 0;
      continue;
    }
    if (!inUseMelhor) continue;
    // Fim da seção: `---` OU próximo header de seção (#2396, section-bleed).
    if (t === "---" || ANY_SECTION_HEADER_RE.test(t)) {
      inUseMelhor = false;
      continue;
    }

    // Formato canônico: link + descrição na mesma linha.
    const inlineMatch = INLINE_LINK_WITH_DESC_RE.exec(raw);
    if (inlineMatch) {
      itemNum++;
      const desc = inlineMatch[1];
      if (hasUseMelhorTempoEstimate(desc)) {
        errors.push({ item: itemNum, titleLine: i + 1, descLine: i + 1, excerpt: desc.slice(0, 80) });
      }
      continue;
    }

    // Formato legado de 2 linhas: descrição na próxima linha não-vazia.
    if (INLINE_LINK_ONLY_RE.test(raw)) {
      itemNum++;
      let j = i + 1;
      while (j < lines.length && lines[j].trim() === "") j++;
      if (j >= lines.length) continue;
      const descLine = lines[j];
      const next = descLine.trim();
      if (
        INLINE_LINK_ONLY_RE.test(descLine) ||
        INLINE_LINK_WITH_DESC_RE.test(descLine) ||
        next === "---" ||
        ANY_SECTION_HEADER_RE.test(next)
      ) {
        continue;
      }
      if (hasUseMelhorTempoEstimate(descLine)) {
        errors.push({ item: itemNum, titleLine: i + 1, descLine: j + 1, excerpt: next.slice(0, 80) });
      }
    }
  }

  return { ok: errors.length === 0, errors, checked: itemNum };
}
