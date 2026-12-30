/**
 * #17893: o evento "antigravity falhou" do run-log guardava só `exit 1`. Os
 * prazos "3h46m33s" e "140h11m" são os da issue (29/12/2026); a frase em volta é
 * a resposta real do `agy` de `test/carousel-generator-17645.test.ts`.
 * O `agy` nunca é chamado: o executor é injetado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  agyCauseTag, classifyAgyFailure, generatorFailureLog, quotaResetIn, readAgyFailure,
} from "../scripts/lib/image-backends.ts";
import { CONCURRENCY_ERROR_RE } from "../scripts/stage-3-run.ts";
// @ts-expect-error — módulo JS sem declaração de tipos
const { generateWithAntigravity } = await import("../scripts/antigravity-image.js");

const quota = (reset: string) =>
  "Could not generate the image: `generate_image` returned a quota/capacity error (`RESOURCE_EXHAUSTED`, HTTP 429): "
  + `"You have exhausted your capacity on this model. Your quota will reset after ${reset}." No image file was created.`;
/** Resposta longa: o prazo fica no meio, que o `excerpt` corta. */
const longQuota = (reset: string) => `${"x".repeat(300)} ${quota(reset)} ${"y".repeat(300)}`;

const sd = { positive: "a lighthouse", final_width: 200, final_height: 100 };
const failWith = async (run: () => Promise<unknown>): Promise<Error> => {
  try {
    await generateWithAntigravity(sd, "unused.jpg", {}, run);
  } catch (e) {
    return e as Error;
  }
  throw new Error("devia ter falhado");
};
/** O que o processo pai guarda (`run-image-script.ts`): o final do stderr. */
const asParentSeesIt = (e: Error) => new Error(`exit 1 — ${e.message.slice(-300)}`);

describe("#17893 causa e prazo do 429 do agy no run-log", () => {
  for (const reset of ["3h46m33s", "140h11m"]) {
    it(`prazo ${reset} sobrevive aos cortes e entra no evento`, async () => {
      const e = await failWith(async () => ({ status: 0, stdout: JSON.stringify({ status: "SUCCESS", response: longQuota(reset) }) }));
      const log = generatorFailureLog("antigravity", asParentSeesIt(e));
      assert.equal(log.note, `429, reset after ${reset}`);
      assert.equal(log.details.reset_after, reset);
      assert.match(log.details.causa, /exit 1/);
      assert.ok(log.details.causa.length <= 300);
    });
  }

  it("exit diferente de 0 e status diferente de SUCCESS também levam o prazo", async () => {
    const byExit = await failWith(async () => ({ status: 1, stdout: "", stderr: `${"z".repeat(400)} ${quota("140h11m")}` }));
    const byStatus = await failWith(async () => ({ status: 0, stdout: JSON.stringify({ status: "ERROR", response: longQuota("140h11m") }) }));
    for (const e of [byExit, byStatus]) assert.equal(readAgyFailure(e.message)?.resetAfter, "140h11m", e.message);
  });

  it("falha que não é cota fica sem prazo e sem marca", async () => {
    const e = await failWith(async () => ({ status: 2, stdout: "", stderr: "invalid flag" }));
    assert.equal(agyCauseTag(e.message), undefined);
    const log = generatorFailureLog("antigravity", e);
    assert.equal(log.note, undefined);
    assert.deepEqual(Object.keys(log.details), ["causa"]);
  });

  it("429 sem prazo e prazo no formato 'resets in ~'", () => {
    assert.equal(generatorFailureLog("antigravity", new Error("HTTP 429")).note, "429, prazo não informado");
    assert.equal(readAgyFailure("`HTTP 429 / RESOURCE_EXHAUSTED`, quota resets in ~4h7m51s")?.resetAfter, "4h7m51s");
  });

  it("a marca não muda o que a Etapa 3 e o carrossel decidem", () => {
    const tag = agyCauseTag(quota("140h11m"))!;
    assert.equal(quotaResetIn(tag), undefined);
    assert.equal(classifyAgyFailure(tag), undefined);
    assert.equal(CONCURRENCY_ERROR_RE.test(tag), false);
  });

  it("outro gerador não ganha leitura de cota do agy", () => {
    assert.equal(generatorFailureLog("codex", new Error(quota("140h11m"))).note, undefined);
  });
});
