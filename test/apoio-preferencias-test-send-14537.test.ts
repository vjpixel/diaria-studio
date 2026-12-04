/**
 * test/apoio-preferencias-test-send-14537.test.ts (#14537, passo 2 do rollout)
 *
 * `--test-send` de `scripts/apoio-preferencias-tokens.ts`: teste da merge tag
 * `{{ subscriber.pref_token }}` antes de ligar o piloto, no desenho do
 * `--test-send` do voto (#9261). Todo I/O injetado: nada toca Kit nem KV.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  PREF_TEST_SEND_DELAY_MS,
  renderPrefTestSendHtml,
  runPrefTestSend,
  type PrefTestSendDeps,
} from "../scripts/apoio-preferencias-tokens.ts";
import { ApoioPreferenciasError } from "../scripts/lib/apoio-preferencias-store.ts";
import { KIT_TEST_SEND_TAG_NAME, buildTestSendFilter, type CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";
import {
  APOIO_PREF_PAGE_ORIGIN,
  APOIO_PREF_PAGE_PATH,
  KIT_PREF_TOKEN_FIELD,
  computePrefToken,
  prefTokenKvKey,
} from "../scripts/lib/shared/apoio-preferencias.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const silent = () => {};
const TAG_ID = 777;
const NOW = new Date("2026-12-02T12:00:00.000Z");

/** Base "do Kit": dois membros da tag de teste e um apoiador do Núcleo fora dela. */
const KIT: Record<number, SelectableKitSubscriber> = {
  10: { id: 10, email_address: "Teste@X.com", state: "active", fields: { [KIT_PREF_TOKEN_FIELD]: null as unknown as string } },
  11: { id: 11, email_address: "editor@x.com", state: "active", fields: { [KIT_PREF_TOKEN_FIELD]: null as unknown as string } },
  99: { id: 99, email_address: "nucleo@x.com", state: "active", fields: { apoio_nivel: "patrono", [KIT_PREF_TOKEN_FIELD]: null as unknown as string } },
};

interface Recorder {
  calls: string[];
  kv: Map<string, string>;
  kitPatches: Array<{ id: number; token: string }>;
  broadcasts: CreateBroadcastInput[];
  scheduled: Array<{ id: number; send_at: string }>;
}

function makeDeps(
  opts: { tagId?: number | null; members?: number[]; kit?: Record<number, SelectableKitSubscriber>; rereadFilter?: unknown } = {},
): { deps: PrefTestSendDeps; rec: Recorder } {
  const rec: Recorder = { calls: [], kv: new Map(), kitPatches: [], broadcasts: [], scheduled: [] };
  const kit = opts.kit ?? KIT;
  const memberIds = opts.members ?? [10, 11];
  const deps: PrefTestSendDeps = {
    findTagIdByName: async (name) => {
      rec.calls.push(`tag:${name}`);
      return opts.tagId === undefined ? TAG_ID : opts.tagId;
    },
    fetchTagMembers: async (id) => {
      rec.calls.push(`members:${id}`);
      return memberIds.map((m) => ({ id: m, email: kit[m].email_address.toLowerCase() }));
    },
    getSubscriber: async (id) => {
      rec.calls.push(`get:${id}`);
      return kit[id];
    },
    makeWriteDeps: () => {
      rec.calls.push("makeWriteDeps");
      return {
        putReverse: async (token, email) => {
          rec.calls.push(`kv:${email}`);
          rec.kv.set(prefTokenKvKey(token), email);
        },
        patchKit: async (id, token) => {
          rec.calls.push(`kit:${id}`);
          rec.kitPatches.push({ id, token });
        },
      };
    },
    createBroadcast: async (input) => {
      rec.calls.push("create");
      rec.broadcasts.push(input);
      return { id: 5000 };
    },
    getBroadcast: async (id) => {
      rec.calls.push(`reread:${id}`);
      return { subscriber_filter: opts.rereadFilter === undefined ? buildTestSendFilter(TAG_ID) : opts.rereadFilter };
    },
    updateBroadcast: async (id, input) => {
      rec.calls.push(`schedule:${id}`);
      rec.scheduled.push({ id, send_at: input.send_at });
      return {};
    },
    now: () => NOW,
  };
  return { deps, rec };
}

describe("#14537 — renderPrefTestSendHtml", () => {
  it("leva o rodapé com a merge tag crua, mesmo com o piloto desligado no config", () => {
    const html = renderPrefTestSendHtml();
    assert.ok(html.includes(`{% if subscriber.${KIT_PREF_TOKEN_FIELD} != blank %}`));
    assert.ok(html.includes(`href="${APOIO_PREF_PAGE_ORIGIN}${APOIO_PREF_PAGE_PATH}?t={{ subscriber.${KIT_PREF_TOKEN_FIELD} }}"`));
    // o bloco entra dentro do cartão (antes do fechamento da célula interna)
    assert.ok(html.indexOf("{% endif %}") < html.lastIndexOf("</td></tr></table></td></tr></table>"));
  });
});

describe("#14537 — runPrefTestSend --push", () => {
  it("só os membros da tag de teste recebem token (KV antes do Kit), nunca quem está fora dela", async () => {
    const { deps, rec } = makeDeps();
    const r = await runPrefTestSend({ push: true, secret: "s3cr3t", deps, logFn: silent });
    assert.ok(r);
    assert.equal(r.members, 2);
    assert.deepEqual(r.tokens, { written: 2, skipped: 0, failed: 0 });
    assert.deepEqual(
      rec.kitPatches.map((p) => p.id),
      [10, 11],
    );
    assert.ok(!rec.kitPatches.some((p) => p.id === 99));
    assert.deepEqual([...rec.kv.values()].sort(), ["editor@x.com", "teste@x.com"]);
    // KV antes do Kit para cada membro
    assert.ok(rec.calls.indexOf("kv:teste@x.com") < rec.calls.indexOf("kit:10"));
    assert.ok(rec.calls.indexOf("kv:editor@x.com") < rec.calls.indexOf("kit:11"));
    // token gravado é o do e-mail normalizado
    const expected = await computePrefToken("s3cr3t", "teste@x.com");
    assert.equal(rec.kv.get(prefTokenKvKey(expected)), "teste@x.com");
    assert.equal(rec.kitPatches[0].token, expected);
  });

  it("broadcast [TESTE] filtrado só na tag de teste, rascunho, não público, com o rodapé cru", async () => {
    const { deps, rec } = makeDeps();
    await runPrefTestSend({ push: true, secret: "s", deps, logFn: silent });
    assert.equal(rec.broadcasts.length, 1);
    const bc = rec.broadcasts[0];
    assert.deepEqual(bc.subscriber_filter, buildTestSendFilter(TAG_ID));
    assert.equal(bc.send_at, null);
    assert.equal(bc.public, false);
    assert.ok(bc.subject.startsWith("[TESTE]"));
    assert.ok(bc.content.includes(`?t={{ subscriber.${KIT_PREF_TOKEN_FIELD} }}`));
    assert.ok(rec.calls.includes(`tag:${KIT_TEST_SEND_TAG_NAME}`));
  });

  it("agenda só depois de reler o filtro, para now + 2 min", async () => {
    const { deps, rec } = makeDeps();
    const r = await runPrefTestSend({ push: true, secret: "s", deps, logFn: silent });
    assert.ok(rec.calls.indexOf("reread:5000") < rec.calls.indexOf("schedule:5000"));
    assert.equal(rec.scheduled[0].send_at, new Date(NOW.getTime() + PREF_TEST_SEND_DELAY_MS).toISOString());
    assert.equal(r?.sendAt, rec.scheduled[0].send_at);
  });

  it("filtro relido divergente: broadcast fica em rascunho, nada agendado", async () => {
    const { deps, rec } = makeDeps({ rereadFilter: [{ all: [] }] });
    await assert.rejects(runPrefTestSend({ push: true, secret: "s", deps, logFn: silent }), /NÃO foi agendado/);
    assert.equal(rec.scheduled.length, 0);
  });

  it("releitura que lança: a mensagem manda apagar o rascunho órfão, como no filtro divergente (#14679 item 1)", async () => {
    const { deps, rec } = makeDeps();
    deps.getBroadcast = async () => {
      throw new Error("HTTP 502");
    };
    await assert.rejects(
      runPrefTestSend({ push: true, secret: "s", deps, logFn: silent }),
      (e: unknown) => /HTTP 502/.test((e as Error).message) && /NÃO foi agendado\. Apague-o no painel do Kit\./.test((e as Error).message),
    );
    assert.equal(rec.scheduled.length, 0);
  });

  it("campo pref_token ausente no Kit: aborta antes de qualquer escrita", async () => {
    const semCampo: Record<number, SelectableKitSubscriber> = {
      10: { id: 10, email_address: "teste@x.com", state: "active", fields: {} },
      11: { id: 11, email_address: "editor@x.com", state: "active", fields: {} },
    };
    const { deps, rec } = makeDeps({ kit: semCampo });
    await assert.rejects(
      runPrefTestSend({ push: true, secret: "s", deps, logFn: silent }),
      (e: unknown) => e instanceof ApoioPreferenciasError && /pref_token/.test((e as Error).message),
    );
    assert.ok(!rec.calls.includes("makeWriteDeps"));
    assert.equal(rec.broadcasts.length, 0);
  });

  it("tag de teste inexistente ou vazia: erro, nada gravado", async () => {
    const a = makeDeps({ tagId: null });
    await assert.rejects(runPrefTestSend({ push: true, secret: "s", deps: a.deps, logFn: silent }), /não existe/);
    const b = makeDeps({ members: [] });
    await assert.rejects(runPrefTestSend({ push: true, secret: "s", deps: b.deps, logFn: silent }), /vazia/);
    for (const { rec } of [a, b]) {
      assert.ok(!rec.calls.includes("makeWriteDeps"));
      assert.equal(rec.broadcasts.length, 0);
    }
  });

  it("POLL_SECRET ausente: recusa antes de gravar", async () => {
    const { deps, rec } = makeDeps();
    await assert.rejects(runPrefTestSend({ push: true, secret: undefined, deps, logFn: silent }), /POLL_SECRET/);
    assert.ok(!rec.calls.includes("makeWriteDeps"));
    assert.equal(rec.broadcasts.length, 0);
  });
});

describe("#14537 — runPrefTestSend dry-run", () => {
  it("só lê a tag de teste: não grava KV, não grava Kit, não cria nem agenda broadcast", async () => {
    const { deps, rec } = makeDeps();
    const logs: string[] = [];
    const r = await runPrefTestSend({ push: false, secret: undefined, deps, logFn: (m) => logs.push(m) });
    assert.equal(r, null);
    assert.ok(!rec.calls.includes("makeWriteDeps"));
    assert.equal(rec.kv.size, 0);
    assert.equal(rec.kitPatches.length, 0);
    assert.equal(rec.broadcasts.length, 0);
    assert.equal(rec.scheduled.length, 0);
    assert.ok(logs.some((l) => l.includes("[DRY RUN]")));
  });
});
