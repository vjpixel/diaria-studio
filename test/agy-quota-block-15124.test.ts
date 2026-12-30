/**
 * #15124: depois de um 429 de cota longa, a próxima imagem não chama o `agy`.
 * Os prazos "140h11m" e "3h46m33s" são os de 29/12/2026 (#17893); o `agy` é
 * sempre um dublê.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { agyBlockReason, recordAgyFailure, resetAfterMs } from "../scripts/lib/agy-quota-block.ts";
import { generatorFailureLog, quotaResetIn } from "../scripts/lib/image-backends.ts";
import { generateCarouselImage } from "../scripts/carrossel-narrativo.ts";

const ROOT = resolve(import.meta.dirname, "..");
const quota = (reset: string) =>
  "Could not generate the image: `generate_image` returned a quota/capacity error (`RESOURCE_EXHAUSTED`, HTTP 429): "
  + `"You have exhausted your capacity on this model. Your quota will reset after ${reset}." No image file was created.`;
const NOW = Date.parse("2026-12-29T23:45:00Z");

const withDir = async (fn: (dir: string) => unknown): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "agy-quota-"));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe("#15124 bloqueio do agy por cota longa", () => {
  it("lê o prazo informado", () => {
    assert.equal(resetAfterMs("140h11m"), (140 * 60 + 11) * 60_000);
    assert.equal(resetAfterMs("3h46m33s"), (3 * 3600 + 46 * 60 + 33) * 1000);
    assert.equal(resetAfterMs("logo"), undefined);
  });

  it("429 longo bloqueia até o prazo, expira sozinho e leva o motivo ao run-log", () => withDir((dir) => {
    const file = join(dir, "sub", "quota.json");
    recordAgyFailure(quota("140h11m"), file, NOW);
    const reason = agyBlockReason(file, NOW + 3_600_000)!;
    const log = generatorFailureLog("antigravity", new Error(`exit 1 — ${reason}`.slice(-300)));
    assert.equal(log.details.reset_after, "139h11m");
    assert.match(log.note!, /429/);
    assert.match(reason, /ANTIGRAVITY_QUOTA_BLOCKED/);
    assert.equal(quotaResetIn(reason), undefined, "não pode impedir a repetição em série da reserva");
    const saved = readFileSync(file, "utf8");
    recordAgyFailure(reason, file, NOW + 3_600_001);
    assert.equal(readFileSync(file, "utf8"), saved, "o motivo do bloqueio não vale como 429 novo");
    assert.equal(agyBlockReason(file, NOW + resetAfterMs("140h11m")!), undefined);
  }));

  it("429 curto, sem prazo ou outra falha não bloqueiam", () => withDir((dir) => {
    const file = join(dir, "quota.json");
    for (const message of [quota("3h46m33s"), quota("45s"), "HTTP 429 Too Many Requests", "HTTP 503 No capacity available"]) {
      recordAgyFailure(message, file, NOW);
      assert.equal(existsSync(file), false, message);
    }
  }));

  it("arquivo ausente ou ilegível vale como sem bloqueio", () => withDir((dir) => {
    const file = join(dir, "quota.json");
    assert.equal(agyBlockReason(file, NOW), undefined);
    for (const bad of ["{", "null", "{}", '{"until":"amanhã"}']) {
      writeFileSync(file, bad);
      assert.equal(agyBlockReason(file, NOW), undefined, bad);
    }
  }));

  it("carrossel: a 2ª rodada vai direto para o Codex", () => withDir(async (dir) => {
    const agyQuotaFile = join(dir, "quota.json");
    let agyCalls = 0;
    const deps = () => ({
      agyQuotaFile,
      agyState: { exhausted: false }, // processo novo
      config: { image_generator: "antigravity" },
      agy: async () => { agyCalls++; throw new Error(quota("140h11m")); },
      codex: async (_sd: object, out: string) => writeFileSync(out, "x"),
      lock: { dir: join(dir, "lock") },
    });
    await generateCarouselImage("p", join(dir, "a.jpg"), [], [1080, 1350], dir, deps());
    await generateCarouselImage("p", join(dir, "b.jpg"), [], [1080, 1350], dir, deps());
    assert.equal(agyCalls, 1);
    assert.ok(existsSync(join(dir, "b.jpg")));
  }));

  it("CLI: grava no 429 longo e não chama o agy na imagem seguinte", { skip: process.platform === "win32" }, () => withDir((dir) => {
    const calls = join(dir, "chamadas");
    const stateFile = join(dir, ".cache", "diaria-agy-quota.json");
    const response = JSON.stringify({ status: "SUCCESS", response: quota("140h11m").replaceAll("`", "") });
    writeFileSync(join(dir, "resposta.json"), response);
    writeFileSync(join(dir, "agy"), `#!/bin/sh\necho x >> '${calls}'\ncat '${join(dir, "resposta.json")}'\n`);
    chmodSync(join(dir, "agy"), 0o755);
    const prompt = join(dir, "prompt.json");
    writeFileSync(prompt, JSON.stringify({ positive: "a lighthouse", final_width: 200, final_height: 100 }));
    const run = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/antigravity-image.js", prompt, join(dir, "o.jpg")], {
      cwd: ROOT, encoding: "utf8", env: { ...process.env, HOME: dir, PATH: `${dir}${delimiter}${process.env.PATH}` },
    });
    const first = run();
    assert.notEqual(first.status, 0);
    assert.match(first.stderr, /NO_IMAGE_FILE/);
    const saved = readFileSync(stateFile, "utf8");
    const second = run();
    assert.notEqual(second.status, 0);
    assert.match(second.stderr, /ANTIGRAVITY_QUOTA_BLOCKED/);
    assert.equal(readFileSync(stateFile, "utf8"), saved, "imagem pulada não regrava o prazo");
    assert.equal(spawnSync("wc", ["-l", calls], { encoding: "utf8" }).stdout.trim().split(" ")[0], "1");
  }));
});
