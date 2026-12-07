/**
 * test/nextags-api-14918.test.ts (#14918)
 *
 * Cliente da API da NexTags AI e o passo opcional de gravar a edição do dia no
 * campo de conta. Nenhum teste toca rede: `fetchImpl` é injetado.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NEXTAGS_API_BASE, NextagsError, getAccount, setAccountField } from "../scripts/lib/nextags.ts";
import { readEditionUrl, setEditionField } from "../scripts/nextags-set-edition.ts";

const URL_OK = "https://diar.ia.br/p/nsa-e-big-techs-alertam";

function fakeFetch(res: Response, seen: { url?: string; init?: RequestInit } = {}): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return res.clone();
  }) as unknown as typeof fetch;
}

/** `ready` (#14980): grava o broadcast Kit agendado e a página mergeada, o estado em que a Etapa 6 roda o passo. */
function editionDir(url: string | null, ready = true): string {
  const dir = mkdtempSync(join(tmpdir(), "nextags-14918-"));
  mkdirSync(join(dir, "_internal"));
  if (url !== null) writeFileSync(join(dir, "_internal", "05-edition-url.txt"), `${url}\n`);
  if (ready) {
    writeFileSync(join(dir, "_internal", "newsletter-kit-published.json"), JSON.stringify({ broadcast_id: 1, status: "scheduled", scheduled_at: "2026-12-08T09:00:00Z" }));
    const slug = url ? url.slice(url.lastIndexOf("/") + 1) : "x";
    writeFileSync(join(dir, "_internal", "site-page-published.json"), JSON.stringify({ published: true, merged: true, slug }));
  }
  return dir;
}

describe("#14918 cliente NexTags", () => {
  it("getAccount: GET com X-ACCESS-TOKEN na base oficial", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    await getAccount({ apiKey: "k", fetchImpl: fakeFetch(Response.json({ id: 1 }), seen) });
    assert.equal(seen.url, `${NEXTAGS_API_BASE}/accounts/me`);
    assert.equal(seen.init?.method, "GET");
    assert.equal((seen.init?.headers as Record<string, string>)["X-ACCESS-TOKEN"], "k");
  });

  it("setAccountField: POST form-data com value; exige success=true", async () => {
    const seen: { url?: string; init?: RequestInit } = {};
    await setAccountField({ apiKey: "k", fetchImpl: fakeFetch(Response.json({ success: true }), seen) }, 42, URL_OK);
    assert.equal(seen.url, `${NEXTAGS_API_BASE}/accounts/bot_fields/42`);
    assert.equal(seen.init?.method, "POST");
    assert.equal(new URLSearchParams(String(seen.init?.body)).get("value"), URL_OK);
    await assert.rejects(setAccountField({ apiKey: "k", fetchImpl: fakeFetch(Response.json({ success: false })) }, 42, "x"), NextagsError);
  });

  it("timeout: fetch que respeita o abort vira NextagsError e o passo vira skipped", async () => {
    const hang = ((_u: string, init?: RequestInit) =>
      new Promise((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
    const dir = editionDir(URL_OK);
    try {
      const r = await setEditionField({ editionDir: dir, apiKey: "k", fieldId: "1", apply: true, fetchImpl: hang, timeoutMs: 20 });
      assert.equal(r.status, "skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("erro HTTP, sem chave e id inválido lançam sem vazar o corpo", async () => {
    await assert.rejects(getAccount({ apiKey: "k", fetchImpl: fakeFetch(new Response("segredo@x.com", { status: 401 })) }), (e: Error) => {
      assert.match(e.message, /401/);
      assert.ok(!e.message.includes("segredo"));
      return true;
    });
    await assert.rejects(getAccount({ apiKey: "" }), /ausente/);
    await assert.rejects(setAccountField({ apiKey: "k" }, 0, "x"), /inválido/);
  });
});

describe("#14918 passo opcional da Etapa 5", () => {
  it("readEditionUrl só aceita https://diar.ia.br/p/{slug}", () => {
    const ok = editionDir(URL_OK);
    const ruim = editionDir("https://evil.example/p/x");
    const sem = editionDir(null);
    try {
      assert.equal(readEditionUrl(ok), URL_OK);
      assert.equal(readEditionUrl(ruim), null);
      assert.equal(readEditionUrl(sem), null);
    } finally {
      for (const d of [ok, ruim, sem]) rmSync(d, { recursive: true, force: true });
    }
  });

  it("fail-soft: sem chave, sem id ou sem URL vira skipped; nunca lança", async () => {
    const dir = editionDir(URL_OK);
    try {
      assert.equal((await setEditionField({ editionDir: dir, apiKey: undefined, fieldId: "1", apply: true })).status, "skipped");
      assert.equal((await setEditionField({ editionDir: dir, apiKey: "k", fieldId: undefined, apply: true })).status, "skipped");
      const semUrl = editionDir(null);
      assert.equal((await setEditionField({ editionDir: semUrl, apiKey: "k", fieldId: "1", apply: true })).status, "skipped");
      rmSync(semUrl, { recursive: true, force: true });
      const down = await setEditionField({ editionDir: dir, apiKey: "k", fieldId: "1", apply: true, fetchImpl: fakeFetch(new Response("x", { status: 500 })) });
      assert.equal(down.status, "skipped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dry-run não chama a API; --apply grava", async () => {
    const dir = editionDir(URL_OK);
    try {
      let calls = 0;
      const counting = (async () => {
        calls++;
        return Response.json({ success: true });
      }) as unknown as typeof fetch;
      const dry = await setEditionField({ editionDir: dir, apiKey: "k", fieldId: "7", apply: false, fetchImpl: counting });
      assert.equal(dry.status, "would_write");
      assert.equal(calls, 0);
      const w = await setEditionField({ editionDir: dir, apiKey: "k", fieldId: "7", apply: true, fetchImpl: counting });
      assert.equal(w.status, "written");
      assert.equal(calls, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
