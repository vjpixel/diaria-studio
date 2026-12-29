/**
 * test/latest-edition-redirect-14918.test.ts (#14918)
 *
 * `diar.ia.br/edicao`: link fixo até a edição mais recente, usado na mensagem
 * pronta do chatbot da NexTags AI. Cobre o miolo puro, o Worker do apex (302,
 * contador por rede, fallback na home) e o registro das UTMs `nextags`.
 * Nenhum teste toca rede.
 */

import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LATEST_EDITION_FALLBACK_URL,
  buildLatestEditionTarget,
  isLatestEditionPath,
  latestEditionClickCounterKey,
  latestEditionClickSource,
  nextagsCaptureLink,
  nextagsEditionLink,
  parseLatestEditionLink,
} from "../scripts/lib/shared/latest-edition-redirect.ts";
import { UTM_EMITTERS } from "../scripts/lib/shared/utm-registry.ts";
import { brtDayKey } from "../scripts/lib/shared/brt.ts";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SLUG = "nsa-e-big-techs-alertam-a-criptografia-atual-esta-em-risco";
const FEED = `<?xml version="1.0"?><rss><channel><link>https://diar.ia.br/</link>
<item><title>A</title><link>https://diar.ia.br/p/${SLUG}</link></item>
<item><title>B</title><link>https://diar.ia.br/p/outra</link></item></channel></rss>`;

function workerEnv(feed: Response | Error, counters: Record<string, string>): Env {
  return {
    ASSETS: {
      fetch: async () => {
        if (feed instanceof Error) throw feed;
        return feed.clone();
      },
    } as unknown as Env["ASSETS"],
    POLL: { get: async () => null },
    CURSOS_SUBSCRIBERS: { get: async (k: string) => counters[k] ?? null, put: async (k: string, v: string) => { counters[k] = v; } } as unknown as KVNamespace,
  } as Env;
}

describe("#14918 miolo puro", () => {
  it("parseLatestEditionLink pega o 1º item e rejeita link fora de diar.ia.br/p/", () => {
    assert.equal(parseLatestEditionLink(FEED), `https://diar.ia.br/p/${SLUG}`);
    assert.equal(parseLatestEditionLink(null), null);
    assert.equal(parseLatestEditionLink("<rss></rss>"), null);
    assert.equal(parseLatestEditionLink("<item><link>https://evil.example/p/x</link></item>"), null);
    assert.equal(parseLatestEditionLink("<item><link>https://diar.ia.br/p/x?a=1</link></item>"), null);
  });

  it("isLatestEditionPath casa /edicao e /edicao/, nada além", () => {
    assert.ok(isLatestEditionPath("/edicao"));
    assert.ok(isLatestEditionPath("/edicao/"));
    assert.ok(!isLatestEditionPath("/edicao/261206"));
    assert.ok(!isLatestEditionPath("/edicoes"));
  });

  it("buildLatestEditionTarget leva só utm_* e cai na home sem link", () => {
    const req = new URL("https://diar.ia.br/edicao?utm_source=instagram&utm_medium=nextags&x=1&utm_campaign=edicao-chatbot");
    const t = new URL(buildLatestEditionTarget(req, `https://diar.ia.br/p/${SLUG}`));
    assert.equal(t.pathname, `/p/${SLUG}`);
    assert.equal(t.searchParams.get("utm_medium"), "nextags");
    assert.equal(t.searchParams.get("x"), null);
    assert.equal(buildLatestEditionTarget(new URL("https://diar.ia.br/edicao"), null), LATEST_EDITION_FALLBACK_URL);
  });

  it("latestEditionClickSource usa lista fechada", () => {
    assert.equal(latestEditionClickSource(new URL("https://diar.ia.br/edicao?utm_source=Instagram")), "instagram");
    assert.equal(latestEditionClickSource(new URL("https://diar.ia.br/edicao?utm_source=qualquer-coisa")), "outro");
    assert.equal(latestEditionClickSource(new URL("https://diar.ia.br/edicao")), "outro");
  });
});

describe("#14918 Worker /edicao", () => {
  it("GET → 302 pra edição mais recente do feed, com UTM, e conta o clique por rede", async () => {
    const counters: Record<string, string> = {};
    const day = brtDayKey(); // #14980: o contador usa o dia BRT
    const res = await worker.fetch(new Request(nextagsEditionLink()), workerEnv(new Response(FEED), counters));
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("Location") ?? "");
    assert.equal(loc.origin + loc.pathname, `https://diar.ia.br/p/${SLUG}`);
    assert.equal(loc.searchParams.get("utm_source"), "instagram");
    assert.equal(loc.searchParams.get("utm_medium"), "nextags");
    assert.equal(loc.searchParams.get("utm_campaign"), "edicao-chatbot");
    assert.equal(counters[latestEditionClickCounterKey("instagram", day)], "1");
  });

  it("HEAD não conta; feed 404, ilegível ou que lança cai na home (nunca 404)", async () => {
    const counters: Record<string, string> = {};
    const head = await worker.fetch(new Request("https://diar.ia.br/edicao", { method: "HEAD" }), workerEnv(new Response(FEED), counters));
    assert.equal(head.status, 302);
    assert.deepEqual(counters, {});
    for (const feed of [new Response("nope", { status: 404 }), new Response("<rss/>"), new Error("boom")]) {
      const res = await worker.fetch(new Request("https://diar.ia.br/edicao/"), workerEnv(feed, counters));
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("Location"), LATEST_EDITION_FALLBACK_URL);
    }
  });
});

describe("#14918 registry de UTMs", () => {
  it("os dois links do chatbot estão no inventário com medium=nextags", () => {
    const captacao = UTM_EMITTERS.find((e) => e.id === "instagram-nextags-captacao-14918");
    const edicao = UTM_EMITTERS.find((e) => e.id === "instagram-nextags-edicao-14918");
    assert.ok(captacao && edicao);
    for (const e of [captacao, edicao]) {
      assert.equal(e.source, "instagram");
      assert.equal(e.medium, "nextags");
    }
    assert.equal(captacao.campaignPattern, "captacao-comentario");
    assert.equal(edicao.campaignPattern, "edicao-chatbot");
    assert.ok(edicao.noSignupExpected);
    assert.ok(!captacao.noSignupExpected);
  });

  it("nextagsCaptureLink aponta pra home com a UTM de captação", () => {
    const u = new URL(nextagsCaptureLink());
    assert.equal(u.origin + u.pathname, "https://diar.ia.br/");
    assert.equal(u.searchParams.get("utm_medium"), "nextags");
    assert.equal(u.searchParams.get("utm_campaign"), "captacao-comentario");
  });

  it("o formulário da home grava a UTM do link (campos hidden preenchidos pela query)", () => {
    const html = readFileSync(resolve(ROOT, "workers/site/public/index.html"), "utf8");
    for (const f of ["utm_source", "utm_medium", "utm_campaign"]) assert.match(html, new RegExp(`name="${f}"`));
  });
});

describe("#14980 contador de /edicao por dia BRT", () => {
  it("clique às 23:30 BRT conta no dia BRT, não no dia UTC seguinte", async () => {
    // 2026-12-08T02:30Z = 2026-12-07 23:30 BRT.
    mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-08T02:30:00Z") });
    try {
      const counters: Record<string, string> = {};
      const res = await worker.fetch(new Request(nextagsEditionLink()), workerEnv(new Response(FEED), counters));
      assert.equal(res.status, 302);
      assert.equal(counters[latestEditionClickCounterKey("instagram", "2026-12-07")], "1");
      assert.equal(counters[latestEditionClickCounterKey("instagram", "2026-12-08")], undefined);
    } finally {
      mock.timers.reset();
    }
  });
});
