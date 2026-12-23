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
      { script: "scripts/apoiador-tokens.ts", args: "[--push]" },
      { script: "scripts/apoiador-nucleo-desde.ts", args: "[--push]" },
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

  it("o --push do Passo 4 vem do gate do Passo 2, não da flag da invocação (#16085)", () => {
    const gate = skill.split("## Passo 2 —")[1].split("## Passo 3 —")[0];
    // Aplicar sem flag: grava nível E projeções.
    assert.match(gate, /\*\*Aplicar\*\* → rodar o nível com `--push` e, depois do Passo 3, o Passo 4 também\n  com `--push`/);
    assert.match(gate, /com ou sem `--push` na invocação da skill/);
    // Não aplicar com projeções: opção explícita "Só projeções" grava só as projeções.
    assert.match(gate, /\*\*Só projeções\*\* → nenhum `apoio_nivel` é escrito no Kit, e o Passo 4 roda com\n  `--push`/);
    assert.match(gate, /gate oferece só\n  "Só projeções" ou "Não aplicar"/);
    // Não aplicar puro: dry-run.
    assert.match(gate, /o Passo 4 em dry-run, sem `--push`/);
    assert.match(gate, /O `--push` da\ninvocação da skill não substitui este gate/);
    // Passo 4 não depende mais da flag da invocação nem contradiz o gate.
    assert.doesNotMatch(projections, /Sem `--push` na invocação da skill/);
    assert.doesNotMatch(projections, /Com `--push` explícito/);
    assert.doesNotMatch(projections, /mesmo\ncom "Não aplicar"/);
    assert.match(projections, /O `--push` deste passo vem da resposta ao gate do Passo 2, nunca da flag da\ninvocação/);
    assert.match(projections, /com "Aplicar" ou "Só projeções", mostrar primeiro o\ndry-run/);
    assert.match(projections, /com "Não aplicar", executar todos os comandos no default \(dry-run\)/);
    assert.match(skill, /Ele vem da resposta ao gate do\n {2}Passo 2/);
    assert.doesNotMatch(skill, /refresh agora faz parte de toda\nexecução aplicada/);
    assert.match(skill, /com "Não aplicar" as projeções rodam só em dry-run/);
  });

  it("a página do apoiador entra no Passo 4, depois dos tokens antigos (#16343)", () => {
    const ordem = commands.map((c) => c.script);
    assert.ok(ordem.indexOf("scripts/apoiador-tokens.ts") > ordem.indexOf("scripts/apoio-preferencias-tokens.ts"));
    assert.match(projections, /apoiador_conteudo_token/);
    assert.doesNotMatch(projections, /NÃO faz parte deste passo/);
    // Quem deixa de apoiar: nada é apagado.
    assert.match(projections, /não\s+apaga\s+token\s+de\s+quem\s+deixou\s+de\s+apoiar/);
  });
});
