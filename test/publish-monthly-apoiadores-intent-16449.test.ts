/**
 * #16449: o state só era gravado depois da resposta do `createBroadcast`. Kit
 * cria e a resposta se perde -> a reexecução criava um 2º broadcast agendado.
 *
 * Kit fake; campos da listagem (`id`, `description`, `status`, `send_at`) e
 * paginação: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
 *
 * GUARD DE PUBLICAÇÃO: nenhuma chamada de rede.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, buildApoiadoresKitDescription, type ApoiadoresKitDeps } from "../scripts/publish-monthly-apoiadores-kit.ts";
import {
  apoiadoresCreateIntentPath,
  clearApoiadoresCreateIntent,
  readApoiadoresCreateIntent,
  writeApoiadoresCreateIntent,
  type ApoiadoresState,
} from "../scripts/lib/mensal/monthly-apoiadores-state.ts";
import { KitApiError } from "../scripts/lib/kit-client.ts";
import { FetchNetworkError } from "../scripts/lib/fetch-retry.ts";
import { isKitCreateCertainlyNotApplied } from "../scripts/lib/kit-create-reconcile.ts";
import type { CreateBroadcastInput } from "../scripts/lib/kit-broadcasts.ts";

const CYCLE = "2607-08";
const SEND_AT = "2026-09-15T10:00:00-03:00";
const originalExit = process.exit;
const originalArgv = process.argv;
const originalKey = process.env.KIT_API_KEY;
const roots: string[] = [];

afterEach(() => {
  process.exit = originalExit;
  process.argv = originalArgv;
  if (originalKey === undefined) delete process.env.KIT_API_KEY;
  else process.env.KIT_API_KEY = originalKey;
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

/** Erro como o `kitFetch` de um POST entrega: FetchNetworkError -> TypeError -> código. */
const networkError = (code: string) =>
  new FetchNetworkError("fetchWithRetry: falhou após 1 tentativa(s): fetch failed", {
    cause: new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) }),
  });

interface KitItem {
  id: number;
  description: string;
  status: string;
  send_at: string | null;
  subject?: string;
}

function world() {
  const root = mkdtempSync(join(tmpdir(), "intent-16449-"));
  roots.push(root);
  writeFileSync(join(root, "platform.config.json"), JSON.stringify({ kit_apoiadores: { audience_tag: "apoio-mensal" } }));
  const kit: KitItem[] = [];
  const posts: CreateBroadcastInput[] = [];
  let state: ApoiadoresState | null = null;
  let createError: Error | null = null;
  let kitAccepts = true;
  let listError: Error | null = null;
  let truncated = false;
  let now = new Date("2026-09-01T00:00:00Z");
  const deps: ApoiadoresKitDeps = {
    renderEmail: () => ({ cycle: CYCLE, yymm: "2607", subject: "s", previewText: "p", html: "<p>x</p>", htmlPath: "x.html" }),
    readState: () => state,
    writeState: (_d, s) => void (state = s),
    // persistência REAL da intenção, num diretório temporário.
    readIntent: () => readApoiadoresCreateIntent(root),
    writeIntent: (_d, i) => writeApoiadoresCreateIntent(root, i),
    clearIntent: () => clearApoiadoresCreateIntent(root),
    listBroadcasts: async () => {
      if (listError) throw listError;
      return { broadcasts: [...kit], truncated };
    },
    findTagId: async () => 42,
    countTagMembers: async () => 7,
    createBroadcast: async (input) => {
      posts.push(input);
      const id = 1000 + posts.length;
      if (kitAccepts) {
        kit.push({ id, description: input.description!, status: input.send_at ? "scheduled" : "draft", send_at: input.send_at ?? null, subject: input.subject });
      }
      if (createError) throw createError;
      return { id };
    },
    getBroadcast: async (id) => {
      const b = kit.find((x) => x.id === id)!;
      return { subscriber_filter: [{ all: [{ type: "tag", ids: [42] }] }], status: b.status, send_at: b.send_at, subject: b.subject };
    },
    updateBroadcast: async () => {
      throw new Error("não deveria atualizar");
    },
    now: () => now,
  };
  let timing = ["--schedule", SEND_AT];
  const run = async (...extra: string[]) => {
    process.env.KIT_API_KEY = "fake_key";
    process.argv = ["node", "x", "--cycle", CYCLE, ...timing, ...extra];
    let exit: number | null = null;
    process.exit = ((code?: number) => {
      exit = code ?? 0;
      throw new Error("__exit__");
    }) as typeof process.exit;
    let stderr = "";
    const realErr = process.stderr.write;
    process.stderr.write = ((chunk: string) => ((stderr += chunk), true)) as typeof process.stderr.write;
    let error: Error | null = null;
    try {
      await main(root, deps);
    } catch (e) {
      error = e as Error;
    } finally {
      process.stderr.write = realErr;
    }
    return { exit, stderr, error };
  };
  return {
    run,
    kit,
    posts,
    root,
    setTiming: (args: string[]) => void (timing = args),
    advance: (minutes: number) => void (now = new Date(now.getTime() + minutes * 60_000)),
    hasIntent: () => existsSync(apoiadoresCreateIntentPath(root)),
    state: () => state,
    set: (o: { createError?: Error | null; kitAccepts?: boolean; listError?: Error | null; truncated?: boolean; state?: ApoiadoresState }) => {
      if (o.createError !== undefined) createError = o.createError;
      if (o.kitAccepts !== undefined) kitAccepts = o.kitAccepts;
      if (o.listError !== undefined) listError = o.listError;
      if (o.truncated !== undefined) truncated = o.truncated;
      if (o.state !== undefined) state = o.state;
    },
  };
}

async function lostResponse() {
  const w = world();
  w.set({ createError: networkError("ECONNRESET") });
  const first = await w.run();
  assert.match(first.error?.message ?? "", /sem confirmação.*PODE ter criado/s);
  assert.equal(w.hasIntent(), true);
  w.set({ createError: null });
  return w;
}

describe("#16449 resposta perdida na criação", () => {
  it("2ª execução adota o broadcast achado, sem outro POST", async () => {
    const w = await lostResponse();
    const r = await w.run();
    assert.equal(r.error, null, r.error?.message);
    assert.equal(w.posts.length, 1);
    assert.match(r.stderr, /ACHADO no Kit: id=1001.*nenhum broadcast novo criado/s);
    assert.equal(w.state()?.kitBroadcastId, 1001);
    assert.equal(w.state()?.status, "sent");
    assert.equal(w.state()?.kitAudienceVerified, true);
    assert.equal(w.hasIntent(), false);
  });

  it("pediu agendamento e adotou rascunho: state de rascunho, exit 3 e o --update certo", async () => {
    const w = await lostResponse();
    w.kit[0].send_at = null;
    w.kit[0].status = "draft";
    const r = await w.run();
    assert.equal(r.exit, 3);
    assert.match(r.stderr, /RASCUNHO \(nada sai sozinho\).*--cycle 2607-08 --update --schedule 2026-09-15T10:00:00-03:00/s);
    assert.equal(w.state()?.status, "draft_prepared");
    assert.equal(w.state()?.kitBroadcastId, 1001);
    assert.equal(w.posts.length, 1);
  });

  it("pediu --draft e adotou agendado: state 'sent', exit 3 e o --update --draft", async () => {
    const w = await lostResponse();
    w.setTiming(["--draft"]);
    const r = await w.run();
    assert.equal(r.exit, 3);
    assert.match(r.stderr, /vai sair\).*--cycle 2607-08 --update --draft/s);
    assert.equal(w.state()?.status, "sent");
  });

  it("mesmo instante em outro fuso não é divergência", async () => {
    const w = await lostResponse();
    w.kit[0].send_at = "2026-09-15T13:00:00Z";
    const r = await w.run();
    assert.equal(r.exit, null, r.stderr);
  });

  it("assunto do broadcast adotado vai pro state, com aviso", async () => {
    const w = await lostResponse();
    w.kit[0].subject = "assunto da tentativa";
    const r = await w.run();
    assert.match(r.stderr, /é "assunto da tentativa", DIFERENTE do atual "s"/);
    assert.equal(w.state()?.subject, "assunto da tentativa");
  });

  it("mais de um com a descrição do ciclo: recusa (exit 2) e mantém a intenção", async () => {
    const w = await lostResponse();
    w.kit.push({ id: 7, description: buildApoiadoresKitDescription(CYCLE), status: "scheduled", send_at: SEND_AT });
    const r = await w.run();
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /o Kit tem 2 broadcasts do ciclo \(ids 1001, 7\)/);
    assert.equal(w.posts.length, 1);
    assert.equal(w.hasIntent(), true);
  });

  it("descrição de outro ciclo não conta", async () => {
    const w = await lostResponse();
    w.kit.push({ id: 7, description: buildApoiadoresKitDescription("2606-07"), status: "completed", send_at: SEND_AT });
    await w.run();
    assert.equal(w.state()?.kitBroadcastId, 1001);
  });

  for (const [nome, set, msg] of [
    ["listagem falha", { listError: new Error("HTTP 503") }, /não foi possível consultar o Kit \(HTTP 503\)/],
    ["listagem truncada", { truncated: true }, /veio truncada/],
  ] as const) {
    it(`${nome}: recusa (exit 2), sem POST`, async () => {
      const w = await lostResponse();
      w.set(set);
      const r = await w.run();
      assert.equal(r.exit, 2);
      assert.match(r.stderr, msg);
      assert.equal(w.posts.length, 1);
      assert.equal(w.hasIntent(), true);
    });
  }

  async function nothingInKit() {
    const w = world();
    w.set({ kitAccepts: false, createError: networkError("ECONNRESET") });
    await w.run();
    w.set({ kitAccepts: true, createError: null });
    return w;
  }

  it("nada no Kit e tentativa recente: recusa, mantém a intenção e diz quando repetir", async () => {
    const w = await nothingInKit();
    w.advance(9);
    const r = await w.run();
    assert.equal(r.exit, 2);
    assert.match(r.stderr, /há menos de 10 minutos.*a partir de 2026-09-01T00:10:00\.000Z/s);
    assert.equal(w.posts.length, 1);
    assert.equal(w.hasIntent(), true);
  });

  it("nada no Kit e tentativa antiga: cria de novo", async () => {
    const w = await nothingInKit();
    w.advance(11);
    const r = await w.run();
    assert.match(r.stderr, /nada no Kit com a descrição do ciclo; criando/);
    assert.equal(w.posts.length, 2);
    assert.equal(w.state()?.kitBroadcastId, 1002);
  });

  for (const attemptedAt of [undefined, "ontem"]) {
    it(`attemptedAt ${attemptedAt ?? "ausente"} conta como recente, com a saída manual`, async () => {
      const w = await nothingInKit();
      writeFileSync(
        apoiadoresCreateIntentPath(w.root),
        JSON.stringify({ cycle: CYCLE, description: buildApoiadoresKitDescription(CYCLE), attemptedAt }),
      );
      w.advance(60);
      const r = await w.run();
      assert.equal(r.exit, 2);
      assert.match(r.stderr, /data da tentativa é ilegível.*apague .*apoiadores-kit-create-intent\.json/s);
      assert.equal(w.posts.length, 1);
    });
  }

  for (const [nome, error] of [
    ["4xx", new KitApiError("/broadcasts", 422, "invalid")],
    ["conexão recusada", networkError("ECONNREFUSED")],
  ] as const) {
    it(`falha certa (${nome}) limpa a intenção`, async () => {
      const w = world();
      w.set({ kitAccepts: false, createError: error });
      const r = await w.run();
      assert.match(r.error?.message ?? "", /o Kit não criou o broadcast.*Pode rodar de novo/);
      assert.equal(w.hasIntent(), false);
    });
  }

  it("5xx e 408 não são falha certa", () => {
    assert.equal(isKitCreateCertainlyNotApplied(new KitApiError("/broadcasts", 500, "")), false);
    assert.equal(isKitCreateCertainlyNotApplied(new KitApiError("/broadcasts", 408, "")), false);
  });

  it("--force com resposta perdida: a reexecução sem --force adota o novo, não o antigo", async () => {
    const w = world();
    await w.run();
    w.set({ createError: networkError("ECONNRESET") });
    await w.run("--force");
    w.set({ createError: null });
    const update = await w.run("--update");
    assert.equal(update.exit, 2);
    assert.match(update.stderr, /o --update poderia corrigir o broadcast errado/);
    const r = await w.run();
    assert.equal(r.error, null, r.error?.message);
    assert.equal(w.posts.length, 2);
    assert.equal(w.state()?.kitBroadcastId, 1002);
  });
});
