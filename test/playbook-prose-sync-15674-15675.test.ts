/**
 * test/playbook-prose-sync-15674-15675.test.ts (#15674, #15675)
 *
 * #15674: o comando de merge da skill /diaria-overnight fixava
 * `Co-Authored-By: Claude Fable 5` no `--body`, atribuindo ao squash um modelo
 * que pode não ser o da sessão que mergeia (mesma regra do #12535, item 9 de
 * context/overnight-dispatch-rules.md). A skill manda usar a atribuição da
 * sessão; nenhuma skill de rodada fixa um nome de modelo num trailer.
 *
 * #15675: o passo 5 da Fase 0 documenta o reason `sem-precisa-resposta`, e o
 * schema do plan.json o lista.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { OVERNIGHT_BRIEFING_REASONS } from "../scripts/lib/overnight-plan-briefing.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS = resolve(ROOT, ".claude/skills");
const OVERNIGHT = readFileSync(resolve(SKILLS, "diaria-overnight/SKILL.md"), "utf8");

/** Trailer com nome de modelo fixo: `Co-Authored-By: Claude <modelo> <`. */
const FIXED_MODEL_TRAILER = /Co-Authored-By:\s*Claude\s+[^<\n]*</i;

describe("#15674 — merge do overnight não fixa modelo no trailer", () => {
  it("nenhuma SKILL.md de rodada fixa Co-Authored-By com nome de modelo", () => {
    for (const dir of readdirSync(SKILLS)) {
      const file = resolve(SKILLS, dir, "SKILL.md");
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      assert.doesNotMatch(text, FIXED_MODEL_TRAILER, `${dir}/SKILL.md fixa modelo no trailer`);
    }
  });

  it("o comando de merge usa a atribuição da sessão e permite omitir o trailer", () => {
    const line = OVERNIGHT.split("\n").find((l) => l.includes("gh pr merge {N} [-R {repo}] --squash"));
    assert.ok(line, "comando de merge ausente da skill");
    assert.match(line, /\{trailer Co-Authored-By da atribuição da sua sessão\}/);
    assert.match(line, /system-reminder de atribuição desta sessão/);
    assert.match(line, /omitir o trailer/);
    assert.match(line, /#15674/);
  });
});

describe("#15675 — reason sem-precisa-resposta na prosa da Fase 0", () => {
  it("o schema do plan.json lista todo reason do vocabulário fechado", () => {
    const schema = OVERNIGHT.split("\n").find((l) => l.includes('"reason": "asked |'));
    assert.ok(schema, "linha do schema de briefing.reason ausente");
    for (const reason of OVERNIGHT_BRIEFING_REASONS) {
      assert.ok(schema.includes(reason), `schema sem "${reason}"`);
    }
  });

  it("o passo 5 diz quando usar sem-precisa-resposta e que o gate não avisa", () => {
    const para = OVERNIGHT.split("\n").find((l) => l.includes("**Gravar `briefing` no `plan.json` (#7497)"));
    assert.ok(para, "parágrafo de gravação do briefing ausente");
    assert.match(para, /`"sem-precisa-resposta"` \(#15675\)/);
    assert.match(para, /precisa_resposta_count` é 0/);
    assert.match(para, /sem aviso/);
  });
});
