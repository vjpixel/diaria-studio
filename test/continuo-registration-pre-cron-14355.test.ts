/**
 * test/continuo-registration-pre-cron-14355.test.ts (#14355)
 *
 * O pré-cron `register-continuo-tick.sh` registra a sessão ANTES de o tick
 * abrir o sidecar, e um tick que termina cedo não bate heartbeat: a sessão
 * vira um ponto em `startedAt`, anterior ao `firstAt` do tick. Este teste
 * trava que esse caso conta como coberto (a folga de
 * `DEFAULT_CORRELATION_BUFFER_MINUTES` já cobre) e que a sessão de um tick
 * de 1h antes não conta.
 *
 * Os dados são do tick real `cron_5d791ef6fc2c_20261127_090717`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_CORRELATION_BUFFER_MINUTES,
  findUnregisteredTicks,
  windowsOverlap,
} from "../scripts/lib/continuo-session-registration-check.ts";

const TICK = {
  sessionId: "cron_5d791ef6fc2c_20261127_090717",
  firstAt: "2026-11-27T12:07:20.225Z",
  lastAt: "2026-11-27T12:09:36.132Z",
};
const NOW = "2026-11-27T16:30:00.000Z";

describe("registro do pré-cron antes do sidecar (#14355)", () => {
  it("sessão iniciada 10s antes do tick, sem heartbeat, cobre o tick", () => {
    const session = {
      sessionId: "hermes-cron-5d791ef6fc2c-20261127T120710Z",
      startedAt: "2026-11-27T12:07:10.000Z",
      lastHeartbeat: null,
    };
    assert.equal(windowsOverlap(TICK, session), true);
    assert.deepEqual(findUnregisteredTicks([TICK], [session], NOW), []);
  });

  it("sessão de outro tick, 1h antes e sem heartbeat, não cobre", () => {
    const session = {
      sessionId: "hermes-cron-5d791ef6fc2c-20261127T110710Z",
      startedAt: "2026-11-27T11:07:10.000Z",
      lastHeartbeat: null,
    };
    assert.equal(windowsOverlap(TICK, session), false);
    assert.deepEqual(findUnregisteredTicks([TICK], [session], NOW), [TICK]);
  });

  it("a folga padrão é maior que o atraso do pré-cron", () => {
    assert.ok(DEFAULT_CORRELATION_BUFFER_MINUTES >= 5);
  });
});
