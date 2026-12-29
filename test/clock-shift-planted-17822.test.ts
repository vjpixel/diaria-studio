/**
 * #17822 — falha plantada de propósito. Só roda com `DIARIA_CLOCK_PLANT_BEFORE`
 * (epoch ms do relógio REAL), definido pelo `workflow_dispatch` de
 * `weekly-clock-shift.yml` e pelo teste do relógio. Passa no relógio real e
 * falha no adiantado.
 */
import { it } from "node:test";
import assert from "node:assert/strict";

const before = process.env.DIARIA_CLOCK_PLANT_BEFORE;

it("falha plantada: hoje é anterior à data-limite (#17822)", { skip: !before && "só no ensaio do alarme" }, () => {
  assert.ok(Date.now() < Number(before), "falha plantada: a data-limite venceu");
});
