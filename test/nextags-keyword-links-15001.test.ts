/**
 * test/nextags-keyword-links-15001.test.ts (#15001)
 *
 * Comentário `QUIZ` ou `AULA` no Instagram ou no TikTok vira DM da NexTags com
 * o link do quiz ou da aula. Trava:
 *  - o link de cada palavra e rede (`nextagsKeywordLink`) com as 3 UTMs;
 *  - um emissor em `UTM_EMITTERS` por palavra e rede, com o triplo do link;
 *  - a UTM sobrevivendo do quiz até a inscrição da aula e à página
 *    `/evento/delegueclaude/confirme`;
 *  - a tabela de links do `docs/nextags-ai-integracao.md` igual ao helper.
 * Nenhum teste toca rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { nextagsKeywordLink } from "../scripts/lib/shared/latest-edition-redirect.ts";
import {
  NEXTAGS_KEYWORD_LINKS,
  NEXTAGS_KEYWORD_SOURCES,
  UTM_EMITTERS,
  type NextagsKeyword,
  type NextagsKeywordSource,
} from "../scripts/lib/shared/utm-registry.ts";

const ROOT = join(import.meta.dirname, "..");
const KEYWORDS = Object.keys(NEXTAGS_KEYWORD_LINKS) as NextagsKeyword[];

describe("#15001 nextagsKeywordLink", () => {
  it("monta os 4 links finais (QUIZ/AULA × Instagram/TikTok)", () => {
    assert.equal(
      nextagsKeywordLink("quiz", "instagram"),
      "https://diar.ia.br/quiz/nivel-ia?utm_source=instagram&utm_medium=nextags&utm_campaign=quiz-nivel-ia",
    );
    assert.equal(
      nextagsKeywordLink("quiz", "tiktok"),
      "https://diar.ia.br/quiz/nivel-ia?utm_source=tiktok&utm_medium=nextags&utm_campaign=quiz-nivel-ia",
    );
    assert.equal(
      nextagsKeywordLink("aula", "instagram"),
      "https://diar.ia.br/evento/delegueclaude?utm_source=instagram&utm_medium=nextags&utm_campaign=aula-delegueclaude",
    );
    assert.equal(
      nextagsKeywordLink("aula", "tiktok"),
      "https://diar.ia.br/evento/delegueclaude?utm_source=tiktok&utm_medium=nextags&utm_campaign=aula-delegueclaude",
    );
  });

  it("aceita outra origem (preview)", () => {
    assert.match(nextagsKeywordLink("quiz", "instagram", "http://localhost:8787"), /^http:\/\/localhost:8787\/quiz\/nivel-ia\?/);
  });

  it("palavra ou rede fora da lista lança, em vez de gerar link sem emissor", () => {
    assert.throws(() => nextagsKeywordLink("edicao" as NextagsKeyword, "instagram"), /palavra-chave desconhecida/);
    assert.throws(() => nextagsKeywordLink("quiz", "facebook" as NextagsKeywordSource), /rede desconhecida/);
  });

  it("as páginas de destino existem no Worker do site", () => {
    for (const k of KEYWORDS) {
      const file = join(ROOT, "workers/site/public", NEXTAGS_KEYWORD_LINKS[k].path, "index.html");
      assert.ok(readFileSync(file, "utf8").length > 0, `${file} ausente`);
    }
  });
});

describe("#15001 emissores em UTM_EMITTERS", () => {
  it("um emissor por palavra e rede, com o triplo do link", () => {
    for (const source of NEXTAGS_KEYWORD_SOURCES) {
      for (const k of KEYWORDS) {
        const id = `${source}-nextags-${k}-15001`;
        const e = UTM_EMITTERS.find((x) => x.id === id);
        assert.ok(e, `emissor ${id} ausente`);
        const url = new URL(nextagsKeywordLink(k, source));
        assert.equal(e.source, url.searchParams.get("utm_source"));
        assert.equal(e.medium, url.searchParams.get("utm_medium"));
        assert.equal(e.campaignPattern, url.searchParams.get("utm_campaign"));
        assert.equal(e.status, "ativo");
      }
    }
  });

  it("o triplo não colide com os emissores da #14918 nem entre si", () => {
    const triplos = UTM_EMITTERS.filter((e) => e.medium === "nextags").map((e) => `${e.source}|${e.medium}|${e.campaignPattern}`);
    assert.equal(new Set(triplos).size, triplos.length, triplos.join(", "));
    assert.equal(triplos.length, 2 + NEXTAGS_KEYWORD_SOURCES.length * KEYWORDS.length);
  });
});

describe("#15001 a UTM sobrevive até a inscrição da aula", () => {
  const evento = readFileSync(join(ROOT, "workers/site/public/evento/delegueclaude/index.html"), "utf8");
  const quiz = readFileSync(join(ROOT, "workers/site/public/quiz/nivel-ia/index.html"), "utf8");

  it("o formulário da aula manda a URL com as UTMs no referrer do Kit", () => {
    // Desde vjpixel/fluxo-criativo#16 o referrer parte de location.href e, sem UTM no endereço,
    // recebe as UTMs guardadas pelo quiz. Desde o #17271 sai sem quiz_*.
    assert.match(evento, /var u=new URL\(location\.href\)[^\n]*var ref=u\.toString\(\)/);
    assert.match(evento, /dados\.set\('referrer',ref\)/);
  });

  it("depois da inscrição, /evento/delegueclaude/confirme recebe a mesma query string", () => {
    assert.match(evento, /location\.href='\/evento\/delegueclaude\/confirme'\+location\.search/);
  });

  it("o quiz repassa utm_source, utm_medium e utm_campaign ao link da aula", () => {
    const ini = quiz.indexOf("function linkAula(");
    assert.ok(ini >= 0, "linkAula ausente");
    const bloco = quiz.slice(ini, ini + 800);
    for (const k of ["utm_source", "utm_medium", "utm_campaign"]) assert.ok(bloco.includes(`"${k}"`), `${k} não repassado`);
    assert.match(bloco, /\/evento\/delegueclaude\?/);
    assert.match(bloco, /\/produto\/delegueclaude\//);
  });
});

describe("#15001 doc com os links para colar no painel", () => {
  it("docs/nextags-ai-integracao.md traz os 4 links iguais ao helper", () => {
    const doc = readFileSync(join(ROOT, "docs/nextags-ai-integracao.md"), "utf8");
    for (const source of NEXTAGS_KEYWORD_SOURCES) {
      for (const k of KEYWORDS) assert.ok(doc.includes(nextagsKeywordLink(k, source)), `${k}/${source} fora da doc`);
    }
  });
});
