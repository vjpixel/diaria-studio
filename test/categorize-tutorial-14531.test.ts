import { it } from "node:test";
import assert from "node:assert/strict";
import { categorizeWithRule } from "../scripts/lib/launch-heuristics.ts";

for (const title of [
  "IA para fluxo de caixa: como analisar o extrato com ChatGPT",
  "ChatGPT, Gemini e Claude agora lembram de você: como funciona a memória das IAs e como desligá-la",
  "ChatGPT: como ativar a memória",
  "ChatGPT: passo a passo para configurar a memória",
  "4 prompts para analisar extratos com ChatGPT",
]) {
  it(`#14531: ${title}`, () => {
    assert.equal(categorizeWithRule({ url: title.startsWith("IA para fluxo") ? "https://blog.cora.com.br/ia-fluxo-caixa" : "https://exame.com/tecnologia/guia-memoria", title,
      summary: "Novos agentes de inteligência artificial conseguem executar atividades", type_hint: "noticia" }).category, "tutorial");
  });
}
for (const title of ["Como a IA está mudando os bancos", "ChatGPT: como funciona a memória das IAs", "Empresas discutem configuração de agentes", "Governo discute como configurar regras para IA", "Empresas discutem como ativar agentes"]) {
  it(`#14531: explicação sem ação continua notícia: ${title}`, () => {
    assert.equal(categorizeWithRule({ url: "https://exame.com/tecnologia/memoria", title, type_hint: "noticia", hands_on: true }).category, "noticias");
  });
}
it("#14531: hint tutorial isolado não decide categoria, sem superar anúncio oficial", () => {
  assert.equal(categorizeWithRule({ url: "https://example.com/pratica", title: "Governo debate regras de IA", type_hint: "tutorial" }).category, "noticias");
  assert.equal(categorizeWithRule({ url: "https://openai.com/index/introducing-gpt-6", title: "Introducing GPT-6", type_hint: "lancamento", hands_on: true }).category, "lancamento");
});
