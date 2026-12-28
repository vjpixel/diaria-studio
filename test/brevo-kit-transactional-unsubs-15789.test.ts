import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  listTransactionalBlocks, opensFilter, syncTransactionalUnsubs, transactionalUnsubDeps,
  type TransactionalBlock, type UnsubSyncDeps,
} from "../scripts/sync-brevo-transactional-unsubs-to-kit.ts";
import { KIT_ORIGEM_CADASTRO_FIELD_NAME, KIT_SCORE_PROMOTION_SIGNUP_MARKER } from "../scripts/lib/shared/kit-signup-origin.ts";

const NOW = Date.parse("2026-12-16T02:00:00Z");
const AT = "2026-10-04T12:30:00Z";
const block = (email: string, overrides: Partial<TransactionalBlock> = {}): TransactionalBlock => ({
  email, blockedAt: AT, senderEmail: "oi@diar.ia.br", reason: { code: "unsubscribedViaEmail" }, ...overrides,
});
function fixture(blocks = [block("a@example.com")]) {
  const cancelled: number[] = [];
  const states = new Map<number, string>();
  const deps: UnsubSyncDeps = {
    listBlocks: async () => blocks,
    getSubscriber: async (email) => ({ id: 1, email_address: email, created_at: "2026-09-01T00:00:00Z", state: states.get(1) ?? "active" }),
    getReaders: async () => new Set(),
    unsubscribe: async (id) => { cancelled.push(id); states.set(id, "cancelled"); },
    getState: async (id) => states.get(id) ?? "active",
    getActivations: async () => [],
    getCancellations: async () => [],
    logUnsubscribe: () => {},
  };
  const run = (push = true) => syncTransactionalUnsubs({ push, senders: ["oi@diar.ia.br"], deps, log: () => {}, nowMs: NOW });
  return { deps, cancelled, run };
}

describe("Brevo transacional → Kit (#15789)", () => {
  it("0/1 abertura cancela; 2/7/11/32 preserva, independentemente de frio ou do store Brevo", async () => {
    const counts = [0, 1, 2, 7, 11, 32];
    const f = fixture(counts.map((n) => block(`n${n}@example.com`)));
    f.deps.getSubscriber = async (email) => ({ id: counts.indexOf(Number(email.slice(1).split("@")[0])) + 1,
      email_address: email, state: "active", created_at: "2026-09-01T00:00:00Z" });
    f.deps.getReaders = async () => new Set(counts.filter((n) => n > 1).map((n) => `n${n}@example.com`));
    const r = await f.run();
    assert.deepEqual(f.cancelled, [1, 2]);
    assert.equal(r.preserved, 4);
    assert.equal(r.failed, 0);
  });

  it("dry-run não escreve; segunda execução após cancelamento é idempotente", async () => {
    const f = fixture();
    assert.equal((await f.run(false)).eligible, 1);
    assert.deepEqual(f.cancelled, []);
    assert.equal((await f.run()).cancelled, 1);
    assert.equal((await f.run()).eligible, 0);
    assert.deepEqual(f.cancelled, [1]);
  });

  it("ignora bounce/admin, outro remetente, inscrição posterior e estado não ativo", async () => {
    const f = fixture([
      ...["hardBounce", "adminBlocked", "unsubscribedViaApi", "unsubscribedViaMA"].map((code) => block("a@example.com", { reason: { code } })),
      block("a@example.com", { senderEmail: "outra@conta.com" }),
    ]);
    await f.run();
    assert.deepEqual(f.cancelled, []);
    f.deps.listBlocks = async () => [block("a@example.com")];
    f.deps.getSubscriber = async (email) => ({ id: 1, email_address: email, state: "active", created_at: "2026-11-01T00:00:00Z" });
    assert.equal((await f.run()).preserved, 1);
    for (const state of ["cancelled", "inactive", "bounced", "complained"]) {
      f.deps.getSubscriber = async (email) => ({ id: 1, email_address: email, state, created_at: "2026-09-01T00:00:00Z" });
      await f.run();
    }
    assert.deepEqual(f.cancelled, []);
  });

  it("data inválida/futura ou leitura de aberturas falha nunca autoriza cancelamento", async () => {
    const f = fixture([block("a@example.com", { blockedAt: "inválida" }), block("b@example.com", { blockedAt: "2027-01-01T00:00:00Z" }), block("c@example.com")]);
    f.deps.getReaders = async () => { throw new Error("HTTP 429"); };
    const r = await f.run();
    assert.deepEqual([r.failed, r.ambiguous], [2, 1], "sem data = ambíguo; futura e leitura falha = falha");
    assert.deepEqual(f.cancelled, []);
  });

  it("normaliza/deduplica e protege aberturas entre dois pedidos", async () => {
    const f = fixture([block(" A@EXAMPLE.COM "), block("a@example.com", { blockedAt: "2026-09-15T00:00:00Z" })]);
    const dates: string[] = [];
    f.deps.getReaders = async (date) => { dates.push(date); return new Set(["a@example.com"]); };
    assert.equal((await f.run()).preserved, 1);
    assert.deepEqual(dates, ["2026-09-15T00:00:00Z"]);
    assert.deepEqual(f.cancelled, []);
  });

  it("exige confirmação cancelled e revalida estado antes de escrever", async () => {
    const f = fixture();
    f.deps.getState = async () => "bounced";
    await f.run();
    assert.deepEqual(f.cancelled, []);
    f.deps.getState = async () => "active";
    assert.equal((await f.run()).failed, 1);
    assert.deepEqual(f.cancelled, [1]);
  });

  it("filtro conta eventos de abertura (>1), inclui fronteira conservadora e separa cursor", () => {
    assert.deepEqual(opensFilter(AT, "cursor"), {
      all: [{ type: "opens", count_greater_than: 1, after: "2026-10-03" }],
      counting_mode: "raw", per_page: 100, after: "cursor",
    });
  });

  it("integra a sincronização no main recorrente fora do loop in_brevo, com push e credenciais", () => {
    const source = readFileSync(new URL("../scripts/evaluate-brevo-diaria.ts", import.meta.url), "utf8");
    const main = source.slice(source.indexOf("export async function main()"));
    assert.match(main, /await syncTransactionalUnsubs\(\{\s*push,/);
    assert.match(main, /deps: transactionalUnsubDeps\(brevoApiKey, kitApiKey\)/);
    assert.match(main, /senders: \[platformConfig.onboarding\?\.sender_email, brevoDiaria.sender_email\]/);
    assert.match(main, /result.failed \+= sync.failed/);
  });
});

// Códigos de reason.code e campos opcionais (count, reason.code; senderEmail nulável):
// developers.brevo.com/reference/get-transac-blocked-contacts
describe("spam em e-mail transacional é saída (#16824)", () => {
  const spam = (blockedAt = AT) => block("a@example.com", { blockedAt, reason: { code: "contactFlaggedAsSpam" } });

  it("cancela mesmo com aberturas depois e registra o motivo", async () => {
    const f = fixture([spam()]);
    const exits: string[] = [];
    f.deps.getReaders = async () => new Set(["a@example.com"]);
    f.deps.logUnsubscribe = (_id, _email, exit) => { exits.push(exit); };
    assert.equal((await f.run()).cancelled, 1);
    assert.deepEqual(exits, ["transactional_complaint"]);
  });

  it("inscrição no Kit depois da reclamação preserva", async () => {
    const f = fixture([spam()]);
    f.deps.getSubscriber = async (email) => ({ id: 1, email_address: email, state: "active", created_at: "2026-11-01T00:00:00Z" });
    assert.equal((await f.run()).preserved, 1);
    assert.deepEqual(f.cancelled, []);
  });

  it("descadastro + spam: aberturas não preservam, em qualquer ordem da lista", async () => {
    const unsub = block("a@example.com", { blockedAt: "2026-09-15T00:00:00Z" });
    for (const blocks of [[unsub, spam()], [spam(), unsub]]) {
      const f = fixture(blocks);
      f.deps.getReaders = async () => new Set(["a@example.com"]);
      assert.equal((await f.run()).cancelled, 1);
    }
  });

  it("spam superado por inscrição: o descadastro posterior segue a regra das aberturas", async () => {
    const f = fixture([spam("2026-09-10T00:00:00Z"), block("a@example.com")]);
    f.deps.getActivations = async () => ["2026-09-20T00:00:00Z"];
    f.deps.getReaders = async () => new Set(["a@example.com"]);
    assert.equal((await f.run()).preserved, 1);
    assert.deepEqual(f.cancelled, []);
  });
});

describe("spam antigo ambíguo não anula o descadastro posterior (#17280)", () => {
  // Spam em 10/09, cadastro criado pela automação em 15/09 (spam ambíguo), descadastro em 04/10.
  const setup = (readers: string[]) => {
    const f = fixture([
      block("a@example.com", { blockedAt: "2026-09-10T00:00:00Z", reason: { code: "contactFlaggedAsSpam" } }),
      block("a@example.com"),
    ]);
    f.deps.getSubscriber = async (email) => ({ id: 1, email_address: email, state: "active",
      created_at: "2026-09-15T00:00:00Z", fields: { [KIT_ORIGEM_CADASTRO_FIELD_NAME]: KIT_SCORE_PROMOTION_SIGNUP_MARKER } });
    f.deps.getReaders = async () => new Set(readers);
    const exits: string[] = [];
    const ambiguos: number[] = [];
    f.deps.logUnsubscribe = (_id, _email, exit) => { exits.push(exit); };
    f.deps.registrarAmbiguo = (id) => { ambiguos.push(id); };
    return { ...f, exits, ambiguos };
  };

  it("sem leitura desde o descadastro: cancela como transactional_unsubscribe", async () => {
    const f = setup([]);
    const r = await f.run();
    assert.deepEqual([r.cancelled, r.ambiguous], [1, 0]);
    assert.deepEqual([f.exits, f.ambiguos], [["transactional_unsubscribe"], []]);
  });

  it("com leitura depois do descadastro: segue para o registro de ambíguos", async () => {
    const f = setup(["a@example.com"]);
    const r = await f.run();
    assert.deepEqual([r.cancelled, r.ambiguous, r.preserved], [0, 1, 0]);
    assert.deepEqual([f.cancelled, f.ambiguos], [[], [1]]);
  });
});

describe("contratos de transporte, sem rede real (#15789)", () => {
  it("drena blockedContacts e rejeita truncamento/envelope inválido", async () => {
    const original = globalThis.fetch;
    const paths: string[] = [];
    try {
      globalThis.fetch = async (url) => {
        paths.push(String(url));
        const contacts = paths.length === 1 ? Array.from({ length: 100 }, () => block("a@example.com")) : [block("last@example.com")];
        return Response.json({ contacts, count: 101 });
      };
      assert.equal((await listTransactionalBlocks("fake")).length, 101);
      assert.ok(paths[1].endsWith("offset=100"));
      globalThis.fetch = async () => Response.json({ contacts: [], count: 101 });
      await assert.rejects(listTransactionalBlocks("fake"), /truncada/);
      globalThis.fetch = async () => Response.json({});
      await assert.rejects(listTransactionalBlocks("fake"), /inválida/);
    } finally { globalThis.fetch = original; }
  });

  // `count` é opcional: developers.brevo.com/reference/get-transac-blocked-contacts
  it("sem count, pagina até a página incompleta; falha no meio nunca vira lista parcial (#16824)", async () => {
    const original = globalThis.fetch;
    const full = Array.from({ length: 100 }, () => block("a@example.com"));
    const serve = (...pages: unknown[]) => {
      let calls = 0;
      globalThis.fetch = async () => Response.json(pages[calls++] ?? {});
      return () => calls;
    };
    try {
      let calls = serve({ contacts: full }, { contacts: [block("last@example.com")] });
      assert.equal((await listTransactionalBlocks("fake")).length, 101);
      assert.equal(calls(), 2);
      calls = serve({ contacts: full }, { contacts: [] });
      assert.equal((await listTransactionalBlocks("fake")).length, 100);
      assert.equal(calls(), 2);
      serve({ contacts: full }, {});
      await assert.rejects(listTransactionalBlocks("fake"), /inválida/);
      serve({ contacts: full, count: 201 }, { contacts: [block("last@example.com")] });
      await assert.rejects(listTransactionalBlocks("fake"), /truncada/);
      for (const count of [null, -1, "1"]) {
        serve({ contacts: [], count });
        await assert.rejects(listTransactionalBlocks("fake"), /inválida/);
      }
    } finally { globalThis.fetch = original; }
  });

  it("pagina os leitores; resposta parcial, descartada ou sem flag nunca vira 0 aberturas", async () => {
    const original = globalThis.fetch;
    const bodies: Record<string, unknown>[] = [];
    try {
      globalThis.fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body)); bodies.push(body);
        return Response.json({ subscribers: [{ email_address: body.after ? " A@EXAMPLE.COM " : "outro@example.com" }],
          pagination: { has_next_page: !body.after, end_cursor: body.after ? null : "next" } });
      };
      const readers = await transactionalUnsubDeps("fake", "fake").getReaders(AT);
      assert.ok(readers.has("a@example.com"));
      assert.equal(bodies[1].after, "next");
      for (const page of [
        { subscribers: [], pagination: { has_next_page: true } },
        { subscribers: [{}], pagination: { has_next_page: false } },
        { subscribers: [], pagination: {} },
      ]) {
        globalThis.fetch = async () => Response.json(page);
        await assert.rejects(transactionalUnsubDeps("fake", "fake").getReaders(AT));
      }
    } finally { globalThis.fetch = original; }
  });
});

describe("drenagem do filtro do Kit memoizada por dia (#15886)", () => {
  it("N candidatos com o mesmo blockedAt fazem 1 drenagem", async () => {
    const f = fixture([1, 2, 3, 4, 5].map((n) => block(`n${n}@example.com`)));
    let drains = 0;
    f.deps.getReaders = async () => { drains++; return new Set(); };
    const r = await f.run(false);
    assert.equal(r.eligible, 5);
    assert.equal(drains, 1);
  });

  it("blockedAt no mesmo dia de `after` compartilha; dia diferente drena de novo", async () => {
    const f = fixture([
      block("a@example.com", { blockedAt: "2026-10-04T01:00:00Z" }),
      block("b@example.com", { blockedAt: "2026-10-04T23:00:00Z" }),
      block("c@example.com", { blockedAt: "2026-10-09T10:00:00Z" }),
    ]);
    const seen: string[] = [];
    f.deps.getReaders = async (at) => { seen.push(at); return new Set(); };
    await f.run(false);
    assert.equal(seen.length, 2);
  });

  it("falha de drenagem não fica em cache: o próximo candidato tenta de novo", async () => {
    const f = fixture([block("a@example.com"), block("b@example.com")]);
    let calls = 0;
    f.deps.getReaders = async () => { calls++; if (calls === 1) throw new Error("HTTP 429"); return new Set(); };
    const r = await f.run(false);
    assert.equal(calls, 2);
    assert.equal(r.failed, 1);
    assert.equal(r.eligible, 1);
  });
});
