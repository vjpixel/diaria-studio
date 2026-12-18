/**
 * test/site-worker-delegueclaude-redirect.test.ts
 *
 * Depois da aula gratuita de 17/12/2026, a inscrição em `/evento/delegueclaude`
 * não leva a nada. A raiz e as páginas `confirme` e `confirmado` redirecionam
 * (302) no Worker para `/produto/delegueclaude`, levando a query string (UTMs
 * e fbclid). Os arquivos de `/evento/delegueclaude/assets/` seguem no ASSETS,
 * porque a página da turma usa as fotos e o `medicao.js` de lá.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import worker, { DELEGUE_TURMA_PATH } from "../workers/site/src/index.ts";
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

describe("/evento/delegueclaude redireciona para a página da turma", () => {
  const QUERY = "?utm_source=meta&utm_medium=paid&utm_content=AD65a&fbclid=abc";

  for (const path of [
    "/evento/delegueclaude",
    "/evento/delegueclaude/",
    "/evento/delegueclaude/confirme",
    "/evento/delegueclaude/confirme/",
    "/evento/delegueclaude/confirmado",
    "/evento/delegueclaude/confirmado/",
  ]) {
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

  it("o quiz leva à página da turma", () => {
    const quiz = readFileSync(resolve(PUBLIC, "quiz/nivel-ia/index.html"), "utf8");
    assert.match(quiz, /return "\/produto\/delegueclaude\/\?"/);
  });
});
