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
import { spawnSync } from "node:child_process";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IMAGE_FALLBACK_SCRIPTS,
  IMAGE_USES,
  imageGeneratorConfigErrors,
  noPaidFallbackMessage,
  PAID_IMAGE_GENERATORS,
  resolveImageFallback,
  resolveImageFallbackForUse,
  resolveImageGenerator,
  resolveImageGeneratorsInUse,
  runWithImageFallback,
} from "../scripts/lib/image-backends.ts";
// @ts-expect-error — módulo JS sem declaração de tipos
import { ALLOW_PAID_FLAG, requirePaidImageOptIn } from "../scripts/lib/paid-image-flag.js";
import { parsePlatformConfig } from "../scripts/lib/schemas/platform-config.ts";
import { resolveAiImageProvenance, stderrTail } from "../scripts/eia-compose.ts";
// @ts-expect-error — módulo JS sem declaração de tipos
import { generateWithAntigravity } from "../scripts/antigravity-image.js";
import { checkApiKeyLocks } from "../scripts/lib/preflight-external-locks.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("#16125 resolveImageGenerator", () => {
  it("sem chave por uso, todos os usos herdam image_generator (ausente = codex)", () => {
    const cfg = { image_generator: "comfyui" };
    for (const use of IMAGE_USES) assert.equal(resolveImageGenerator(cfg, use), "comfyui");
    assert.equal(resolveImageGenerator(cfg), "comfyui");
    assert.equal(resolveImageGenerator({}), "codex");
  });

  it("uso com chave própria usa o dela; os outros herdam", () => {
    const cfg = { image_generator: "codex", image_generator_by_use: { eia: "antigravity" } };
    assert.equal(resolveImageGenerator(cfg, "eia"), "antigravity");
    assert.equal(resolveImageGenerator(cfg, "2x1"), "codex");
    assert.equal(resolveImageGenerator(cfg, "4x5"), "codex");
    assert.equal(resolveImageGenerator(cfg), "codex"); // formatos manuais seguem o global
  });

  it("uso desconhecido na chamada lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({}, "3x2" as never),
      /uso de imagem desconhecido "3x2" \(válidos: eia, 2x1, 4x5, carrossel, video\)/,
    );
  });

  it("uso desconhecido na config lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({ image_generator_by_use: { capa: "codex" } }, "eia"),
      /image_generator_by_use: uso desconhecido "capa" \(válidos: eia, 2x1, 4x5, carrossel, video\)/,
    );
  });

  it("gerador desconhecido por uso ou global lança com mensagem clara", () => {
    assert.throws(
      () => resolveImageGenerator({ image_generator_by_use: { eia: "dalle" } }, "eia"),
      /image_generator_by_use\.eia: gerador desconhecido "dalle" \(válidos: codex, antigravity, comfyui\)/,
    );
    assert.throws(() => resolveImageGenerator({ image_generator: "midjourney" }), /image_generator: gerador desconhecido "midjourney"/);
  });

  it("valores aceitos são normalizados para minúsculas", () => {
    assert.equal(resolveImageGenerator({ image_generator_by_use: { "2x1": "Antigravity" } }, "2x1"), "antigravity");
  });

  it("imageGeneratorConfigErrors junta todos os erros", () => {
    const errors = imageGeneratorConfigErrors({ image_generator_by_use: { capa: "codex", eia: "x" } });
    assert.equal(errors.length, 2);
  });
});

describe("#16125 schema de platform.config.json", () => {
  it("aceita a chave por uso e preserva o valor", () => {
    const cfg = parsePlatformConfig({ image_generator: "codex", image_generator_by_use: { eia: "antigravity", "4x5": "codex" } } as never);
    assert.deepEqual(cfg.image_generator_by_use, { eia: "antigravity", "4x5": "codex" });
  });

  it("rejeita uso e gerador desconhecidos com a mesma mensagem do resolvedor", () => {
    assert.throws(() => parsePlatformConfig({ image_generator_by_use: { capa: "codex" } } as never), /uso desconhecido \\?"capa/);
    assert.throws(() => parsePlatformConfig({ image_generator_by_use: { eia: "dalle" } } as never), /gerador desconhecido \\?"dalle/);
  });

  it("platform.config.json vivo: agy em todas as imagens com o Codex de reserva, nunca API paga (#17651, #16277)", () => {
    const cfg = parsePlatformConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8")));
    assert.equal(resolveImageGenerator(cfg), "antigravity");
    assert.deepEqual(
      IMAGE_USES.map((u) => [u, resolveImageGenerator(cfg, u), resolveImageFallbackForUse(cfg, u)]),
      IMAGE_USES.map((u) => [u, "antigravity", "codex"]),
    );
  });
});

describe("#16277 API paga de imagem é recusada", () => {
  for (const paid of PAID_IMAGE_GENERATORS) {
    for (const [label, cfg] of [
      ["global", { image_generator: paid }],
      ["por uso", { image_generator_by_use: { "4x5": paid } }],
      ["codex.fallback", { codex: { fallback: paid } }],
      ["antigravity.fallback", { antigravity: { fallback: paid } }],
    ] as const) {
      it(`${paid} como ${label}: schema, resolvedor e mensagem`, () => {
        assert.throws(() => parsePlatformConfig(cfg as never), /API paga/);
        assert.throws(() => resolveImageGenerator(cfg), /API paga.*#16277/);
      });
    }
  }

  it("nenhum fallback resolve para API paga, e o mapa de scripts não as tem", () => {
    for (const paid of PAID_IMAGE_GENERATORS) {
      assert.equal(resolveImageFallback({ image_generator: "codex", codex: { fallback: paid } }), undefined);
      assert.equal(resolveImageFallback({ image_generator: "antigravity", antigravity: { fallback: paid } }), undefined);
      assert.ok(!(paid in IMAGE_FALLBACK_SCRIPTS));
    }
  });

  it("4:5 não cai no agy (1K): sem reserva, o erro diz que não há API paga", () => {
    const cfg = { image_generator: "codex", codex: { fallback: "antigravity" } };
    assert.equal(resolveImageFallbackForUse(cfg, "4x5"), undefined);
    assert.equal(resolveImageFallbackForUse(cfg, "2x1"), "antigravity");
    assert.match(noPaidFallbackMessage("codex", undefined), /não há gerador de reserva.*Nenhuma API paga/);
  });

  // Processo real, sem rede: a recusa vem antes de ler config, key ou prompt.
  for (const script of ["gemini-image.js", "openai-image.js", "cloudflare-image.js"]) {
    it(`${script} sem --allow-paid-api sai com exit 3`, () => {
      const r = spawnSync(process.execPath, [join(ROOT, "scripts", script), "inexistente.json", "out.jpg"], { cwd: ROOT, encoding: "utf8" });
      assert.equal(r.status, 3, r.stderr);
      assert.match(r.stderr, /API paga de imagem recusada \(#16277\)/);
    });
  }

  it("com a flag o opt-in passa e a flag sai dos argumentos", () => {
    const out = requirePaidImageOptIn(["a.json", ALLOW_PAID_FLAG, "b.jpg"], "x", () => assert.fail("não deve sair"));
    assert.deepEqual(out, ["a.json", "b.jpg"]);
  });

  it("nenhum chamador da pipeline passa a flag", () => {
    for (const f of ["image-generate.ts", "eia-compose.ts", "stage-3-run.ts", "studio-ui/studio-images.ts"]) {
      assert.doesNotMatch(readFileSync(join(ROOT, "scripts", f), "utf8"), /allow-paid-api|ALLOW_PAID_FLAG/);
    }
  });
});

describe("#16125 geradores em uso e fallback por uso", () => {
  it("resolveImageGeneratorsInUse lista global + por uso, sem repetir", () => {
    assert.deepEqual(resolveImageGeneratorsInUse({ image_generator: "codex" }), ["codex"]);
    assert.deepEqual(
      resolveImageGeneratorsInUse({ image_generator: "codex", image_generator_by_use: { eia: "antigravity", "2x1": "antigravity" } }),
      ["codex", "antigravity"],
    );
  });

  it("agy sem antigravity.fallback cai no Codex (#16277)", () => {
    const cfg = { image_generator: "codex", codex: { fallback: "comfyui" }, image_generator_by_use: { eia: "antigravity" } };
    assert.equal(resolveImageFallbackForUse(cfg, "eia"), "codex");
    assert.equal(resolveImageFallbackForUse(cfg, "2x1"), "comfyui"); // fallback do codex, do outro uso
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
      fallback: "codex",
      runPrimary: fake("agy"),
      runFallback: fake("codex"),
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
    it(`agy falha (${reason.split(":")[0]}) → segue pelo Codex e registra o backend usado`, async () => {
      ran.length = 0;
      const seen: Array<[string, unknown]> = [];
      const out = await runWithImageFallback({
        generator: "antigravity",
        fallback: resolveImageFallbackForUse({ image_generator_by_use: { eia: "antigravity" } }, "eia"),
        runPrimary: fake("agy", fail(reason)),
        runFallback: (fb) => fake(fb)(),
        onFallback: (fb, e) => void seen.push([fb, (e as Error).message]),
      });
      assert.deepEqual(ran, ["agy", "codex"]);
      assert.deepEqual(seen, [["codex", reason]]);
      assert.equal(out.backend, "codex");
      assert.equal(out.fellBack, true);
      // É IA?: o backend usado é o que vai para o 01-eia-meta.json.
      const prov = resolveAiImageProvenance(out.backend, { codex: { model: "gpt-5.6-luna" } });
      assert.deepEqual(prov, { ai_backend: "codex", ai_model: "gpt-5.6-luna" });
    });
  }

  it("agy ok: o meta registra antigravity, não codex", async () => {
    const out = await runWithImageFallback({ generator: "antigravity", fallback: "codex", runPrimary: () => {}, runFallback: () => assert.fail("não deve rodar") });
    assert.equal(resolveAiImageProvenance(out.backend, { antigravity: { model: "gemini-4-neon-low" } }).ai_backend, "antigravity");
  });

  it("falha dos dois geradores continua sendo erro (o do fallback, com cause = o do primário)", async () => {
    const e1 = fail("agy caiu", 3);
    const e2 = fail("codex caiu", 7);
    await assert.rejects(
      runWithImageFallback({ generator: "antigravity", fallback: "codex", runPrimary: fake("agy", e1), runFallback: fake("codex", e2) }),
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

  it("o fallback do agy aponta o script do Codex", () => {
    assert.equal(IMAGE_FALLBACK_SCRIPTS[resolveImageFallbackForUse({ image_generator_by_use: { "2x1": "antigravity" } }, "2x1")!], "codex-image.js");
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
      image_generator: "codex", codex: { fallback: "antigravity" },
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
    return { codexCalls, agy: find("Antigravity CLI")!, codex: find("Codex CLI")! };
  };

  it("agy ok e Codex fora: só o 4:5 fica sem gerador; o Codex é sondado uma vez só", () => {
    const r = run(true, false);
    assert.equal(r.agy.state, "ok");
    assert.deepEqual(r.codex.blocks_stages, [3]);
    assert.equal(r.codexCalls, 1);
  });

  it("agy ausente com Codex ok: avisa sem bloquear", () => {
    const r = run(false, true);
    assert.equal(r.agy.state, "missing");
    assert.deepEqual(r.agy.blocks_stages, []);
    assert.deepEqual(r.codex.blocks_stages, []);
  });

  it("agy ausente e Codex sem login: bloqueia os stages 1 e 3", () => {
    assert.deepEqual(run(false, false).codex.blocks_stages, [1, 3]);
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

  it("#16294: causa no começo de uma resposta longa sobrevive ao corte do run-log", async () => {
    const response = `429 RESOURCE_EXHAUSTED ${"prosa ".repeat(300)}fim-da-resposta`;
    const err = await generateWithAntigravity(
      { positive: "x", negative: "", final_width: 800, final_height: 450 }, "unused.jpg", {},
      async () => ({ status: 0, stdout: JSON.stringify({ status: "SUCCESS", response }), stderr: "" }),
    ).then(() => null, (e: Error) => e);
    const tail = stderrTail(`${err!.message}\n`);
    assert.match(tail, /429 RESOURCE_EXHAUSTED/);
    assert.match(tail, /fim-da-resposta/);
  });

  it("stderrTail leva a causa e mascara chave", () => {
    const out = stderrTail(`x\nANTIGRAVITY_FAILED exit=2: missing unit key AIza${"a".repeat(30)}\n`);
    assert.match(out, /missing unit/);
    assert.doesNotMatch(out, /AIza/);
    assert.doesNotMatch(stderrTail("Authorization: Bearer abc.def"), /abc/);
  });
});
