/**
 * #17349 — a falta de Codex, OpenCV ou ffmpeg para o rodízio do carrossel avisa
 * antes da Etapa 1, sem mudar exit code. Nenhum programa real é chamado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { carouselToolsNotice, missingTools, missingToolsByFormat, MISSING_AGY, MISSING_CODEX, MISSING_GENERATOR, type ToolProbeDeps } from "../scripts/lib/carousel-rotation-tools.ts";
import { montageSetupCommand } from "../scripts/lib/diaria/video-montage-env.ts";
import { main } from "../scripts/run-edition-stages.ts";

const CONFIG = { publishing: { social: { instagram: { rodizio_carrossel: { enabled: true, inicio: "261224" } } } } };

function deps(broken: string[], platform: NodeJS.Platform = "win32", agy = false) {
  const calls: string[] = [];
  const d: ToolProbeDeps = {
    ok: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return !broken.some((b) => `${cmd} ${args.join(" ")}`.includes(b));
    },
    agyOk: () => {
      calls.push("agy usage");
      return agy;
    },
    exists: () => false,
    env: {},
    platform,
    home: "/home/u",
  };
  return { d, calls };
}

describe("#17349 carouselToolsNotice", () => {
  it("sem OpenCV e sem ffmpeg no Windows: diz o que falta e como instalar, sem uv", () => {
    const n = carouselToolsNotice(CONFIG, "261228", deps(["cv2", "-version"]).d)!;
    assert.match(n, /^AVISO \(#17349\)/);
    assert.match(n, /Python sem OpenCV, ffmpeg/);
    assert.match(n, /winget install --id Gyan\.FFmpeg -e/);
    assert.match(n, /python -m venv/);
    assert.doesNotMatch(n, /\buv\b/);
  });
  it("sem login no Codex", () => {
    const n = carouselToolsNotice(CONFIG, "261228", deps(["login status"], "linux").d)!;
    assert.match(n, /codex login/);
    assert.doesNotMatch(n, /OpenCV/);
  });
  it("máquina pronta: sem aviso", () => {
    assert.equal(carouselToolsNotice(CONFIG, "261228", deps([]).d), null);
  });
  it("edição fora do teste ou rodízio desligado: nada é sondado", () => {
    for (const [cfg, ed] of [[CONFIG, "261223"], [{}, "261228"]] as const) {
      const { d, calls } = deps(["cv2"]);
      assert.equal(carouselToolsNotice(cfg, ed, d), null);
      assert.deepEqual(calls, []);
    }
  });
  it("o rodízio só de imagem não exige Python nem ffmpeg", () => {
    assert.deepEqual(missingTools(["desenho"], {}, deps(["cv2", "-version"]).d), []);
  });
  it("#17645: com o agy de principal, basta um dos dois geradores logado", () => {
    const cfg = { image_generator: "antigravity", image_generator_by_use: { video: "codex" } };
    assert.deepEqual(missingTools(["desenho"], cfg, deps(["login status"], "linux", true).d), []);
    assert.deepEqual(missingTools(["desenho"], cfg, deps(["login status"], "linux").d), [MISSING_CODEX, MISSING_AGY]);
    // O vídeo segue só no Codex: o agy logado não o salva.
    assert.deepEqual(missingTools(["video"], cfg, deps(["login status"], "linux", true).d), [MISSING_CODEX]);
    const { d, calls } = deps([], "linux", true);
    assert.deepEqual(missingTools(["desenho"], cfg, d), []);
    assert.ok(!calls.includes("agy usage"), "Codex logado: o agy não precisa ser sondado");
  });
  it("#17645: sem Codex, o vídeo para e o ilustrado segue pelo agy; cada programa é sondado uma vez", () => {
    const cfg = { image_generator: "antigravity", image_generator_by_use: { video: "codex" } };
    const { d, calls } = deps(["login status"], "linux", true);
    const by = missingToolsByFormat(["desenho", "video", "desenho"], cfg, d);
    assert.deepEqual([...by], [["desenho", []], ["video", [MISSING_CODEX]]]);
    assert.equal(new Set(calls).size, calls.length, `sonda repetida: ${calls.join("; ")}`);
  });
  it("#17645: gerador sem suporte no carrossel não passa por máquina pronta", () => {
    assert.deepEqual(missingTools(["desenho"], { image_generator: "comfyui" }, deps([]).d), [MISSING_GENERATOR]);
  });
  it("comando de setup do Windows não depende de uv", () => {
    assert.doesNotMatch(montageSetupCommand("win32"), /\buv\b/);
  });
});

describe("#17349 run-edition-stages", () => {
  function run(argv: string[], carousel: () => string | null, image: "ok" | "blocked" = "ok") {
    const root = mkdtempSync(join(tmpdir(), "diaria-17349-"));
    writeFileSync(join(root, "platform.config.json"), JSON.stringify(CONFIG));
    const out: string[] = [];
    const err: string[] = [];
    try {
      const code = main(argv, {
        execFn: (() => "") as never,
        resolveClaudeBinFn: () => "claude-fake",
        authPreflightFn: () => ({ error: null, warning: null }),
        assertSentinelFn: (() => ({ ok: true })) as never,
        imagesStageDoneFn: () => false,
        imageCheckFn: () => (image === "ok" ? { status: "ok" } : { status: "unverified", reason: "x" }),
        carouselNoticeFn: carousel,
        env: {},
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        repoRootAbs: root,
      });
      return { code, out, err };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const warn = () => "AVISO (#17349): falta ffmpeg";

  it("--check-image-generators: o aviso abre a saída quando só o rodízio falha", () => {
    const { code, out } = run(["--edition", "261228", "--check-image-generators"], warn);
    assert.equal(code, 0);
    assert.equal(out.join("\n"), "AVISO (#17349): falta ffmpeg\nGeradores de imagem: ok.");
  });
  it("--check-image-generators: com os dois avisos, saem os dois", () => {
    const { out } = run(["--edition", "261228", "--check-image-generators"], warn, "blocked");
    assert.match(out.join("\n"), /^AVISO \(#17260\)[\s\S]*AVISO \(#17349\)/);
  });
  it("execução normal: aviso no stderr e no resumo, exit inalterado", () => {
    const { code, out, err } = run(["--edition", "261228", "--through", "2"], warn);
    assert.equal(code, 0);
    assert.ok(err.includes("AVISO (#17349): falta ffmpeg"));
    assert.match(out.at(-1)!, /AVISO \(#17349\)/);
  });
  it("conferência que lança não derruba a execução", () => {
    const { code, err } = run(["--edition", "261228", "--through", "2"], () => {
      throw new Error("quebrou");
    });
    assert.equal(code, 0);
    assert.ok(err.some((l) => /não conferidas: quebrou/.test(l)));
  });
});
