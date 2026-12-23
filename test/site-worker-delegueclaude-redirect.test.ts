/**
 * test/site-worker-delegueclaude-redirect.test.ts
 *
 * A inscrição na aula gratuita em `/evento/delegueclaude` fica no ar até o fim da
 * aula (`DELEGUE_AULA_FIM`). Depois, a raiz e as páginas `confirme` e `confirmado`
 * redirecionam (302) no Worker para `/produto/delegueclaude`, levando a query string (UTMs
 * e fbclid). Os arquivos de `/evento/delegueclaude/assets/` seguem no ASSETS,
 * porque a página da turma usa as fotos e o `medicao.js` de lá.
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import worker, { DELEGUE_AULA_FIM, DELEGUE_TURMA_PATH } from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), "../workers/site/public");

function fakeEnv(): { env: Env; assetCalls: Request[] } {
  const assetCalls: Request[] = [];
  const env: Env = {
    ASSETS: {
      fetch: async (req: Request) => {
        assetCalls.push(req);
        return new Response("<html>fake asset</html>", { status: 200 });
      },
    } as unknown as Env["ASSETS"],
    POLL: { get: async () => null },
  } as Env;
  return { env, assetCalls };
}

const PATHS = [
  "/evento/delegueclaude",
  "/evento/delegueclaude/",
  "/evento/delegueclaude/confirme",
  "/evento/delegueclaude/confirme/",
  "/evento/delegueclaude/confirmado",
  "/evento/delegueclaude/confirmado/",
];

describe("/evento/delegueclaude mostra a inscrição até o fim da aula", () => {
  beforeEach(() => mock.method(Date, "now", () => DELEGUE_AULA_FIM - 1));
  afterEach(() => mock.restoreAll());

  for (const path of PATHS) {
    it(`${path} chega ao ASSETS`, async () => {
      const { env, assetCalls } = fakeEnv();
      const res = await worker.fetch(new Request(`https://diar.ia.br${path}?utm_source=meta`), env);
      assert.equal(res.status, 200);
      assert.equal(assetCalls.length, 1);
    });
  }

  it("a aula termina em 14/01/2027, às 21h de Brasília, a data que as três páginas mostram", () => {
    assert.equal(new Date(DELEGUE_AULA_FIM).toISOString(), "2027-01-15T00:00:00.000Z");
    for (const arq of ["index.html", "confirme/index.html", "confirmado/index.html"]) {
      const html = readFileSync(resolve(PUBLIC, "evento/delegueclaude", arq), "utf8");
      assert.match(html, /quinta, 14\/01/i, arq);
      assert.ok(!html.includes("17/12"), `${arq}: data da aula passada`);
    }
  });

  it("a inscrição leva a data da aula ao Kit e as páginas seguintes, ao grupo de avisos atual", () => {
    const ler = (arq: string) => readFileSync(resolve(PUBLIC, "evento/delegueclaude", arq), "utf8");
    assert.match(ler("index.html"), /name="fields\[aula\]" value="2027-01-14"/);
    for (const arq of ["confirme/index.html", "confirmado/index.html"]) {
      assert.match(ler(arq), /chat\.whatsapp\.com\/Ck55SEBYFIf2TL2EseQ5mT/, arq);
      assert.ok(!ler(arq).includes("H8Metu0Os2B0IAoc2nairj"), `${arq}: comunidade antiga`);
    }
  });
});

describe("/evento/delegueclaude redireciona para a página da turma depois da aula", () => {
  beforeEach(() => mock.method(Date, "now", () => DELEGUE_AULA_FIM));
  afterEach(() => mock.restoreAll());

  const QUERY = "?utm_source=meta&utm_medium=paid&utm_content=AD65a&fbclid=abc";

  for (const path of PATHS) {
    it(`${path} dá 302 com a query string e não chega ao ASSETS`, async () => {
      const { env, assetCalls } = fakeEnv();
      const res = await worker.fetch(new Request(`https://diar.ia.br${path}${QUERY}`), env);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("Location"), `https://diar.ia.br${DELEGUE_TURMA_PATH}${QUERY}`);
      assert.equal(assetCalls.length, 0);
    });
  }

  it("sem query string, o destino também fica limpo", async () => {
    const { env } = fakeEnv();
    const res = await worker.fetch(new Request("https://diar.ia.br/evento/delegueclaude"), env);
    assert.equal(res.headers.get("Location"), "https://diar.ia.br/produto/delegueclaude");
  });

  it("HEAD também redireciona", async () => {
    const { env } = fakeEnv();
    const res = await worker.fetch(new Request("https://diar.ia.br/evento/delegueclaude", { method: "HEAD" }), env);
    assert.equal(res.status, 302);
  });

  it("os arquivos de /assets/ continuam no ASSETS", async () => {
    for (const arq of ["medicao.js", "pixel-spiw.webp", "post-1.webp"]) {
      const { env, assetCalls } = fakeEnv();
      const res = await worker.fetch(new Request(`https://diar.ia.br/evento/delegueclaude/assets/${arq}`), env);
      assert.equal(res.status, 200, arq);
      assert.equal(assetCalls.length, 1, arq);
    }
  });

  it("a página da turma existe e ainda usa arquivos de /evento/delegueclaude/assets/", () => {
    const turma = resolve(PUBLIC, "produto/delegueclaude/index.html");
    assert.ok(existsSync(turma));
    const html = readFileSync(turma, "utf8");
    assert.match(html, /\/evento\/delegueclaude\/assets\//);
    for (const arq of ["medicao.js", "pixel-spiw.webp"]) {
      assert.ok(existsSync(resolve(PUBLIC, "evento/delegueclaude/assets", arq)), arq);
    }
  });

  it("o sitemap não lista mais a URL redirecionada, só a da turma", () => {
    const sitemap = readFileSync(resolve(PUBLIC, "sitemap.xml"), "utf8");
    assert.ok(!sitemap.includes("<loc>https://diar.ia.br/evento/delegueclaude</loc>"));
    assert.ok(sitemap.includes("<loc>https://diar.ia.br/produto/delegueclaude</loc>"));
  });

  it("o quiz leva à inscrição até a aula e, depois, à página da turma", () => {
    const quiz = readFileSync(resolve(PUBLIC, "quiz/nivel-ia/index.html"), "utf8");
    assert.match(quiz, /aulaAberta\(\) \? "\/evento\/delegueclaude\?" : "\/produto\/delegueclaude\/\?"/);
  });
});
