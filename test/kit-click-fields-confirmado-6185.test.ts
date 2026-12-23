/**
 * test/kit-click-fields-confirmado-6185.test.ts (#6185)
 *
 * Trava o formato de `GET /v4/broadcasts/{id}/clicks` contra a **amostra
 * real** medida em 26/08/2026 — não contra uma inventada.
 *
 * Essa distinção não é estilo. O fleet review do #6202 mostrou o custo de
 * fixture sintética: um HTML de teste minúsculo escondeu que toda edição
 * real carrega merge tag crua, e o bug só apareceu quando alguém foi olhar o
 * arquivo de verdade. Aqui a fixture é literalmente o que a API devolveu.
 *
 * O que estes testes protegem: a fixture real e o tipo `KitBroadcastClick`
 * continuam de acordo. O comparador campo a campo que vivia na sonda
 * `kit-verify-click-fields.ts` saiu com ela na #16520.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { KitBroadcastClick } from "../scripts/lib/kit-client.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AMOSTRA_REAL = JSON.parse(
  readFileSync(resolve(ROOT, "test/fixtures/kit-broadcast-click-6185.json"), "utf8"),
) as Record<string, unknown>;

/**
 * Só os campos de dado.
 *
 * Lista EXPLÍCITA e não `startsWith("_")` (achado do review): um campo real
 * do Kit prefixado com `_` seria descartado em silêncio pela convenção,
 * mascarando exatamente o `inesperado` que este arquivo existe pra pegar.
 * Enumerar os metadados custa uma linha e não tem esse buraco.
 */
const CHAVES_META = new Set(["_origem", "_por_que"]);
function semMeta(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([k]) => !CHAVES_META.has(k)));
}

describe("#6185 amostra real do Kit — formato travado", () => {
  it("a fixture satisfaz o tipo KitBroadcastClick", () => {
    const c = semMeta(AMOSTRA_REAL) as unknown as KitBroadcastClick;
    assert.equal(typeof c.id, "number");
    assert.equal(typeof c.url, "string");
    assert.equal(typeof c.unique_clicks, "number");
    assert.equal(typeof c.click_to_delivery_rate, "number");
    assert.equal(typeof c.click_to_open_rate, "number");
  });

  it("as taxas são fração (0–1), não porcentagem — a confusão custa 100×", () => {
    const c = semMeta(AMOSTRA_REAL) as unknown as KitBroadcastClick;
    for (const [nome, v] of [
      ["click_to_delivery_rate", c.click_to_delivery_rate],
      ["click_to_open_rate", c.click_to_open_rate],
    ] as const) {
      assert.ok(v >= 0 && v <= 1, `${nome}=${v} fora de 0–1: virou porcentagem?`);
    }
  });

  it("`unique_clicks` é contagem inteira, não taxa", () => {
    const c = semMeta(AMOSTRA_REAL) as unknown as KitBroadcastClick;
    assert.ok(Number.isInteger(c.unique_clicks), "contagem tem de ser inteira");
  });
});
