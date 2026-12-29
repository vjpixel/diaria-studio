/**
 * clarice-filter.ts (#11798)
 *
 * Remove o ruído do servidor MCP da Clarice (só whitespace / injeção de
 * quebra de linha ou código) de uma lista de sugestões, pros fluxos em que o
 * LLM aplica as sugestões à mão e não usa `clarice-apply.ts`.
 *
 * Uso:
 *   npx tsx scripts/clarice-filter.ts --suggestions <in.json> --out <filtradas.json>
 *
 * --edition-dir <edição> protege trechos do autofix e verbos condicionais no Stage 4.
 * Acento que só muda dentro de hashtag é descartado (#17635). Para sugestão sem
 *   o `#`, o texto consultado é o de --source-text ou, sem ele, o
 *   `03-social.md` de --edition-dir.
 * --source-text <texto> (#12794) grava também `{out}.source.json` com o sha256
 *   do texto enviado à Clarice e do filtrado, para o consumidor conferir que
 *   o filtrado é DESTE texto (`scripts/lib/clarice-source-binding.ts`).
 * --probe <probe.json> (#15042) — sonda de erro conhecido do caminho MCP (mesma
 *   regra do REST, #14849, e da retro semanal, #15007): o JSON é o que
 *   `mcp__clarice__correct_text` devolveu para o texto de `--probe-text`. Sonda
 *   com 0 sugestões = a Clarice respondeu sem revisar: exit 3, nada gravado
 *   (0 sugestões no lote não é "texto sem erro"). Sonda ilegível/fora do
 *   formato de lista = exit 2. Sem `--probe`, lista vazia só ganha um aviso
 *   no stderr. Kill switch da sonda desligado (`CLARICE_PROBE=off` ou
 *   `platform.config.json` → `clarice_probe.enabled: false`, #15078): a sonda
 *   é pulada com aviso no stderr e o filtro segue.
 * --probe-text — imprime o texto da sonda (`CLARICE_PROBE_TEXT`) e sai 0.
 * Log ausente é permitido; log inválido aborta sem gravar o filtrado.
 * Grava só as sugestões legítimas em --out (mesmo formato) e imprime no stdout
 * o resumo `{kept, dropped, dropped_details}`. Exit 1 args inválidos, 2 I/O,
 * 3 sonda vazia (#15042).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { readFactCheckProtection } from "./lib/fact-check-protection.ts";
import { filterClariceSuggestions } from "./lib/diaria/clarice-suggestion-guard.ts";
import { buildClariceSourceSidecar, clariceSourceSidecarPath } from "./lib/clarice-source-binding.ts";
import {
  CLARICE_PROBE_TEXT,
  clariceProbeSkippedWarning,
  clariceProbeSwitch,
  judgeMcpProbe,
} from "./lib/diaria/clarice-correct-engine.ts";
refuseDryRunEntrypoint(import.meta.url, "clarice-filter.ts"); // #17821

/**
 * #15042: veredito da sonda MCP para o filtro. `ok` = a Clarice apontou erro
 * na sonda (está revisando); `empty` = 0 sugestões (exit 3); `invalid` = JSON
 * fora do formato de lista (exit 2).
 */
export function clariceFilterProbeVerdict(probe: unknown): "ok" | "empty" | "invalid" {
  const v = judgeMcpProbe(probe);
  return v === "detected" ? "ok" : v === "empty" ? "empty" : "invalid";
}

export const CLARICE_FILTER_PROBE_EMPTY_MESSAGE =
  "[clarice-filter] a sonda de erro conhecido voltou com 0 sugestões: a Clarice respondeu sem revisar (#15042, mesma regra do #14849). " +
  "Nada gravado: não aplique sugestões deste lote como se o texto estivesse limpo; trate como Clarice indisponível.";

export const CLARICE_FILTER_NO_PROBE_WARNING =
  "[clarice-filter] aviso: 0 sugestões sem a sonda de erro conhecido (--probe, #15042) — não prova que a Clarice revisou o texto.";

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(`--${name}`);
  const v = i >= 0 ? argv[i + 1] : undefined;
  return v && !v.startsWith("--") ? v : undefined;
}

function main(): void {
  const argv = process.argv.slice(2);
  if (argv.includes("--probe-text")) {
    // #15042: o texto exato da sonda, para o top-level mandar pelo MCP.
    console.log(CLARICE_PROBE_TEXT);
    return;
  }
  const input = arg(argv, "suggestions");
  const out = arg(argv, "out");
  if (!input || !out) {
    console.error("Uso: clarice-filter.ts --suggestions <in.json> --out <out.json> [--probe <sonda.json>] · clarice-filter.ts --probe-text");
    process.exit(1);
  }
  let list: unknown[];
  try {
    list = JSON.parse(readFileSync(input, "utf8"));
    if (!Array.isArray(list)) throw new Error("suggestions JSON deve ser array");
  } catch (e) {
    console.error(`[clarice-filter] erro lendo --suggestions: ${(e as Error).message}`);
    process.exit(2);
  }
  const probePath = arg(argv, "probe");
  if (argv.includes("--probe") && !probePath) {
    console.error("[clarice-filter] --probe exige o caminho do JSON da sonda");
    process.exit(1);
  }
  // #15078: o kill switch da sonda (#14849) vale também aqui. Desligado, a
  // sonda é pulada com aviso (o arquivo nem é lido).
  const probeSwitch = clariceProbeSwitch();
  if (probePath && !probeSwitch.enabled) {
    console.error(clariceProbeSkippedWarning("clarice-filter", probeSwitch));
  } else if (probePath) {
    let verdict: ReturnType<typeof clariceFilterProbeVerdict>;
    try {
      verdict = clariceFilterProbeVerdict(JSON.parse(readFileSync(probePath, "utf8")));
    } catch (e) {
      console.error(`[clarice-filter] erro lendo --probe: ${(e as Error).message}`);
      process.exit(2);
    }
    if (verdict === "invalid") {
      console.error("[clarice-filter] --probe fora do formato (esperado array de sugestões do MCP para o texto de --probe-text)");
      process.exit(2);
    }
    if (verdict === "empty") {
      console.error(CLARICE_FILTER_PROBE_EMPTY_MESSAGE);
      process.exit(3);
    }
  } else if (list.length === 0) {
    console.error(CLARICE_FILTER_NO_PROBE_WARNING);
  }
  const editionDir = arg(argv, "edition-dir");
  let correctedTexts: string[] = [];
  if (editionDir) {
    try {
      correctedTexts = readFactCheckProtection(editionDir).correctedTexts;
    } catch (e) {
      console.error(`[clarice-filter] erro lendo proteção factual: ${(e as Error).message}`);
      process.exit(2);
    }
  }
  const sourceTextPath = arg(argv, "source-text");
  let sourceText: string | null = null;
  if (sourceTextPath) {
    try {
      sourceText = readFileSync(sourceTextPath, "utf8");
    } catch (e) {
      console.error(`[clarice-filter] erro lendo --source-text: ${(e as Error).message}`);
      process.exit(2);
    }
  }
  // #17635: texto onde conferir se o trecho sem `#` é uma hashtag.
  let hashtagContext: string | undefined = sourceText ?? undefined;
  if (hashtagContext === undefined && editionDir) {
    const social = join(editionDir, "03-social.md");
    if (existsSync(social)) hashtagContext = readFileSync(social, "utf8");
  }
  const { kept, dropped } = filterClariceSuggestions(list, editionDir
    ? { correctedTexts, protectConditional: true } : undefined, hashtagContext);
  try {
    const content = JSON.stringify(kept, null, 2);
    writeFileSync(out, content, "utf8");
    // #12794: amarra o filtrado ao texto enviado à Clarice.
    if (sourceText !== null) {
      const sidecar = buildClariceSourceSidecar(sourceText, content, kept.length);
      writeFileSync(clariceSourceSidecarPath(out), JSON.stringify(sidecar, null, 2) + "\n", "utf8");
    }
  } catch (e) {
    console.error(`[clarice-filter] erro gravando --out: ${(e as Error).message}`);
    process.exit(2);
  }
  console.log(JSON.stringify({ kept: kept.length, dropped: dropped.length, dropped_details: dropped }, null, 2));
}

if (isMainModule(import.meta.url)) main();
