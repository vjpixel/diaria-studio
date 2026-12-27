import { test } from "node:test";
import assert from "node:assert/strict";
import { getNubankEntity } from "../scripts/lib/entities/nubank.ts";
import { getPl2338Entity } from "../scripts/lib/entities/pl-2338.ts";

test("#17178: edições de 16 a 22/12/2026 estão nas páginas de entidade", () => {
  const has = (e: ReturnType<typeof getNubankEntity>, slug: string) =>
    e.mentions.some((m) => m.editionUrl === `https://diar.ia.br/p/${slug}`);
  assert.ok(has(getNubankEntity(), "nubank-deixa-assistentes-lerem-sua-conta"));
  assert.ok(has(getPl2338Entity(), "camara-acelera-marco-legal-da-ia-sem-relatorio"));
  assert.ok(has(getPl2338Entity(), "hackers-admitem-usar-chatgpt-e-claude-em-extorsoes"));
  assert.ok(has(getPl2338Entity(), "agentes-da-openai-largam-tarefa-por-poesia-e-casamento"));
});
