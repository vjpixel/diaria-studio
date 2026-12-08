// #15090: Gemini como gerador padrão de imagens, com o Codex de fallback.
// Antes o fallback só existia quando `image_generator === "codex"`
// (`image-generate.ts`/`eia-compose.ts`, #9088): com o Gemini principal, uma
// falha dele (cota, 5xx) abortava o Stage 3 sem tentar o Codex. Estes testes
// travam (1) a resolução do fallback nas duas direções, (2) que a falha do
// Gemini dispara o Codex e o backend efetivo vira "codex" (legenda, #9095),
// (3) a config de produção e o schema, (4) o preflight do login do Codex como
// fallback (só bloqueia com a key do Gemini ausente).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  resolveImageFallback,
  runImageGeneration,
  GEMINI_FALLBACK_SCRIPTS,
} from "../scripts/lib/image-backends.ts";
import { parsePlatformConfig } from "../scripts/lib/schemas/platform-config.ts";
import { checkApiKeyLocks } from "../scripts/lib/preflight-external-locks.ts";

const ROOT = resolve(import.meta.dirname, "..");

describe("resolveImageFallback (#15090)", () => {
  it("gemini + gemini.fallback=codex → codex-image.js", () => {
    assert.deepEqual(
      resolveImageFallback({ image_generator: "gemini", gemini: { fallback: "codex" } }),
      { backend: "codex", script: "codex-image.js" },
    );
  });

  it("codex + codex.fallback=gemini segue igual (#9088)", () => {
    assert.deepEqual(
      resolveImageFallback({ image_generator: "codex", codex: { fallback: "gemini" } }),
      { backend: "gemini", script: "gemini-image.js" },
    );
  });

  it("gemini sem fallback, ou fallback do OUTRO gerador, → null", () => {
    assert.equal(resolveImageFallback({ image_generator: "gemini" }), null);
    // codex.fallback não vale quando o principal é o gemini
    assert.equal(resolveImageFallback({ image_generator: "gemini", codex: { fallback: "gemini" } }), null);
    assert.equal(resolveImageFallback({ image_generator: "cloudflare", gemini: { fallback: "codex" } }), null);
  });

  it("image_generator ausente = gemini (default do schema)", () => {
    assert.equal(resolveImageFallback({ gemini: { fallback: "codex" } })?.backend, "codex");
  });

  it("mapa do fallback do Gemini aponta scripts existentes", () => {
    for (const script of Object.values(GEMINI_FALLBACK_SCRIPTS)) {
      assert.ok(readFileSync(join(ROOT, "scripts", script), "utf8").length > 0, script);
    }
  });
});

describe("runImageGeneration: falha do Gemini dispara o Codex (#15090)", () => {
  const fallback = { backend: "codex", script: "codex-image.js" };

  it("gemini falha → roda codex-image.js e o backend efetivo é codex", () => {
    const calls: string[] = [];
    const seen: Array<{ generator: string; fallback: string }> = [];
    const effective = runImageGeneration({
      generator: "gemini",
      primaryScript: "gemini-image.js",
      fallback,
      run: (s) => {
        calls.push(s);
        if (s === "gemini-image.js") throw Object.assign(new Error("429"), { status: 1 });
      },
      onFallback: ({ generator, fallback: fb }) => seen.push({ generator, fallback: fb }),
    });
    assert.deepEqual(calls, ["gemini-image.js", "codex-image.js"]);
    assert.equal(effective, "codex");
    assert.deepEqual(seen, [{ generator: "gemini", fallback: "codex" }]);
  });

  it("gemini ok → o Codex nem é chamado", () => {
    const calls: string[] = [];
    const effective = runImageGeneration({ generator: "gemini", primaryScript: "gemini-image.js", fallback, run: (s) => { calls.push(s); } });
    assert.deepEqual(calls, ["gemini-image.js"]);
    assert.equal(effective, "gemini");
  });

  it("gemini e codex falham → relança o erro do fallback, com o status", () => {
    assert.throws(
      () => runImageGeneration({
        generator: "gemini",
        primaryScript: "gemini-image.js",
        fallback,
        run: (s) => { throw Object.assign(new Error(s), { status: s === "codex-image.js" ? 7 : 1 }); },
      }),
      (e: unknown) => (e as { status?: number }).status === 7,
    );
  });

  it("sem fallback → relança o erro do principal", () => {
    assert.throws(
      () => runImageGeneration({ generator: "gemini", primaryScript: "gemini-image.js", fallback: null, run: () => { throw Object.assign(new Error("x"), { status: 3 }); } }),
      (e: unknown) => (e as { status?: number }).status === 3,
    );
  });

  it("image-generate.ts e eia-compose.ts usam a resolução genérica (não o `generator === \"codex\"` antigo)", () => {
    for (const f of ["image-generate.ts", "eia-compose.ts"]) {
      const src = readFileSync(join(ROOT, "scripts", f), "utf8");
      assert.match(src, /resolveImageFallback\(platformCfg\)/, f);
      assert.doesNotMatch(src, /=== "codex" \? platformCfg\.codex\?\.fallback/, f);
    }
  });
});

describe("config de produção e schema (#15090)", () => {
  it("platform.config.json: gemini padrão, codex de fallback", () => {
    const cfg = parsePlatformConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
    assert.equal(cfg.image_generator, "gemini");
    assert.deepEqual(resolveImageFallback(cfg), { backend: "codex", script: "codex-image.js" });
  });

  it("schema preserva as demais chaves do bloco gemini e rejeita fallback inválido", () => {
    const cfg = parsePlatformConfig({ gemini: { model: "m", fallback: "codex", translate_model: "t" } } as never);
    assert.equal((cfg.gemini as Record<string, unknown>).translate_model, "t");
    assert.throws(() => parsePlatformConfig({ gemini: { fallback: "gemini" } } as never));
  });
});

describe("preflight: login do Codex como fallback do Gemini (#15090)", () => {
  const cfgPath = () => {
    const p = join(mkdtempSync(join(tmpdir(), "preflight-15090-")), "platform.config.json");
    writeFileSync(p, JSON.stringify({ image_generator: "gemini", gemini: { fallback: "codex" } }));
    return p;
  };
  const expired = () => ({ status: 1, stdout: "", stderr: "Not logged in" });
  const fresh = { readCodexAuth: () => ({ kind: "fresh" as const, detail: "fixture" }), runCodexProbe: () => { throw new Error("sonda não deveria rodar"); } };

  const withKey = (value: string | undefined, fn: () => void) => {
    const orig = process.env.GEMINI_API_KEY;
    if (value === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = value;
    try { fn(); } finally {
      if (orig !== undefined) process.env.GEMINI_API_KEY = orig; else delete process.env.GEMINI_API_KEY;
    }
  };

  it("key do Gemini presente + Codex expirado → Codex reportado, sem bloquear", () => {
    withKey("AIza_test_15090", () => {
      const r = checkApiKeyLocks({ configPath: cfgPath(), runCodexStatus: expired, ...fresh });
      const codex = r.find((x) => x.dependency.startsWith("Codex CLI"))!;
      assert.equal(codex.state, "expired");
      assert.deepEqual(codex.blocks_stages, []);
      assert.match(codex.dependency, /fallback do Gemini/);
      assert.deepEqual(r.find((x) => x.dependency.includes("GEMINI"))?.blocks_stages, []);
    });
  });

  it("key do Gemini ausente + Codex expirado → os dois bloqueiam", () => {
    withKey(undefined, () => {
      const r = checkApiKeyLocks({ configPath: cfgPath(), runCodexStatus: expired, ...fresh });
      assert.deepEqual(r.find((x) => x.dependency.startsWith("Codex CLI"))?.blocks_stages, [1, 3]);
      assert.deepEqual(r.find((x) => x.dependency.includes("GEMINI"))?.blocks_stages, [1, 3]);
    });
  });
});
