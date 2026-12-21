import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const skill = readFileSync(resolve(root, ".claude/skills/diaria-apoios-sync/SKILL.md"), "utf8");
const projections = skill.split("## Passo 4 —")[1].split("## Passo 5 —")[0];
const commands = [...projections.matchAll(/^npx tsx (scripts\/\S+\.ts)(.*)$/gm)]
  .map(([, script, args]) => ({ script, args: args.trim() }));

describe("apoios-sync: recompensas completas sem executar integrações (#16068)", () => {
  it("inclui cinco tags, duas allowlists e ambos os tokens depois da convergência", () => {
    assert.deepEqual(commands, [
      { script: "scripts/sync-apoio-mensal-tag-kit.ts", args: "[--push]" },
      { script: "scripts/sync-apoio-voto-tema-tag-kit.ts", args: "[--push]" },
      { script: "scripts/sync-apoio-stack-tag-kit.ts", args: "[--push]" },
      { script: "scripts/sync-apoio-manual-de-bolso-tag-kit.ts", args: "--publico guia [--push]" },
      { script: "scripts/sync-apoio-claude-semanal-tag-kit.ts", args: "[--push]" },
      { script: "scripts/build-apoiador-allowlist.ts", args: "[--push]" },
      { script: "scripts/build-apoiador-allowlist.ts", args: "--manual-de-bolso [--push]" },
      { script: "scripts/apoio-gate-tokens.ts", args: "[--push]" },
      { script: "scripts/apoio-preferencias-tokens.ts", args: "[--push]" },
    ]);
    for (const { script } of commands) assert.ok(existsSync(resolve(root, script)), script);
    assert.ok(skill.indexOf("## Passo 3") < skill.indexOf("## Passo 4"));
    assert.match(projections, /inclusive nesses\ndois últimos casos/);
  });

  it("mantém dry-run default em todos os comandos e exige gate antes das escritas", () => {
    for (const { args } of commands) {
      assert.ok(args.endsWith("[--push]"));
      assert.doesNotMatch(args.replace("[--push]", ""), /--push|--test-send|--force|--allow-partial/);
    }
    assert.match(projections, /default \(dry-run\)/);
    assert.match(projections, /mostrar primeiro o\ndry-run de cada comando/);
    assert.match(projections, /depois de o editor ver o dry-run/);
    assert.match(projections, /Nunca propagar automaticamente/);
  });

  it("preserva piloto, opt-outs, guards e reporta falhas sem enviar e-mail", () => {
    assert.match(projections, /preferências\/opt-outs/);
    assert.match(projections, /apoio_preferencias.enabled/);
    assert.match(projections, /piloto_niveis/);
    assert.match(projections, /não disparar\ne-mail/);
    assert.match(projections, /projeção incompleta, sem anunciar sucesso integral/);
    assert.match(skill, /Não imprimir\n  valores de tokens/);
    assert.match(skill, /O alarme diário só detecta diff de nível/);
  });

  it("Passo 4 é ramo próprio: roda após 'Não aplicar' e com diff de nível vazio (#16080)", () => {
    const gate = skill.split("## Passo 2 —")[1].split("## Passo 3 —")[0];
    assert.doesNotMatch(skill, /Não aplicar\*\* → pular para o Passo 5/);
    assert.match(gate, /Não aplicar\*\* → nenhum `apoio_nivel` é escrito/);
    assert.match(gate, /NÃO pula o\n  Passo 4/);
    assert.match(gate, /diff de nível vazio/);
    assert.match(projections, /Ramo próprio, independente do resultado do Passo 2/);
    assert.match(projections, /depois de "Não aplicar"/);
    assert.match(projections, /quando o\ndiff de nível está vazio/);
  });

  it("registra que apoiador-tokens.ts fica fora do Passo 4 (#16080)", () => {
    assert.match(projections, /scripts\/apoiador-tokens\.ts/);
    assert.match(projections, /apoiador_conteudo_token/);
    assert.match(projections, /NÃO faz parte deste passo/);
    assert.ok(!commands.some((c) => c.script === "scripts/apoiador-tokens.ts"));
  });
});
