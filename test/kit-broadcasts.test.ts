/**
 * test/kit-broadcasts.test.ts (#464)
 *
 * Sem rede real: `globalThis.fetch` é monkeypatchado (mesmo padrão de
 * `test/kit-client.test.ts`). Cobre write ops (create/update/delete
 * broadcast, tags) e o mecanismo de test-send (`resolveTestSendTagId`,
 * `buildTestSendFilter`, `buildAllSubscribersFilter`).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  createBroadcast,
  updateBroadcast,
  deleteBroadcast,
  listTags,
  createTag,
  tagSubscriber,
  untagSubscriber,
  listSubscriberTags,
  resolveTestSendTagId,
  buildTestSendFilter,
  buildAllSubscribersFilter,
  listTagSubscribersPage,
  countKitTagMembers,
  KIT_TEST_SEND_TAG_NAME,
  KitCorruptedTextError,
  assertNoCorruptedText,
} from "../scripts/lib/kit-broadcasts.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import { isKitCreateCertainlyNotApplied } from "../scripts/lib/kit-create-reconcile.ts";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const TEST_CONFIG = { apiKey: "kit_test_key" };
const emptyPagination = { has_previous_page: false, has_next_page: false, start_cursor: null, end_cursor: null, per_page: 500 };

async function withMockFetch<T>(handler: typeof fetch, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

describe("createBroadcast", () => {
  it("POST /broadcasts, desembrulha o envelope", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const result = await withMockFetch(
      (async (url: string, init?: RequestInit) => {
        captured = { url, init };
        return jsonResponse(201, { broadcast: { id: 1, subject: "Assunto", status: "draft" } });
      }) as typeof fetch,
      () => createBroadcast({ subject: "Assunto", content: "<p>oi</p>", subscriber_filter: buildAllSubscribersFilter() }, TEST_CONFIG),
    );
    assert.equal(result.id, 1);
    assert.equal(captured?.init?.method, "POST");
    assert.match(captured!.url, /\/broadcasts$/);
    const body = JSON.parse(captured!.init!.body as string);
    assert.equal(body.subject, "Assunto");
  });

  it("resposta 2xx sem envelope broadcast lança erro nomeado", async () => {
    await assert.rejects(
      withMockFetch((async () => jsonResponse(201, {})) as typeof fetch, () =>
        createBroadcast({ subject: "x", content: "x", subscriber_filter: buildAllSubscribersFilter() }, TEST_CONFIG),
      ),
      /createBroadcast.*sem o envelope/,
    );
  });
});

describe("updateBroadcast", () => {
  it("usa PATCH (não PUT) — achado ao vivo #464: doc oficial de PUT integral está errada", async () => {
    let method = "";
    const result = await withMockFetch(
      (async (_url: string, init?: RequestInit) => {
        method = init?.method ?? "";
        return jsonResponse(200, { broadcast: { id: 42, subject: "Assunto", status: "draft" } });
      }) as typeof fetch,
      () => updateBroadcast(42, { preview_text: "novo preview" }, TEST_CONFIG),
    );
    assert.equal(method, "PATCH");
    assert.equal(result.id, 42);
  });

  it("resposta 2xx sem envelope broadcast lança erro nomeando o id", async () => {
    await assert.rejects(
      withMockFetch((async () => jsonResponse(200, {})) as typeof fetch, () =>
        updateBroadcast(99, { preview_text: "x" }, TEST_CONFIG),
      ),
      /updateBroadcast\(99\).*sem o envelope/,
    );
  });
});

describe("deleteBroadcast", () => {
  it("DELETE /broadcasts/:id, sucesso sem corpo", async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    await withMockFetch(
      (async (url: string, init?: RequestInit) => {
        captured = { url, init };
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      () => deleteBroadcast(7, TEST_CONFIG),
    );
    assert.equal(captured?.init?.method, "DELETE");
    assert.match(captured!.url, /\/broadcasts\/7$/);
  });

  it("broadcast já enviado (422) lança KitApiError — caller decide se é fatal (achado ao vivo #464)", async () => {
    await assert.rejects(
      withMockFetch((async () => jsonResponse(422, { errors: ["Broadcast has already been sent."] })) as typeof fetch, () =>
        deleteBroadcast(7, TEST_CONFIG),
      ),
      (e: unknown) => {
        assert.ok(e instanceof KitApiError);
        assert.equal(e.status, 422);
        return true;
      },
    );
  });
});

describe("tags", () => {
  it("listTags monta query e devolve tags+pagination", async () => {
    let capturedUrl = "";
    const result = await withMockFetch(
      (async (url: string) => {
        capturedUrl = url;
        return jsonResponse(200, { tags: [{ id: 1, name: "foo", created_at: "2026-01-01" }], pagination: emptyPagination });
      }) as typeof fetch,
      () => listTags({ perPage: 50, config: TEST_CONFIG }),
    );
    assert.match(capturedUrl, /per_page=50/);
    assert.equal(result.tags.length, 1);
  });

  it("createTag POST /tags, desembrulha envelope", async () => {
    const result = await withMockFetch(
      (async () => jsonResponse(201, { tag: { id: 5, name: "nova", created_at: "2026-01-01" } })) as typeof fetch,
      () => createTag("nova", TEST_CONFIG),
    );
    assert.equal(result.id, 5);
  });

  it("tagSubscriber POST /tags/:tagId/subscribers/:subscriberId", async () => {
    let capturedUrl = "";
    await withMockFetch(
      (async (url: string) => {
        capturedUrl = url;
        return jsonResponse(201, { subscriber: { id: 1 } });
      }) as typeof fetch,
      () => tagSubscriber(5, 10, TEST_CONFIG),
    );
    assert.match(capturedUrl, /\/tags\/5\/subscribers\/10$/);
  });

  it("untagSubscriber DELETE /tags/:tagId/subscribers/:subscriberId (#7633)", async () => {
    // Contrato barato mas não redundante: `tagSubscriber` e `untagSubscriber`
    // batem na MESMA URL e diferem só pelo verbo, então uma troca de método
    // num refactor (POST no lugar de DELETE, ou PATCH/PUT "equivalentes")
    // continuaria respondendo 2xx sem remover nada — exatamente a armadilha
    // que a docstring do módulo documenta pro DELETE de tag do Kit.
    let capturedUrl = "";
    let capturedMethod = "";
    await withMockFetch(
      (async (url: string, init?: RequestInit) => {
        capturedUrl = url;
        capturedMethod = String(init?.method ?? "GET");
        // 204 real não carrega corpo — `new Response(body, {status:204})`
        // lança no undici, então o mock precisa devolver corpo nulo.
        return new Response(null, { status: 204 });
      }) as typeof fetch,
      () => untagSubscriber(5, 10, TEST_CONFIG),
    );
    assert.match(capturedUrl, /\/tags\/5\/subscribers\/10$/);
    assert.equal(capturedMethod, "DELETE");
  });
});

describe("listSubscriberTags (#6504 item 2)", () => {
  it("GET /subscribers/:id/tags, devolve o array desembrulhado", async () => {
    let capturedUrl = "";
    const tags = await withMockFetch(
      (async (url: string) => {
        capturedUrl = url;
        return jsonResponse(200, { tags: [{ id: 5, name: "rampa-kit", created_at: "2026-08-28" }] });
      }) as typeof fetch,
      () => listSubscriberTags(10, TEST_CONFIG),
    );
    assert.match(capturedUrl, /\/subscribers\/10\/tags$/);
    assert.deepEqual(tags, [{ id: 5, name: "rampa-kit", created_at: "2026-08-28" }]);
  });

  it("#10437: resposta 2xx sem envelope 'tags' LANÇA — um [] fabricado 'confirmava' a remoção de tag sem nada removido", async () => {
    // Os callers confirmam nos dois sentidos (tag presente pós-tag, ausente
    // pós-untag); todos já tratam exceção por e-mail como "não confirmado"
    // (kit-gmail-warmup-ramp, kit-apoio-tag-sync, evaluate-brevo-diaria).
    await assert.rejects(
      withMockFetch((async () => jsonResponse(200, {})) as typeof fetch, () => listSubscriberTags(10, TEST_CONFIG)),
      /sem o array "tags"/,
    );
  });
});

describe("resolveTestSendTagId", () => {
  it("tag já existe na 1ª página — devolve o id, não cria de novo", async () => {
    let createCalled = false;
    const id = await withMockFetch(
      (async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          createCalled = true;
          return jsonResponse(201, { tag: { id: 999, name: KIT_TEST_SEND_TAG_NAME, created_at: "x" } });
        }
        return jsonResponse(200, {
          tags: [{ id: 42, name: KIT_TEST_SEND_TAG_NAME, created_at: "x" }],
          pagination: emptyPagination,
        });
      }) as typeof fetch,
      () => resolveTestSendTagId(TEST_CONFIG),
    );
    assert.equal(id, 42);
    assert.equal(createCalled, false);
  });

  it("tag ausente em todas as páginas — cria e devolve o novo id", async () => {
    const id = await withMockFetch(
      (async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") {
          return jsonResponse(201, { tag: { id: 777, name: KIT_TEST_SEND_TAG_NAME, created_at: "x" } });
        }
        return jsonResponse(200, { tags: [{ id: 1, name: "outra-tag", created_at: "x" }], pagination: emptyPagination });
      }) as typeof fetch,
      () => resolveTestSendTagId(TEST_CONFIG),
    );
    assert.equal(id, 777);
  });

  it("pagina até achar — tag está na 2ª página", async () => {
    let call = 0;
    const id = await withMockFetch(
      (async () => {
        call++;
        if (call === 1) {
          return jsonResponse(200, {
            tags: [{ id: 1, name: "outra-tag", created_at: "x" }],
            pagination: { ...emptyPagination, has_next_page: true, end_cursor: "cursor2" },
          });
        }
        return jsonResponse(200, {
          tags: [{ id: 55, name: KIT_TEST_SEND_TAG_NAME, created_at: "x" }],
          pagination: emptyPagination,
        });
      }) as typeof fetch,
      () => resolveTestSendTagId(TEST_CONFIG),
    );
    assert.equal(id, 55);
    assert.equal(call, 2);
  });
});

describe("filters", () => {
  it("buildTestSendFilter escopa por tag id", () => {
    assert.deepEqual(buildTestSendFilter(42), [{ all: [{ type: "tag", ids: [42] }] }]);
  });

  it("buildAllSubscribersFilter é o equivalente a 'enviar pra todo mundo' (array vazio — #6323)", () => {
    assert.deepEqual(buildAllSubscribersFilter(), []);
  });
});

describe("#6582 listTagSubscribersPage / countKitTagMembers", () => {
  it("listTagSubscribersPage: GET /tags/{id}/subscribers, desembrulha o envelope", async () => {
    let captured: { url: string } | undefined;
    const result = await withMockFetch(
      (async (url: string) => {
        captured = { url };
        return jsonResponse(200, {
          subscribers: [{ id: 1, email_address: "a@x.com" }],
          pagination: emptyPagination,
        });
      }) as typeof fetch,
      () => listTagSubscribersPage(42, { config: TEST_CONFIG }),
    );
    assert.equal(result.subscribers.length, 1);
    assert.match(captured!.url, /\/tags\/42\/subscribers$/);
  });

  it("countKitTagMembers: soma UMA página inteira", async () => {
    const count = await withMockFetch(
      (async () =>
        jsonResponse(200, {
          subscribers: [
            { id: 1, email_address: "a@x.com" },
            { id: 2, email_address: "b@x.com" },
          ],
          pagination: emptyPagination,
        })) as typeof fetch,
      () => countKitTagMembers(42, TEST_CONFIG),
    );
    assert.equal(count, 2);
  });

  it("countKitTagMembers: 0 membros — o cenário do guard #6582 (tag resolve, ninguém dentro)", async () => {
    const count = await withMockFetch(
      (async () => jsonResponse(200, { subscribers: [], pagination: emptyPagination })) as typeof fetch,
      () => countKitTagMembers(42, TEST_CONFIG),
    );
    assert.equal(count, 0);
  });

  it("countKitTagMembers: pagina até o fim antes de somar", async () => {
    let call = 0;
    const count = await withMockFetch(
      (async () => {
        call++;
        if (call === 1) {
          return jsonResponse(200, {
            subscribers: [{ id: 1, email_address: "a@x.com" }],
            pagination: { ...emptyPagination, has_next_page: true, end_cursor: "cursor2" },
          });
        }
        return jsonResponse(200, {
          subscribers: [
            { id: 2, email_address: "b@x.com" },
            { id: 3, email_address: "c@x.com" },
          ],
          pagination: emptyPagination,
        });
      }) as typeof fetch,
      () => countKitTagMembers(42, TEST_CONFIG),
    );
    assert.equal(count, 3);
    assert.equal(call, 2, "não pode contar só a 1ª página");
  });
});

// Envelope `{ broadcast: { id } }` das respostas mockadas: schema 200 em
// https://developers.kit.com/api-reference/broadcasts/update-a-broadcast
describe("createBroadcast recusa texto corrompido (#17409)", () => {
  const base = { subject: "Que tarefa você quer ver", content: "<p>ok</p>", subscriber_filter: buildAllSubscribersFilter() };
  const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");

  const corrupted: Array<[string, { subject?: string; preview_text?: string; content?: string }]> = [
    ["subject", { subject: latin1("Que tarefa você quer ver...") }],
    ["content", { content: `<p>${latin1("edição")}</p>` }],
    ["content em cp1252", { content: "\u00C3\u2030 hoje" }],
    ["content com \u00C2 solto", { content: "25\u00C2\u00B0C" }],
    ["content com \u00C2 antes de NBSP", { content: "a\u00C2\u00A0b" }],
    ["\u00E0 lido como Latin-1", { content: "ir \u00C3\u00A0 escola" }],
    ["\u00D3 em cp1252 no meio da palavra", { content: "NEG\u00C3\u201CCIO" }],
    ["\u00D3 em cp1252 antes de espa\u00E7o", { subject: "S\u00C3\u201C HOJE" }],
    ["\u00D4 em cp1252 no meio da palavra", { subject: "ROB\u00C3\u201DS" }],
    ["BOM mal decodificado", { content: "\u00EF\u00BB\u00BF<p>ok</p>" }],
    ["\u00C2 antes de &nbsp;", { content: "<p>a\u00C2&nbsp;b</p>" }],
    ["apóstrofo em cp1252", { subject: "it\u00E2\u20AC\u2122s" }],
    ["travessão em cp1252", { preview_text: "IA \u00E2\u20AC\u201D hoje" }],
    ["aspas em latin-1", { content: "\u00E2\u0080\u009Coi" }],
    ["emoji em cp1252", { subject: latin1("\u{1F680} no ar").replace("\u009F", "\u0178") }],
    ["emoji em latin-1", { content: latin1("\u{1F680}") }],
    ["preview_text", { preview_text: "voc\uFFFD" }],
  ];

  for (const [label, override] of corrupted) {
    it(`${label}: lança antes de qualquer requisição`, async () => {
      let calls = 0;
      await withMockFetch(
        (async () => {
          calls++;
          return jsonResponse(201, { broadcast: { id: 1 } });
        }) as typeof fetch,
        () =>
          assert.rejects(
            createBroadcast({ ...base, ...override }, TEST_CONFIG),
            (e) => e instanceof KitCorruptedTextError && isKitCreateCertainlyNotApplied(e),
          ),
      );
      assert.equal(calls, 0);
    });
  }

  it("português legítimo com Ã e Â em caixa alta passa", async () => {
    const result = await withMockFetch(
      (async () => jsonResponse(201, { broadcast: { id: 7 } })) as typeof fetch,
      () =>
        createBroadcast(
          { ...base, subject: "AMANHÃ… IRMÃ’S, MANHÃ” e MAÇÃ — SÃO", content: "<p>CÂMARA, ÂNGULO, MANHÃ</p>" },
          TEST_CONFIG,
        ),
    );
    assert.equal(result.id, 7);
  });
});

describe("updateBroadcast e falsos positivos do guard (#17412)", () => {
  const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");

  for (const field of ["subject", "preview_text", "content"] as const) {
    it(`updateBroadcast recusa ${field} corrompido antes do PATCH`, async () => {
      let calls = 0;
      await withMockFetch(
        (async () => {
          calls++;
          return jsonResponse(200, { broadcast: { id: 1 } });
        }) as typeof fetch,
        () =>
          assert.rejects(
            updateBroadcast(1, { [field]: latin1("edição") }, TEST_CONFIG),
            (e) => e instanceof KitCorruptedTextError,
          ),
      );
      assert.equal(calls, 0);
    });
  }

  it("PATCH sem texto (só send_at) passa", async () => {
    const result = await withMockFetch(
      (async () => jsonResponse(200, { broadcast: { id: 9 } })) as typeof fetch,
      () => updateBroadcast(9, { send_at: null }, TEST_CONFIG),
    );
    assert.equal(result.id, 9);
  });

  for (const text of ["\u201CAT\u00C9 AMANH\u00C3\u201D, disse", "<p>MANH\u00C3\u201D</p>", "AMANH\u00C3\u00A0 tem", "MANH\u00C3\u201C", "a letra \u00C2 isolada", "Plano \u00C2", "Até\u2026\u201D, câmbio \u00E2\u201D"]) {
    it(`aceita ${JSON.stringify(text)}`, () => assertNoCorruptedText({ subject: text, content: "ok" }));
  }
});
