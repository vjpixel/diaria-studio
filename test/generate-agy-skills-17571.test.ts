import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { descriptionOf, renderAgySkill, staleAgySkills } from "../scripts/generate-agy-skills.ts";

const ROOT = resolve(import.meta.dirname, "..");

test("skills -agy versionadas estão em dia com as originais", () => {
  assert.deepEqual(staleAgySkills(ROOT), [], "rode: npx tsx scripts/generate-agy-skills.ts");
});

test("nome ganha o sufixo e a description sobrevive a dois-pontos e aspas", () => {
  const md = '---\r\nname: x\r\ndescription: "Uso: faz x"\r\n---\r\ncorpo';
  assert.equal(descriptionOf(md), "Uso: faz x");
  const out = renderAgySkill("x", "origem/x.md", descriptionOf(md), ["nota"]);
  assert.match(out, /^---\nname: x-agy\ndescription: "Uso: faz x"\n---\n/);
  assert.match(out, /\n- nota\n$/);
  assert.throws(() => descriptionOf("sem frontmatter"));
});

test("regra do agy cabe no limite de 24 KB e entra sempre", () => {
  const p = join(ROOT, ".agents/rules/diaria.md");
  assert.ok(statSync(p).size < 24_000);
  assert.match(readFileSync(p, "utf8"), /^---\r?\ntrigger: always_on\r?\n---/);
});
