/**
 * #17741: referência pedida e ausente do `ImagePaths` derruba a imagem. O caso
 * "a mais" é o da #16501, repetido aqui contra o mesmo registro.
 *
 * A fixture é o `transcript_full.jsonl` real de uma execução (agy 1.6.5,
 * 29/12/2026, duas referências), sem edição. A geração bateu em 429, mas a chamada
 * ficou gravada; o teste troca só a pasta temporária pela da execução falsa.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// @ts-expect-error script .js sem declaração de tipos
import { generateWithAntigravity, readGeneratorImagePaths } from "../scripts/antigravity-image.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/agy-transcript-17741/brain", import.meta.url));
const RECORDED_TMP = "/tmp/antigravity-img-Rrf7Br";
const SUBAGENT = "427fc65e-c22f-4200-8af0-d0d0df355dd6";

const brainOf = (home: string) => path.join(home, ".gemini", "antigravity-cli", "brain");
const logOf = (brain: string) => path.join(brain, SUBAGENT, ".system_generated", "logs", "transcript_full.jsonl");

interface Opts {
  refs: number;
  record?: boolean;
  /** `false` mantém a pasta gravada, que não é a desta execução. */
  relocate?: boolean;
  edit?: (text: string, brain: string) => string;
}

/** Simulado só no stdout e na imagem (layout de `antigravity-image-16011.test.ts`). */
async function generate(t: { after(fn: () => void): void }, { refs, record = true, relocate = true, edit }: Opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-17741-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ref = path.join(dir, "ref.png");
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000" } }).png().toFile(ref);
  const out = path.join(dir, "out.jpg");
  const run = async (_args: string[], cwd: string, _ms: number, env: Record<string, string>) => {
    const brain = brainOf(env.HOME);
    if (record) {
      fs.cpSync(FIXTURE, brain, { recursive: true });
      const file = logOf(brain);
      let text = fs.readFileSync(file, "utf8");
      if (relocate) text = text.replaceAll(`${RECORDED_TMP}/`, JSON.stringify(cwd + path.sep).slice(1, -1));
      fs.writeFileSync(file, edit ? edit(text, brain) : text);
    }
    fs.mkdirSync(path.join(brain, "img"), { recursive: true });
    await sharp({ create: { width: 64, height: 64, channels: 3, background: "#fff" } }).png().toFile(path.join(brain, "img", "a.png"));
    return { status: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "done" }), stderr: "" };
  };
  const promise: Promise<unknown> = generateWithAntigravity({ positive: "x", reference_images: Array(refs).fill(ref) }, out, {}, run);
  return { promise, out };
}

test("o registro real é lido por inteiro", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agy-17741-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.cpSync(FIXTURE, brainOf(home), { recursive: true });
  const sent = [`${RECORDED_TMP}/ref0.jpg`, `${RECORDED_TMP}/ref1.jpg`];
  assert.deepEqual(readGeneratorImagePaths(home), { used: sent, calls: [sent], complete: true });
});

test("igual: grava a imagem sem aviso", async (t) => {
  const warn = t.mock.method(console, "error", () => {});
  const { promise, out } = await generate(t, { refs: 2 });
  await promise;
  assert.equal(fs.existsSync(out), true);
  assert.equal(warn.mock.callCount(), 0);
});

test("a mais: arquivo de fora da execução falha sem gravar", async (t) => {
  const { promise, out } = await generate(t, { refs: 2, relocate: false });
  await assert.rejects(promise, /ANTIGRAVITY_FOREIGN_IMAGE/);
  assert.equal(fs.existsSync(out), false);
});

test("a menos: referência pedida e não enviada falha sem gravar", async (t) => {
  const { promise, out } = await generate(t, { refs: 3 });
  await assert.rejects(promise, /ANTIGRAVITY_MISSING_REFERENCE.*: ref2\.jpg$/);
  assert.equal(fs.existsSync(out), false);
});

/** Regrava o `args` do `generate_image` do registro real. */
const editArgs = (change: (args: Record<string, unknown>) => void) => (text: string) =>
  text.trimEnd().split("\n").map((line) => {
    const entry = JSON.parse(line);
    for (const call of entry.tool_calls ?? []) if (call.name === "generate_image") change(call.args);
    return JSON.stringify(entry);
  }).join("\n");

for (const [name, change] of [
  ["sem a chave ImagePaths", (args: Record<string, unknown>) => { delete args.ImagePaths; }],
  ["com ImagePaths vazio", (args: Record<string, unknown>) => { args.ImagePaths = []; }],
] as const) {
  test(`a menos: chamada ${name} falha sem gravar`, async (t) => {
    const { promise, out } = await generate(t, { refs: 2, edit: editArgs(change) });
    await assert.rejects(promise, /ANTIGRAVITY_MISSING_REFERENCE/);
    assert.equal(fs.existsSync(out), false);
  });
}

test("refinamento de imagem do próprio brain/ não conta como falta", async (t) => {
  const { promise } = await generate(t, {
    refs: 2,
    edit: (text, brain) => {
      const call = { name: "generate_image", args: { Prompt: "p", ImagePaths: [path.join(brain, "img", "a.png")] } };
      return `${text.trimEnd()}\n${JSON.stringify({ tool_calls: [call] })}\n`;
    },
  });
  await promise;
});

for (const [name, opts] of [
  ["ausente", { record: false }],
  ["ilegível", { edit: () => "{cortado" }],
  ["com o argumento renomeado", { edit: (text: string) => text.replaceAll('"ImagePaths":', '"image_paths":') }],
] as const) {
  test(`registro ${name} só avisa`, async (t) => {
    const warn = t.mock.method(console, "error", () => {});
    const { promise, out } = await generate(t, { refs: 2, ...opts });
    await promise;
    assert.equal(fs.existsSync(out), true);
    assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("ANTIGRAVITY_IMAGE_PATHS_UNVERIFIED")));
  });
}
