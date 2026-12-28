/** #16582: o playbook da Etapa 5 chama os dois scripts do vídeo aprovado, depois do dispatch social. */
import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

it("#16582: Passo 5c-3a chama o Short e o passo guiado do LinkedIn, entre o dispatch e o X", () => {
  const text = readFileSync(resolve(ROOT, ".claude/agents/orchestrator-stage-5.md"), "utf8");
  const start = text.indexOf("**Passo 5c-3a:");
  const end = text.indexOf("**Passo 5c-3b:");
  // O passo do LinkedIn troca um post que o dispatch (5c-3) já registrou.
  assert.ok(text.indexOf("**Passo 5c-3: Dispatch social") < start && start < end);
  const step = text.slice(start, end);
  for (const script of ["publish-destaque-short.ts", "linkedin-video-guiado.ts"]) {
    assert.ok(step.includes(script), `${script} fora do passo 5c-3a`);
    assert.ok(existsSync(resolve(ROOT, "scripts", script)));
  }
  assert.match(step, /publish-destaque-short\.ts --edition-dir \{EDITION_DIR\}\//);
  assert.match(step, /consent\.youtube/);
});
