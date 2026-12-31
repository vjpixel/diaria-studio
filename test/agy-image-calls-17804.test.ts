/** #17804: contagem de `generate_image` por imagem pedida ao `agy`. Registro simulado no layout de `agy-imagepaths-17741.test.ts`. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
// @ts-expect-error — módulo JS sem tipos
import { generateWithAntigravity, IMAGE_CALLS_LEDGER } from "../scripts/antigravity-image.js";
import { portraitRefusal } from "../scripts/lib/retrato-publico.ts";

const CONVERSATION = "11111111-1111-4111-8111-111111111111";
const CALL = JSON.stringify({ tool_calls: [{ name: "generate_image", args: { Prompt: "segredo do prompt" } }] });

/** Roda uma geração com o registro dado e devolve as linhas do ledger. */
async function generate(transcript: string | null, extra: { timeout?: boolean; image?: boolean; blockLedger?: boolean; out?: string } = {}) {
  const edition = fs.mkdtempSync(path.join(os.tmpdir(), "agy-calls-"));
  const ledger = path.join(edition, IMAGE_CALLS_LEDGER);
  fs.mkdirSync(path.join(edition, "_internal"));
  if (extra.blockLedger) fs.mkdirSync(ledger); // diretório no lugar do arquivo: o append falha
  const out = path.join(edition, extra.out ?? "04-d1.jpg");
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const run = async (_args: string[], _cwd: string, _ms: number, env: Record<string, string>) => {
    const brain = path.join(env.HOME ?? env.USERPROFILE, ".gemini", "antigravity-cli", "brain", CONVERSATION);
    const logs = path.join(brain, ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    if (transcript !== null) fs.writeFileSync(path.join(logs, "transcript_full.jsonl"), transcript);
    if (extra.timeout) return { error: Object.assign(new Error("t"), { code: "ETIMEDOUT" }) };
    if (extra.image !== false) await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } }).jpeg().toFile(path.join(brain, "a.jpg"));
    return { status: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "ok" }) };
  };
  try {
    const error = await generateWithAntigravity({ positive: "x" }, out, {}, run).then(() => undefined, (e: Error) => e);
    const text = !extra.blockLedger && fs.existsSync(ledger) ? fs.readFileSync(ledger, "utf8") : "";
    return { error, text, lines: text.split("\n").filter(Boolean).map((l) => JSON.parse(l)), generated: fs.existsSync(out) };
  } finally {
    fs.rmSync(edition, { recursive: true, force: true });
  }
}

describe("#17804 — chamadas ao gerador por imagem", () => {
  it("registra quantas vezes generate_image foi chamado, sem o prompt", async () => {
    const r = await generate(`${CALL}\n${CALL}\n${CALL}\n`);
    assert.equal(r.error, undefined);
    assert.equal(r.lines.length, 1);
    const { ts, ...line } = r.lines[0];
    assert.ok(ts);
    assert.deepEqual(line, { image: "04-d1.jpg", calls: 3, calls_seen: 3, ok: true });
    assert.doesNotMatch(r.text, /segredo/);
  });

  it("imagem do carrossel, fundo em _internal/: registra no _internal/ da edição", async () => {
    const image = "_internal/carrossel/d1/pintura/tinta-1-0.jpg";
    const r = await generate(`${CALL}\n`, { out: image });
    assert.equal(r.error, undefined);
    assert.deepEqual([r.lines.length, r.lines[0]?.image, r.lines[0]?.calls], [1, image, 1]);
  });

  for (const [caso, transcript, seen] of [
    ["registro ausente", null, 0],
    ["linha cortada", `${CALL}\n{"tool_c`, 1],
    ["nenhuma chamada visível", `{"type":"x"}\n`, 0],
  ] as const) {
    it(`${caso}: contagem desconhecida (null), nunca 0 ou 1`, async () => {
      const r = await generate(transcript);
      assert.equal(r.lines[0].calls, null);
      assert.equal(r.lines[0].calls_seen, seen);
    });
  }

  it("REFERENCE_FAILED no meio de resposta longa: a marca sobrevive ao corte (#18072)", async () => {
    for (const [reason, tag] of [["could not read the file", "falhou"], ["blocked by content policy", "recusa"]] as const) {
      const response = `${"preâmbulo ".repeat(40)}REFERENCE_FAILED: ${reason} ${"explicação ".repeat(40)}`;
      const run = async () => ({ status: 0, stdout: JSON.stringify({ status: "SUCCESS", response }) });
      const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agy-ref-")), "a.jpg");
      const error = (await generateWithAntigravity({ positive: "x" }, out, {}, run).then(() => undefined, (e: Error) => e))!;
      assert.doesNotMatch(error.message, /REFERENCE_FAILED/);
      assert.ok(error.message.includes(`[agy_referencia=${tag}]`), error.message);
      assert.equal(portraitRefusal(error), tag === "recusa" ? "recusa" : null);
    }
  });

  it("timeout e geração sem imagem também registram, com ok: false", async () => {
    const timeout = await generate(`${CALL}\n`, { timeout: true });
    assert.match(timeout.error!.message, /ANTIGRAVITY_TIMEOUT/);
    assert.deepEqual([timeout.lines[0].calls, timeout.lines[0].calls_seen, timeout.lines[0].ok], [null, 1, false]);
    const semImagem = await generate(`${CALL}\n`, { image: false });
    assert.match(semImagem.error!.message, /NO_IMAGE_FILE/);
    assert.deepEqual([semImagem.lines[0].calls, semImagem.lines[0].ok], [1, false]);
  });

  it("falha ao gravar a contagem não derruba a geração", async () => {
    const r = await generate(`${CALL}\n`, { blockLedger: true });
    assert.equal(r.error, undefined);
    assert.equal(r.generated, true);
  });
});
