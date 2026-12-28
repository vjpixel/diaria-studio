/**
 * lgpd-envio-diaria-16499.test.ts (#16499) — quem pediu exclusão sai das listas
 * da diária da Brevo (`lib/brevo-diaria-lgpd.ts`) e o agendamento não passa sem
 * isso. O caminho do publish está em `publish-daily-brevo-integration-4532`.
 *
 * Formas da Brevo (documentação lida em 28/12/2026):
 * - GET contatos da lista: https://developers.brevo.com/reference/getcontactsfromlist
 * - POST contacts/remove (201, `contacts.success`/`failure`):
 *   https://developers.brevo.com/reference/removecontactfromlist
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeForgottenFromBrevoLists, type ForgottenListDeps } from "../scripts/lib/brevo-diaria-lgpd.ts";
import { forgetSignalPath, loadForgetGuard, type ForgetGuard } from "../scripts/lib/lgpd-forget-ledger.ts";
import { scheduleDailyBrevo, type ScheduleDailyBrevoDeps } from "../scripts/schedule-daily-brevo.ts";
import type { BrevoDiariaPublished } from "../scripts/publish-daily-brevo.ts";

const FORA = "saiu@example.com";
const dir = mkdtempSync(join(tmpdir(), "lgpd-envio-diaria-16499-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const guard = (): ForgetGuard => ({ size: 1, isForgotten: (e) => e.toLowerCase() === FORA, tokenFor: () => "lgpd:x" });

function fakeDeps(over: Partial<ForgottenListDeps> = {}) {
  const calls: string[] = [];
  const deps: ForgottenListDeps = {
    listContacts: async (id) => (calls.push(`list ${id}`), [FORA, "fica@example.com"]),
    removeFromList: async (id, emails) => (calls.push(`remove ${id} ${emails.length}`), { contacts: { success: emails, failure: [] } }),
    loadGuard: guard,
    ...over,
  };
  return { deps, calls };
}

describe("removeForgottenFromBrevoLists (#16499)", () => {
  it("tira de cada lista", async () => {
    const { deps, calls } = fakeDeps();
    const logs: string[] = [];
    assert.equal(await removeForgottenFromBrevoLists(deps, [7, 8], (m) => logs.push(m)), 2);
    assert.deepEqual(calls, ["list 7", "remove 7 1", "list 8", "remove 8 1"]);
    assert.ok(!logs.join("\n").includes(FORA));
  });

  it("registro vazio: nenhuma chamada", async () => {
    const { deps, calls } = fakeDeps({ loadGuard: () => ({ ...guard(), size: 0 }) });
    assert.equal(await removeForgottenFromBrevoLists(deps, [7], () => {}), 0);
    assert.deepEqual(calls, []);
  });

  it("registro sumido lança, sem chamada", async () => {
    const ledger = join(dir, "sumido", "forget-ledger.jsonl");
    mkdirSync(join(dir, "sumido"), { recursive: true });
    writeFileSync(forgetSignalPath(ledger), "{}\n");
    const { deps, calls } = fakeDeps({ loadGuard: () => loadForgetGuard(ledger) });
    await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), /registro de exclusões/);
    assert.deepEqual(calls, []);
  });

  it("erro da Brevo lança sem o endereço", async () => {
    const { deps } = fakeDeps({
      removeFromList: async () => {
        throw new Error(`HTTP 400 para ${FORA}`);
      },
    });
    await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), (e: Error) => {
      assert.match(e.message, /falha ao tirar 1 contato/);
      assert.ok(!e.message.includes(FORA));
      return true;
    });
  });
});

describe("scheduleDailyBrevo × exclusão (#16499)", () => {
  const AT = "2026-08-26T09:00:00.000Z";
  const base: BrevoDiariaPublished = {
    campaign_id: 1,
    subject: "s",
    preview_text: "p",
    status: "draft",
    list_id: 7,
    created_at: AT,
  };

  async function agendar(state: BrevoDiariaPublished, removeForgotten: (ids: number[]) => Promise<void>) {
    const calls: string[] = [];
    const deps: ScheduleDailyBrevoDeps = {
      readPublished: () => state,
      writePublished: () => {},
      putSchedule: async (id) => void calls.push(`put ${id}`),
      getCampaign: async () => ({ status: "queued", scheduledAt: AT }),
      checkQuota: async () => ({ check: { ok: true, consumed: 0, available: 300 }, warnings: [] }),
      removeForgotten: async (ids) => {
        calls.push(`lgpd ${ids.join(",")}`);
        await removeForgotten(ids);
      },
    };
    const result = await scheduleDailyBrevo(join(dir, "edicao"), AT, deps, { now: new Date("2026-08-25T00:00:00Z") });
    return { result, calls };
  }

  it("confere as duas listas antes do PUT", async () => {
    const { calls } = await agendar({ ...base, terca_list_id: 8 }, async () => {});
    assert.deepEqual(calls, ["lgpd 7,8", "put 1"]);
  });

  it("falha: exit 8, nada agendado", async () => {
    const { result, calls } = await agendar(base, async () => {
      throw new Error("LGPD: falhou.");
    });
    assert.ok(!result.ok && result.code === 8);
    assert.deepEqual(calls, ["lgpd 7"]);
  });

  it("campanha já agendada: sem chamada", async () => {
    const { calls } = await agendar({ ...base, status: "scheduled", scheduled_at: AT }, async () => {});
    assert.deepEqual(calls, []);
  });
});
