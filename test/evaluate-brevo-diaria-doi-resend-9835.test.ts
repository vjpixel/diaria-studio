/**
 * test/evaluate-brevo-diaria-doi-resend-9835.test.ts (#9835)
 *
 * Regressão: contato `in_brevo` que cumpre a regra de promoção por abertura
 * mas já existe no Kit como `inactive` caía em `await_self_confirmation`
 * (#8728) e ficava preso na Brevo sem ação nenhuma (15 contatos em
 * 07/10/2026). Decisão do editor: reenviar o double opt-in (vínculo ao
 * designer form de DOI), no máximo 1 tentativa a cada DOI_RESEND_INTERVAL_DAYS
 * (só o 201 envia e-mail; depois dele as tentativas respondem 200, #9986),
 * nunca pra cancelled/bounced/complained, nunca forçando `state`.
 *
 * Sem rede: `globalThis.fetch` é substituído em todos os casos.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runEvaluation,
  shouldResendKitDoi,
  resendKitDoi,
  isKitDoiResendCounted,
  isPermanentKitDoiFailure,
  decideDoiPermanentFailureScope,
  probeKitDoiFormExists,
  KIT_DOI_NOOP_RELINK,
  mensagemDoiNoopSemRelink,
} from "../scripts/evaluate-brevo-diaria.ts";
import {
  findContact,
  needsDoiResend,
  markDoiResent,
  markDoiResendNoop,
  markDoiResendFailed,
  lastDoiResendAttemptAt,
  DOI_RESEND_INTERVAL_DAYS,
  AWAITING_KIT_CONFIRMATION_STALE_DAYS,
  type BrevoDiariaContact,
} from "../scripts/lib/brevo-diaria-store.ts";

const DOI_FORM = "9897918";
const NOW = "2026-10-07T12:00:00.000Z";
const daysAgo = (d: number, from = NOW) => new Date(Date.parse(from) - d * 86_400_000).toISOString();

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function contact(email: string, overrides: Partial<BrevoDiariaContact> = {}): BrevoDiariaContact {
  return {
    email,
    beehiiv_subscription_id: `sub_${email}`,
    status: "in_brevo",
    opens_count: 0,
    sends_count: 0,
    last_open_rate: null,
    added_at: "2026-07-01T00:00:00.000Z",
    last_evaluated_at: null,
    ...overrides,
  };
}

function brevoStatsRes(opens: number, sends: number): Response {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => ({ campaignId: i + 1 }));
  return jsonRes(200, { statistics: { messagesSent: ids(sends), opened: ids(opens) } });
}

interface FakeKit {
  state: string;
  formStatus?: number;
  /** #10051 — status do GET /forms/{id}/subscribers (probe de existência do form). */
  formProbeStatus?: number;
  opens?: number;
  sends?: number;
}

/** Instala um fetch falso e devolve os contadores de chamadas ao Kit. */
function installFetch(k: FakeKit) {
  const calls = { formPosts: [] as string[], subscriberPosts: 0, formProbes: 0 };
  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    if (u.includes("/forms/") && method === "POST") {
      calls.formPosts.push(u);
      return jsonRes(k.formStatus ?? 201, { subscriber: { id: 77 } });
    }
    if (u.includes("/forms/") && method === "GET") {
      calls.formProbes++;
      return jsonRes(k.formProbeStatus ?? 200, { subscribers: [], pagination: { has_next_page: false } });
    }
    if (u.includes("api.kit.com/v4/subscribers") && u.includes("email_address=")) {
      const email = new URL(u).searchParams.get("email_address") ?? "leitor@x.com";
      return jsonRes(200, {
        subscribers: [{ id: 77, email_address: email, state: k.state, created_at: "2026-09-01T00:00:00.000Z" }],
      });
    }
    if (u.includes("api.kit.com") && method !== "GET") {
      calls.subscriberPosts++;
      return jsonRes(200, { subscriber: { id: 77, email_address: "leitor@x.com", state: k.state, created_at: "x" } });
    }
    return brevoStatsRes(k.opens ?? 3, k.sends ?? 3);
  }) as typeof fetch;
  return calls;
}

async function run(c: BrevoDiariaContact | BrevoDiariaContact[], opts: { push?: boolean; kitDoiFormId?: string; log?: (m: string) => void } = {}) {
  const contacts = Array.isArray(c) ? c : [c];
  return runEvaluation({
    apoiadores: "sem-protecao",
    contacts,
    store: { contacts },
    push: opts.push ?? true,
    publicationId: "pub_1",
    beehiivApiKey: "bkey",
    brevoApiKey: "brkey",
    listId: 7,
    log: opts.log ?? (() => {}),
    kitApiKey: "kkey",
    kitDoiFormId: "kitDoiFormId" in opts ? opts.kitDoiFormId : DOI_FORM,
  });
}

describe("needsDoiResend / markDoiResent — puras (#9835)", () => {
  it("intervalo default é o mesmo prazo do alarme de espera (7 dias)", () => {
    assert.equal(DOI_RESEND_INTERVAL_DAYS, AWAITING_KIT_CONFIRMATION_STALE_DAYS);
    assert.equal(DOI_RESEND_INTERVAL_DAYS, 7);
  });
  it("nunca reenviado → true", () => {
    assert.equal(needsDoiResend(contact("a@x.com"), NOW), true);
  });
  it("reenviado há menos de 7 dias → false", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(6.9) }), NOW), false);
  });
  it("reenviado há 7 dias ou mais → true", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(7) }), NOW), true);
  });
  it("timestamp ilegível → false (na dúvida não reenvia)", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: "lixo" }), NOW), false);
  });
  it("contato fora de in_brevo → false", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { status: "promoted_beehiiv" }), NOW), false);
  });
  it("markDoiResent grava o timestamp só no contato in_brevo certo", () => {
    const store = { contacts: [contact("a@x.com"), contact("b@x.com")] };
    const out = markDoiResent(store, "A@x.com", NOW);
    assert.equal(findContact(out, "a@x.com")!.doi_resent_at, NOW);
    assert.equal(findContact(out, "b@x.com")!.doi_resent_at, undefined);
  });
});

describe("shouldResendKitDoi — pura (#9835)", () => {
  const base = { qualifiesByOpenRate: true, kitState: "inactive", contact: contact("a@x.com"), now: NOW };
  it("qualifica + inactive + sem reenvio anterior → true", () => {
    assert.equal(shouldResendKitDoi(base), true);
  });
  it("não qualifica por abertura → false", () => {
    assert.equal(shouldResendKitDoi({ ...base, qualifiesByOpenRate: false }), false);
  });
  for (const state of ["cancelled", "bounced", "complained", "active"]) {
    it(`estado ${state} no Kit → false`, () => {
      assert.equal(shouldResendKitDoi({ ...base, kitState: state }), false);
    });
  }
  it("já reenviado há menos de 7 dias → false", () => {
    assert.equal(shouldResendKitDoi({ ...base, contact: contact("a@x.com", { doi_resent_at: daysAgo(2) }) }), false);
  });
});

describe("resendKitDoi (#9835)", () => {
  it("form de sistema é recusado sem chamar a API", async () => {
    let calls = 0;
    const r = await resendKitDoi({
      subscriberId: 1,
      apiKey: "k",
      formId: "9839463",
      fetchImpl: (async () => {
        calls++;
        return jsonRes(201, {});
      }) as typeof fetch,
    });
    assert.equal(r.ok, false);
    assert.equal(calls, 0);
  });
  it("2xx → ok; POST vai pra /forms/{form}/subscribers/{id}", async () => {
    const urls: string[] = [];
    const r = await resendKitDoi({
      subscriberId: 77,
      apiKey: "k",
      formId: DOI_FORM,
      fetchImpl: (async (u: string | URL) => {
        urls.push(String(u));
        return jsonRes(201, {});
      }) as typeof fetch,
    });
    assert.equal(r.ok, true);
    assert.match(urls[0]!, /\/forms\/9897918\/subscribers\/77$/);
  });
  it("não-2xx → ok:false com motivo", async () => {
    const r = await resendKitDoi({
      subscriberId: 77,
      apiKey: "k",
      formId: DOI_FORM,
      fetchImpl: (async () => jsonRes(422, { errors: ["x"] })) as typeof fetch,
    });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.reason, /422/);
  });
});

describe("runEvaluation — reenvio do DOI no ramo await_self_confirmation (#9835)", () => {
  const origFetch = globalThis.fetch;

  it("qualifica + inactive + sem cancelamento → reenvia 1x, grava doi_resent_at, nunca POST em /subscribers", async () => {
    const calls = installFetch({ state: "inactive" });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(calls.formPosts.length, 1);
      assert.match(calls.formPosts[0]!, /\/forms\/9897918\/subscribers\/77$/);
      assert.equal(calls.subscriberPosts, 0, "nunca tenta ativar à força");
      assert.equal(result.doiResent, 1);
      assert.equal(result.awaitingKitConfirmation, 1);
      assert.equal(result.failed, 0);
      const stored = findContact(result.store, "leitor@x.com")!;
      assert.equal(stored.status, "in_brevo");
      assert.ok(stored.doi_resent_at);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("já reenviado há menos de 7 dias → não reenvia", async () => {
    const calls = installFetch({ state: "inactive" });
    try {
      const recent = new Date(Date.now() - 2 * 86_400_000).toISOString();
      const result = await run(contact("leitor@x.com", { doi_resent_at: recent }));
      assert.equal(calls.formPosts.length, 0);
      assert.equal(result.doiResent, 0);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, recent);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("reenviado há mais de 7 dias → reenvia de novo", async () => {
    const calls = installFetch({ state: "inactive" });
    try {
      const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
      const result = await run(contact("leitor@x.com", { doi_resent_at: old }));
      assert.equal(calls.formPosts.length, 1);
      assert.equal(result.doiResent, 1);
      assert.notEqual(findContact(result.store, "leitor@x.com")!.doi_resent_at, old);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("não qualifica por abertura → nem chega ao Kit, não reenvia", async () => {
    const calls = installFetch({ state: "inactive", opens: 0, sends: 3 });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(calls.formPosts.length, 0);
      assert.equal(result.doiResent, 0);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  for (const state of ["cancelled", "bounced", "complained"]) {
    it(`Kit ${state} → aguarda sem reenviar`, async () => {
      const calls = installFetch({ state });
      try {
        const result = await run(contact("leitor@x.com"));
        assert.equal(calls.formPosts.length, 0);
        assert.equal(result.doiResent, 0);
        assert.equal(result.awaitingKitConfirmation, 1);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }

  it("dry-run → nenhuma escrita no Kit, store sem doi_resent_at", async () => {
    const calls = installFetch({ state: "inactive" });
    try {
      const result = await run(contact("leitor@x.com"), { push: false });
      assert.equal(calls.formPosts.length, 0);
      assert.equal(calls.subscriberPosts, 0);
      assert.equal(result.doiResent, 0);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("sem kitDoiFormId → comportamento do #8728 preservado (só aguarda)", async () => {
    const calls = installFetch({ state: "inactive" });
    try {
      const result = await run(contact("leitor@x.com"), { kitDoiFormId: undefined });
      assert.equal(calls.formPosts.length, 0);
      assert.equal(result.doiResent, 0);
      assert.equal(result.awaitingKitConfirmation, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("vínculo falha → warn + failed, sem doi_resent_at, rodada segue", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 500 });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(calls.formPosts.length, 1);
      assert.equal(result.doiResent, 0);
      assert.equal(result.failed, 1);
      assert.match(result.failedContacts[0]!.reason, /falha ao reenviar double opt-in do Kit/);
      const stored = findContact(result.store, "leitor@x.com")!;
      assert.equal(stored.status, "in_brevo");
      assert.equal(stored.doi_resent_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("vínculo com 429 → failed marcado kitRateLimited (#9291)", async () => {
    installFetch({ state: "inactive", formStatus: 429 });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(result.failed, 1);
      assert.equal(result.failedContacts[0]!.kitRateLimited, true);
      assert.equal(result.kitRateLimited, 1);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("exceção de rede no vínculo → failed, sem doi_resent_at, nunca lança", async () => {
    installFetch({ state: "inactive" });
    const inner = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes("/forms/")) throw new Error("ECONNRESET");
      return inner(url, init);
    }) as typeof fetch;
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(result.failed, 1);
      assert.match(result.failedContacts[0]!.reason, /ECONNRESET/);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("form de sistema no config → 1 warn por rodada, zero vínculo, zero failed (nunca N falhas idênticas)", async () => {
    const calls = installFetch({ state: "inactive" });
    const logs: string[] = [];
    try {
      const result = await run([contact("leitor@x.com"), contact("leitor2@x.com")], { kitDoiFormId: "9839463", log: (m) => logs.push(m) });
      assert.equal(calls.formPosts.length, 0);
      assert.equal(result.failed, 0);
      assert.equal(result.doiResent, 0);
      assert.equal(logs.filter((l) => l.includes("reenvio do double opt-in desligado")).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // #9945 — regressão: 200 ("já vinculado ao form") é 2xx mas o Kit não envia
  // e-mail; antes contava em doiResent e gravava doi_resent_at. Só 201 conta.
  it("vínculo 200 (já vinculado) NÃO conta como reenvio nem grava doi_resent_at, e não é falha (#9945)", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 200 });
    const logs: string[] = [];
    try {
      const result = await run(contact("leitor@x.com"), { log: (m) => logs.push(m) });
      assert.equal(calls.formPosts.length, 1);
      assert.equal(result.doiResent, 0);
      assert.equal(result.failed, 0);
      assert.equal(result.awaitingKitConfirmation, 1);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, undefined);
      assert.ok(logs.some((l) => l.includes("HTTP 200") && l.includes("NÃO reenviado") && l.includes("#9945")));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("vínculo 200 com reenvio antigo no store → doi_resent_at antigo preservado, sem contar (#9945)", async () => {
    installFetch({ state: "inactive", formStatus: 200 });
    try {
      const old = new Date(Date.now() - 8 * 86_400_000).toISOString();
      const result = await run(contact("leitor@x.com", { doi_resent_at: old }));
      assert.equal(result.doiResent, 0);
      assert.equal(findContact(result.store, "leitor@x.com")!.doi_resent_at, old);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("vínculo 201 (vínculo novo) conta como reenvio e grava doi_resent_at (#9945)", async () => {
    installFetch({ state: "inactive", formStatus: 201 });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(result.doiResent, 1);
      assert.ok(findContact(result.store, "leitor@x.com")!.doi_resent_at);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("isKitDoiResendCounted: só 201 conta (#9945)", () => {
    assert.equal(isKitDoiResendCounted(201), true);
    for (const s of [200, 202, 204, 299]) assert.equal(isKitDoiResendCounted(s), false);
  });

  it("qualifica mas está dentro da janela → log com o motivo do não-reenvio", async () => {
    installFetch({ state: "inactive" });
    const logs: string[] = [];
    try {
      const recent = new Date(Date.now() - 86_400_000).toISOString();
      await run(contact("leitor@x.com", { doi_resent_at: recent }), { log: (m) => logs.push(m) });
      assert.ok(logs.some((l) => l.includes("NÃO reenviado") && l.includes(recent)));
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// #9979 — regressão: depois do #9945 o 200 deixou de gravar `doi_resent_at`,
// então um contato com 1 reenvio 201 antigo era re-chamado em TODA rodada
// (needsDoiResend preso no 201 vencido). O 200 grava `doi_resend_noop_at` e o
// intervalo vale pra tentativa mais recente entre os dois marcadores.
describe("needsDoiResend com doi_resend_noop_at — puras (#9979)", () => {
  it("201 vencido + noop recente → false", () => {
    assert.equal(
      needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(30), doi_resend_noop_at: daysAgo(1) }), NOW),
      false,
    );
  });
  it("201 vencido + noop vencido → true (sem teto de reenvios)", () => {
    assert.equal(
      needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(30), doi_resend_noop_at: daysAgo(7) }), NOW),
      true,
    );
  });
  it("só noop (sem 201) respeita o intervalo", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resend_noop_at: daysAgo(3) }), NOW), false);
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resend_noop_at: daysAgo(8) }), NOW), true);
  });
  it("store antigo sem o campo → comportamento do #9835 inalterado", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(8) }), NOW), true);
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(2) }), NOW), false);
  });
  it("noop ilegível → false (fail-safe do anti-spam)", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(30), doi_resend_noop_at: "lixo" }), NOW), false);
  });
  it("markDoiResendNoop grava só o noop, sem tocar doi_resent_at, só no contato in_brevo certo", () => {
    const old = daysAgo(30);
    const store = { contacts: [contact("a@x.com", { doi_resent_at: old }), contact("b@x.com")] };
    const out = markDoiResendNoop(store, "A@x.com", NOW);
    assert.equal(findContact(out, "a@x.com")!.doi_resend_noop_at, NOW);
    assert.equal(findContact(out, "a@x.com")!.doi_resent_at, old);
    assert.equal(findContact(out, "b@x.com")!.doi_resend_noop_at, undefined);
    const promoted = markDoiResendNoop({ contacts: [contact("c@x.com", { status: "promoted_beehiiv" })] }, "c@x.com", NOW);
    assert.equal(findContact(promoted, "c@x.com")!.doi_resend_noop_at, undefined);
  });
  it("lastDoiResendAttemptAt devolve o mais recente", () => {
    assert.equal(lastDoiResendAttemptAt({}), undefined);
    assert.equal(lastDoiResendAttemptAt({ doi_resent_at: daysAgo(9) }), daysAgo(9));
    assert.equal(lastDoiResendAttemptAt({ doi_resent_at: daysAgo(9), doi_resend_noop_at: daysAgo(1) }), daysAgo(1));
    assert.equal(lastDoiResendAttemptAt({ doi_resent_at: daysAgo(1), doi_resend_noop_at: daysAgo(9) }), daysAgo(1));
  });
});

describe("runEvaluation — sequência 201 → 200 → 200 respeita o intervalo (#9979)", () => {
  const origFetch = globalThis.fetch;
  const ago = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

  it("201, depois 200 fora do intervalo chama 1x, e o 200 seguinte dentro do intervalo não chama de novo", async () => {
    // Rodada 1 — 201: reenvio real.
    let calls = installFetch({ state: "inactive", formStatus: 201 });
    try {
      const r1 = await run(contact("leitor@x.com"));
      assert.equal(calls.formPosts.length, 1);
      assert.equal(r1.doiResent, 1);
      // O tempo passa: o 201 fica fora do intervalo.
      const afterOne = { ...findContact(r1.store, "leitor@x.com")!, doi_resent_at: ago(DOI_RESEND_INTERVAL_DAYS + 1) };

      // Rodada 2 — 200 (já vinculado): chama, não conta, grava o noop.
      calls = installFetch({ state: "inactive", formStatus: 200 });
      const r2 = await run(afterOne);
      assert.equal(calls.formPosts.length, 1);
      assert.equal(r2.doiResent, 0);
      assert.equal(r2.failed, 0);
      const afterTwo = findContact(r2.store, "leitor@x.com")!;
      assert.equal(afterTwo.doi_resent_at, afterOne.doi_resent_at, "200 não toca doi_resent_at");
      assert.ok(afterTwo.doi_resend_noop_at, "200 grava doi_resend_noop_at");

      // Rodada 3 — dentro do intervalo do noop: NÃO chama o Kit de novo.
      calls = installFetch({ state: "inactive", formStatus: 200 });
      const logs: string[] = [];
      const r3 = await run(afterTwo, { log: (m) => logs.push(m) });
      assert.equal(calls.formPosts.length, 0, "dentro do intervalo não re-chama (bug do #9979)");
      assert.equal(r3.doiResent, 0);
      assert.ok(logs.some((l) => l.includes("NÃO reenviado") && l.includes(afterTwo.doi_resend_noop_at!)));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("noop fora do intervalo → chama de novo (sem teto de reenvios)", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 201 });
    try {
      const r = await run(
        contact("leitor@x.com", {
          doi_resent_at: ago(30),
          doi_resend_noop_at: ago(DOI_RESEND_INTERVAL_DAYS + 1),
        }),
      );
      assert.equal(calls.formPosts.length, 1);
      assert.equal(r.doiResent, 1, "201 volta a contar normalmente");
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// #9986 (a) — regressão: o 200 (noop) não tinha contador agregado; o resumo
// dizia "0 com double opt-in reenviado" e os N noops só apareciam no log por
// contato.
describe("runEvaluation — contador agregado de noops do reenvio DOI (#9986)", () => {
  const origFetch = globalThis.fetch;

  it("200 entra em doiResendNoop (não em doiResent nem failed) e aparece no resumo", async () => {
    installFetch({ state: "inactive", formStatus: 200 });
    try {
      const result = await run([contact("leitor@x.com"), contact("leitor2@x.com")]);
      assert.equal(result.doiResendNoop, 2);
      assert.equal(result.doiResent, 0);
      assert.equal(result.failed, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("201 conta só em doiResent; doiResendNoop fica 0", async () => {
    installFetch({ state: "inactive", formStatus: 201 });
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(result.doiResent, 1);
      assert.equal(result.doiResendNoop, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("dentro do intervalo (sem chamada ao Kit) não conta como noop", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 200 });
    try {
      const result = await run(contact("leitor@x.com", { doi_resend_noop_at: new Date(Date.now() - 86_400_000).toISOString() }));
      assert.equal(calls.formPosts.length, 0);
      assert.equal(result.doiResendNoop, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("o resumo do main() imprime o contador de noops", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../scripts/evaluate-brevo-diaria.ts", import.meta.url), "utf8");
    assert.match(src, /\$\{result\.doiResendNoop\} tentativa\(s\) de reenvio sem e-mail/);
  });
});

// #9986 (c) — regressão: falha permanente (404/422) não gravava marcador, e o
// mesmo contato somava failed++ + warn em TODA rodada, sem backoff.
describe("reenvio DOI — backoff de falha permanente (#9986)", () => {
  const origFetch = globalThis.fetch;

  it("isPermanentKitDoiFailure: 4xx exceto 401/403/408/429; 5xx e sem status são transitórios", () => {
    for (const s of [400, 404, 410, 422]) assert.equal(isPermanentKitDoiFailure(s), true, String(s));
    for (const s of [undefined, 401, 403, 408, 429, 500, 502, 503, 200, 201]) {
      assert.equal(isPermanentKitDoiFailure(s), false, String(s));
    }
  });

  // Self-review do PR #10005: 401/403 são falha de credencial/config (global),
  // não do contato — uma chave revogada não pode suprimir 7 dias de tentativas
  // de cada contato elegível depois de corrigida.
  for (const status of [401, 403]) {
    it(`${status} (credencial/config) → failed, mas NÃO grava marcador; a rodada seguinte tenta de novo`, async () => {
      let calls = installFetch({ state: "inactive", formStatus: status });
      try {
        const r1 = await run(contact("leitor@x.com"));
        assert.equal(calls.formPosts.length, 1);
        assert.equal(r1.failed, 1);
        const after = findContact(r1.store, "leitor@x.com")!;
        assert.equal(after.doi_resend_failed_at, undefined, "falha global não entra no backoff por contato");

        calls = installFetch({ state: "inactive", formStatus: 201 });
        const r2 = await run(after);
        assert.equal(calls.formPosts.length, 1, "chave corrigida: re-tenta já na rodada seguinte");
        assert.equal(r2.doiResent, 1);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }

  it("needsDoiResend respeita doi_resend_failed_at como as outras tentativas", () => {
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resend_failed_at: daysAgo(2) }), NOW), false);
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resend_failed_at: daysAgo(7) }), NOW), true);
    assert.equal(needsDoiResend(contact("a@x.com", { doi_resend_failed_at: "lixo" }), NOW), false);
    assert.equal(
      needsDoiResend(contact("a@x.com", { doi_resent_at: daysAgo(30), doi_resend_failed_at: daysAgo(1) }), NOW),
      false,
    );
  });

  it("lastDoiResendAttemptAt considera a falha permanente", () => {
    assert.equal(lastDoiResendAttemptAt({ doi_resend_failed_at: daysAgo(3) }), daysAgo(3));
    assert.equal(
      lastDoiResendAttemptAt({ doi_resent_at: daysAgo(9), doi_resend_noop_at: daysAgo(5), doi_resend_failed_at: daysAgo(1) }),
      daysAgo(1),
    );
    assert.equal(lastDoiResendAttemptAt({ doi_resent_at: "lixo", doi_resend_failed_at: daysAgo(2) }), daysAgo(2));
  });

  it("markDoiResendFailed grava só o marcador de falha, só no contato in_brevo", () => {
    const store = { contacts: [contact("a@x.com", { doi_resent_at: daysAgo(30) }), contact("b@x.com")] };
    const out = markDoiResendFailed(store, "A@x.com", NOW);
    assert.equal(findContact(out, "a@x.com")!.doi_resend_failed_at, NOW);
    assert.equal(findContact(out, "a@x.com")!.doi_resent_at, daysAgo(30));
    assert.equal(findContact(out, "b@x.com")!.doi_resend_failed_at, undefined);
    const promoted = markDoiResendFailed({ contacts: [contact("c@x.com", { status: "promoted_beehiiv" })] }, "c@x.com", NOW);
    assert.equal(findContact(promoted, "c@x.com")!.doi_resend_failed_at, undefined);
  });

  for (const status of [404, 422]) {
    it(`${status} → failed na 1ª rodada, grava doi_resend_failed_at, e a rodada seguinte NÃO chama o Kit nem soma failed`, async () => {
      let calls = installFetch({ state: "inactive", formStatus: status });
      try {
        const r1 = await run(contact("leitor@x.com"));
        assert.equal(calls.formPosts.length, 1);
        assert.equal(r1.failed, 1);
        assert.equal(r1.doiResent, 0);
        assert.equal(r1.doiResendNoop, 0);
        const after = findContact(r1.store, "leitor@x.com")!;
        assert.ok(after.doi_resend_failed_at, "falha permanente grava o marcador de backoff");
        assert.equal(after.doi_resent_at, undefined);

        calls = installFetch({ state: "inactive", formStatus: status });
        const r2 = await run(after);
        assert.equal(calls.formPosts.length, 0, "backoff: não re-chama dentro do intervalo");
        assert.equal(r2.failed, 0, "backoff: não soma failed de novo");
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }

  it("falha permanente fora do intervalo → tenta de novo", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 201 });
    try {
      const old = new Date(Date.now() - (DOI_RESEND_INTERVAL_DAYS + 1) * 86_400_000).toISOString();
      const r = await run(contact("leitor@x.com", { doi_resend_failed_at: old }));
      assert.equal(calls.formPosts.length, 1);
      assert.equal(r.doiResent, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("5xx (transitória) não grava marcador: a rodada seguinte tenta de novo", async () => {
    installFetch({ state: "inactive", formStatus: 503 });
    try {
      const r = await run(contact("leitor@x.com"));
      assert.equal(r.failed, 1);
      assert.equal(findContact(r.store, "leitor@x.com")!.doi_resend_failed_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("429 não grava marcador (#9291 — volta na próxima rodada)", async () => {
    installFetch({ state: "inactive", formStatus: 429 });
    try {
      const r = await run(contact("leitor@x.com"));
      assert.equal(findContact(r.store, "leitor@x.com")!.doi_resend_failed_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// #10023 — regressão: o POST /forms/{formId}/subscribers/{id} do Kit também
// responde 404/422 quando o FORM não existe (apagado, ID errado). O #9986
// tratava isso como falha do contato e gravava `doi_resend_failed_at` em todo
// elegível da rodada; corrigido o ID, ninguém era tentado por 7 dias.
describe("reenvio DOI — form inexistente é falha global, não backoff por contato (#10023)", () => {
  const origFetch = globalThis.fetch;

  it("decideDoiPermanentFailureScope: ≥2 falhas iguais sem 2xx → global; resto → per_contact", () => {
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [404, 404], successes: 0 }), "global");
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [422, 422, 422], successes: 0 }), "global");
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [404], successes: 0 }), "per_contact");
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [404, 404], successes: 1 }), "per_contact");
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [404, 422], successes: 0 }), "per_contact");
    assert.equal(decideDoiPermanentFailureScope({ permanentFailureStatuses: [], successes: 0 }), "per_contact");
  });

  for (const status of [404, 422]) {
    it(`form inexistente (${status} em todas as tentativas) → nenhum contato marcado, warn agregado, rodada seguinte re-tenta`, async () => {
      let calls = installFetch({ state: "inactive", formStatus: status, formProbeStatus: 404 });
      const logs: string[] = [];
      try {
        const emails = ["a@x.com", "b@x.com", "c@x.com"];
        const r1 = await run(emails.map((e) => contact(e)), { log: (m) => logs.push(m) });
        assert.equal(calls.formPosts.length, 3);
        assert.equal(r1.failed, 3, "segue contando como falha da rodada");
        for (const e of emails) {
          assert.equal(findContact(r1.store, e)!.doi_resend_failed_at, undefined, `${e} não entra no backoff`);
        }
        assert.equal(logs.filter((l) => l.includes("falha GLOBAL de config") && l.includes("#10023")).length, 1);
        assert.equal(calls.formProbes, 1, "probe de existência do form roda 1x por rodada, não por contato (#10051)");

        // Editor corrige o KIT_DOI_FORM_ID: a rodada seguinte já tenta todo mundo.
        calls = installFetch({ state: "inactive", formStatus: 201 });
        const r2 = await run(emails.map((e) => findContact(r1.store, e)!));
        assert.equal(calls.formPosts.length, 3, "nenhum contato ficou 7 dias sem tentativa");
        assert.equal(r2.doiResent, 3);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }

  it("404 de um contato com 2xx de outro na mesma rodada → form existe, só o 404 entra no backoff", async () => {
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("/forms/") && method === "POST") return jsonRes(u.endsWith("/subscribers/77") ? 404 : 201, {});
      if (u.includes("api.kit.com/v4/subscribers") && u.includes("email_address=")) {
        const email = new URL(u).searchParams.get("email_address")!;
        const id = email === "bad@x.com" ? 77 : 88;
        return jsonRes(200, { subscribers: [{ id, email_address: email, state: "inactive", created_at: "2026-09-01T00:00:00.000Z" }] });
      }
      return brevoStatsRes(3, 3);
    }) as typeof fetch;
    try {
      const r = await run([contact("bad@x.com"), contact("good@x.com")]);
      assert.equal(r.doiResent, 1);
      assert.equal(r.failed, 1);
      assert.ok(findContact(r.store, "bad@x.com")!.doi_resend_failed_at, "404 do contato entra no backoff");
      assert.equal(findContact(r.store, "good@x.com")!.doi_resend_failed_at, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// #10051 — regressão: em regime estável uma rodada pode ter só 2 elegíveis,
// ambos com 422 por problema DELES. A heurística do #10023 (≥2 falhas iguais,
// nenhum 2xx) chamava isso de form inexistente todo dia: ninguém entrava no
// backoff, re-tentativa diária + warn falso. Agora a existência do form é
// confirmada (1 GET por rodada) antes de declarar `global`.
describe("reenvio DOI — form confirmado existe: falhas iguais são dos contatos (#10051)", () => {
  const origFetch = globalThis.fetch;

  it("decideDoiPermanentFailureScope: formExists=exists derruba global; missing/unknown mantêm a heurística", () => {
    const base = { permanentFailureStatuses: [422, 422], successes: 0 };
    assert.equal(decideDoiPermanentFailureScope({ ...base, formExists: "exists" }), "per_contact");
    assert.equal(decideDoiPermanentFailureScope({ ...base, formExists: "missing" }), "global");
    assert.equal(decideDoiPermanentFailureScope({ ...base, formExists: "unknown" }), "global");
    assert.equal(decideDoiPermanentFailureScope(base), "global");
  });

  it("probeKitDoiFormExists: 2xx → exists, 404 → missing, outro status/exceção → unknown; GET read-only no endpoint do form", async () => {
    const urls: string[] = [];
    const mk = (status: number) =>
      (async (url: string | URL, init?: RequestInit) => {
        urls.push(`${init?.method} ${String(url)}`);
        return jsonRes(status, {});
      }) as typeof fetch;
    assert.equal(await probeKitDoiFormExists({ formId: DOI_FORM, apiKey: "k", fetchImpl: mk(200) }), "exists");
    assert.equal(await probeKitDoiFormExists({ formId: DOI_FORM, apiKey: "k", fetchImpl: mk(404) }), "missing");
    assert.equal(await probeKitDoiFormExists({ formId: DOI_FORM, apiKey: "k", fetchImpl: mk(500) }), "unknown");
    assert.equal(await probeKitDoiFormExists({ formId: DOI_FORM, apiKey: "k", fetchImpl: mk(401) }), "unknown");
    const boom = (async () => {
      throw new Error("rede");
    }) as typeof fetch;
    assert.equal(await probeKitDoiFormExists({ formId: DOI_FORM, apiKey: "k", fetchImpl: boom }), "unknown");
    assert.ok(urls.every((u) => u.startsWith("GET ") && u.includes(`/forms/${DOI_FORM}/subscribers`)));
  });

  it("dois contatos com 422 em rodadas seguidas, nenhum outro elegível → entram no backoff; sem warn de form inexistente", async () => {
    let calls = installFetch({ state: "inactive", formStatus: 422, formProbeStatus: 200 });
    const logs: string[] = [];
    try {
      const emails = ["a@x.com", "b@x.com"];
      const r1 = await run(emails.map((e) => contact(e)), { log: (m) => logs.push(m) });
      assert.equal(calls.formPosts.length, 2);
      assert.equal(calls.formProbes, 1, "1 probe por rodada");
      assert.equal(r1.failed, 2);
      for (const e of emails) assert.ok(findContact(r1.store, e)!.doi_resend_failed_at, `${e} entra no backoff`);
      assert.equal(logs.filter((l) => l.includes("falha GLOBAL de config")).length, 0, "sem warn falso de form inexistente");

      // Rodada seguinte: os dois estão no backoff, nem chamam o Kit nem somam failed.
      calls = installFetch({ state: "inactive", formStatus: 422, formProbeStatus: 200 });
      const r2 = await run(emails.map((e) => findContact(r1.store, e)!));
      assert.equal(calls.formPosts.length, 0, "backoff vale: nenhuma re-tentativa diária");
      assert.equal(calls.formProbes, 0, "sem falha, sem probe");
      assert.equal(r2.failed, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("probe inconclusivo (5xx) → mantém global (#10023), sem backoff, com warn do probe", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 422, formProbeStatus: 503 });
    const logs: string[] = [];
    try {
      const r = await run([contact("a@x.com"), contact("b@x.com")], { log: (m) => logs.push(m) });
      assert.equal(calls.formProbes, 1);
      assert.equal(findContact(r.store, "a@x.com")!.doi_resend_failed_at, undefined);
      assert.equal(findContact(r.store, "b@x.com")!.doi_resend_failed_at, undefined);
      assert.equal(logs.filter((l) => l.includes("#10051") && l.includes("não deu pra confirmar")).length, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("falha única na rodada → nenhum probe (sem rede extra)", async () => {
    const calls = installFetch({ state: "inactive", formStatus: 422, formProbeStatus: 200 });
    try {
      await run(contact("a@x.com"));
      assert.equal(calls.formProbes, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// #9986 (item 3) — decisão do editor (261017): desvincular e revincular no
// form DOI quem responde 200. A API do Kit v4 não tem endpoint de remoção de
// form, e a única "remoção" (POST /subscribers/{id}/unsubscribe) cancela a
// inscrição. Regressão: o caminho do noop nunca pode "desvincular" via
// unsubscribe/DELETE/PUT — só o POST de vínculo ao form, marcador de noop
// gravado e nenhum marcador de sucesso.
describe("reenvio DOI — noop 200 sem relink destrutivo (#9986)", () => {
  const origFetch = globalThis.fetch;

  it("noop 200: a única escrita no Kit é o POST de vínculo; nunca unsubscribe/DELETE/PUT", async () => {
    const writes: { method: string; url: string }[] = [];
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("api.kit.com") && method !== "GET") writes.push({ method, url: u });
      if (u.includes("/forms/") && method === "POST") return jsonRes(200, { subscriber: { id: 77 } });
      if (u.includes("/forms/") && method === "GET") {
        return jsonRes(200, { subscribers: [], pagination: { has_next_page: false } });
      }
      if (u.includes("api.kit.com/v4/subscribers") && u.includes("email_address=")) {
        return jsonRes(200, {
          subscribers: [{ id: 77, email_address: "leitor@x.com", state: "inactive", created_at: "2026-09-01T00:00:00.000Z" }],
        });
      }
      if (u.includes("api.kit.com")) return jsonRes(500, {});
      return brevoStatsRes(3, 3);
    }) as typeof fetch;
    try {
      const result = await run(contact("leitor@x.com"));
      assert.equal(writes.length, 1, JSON.stringify(writes));
      assert.equal(writes[0].method, "POST");
      assert.match(writes[0].url, new RegExp(`/forms/${DOI_FORM}/subscribers/77$`));
      assert.ok(!writes.some((w) => w.url.includes("/unsubscribe") || w.method === "DELETE" || w.method === "PUT"));
      const stored = findContact(result.store, "leitor@x.com")!;
      assert.ok(stored.doi_resend_noop_at, "noop gravado (backoff #10005 preservado)");
      assert.equal(stored.doi_resent_at, undefined, "sem marcador de sucesso");
      assert.equal(stored.status, "in_brevo", "contato não sai do store");
      assert.equal(result.doiResendNoop, 1);
      assert.equal(result.doiResent, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("KIT_DOI_NOOP_RELINK documenta que o relink não é suportado", () => {
    assert.equal(KIT_DOI_NOOP_RELINK.supported, false);
    assert.match(KIT_DOI_NOOP_RELINK.reason, /unsubscribe/);
  });

  it("mensagemDoiNoopSemRelink: null sem noop; com noop nomeia o total e a issue", () => {
    assert.equal(mensagemDoiNoopSemRelink(0), null);
    assert.equal(mensagemDoiNoopSemRelink(Number.NaN), null);
    const m = mensagemDoiNoopSemRelink(5)!;
    assert.match(m, /^warn: 5 contato\(s\)/);
    assert.match(m, /#9986/);
  });

  it("o main() imprime o aviso de noop sem relink logo após o resumo", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile(new URL("../scripts/evaluate-brevo-diaria.ts", import.meta.url), "utf8");
    // #9986 — via mensagemDoiNoopResumo, que escolhe pelo 2º form VALIDADO.
    assert.match(src, /const doiNoopMsg = mensagemDoiNoopResumo\(result\);/);
    assert.match(src, /mensagemDoiNoopSemRelink\(r\.doiResendNoop\)/);
  });
});
