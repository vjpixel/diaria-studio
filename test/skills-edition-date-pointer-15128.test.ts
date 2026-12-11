/**
 * test/skills-edition-date-pointer-15128.test.ts (#15128)
 *
 * Guard de prosa: a skill que sugere ou assume a data default de edição
 * (D+1, "amanhã") manda o agente tirá-la de `scripts/edition-date.ts`, nunca
 * da data do contexto. A data do contexto é UTC; entre 21h e 00h BRT ela já
 * virou, e "amanhã" calculado de cabeça sai D+2 (sessão de 08/12/2026 ~21h
 * BRT: a edição inteira saiu 261210 em vez de 261209). O script veio na
 * PR #15139; este teste trava o ponteiro nas skills.
 *
 * Duas camadas:
 *  1. as 6 skills listadas na #15128 citam o script na seção `## Argumentos`;
 *  2. varredura: qualquer SKILL.md cuja `## Argumentos` traga um default de
 *     data de edição D+1/amanhã cita o script (skill nova não escapa).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";

const SKILLS_DIR = resolve(import.meta.dirname, "..", ".claude", "skills");
const SCRIPT = "scripts/edition-date.ts";

const LISTED = [
  "diaria-edicao",
  "diaria-1-pesquisa",
  "diaria-video-roteiro",
  "diaria-video-montagem",
  "diaria-publica",
  "diaria-brevo-diaria",
];

/** Default de data de edição D+1 em prosa: "assumir D+1", "amanhã (D+1)", "Sugerir amanhã", `{AAMMDD_amanha}`. */
const D1_DEFAULT_RE = /assumir D\+1|amanhã \(D\+1|sugerir amanhã|AAMMDD_amanha/i;

function argumentsSection(text: string): string | null {
  const m = /^## Argumentos[^\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text);
  return m ? m[1] : null;
}

function readSkill(name: string): string {
  return readFileSync(join(SKILLS_DIR, name, "SKILL.md"), "utf8");
}

describe("#15128 skills com default D+1 apontam scripts/edition-date.ts", () => {
  for (const skill of LISTED) {
    it(`${skill}: ## Argumentos tem default D+1 e cita ${SCRIPT}`, () => {
      const args = argumentsSection(readSkill(skill));
      assert.ok(args, `${skill}: seção ## Argumentos ausente`);
      assert.match(args, D1_DEFAULT_RE, `${skill}: default D+1/amanhã não encontrado na ## Argumentos`);
      assert.ok(
        args.includes(SCRIPT),
        `${skill}: a ## Argumentos sugere/assume D+1 sem citar \`${SCRIPT}\` (data do contexto é UTC, #15128)`,
      );
    });
  }

  it("varredura: toda SKILL.md com default D+1 na ## Argumentos cita o script", () => {
    const offenders: string[] = [];
    let matched = 0;
    for (const dir of readdirSync(SKILLS_DIR)) {
      const path = join(SKILLS_DIR, dir, "SKILL.md");
      if (!existsSync(path)) continue;
      const args = argumentsSection(readFileSync(path, "utf8"));
      if (!args || !D1_DEFAULT_RE.test(args)) continue;
      matched++;
      if (!args.includes(SCRIPT)) offenders.push(dir);
    }
    assert.ok(matched >= LISTED.length, `varredura casou só ${matched} skills; o regex deixou de reconhecer o default`);
    assert.deepEqual(offenders, [], `skills com default D+1 sem ${SCRIPT}: ${offenders.join(", ")}`);
  });

  it("#15203: sem data, nenhuma skill pergunta a edição; as que assumem D+1 usam --banner", () => {
    // CLAUDE.md (#5321): sem data, assumir D+1 com o banner e nunca parar
    // para confirmar. A redação antiga ("perguntar explicitamente",
    // "exigir confirmação", "Qual edição você quer") contradizia a regra.
    const ASK_RE = /perguntar explicitamente|exigir confirmação|perguntar com sugestão|Qual edição você quer/i;
    const askers: string[] = [];
    const noBanner: string[] = [];
    for (const dir of readdirSync(SKILLS_DIR)) {
      const path = join(SKILLS_DIR, dir, "SKILL.md");
      if (!existsSync(path)) continue;
      const args = argumentsSection(readFileSync(path, "utf8"));
      if (!args || !D1_DEFAULT_RE.test(args)) continue;
      if (ASK_RE.test(args)) askers.push(dir);
      if (!args.includes(`${SCRIPT} --banner`)) noBanner.push(dir);
    }
    assert.deepEqual(askers, [], `skills que ainda perguntam a data da edição: ${askers.join(", ")}`);
    assert.deepEqual(noBanner, [], `skills com default D+1 sem \`${SCRIPT} --banner\`: ${noBanner.join(", ")}`);
  });

  it("#15203: o regex da pergunta pega a redação antiga das 3 skills", () => {
    const ASK_RE = /perguntar explicitamente|exigir confirmação|perguntar com sugestão|Qual edição você quer/i;
    assert.match("**Se não passar, perguntar explicitamente** — nunca inferir", ASK_RE);
    assert.match("Se o usuário não passar a data, perguntar com sugestão de amanhã", ASK_RE);
    assert.doesNotMatch("assumir D+1 e seguir, sem perguntar", ASK_RE);
  });

  it("o regex do default não casa prosa de D+1 relativo a envio (mensal-apoiadores)", () => {
    assert.doesNotMatch("Os 15 posts no **dia D+1**, nos mesmos slots", D1_DEFAULT_RE);
  });
});
