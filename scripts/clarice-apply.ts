/**
 * clarice-apply.ts (#212)
 *
 * Aplica sugestões do Clarice MCP (`mcp__clarice__correct_text`) a um texto
 * de forma segura. Clarice retorna sugestões `{ from, to, rule, explanation }`
 * sem offset/posição — aplicar mecanicamente via `text.replace(from, to)` é
 * arriscado quando `from` é uma palavra comum que aparece múltiplas vezes
 * (ex: "mais", "e", "a"): pode corromper pontos errados.
 *
 * Estratégia conservadora:
 * - Conta ocorrências de `from` no texto atual.
 * - count === 1: aplica. Substituição é determinística.
 * - count > 1: SKIP — surface no gate humano pra review manual.
 * - count === 0: SKIP — `from` não está no texto (sugestão stale ou
 *   já aplicada por suggestion anterior).
 *
 * Uso (CLI):
 *   npx tsx scripts/clarice-apply.ts \
 *     --text-file <path-do-md> \
 *     --suggestions <path-do-json-com-sugestoes> \
 *     --out <path-de-saida> \
 *     [--report <path-do-json-de-relatorio>]
 *
 * Input do JSON de sugestões (formato emitido pelo Clarice MCP):
 *   [{ "from": "manter", "to": "manter a", "rule": "...", "explanation": "..." }, ...]
 *
 * Notas:
 * - Substituições com `to: ""` (remoção) podem deixar whitespace duplo no texto resultante
 *   (ex: "Mais e mais" → " e mais"). Editor revisa no gate; helper não normaliza pra
 *   preservar idempotência das sugestões (#221).
 * - Salvar o JSON de sugestões antes de chamar este script via `Write` tool com
 *   `JSON.stringify(suggestions, null, 2)` — formato que JSON.parse espera (#222).
 *
 * Output:
 *   - Arquivo em --out com texto patched (substituições aplicadas)
 *   - JSON de relatório em --report (ou stderr se omitido):
 *     {
 *       "applied": 5,
 *       "skipped": 2,
 *       "applied_details": [...],
 *       "skipped_details": [{ from, to, reason, count, sample? }, ...]
 *     }
 *
 * Exit codes:
 *   0  Success (com ou sem skips — skips não são erro, são para review humano)
 *   1  Args inválidos
 *   2  Erro de I/O (text-file ou suggestions não lidos)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { classifyClariceNoise, classifyClariceMarkupRemoval, restoreClariceMarkup, type ClariceNoiseReason, type ClariceMarkupReason } from "./lib/diaria/clarice-suggestion-guard.ts";
import { countOccurrences } from "./lib/diaria/clarice-chunk.ts";
refuseDryRunEntrypoint(import.meta.url, "clarice-apply.ts"); // #17821

export interface ClariceSuggestion {
  from: string;
  to: string;
  rule?: string;
  explanation?: string;
}

export interface SkippedSuggestion extends ClariceSuggestion {
  reason: "ambiguous" | "not_found" | "empty_from" | "duplicate" | "invalid_shape" | ClariceNoiseReason | ClariceMarkupReason | "markup_removal_ambiguous" | "word-merge";
  count: number;
}

export interface ApplyResult {
  patched: string;
  applied: ClariceSuggestion[];
  skipped: SkippedSuggestion[];
}

// #13997: `countOccurrences` mora em lib/diaria/clarice-chunk.ts (lib não
// importa CLI de topo, #14001); reexportada aqui para os consumidores atuais.
export { countOccurrences };

/**
 * Aplica sugestões do Clarice ao texto, uma de cada vez, em ordem.
 * Cada sugestão é avaliada contra o estado ATUAL do texto (já com applies
 * anteriores) — então "manter" → "manter a" pode tornar uma sugestão
 * subsequente unique ou ambiguous.
 *
 * Skips:
 *   - empty_from: from vazio/whitespace-only (sugestão malformada)
 *   - not_found:  count === 0 (from não aparece no texto)
 *   - ambiguous:  count > 1 (from aparece múltiplas vezes)
 *   - whitespace_only / structural_injection: ruído do servidor MCP (#11798),
 *     ver scripts/lib/diaria/clarice-suggestion-guard.ts
 */
export function applyClariceSuggestions(
  text: string,
  suggestions: ClariceSuggestion[],
): ApplyResult {
  let patched = text;
  const applied: ClariceSuggestion[] = [];
  const skipped: SkippedSuggestion[] = [];

  // Dedup: skip sugestões já aplicadas (idempotência — protege contra Clarice
  // retornar a mesma sugestão duas vezes, causando double-apply #219).
  const appliedKeys = new Set<string>();

  for (const [idx, original] of suggestions.entries()) {
    let s = original;
    // Validar shape antes de acessar s.from (protege contra {}, null, etc. #220).
    if (s === null || typeof s !== "object") {
      skipped.push({ from: String(s ?? "null"), to: "", reason: "invalid_shape", count: 0 });
      continue;
    }
    if (typeof (s as ClariceSuggestion).from !== "string" || typeof (s as ClariceSuggestion).to !== "string") {
      skipped.push({ from: String((s as ClariceSuggestion).from ?? ""), to: String((s as ClariceSuggestion).to ?? ""), reason: "invalid_shape", count: 0 });
      continue;
    }

    if (!s.from || !s.from.trim()) {
      skipped.push({ ...s, reason: "empty_from", count: 0 });
      continue;
    }

    // Ruído do servidor MCP (#11798): só whitespace, ou `to` injetando quebra
    // de linha/caractere de código. Nunca é correção de texto — recusar.
    // Inclui remoção de marcação markdown (#15874, mesma regra do clarice-filter, #15859).
    const noise = classifyClariceNoise(s.from, s.to, patched) ?? classifyClariceMarkupRemoval(s.from, s.to);
    if (noise) {
      skipped.push({ ...s, reason: noise, count: 0 });
      continue;
    }

    // Sugestão mista (#15881): recoloca os marcadores no `to`, ou pula.
    const restore = restoreClariceMarkup(s.from, s.to);
    if (restore.kind === "ambiguous") {
      skipped.push({ ...s, reason: "markup_removal_ambiguous", count: 0 });
      continue;
    }
    if (restore.kind === "restored") s = { ...s, to: restore.to };

    // Dedup check (#219)
    const key = `${s.from}\0${s.to}`;
    if (appliedKeys.has(key)) {
      skipped.push({ ...s, reason: "duplicate", count: 0 });
      continue;
    }

    const count = countOccurrences(patched, s.from);
    if (count === 1) {
      // Guard #18242: recusar sugestão que junta palavras separadas por espaço/pontuação.
      // Se `from` termina com separador (espaço, vírgula, ponto, etc.) e `to` não
      // termina com separador, o caracter que vinha depois de `from` no texto original
      // fica colado ao final de `to`, fundindo duas palavras (ex: "funcionário, num"
      // vira "funcionárioem"). Pular e enviar para review humano no gate.
      const endsSep = /[ ,\.;:!?]/.test(s.from[s.from.length - 1] ?? "");
      const toEndsSep = /[ ,\.;:!?]/.test(s.to[s.to.length - 1] ?? "");
      if (endsSep && !toEndsSep) {
        skipped.push({ ...s, reason: "word-merge", count });
        continue;
      }
      // Function-form replacement evita interpretação de $ patterns ($&, $1,
      // $`, $') no `to` — relevante se Clarice algum dia retornar correções
      // que incluam esses caracteres literais.
      patched = patched.replace(s.from, () => s.to);
      applied.push(s);
      appliedKeys.add(key);
    } else if (count === 0) {
      skipped.push({ ...s, reason: "not_found", count });
    } else {
      skipped.push({ ...s, reason: "ambiguous", count });
    }
  }

  return { patched, applied, skipped };
}

interface CliArgs {
  textFile: string;
  suggestions: string;
  out: string;
  report?: string;
}

function parseArgs(argv: string[]): CliArgs | null {
  const out: Partial<CliArgs> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (!flag.startsWith("--")) continue;
    const value = argv[i + 1];
    // #991: flag final sem valor antes era silenciosamente skipped (continue
    // pulava o flag inteiro). Agora warn loud — comando malformado merece
    // visibilidade ao invés de "ah, faltou o relatório, sem alarme".
    if (value === undefined || value.startsWith("--")) {
      console.warn(`[clarice-apply] aviso: flag '${flag}' sem valor — ignorando.`);
      continue;
    }
    const key = flag.slice(2);
    if (key === "text-file") out.textFile = value;
    else if (key === "suggestions") out.suggestions = value;
    else if (key === "out") out.out = value;
    else if (key === "report") out.report = value;
    i++;
  }
  if (!out.textFile || !out.suggestions || !out.out) return null;
  return out as CliArgs;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(
      "Uso: clarice-apply.ts --text-file <path> --suggestions <path> --out <path> [--report <path>]",
    );
    process.exit(1);
  }

  let text: string;
  let suggestions: ClariceSuggestion[];
  try {
    text = readFileSync(args.textFile, "utf8");
  } catch (e) {
    console.error(`[clarice-apply] erro lendo --text-file: ${(e as Error).message}`);
    process.exit(2);
  }
  try {
    const raw = readFileSync(args.suggestions, "utf8");
    suggestions = JSON.parse(raw) as ClariceSuggestion[];
    if (!Array.isArray(suggestions)) {
      throw new Error("suggestions JSON deve ser array");
    }
  } catch (e) {
    console.error(`[clarice-apply] erro lendo/parseando --suggestions: ${(e as Error).message}`);
    process.exit(2);
  }

  const result = applyClariceSuggestions(text, suggestions);
  writeFileSync(args.out, result.patched, "utf8");

  const report = {
    applied: result.applied.length,
    skipped: result.skipped.length,
    applied_details: result.applied,
    skipped_details: result.skipped,
  };

  const reportJson = JSON.stringify(report, null, 2);
  if (args.report) {
    writeFileSync(args.report, reportJson, "utf8");
  } else {
    console.error(reportJson);
  }
}

if (isMainModule(import.meta.url)) {
  main();
}
