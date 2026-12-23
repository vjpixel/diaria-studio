/**
 * test/desbloqueia-sync-checkout-16658.test.ts (#16658)
 *
 * `/diaria-desbloqueia` rodou 451 commits atrás do master porque nada
 * sincronizava o checkout antes do scan.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const skill = readFileSync(
  new URL("../.claude/skills/diaria-desbloqueia/SKILL.md", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

describe("#16658 — /diaria-desbloqueia sincroniza o checkout antes do scan", () => {
  const start = skill.indexOf("## Passo 0 — sincronizar o checkout");
  const passo = skill.slice(start, skill.indexOf("## Requisito central"));

  it("o passo vem depois do preflight de ambiente e antes do scan", () => {
    assert.ok(start > skill.indexOf("--require-shared-issue-registry"));
    assert.ok(passo.length > 0 && start < skill.indexOf("## Requisito central"));
  });

  it("mede a defasagem, sincroniza com instalação de dependências e avisa se não der", () => {
    assert.match(passo, /git rev-list --count HEAD\.\.origin\/master/);
    assert.match(passo, /git status --porcelain/);
    assert.match(passo, /scripts\/sync-code\.ts --install-deps/);
    assert.match(passo, /Se não der para atualizar[\s\S]*terminal[\s\S]*resumo/);
    assert.match(skill, /^Checkout: em dia \| atualizado/m);
  });

  it("manda reler o SKILL.md quando o sync o alterou", () => {
    assert.match(passo, /git diff --name-only \{antes\} HEAD -- \.claude\/skills\/diaria-desbloqueia\/SKILL\.md/);
    assert.match(passo, /reler o arquivo inteiro/);
  });
});
