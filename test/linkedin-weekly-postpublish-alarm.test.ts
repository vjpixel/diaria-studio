import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluate, jsonLines } from "../scripts/linkedin-weekly-postpublish-alarm.ts";
const expected = { cycle: "26w48", publishMonday: "261130", fireAt: "2026-11-30T12:50:00Z" };
const fresh = { em: "2026-11-30T13:00:00Z", ok: true, status: "mention" };
const rotation = [{ kind: "linkedin_article", date: "2026-11-30" }];
const now = new Date("2026-11-30T17:00:00Z");
test("task não executada e resultado antigo alarmam após tolerância", () => {
  assert.equal(evaluate(expected, [null, null], [], [], now).length, 3);
  assert.equal(evaluate(expected, [{ em: expected.fireAt }, fresh], rotation, [], now).length, 1);
  assert.deepEqual(evaluate(expected, [null, null], [], [], new Date(expected.fireAt)), []);
});
test("conferência e registro completos não alarmam", () => {
  assert.deepEqual(evaluate(expected, [fresh, fresh], rotation, [], now), []);
  assert.equal(evaluate(expected, [fresh, fresh], [], [], now).length, 1);
});
test("falha do alerta é detectada mesmo com artefatos completos", () => {
  const error = { agent: "linkedin-weekly-postpublish-check", level: "error", timestamp: fresh.em, details: { cycle: expected.cycle } };
  assert.equal(evaluate(expected, [fresh, fresh], rotation, [error], now).length, 1);
  assert.deepEqual(evaluate(expected, [fresh, fresh], rotation, [{ ...error, timestamp: expected.fireAt }], now), []);
});
test("timestamp inválido e jsonl corrompido não viram sucesso", () => {
  assert.equal(evaluate(expected, [{ em: "inválido" }, fresh], rotation, [], now).length, 1);
  assert.equal(evaluate(expected, [fresh, fresh], rotation, jsonLines("{bad"), now).length, 1);
});

test("#14446: lixo histórico no run-log antes do fireAt não alarma", () => {
  const raw = [
    JSON.stringify({ timestamp: "2026-05-12T10:00:00Z", level: "info", agent: "x" }),
    "[verify-dates] verify cache carregado: 12 entradas",
    "Wrote 76 results to data/editions/260512/_internal/x.json",
    JSON.stringify({ timestamp: "2026-11-30T12:00:00Z", level: "info", agent: "y" }),
    JSON.stringify({ timestamp: "2026-11-30T14:00:00Z", level: "info", agent: "z" }),
  ].join("\n");
  assert.deepEqual(evaluate(expected, [fresh, fresh], rotation, jsonLines(raw), now), []);
  // Linha ilegível depois do fireAt segue acusando (pode ser o evento error desta conferência).
  assert.equal(evaluate(expected, [fresh, fresh], rotation, jsonLines(`${raw}\n{bad`), now).length, 1);
  // Ilegível entre a última linha <= fireAt e uma posterior também conta.
  const between = [JSON.stringify({ timestamp: "2026-11-30T12:00:00Z" }), "{bad", JSON.stringify({ timestamp: "2026-11-30T14:00:00Z" })].join("\n");
  assert.equal(evaluate(expected, [fresh, fresh], rotation, jsonLines(between), now).length, 1);
  // rotation segue estrita no arquivo inteiro.
  assert.equal(evaluate(expected, [fresh, fresh], [...rotation, { malformed: true }], [], now).length, 1);
});

test("#14446: menção reprovada sem registro não gera 2º e-mail; aprovada sem registro alarma", () => {
  const rejected = { em: fresh.em, ok: false, status: "missing" };
  assert.deepEqual(evaluate(expected, [rejected, fresh], [], [], now), []);
  assert.deepEqual(evaluate(expected, [{ ...rejected, status: "unverified" }, fresh], [], [], now), []);
  assert.deepEqual(evaluate(expected, [fresh, fresh], [], [], now), ["registro linkedin_article da segunda ausente"]);
  // Reprovada ANTIGA (de antes do fireAt) não prova execução desta semana.
  assert.equal(evaluate(expected, [{ ...rejected, em: expected.fireAt }, fresh], [], [], now).length, 2);
  // Reprovada com alerta que falhou continua alarmando pelo evento error.
  const error = { agent: "linkedin-weekly-postpublish-check", level: "error", timestamp: fresh.em, details: { cycle: expected.cycle } };
  assert.equal(evaluate(expected, [rejected, fresh], [], [error], now).length, 1);
});

test("erro de outro ciclo não contamina esta conferência", () => {
  assert.deepEqual(evaluate(expected, [fresh, fresh], rotation, [{ agent: "linkedin-weekly-postpublish-check", level: "error", timestamp: fresh.em, details: { cycle: "26w49" } }], now), []);
});

test("#14583: resultado gravado entre a publicação e o fireAt conta como fresco", () => {
  // Ciclo 26w48: publicação 09:30 BRT (12:30Z), fireAt 12:50Z, resultado gravado às 12:47Z.
  const withTime = { ...expected, publishTime: "09:30" };
  const early = { em: "2026-11-30T12:47:00Z", ok: true, status: "mention" };
  assert.deepEqual(evaluate(withTime, [early, early], rotation, [], now), []);
  // Resultado anterior à publicação segue velho (de outra semana ou de antes do post).
  const before = { ...early, em: "2026-11-30T12:29:00Z" };
  assert.deepEqual(evaluate(withTime, [before, early], rotation, [], now), ["ln-feed-post-mention.json: resultado ausente, inválido ou anterior à publicação"]);
  // Evento error entre publicação e fireAt também conta para esta conferência.
  const error = { agent: "linkedin-weekly-postpublish-check", level: "error", timestamp: "2026-11-30T12:48:00Z", details: { cycle: expected.cycle } };
  assert.equal(evaluate(withTime, [early, early], rotation, [error], now).length, 1);
  // Marcador sem publishTime (ou ilegível) cai no fireAt: o mesmo resultado continua velho.
  assert.equal(evaluate(expected, [early, early], rotation, [], now).length, 2);
  assert.equal(evaluate({ ...expected, publishTime: "9h30" }, [early, early], rotation, [], now).length, 2);
  // A tolerância de 3h continua contada do fireAt.
  assert.deepEqual(evaluate(withTime, [null, null], [], [], new Date("2026-11-30T15:40:00Z")), []);
});

import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../scripts/linkedin-weekly-postpublish-alarm.ts";
test("dry-run não envia; falha permite retry; sucesso deduplica", async () => {
  const root = mkdtempSync(join(tmpdir(), "ln-alarm-"));
  const internal = join(root, "data/weekly/26w48/_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(internal, "ln-postpublish-expected.json"), JSON.stringify(expected));
  let calls = 0;
  let ok = false;
  const send = async () => { calls++; return { ok, error: "test" }; };
  try {
    assert.equal(await run(root, true, now, send), 0);
    assert.equal(calls, 0);
    assert.equal(await run(root, false, now, send), 1);
    assert.equal(existsSync(join(internal, "ln-postpublish-alarm-sent.json")), false);
    ok = true;
    assert.equal(await run(root, false, now, send), 0);
    assert.equal(await run(root, false, now, send), 0);
    assert.equal(calls, 2);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
