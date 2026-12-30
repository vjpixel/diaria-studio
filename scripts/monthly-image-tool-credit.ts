#!/usr/bin/env node
/**
 * scripts/monthly-image-tool-credit.ts (#14723)
 *
 * Alinha o crédito da ferramenta de imagem no PARA ENCERRAR do `draft.md` da
 * mensal ("…, Gemini para criar imagens…", texto fixo do snippet
 * `encerramento-social-apoio.md`) com o gerador real das imagens (#10826). O
 * render não troca nome (#17957): o draft revisado no gate da Etapa 4 é o que
 * o leitor recebe.
 *
 * Gerador: o mesmo do render (`publish-monthly.ts`,
 * `monthly-preview-cloudflare.ts`) — sidecars `_internal/04-d{N}-generator.json`
 * da Etapa 3 quando existem, senão `platform.config.json → image_generator`.
 * Rodado na Etapa 2 (sem sidecars ainda: vale o config) e de novo na Etapa 4,
 * depois do pull do Drive (já com os sidecars). Miolo puro em
 * `lib/mensal/monthly-image-tool-draft.ts`.
 *
 * #17957: o que o passo escreveu fica em `_internal/image-tool-credit.json`; a
 * rodada seguinte só realinha o trecho ainda igual, para não desfazer a edição
 * do editor. Gerador trocado depois da Etapa 4: rodar este passo de novo.
 *
 * #17964: `--fresh` (logo depois do writer-monthly, draft recém-escrito) ignora
 * o registro e o regrava; nunca usar depois da revisão do editor. `--record`
 * (fim da Etapa 2, depois do humanizador e da Clarice) só atualiza o registro,
 * sem tocar o draft.
 *
 * #17928: o mesmo passo resolve `{{EDITION_TOOL}}` (ferramenta que gerou o
 * mensal, por `DIARIA_EDITION_BACKEND`).
 *
 * Uso:
 *   npx tsx scripts/monthly-image-tool-credit.ts --cycle 2611-12 [--fresh | --record]
 *     [--dry-run] [--monthly-dir DIR] [--config PATH]
 *
 * Exit codes:
 *   0  draft alinhado (alterado ou já correto), registro atualizado, ou draft
 *      ainda inexistente
 *   2  argumento inválido
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { isValidMonthlyCycle, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { applyImageToolToMonthlyDraft, recordMonthlyImageCredits } from "./lib/mensal/monthly-image-tool-draft.ts";
import { resolveEditionImageGenerator } from "./lib/shared/image-generator-sidecar.ts";
import { imageToolName } from "./lib/shared/image-tool-name.ts";
import { resolveImageGenerator, type ImageGeneratorConfig } from "./lib/image-backends.ts"; // #16125

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface RunImageToolCreditOptions {
  monthlyDir: string;
  config: unknown;
  dryRun: boolean;
  /** Draft recém-escrito: ignora o registro da rodada anterior (#17964). */
  fresh?: boolean;
  /** Só atualiza o registro; não escreve o draft (#17964). */
  record?: boolean;
  /** Diz qual ferramenta conduz o ciclo (#17928). */
  env?: NodeJS.ProcessEnv;
  log?: (m: string) => void;
}

const STATE_FILE = join("_internal", "image-tool-credit.json");

/** `undefined` = nunca rodou; ilegível = `[]` (não troca nome nenhum). */
function readGenerated(path: string, log: (m: string) => void): string[] | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const { generated } = JSON.parse(readFileSync(path, "utf8")) as { generated?: unknown };
    if (Array.isArray(generated)) return generated.map(String);
  } catch {
    // cai no aviso abaixo
  }
  log(`[image-tool-credit] aviso: ${path} ilegível; só marcadores serão resolvidos`);
  return [];
}

function writeState(path: string, generated: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ generated }, null, 2) + "\n", "utf8");
}

/** Roda o passo; devolve o exit code. */
export function runImageToolCredit(o: RunImageToolCreditOptions): number {
  const log = o.log ?? ((m: string) => console.log(m));
  // Mesmo fallback do render (`publish-monthly.ts`): config sem a chave = gemini.
  // #16125: o crédito é do hero 2:1 (uso "2x1"), resolvido pela função única.
  const generator = resolveEditionImageGenerator(
    o.monthlyDir,
    resolveImageGenerator((o.config ?? {}) as ImageGeneratorConfig, "2x1"),
  );
  const name = imageToolName(generator);

  const draftPath = join(o.monthlyDir, "draft.md");
  if (!existsSync(draftPath)) {
    log("[image-tool-credit] draft.md ainda não existe — rodar de novo depois do writer-monthly");
    return 0;
  }
  const statePath = join(o.monthlyDir, STATE_FILE);
  if (o.record) {
    const previous = readGenerated(statePath, log);
    if (!previous?.length) {
      log("[image-tool-credit] --record: sem registro anterior a atualizar");
      return 0;
    }
    if (!o.dryRun) writeState(statePath, recordMonthlyImageCredits(readFileSync(draftPath, "utf8"), previous));
    log(`[image-tool-credit] --record: registro ${o.dryRun ? "seria atualizado" : "atualizado"}; draft.md não alterado`);
    return 0;
  }
  const res = applyImageToolToMonthlyDraft(
    readFileSync(draftPath, "utf8"), generator, o.env, o.fresh ? undefined : readGenerated(statePath, log),
  );
  if (!res.hasEncerramento) {
    log("[image-tool-credit] draft.md sem seção PARA ENCERRAR — nada a alinhar");
    return 0;
  }
  for (const kept of res.preserved) {
    log(`[image-tool-credit] aviso: "${kept} para criar imagens" foi editado depois da geração e fica como está (gerador ${generator} = ${name})`);
  }
  if (!o.dryRun) writeState(statePath, res.generated);
  if (!res.changed) {
    log(res.preserved.length > 0
      ? "[image-tool-credit] draft.md não alterado"
      : `[image-tool-credit] draft.md já credita ${name} (gerador ${generator})`);
    return 0;
  }
  if (o.dryRun) {
    log(`[image-tool-credit] --dry-run: ${res.linesChanged} linha(s) do PARA ENCERRAR passariam a ter as ferramentas alinhadas (imagem: ${name})`);
    return 0;
  }
  writeFileSync(draftPath, res.draft, "utf8");
  log(`[image-tool-credit] draft.md: ${res.linesChanged} linha(s) do PARA ENCERRAR alinhada(s) nas ferramentas (imagem: ${name}, gerador ${generator})`);
  return 0;
}

function main(): void {
  if (refuseDryRunValue(process.argv.slice(2), "monthly-image-tool-credit")) { process.exitCode = 2; return; } // #17711
  const argv = process.argv.slice(2);
  const cycle = getArg(argv, "cycle");
  const fresh = hasFlag(argv, "fresh");
  const record = hasFlag(argv, "record");
  if (!isValidMonthlyCycle(cycle) || (fresh && record)) {
    console.error("uso: monthly-image-tool-credit.ts --cycle YYMM-MM [--fresh | --record] [--dry-run] [--monthly-dir DIR] [--config PATH]");
    process.exitCode = 2;
    return;
  }
  const configPath = resolve(getArg(argv, "config") || join(ROOT, "platform.config.json"));
  const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  process.exitCode = runImageToolCredit({
    monthlyDir: resolve(getArg(argv, "monthly-dir") || monthlyDir(cycle)),
    config,
    dryRun: hasFlag(argv, "dry-run"),
    fresh,
    record,
  });
}

if (isMainModule(import.meta.url)) main();
