/**
 * monthly-image-tool-draft.ts (#14723)
 *
 * O parágrafo de ferramentas do PARA ENCERRAR do mensal vem do snippet
 * compartilhado `data/snippets/encerramento-social-apoio.md`, com o nome da
 * ferramenta de imagem fixo ("Gemini para criar imagens"). Este miolo alinha o
 * próprio `draft.md` ao gerador real (#10826), antes do gate da Etapa 4, só na
 * seção `PARA ENCERRAR`/`ENCERRAMENTO`: uma notícia de destaque que cite
 * "Gemini para criar imagens" como fato nunca é tocada. Idempotente. O render
 * não troca nome (#17957): o que está no draft é o que o leitor recebe.
 *
 * #17957: o passo roda de novo depois da revisão. Para não desfazer a edição do
 * editor, a 1ª rodada devolve em `generated` o que escreveu (a palavra anterior
 * + o nome, ex.: "resumos, ChatGPT"); nas seguintes (`previous` presente) só
 * realinha o que ainda está igual a isso. "Codex e Gemini" não bate e fica.
 *
 * #17964: `previous` ausente também é o caso do draft reescrito (`--fresh` no
 * CLI), e `recordMonthlyImageCredits` atualiza o registro depois do
 * humanizador e da Clarice, sem tocar o draft.
 *
 * #17928: o mesmo snippet pode trazer `{{EDITION_TOOL}}`. O mensal sabe quem o
 * gerou pelo mesmo sinal da diária (`DIARIA_EDITION_BACKEND` no processo deste
 * passo). O nome por extenso ("Claude Code para automatizar") só é trocado na
 * 1ª rodada e quando o sinal diz agy.
 */

import { applyEditionToolToCredits, editionToolName, EDITION_TOOL_PLACEHOLDER } from "../shared/edition-tool-name.ts";
import { imageToolName, IMAGE_TOOL_PLACEHOLDER, TOOL_BEFORE_PURPOSE_RE } from "../shared/image-tool-name.ts";
import { classifySection, isSectionLabel, normalizeLabel } from "./monthly-render.ts";

export interface ImageToolDraftResult {
  draft: string;
  changed: boolean;
  /** Linhas do PARA ENCERRAR alteradas (0 quando `changed` é false). */
  linesChanged: number;
  /** false quando o draft não tem seção PARA ENCERRAR/ENCERRAMENTO. */
  hasEncerramento: boolean;
  /** Trechos gerados por este passo, para a próxima rodada receber em `previous`. */
  generated: string[];
  /** Nomes mantidos por terem sido editados, apesar de divergirem do gerador. */
  preserved: string[];
}

/** Palavra anterior ao nome + nome: distingue "resumos, Gemini" de "e Gemini". */
function creditKey(before: string, tool: string): string {
  return `${before.trimEnd().split(/\s+/).pop() ?? ""} ${tool}`;
}

/**
 * Troca o nome da ferramenta antes de " para criar imagens" (e o marcador
 * `{{IMAGE_TOOL}}`) pelo nome do `generator` e resolve `{{EDITION_TOOL}}`
 * pelo `env`, só dentro da seção de encerramento. `previous` ausente = 1ª
 * rodada (texto recém-gerado); presente = só marcador e trecho intocado.
 * Preserva quebras de linha (inclusive `\r\n`) e o resto do draft byte a byte.
 */
export function applyImageToolToMonthlyDraft(
  draft: string,
  generator: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  previous?: readonly string[],
): ImageToolDraftResult {
  const tool = editionToolName(env);
  const name = imageToolName(generator);
  const generated = new Set<string>();
  const preserved: string[] = [];
  // `editionToolName({})` é o default (sem sinal): só o marcador é resolvido.
  const applyEditionTool = (text: string) =>
    previous !== undefined || tool === editionToolName({})
      ? text.split(EDITION_TOOL_PLACEHOLDER).join(tool)
      : applyEditionToolToCredits(text, tool);
  const applyImageTool = (text: string) => {
    const [head, ...rest] = text.split(IMAGE_TOOL_PLACEHOLDER);
    const fromMarker = new Set<string>();
    const filled = rest.reduce((acc, part) => {
      fromMarker.add(creditKey(acc, name));
      return acc + name + part;
    }, head);
    return filled.replace(TOOL_BEFORE_PURPOSE_RE, (m, pre: string, found: string, offset: number) => {
      const before = filled.slice(0, offset + pre.length);
      const key = creditKey(before, found);
      if (previous !== undefined && !previous.includes(key) && !fromMarker.has(key)) {
        if (found !== name) preserved.push(key);
        return m;
      }
      generated.add(creditKey(before, name));
      return `${pre}${name}`;
    });
  };
  const walked = mapEncerramentoLines(draft, (line) => applyEditionTool(applyImageTool(line)));
  const { hasEncerramento, linesChanged } = walked;
  return {
    draft: walked.draft,
    changed: linesChanged > 0,
    linesChanged,
    hasEncerramento,
    // Nada gerado nesta rodada: mantém o registro anterior.
    generated: generated.size > 0 ? [...generated] : [...(previous ?? [])],
    preserved,
  };
}

/** Aplica `fn` só às linhas do PARA ENCERRAR/ENCERRAMENTO. */
function mapEncerramentoLines(draft: string, fn: (line: string) => string) {
  let inEncerramento = false;
  let hasEncerramento = false;
  let linesChanged = 0;
  const out = draft.split("\n").map((line) => {
    // `isSectionLabel` não tolera o `\r` de um draft CRLF; o label é testado
    // sem ele e a linha devolvida mantém o terminador original.
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (isSectionLabel(bare)) {
      inEncerramento = classifySection(normalizeLabel(bare)).kind === "encerramento";
      if (inEncerramento) hasEncerramento = true;
      return line;
    }
    if (!inEncerramento) return line;
    const next = fn(line);
    if (next !== line) linesChanged++;
    return next;
  });
  return { draft: out.join("\n"), hasEncerramento, linesChanged };
}

/**
 * #17964: registro novo depois que o humanizador/Clarice mexeram no texto em
 * volta do nome. Só adota o trecho cujo nome de ferramenta já está em
 * `previous` (nome diferente é edição de alguém e não entra); sem nenhum,
 * devolve `previous`. Nunca altera o draft.
 */
export function recordMonthlyImageCredits(draft: string, previous: readonly string[]): string[] {
  const tools = new Set(previous.map((key) => key.slice(key.indexOf(" ") + 1)));
  const found = new Set<string>();
  mapEncerramentoLines(draft, (line) => {
    for (const m of line.matchAll(TOOL_BEFORE_PURPOSE_RE)) {
      if (tools.has(m[2])) found.add(creditKey(line.slice(0, m.index + m[1].length), m[2]));
    }
    return line;
  });
  return found.size > 0 ? [...found] : [...previous];
}
