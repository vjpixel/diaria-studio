/**
 * lgpd-envio-diaria-16499.test.ts (#16499) — quem pediu exclusão sai das listas
 * da diária da Brevo (`lib/brevo-diaria-lgpd.ts`) e o agendamento não passa sem
 * isso. O caminho do publish está em `publish-daily-brevo-integration-4532`.
 *
 * Formas da Brevo (documentação lida em 28/12/2026):
 * - GET contatos da lista: https://developers.brevo.com/reference/getcontactsfromlist
 * - POST contacts/remove (201): OpenAPI https://api.brevo.com/v3/swagger_definition_v3.yml,
 *   `removeContactFromList` e schema `postContactInfo` (`success`/`failure` opcionais,
 *   e-mails ou IDs; o exemplo `emailsArray` os põe na raiz)
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brevoForgottenListDeps, removeForgottenFromBrevoLists, type ForgottenListDeps } from "../scripts/lib/brevo-diaria-lgpd.ts";
import { appendForgetRequest, forgetSignalPath, loadForgetGuard, type ForgetGuard } from "../scripts/lib/lgpd-forget-ledger.ts";
import { productionDeps, scheduleDailyBrevo, type ScheduleDailyBrevoDeps } from "../scripts/schedule-daily-brevo.ts";
import type { BrevoDiariaPublished } from "../scripts/publish-daily-brevo.ts";

const FORA = "saiu@example.com";
const dir = mkdtempSync(join(tmpdir(), "lgpd-envio-diaria-16499-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const guard = (): ForgetGuard => ({ size: 1, isForgotten: (e) => e.toLowerCase() === FORA, tokenFor: () => "lgpd:x" });

/** Lista com estado: o POST tira os endereços, a releitura reflete. */
function fakeDeps(opts: { response?: unknown; removes?: boolean; postError?: string; lag?: number } = {}) {
  const calls: string[] = [];
  const listas = new Map<number, string[]>();
  let atraso = opts.lag ?? 0;
  let pendente: { id: number; emails: string[] } | null = null;
  const lista = (id: number) => listas.get(id) ?? [FORA, "fica@example.com"];
  const aplicar = (id: number, emails: string[]) => listas.set(id, lista(id).filter((e) => !emails.includes(e)));
  const deps: ForgottenListDeps = {
    listContacts: async (id) => {
      calls.push(`list ${id}`);
      if (pendente && atraso-- <= 0) aplicar(pendente.id, pendente.emails);
      return lista(id);
    },
    removeFromList: async (id, emails) => {
      calls.push(`remove ${id} ${emails.length}`);
      if (opts.removes !== false) pendente = { id, emails };
      if (opts.postError) throw new Error(opts.postError);
      return opts.response;
    },
    loadGuard: guard,
    sleep: async (ms) => void calls.push(`sleep ${ms}`),
  };
  return { deps, calls };
}

describe("removeForgottenFromBrevoLists (#16499)", () => {
  it("tira de cada lista e relê", async () => {
    const { deps, calls } = fakeDeps();
    const logs: string[] = [];
    assert.equal(await removeForgottenFromBrevoLists(deps, [7, 8], (m) => logs.push(m)), 2);
    assert.deepEqual(calls, ["list 7", "remove 7 1", "list 7", "list 8", "remove 8 1", "list 8"]);
    assert.ok(!logs.join("\n").includes(FORA));
  });

  for (const [nome, response] of [
    ["campos na raiz (exemplo oficial)", { success: [FORA], failure: [] }],
    ["corpo vazio", {}],
    ["success com IDs", { contacts: { success: [1], failure: [] } }],
  ] as const) {
    it(`releitura limpa passa, qualquer que seja o corpo: ${nome}`, async () => {
      const { deps } = fakeDeps({ response });
      assert.equal(await removeForgottenFromBrevoLists(deps, [7], () => {}), 1);
    });
  }

  it("POST que lança com a pessoa já fora: segue e registra no log", async () => {
    const { deps } = fakeDeps({ postError: `HTTP 400 para ${FORA}` });
    const logs: string[] = [];
    assert.equal(await removeForgottenFromBrevoLists(deps, [7], (m) => logs.push(m)), 1);
    assert.match(logs.join("\n"), /deu erro, mas a releitura veio limpa.*HTTP 400/);
    assert.ok(!logs.join("\n").includes(FORA));
  });

  // https://developers.brevo.com/reference/getcontactsfromlist (`contacts`, `count`)
  it("releitura sem o array `contacts` não prova a saída: lança", async () => {
    const savedFetch = globalThis.fetch;
    let gets = 0;
    globalThis.fetch = (async (_i: string | URL, init?: RequestInit) => {
      const post = init?.method === "POST";
      const body = post || ++gets > 1 ? {} : { contacts: [{ email: FORA }], count: 1 };
      return new Response(JSON.stringify(body), { status: post ? 201 : 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const deps = { ...brevoForgottenListDeps("brevo_fake"), loadGuard: guard };
      await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), /não deu para reler.*sem o array/);
    } finally {
      globalThis.fetch = savedFetch;
    }
  });

  it("releitura atrasada: espera e tenta uma vez mais", async () => {
    const { deps, calls } = fakeDeps({ lag: 1 });
    assert.equal(await removeForgottenFromBrevoLists(deps, [7], () => {}), 1);
    assert.deepEqual(calls, ["list 7", "remove 7 1", "list 7", "sleep 2000", "list 7"]);
  });

  it("segue na lista: lança sem o endereço", async () => {
    const { deps } = fakeDeps({ removes: false, postError: `HTTP 400 para ${FORA}` });
    await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), (e: Error) => {
      assert.match(e.message, /1 contato\(s\) com pedido de exclusão seguem na lista/);
      assert.ok(!e.message.includes(FORA));
      return true;
    });
  });

  it("releitura que falha lança", async () => {
    const { deps } = fakeDeps();
    let leituras = 0;
    const ler = deps.listContacts;
    deps.listContacts = async (id) => {
      if (++leituras > 1) throw new Error("HTTP 500");
      return ler(id);
    };
    await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), /não deu para reler/);
  });

  it("registro vazio: nenhuma chamada", async () => {
    const { deps, calls } = fakeDeps();
    deps.loadGuard = () => ({ ...guard(), size: 0 });
    assert.equal(await removeForgottenFromBrevoLists(deps, [7], () => {}), 0);
    assert.deepEqual(calls, []);
  });

  it("registro sumido lança, sem chamada", async () => {
    const ledger = join(dir, "sumido", "forget-ledger.jsonl");
    mkdirSync(join(dir, "sumido"), { recursive: true });
    writeFileSync(forgetSignalPath(ledger), "{}\n");
    const { deps, calls } = fakeDeps();
    deps.loadGuard = () => loadForgetGuard(ledger);
    await assert.rejects(removeForgottenFromBrevoLists(deps, [7], () => {}), /registro de exclusões/);
    assert.deepEqual(calls, []);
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
    const { calls } = await agendar({ ...base, terca_list_id: 8, terca_campaign_id: 2 }, async () => {});
    assert.deepEqual(calls.slice(0, 2), ["lgpd 7,8", "put 1"]);
  });

  it("lista de terça sem campanha de terça não é consultada", async () => {
    const { calls } = await agendar({ ...base, terca_list_id: 8 }, async () => {});
    assert.deepEqual(calls, ["lgpd 7", "put 1"]);
  });

  it("de segunda já agendada: a mensagem não diz que nada está agendado", async () => {
    const state = { ...base, status: "scheduled" as const, scheduled_at: AT, terca_list_id: 8, terca_campaign_id: 2 };
    const { result, calls } = await agendar(state, async () => {
      throw new Error("LGPD: falhou.");
    });
    assert.deepEqual(calls, ["lgpd 7,8"]);
    assert.ok(!result.ok && /já estava agendada/.test(result.reason) && !/Nada agendado/.test(result.reason));
  });

  it("falha: exit 8, nada agendado", async () => {
    const { result, calls } = await agendar(base, async () => {
      throw new Error("LGPD: falhou.");
    });
    assert.ok(!result.ok && result.code === 8);
    assert.deepEqual(calls, ["lgpd 7"]);
  });

  it("agendada para outro horário passa pelo guard", async () => {
    const { calls } = await agendar({ ...base, status: "scheduled", scheduled_at: "2026-08-26T10:00:00.000Z" }, async () => {});
    assert.equal(calls[0], "lgpd 7");
  });

  it("productionDeps() traz o guard ligado à Brevo", async () => {
    const root = mkdtempSync(join(dir, "root-"));
    writeFileSync(join(root, "platform.config.json"), JSON.stringify({ brevo_diaria: { api_key_env: "TEST_BREVO_16499" } }));
    const ledger = join(dir, "prod", "forget-ledger.jsonl");
    appendForgetRequest(ledger, FORA, "segredo_teste_16499", AT, "teste");
    const savedEnv = { ...process.env };
    const savedFetch = globalThis.fetch;
    const savedWrite = process.stderr.write;
    Object.assign(process.env, {
      LGPD_FORGET_LEDGER_PATH: ledger,
      POLL_SECRET: "segredo_teste_16499",
      TEST_BREVO_16499: "brevo_fake",
    });
    delete process.env.LGPD_FORGET_KEY;
    const calls: string[] = [];
    let contatos = [FORA];
    // https://developers.brevo.com/reference/getcontactsfromlist (`contacts`, `count`)
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${new URL(String(input)).pathname}`);
      if (method === "POST") contatos = [];
      const body = method === "POST" ? {} : { contacts: contatos.map((email) => ({ email })), count: contatos.length };
      return new Response(JSON.stringify(body), { status: method === "POST" ? 201 : 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await productionDeps(root).removeForgotten([7]);
    } finally {
      globalThis.fetch = savedFetch;
      process.stderr.write = savedWrite;
      process.env = savedEnv;
    }
    assert.deepEqual(calls, [
      "GET /v3/contacts/lists/7/contacts",
      "POST /v3/contacts/lists/7/contacts/remove",
      "GET /v3/contacts/lists/7/contacts",
    ]);
  });

  it("campanha já agendada para este horário: sem chamada", async () => {
    const { calls } = await agendar({ ...base, status: "scheduled", scheduled_at: AT }, async () => {});
    assert.deepEqual(calls, []);
  });
});
