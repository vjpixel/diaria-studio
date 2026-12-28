/**
 * test/schedule-daily-brevo-5772.test.ts (#5772)
 *
 * Cobre `scripts/schedule-daily-brevo.ts` — agendamento da campanha Brevo
 * diária no Stage 6 (mesma divisão 5/6 do Beehiiv: rascunho na 5,
 * agendamento na 6). `putSchedule`/`getCampaign`/`readPublished`/
 * `writePublished` injetados — nenhuma chamada de rede/I/O real.
 */
import { describe, it, mock, before, after } from "node:test";
import assert from "node:assert/strict";
import { scheduleDailyBrevo, type ScheduleDailyBrevoDeps } from "../scripts/schedule-daily-brevo.ts";
import type { BrevoDiariaPublished } from "../scripts/publish-daily-brevo.ts";

// #11689 — relógio fixo: os horários dos fixtures são de ago/2026 e o guard
// "não agendar no passado" compararia com o relógio real.
before(() => mock.timers.enable({ apis: ["Date"], now: new Date("2026-08-01T00:00:00.000Z") }));
after(() => mock.timers.reset());

// #8207: EDITION_DIR precisa datar (BRT) o MESMO dia de SCHEDULED_AT — o guard
// novo (checkScheduledAtMatchesEditionDate) recusaria a divergência.
const EDITION_DIR = "/fake/root/data/editions/2608/260821";
const SCHEDULED_AT = "2026-08-21T09:00:00.000Z";

function draftState(overrides: Partial<BrevoDiariaPublished> = {}): BrevoDiariaPublished {
  return {
    campaign_id: 42,
    subject: "Assunto da edição",
    preview_text: "Preview",
    status: "draft",
    list_id: 7,
    created_at: "2026-08-20T12:00:00.000Z",
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ScheduleDailyBrevoDeps> = {}): ScheduleDailyBrevoDeps {
  return {
    readPublished: overrides.readPublished ?? (() => draftState()),
    writePublished: overrides.writePublished ?? (() => {}),
    putSchedule: overrides.putSchedule ?? (async () => ({})),
    getCampaign: overrides.getCampaign ?? (async () => ({ status: "queued", scheduledAt: SCHEDULED_AT })),
    // #6146 — default "tem cota de sobra": estes casos testam o fluxo de
    // agendamento, não o guard de cota (coberto em
    // test/brevo-account-quota-6146.test.ts).
    checkQuota:
      overrides.checkQuota ??
      (async () => ({ check: { ok: true as const, consumed: 0, available: 300 }, warnings: [] })),
    removeForgotten: overrides.removeForgotten ?? (async () => {}),
  };
}

describe("scheduleDailyBrevo (#5772)", () => {
  it("campanha ausente (Etapa 5 pulou/falhou, ou --skip brevo) → code 2, nunca chama PUT/GET", async () => {
    let putCalled = false;
    let getCalled = false;
    const deps = makeDeps({
      readPublished: () => null,
      putSchedule: async () => {
        putCalled = true;
        return {};
      },
      getCampaign: async () => {
        getCalled = true;
        return { status: "queued" };
      },
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 2);
    assert.equal(putCalled, false);
    assert.equal(getCalled, false);
  });

  it("campanha sem campaign_id numérico → code 2", async () => {
    const deps = makeDeps({ readPublished: () => draftState({ campaign_id: undefined as unknown as number }) });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 2);
  });

  it("PUT falha → code 3, mensagem inclui o motivo", async () => {
    const deps = makeDeps({
      putSchedule: async () => {
        throw new Error("Brevo API PUT /emailCampaigns/42 falhou (400): bad request");
      },
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 3);
      assert.match(result.reason, /400/);
    }
  });

  it("GET pós-PUT falha (rede) → code 4", async () => {
    const deps = makeDeps({
      getCampaign: async () => {
        throw new Error("timeout");
      },
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 4);
  });

  it("GET pós-PUT não confirma o scheduledAt esperado → code 4 (nunca reporta sucesso a partir só do PUT)", async () => {
    const deps = makeDeps({ getCampaign: async () => ({ status: "draft", scheduledAt: null }) });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 4);
      assert.match(result.reason, /não confirma/);
    }
  });

  it("PUT + GET confirmam → ok com campaignId/scheduledAt/status", async () => {
    const deps = makeDeps();
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.campaignId, 42);
      assert.equal(result.scheduledAt, SCHEDULED_AT);
      assert.equal(result.status, "queued");
    }
  });

  it("putSchedule é chamado com campaignId + scheduledAt corretos", async () => {
    let calledWith: [number, string] | null = null;
    const deps = makeDeps({
      putSchedule: async (campaignId, scheduledAt) => {
        calledWith = [campaignId, scheduledAt];
        return {};
      },
    });
    await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.deepEqual(calledWith, [42, SCHEDULED_AT]);
  });

  it("sucesso → persiste status 'scheduled' + scheduled_at, preservando o resto do estado (#5772)", async () => {
    let written: BrevoDiariaPublished | null = null;
    const deps = makeDeps({
      readPublished: () => draftState({ subject: "Assunto original" }),
      writePublished: (_editionDir, state) => {
        written = state;
      },
    });
    await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.ok(written);
    assert.equal((written as unknown as BrevoDiariaPublished).status, "scheduled");
    assert.equal((written as unknown as BrevoDiariaPublished).scheduled_at, SCHEDULED_AT);
    assert.equal((written as unknown as BrevoDiariaPublished).subject, "Assunto original");
    assert.equal((written as unknown as BrevoDiariaPublished).campaign_id, 42);
  });

  it("falha (GET não confirma) → NUNCA persiste estado 'scheduled'", async () => {
    let writeCalled = false;
    const deps = makeDeps({
      getCampaign: async () => ({ status: "draft", scheduledAt: null }),
      writePublished: () => {
        writeCalled = true;
      },
    });
    await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(writeCalled, false);
  });

  it("#5781 — status já 'scheduled' → retorna ok cedo sem chamar PUT/GET/writePublished de novo", async () => {
    let putCalled = false;
    let getCalled = false;
    let writeCalled = false;
    const deps = makeDeps({
      readPublished: () => draftState({ status: "scheduled", scheduled_at: SCHEDULED_AT }),
      putSchedule: async () => {
        putCalled = true;
        return {};
      },
      getCampaign: async () => {
        getCalled = true;
        return { status: "queued", scheduledAt: SCHEDULED_AT };
      },
      writePublished: () => {
        writeCalled = true;
      },
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.campaignId, 42);
      assert.equal(result.scheduledAt, SCHEDULED_AT);
      assert.equal(result.status, "already_scheduled");
      assert.equal(result.alreadyScheduled, true);
    }
    assert.equal(putCalled, false, "PUT nunca deveria ser chamado — campanha Brevo agendada é imutável");
    assert.equal(getCalled, false);
    assert.equal(writeCalled, false);
  });

  it("#8207 item 3 — status 'scheduled' mas horário GRAVADO diverge do PEDIDO → reagenda (chama PUT), nunca reporta already_scheduled à toa", async () => {
    let putCalled = false;
    const OTHER_SCHEDULED_AT = "2026-08-21T10:00:00.000Z"; // 1h depois do gravado
    const deps = makeDeps({
      readPublished: () => draftState({ status: "scheduled", scheduled_at: SCHEDULED_AT }),
      putSchedule: async () => {
        putCalled = true;
        return {};
      },
      getCampaign: async () => ({ status: "queued", scheduledAt: OTHER_SCHEDULED_AT }),
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, OTHER_SCHEDULED_AT, deps);
    assert.equal(putCalled, true, "horário pedido diverge do gravado — reagendar pelo script precisa de fato reagendar");
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.alreadyScheduled, undefined, "não é o caminho de idempotência — passou pelo PUT de verdade");
      assert.equal(result.scheduledAt, OTHER_SCHEDULED_AT);
    }
  });

  it("#8207 item 2 — --scheduled-at cuja data BRT diverge da data da edição → code 6, nunca chama PUT/GET/checkQuota", async () => {
    let putCalled = false;
    let getCalled = false;
    let quotaCalled = false;
    const deps = makeDeps({
      putSchedule: async () => {
        putCalled = true;
        return {};
      },
      getCampaign: async () => {
        getCalled = true;
        return { status: "queued", scheduledAt: SCHEDULED_AT };
      },
      checkQuota: async () => {
        quotaCalled = true;
        return { check: { ok: true as const, consumed: 0, available: 300 }, warnings: [] };
      },
    });
    // EDITION_DIR data (BRT) = 260821; este scheduledAt cai em 260822.
    const result = await scheduleDailyBrevo(EDITION_DIR, "2026-08-22T09:00:00.000Z", deps);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 6);
      assert.match(result.reason, /allow-other-date/);
    }
    assert.equal(putCalled, false);
    assert.equal(getCalled, false);
    assert.equal(quotaCalled, false);
  });

  it("#8207 item 2 — --allow-other-date libera a divergência de data explicitamente", async () => {
    const deps = makeDeps({
      getCampaign: async () => ({ status: "queued", scheduledAt: "2026-08-22T09:00:00.000Z" }),
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, "2026-08-22T09:00:00.000Z", deps, { allowOtherDate: true });
    assert.equal(result.ok, true);
  });

  it("#5851 — scheduledAt recebido em offset local (-03:00) representando o MESMO instante enviado (Z) → ok, nunca code 4", async () => {
    // Ocorrência real, edição 260821: enviado 09:00Z, a Brevo devolve
    // 06:00-03:00 — mesmo instante, formato diferente (offset local da conta).
    const deps = makeDeps({
      getCampaign: async () => ({ status: "queued", scheduledAt: "2026-08-21T06:00:00.000-03:00" }),
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.scheduledAt, "2026-08-21T06:00:00.000-03:00");
      assert.equal(result.status, "queued");
    }
  });

  it("#5851 — scheduledAt em instante DIFERENTE (mesmo formato Z) → code 4, comparação de instante pega divergência real", async () => {
    const deps = makeDeps({
      getCampaign: async () => ({ status: "queued", scheduledAt: "2026-08-21T10:00:00.000Z" }),
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 4);
  });

  it("#5851 — scheduledAt malformado/NaN → code 4, nunca confirma sucesso por acidente", async () => {
    const deps = makeDeps({
      getCampaign: async () => ({ status: "draft", scheduledAt: "não-é-uma-data" }),
    });
    const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 4);
  });

  it("#5781 — status 'draft'/'test_sent' (ainda não agendado) → segue fluxo normal, chama PUT", async () => {
    for (const status of ["draft", "test_sent"] as const) {
      let putCalled = false;
      const deps = makeDeps({
        readPublished: () => draftState({ status }),
        putSchedule: async () => {
          putCalled = true;
          return {};
        },
      });
      const result = await scheduleDailyBrevo(EDITION_DIR, SCHEDULED_AT, deps);
      assert.equal(putCalled, true, `status=${status} deveria seguir o fluxo normal e chamar PUT`);
      assert.equal(result.ok, true);
    }
  });
});
