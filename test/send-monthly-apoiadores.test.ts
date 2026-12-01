/**
 * test/send-monthly-apoiadores.test.ts (#4521)
 *
 * `APOIADORES_TARGET_SEGMENT_NAMES` é derivado de `APOIO_SEGMENTS_CANONICAL`
 * (`scripts/lib/apoio-segments-canonical-kit.ts`, #4436) em vez de strings
 * hardcoded de novo — este teste trava que o filtro continua pegando
 * EXATAMENTE os 3 segmentos-alvo (Apoiador/Mantenedor/Patrono desde o #12613,
 * que desceu a Retrospectiva para o Clube; antes, decisão 2 do #4482, só
 * Mantenedor/Patrono), nunca Amigo/Todos/Nenhum nem a base inteira, mesmo se
 * a lista canônica for reordenada ou ganhar segmentos novos no futuro.
 *
 * Não testamos `main()`/`renderMonthlyApoiadoresBrevoEmail` fim-a-fim aqui
 * (#7121 trocou o render de Beehiiv pra Brevo — mesma limitação, nome
 * novo): os dois resolvem `monthlyDir(cycle)` contra o `data/monthly/` REAL
 * (junction pro OneDrive de produção neste worktree) — mesma limitação já
 * aceita por `test/render-monthly-apoiadores-brevo.test.ts` (apagado no #14049), que testava as
 * peças puras (`missingImageKeys`, `draftToEmailApoiadoresBrevo`,
 * `buildRelink`) em vez do CLI inteiro. A idempotência/dedup (a lógica nova
 * desta issue) é 100% pura e está coberta em `test/monthly-apoiadores-state.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { APOIADORES_TARGET_SEGMENT_NAMES } from "../scripts/send-monthly-apoiadores.ts";

test("APOIADORES_TARGET_SEGMENT_NAMES: exatamente Apoiador + Mantenedor + Patrono (Clube+, #12613)", () => {
  assert.deepEqual([...APOIADORES_TARGET_SEGMENT_NAMES].sort(), [
    "Apoio — Apoiador",
    "Apoio — Mantenedor",
    "Apoio — Patrono",
  ]);
});

test("APOIADORES_TARGET_SEGMENT_NAMES: nunca inclui Amigo/Todos/Nenhum", () => {
  for (const forbidden of ["Apoio — Amigo", "Apoio — Todos", "Apoio — Nenhum"]) {
    assert.ok(!APOIADORES_TARGET_SEGMENT_NAMES.includes(forbidden), `${forbidden} não deveria estar no envio extra`);
  }
});
