/**
 * diaria-anual-publica-pagina-16526.test.ts (#16526)
 *
 * A página pública da retrospectiva anual só é publicada por
 * `build-annual-page.ts --push`: a skill precisa mandar rodá-lo, e conferir a
 * URL, antes do e-mail e dos posts.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const skill = readFileSync(".claude/skills/diaria-anual/SKILL.md", "utf8");
const commands = [...skill.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => ({ at: m.index, text: m[1] }));
const at = (re: RegExp): number => commands.find((c) => re.test(c.text))?.at ?? -1;

describe("/diaria-anual publica a página antes do e-mail e dos posts (#16526)", () => {
  const push = at(/build-annual-page\.ts --slug \$SLUG --push/);
  const check = at(/grep -c "\$\{MARCADOR:\?/);
  const email = at(/publish-annual-kit\.ts --slug \$SLUG$/m);
  const posts = at(/publish-linkedin\.ts/);

  it("push, conferência, e-mail e posts, nesta ordem", () => {
    assert.ok(push >= 0, "comando build-annual-page.ts --push ausente");
    assert.ok(push < check && check < email && email < posts, `ordem errada: ${[push, check, email, posts]}`);
  });

  it("os marcadores que o push imprime são os que o Worker injeta no trecho", () => {
    const anual = readFileSync("workers/retrospectiva/src/render-anual.ts", "utf8");
    assert.match(anual, /id="retrospectiva-signup"/);
    const mensal = readFileSync("workers/retrospectiva/src/render-mensal.ts", "utf8");
    assert.match(mensal, /id="retrospectiva-paywall"/);
  });

  it("o marcador vem do push, não fica fixo na skill (#18119)", () => {
    assert.ok(check >= 0);
    assert.match(skill, /MARCADOR=''  # copiar o id=/);
    assert.doesNotMatch(skill, /grep -c 'id="retrospectiva-/);
  });
});
