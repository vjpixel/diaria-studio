/**
 * test/apoiador-robots-sitemap-16065.test.ts (#16065)
 *
 * `apoiador.diar.ia.br` não declara `Sitemap:` de propósito: toda página do host
 * é por token de apoiador e sai `noindex, nofollow`, então não há página pública
 * a listar (um sitemap exporia URL com token). O alarme de robots isenta o host,
 * com o motivo escrito, e continua cobrando o resto. Travado aqui:
 *
 *   1. o Worker serve robots.txt próprio, com crawlers de IA liberados, sem
 *      `Sitemap:` e sem `/sitemap.xml` (404);
 *   2. as respostas do host (raiz sem token, rota desconhecida) são noindex;
 *   3. o drift-check isenta só esse host da linha `Sitemap:`, e só dela.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import worker, { type Env } from "../workers/apoiador/src/index.ts";
import { renderCuradoriaRobotsTxt } from "../scripts/lib/shared/robots-txt.ts";
import {
  SITEMAP_EXEMPT_HOSTS,
  analyzeRobotsTxt,
  evaluateRobotsDrift,
} from "../scripts/lib/robots-txt-drift-check.ts";

const HOST = "apoiador.diar.ia.br";
const env = {} as Env;

function robotsInput(host: string, robotsTxt: string) {
  return { host, url: `https://${host}/robots.txt`, robotsTxt, httpStatus: 200, fetchError: null };
}

describe("apoiador: robots.txt e sitemap (#16065)", () => {
  it("serve o robots próprio com crawlers de IA liberados e sem Sitemap", async () => {
    const res = await worker.fetch(new Request(`https://${HOST}/robots.txt`), env);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.equal(body, renderCuradoriaRobotsTxt());
    assert.match(body, /^User-agent: \*\nContent-Signal: [^\n]*\nAllow: \//m);
    assert.doesNotMatch(body, /^Sitemap:/im);
    for (const bot of ["GPTBot", "ClaudeBot", "CCBot", "Google-Extended", "Bytespider"]) {
      assert.doesNotMatch(body, new RegExp(`User-agent: ${bot}\\s*\\nDisallow: /`, "i"), bot);
    }
  });

  it("não há /sitemap.xml: 404 noindex (nada de URL com token num sitemap)", async () => {
    const res = await worker.fetch(new Request(`https://${HOST}/sitemap.xml`), env);
    assert.equal(res.status, 404);
    assert.match(res.headers.get("X-Robots-Tag") ?? "", /noindex/);
  });

  it("a raiz sem token sai noindex", async () => {
    const res = await worker.fetch(new Request(`https://${HOST}/`), env);
    assert.match(res.headers.get("X-Robots-Tag") ?? "", /noindex/);
    assert.match(res.headers.get("X-Robots-Tag") ?? "", /nofollow/);
  });
});

describe("robots-txt-drift-check: isenção de Sitemap (#16065)", () => {
  const semSitemap = renderCuradoriaRobotsTxt();

  it("a isenção tem motivo escrito e cobre só o apoiador", () => {
    assert.deepEqual(Object.keys(SITEMAP_EXEMPT_HOSTS), [HOST]);
    assert.match(SITEMAP_EXEMPT_HOSTS[HOST], /token/);
    assert.match(SITEMAP_EXEMPT_HOSTS[HOST], /noindex/);
  });

  it("o robots do Worker não tem Sitemap (a premissa da isenção)", () => {
    assert.equal(analyzeRobotsTxt(semSitemap).hasSitemapDeclared, false);
  });

  it("apoiador sem Sitemap: ok", () => {
    const r = evaluateRobotsDrift(robotsInput(HOST, semSitemap));
    assert.equal(r.status, "ok");
    assert.deepEqual(r.reasons, []);
  });

  it("outro host sem Sitemap continua em drift", () => {
    const r = evaluateRobotsDrift(robotsInput("livros.diar.ia.br", semSitemap));
    assert.equal(r.status, "drift");
    assert.ok(r.reasons.some((x) => /Sitemap/.test(x)));
  });

  it("a isenção não esconde os outros sinais no apoiador", () => {
    const comBloco = `# BEGIN Cloudflare Managed content\nUser-agent: GPTBot\nDisallow: /\n# END Cloudflare Managed content\n${semSitemap}`;
    const r = evaluateRobotsDrift(robotsInput(HOST, comBloco));
    assert.equal(r.status, "drift");
    assert.ok(r.reasons.length >= 1);
    assert.ok(!r.reasons.some((x) => /Sitemap/.test(x)));
  });
});
