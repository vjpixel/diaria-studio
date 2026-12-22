import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../workers/site/public/produto/delegueclaude/index.html", import.meta.url), "utf8");

it("oferta: 'projeto' concorda com 'usado' (#16102)", () => {
  assert.match(html, /O seu projeto montado durante os encontros e, entre um e outro, usado no seu trabalho/);
  assert.doesNotMatch(html, /usada no seu trabalho/);
});
