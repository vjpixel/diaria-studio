import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const prompt = readFileSync(new URL("../.claude/agents/fact-checker.md", import.meta.url), "utf8");
const runner = readFileSync(new URL("../scripts/run-fact-checker.ts", import.meta.url), "utf8");

it("#14499: daily explicita os tipos do runner e impede vazamento dos tipos de vídeo", () => {
  const contract = prompt.split("### Tipos por modo (#14499)")[1]?.split("## Processo")[0];
  assert.ok(contract, "falta o contrato explícito de tipos por modo");
  const types = [...runner.match(/export type ClaimType = ([^;]+);/)![1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const allowed = contract.match(/`price\|[^`]+`/)?.[0].slice(1, -1).split("|");
  assert.deepEqual(allowed, types, "tipos do prompt diário devem acompanhar ClaimType");
  assert.match(contract, /Nunca emitir `attribution` nem `entity`/);
  assert.match(contract, /modo `daily`.*re-run parcial/s);
  assert.match(contract, /Não reclassificar.*`number`/);
  assert.match(contract, /`headline`.*sujeito/s);
});

it("#14499: vídeo continua verificando attribution e entity", () => {
  const video = prompt.split("## Modo vídeo")[1]?.split("## Modo roteiro")[0];
  assert.ok(video);
  assert.match(video, /claim_type: "attribution"/);
  assert.match(video, /claim_type: "entity"/);
});
