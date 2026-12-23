/**
 * test/list-kit-cursos-inscritos-15273.test.ts (#15273)
 *
 * A página de inscritos da aula ficou sem atualizar porque o Claude tentou o
 * conector MCP do Kit, que recusa sem plano pago. O caminho é a API v4 com
 * `KIT_CURSOS_API_KEY`. Trava:
 *  - a leitura pela API (fetch mockado): chave da conta dos cursos no header,
 *    `status=all`, paginação por cursor;
 *  - o formato que a página consome (nome, e-mail, WhatsApp, data, origem,
 *    estado);
 *  - key ausente e erro de API lançam (lista vazia silenciosa seria pior);
 *  - `--out` recusa arquivo versionado (dado pessoal).
 * Nenhum teste toca rede: `globalThis.fetch` é substituído.
 */

import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";

import {
  buildInscritosPayload,
  fetchKitCursosInscritos,
  pickForm,
  resolveInscritosOutPath,
  toInscrito,
  type KitFormSubscriber,
} from "../scripts/lib/kit-cursos-inscritos.ts";
import { parseListInscritosArgs } from "../scripts/list-kit-cursos-inscritos.ts";
import type { KitCursosConfig } from "../scripts/lib/kit-cursos-utm.ts";

const AULA = "https://diar.ia.br/evento/delegueclaude";
const CFG: KitCursosConfig = {
  apiKeyEnv: "KIT_CURSOS_API_KEY",
  forms: [{ id: 10285964, label: "Aula 17/12 - Delegue ao Claude" }],
};
const ENV = { KIT_CURSOS_API_KEY: "chave-cursos-fake", KIT_API_KEY: "chave-diaria-fake" };

function sub(over: Partial<KitFormSubscriber> & { email_address: string }): KitFormSubscriber {
  return { state: "active", created_at: "2026-12-01T10:00:00Z", ...over };
}

describe("#15273 toInscrito", () => {
  it("lê nome, e-mail, WhatsApp, data do form, origem e estado", () => {
    const i = toInscrito(
      sub({
        id: 900001,
        email_address: "ana@exemplo.com",
        first_name: "Ana",
        added_at: "2026-12-09T22:15:00Z",
        fields: { whatsapp: "5511912345678" },
        referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude`,
        referrer_utm_parameters: { source: "", medium: "", campaign: "", term: "", content: "" },
      }),
    );
    assert.deepEqual(i, {
      kit_id: 900001,
      nome: "Ana",
      email: "ana@exemplo.com",
      whatsapp: "5511912345678",
      inscrito_em: "2026-12-09T22:15:00Z",
      origem: {
        utm_source: "instagram",
        utm_medium: "nextags",
        utm_campaign: "aula-delegueclaude",
        utm_content: null,
        referrer: `${AULA}?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude`,
      },
      estado: "active",
      turma: "sem-campo",
    });
  });

  it("sem added_at usa created_at; campos vazios saem null", () => {
    const i = toInscrito(sub({ email_address: "b@exemplo.com", first_name: " ", fields: { whatsapp: "" }, state: "inactive" }));
    assert.equal(i.kit_id, null);
    assert.equal(i.nome, null);
    assert.equal(i.whatsapp, null);
    assert.equal(i.inscrito_em, "2026-12-01T10:00:00Z");
    assert.equal(i.estado, "inactive");
    assert.equal(i.origem.referrer, null);
  });
});

describe("#15273 buildInscritosPayload", () => {
  it("ordena por data de inscrição e conta por estado", () => {
    const p = buildInscritosPayload(
      CFG.forms[0],
      [
        sub({ email_address: "c@x.com", added_at: "2026-12-10T00:00:00Z", state: "bounced" }),
        sub({ email_address: "a@x.com", added_at: "2026-12-08T00:00:00Z" }),
        sub({ email_address: "b@x.com", added_at: "2026-12-09T00:00:00Z" }),
      ],
      "2026-12-11T05:00:00Z",
    );
    assert.deepEqual(p.inscritos.map((i) => i.email), ["a@x.com", "b@x.com", "c@x.com"]);
    assert.deepEqual(p.por_estado, { active: 2, bounced: 1 });
    assert.equal(p.total, 3);
    assert.equal(p.form_id, 10285964);
    assert.equal(p.account, "kit-cursos");
    assert.equal(p.fetched_at, "2026-12-11T05:00:00Z");
  });
});

describe("#15273 pickForm", () => {
  it("sem --form usa o único form da config; com --form fora da lista rotula pelo id", () => {
    assert.equal(pickForm(CFG).id, 10285964);
    assert.deepEqual(pickForm(CFG, 42), { id: 42, label: "form 42" });
  });
  it("dois forms na config sem --form é ambíguo", () => {
    const dois = { ...CFG, forms: [...CFG.forms, { id: 1, label: "Outro" }] };
    assert.throws(() => pickForm(dois), /passe --form/);
  });
});

describe("#15273 fetchKitCursosInscritos pela API v4 (fetch mockado)", () => {
  const realFetch = globalThis.fetch;
  const realBase = process.env.KIT_API_URL;
  let calls: Array<{ url: string; key: string | null }>;

  beforeEach(() => {
    calls = [];
    process.env.KIT_API_URL = "https://kit.invalid/v4";
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (realBase === undefined) delete process.env.KIT_API_URL;
    else process.env.KIT_API_URL = realBase;
  });

  function mockPages(pages: Array<{ subscribers: unknown[]; next?: string }>): void {
    let n = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), key: headers.get("X-Kit-Api-Key") });
      const page = pages[n++];
      if (!page) throw new Error("página extra não esperada");
      return new Response(
        JSON.stringify({
          subscribers: page.subscribers,
          pagination: { has_next_page: page.next !== undefined, end_cursor: page.next ?? null },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
  }

  it("usa KIT_CURSOS_API_KEY, pede status=all e segue o cursor até o fim", async () => {
    mockPages([
      { subscribers: [sub({ email_address: "a@x.com", added_at: "2026-12-08T00:00:00Z", fields: { whatsapp: "5511900000001" } })], next: "CUR1" },
      { subscribers: [sub({ email_address: "b@x.com", added_at: "2026-12-09T00:00:00Z", state: "inactive" })] },
    ]);
    const p = await fetchKitCursosInscritos({ loadConfig: () => CFG, env: ENV, now: () => "2026-12-11T05:00:00Z" });

    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.key, "chave-cursos-fake", "nunca a chave da diária");
      const u = new URL(c.url);
      assert.equal(u.pathname, "/v4/forms/10285964/subscribers");
      assert.equal(u.searchParams.get("status"), "all");
    }
    assert.equal(new URL(calls[1].url).searchParams.get("after"), "CUR1");
    assert.equal(p.total, 2);
    assert.deepEqual(p.por_estado, { active: 1, inactive: 1 });
    assert.equal(p.inscritos[0].whatsapp, "5511900000001");
  });

  it("key ausente lança sem chamar a API", async () => {
    mockPages([]);
    await assert.rejects(
      fetchKitCursosInscritos({ loadConfig: () => CFG, env: { KIT_API_KEY: "só-a-da-diaria" } }),
      /KIT_CURSOS_API_KEY não definida/,
    );
    assert.equal(calls.length, 0);
  });

  it("erro da API (401) lança em vez de devolver lista vazia", async () => {
    globalThis.fetch = (async () => new Response('{"errors":["unauthorized"]}', { status: 401 })) as typeof fetch;
    await assert.rejects(fetchKitCursosInscritos({ loadConfig: () => CFG, env: ENV }), /401/);
  });
});

describe("#15273 resolveInscritosOutPath (dado pessoal fora do git)", () => {
  // resolve, não join: no Windows o código testado devolve o caminho com a
  // letra do drive (C:\repo\...), e join("/repo") não a tem (#15426).
  const root = resolve("/repo", "diaria-studio");
  it("aceita data/ e caminho fora do repo", () => {
    assert.equal(resolveInscritosOutPath("data/cursos/inscritos.json", root), join(root, "data", "cursos", "inscritos.json"));
    assert.equal(resolveInscritosOutPath("/tmp/x/inscritos.json", root), "/tmp/x/inscritos.json");
  });
  it("recusa arquivo versionado dentro do repo e a própria raiz", () => {
    for (const p of ["inscritos.json", "workers/site/public/inscritos.json", "data-copia/x.json", "."]) {
      assert.throws(() => resolveInscritosOutPath(p, root), /dado pessoal/, p);
    }
  });
});

describe("#15273 parseListInscritosArgs", () => {
  it("aceita --form e --out, nas formas com espaço e com =", () => {
    assert.deepEqual(parseListInscritosArgs(["--form", "10285964", "--out", "data/x.json"]), {
      formId: 10285964,
      turma: undefined,
      out: "data/x.json",
      help: false,
    });
    assert.equal(parseListInscritosArgs(["--form=10285964"]).formId, 10285964);
  });
  it("recusa flag desconhecida, --form não numérico e flag sem valor", () => {
    assert.throws(() => parseListInscritosArgs(["--json"]), /flag desconhecida/);
    assert.throws(() => parseListInscritosArgs(["--form", "abc"]), /numérico/);
    assert.throws(() => parseListInscritosArgs(["--out"]), /exige um valor/);
  });
});
