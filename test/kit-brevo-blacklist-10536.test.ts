/**
 * test/kit-brevo-blacklist-10536.test.ts (#10536)
 *
 * Regressão: o Kit→Brevo (#10437) movia quem já estava `emailBlacklisted` na
 * Brevo diária, e o Passo 0 de `evaluate-brevo-diaria.ts` lia esse blacklist
 * antigo como saída nova e DESCADASTRAVA a pessoa no Kit (irreversível).
 *
 * Duas travas:
 * - sync: selecionado já blacklisted na Brevo não é movido (nada no Kit, nada
 *   na Brevo, nada no store); leitura falhando adia, nunca move às cegas.
 * - evaluate: o ramo `kit-sem-abertura:` só trata o blacklist como saída se
 *   houver evento datado em `>= added_at`; senão o Kit não é tocado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  runEvaluation,
  isKitSemAberturaBlacklistNew,
  latestBlacklistEventTime,
} from "../scripts/evaluate-brevo-diaria.ts";
import { findContact, type BrevoDiariaContact, type BrevoDiariaStore } from "../scripts/lib/brevo-diaria-store.ts";
import {
  runKitSemAberturaSync,
  type KitSemAberturaDeps,
  type KitSemAberturaPlatformConfig,
} from "../scripts/sync-kit-sem-abertura-to-brevo.ts";

const NOW = Date.parse("2026-10-19T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function cfg(): KitSemAberturaPlatformConfig {
  return {
    brevo_diaria: { api_key_env: "X", list_id: 7, daily_send_cap: 295, kit_sem_abertura: { enabled: true } },
    kit: { diaria_exclusion_segment: { enabled: true, segment_id: 99 } },
  };
}

function syncDeps(isBlacklisted: (email: string) => Promise<boolean>) {
  const calls: string[] = [];
  let store: BrevoDiariaStore = { contacts: [] };
  const records = [1, 2, 3, 4, 5, 6].map((i) => ({ broadcastId: i, sentAt: new Date(NOW - (10 - i) * DAY).toISOString(), edition: `e${i}` }));
  const deps: KitSemAberturaDeps = {
    nowMs: NOW,
    log: () => {},
    readRegistry: () => records,
    listKitActive: async () => [
      { id: 42, email: "bloqueada@x.com", created_at: "2026-09-01T00:00:00.000Z", tagNames: [] },
      { id: 43, email: "livre@x.com", created_at: "2026-09-01T00:00:00.000Z", tagNames: [] },
    ],
    fetchEngagement: async (id) => ({ broadcastId: id, delivered: ["bloqueada@x.com", "livre@x.com"], opens: ["leitor-fora-da-base@x.com"], clicks: [] }),
    findEnvioBrevoTagId: async () => 555,
    readStore: () => store,
    writeStore: (s) => {
      calls.push("store");
      store = s;
    },
    rolloutPaused: () => false,
    transactionalOnSendDay: async () => 0,
    apoiadores: () => "sem-protecao",
    getApoioNivel: async () => null,
    isBrevoBlacklisted: async (email) => {
      calls.push(`check:${email}`);
      return isBlacklisted(email);
    },
    optOutStands: async () => false,
    unsubscribeKit: async () => {},
    ingestBrevo: async (email) => {
      calls.push(`brevo:${email}`);
    },
    tagKit: async (tagId, id) => {
      calls.push(`tag:${tagId}:${id}`);
    },
    untagKit: async (tagId, id) => {
      calls.push(`untag:${tagId}:${id}`);
    },
    appendLog: () => {},
  };
  return { deps, calls, getStore: () => store };
}

describe("sync Kit→Brevo não move quem já está blacklisted na Brevo (#10536)", () => {
  it("blacklisted ⇒ sem ingest, sem tag no Kit, fora do store; o outro é movido normalmente", async () => {
    const { deps, calls, getStore } = syncDeps(async (email) => email === "bloqueada@x.com");
    const r = await runKitSemAberturaSync(cfg(), { push: true }, deps);
    assert.equal(r.code, 0);
    assert.equal(r.moved, 1);
    assert.equal(r.skippedBlacklisted, 1);
    assert.ok(!calls.includes("brevo:bloqueada@x.com"));
    assert.ok(!calls.includes("tag:555:42"), "nunca aplica envio-brevo em quem a Brevo não alcança");
    assert.equal(findContact(getStore(), "bloqueada@x.com"), undefined);
    assert.ok(calls.includes("brevo:livre@x.com"));
    assert.ok(calls.includes("tag:555:43"));
  });

  it("#16442: pedido da pessoa sem confirmação posterior ⇒ descadastro no Kit, não movido", async () => {
    for (const push of [true, false]) {
      const { deps, calls } = syncDeps(async (email) => email === "bloqueada@x.com");
      deps.optOutStands = async () => true;
      deps.unsubscribeKit = async (id) => {
        calls.push(`unsubscribe:${id}`);
      };
      const r = await runKitSemAberturaSync(cfg(), { push }, deps);
      assert.equal(r.optedOutExited, 1);
      assert.equal(r.skippedBlacklisted, 0);
      assert.equal(calls.includes("unsubscribe:42"), push);
      assert.ok(!calls.includes("brevo:bloqueada@x.com"));
    }
  });

  it("#16442: teto e --max-unsubs no 3c", async () => {
    for (const [maxUnsubs, expected, code] of [[0, 0, 2], [1, 1, 0]] as const) {
      const { deps, calls } = syncDeps(async (email) => email === "bloqueada@x.com");
      deps.optOutStands = async () => true;
      deps.unsubscribeKit = async (id) => {
        calls.push(`unsubscribe:${id}`);
      };
      const r = await runKitSemAberturaSync(cfg(), { push: true, maxUnsubs }, deps);
      assert.equal(calls.filter((c) => c.startsWith("unsubscribe:")).length, expected);
      assert.equal(r.code, code);
    }
  });

  it("#16836: --only-ids no 3c libera só o listado, mesmo com teto 0", async () => {
    for (const [id, expected] of [[42, 1], [999, 0]] as const) {
      const { deps, calls } = syncDeps(async (email) => email === "bloqueada@x.com");
      deps.optOutStands = async () => true;
      deps.unsubscribeKit = async (kitId) => {
        calls.push(`unsubscribe:${kitId}`);
      };
      const logs: string[] = [];
      deps.log = (m) => {
        logs.push(m);
      };
      const r = await runKitSemAberturaSync(cfg(), { push: true, maxUnsubs: 0, onlyIds: new Set([id]) }, deps);
      assert.equal(calls.filter((c) => c.startsWith("unsubscribe:")).length, expected);
      assert.ok(!calls.includes("brevo:bloqueada@x.com"));
      assert.equal(r.code, 0);
      const lista = logs.filter((l) => l.startsWith("--only-ids:"));
      assert.equal(lista.length, 1);
      assert.equal(lista[0]!.includes("não estão na fila: 999"), id === 999);
    }
  });

  it("#16442: pedido não conferido ⇒ adiado; descadastro não confirmado ⇒ falha", async () => {
    const a = syncDeps(async (email) => email === "bloqueada@x.com");
    a.deps.optOutStands = async () => {
      throw new Error("HTTP 500");
    };
    const r1 = await runKitSemAberturaSync(cfg(), { push: true }, a.deps);
    assert.equal(r1.skippedBlacklisted, 0);
    assert.equal(r1.optedOutExited, 0);
    assert.ok(r1.deferred >= 1);
    const b = syncDeps(async (email) => email === "bloqueada@x.com");
    b.deps.optOutStands = async () => true;
    b.deps.unsubscribeKit = async () => {
      throw new Error("releitura active");
    };
    const r2 = await runKitSemAberturaSync(cfg(), { push: true }, b.deps);
    assert.equal(r2.code, 1);
    assert.equal(r2.optedOutExited, 0);
  });

  it("#16442: 11 saídas numa execução ⇒ exit 2, nenhum descadastro e ninguém movido", async () => {
    const { deps, calls } = syncDeps(async (email) => email !== "livre@x.com");
    const emails = [...Array.from({ length: 11 }, (_, i) => `b${i}@x.com`), "livre@x.com"];
    deps.listKitActive = async () => emails.map((email, i) => ({ id: 100 + i, email, created_at: "2026-09-01T00:00:00.000Z", tagNames: [] }));
    deps.fetchEngagement = async (id) => ({ broadcastId: id, delivered: emails, opens: ["leitor-fora-da-base@x.com"], clicks: [] });
    deps.optOutStands = async () => true;
    deps.unsubscribeKit = async (id) => {
      calls.push(`unsubscribe:${id}`);
    };
    const r = await runKitSemAberturaSync(cfg(), { push: true }, deps);
    assert.equal(r.code, 2);
    assert.equal(r.moved, 0);
    assert.ok(!calls.some((c) => c.startsWith("unsubscribe:") || c.startsWith("brevo:") || c.startsWith("tag:")));
  });

  it("#16442: sem como decidir ⇒ nada escrito e vai pra lista de ambíguos", async () => {
    const { deps, calls } = syncDeps(async (email) => email === "bloqueada@x.com");
    const listed: string[] = [];
    deps.optOutStands = async () => "blacklist_sem_evento";
    deps.registrarAmbiguo = (id, motivo) => {
      listed.push(`${id}:${motivo}`);
    };
    const r = await runKitSemAberturaSync(cfg(), { push: true }, deps);
    assert.equal(r.optOutAmbiguous, 1);
    assert.deepEqual(listed, ["42:blacklist_sem_evento"]);
    assert.ok(!calls.includes("brevo:bloqueada@x.com"));
  });

  it("leitura do blacklist falhando ⇒ adiado, nada mutado", async () => {
    const { deps, calls } = syncDeps(async () => {
      throw new Error("HTTP 500");
    });
    const r = await runKitSemAberturaSync(cfg(), { push: true }, deps);
    assert.equal(r.moved, 0);
    assert.ok(r.deferred >= 2);
    assert.ok(!calls.some((c) => c.startsWith("brevo:") || c.startsWith("tag:") || c === "store"));
  });

  it("dry-run também exclui o blacklisted da prévia (sem mutação)", async () => {
    const lines: string[] = [];
    const { deps, calls } = syncDeps(async (email) => email === "bloqueada@x.com");
    deps.log = (m) => lines.push(m);
    const r = await runKitSemAberturaSync(cfg(), { push: false }, deps);
    assert.equal(r.dryRun, true);
    assert.equal(r.skippedBlacklisted, 1);
    assert.ok(lines.some((l) => l.includes("+ livre@x.com")));
    assert.ok(!lines.some((l) => l.includes("+ bloqueada@x.com")));
    assert.ok(!calls.some((c) => c.startsWith("brevo:") || c.startsWith("tag:")));
  });
});

describe("helpers puros do Passo 0 (#10536)", () => {
  it("latestBlacklistEventTime pega o mais recente entre user/admin/hardBounce; sem horário ⇒ null", () => {
    assert.equal(
      latestBlacklistEventTime({
        unsubscriptions: { userUnsubscription: [{ eventTime: "2026-10-01T00:00:00Z" }], adminUnsubscription: [{ eventTime: "2026-10-15T00:00:00Z" }] },
        hardBounces: [{ campaignId: 1, eventTime: "2026-10-05T00:00:00Z" } as never],
      }),
      "2026-10-15T00:00:00.000Z",
    );
    assert.equal(latestBlacklistEventTime({ unsubscriptions: { adminUnsubscription: [{}] } }), null);
    assert.equal(latestBlacklistEventTime(undefined), null);
  });

  it("isKitSemAberturaBlacklistNew: só com evento >= added_at; ausente/anterior/ilegível ⇒ false", () => {
    const added = "2026-10-10T00:00:00.000Z";
    assert.equal(isKitSemAberturaBlacklistNew("2026-10-12T00:00:00.000Z", added), true);
    assert.equal(isKitSemAberturaBlacklistNew(added, added), true);
    assert.equal(isKitSemAberturaBlacklistNew("2026-10-02T00:00:00.000Z", added), false);
    assert.equal(isKitSemAberturaBlacklistNew(null, added), false);
    assert.equal(isKitSemAberturaBlacklistNew(undefined, added), false);
    assert.equal(isKitSemAberturaBlacklistNew("2026-10-12T00:00:00.000Z", "lixo"), false);
  });
});

function movedContact(email: string): BrevoDiariaContact {
  return {
    email,
    beehiiv_subscription_id: "kit-sem-abertura:42",
    status: "in_brevo",
    opens_count: 0,
    sends_count: 0,
    last_open_rate: null,
    added_at: "2026-10-10T00:00:00.000Z",
    last_evaluated_at: null,
  };
}

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function brevoBlacklisted(statistics: Record<string, unknown>, http: string[]) {
  return (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    const method = init?.method ?? "GET";
    http.push(`${method} ${u}`);
    if (u.includes("beehiiv") || u.includes("api.kit.com")) throw new Error(`não deveria tocar ${u}`);
    if (method !== "GET") return jsonRes(200, {});
    return jsonRes(200, {
      emailBlacklisted: true,
      listIds: [7],
      statistics: { messagesSent: [{ campaignId: 1, eventTime: "2026-10-11T09:00:00Z" }], opened: [], ...statistics },
    });
  }) as typeof fetch;
}

describe("evaluate: blacklist anterior à entrada não descadastra no Kit (#10536)", () => {
  const origFetch = globalThis.fetch;

  for (const [label, statistics] of [
    // Sem evento nenhum é ambíguo desde o #16442 (test/reinscricao-apos-saida-*).
    ["hard bounce anterior ao added_at", { hardBounces: [{ campaignId: 9, eventTime: "2026-08-01T00:00:00Z" }] }],
    // Descadastro da PESSOA anterior ao added_at é saída desde o #16442 (test/reinscricao-apos-saida-*).
  ] as const) {
    it(`${label}: dry-run — Kit intocado, fica in_brevo, contado à parte (não é falha)`, async () => {
      const http: string[] = [];
      const kit: string[] = [];
      globalThis.fetch = brevoBlacklisted(statistics, http);
      try {
        const contact = movedContact("m@x.com");
        const r = await runEvaluation({
          apoiadores: "sem-protecao",
          contacts: [contact],
          store: { contacts: [contact] },
          push: false,
          publicationId: "pub",
          beehiivApiKey: "b",
          brevoApiKey: "br",
          kitApiKey: "k",
          listId: 7,
          log: () => {},
          unsubscribeKitSemAberturaDeps: {
            unsubscribe: async (id: number) => {
              kit.push(`unsubscribe:${id}`);
            },
            getState: async (id: number) => {
              kit.push(`get:${id}`);
              return "active";
            },
          },
        });
        assert.deepEqual(kit, [], "nunca descadastra no Kit");
        assert.ok(!http.some((u) => u.startsWith("PUT ")), "nada desvinculado da lista");
        assert.equal(findContact(r.store, "m@x.com")!.status, "in_brevo");
        assert.equal(r.kitSemAberturaPreexistingBlacklist, 1);
        assert.equal(r.failed, 0);
        assert.equal(r.unsubscribedNative + r.bouncedNative, 0);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  }
});
