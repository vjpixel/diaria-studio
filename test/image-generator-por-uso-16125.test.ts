/**
 * #16125 — gerador de imagem por uso (eia | 2x1 | 4x5) + fallback do `agy`.
 *
 * Nenhum teste aqui gera imagem nem chama o `agy`/a API do Gemini: os
 * executores são falsos. As mensagens de erro que simulam o `agy` (CLI
 * ausente, deslogado, sem imagem) são SINTÉTICAS, escritas à mão a partir dos
 * códigos de `scripts/antigravity-image.js`; não são saída real do `agy`
 * (isso exige o smoke test no Neo, fora desta PR).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IMAGE_FALLBACK_SCRIPTS,
  IMAGE_USES,
  imageGeneratorConfigErrors,
  resolveImageFallbackForUse,
  resolveImageGenerator,
  resolveImageGeneratorsInUse,
  runWithImageFallback,
  usesGeminiModel,
} from "../scripts/lib/image-backends.ts";
import { parsePlatformConfig } from "../scripts/lib/schemas/platform-config.ts";
import { resolveAiImageProvenance, stderrTail } from "../scripts/eia-compose.ts";
// @ts-expect-error — módulo JS sem declaração de tipos
import { generateWithAntigravity } from "../scripts/antigravity-image.js";
import { checkApiKeyLocks } from "../scripts/lib/preflight-external-locks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("#16125 resolveImageGenerator", () => {
  it("sem chave por uso, todos os usos herdam image_generator (o valor atual segue valendo)", () => {
    const cfg = { image_generator: "gemini" };
    for (const use of IMAGE_USES) assert.equal(resolveImageGenerator(cfg, use), "gemini");
    assert.equal(resolveImageGenerator(cfg), "gemini");
    assert.equal(resolveImageGenerator({}), "gemini");
  });

  it("uso com chave própria usa o dela; os outros herdam", () => {
    const cfg = { image_generator: "gemini", image_generator_by_use: { eia: "antigravity" } };
    assert.equal(resolveImageGenerator(cfg, "eia"), "antigravity");
    assert.equal(resolveImageGenerator(cfg, "2x1"), "gemini");
    assert.equal(resolveImageGenerator(cfg, "4x5"), "gemini");
    assert.equal(resolveImageGenerator(cfg), "gemini"); // formatos manuais seguem o global
  });

  it("uso desconhecido na chamada lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({}, "3x2" as never),
      /uso de imagem desconhecido "3x2" \(válidos: eia, 2x1, 4x5\)/,
    );
  });

  it("uso desconhecido na config lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({ image_generator_by_use: { capa: "gemini" } }, "eia"),
      /image_generator_by_use: uso desconhecido "capa" \(válidos: eia, 2x1, 4x5\)/,
    );
  });

  it("gerador desconhecido por uso ou global lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({ image_generator_by_use: { eia: "dalle" } }, "eia"),
      /image_generator_by_use\.eia: gerador desconhecido "dalle" \(válidos: gemini, comfyui, cloudflare, openai, codex, antigravity\)/,
    );
    assert.throws(() => resolveImageGenerator({ image_generator: "midjourney" }), /image_generator: gerador desconhecido "midjourney"/);
  });

  it("valores aceitos são normalizados para minúsculas", () => {
    assert.equal(resolveImageGenerator({ image_generator_by_use: { "2x1": "Antigravity" } }, "2x1"), "antigravity");
  });

  it("imageGeneratorConfigErrors junta todos os erros", () => {
    const errors = imageGeneratorConfigErrors({ image_generator_by_use: { capa: "gemini", eia: "x" } });
    assert.equal(errors.length, 2);
  });
});

describe("#16125 schema de platform.config.json", () => {
  it("aceita a chave por uso e preserva o valor", () => {
    const cfg = parsePlatformConfig({ image_generator: "gemini", image_generator_by_use: { eia: "antigravity", "4x5": "gemini" } } as never);
    assert.deepEqual(cfg.image_generator_by_use, { eia: "antigravity", "4x5": "gemini" });
  });

  it("rejeita uso e gerador desconhecidos com a mesma mensagem do resolvedor", () => {
    assert.throws(() => parsePlatformConfig({ image_generator_by_use: { capa: "gemini" } } as never), /uso desconhecido \\?"capa/);
    assert.throws(() => parsePlatformConfig({ image_generator_by_use: { eia: "dalle" } } as never), /gerador desconhecido \\?"dalle/);
  });

  it("platform.config.json vivo: É IA? pelo agy com fallback Codex; destaques seguem o global", () => {
    const cfg = parsePlatformConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
    assert.deepEqual(cfg.image_generator_by_use, { eia: "antigravity" });
    assert.equal(resolveImageGenerator(cfg, "eia"), "antigravity");
    assert.equal(resolveImageFallbackForUse(cfg, "eia"), "codex"); // nunca a API paga
    for (const use of IMAGE_USES.filter((u) => u !== "eia")) assert.equal(resolveImageGenerator(cfg, use), "gemini");
  });
});

describe("#16125 geradores em uso e fallback por uso", () => {
  it("resolveImageGeneratorsInUse lista global + por uso, sem repetir", () => {
    assert.deepEqual(resolveImageGeneratorsInUse({ image_generator: "gemini" }), ["gemini"]);
    assert.deepEqual(
      resolveImageGeneratorsInUse({ image_generator: "gemini", image_generator_by_use: { eia: "antigravity", "2x1": "antigravity" } }),
      ["gemini", "antigravity"],
    );
  });

  it("agy sem antigravity.fallback cai na API do Gemini", () => {
    const cfg = { image_generator: "codex", codex: { fallback: "comfyui" }, image_generator_by_use: { eia: "antigravity" } };
    assert.equal(resolveImageFallbackForUse(cfg, "eia"), "gemini");
    assert.equal(resolveImageFallbackForUse(cfg, "2x1"), "comfyui"); // fallback do codex, do outro uso
  });

  it("antigravity.fallback explícito continua valendo", () => {
    const cfg = { image_generator_by_use: { eia: "antigravity" }, antigravity: { fallback: "codex" } };
    assert.equal(resolveImageFallbackForUse(cfg, "eia"), "codex");
  });

  it("usesGeminiModel enxerga o gemini via uso ou via fallback do agy", () => {
    assert.equal(usesGeminiModel({ image_generator: "cloudflare", image_generator_by_use: { "4x5": "gemini" } }), true);
    assert.equal(usesGeminiModel({ image_generator: "cloudflare", image_generator_by_use: { eia: "antigravity" } }), true);
    assert.equal(usesGeminiModel({ image_generator: "cloudflare", image_generator_by_use: { eia: "comfyui" } }), false);
  });
});

describe("#16125 runWithImageFallback com executor falso", () => {
  const ran: string[] = [];
  const fake = (name: string, err?: unknown) => () => {
    ran.push(name);
    if (err) throw err;
  };
  const fail = (msg: string, status = 1) => Object.assign(new Error(msg), { status });

  it("primário ok: não aciona o fallback", async () => {
    ran.length = 0;
    const out = await runWithImageFallback({
      generator: "antigravity",
      fallback: "gemini",
      runPrimary: fake("agy"),
      runFallback: fake("gemini"),
    });
    assert.deepEqual(ran, ["agy"]);
    assert.deepEqual({ backend: out.backend, fellBack: out.fellBack }, { backend: "antigravity", fellBack: false });
  });

  // Motivos SINTÉTICOS (não é saída real do agy): CLI ausente, não logado,
  // falha do CLI, arquivo inválido. Todos chegam como erro do script.
  for (const reason of [
    "ANTIGRAVITY_SPAWN_FAILED: spawn agy ENOENT",
    "ANTIGRAVITY_FAILED: status diferente de SUCCESS",
    "ANTIGRAVITY_FAILED exit=1",
    "NO_IMAGE_FILE: Antigravity terminou sem gravar image.png",
    "ANTIGRAVITY_INVALID_FILE: image.png deve ser arquivo regular",
  ]) {
    it(`agy falha (${reason.split(":")[0]}) → segue pela API do Gemini e registra o backend usado`, async () => {
      ran.length = 0;
      const seen: Array<[string, unknown]> = [];
      const out = await runWithImageFallback({
        generator: "antigravity",
        fallback: resolveImageFallbackForUse({ image_generator_by_use: { eia: "antigravity" } }, "eia"),
        runPrimary: fake("agy", fail(reason)),
        runFallback: (fb) => fake(fb)(),
        onFallback: (fb, e) => void seen.push([fb, (e as Error).message]),
      });
      assert.deepEqual(ran, ["agy", "gemini"]);
      assert.deepEqual(seen, [["gemini", reason]]);
      assert.equal(out.backend, "gemini");
      assert.equal(out.fellBack, true);
      // É IA?: o backend usado é o que vai para o 01-eia-meta.json.
      const prov = resolveAiImageProvenance(out.backend, { gemini: { model: "gemini-nano-banana-2.1" } });
      assert.deepEqual(prov, { ai_backend: "gemini", ai_model: "gemini-nano-banana-2.1" });
    });
  }

  it("agy ok: o meta registra antigravity, não gemini", async () => {
    const out = await runWithImageFallback({ generator: "antigravity", fallback: "gemini", runPrimary: () => {}, runFallback: () => assert.fail("não deve rodar") });
    assert.equal(resolveAiImageProvenance(out.backend, { antigravity: { model: "gemini-4-neon-low" } }).ai_backend, "antigravity");
  });

  it("falha dos dois geradores continua sendo erro (o do fallback, com cause = o do primário)", async () => {
    const e1 = fail("agy caiu", 3);
    const e2 = fail("gemini caiu", 7);
    await assert.rejects(
      runWithImageFallback({ generator: "antigravity", fallback: "gemini", runPrimary: fake("agy", e1), runFallback: fake("gemini", e2) }),
      (e: unknown) => e === e2 && (e as { cause?: unknown }).cause === e1 && (e as { status?: number }).status === 7,
    );
  });

  it("sem fallback, falha do primário relança o erro do primário", async () => {
    const e1 = fail("agy caiu", 3);
    await assert.rejects(
      runWithImageFallback({ generator: "antigravity", fallback: undefined, runPrimary: fake("agy", e1), runFallback: () => assert.fail("não deve rodar") }),
      (e: unknown) => e === e1,
    );
  });

  it("o fallback do agy aponta o script do Gemini", () => {
    assert.equal(IMAGE_FALLBACK_SCRIPTS[resolveImageFallbackForUse({ image_generator_by_use: { "2x1": "antigravity" } }, "2x1")!], "gemini-image.js");
  });
});

describe("#16125 toda leitura de image_generator passa pelo resolvedor", () => {
  function walk(dir: string, out: string[] = []): string[] {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p, out);
      else if (/\.(ts|js|mjs)$/.test(name)) out.push(p);
    }
    return out;
  }
  it("nenhum script lê `.image_generator` direto fora de image-backends.ts", () => {
    const allowed = new Set([join(ROOT, "scripts", "lib", "image-backends.ts")]);
    const offenders: string[] = [];
    for (const f of walk(join(ROOT, "scripts"))) {
      if (allowed.has(f)) continue;
      const code = readFileSync(f, "utf8")
        .split("\n")
        .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
        .join("\n");
      if (/\.image_generator\b/.test(code) || /\bimage_generator\s*\?\?/.test(code)) offenders.push(f.replace(ROOT, ""));
    }
    assert.deepEqual(offenders, []);
  });

  it("image-generate e eia-compose resolvem pelo uso e pelo fallback do uso", () => {
    const gen = readFileSync(join(ROOT, "scripts", "image-generate.ts"), "utf8");
    assert.match(gen, /resolveImageGenerator\(platformCfg, imageUse\)/);
    assert.match(gen, /resolveImageFallbackForUse\(platformCfg, imageUse\)/);
    const eia = readFileSync(join(ROOT, "scripts", "eia-compose.ts"), "utf8");
    assert.match(eia, /resolveImageGenerator\(platformCfg, "eia"\)/);
    assert.match(eia, /resolveImageFallbackForUse\(platformCfg, "eia"\)/);
    assert.match(eia, /usedBackend = outcome\.backend/);
  });
});

describe("#16125 preflight e diagnóstico do agy no É IA?", () => {
  const cfgPath = (): string => {
    const p = join(mkdtempSync(join(tmpdir(), "agy-preflight-")), "platform.config.json");
    writeFileSync(p, JSON.stringify({
      image_generator: "gemini", gemini: { fallback: "codex" },
      image_generator_by_use: { eia: "antigravity" }, antigravity: { fallback: "codex" },
    }));
    return p;
  };
  const run = (agyOk: boolean, codexOk: boolean) => {
    let codexCalls = 0;
    const results = checkApiKeyLocks({
      configPath: cfgPath(),
      runAgyUsage: () => (agyOk ? { status: 0, stdout: "Gemini Models\tWeekly Limit Remaining\t94%\t2026-12-27T14:53:14Z\n" } : { status: null, error: { code: "ENOENT", message: "agy" } }),
      runCodexStatus: () => { codexCalls++; return codexOk ? { status: 0, stdout: "Logged in using ChatGPT" } : { status: 1, stderr: "Not logged in" }; },
      readCodexAuth: () => ({ kind: "fresh", detail: "ok" }),
    });
    const find = (s: string) => results.find((r) => r.dependency.includes(s));
    return { codexCalls, agy: find("Antigravity CLI")!, codex: find("fallback do antigravity")! };
  };

  it("agy ok: nada bloqueia, e o login do Codex é sondado uma vez só", () => {
    const r = run(true, false);
    assert.equal(r.agy.state, "ok");
    assert.deepEqual(r.codex.blocks_stages, []);
    assert.equal(r.codexCalls, 1);
  });

  it("agy ausente com Codex ok: avisa sem bloquear", () => {
    const r = run(false, true);
    assert.equal(r.agy.state, "missing");
    assert.deepEqual(r.agy.blocks_stages, []);
    assert.deepEqual(r.codex.blocks_stages, []);
  });

  it("agy ausente e Codex sem login: bloqueia o Stage 1, onde o É IA? é gerado", () => {
    assert.deepEqual(run(false, false).codex.blocks_stages, [1]);
  });

  it("exit 0 sem a linha de cota não conta como logado", () => {
    const r = checkApiKeyLocks({
      configPath: cfgPath(), runAgyUsage: () => ({ status: 0, stdout: "Please sign in" }),
      runCodexStatus: () => ({ status: 0, stdout: "Logged in using ChatGPT" }), readCodexAuth: () => ({ kind: "fresh", detail: "ok" }),
    }).find((x) => x.dependency.includes("Antigravity CLI"))!;
    assert.equal(r.state, "missing");
    assert.match(r.detail ?? "", /Please sign in/);
  });

  it("a causa sobrevive à ajuda longa do CLI, do agy até o run-log", async () => {
    const sd = { positive: "x", negative: "", final_width: 800, final_height: 450 };
    const stderr = `invalid value "300" for flag -print-timeout: time: missing unit in duration "300"\n${"  --flag  texto de ajuda\n".repeat(200)}`;
    const err = await generateWithAntigravity(sd, "unused.jpg", {}, async () => ({ status: 2, stdout: "", stderr })).then(() => null, (e: Error) => e);
    assert.match(stderrTail(`${err!.message}\n`), /exit=2: invalid value "300".*missing unit/);
  });

  it("stderrTail leva a causa e mascara chave", () => {
    const out = stderrTail(`x\nANTIGRAVITY_FAILED exit=2: missing unit key AIza${"a".repeat(30)}\n`);
    assert.match(out, /missing unit/);
    assert.doesNotMatch(out, /AIza/);
    assert.doesNotMatch(stderrTail("Authorization: Bearer abc.def"), /abc/);
  });
});
