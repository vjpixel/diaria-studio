/**
 * #17741: conferência do `ImagePaths` no registro do `agy`.
 *
 * A fixture é o registro real de uma execução (agy 1.6.5, 29/12/2026, duas
 * referências), sem edição. A geração bateu em 429, mas a chamada ficou gravada.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
// @ts-expect-error script .js sem declaração de tipos
import { checkAgyImagePaths, generateWithAntigravity } from "../scripts/antigravity-image.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/agy-transcript-17741/brain", import.meta.url));
const REF0 = "/tmp/antigravity-img-Rrf7Br/ref0.jpg";
const REF1 = "/tmp/antigravity-img-Rrf7Br/ref1.jpg";

const brainOf = (home: string) => path.join(home, ".gemini", "antigravity-cli", "brain");

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-17741-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function homeWithFixture(t: { after(fn: () => void): void }, without?: string): string {
  const home = tempDir(t);
  fs.cpSync(FIXTURE, brainOf(home), { recursive: true, filter: (src) => path.basename(src) !== without });
  return home;
}

for (const [variant, without] of [["transcript_full", undefined], ["transcript", "transcript_full.jsonl"]] as const) {
  test(`${variant}: lista igual não acusa nada`, (t) => {
    const r = checkAgyImagePaths(homeWithFixture(t, without), [REF0, REF1]);
    assert.deepEqual(r, { extra: [], missing: [], problems: [] });
  });

  test(`${variant}: arquivo a mais`, (t) => {
    const r = checkAgyImagePaths(homeWithFixture(t, without), [REF0]);
    assert.deepEqual(r, { extra: [REF1], missing: [], problems: [] });
  });

  test(`${variant}: arquivo a menos`, (t) => {
    const r = checkAgyImagePaths(homeWithFixture(t, without), [REF0, REF1, "/tmp/x/ref2.jpg"]);
    assert.deepEqual(r, { extra: [], missing: ["/tmp/x/ref2.jpg"], problems: [] });
  });
}

test("registro ausente ou ilegível só entra em problems", (t) => {
  const home = tempDir(t);
  const absent = checkAgyImagePaths(home, [REF0]);
  assert.deepEqual([absent.extra, absent.missing, absent.problems.length], [[], [], 1]);
  const logs = path.join(brainOf(home), "id", ".system_generated", "logs");
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(logs, "transcript.jsonl"), "{cortado");
  const broken = checkAgyImagePaths(home, [REF0]);
  assert.deepEqual([broken.extra, broken.missing, broken.problems.length], [[], [], 1]);
});

test("registro que existe mas não abre só entra em problems, sem perder os outros", (t) => {
  const home = homeWithFixture(t);
  // Diretório com o nome do registro: `existsSync` aceita e a leitura falha com EISDIR.
  fs.mkdirSync(path.join(brainOf(home), "id", ".system_generated", "logs", "transcript.jsonl"), { recursive: true });
  assert.deepEqual(checkAgyImagePaths(home, [REF0]), { extra: [REF1], missing: [], problems: ["EISDIR"] });
});

test("argumento renomeado avisa; linha cortada não esconde o que foi lido; refinamento não conta", (t) => {
  const home = homeWithFixture(t);
  const file = path.join(brainOf(home), "427fc65e-c22f-4200-8af0-d0d0df355dd6", ".system_generated", "logs", "transcript_full.jsonl");
  const real = fs.readFileSync(file, "utf8");

  fs.writeFileSync(file, real.replace('"ImagePaths":', '"image_paths":'));
  const renamed = checkAgyImagePaths(home, [REF0, REF1]);
  assert.deepEqual([renamed.extra, renamed.missing, renamed.problems.length], [[], [], 1]);

  fs.writeFileSync(file, `${real.trimEnd()}\n{cortado`);
  const cut = checkAgyImagePaths(home, [REF0]);
  assert.deepEqual([cut.extra, cut.problems.length], [[REF1], 1]);

  const call = { name: "generate_image", args: { Prompt: "p", ImagePaths: [path.join(brainOf(home), "id", "a.png")] } };
  fs.writeFileSync(file, `${real.trimEnd()}\n${JSON.stringify({ tool_calls: [call] })}\n`);
  assert.deepEqual(checkAgyImagePaths(home, [REF0, REF1]), { extra: [], missing: [], problems: [] });
});

/**
 * Simulado: stdout e layout do `brain/` seguem `antigravity-image-16011.test.ts`
 * e `docs/antigravity-image.md`.
 */
/** `run` falso que deixa no HOME isolado a imagem e, se pedido, o registro real. */
function fakeAgy(withRecord: boolean) {
  return async (_args: string[], _cwd: string, _ms: number, env: Record<string, string>) => {
    const brain = brainOf(env.HOME);
    if (withRecord) fs.cpSync(FIXTURE, brain, { recursive: true });
    const dir = path.join(brain, "img");
    fs.mkdirSync(dir, { recursive: true });
    await sharp({ create: { width: 64, height: 64, channels: 3, background: "#fff" } }).png().toFile(path.join(dir, "a.png"));
    return { status: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "done" }), stderr: "" };
  };
}

test("geração: lista diferente falha sem gravar; sem registro só avisa", async (t) => {
  const dir = tempDir(t);
  const ref = path.join(dir, "ref.png");
  await sharp({ create: { width: 8, height: 8, channels: 3, background: "#000" } }).png().toFile(ref);
  const sd = { positive: "x", reference_images: [ref] };
  const out = path.join(dir, "out.jpg");
  const warn = t.mock.method(console, "error", () => {});

  // O registro real aponta outra pasta: os dois arquivos estão a mais e o enviado, a menos.
  await assert.rejects(generateWithAntigravity(sd, out, {}, fakeAgy(true)), /ANTIGRAVITY_REFERENCE_MISMATCH/);
  assert.equal(fs.existsSync(out), false);

  await generateWithAntigravity(sd, out, {}, fakeAgy(false));
  assert.equal(fs.existsSync(out), true);
  assert.ok(warn.mock.calls.some((c) => String(c.arguments[0]).includes("ANTIGRAVITY_IMAGEPATHS_UNCHECKED")));
});
