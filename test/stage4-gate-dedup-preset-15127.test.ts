/**
 * #15127 item 3: "dedup da edição" pedido pelo editor no gate 4 não tinha
 * comando único, e o agente improvisava (URL exata + busca por palavra no
 * título de past-editions.md), deixando passar o relatório Future of Jobs já
 * destacado na 261207. O PR #15142 criou `check-invariants --preset dedup`;
 * este guard trava que o playbook do gate e o cartão de receitas mandam rodar
 * esse comando, com as flags que o script de fato aceita.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PRESETS } from "../scripts/check-invariants.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const GATE = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-4-gate.md"), "utf8");
const RECIPES = readFileSync(resolve(ROOT, "context/stage-4-gate-receitas.md"), "utf8");
const SCRIPT = readFileSync(resolve(ROOT, "scripts/check-invariants.ts"), "utf8");

const COMMAND = /npx tsx scripts\/check-invariants\.ts --preset dedup --edition-dir \{EDITION_DIR\}\//;

test("#15127: o gate 4 manda o pedido de dedup da edição rodar o preset dedup", () => {
  assert.match(GATE, /dedup da edição \(#15127\)/i);
  assert.match(GATE, COMMAND);
  // Corte distingue pool (passo 2) de destaque (passo 4, troca) e exit 1 é achado.
  assert.match(GATE, /dedup da edição[^\n]*passo 2 \(pool\)[^\n]*passo 4 \(destaque/i);
  assert.match(GATE, /dedup da edição[^\n]*exit 1 = achado/i);
});

test("#15127: o cartão de receitas do gate tem a receita do dedup da edição", () => {
  assert.match(RECIPES, /\*\*Dedup da edição\*\* \(#15127\)/);
  assert.match(RECIPES, COMMAND);
  // Achado num D1-D3 é troca de destaque (receita I), não corte de pool (F).
  assert.match(RECIPES, /Dedup da edição[^\n]*receita F \(pool\) ou I \(destaque/);
  assert.match(RECIPES, /Dedup da edição[^\n]*exit 1 = achado/);
  // Pedido não terminal: não pode cair no "qualquer outra resposta" do gate.
  assert.match(RECIPES, /não terminais[^\n]*\n?[^\n]*dedup\)/);
});

test("#15127: o preset e as flags citados existem no check-invariants", () => {
  assert.ok(PRESETS.dedup, "preset dedup sumiu de scripts/check-invariants.ts");
  assert.equal(PRESETS.dedup.stage, 4);
  assert.ok(SCRIPT.includes('getArg(argv, "preset")'), "--preset não é flag do script");
  assert.ok(SCRIPT.includes('getArg(argv, "edition-dir")'), "--edition-dir não é flag do script");
});
