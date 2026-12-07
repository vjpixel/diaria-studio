/**
 * test/clarice-novos-sentcount-cache-14961.test.ts (#14961)
 *
 * A reconciliação de `sentCount` do clarice-novos (#4788) fazia 1 GET de
 * detalhe por campanha `novos` do histórico inteiro, a cada rodada, e caía em
 * 429 da Brevo (100 req/h por conta) em quase toda rodada. Regressão:
 *   - cache morno → zero GETs de detalhe (só a listagem);
 *   - cache frio → no máximo `maxDetailFetches` GETs; o resto fica para a
 *     próxima rodada, sem reportar divergência falsa;
 *   - 429 com Retry-After longo → nenhum retry, falha fail-soft, e o que já foi
 *     buscado antes do 429 fica gravado no cache;
 *   - `TypeError: terminated` (queda de conexão do undici) → fail-soft, cache
 *     parcial gravado.
 *
 * Cliente Brevo falso: `globalThis.fetch` mockado. Nada toca a Brevo ao vivo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { reconcileSentCountAgainstBrevo } from "../scripts/clarice-novos-html-state.ts";
import {
  readNovosSentStatsCache,
  writeNovosSentStatsCache,
  novosSentStatsCachePath,
} from "../scripts/lib/clarice-novos-state.ts";

const LIST = [
  { id: 101, name: "Clarice 2611 grupo:novos-261201" },
  { id: 102, name: "Clarice 2611 grupo:novos-261202" },
  { id: 103, name: "Clarice 2611 grupo:novos-261203" },
  { id: 900, name: "Clarice 2611 grupo:ramp-warm-T1-W3" }, // outro grupo: nunca busca detalhe
];
const SENT: Record<number, number> = { 101: 10, 102: 20, 103: 30 };

type Handler = (url: string) => Response | Promise<Response>;

interface FakeBrevo {
  detailCalls: string[];
  listCalls: string[];
  restore: () => void;
}

function installFakeBrevo(detailHandler?: Handler): FakeBrevo {
  const orig = globalThis.fetch;
  const detailCalls: string[] = [];
  const listCalls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.includes("/emailCampaigns?status=sent")) {
      listCalls.push(url);
      return new Response(JSON.stringify({ campaigns: LIST }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    const m = url.match(/\/emailCampaigns\/(\d+)\?statistics=globalStats/);
    if (m) {
      detailCalls.push(url);
      if (detailHandler) return detailHandler(url);
      return new Response(JSON.stringify({ statistics: { globalStats: { sent: SENT[Number(m[1])] } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new Error(`chamada de fetch inesperada no teste: ${url}`);
  }) as unknown as typeof globalThis.fetch;
  return { detailCalls, listCalls, restore: () => (globalThis.fetch = orig) };
}

async function withEnvAndLogs(fn: () => Promise<void>): Promise<string[]> {
  const errs: string[] = [];
  const origErr = console.error;
  const saved = process.env.BREVO_CLARICE_API_KEY;
  process.env.BREVO_CLARICE_API_KEY = "fake-key-14961";
  console.error = (...a: unknown[]) => errs.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.error = origErr;
    if (saved === undefined) delete process.env.BREVO_CLARICE_API_KEY;
    else process.env.BREVO_CLARICE_API_KEY = saved;
  }
  return errs;
}

test("#14961: cache morno → nenhum GET de detalhe, reconciliação completa", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-warm-"));
  writeNovosSentStatsCache(
    {
      version: 1,
      campaigns: {
        "101": { name: LIST[0].name, sent: 10 },
        "102": { name: LIST[1].name, sent: 20 },
        "103": { name: LIST[2].name, sent: 30 },
      },
    },
    dir,
  );
  const fake = installFakeBrevo();
  try {
    const errs = await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(60, { dataRoot: dir }));
    assert.equal(fake.detailCalls.length, 0, "cache morno não pode gerar GET de detalhe");
    assert.equal(fake.listCalls.length, 1);
    assert.ok(errs.some((e) => /✓ sentCount \(60\) bate/.test(e)), errs.join("\n"));
  } finally {
    fake.restore();
  }
});

test("#14961: cache frio + teto de GETs → busca só o teto, adia a comparação, grava o parcial", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-cold-"));
  const fake = installFakeBrevo();
  try {
    const errs1 = await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(60, { dataRoot: dir, maxDetailFetches: 2 }));
    assert.equal(fake.detailCalls.length, 2);
    assert.ok(errs1.some((e) => /parcial — 1 campanha/.test(e)), errs1.join("\n"));
    assert.ok(!errs1.some((e) => /DIVERGE/.test(e)), "falta de dado não pode virar divergência");
    assert.equal(Object.keys(readNovosSentStatsCache(dir).campaigns).length, 2);

    // 2ª rodada: só a campanha que faltou gera GET.
    const errs2 = await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(60, { dataRoot: dir, maxDetailFetches: 2 }));
    assert.equal(fake.detailCalls.length, 3);
    assert.ok(errs2.some((e) => /✓ sentCount \(60\) bate/.test(e)), errs2.join("\n"));
    assert.equal(Object.keys(readNovosSentStatsCache(dir).campaigns).length, 3);
  } finally {
    fake.restore();
  }
});

test("#14961: 429 com Retry-After longo → sem retry, fail-soft, cache guarda o que veio antes", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-429-"));
  const fake = installFakeBrevo((url) => {
    if (url.includes("/emailCampaigns/101?")) {
      return new Response(JSON.stringify({ statistics: { globalStats: { sent: 10 } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 429, headers: { "retry-after": "3300" } });
  });
  try {
    const errs = await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(60, { dataRoot: dir }));
    // 101 ok + 102 com 429 uma única vez (nenhum retry, nenhum GET da 103).
    assert.equal(fake.detailCalls.length, 2, fake.detailCalls.join("\n"));
    assert.ok(errs.some((e) => /falhou — não bloqueia --finalize: BrevoRateLimitError/.test(e)), errs.join("\n"));
    assert.ok(errs.some((e) => /3300s de espera; sem retry/.test(e)), errs.join("\n"));
    assert.deepEqual(readNovosSentStatsCache(dir).campaigns, { "101": { name: LIST[0].name, sent: 10 } });
  } finally {
    fake.restore();
  }
});

test("#14961: TypeError: terminated (queda de conexão) → fail-soft, nunca lança, cache parcial gravado", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-terminated-"));
  const fake = installFakeBrevo((url) => {
    if (url.includes("/emailCampaigns/101?")) {
      return new Response(JSON.stringify({ statistics: { globalStats: { sent: 10 } } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    throw new TypeError("terminated");
  });
  try {
    const errs = await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(60, { dataRoot: dir }));
    assert.ok(errs.some((e) => /falhou — não bloqueia --finalize: TypeError: terminated/.test(e)), errs.join("\n"));
    assert.deepEqual(Object.keys(readNovosSentStatsCache(dir).campaigns), ["101"]);
  } finally {
    fake.restore();
  }
});

test("#14961: campanha com sent 0 não entra no cache (stats ainda não populadas)", async () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-zero-"));
  const fake = installFakeBrevo((url) => {
    const sent = url.includes("/emailCampaigns/103?") ? 0 : 5;
    return new Response(JSON.stringify({ statistics: { globalStats: { sent } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  try {
    await withEnvAndLogs(() => reconcileSentCountAgainstBrevo(10, { dataRoot: dir }));
    assert.deepEqual(Object.keys(readNovosSentStatsCache(dir).campaigns).sort(), ["101", "102"]);
  } finally {
    fake.restore();
  }
});

test("#14961: cache corrompido → lido como vazio, nunca lança", () => {
  const dir = mkdtempSync(resolve(tmpdir(), "novos-cache-corrupt-"));
  writeFileSync(novosSentStatsCachePath(dir), "{ não é json");
  assert.deepEqual(readNovosSentStatsCache(dir), { version: 1, campaigns: {} });
  writeFileSync(
    novosSentStatsCachePath(dir),
    JSON.stringify({ version: 1, campaigns: { "1": { name: "x", sent: 3 }, "2": { name: "y" }, "3": { name: "z", sent: 0 } } }),
  );
  assert.deepEqual(readNovosSentStatsCache(dir).campaigns, { "1": { name: "x", sent: 3 } });
});
