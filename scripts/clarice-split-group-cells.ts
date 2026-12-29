#!/usr/bin/env node
/**
 * clarice-split-group-cells.ts (#4657 — fecha o item 3 da #4449)
 *
 * Divide o CSV de um grupo em 3 células A/B/C — ou, com `--no-cells`, numa
 * lista única (assunto travado) — e escreve o manifest que
 * `clarice-import-waves.ts --group {dia}` lê, com as chaves GERADAS por
 * `waveKey()`, nunca digitadas.
 *
 * Por que este script precisa existir: `clarice-build-segment.ts` escreve um
 * manifest de UMA entrada, com `key` = nome do grupo (`ramp-warm`), que nunca
 * termina em `-A`/`-B`/`-C` nem casa `d{N}-`. Pelo caminho scriptado, portanto,
 * nunca se chegava a uma lista com célula (o ciclo 2607-08 só conseguiu porque
 * alguém escreveu `d1-sab01-manifest.json` com 3 entradas à mão), e uma onda
 * de vários dias com assunto travado sairia com campanhas de nome idêntico.
 * O #4471 ligou o gerador de NOME; quem continuava digitado era a CHAVE.
 *
 * SEGURANÇA: só LÊ um CSV e ESCREVE CSVs + manifest LOCAIS. Não fala com a
 * Brevo. O envio segue gated no import (dry-run por padrão) + schedule.
 *
 * Uso:
 *   npx tsx scripts/clarice-split-group-cells.ts --cycle 2607-08 --wave 6 \
 *     --date 2026-08-06 --from segments/daily.csv [--no-cells] [--dry-run]
 *
 *   --cycle X   OBRIGATÓRIO — {conteúdo}-{envio}.
 *   --wave N    OBRIGATÓRIO — número da onda (vem de `startingWaveNumber` da
 *               proposta; continua a numeração do ciclo, nunca reinicia).
 *   --date D    OBRIGATÓRIO — YYYY-MM-DD do envio (explícita, nunca inferida).
 *   --from P    OBRIGATÓRIO — CSV de origem, relativo ao dir do ciclo.
 *   --variant-cells  2 células VA/VB (teste A/B de conteúdo, #9308) — mesmo
 *               assunto/horário; o HTML de cada braço vem de ab-test.json.
 *   --no-cells  1 lista só (assunto travado, sem teste A/B/C). ABORTA se o
 *               teste de HORÁRIO (#5140) estiver ativo — ver
 *               --ignore-hour-test.
 *   --ignore-hour-test  escape hatch pra `--no-cells` com o teste de horário
 *               ativo, quando "onda única mesmo assim" é intencional (#5827).
 *               Usar isto contra um teste `ativo` REGISTRA o dia como
 *               inválido pra apuração automaticamente (#5887) — não precisa
 *               rodar `clarice-hour-test.ts --mark-invalid` à parte.
 *   --force     sobrescreve um manifest já existente (ver guarda abaixo).
 *   --dry-run   só imprime o plano.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Papa from "papaparse";
import { writeFileAtomic } from "./lib/atomic-write.ts";
import { clariceCycleDir, clariceSegmentsDir, ensureDir, requireCycleArg, REPO_ROOT } from "./lib/clarice-paths.ts";
import { getArg, getIntArg, hasFlag, isMainModule, refuseDryRunValue } from "./lib/cli-args.ts";
import { markInvalidHourTestDay, readClariceHourTestState } from "./lib/clarice-hour-test.ts";
import {
  buildGroupCells,
  buildHourCells,
  buildSingleWave,
  buildVariantCells,
  cellManifestFileName,
  checkSingleStrategyAgainstHourTest,
  manifestOf,
  resolveCellStrategy,
  unknownFlags,
  SPLIT_GROUP_CELLS_FLAGS,
} from "./lib/clarice-group-cells.ts";

type Row = Record<string, string>;

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  if (refuseDryRunValue(argv, "clarice-split-group-cells")) { process.exitCode = 2; return; } // #17711
  // Flag desconhecida ABORTA. `hasFlag` faz match exato e não havia rejeição
  // de argumento: `--nocells` digitado errado devolvia false e o script caía
  // SILENCIOSAMENTE em 3 células — com assunto travado, 3 listas pro mesmo
  // assunto, sem nada no log distinguindo isso de um A/B/C legítimo (#4660).
  const known = new Set([...SPLIT_GROUP_CELLS_FLAGS, "force"]);
  const bad = unknownFlags(argv, known);
  if (bad.length > 0) {
    console.error(
      `❌ flag(s) desconhecida(s): ${bad.join(", ")} — typo? Flags booleanas válidas: ${[...known].map((f) => `--${f}`).join(", ")}.`,
    );
    process.exit(1);
  }

  const cycle = requireCycleArg(argv);
  const wave = getIntArg(argv, "wave");
  const date = getArg(argv, "date");
  const from = getArg(argv, "from");
  const dryRun = hasFlag(argv, "dry-run");
  const force = hasFlag(argv, "force");

  if (wave === undefined || wave <= 0) {
    console.error("❌ --wave N é obrigatório (inteiro > 0 — o número da onda, vindo da proposta).");
    process.exit(1);
  }
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    console.error("❌ --date YYYY-MM-DD é obrigatório (explícita, nunca inferida).");
    process.exit(1);
  }
  if (!from) {
    console.error("❌ --from é obrigatório (CSV de origem, relativo ao dir do ciclo).");
    process.exit(1);
  }

  const srcPath = resolve(clariceCycleDir(cycle), from);
  if (!existsSync(srcPath)) {
    console.error(`❌ CSV de origem não existe: ${srcPath}`);
    process.exit(1);
  }

  const parsed = Papa.parse<Row>(readFileSync(srcPath, "utf8"), { header: true, skipEmptyLines: true });
  const rows = parsed.data;
  if (rows.length === 0) {
    console.error(`❌ CSV de origem vazio: ${srcPath} — nada a dividir.`);
    process.exit(1);
  }

  const strategy = resolveCellStrategy(argv);

  // #5827: ver docstring de `checkSingleStrategyAgainstHourTest` — evita que
  // `--no-cells` fragmente em silêncio a amostra de um teste de horário
  // ativo (independente do teste de assunto). `REPO_ROOT` (não `process.cwd()`)
  // pelo mesmo motivo de `clarice-plan-wave.ts:395` — resolve
  // `data/clarice-hour-test.json` mesmo se o script for invocado de um cwd
  // diferente da raiz do repo (review do PR #5828, achado 2).
  const hourTestState = readClariceHourTestState(REPO_ROOT);
  if (hourTestState.degraded) {
    // Mesmo aviso de `clarice-envio-run.ts:1039` — estado ilegível degrada
    // pra "inativo" (fail-soft do próprio `readClariceHourTestState`), mas
    // silenciar isso aqui reintroduziria a classe de bug que este PR fecha:
    // um teste ATIVO de verdade, só com o arquivo corrompido, passaria como
    // inativo sem nenhum sinal (review do PR #5828, achado 1).
    console.error(`⚠️  estado do teste de horário ilegível — seguindo como SE fosse inativo. ${hourTestState.degradedReason}`);
  }
  const hourTestClash = checkSingleStrategyAgainstHourTest(
    strategy,
    hourTestState,
    hasFlag(argv, "ignore-hour-test"),
  );
  if (hourTestClash) {
    console.error(`❌ ${hourTestClash}`);
    process.exit(1);
  }

  const artifact =
    strategy.kind === "single"
      ? buildSingleWave(rows, wave, date)
      : strategy.kind === "hours"
        ? buildHourCells(rows, wave, date, strategy.hoursBrt)
        : strategy.kind === "variants"
          ? buildVariantCells(rows, wave, date)
          : buildGroupCells(rows, wave, date);
  const { groupKey, cells } = artifact;
  const manifest = manifestOf(artifact);
  const fields = parsed.meta.fields ?? Object.keys(rows[0]);

  // Contagem tem que fechar com a origem — a classe do #4577/#4602, onde uma
  // linha sumiu em silêncio. Barato, e roda antes de qualquer escrita.
  const totalCells = cells.reduce((s, c) => s + c.rows.length, 0);
  if (totalCells !== rows.length) {
    console.error(`❌ contagem não bate: ${rows.length} linhas de origem, células somam ${totalCells}. Abortando antes de escrever.`);
    process.exit(1);
  }

  // O modo escolhido SEMPRE aparece — sem isso, "3 células" e "1 lista" só se
  // distinguem contando linhas do log.
  const modoLabel =
    strategy.kind === "single"
      ? "ONDA ÚNICA (assunto travado, sem A/B/C)"
      : strategy.kind === "hours"
        ? `TESTE DE HORÁRIO (${strategy.hoursBrt.length} células: ${strategy.hoursBrt.map((h) => `${String(h).padStart(2, "0")}:00`).join(" × ")} BRT)`
        : strategy.kind === "variants"
          ? "TESTE A/B DE CONTEÚDO (2 células VA/VB, #9308)"
          : "TESTE A/B/C (3 células)";
  console.log(`Modo: ${modoLabel}`);
  console.log(`Onda d${wave} · ${date} · grupo '${groupKey}' · ${rows.length} contatos`);
  for (const e of manifest) console.log(`  ${e.key.padEnd(16)} ${String(e.count).padStart(6)} contatos → ${e.file}`);

  if (dryRun) {
    console.log("(dry-run — nada escrito.)");
    return;
  }

  const dir = clariceSegmentsDir(cycle);
  const manifestPath = resolve(dir, cellManifestFileName(groupKey));

  // Guarda de idempotência: um manifest já existente pode ter sido IMPORTADO
  // na Brevo, e desfazer uma campanha já agendada exige cancelar (API ou
  // painel) e recriar (#4935) — não é gratuito. Sobrescrever em silêncio num
  // retry pós-falha-parcial perderia o registro local de quais listas estão no
  // ar — e trocar de modo (3 células → 1 lista) no mesmo groupKey deixaria os
  // CSVs antigos órfãos, sem nada ligando as listas já criadas ao novo plano.
  if (existsSync(manifestPath) && !force) {
    const prev = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ key: string }>;
    console.error(
      `❌ manifest já existe: ${manifestPath}\n` +
        `   ${prev.length} entrada(s): ${prev.map((e) => e.key).join(", ")}\n` +
        `   Pode já ter sido importado na Brevo (desfazer exige cancelar/recriar a campanha via API/painel, #4935 — não é gratuito). Confira as listas no painel antes.\n` +
        `   Se o redo é intencional e nada foi importado ainda, repita com --force.`,
    );
    process.exit(1);
  }

  ensureDir(dir);
  for (const { entry, rows: cellRows } of cells) {
    writeFileAtomic(resolve(dir, entry.file), Papa.unparse({ fields, data: cellRows }));
  }
  writeFileAtomic(manifestPath, JSON.stringify(manifest, null, 2));

  // #5887 — `--ignore-hour-test` é o único jeito de este script escrever uma
  // onda ÚNICA com o teste de horário `ativo` (o guard acima aborta em
  // qualquer outro caso). Quando o escape hatch de fato foi exercitado
  // contra um teste ativo, a apuração final precisa saber que ESTE dia não
  // carrega dado do teste — registra automaticamente, sem depender de
  // ninguém lembrar de rodar `--mark-invalid` à parte.
  if (strategy.kind === "single" && hourTestState.status === "ativo") {
    markInvalidHourTestDay(REPO_ROOT, {
      date,
      reason: `--no-cells + --ignore-hour-test com teste de horário ativo (braços ${hourTestState.hoursBrt.join(",")} BRT) — onda '${groupKey}' saiu como campanha única.`,
    });
    console.log(`⚠️  ${date} registrado como dia INVÁLIDO pra apuração do teste de horário (#5887).`);
  }

  const noun = manifest.length === 1 ? "lista" : "células";
  console.log(`✅ ${manifest.length} ${noun} + manifest em ${manifestPath}`);
  console.log(`Próximo passo: npx tsx scripts/clarice-import-waves.ts --cycle ${cycle} --group ${groupKey} --label "..." --execute`);
}

if (isMainModule(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
