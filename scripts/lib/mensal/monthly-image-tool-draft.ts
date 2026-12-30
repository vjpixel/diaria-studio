/**
 * monthly-image-tool-draft.ts (#14723)
 *
 * O parágrafo de ferramentas do PARA ENCERRAR do mensal vem do snippet
 * compartilhado `data/snippets/encerramento-social-apoio.md`, com o nome da
 * ferramenta de imagem fixo ("Gemini para criar imagens"). O render já
 * corrigia a SAÍDA (`applyMonthlyImageToolToCredits`, #10826), mas o
 * `draft.md` que o editor revisa no gate da Etapa 4 (e o Doc do Drive)
 * continuava dizendo "Gemini" com as imagens saindo do ChatGPT.
 *
 * Este miolo aplica ao próprio draft o MESMO ajuste do render
 * (`applyImageToolToCredits`, `shared/image-tool-name.ts`), restrito à seção
 * `PARA ENCERRAR`/`ENCERRAMENTO`: uma notícia de destaque que cite "Gemini
 * para criar imagens" como fato nunca é tocada. Idempotente.
 *
 * #17928: o mesmo snippet pode trazer `{{EDITION_TOOL}}`. O mensal sabe quem o
 * gerou pelo mesmo sinal da diária (`DIARIA_EDITION_BACKEND` no processo deste
 * passo). O nome por extenso ("Claude Code para automatizar") só é trocado
 * quando o sinal diz agy: sem sinal, a rodada da Etapa 4 não apaga o
 * "Antigravity" que a Etapa 2 tenha gravado.
 */

import { applyEditionToolToCredits, editionToolName, EDITION_TOOL_PLACEHOLDER } from "../shared/edition-tool-name.ts";
import { applyImageToolToCredits } from "../shared/image-tool-name.ts";
import { classifySection, isSectionLabel, normalizeLabel } from "./monthly-render.ts";

export interface ImageToolDraftResult {
  draft: string;
  changed: boolean;
  /** Linhas do PARA ENCERRAR alteradas (0 quando `changed` é false). */
  linesChanged: number;
  /** false quando o draft não tem seção PARA ENCERRAR/ENCERRAMENTO. */
  hasEncerramento: boolean;
}

/**
 * Troca o nome da ferramenta antes de " para criar imagens" (e o marcador
 * `{{IMAGE_TOOL}}`) pelo nome do `generator` e resolve `{{EDITION_TOOL}}`
 * pelo `env`, só dentro da seção de encerramento. Preserva quebras de linha (inclusive `\r\n`) e o resto do
 * draft byte a byte.
 */
export function applyImageToolToMonthlyDraft(
  draft: string,
  generator: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ImageToolDraftResult {
  const tool = editionToolName(env);
  // `editionToolName({})` é o default (sem sinal): só o marcador é resolvido.
  const applyEditionTool = (text: string) =>
    tool === editionToolName({})
      ? text.split(EDITION_TOOL_PLACEHOLDER).join(tool)
      : applyEditionToolToCredits(text, tool);
  const lines = draft.split("\n");
  let inEncerramento = false;
  let hasEncerramento = false;
  let linesChanged = 0;
  const out = lines.map((line) => {
    // `isSectionLabel` não tolera o `\r` de um draft CRLF; o label é testado
    // sem ele e a linha devolvida mantém o terminador original.
    const bare = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (isSectionLabel(bare)) {
      inEncerramento = classifySection(normalizeLabel(bare)).kind === "encerramento";
      if (inEncerramento) hasEncerramento = true;
      return line;
    }
    if (!inEncerramento) return line;
    const next = applyEditionTool(applyImageToolToCredits(line, generator));
    if (next !== line) linesChanged++;
    return next;
  });
  return { draft: out.join("\n"), changed: linesChanged > 0, linesChanged, hasEncerramento };
}
