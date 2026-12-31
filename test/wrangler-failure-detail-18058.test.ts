/** #18058: o anúncio do CLI `cf` no stderr não pode esconder o erro da gravação no KV. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { wranglerFailureDetail } from "../scripts/lib/poll-kv.ts";

const anuncio = "Try the new cf CLI: run it to manage your whole Cloudflare account. ".repeat(12);

describe("wranglerFailureDetail (#18058)", () => {
  it("com o anúncio antes do erro, a linha ERROR e o código da API aparecem", () => {
    const stderr = `${anuncio}\n\u001b[31m✘ [ERROR]\u001b[0m A request to the Cloudflare API failed.\n\n  Authentication error [code: 10000]\n`;
    const detail = wranglerFailureDetail(stderr);
    assert.match(detail, /^✘ \[ERROR\] A request to the Cloudflare API failed\./);
    assert.match(detail, /code: 10000/);
  });

  it("tarja e-mail (inclusive %40) e token, mesmo na fronteira do corte", () => {
    const token = "a1B2".repeat(12);
    const stderr = `[ERROR] /values/score%3Aleitor%40example.com failed\nleitor@example.com ${token} ${"x ".repeat(245)}`;
    const detail = wranglerFailureDetail(stderr);
    assert.doesNotMatch(detail, /leitor|example\.com/);
    assert.ok(!detail.includes(token));
  });

  it("sem linha ERROR, devolve o fim do stderr", () => {
    assert.equal(wranglerFailureDetail(`${anuncio}\nfim`).endsWith("fim"), true);
  });

  it("stderr vazio: mantém o fim do stdout", () => {
    assert.equal(wranglerFailureDetail("", "falhou sem rótulo"), "stdout: falhou sem rótulo");
  });

  it("as três gravações usam o helper", () => {
    for (const f of ["scripts/lib/poll-kv.ts", "scripts/sync-cursos-subscribers-kv.ts", "scripts/sync-artigos-apoio-kv.ts"]) {
      const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
      assert.match(src, /\$\{wranglerFailureDetail\(r\.stderr, r\.stdout\)\}/, f);
      assert.doesNotMatch(src, /stderr\?\.slice\(0, 500\)/, f);
    }
  });
});
