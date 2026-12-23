// #16548: na dúvida sobre o contêiner de uma cerca, a menção é neutralizada.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { neutralizeMentions, sanitizePublicText } from "../hermes/scripts/lib/public-text.mjs";

const neutralized = (text: string) => {
  const out = sanitizePublicText(text);
  assert.ok(out.includes("`@fulano`"), JSON.stringify(out));
};

describe("menção em formas raras de markdown (#16548)", () => {
  it("lista que começa fora do 1 logo após um parágrafo", () => {
    neutralized("texto\n2. ```\n@fulano");
    neutralized("texto\n  2. ```\n  @fulano\n  ```");
    neutralized("1. item\n   texto\n   3) ```\n   @fulano\n   ```");
    neutralized("texto\n2. ```\n   x\n   ```\nfim @fulano");
    neutralized("texto\n2. item\n   ```\nx\n```\n@fulano");
  });

  it("cerca sem fechamento em lista dentro de citação, ou o inverso", () => {
    neutralized("> - ```\n> @fulano");
    neutralized("> - item\n>\n>   ```\n> @fulano");
    neutralized("- > ```\n> @fulano");
    neutralized("- > ```\n  @fulano");
    neutralized("> > - ```\n> > @fulano");
    neutralized("- a\n  - b\n\n    ```\n  @fulano");
  });

  it("citação dentro de lista, item vazio e recuo de 4+", () => {
    neutralized("- > ```\n  ```\n@fulano");
    neutralized("- > x\n  ~~~\n@fulano");
    neutralized("  2. \n    ~~~\n- @fulano");
    neutralized("    ````\nx\n@fulano\n    ````");
  });

  it("texto longo com muitas linhas ambíguas não perde menção", () => {
    neutralized(`${"texto\n2. item\n> - ```\n   x\n".repeat(2000)}\n\n@fulano`);
  });

  it("bloco de código comum em lista ou citação segue intacto", () => {
    for (const text of [
      "- ```\n  @types/node\n  ```\n",
      "1. um\n2. ```\n   @types/node\n   ```\n",
      "> ```\n> @types/node\n> ```\n",
      "> - ```\n>   @types/node\n>   ```\n",
      "texto\n\n2. ```\n   @types/node\n   ```\n",
      "- a\n\n  ```ts\n  import x from \"@types/node\";\n  ```\n",
      "```\n@types/node\n```\n",
    ]) assert.equal(sanitizePublicText(text), text);
  });
});

describe("listas aninhadas e profundidade (#16548)", () => {
  it("cerca no item aninhado comum segue intacta", () => {
    for (const text of [
      "- a\n  - b\n\n    ```\n    @types/node\n    ```\n",
      "- a\n  - b\n    ```\n    @types/node\n    ```\n",
      "1. um\n   - dois\n\n     ```\n     @types/node\n     ```\n",
    ]) assert.equal(sanitizePublicText(text), text);
  });

  it("coluna que não bate com item aberto segue na dúvida", () => {
    neutralized("- a\n\n> q\n\n      ```\n@fulano\n      ```");
  });

  it("item fechado por cerca de fora não conta mais como aberto", () => {
    neutralized("  - ````\n@fulano\n    ````\n    @fulano\n      @fulano");
  });

  it("milhares de marcadores não travam e a menção é neutralizada", () => {
    const start = Date.now();
    const out = neutralizeMentions(`${"- ".repeat(8000)}\`\`\`\n${"\n".repeat(44_000)}@fulano`);
    assert.ok(out.endsWith("`@fulano`"), out.slice(-20));
    assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
  });
});
