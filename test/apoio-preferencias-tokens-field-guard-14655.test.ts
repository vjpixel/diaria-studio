/**
 * test/apoio-preferencias-tokens-field-guard-14655.test.ts (#14655)
 *
 * Regressão: o `--push` de `scripts/apoio-preferencias-tokens.ts` gravava
 * `pref_token` no Kit sem conferir se o custom field existia. O Kit descarta
 * campo desconhecido em silêncio (#9663): o script contava "N gravado(s)",
 * saía 0, e o rodapé (`{% if subscriber.pref_token != blank %}`) nunca
 * aparecia. O guard aborta antes de qualquer escrita no KV ou no Kit.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  assertPrefTokenFieldReady,
  kitHasPrefTokenField,
  runPrefTokens,
  type TokenDeps,
} from "../scripts/apoio-preferencias-tokens.ts";
import { ApoioPreferenciasError } from "../scripts/lib/apoio-preferencias-store.ts";
import { KIT_PREF_TOKEN_FIELD, resolveApoioPreferenciasConfig } from "../scripts/lib/shared/apoio-preferencias.ts";
import type { SelectableKitSubscriber } from "../scripts/lib/shared/kit-apoio-tag.ts";

const silent = () => {};

function config(enabled: boolean) {
  const r = resolveApoioPreferenciasConfig({ enabled, piloto_niveis: ["patrono"] });
  assert.ok(r.ok);
  return r.config;
}

function recordingDeps(calls: string[]): () => TokenDeps {
  return () => {
    calls.push("makeDeps");
    return {
      putReverse: async (_t, email) => {
        calls.push(`kv:${email}`);
      },
      patchKit: async (id) => {
        calls.push(`kit:${id}`);
      },
    };
  };
}

const SEM_CAMPO: SelectableKitSubscriber[] = [
  { id: 1, email_address: "ana@x.com", state: "active", fields: { apoio_nivel: "patrono" } },
  { id: 2, email_address: "bia@x.com", state: "active", fields: { apoio_nivel: "mantenedor" } },
];

const COM_CAMPO: SelectableKitSubscriber[] = [
  { id: 1, email_address: "ana@x.com", state: "active", fields: { apoio_nivel: "patrono", [KIT_PREF_TOKEN_FIELD]: null as unknown as string } },
  { id: 2, email_address: "bia@x.com", state: "active", fields: { apoio_nivel: "mantenedor", [KIT_PREF_TOKEN_FIELD]: null as unknown as string } },
];

describe("#14655 — kitHasPrefTokenField", () => {
  it("chave ausente em todos = campo não criado; presente (mesmo null) = existe; lista vazia não prova nada", () => {
    assert.equal(kitHasPrefTokenField(SEM_CAMPO), false);
    assert.equal(kitHasPrefTokenField(COM_CAMPO), true);
    assert.equal(kitHasPrefTokenField([{ id: 3, email_address: "c@x.com", state: "active" }]), false);
    assert.equal(kitHasPrefTokenField([]), true);
  });
});

describe("#15962 — assertPrefTokenFieldReady", () => {
  it("campo ausente orienta esperar o atraso do Kit, como o apoio-gate-tokens (#15951)", () => {
    assert.throws(() => assertPrefTokenFieldReady(SEM_CAMPO), (error: Error) => {
      assert.ok(error instanceof ApoioPreferenciasError);
      assert.match(error.message, /atraso de propagação do Kit/);
      assert.match(error.message, /aguarde até 5 minutos/);
      assert.match(error.message, /apenas apoio-preferencias-tokens.ts --push, sem recriar o campo nem refazer o sync/);
      return true;
    });
    assert.doesNotThrow(() => assertPrefTokenFieldReady(COM_CAMPO));
  });
});

describe("#14655 — runPrefTokens --push", () => {
  it("campo pref_token ausente no Kit: aborta antes de gravar no KV ou no Kit", async () => {
    const calls: string[] = [];
    await assert.rejects(
      runPrefTokens({
        push: true,
        config: config(true),
        subs: SEM_CAMPO,
        secret: "s",
        makeDeps: recordingDeps(calls),
        logFn: silent,
      }),
      (e: unknown) => e instanceof ApoioPreferenciasError && /pref_token/.test((e as Error).message),
    );
    assert.deepEqual(calls, []);
  });

  it("campo presente: grava KV e Kit do piloto", async () => {
    const calls: string[] = [];
    const r = await runPrefTokens({
      push: true,
      config: config(true),
      subs: COM_CAMPO,
      secret: "s",
      makeDeps: recordingDeps(calls),
      logFn: silent,
    });
    assert.deepEqual(r, { written: 1, skipped: 0, failed: 0 });
    assert.deepEqual(calls, ["makeDeps", "kv:ana@x.com", "kit:1"]);
  });

  it("dry-run não aplica o guard nem grava nada", async () => {
    const calls: string[] = [];
    const r = await runPrefTokens({
      push: false,
      config: config(true),
      subs: SEM_CAMPO,
      secret: undefined,
      makeDeps: recordingDeps(calls),
      logFn: silent,
    });
    assert.equal(r, null);
    assert.deepEqual(calls, []);
  });

  it("enabled=false continua recusando --push antes do guard do campo", async () => {
    await assert.rejects(
      runPrefTokens({ push: true, config: config(false), subs: COM_CAMPO, secret: "s", makeDeps: recordingDeps([]), logFn: silent }),
      /enabled = false/,
    );
  });
});
