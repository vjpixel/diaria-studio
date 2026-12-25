/**
 * test/facebook-raw-photo-id-16600.test.ts (#16600)
 *
 * Foto única agendada: o registro tem o id cru da foto. O nó `photo` não tem
 * `message` e responde `(#100) Tried accessing nonexisting field` (resposta
 * registrada na #3816); só o id composto `{page}_{foto}` é o post. Toda rede é
 * `fetch` mockado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { deleteFacebookScheduledPost } from "../scripts/lib/weekly-social-reschedule.ts";
import { deleteFbPost } from "../scripts/delete-test-schedules.ts";
import { executeRetraction, FACEBOOK_NOT_FOUND_DETAIL } from "../scripts/retract-social-destaque.ts";
import { executeDestaqueReschedule, planDestaqueReschedule, type RescheduleDeps } from "../scripts/lib/edition-destaque-reschedule.ts";
import { buildDeps, otherGraphPostIds } from "../scripts/reschedule-edition-destaque.ts";
import { loadFacebookPagesConfig } from "../scripts/lib/facebook-pages.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nonexisting = () =>
  new Response(JSON.stringify({ error: { message: "(#100) Tried accessing nonexisting field (message)", type: "OAuthException", code: 100 } }), { status: 400 });

function mockFetch(handler: (path: string, method: string) => Response) {
  const calls: string[] = [];
  const impl = (async (u: string | URL, init?: RequestInit) => {
    const path = decodeURIComponent(new URL(String(u)).pathname.split("/").slice(2).join("/"));
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    return handler(path, method);
  }) as typeof fetch;
  return { impl, calls };
}

describe("reschedule-edition-destaque com id cru", () => {
  it("lê message, apaga e exclui os outros ids pelo id composto", async () => {
    const config = JSON.parse(readFileSync(resolve(ROOT, "platform.config.json"), "utf8"));
    const saved = new Map<string, string | undefined>();
    const setEnv = (k: string, v: string) => (saved.set(k, process.env[k]), (process.env[k] = v));
    const origFetch = globalThis.fetch;
    const dir = mkdtempSync(join(tmpdir(), "fb-16600-"));
    try {
      const pages = loadFacebookPagesConfig(config);
      for (const p of pages) {
        setEnv(p.page_id_env, "1");
        setEnv(p.token_env, "t");
      }
      const slug = pages[0].slug;
      const pageId = "1";
      const published = join(dir, "06-social-published.json");
      writeFileSync(published, JSON.stringify({ posts: [] }));
      const m = mockFetch((path, method) => {
        if (path === "555") return nonexisting();
        if (method === "DELETE") return new Response('{"success":true}');
        return new Response(JSON.stringify({ message: "legenda", id: path }));
      });
      globalThis.fetch = m.impl;
      const deps = buildDeps(dir, published);
      assert.equal(await deps.fbMessage(slug, "555"), "legenda");
      await deps.fbDelete(slug, "555", "2030-01-01T00:00:00Z");
      assert.equal((await deps.fbPresence(slug, "555", "2030-01-01T00:00:00Z")).status, "exists");
      assert.deepEqual(m.calls, [`GET ${pageId}_555`, `DELETE ${pageId}_555`, `GET ${pageId}_555`]);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of saved) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("otherPostIds: o próprio post não sobra em nenhuma das duas formas", () => {
    const compose = (id: string) => (id.includes("_") ? id : `1_${id}`);
    const posts = [{ fb_post_id: "1_555" }, { fb_post_id: "555" }, { fb_post_id: "777" }, {}] as unknown as PostEntry[];
    assert.deepEqual(otherGraphPostIds(posts, "555", compose), ["1_777"]);
  });

  it("leitura do Facebook falha antes de qualquer canal mudar", async () => {
    const at = "2026-12-10T12:00:00-03:00";
    const posts: PostEntry[] = [
      { platform: "linkedin", destaque: "d2", subtype: "main", status: "scheduled", scheduled_at: at, worker_queue_key: "queue:li", url: null },
      { platform: "facebook", page: "diaria", destaque: "d2", status: "scheduled", scheduled_at: at, fb_post_id: "555", url: null },
    ];
    const now = new Date("2026-12-10T09:00:00-03:00");
    const writes: string[] = [];
    const deps: RescheduleDeps = {
      listQueue: async () => [{ key: "queue:li", idempotency_key: "k", scheduled_at: at }],
      enqueue: async () => (writes.push("enqueue"), { key: "queue:new" }),
      cancel: async (key) => (writes.push("cancel"), { outcome: "cancelled", key, kvDeleted: true, tombstoned: false }),
      fbMessage: async () => {
        throw new Error("Facebook GET 555 sem message (HTTP 400).");
      },
      fbMedia: () => ({ format: "photo" }),
      fbCheckVideo: async () => {},
      fbPublish: async () => (writes.push("publish"), { kind: "created", id: "n", url: "u" }),
      fbRescheduleVideo: async () => {},
      fbPresence: async () => ({ status: "exists" }),
      fbDelete: async () => void writes.push("delete"),
      record: () => void writes.push("record"),
      now: () => now,
      log: () => {},
    };
    const { moves } = planDestaqueReschedule(posts, "d2", "15:00", now);
    await assert.rejects(executeDestaqueReschedule(moves, deps), /sem message.*Nada foi alterado/);
    assert.deepEqual(writes, []);
  });
});

describe("DELETE pelo id composto", () => {
  it("deleteFacebookScheduledPost compõe por dentro", async () => {
    const m = mockFetch(() => new Response('{"success":true}'));
    await deleteFacebookScheduledPost("555", "t", "v25.0", { pageId: "1", scheduledAt: "2030-01-01T00:00:00Z" }, m.impl);
    assert.deepEqual(m.calls, ["DELETE 1_555"]);
  });

  it("deleteFbPost compõe com o pageId e não duplica o prefixo", async () => {
    const m = mockFetch(() => new Response('{"success":true}'));
    await deleteFbPost("555", "t", "v25.0", "1", m.impl);
    await deleteFbPost("1_555", "t", "v25.0", "1", m.impl);
    assert.deepEqual(m.calls, ["DELETE 1_555", "DELETE 1_555"]);
  });
});

describe("retract: not_found", () => {
  it("diz que o post é inexistente ou sem permissão", async () => {
    const entry: PostEntry = { platform: "facebook", destaque: "d1", status: "scheduled", scheduled_at: null, url: null, fb_post_id: "555" };
    const [r] = await executeRetraction([{ entry, action: "facebook", identifier: "555" }], true, {
      cancelWorker: async () => {
        throw new Error("não usado");
      },
      retractFacebook: async () => ({ outcome: "not_found" }),
    });
    assert.equal(r.detail, FACEBOOK_NOT_FOUND_DETAIL);
    assert.match(r.detail!, /inexistente ou sem permissão/);
  });
});
