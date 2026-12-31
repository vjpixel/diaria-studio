import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AGY_SKILLS, descriptionOf, isManualOnly, missingAgySkills, renderAgySkill, staleAgySkills } from "../scripts/generate-agy-skills.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("skills -agy versionadas estão em dia com as originais", () => {
  assert.deepEqual(staleAgySkills(ROOT), [], "rode: npx tsx scripts/generate-agy-skills.ts");
});

test("toda skill do escopo do épico #17569 tem versão -agy, e a referência a outra skill portada existe", () => {
  for (const n of ["edicao", "1-pesquisa", "2-escrita", "3-imagens", "4-revisao", "5-publicacao", "6-agendamento", "publica", "video-roteiro", "video-montagem"]) {
    assert.ok(AGY_SKILLS[`diaria-${n}`], n);
  }
  assert.ok(AGY_SKILLS.humanizador);
  for (const [name, skill] of Object.entries(AGY_SKILLS)) {
    for (const [, ref] of skill.notes.join(" ").matchAll(/(diaria-[a-z0-9-]+)-agy/g)) assert.ok(AGY_SKILLS[ref], `${name} cita ${ref}-agy`);
  }
});

test("toda skill de .claude/skills tem versão -agy (#18135)", () => {
  assert.deepEqual(missingAgySkills(ROOT), [], "acrescente a entrada em scripts/agy-skills.json e rode: npx tsx scripts/generate-agy-skills.ts");
  const root = mkdtempSync(join(tmpdir(), "agy-falta-"));
  for (const n of ["diaria-edicao", "diaria-inventada"]) {
    mkdirSync(join(root, ".claude/skills", n), { recursive: true });
    writeFileSync(join(root, ".claude/skills", n, "SKILL.md"), "x");
  }
  assert.deepEqual(missingAgySkills(root), ["diaria-inventada"]);
});

test("comando na description ganha -agy; caminho de arquivo fica intacto (#18135)", () => {
  const out = renderAgySkill("x", "o.md", "Alias de `/diaria-edicao`; vive em `.claude/skills/diaria-edicao/SKILL.md`", ["n"]);
  assert.ok(out.includes("Alias de `/diaria-edicao-agy`; vive em `.claude/skills/diaria-edicao/SKILL.md`"));
});

test("skill que só o editor inicia continua assim no agy (#18135)", () => {
  const flag = "\ndisable-model-invocation: true\n---\n";
  assert.ok(isManualOnly("---\r\nname: x\r\ndisable-model-invocation: true\r\n---\r\ncorpo"));
  assert.ok(!isManualOnly("---\nname: x\n---\ndisable-model-invocation: true"));
  assert.ok(renderAgySkill("x", "o.md", "d", ["n"], true).includes(flag));
  assert.ok(!renderAgySkill("x", "o.md", "d", ["n"]).includes(flag));
  for (const n of ["diaria-overnight", "diaria-develop", "diaria-stack"]) assert.ok(agySkill(n).includes(flag), n);
});

test("nome ganha o sufixo e a description sobrevive a dois-pontos e aspas", () => {
  const md = '---\r\nname: x\r\ndescription: "Uso: faz x"\r\n---\r\ncorpo';
  assert.equal(descriptionOf(md), "Uso: faz x");
  const out = renderAgySkill("x", "origem/x.md", descriptionOf(md), ["nota"]);
  assert.match(out, /^---\nname: x-agy\ndescription: "Uso: faz x"\n---\n/);
  assert.match(out, /\n- nota\n$/);
  assert.throws(() => descriptionOf("sem frontmatter"));
});

test("nenhuma skill gerada leva e-mail na description (#18135)", () => {
  assert.match(renderAgySkill("x", "o.md", "Remove votos (a@b.com e c@d.com) do ranking (sempre).", ["n"]), /"Remove votos do ranking \(sempre\)\."/);
  assert.match(renderAgySkill("x", "o.md", "Canal (@diariabr).", ["n"]), /\(@diariabr\)/);
  assert.throws(() => renderAgySkill("x", "o.md", "Remove (só com o editor, a@b.com).", ["n"]), /e-mail/);
  for (const n of Object.keys(AGY_SKILLS)) assert.doesNotMatch(agySkill(n), /[\w.+-]+@[\w-]+\.[a-z]/i, n);
});

test("regra do agy cabe no limite de 24 KB e entra sempre", () => {
  const p = join(ROOT, ".agents/rules/diaria.md");
  assert.ok(statSync(p).size < 24_000);
  assert.match(readFileSync(p, "utf8"), /^---\r?\ntrigger: always_on\r?\n---/);
});

const agySkill = (n: string) => readFileSync(join(ROOT, ".agents/skills", `${n}-agy`, "SKILL.md"), "utf8");

test("carrossel no agy entrega a prévia embutida por file:// (#18036)", () => {
  assert.match(agySkill("diaria-carrossel"), /file:\/\/[^\n]*embedded\.url/);
});

test("gate 4 no agy entrega os dois HTML embutidos por file:// (#18024)", () => {
  assert.match(agySkill("diaria-4-revisao"), /file:\/\/[^\n]*newsletter-final-embedded\.html[^\n]*social-preview-embedded\.html/);
});

test("conversa nova pós-gate só a pedido do editor, com fallback manual (#18038)", () => {
  const s = agySkill("diaria-edicao");
  assert.match(s, /SÓ quando o editor[^\n]*pedir para seguir/);
  assert.match(s, /ANTIGRAVITY_LS_ADDRESS[^\n]*CreateConversation[^\n]*conversation:\/\/<id>/);
  assert.match(s, /Sem a variável[^\n]*abrir numa conversa nova/);
});
