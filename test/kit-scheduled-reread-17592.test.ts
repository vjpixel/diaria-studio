/**
 * #17592 — a releitura do Kit decide pelo `send_at`; `status` só cancela quando
 * prova o não agendamento.
 *
 * Forma da resposta: https://developers.kit.com/api-reference/broadcasts/get-a-broadcast
 * (`send_at` obrigatório, string|null; `status` opcional, string sem enum).
 * Não há resposta gravada de broadcast AGENDADO: o cache local do Kit só tem
 * `completed`, `draft` e `aborted`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { checkKitScheduled } from "../scripts/lib/kit-scheduled-reread.ts";

const AT = "2027-01-02T11:00:00.000Z";
const ECHO = "2027-01-02T11:00:00Z";

describe("checkKitScheduled (#17592)", () => {
  it("status conhecido e send_at igual passam sem aviso", () => {
    for (const status of ["scheduled", "sending", "sent", "completed"]) {
      assert.deepEqual(checkKitScheduled({ status, send_at: ECHO }, AT), { ok: true }, status);
    }
  });

  it("status ausente ou desconhecido passa com aviso", () => {
    for (const status of [undefined, null, "queued", 3]) {
      const r = checkKitScheduled({ status, send_at: ECHO }, AT);
      assert.ok(r.ok && r.warning, String(status));
    }
  });

  it("draft e aborted provam o não agendamento", () => {
    for (const status of ["draft", "aborted"]) assert.equal(checkKitScheduled({ status, send_at: ECHO }, AT).ok, false, status);
  });

  it("send_at nulo, ausente, ilegível ou divergente recusa mesmo com status scheduled", () => {
    for (const send_at of [null, undefined, "amanhã", "2027-01-02T12:00:00Z"]) {
      assert.equal(checkKitScheduled({ status: "scheduled", send_at }, AT).ok, false, String(send_at));
    }
  });

  it("milissegundos do pedido não contam como divergência", () => {
    assert.equal(checkKitScheduled({ status: "scheduled", send_at: ECHO }, "2027-01-02T11:00:00.412Z").ok, true);
  });
});
