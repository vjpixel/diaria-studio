/**
 * validate-agent-output.ts (#16362)
 *
 * Validação do JSON gravado pelos agentes que perderam o Bash (scorers e
 * research-reviewer): roda no orquestrador, depois do agente, no lugar do
 * `node -e "JSON.parse(...)"` que o próprio agente rodava.
 *
 * Uso: npx tsx scripts/validate-agent-output.ts --kind <kind> --file <path>
 *   kind: scored-chunk | selection | scored | reviewer | monthly-scores
 *
 * Exit: 0 válido · 1 inválido, ilegível ou argumento errado.
 * `monthly-scores` imprime `scored` ou `missing:N` (exit 0 nos dois; o
 * `/diaria-mensal` decide se dispara o `scorer-monthly`).
 */

import { readFileSync } from "node:fs";
import { parseArgs, isMainModule } from "./lib/cli-args.ts";

export type OutputKind = "scored-chunk" | "selection" | "scored" | "reviewer" | "monthly-scores";

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Problemas do payload; lista vazia = válido. */
export function validateAgentOutput(kind: OutputKind, data: unknown): string[] {
  if (!isObject(data)) return ["a raiz não é um objeto JSON"];
  const array = (key: string): unknown[] | null => (Array.isArray(data[key]) ? (data[key] as unknown[]) : null);
  const problems: string[] = [];
  const need = (key: string, nonEmpty = true): unknown[] => {
    const value = array(key);
    if (!value) problems.push(`falta o array \`${key}\``);
    else if (nonEmpty && value.length === 0) problems.push(`\`${key}\` vazio`);
    return value ?? [];
  };
  const scoredItems = (items: unknown[], label: string): void => {
    const bad = items.filter((i) => !isObject(i) || typeof i.url !== "string" || typeof i.score !== "number").length;
    if (bad) problems.push(`${bad} item(ns) de \`${label}\` sem url/score`);
  };

  switch (kind) {
    case "scored-chunk":
      scoredItems(need("scored"), "scored");
      break;
    case "scored":
      need("highlights");
      scoredItems(need("all_scored"), "all_scored");
      break;
    case "selection": {
      const bad = need("highlights").filter((h) => !isObject(h) || !isObject(h.article)).length;
      if (bad) problems.push(`${bad} highlight(s) sem \`article\``);
      break;
    }
    case "reviewer":
      if (!isObject(data.categorized)) problems.push("falta o objeto `categorized`");
      else {
        for (const bucket of ["lancamento", "radar", "use_melhor", "video"]) {
          if (!Array.isArray(data.categorized[bucket])) problems.push(`falta o array \`categorized.${bucket}\``);
        }
      }
      if (!isObject(data.stats)) problems.push("falta o objeto `stats`");
      break;
    case "monthly-scores":
      need("destaques");
      break;
  }
  return problems;
}

export function countMissingScores(data: { destaques?: Array<{ score?: unknown }> }): number {
  return (data.destaques ?? []).filter((d) => d.score === undefined || d.score === null).length;
}

const KINDS: OutputKind[] = ["scored-chunk", "selection", "scored", "reviewer", "monthly-scores"];

function main(): void {
  const { values } = parseArgs(process.argv.slice(2));
  const kind = values.kind as OutputKind;
  if (!KINDS.includes(kind) || !values.file) {
    console.error(`uso: validate-agent-output.ts --kind <${KINDS.join("|")}> --file <path>`);
    process.exit(1);
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(values.file, "utf8"));
  } catch (e) {
    console.error(`[validate-agent-output] ${values.file}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
  const problems = validateAgentOutput(kind, data);
  if (problems.length > 0) {
    console.error(`[validate-agent-output] ${values.file} (${kind}): ${problems.join("; ")}`);
    process.exit(1);
  }
  if (kind === "monthly-scores") {
    const missing = countMissingScores(data as { destaques?: Array<{ score?: unknown }> });
    console.log(missing === 0 ? "scored" : `missing:${missing}`);
  } else {
    console.log("ok");
  }
}

if (isMainModule(import.meta.url)) main();
