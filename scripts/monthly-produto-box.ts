#!/usr/bin/env node
/**
 * scripts/monthly-produto-box.ts (#14703)
 *
 * Põe o box de PRODUTO NOSSO entre o D2 e o D3 do `draft.md` da mensal, a
 * partir do snippet `data/snippets/{platform.config.json →
 * monthly_produto_box.snippet}`. Substitui o `**CADASTRO**` fixo (#12040) que
 * ocupava o slot: o convite à diária segue no APRESENTAÇÃO e no PARA
 * ENCERRAR. Miolo puro em `lib/mensal/monthly-produto-box.ts`.
 *
 * Uso:
 *   npx tsx scripts/monthly-produto-box.ts --cycle 2611-12 [--dry-run] [--force]
 *     [--monthly-dir DIR] [--config PATH] [--snippets-root DIR]
 *
 * `--force`: troca um `**DIVULGAÇÃO**` que já esteja no slot pelo snippet
 * atual (sem a flag ele é mantido: o editor pode tê-lo reescrito no gate).
 * `--dry-run`: valida e imprime, sem gravar nada.
 *
 * Grava `_internal/produto-box.json` (snippet, cupom, preço, validade, data de
 * envio e aviso). Cupom que vence antes do envio é AVISO (exit 0), lido pelo
 * `lint-monthly-draft.ts` e mostrado no gate da Etapa 4.
 *
 * Exit codes:
 *   0  box no draft (inserido, trocado ou já presente), com ou sem aviso
 *   1  sem produto configurado, snippet ausente/inválido ou com link sem
 *      destino: o draft fica sem box e o lint reprova até resolver
 *   2  argumento inválido
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { isValidMonthlyCycle, monthlyDir } from "./lib/mensal/monthly-paths.ts";
import { computeMonthlySendAt, resolveMonthlySendSchedule } from "./lib/mensal/monthly-send-schedule.ts";
import {
  insertProdutoBox,
  parseProdutoBoxSnippet,
  PRODUTO_BOX_CONFIG_KEY,
  PRODUTO_BOX_RECORD,
  produtoBoxExpiryWarning,
  produtoBoxLinkProblems,
  resolveProdutoBoxSnippetName,
  type ProdutoBoxInsertAction,
} from "./lib/mensal/monthly-produto-box.ts";
import type { SnippetExpiry } from "./lib/shared/snippet-header.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Registro gravado em `_internal/produto-box.json` (lido pelo lint, #14703). */
export interface ProdutoBoxRecord {
  snippet: string;
  cupom: string | null;
  preco: string | null;
  expires: string | null;
  send_date: string;
  expiry: SnippetExpiry;
  warning: string | null;
}

const ACTION_LOG: Record<ProdutoBoxInsertAction, string> = {
  inserted: "box de produto inserido entre D2 e D3",
  "replaced-cadastro": "box CADASTRO trocado pelo box de produto",
  replaced: "box DIVULGAÇÃO trocado pelo snippet atual (--force)",
  "cadastro-dropped": "box DIVULGAÇÃO mantido; CADASTRO que sobrava no slot removido",
};

export interface RunProdutoBoxOptions {
  cycle: string;
  monthlyDir: string;
  config: unknown;
  snippetsRoot: string;
  dryRun: boolean;
  force: boolean;
  log?: (m: string) => void;
}

/** Roda o passo; devolve o exit code. */
export function runProdutoBox(o: RunProdutoBoxOptions): number {
  const log = o.log ?? ((m: string) => console.log(m));
  const err = (m: string) => log(`[produto-box] ERRO: ${m}`);

  const name = resolveProdutoBoxSnippetName(o.config);
  if (!name) {
    err(`platform.config.json sem ${PRODUTO_BOX_CONFIG_KEY}.snippet — escolher o produto do ciclo (snippet em data/snippets/) antes de seguir`);
    return 1;
  }
  const snippetPath = join(o.snippetsRoot, name);
  if (!existsSync(snippetPath)) {
    err(`snippet ${name} não existe em ${o.snippetsRoot}`);
    return 1;
  }
  let parsed;
  try {
    parsed = parseProdutoBoxSnippet(readFileSync(snippetPath, "utf8"));
  } catch (e) {
    err(`${name}: ${(e as Error).message}`);
    return 1;
  }
  const problems = produtoBoxLinkProblems(parsed.body);
  if (problems.length > 0) {
    err(`${name}: ${problems.join("; ")}`);
    return 1;
  }

  const schedule = resolveMonthlySendSchedule(
    (o.config as { monthly_send_schedule?: Parameters<typeof resolveMonthlySendSchedule>[0] } | null)?.monthly_send_schedule,
  );
  const sendDate = computeMonthlySendAt(o.cycle, schedule).iso.slice(0, 10);
  const { expiry, warning } = produtoBoxExpiryWarning(parsed.expires, sendDate);
  const record: ProdutoBoxRecord = {
    snippet: name,
    cupom: parsed.cupom,
    preco: parsed.preco,
    expires: parsed.expires,
    send_date: sendDate,
    expiry,
    warning,
  };
  log(`[produto-box] ${o.cycle}: ${name}${parsed.cupom ? ` (cupom ${parsed.cupom})` : ""}, envio ${sendDate}`);
  if (warning) log(`[produto-box] aviso: ${warning}`);
  if (o.dryRun) return 0;

  const internal = join(o.monthlyDir, "_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(internal, PRODUTO_BOX_RECORD), JSON.stringify(record, null, 2) + "\n", "utf8");

  const draftPath = join(o.monthlyDir, "draft.md");
  if (!existsSync(draftPath)) {
    log("[produto-box] draft.md ainda não existe — rodar de novo depois do writer-monthly");
    return 0;
  }
  const res = insertProdutoBox(readFileSync(draftPath, "utf8"), parsed.body, { force: o.force });
  if (res.changed) {
    writeFileSync(draftPath, res.draft, "utf8");
    log(`[produto-box] draft.md: ${ACTION_LOG[res.action]}`);
  } else {
    log(`[produto-box] draft.md sem mudança: ${res.reason}`);
  }
  return 0;
}

function main(): void {
  const argv = process.argv.slice(2);
  const cycle = getArg(argv, "cycle");
  if (!isValidMonthlyCycle(cycle)) {
    console.error(
      "uso: monthly-produto-box.ts --cycle YYMM-MM [--dry-run] [--force] [--monthly-dir DIR] [--config PATH] [--snippets-root DIR]",
    );
    process.exitCode = 2;
    return;
  }
  const configPath = resolve(getArg(argv, "config") || join(ROOT, "platform.config.json"));
  const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
  process.exitCode = runProdutoBox({
    cycle,
    monthlyDir: resolve(getArg(argv, "monthly-dir") || monthlyDir(cycle)),
    config,
    snippetsRoot: resolve(getArg(argv, "snippets-root") || join(ROOT, "data", "snippets")),
    dryRun: hasFlag(argv, "dry-run"),
    force: hasFlag(argv, "force"),
  });
}

if (isMainModule(import.meta.url)) main();
