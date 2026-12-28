/**
 * test/site-worker-evento-agente-ia-8563.test.ts (#8563, #16555)
 *
 * `diar.ia.br/evento/agente-ia` vendia a imersão de 17/10/2026. Depois dela, a
 * página principal é o aviso de turma encerrada (sem checkout, com botão para a
 * turma atual) e as versões `a/` a `f/` mandam para ela. O #16555 é o bug das
 * sete páginas seguirem vendendo um evento passado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { findExpiredEventDates, visibleTextBlocks } from "../scripts/lib/published-event-dates.ts";
import { visitorIdBootstrapJs } from "../scripts/lib/shared/visitor-id.ts";
import { metaFbcBootstrapJs } from "../scripts/lib/shared/meta-fbc-bootstrap.ts";
import worker from "../workers/site/src/index.ts";
import type { Env } from "../workers/site/src/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PAGE_DIR = resolve(ROOT, "workers", "site", "public", "evento", "agente-ia");
const VARIANTS = ["a", "b", "c", "d", "e", "f"] as const;
const read = (...p: string[]) => readFileSync(resolve(PAGE_DIR, ...p, "index.html"), "utf8");
const SALE = /hotmart|checkout|config\.js|script\.js|R\$ ?\d/i;

describe("/evento/agente-ia — turma encerrada (#16555)", () => {
  const html = read();

  it("toda versão publicada está em VARIANTS — versão nova não passa despercebida", () => {
    const onDisk = readdirSync(PAGE_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(resolve(PAGE_DIR, d.name, "index.html")))
      .map((d) => d.name)
      .sort();
    assert.deepEqual(onDisk, [...VARIANTS]);
  });

  it("avisa que a imersão passou, sem venda nem data vencida", () => {
    assert.match(visibleTextBlocks(html).join("\n"), /Esta imersão já aconteceu/);
    assert.doesNotMatch(html, SALE);
    assert.doesNotMatch(html, /17 de outubro|17\/10/);
    assert.deepEqual(findExpiredEventDates({ path: "/evento/agente-ia", html, today: "2026-12-24" }), []);
    assert.doesNotMatch(html, /[→←]/);
  });

  it("o botão leva à turma atual com a query string da visita", () => {
    assert.match(html, /<a class="botao" id="turma-atual" href="\/produto\/delegueclaude">/);
    const code = html.match(/<script>(document\.getElementById\("turma-atual"\)[^<]*)<\/script>/)?.[1];
    assert.ok(code, "script que repassa a query string ausente");
    const link = { href: "" };
    vm.runInNewContext(code, {
      document: { getElementById: () => link },
      window: { location: { search: "?utm_source=meta&fbclid=x" } },
    });
    assert.equal(link.href, "/produto/delegueclaude?utm_source=meta&fbclid=x");
  });

  it("mantém a medição da página (_dia_vid, _fbc e um único PageView)", () => {
    assert.ok(html.includes(`<script>${visitorIdBootstrapJs()}</script>`));
    assert.ok(html.includes(`<script>${metaFbcBootstrapJs()}</script>`));
    assert.equal(html.split("fbq('track', 'PageView')").length - 1, 1);
    assert.match(html, /fbq\('init', '1285191740325112', \{ external_id: window\.__DIA_VID__ \}\);/);
  });

  it("#16850: sob o caminho só há as páginas e o logo, sem script, CSS ou checkout", () => {
    const files = readdirSync(PAGE_DIR, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && d.name !== "index.html")
      .map((d) => d.name);
    assert.deepEqual(files, ["logo-diaria.webp"]);
  });

  it("#16850: POST /evento/agente-ia/clique não é mais rota, cai no asset", async () => {
    let assetCalls = 0;
    const env = {
      ASSETS: { fetch: async () => (assetCalls++, new Response("asset", { status: 404 })) },
    } as unknown as Env;
    const res = await worker.fetch(
      new Request("https://diar.ia.br/evento/agente-ia/clique", { method: "POST", body: "{}" }),
      env,
    );
    assert.equal(res.status, 404);
    assert.equal(assetCalls, 1);
  });

  it("as imagens referenciadas existem em disco", () => {
    const refs = [...html.matchAll(/src="\/evento\/agente-ia\/(assets\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 0);
    for (const ref of refs) assert.ok(existsSync(resolve(PAGE_DIR, ref)), ref);
  });

  for (const v of VARIANTS) {
    it(`versão ${v}: só manda para o aviso, com query string e hash, sem venda nem pixel`, () => {
      const stub = read(v);
      assert.doesNotMatch(stub, SALE);
      assert.doesNotMatch(stub, /fbq\(|googletagmanager|outubro/);
      assert.match(stub, /url=\/evento\/agente-ia"/);
      const replaced: string[] = [];
      const code = stub.match(/<script>([\s\S]*?)<\/script>/)![1];
      vm.runInNewContext(code, {
        location: { search: "?utm_source=meta", hash: "#oferta", replace: (u: string) => replaced.push(u) },
      });
      assert.deepEqual(replaced, ["/evento/agente-ia?utm_source=meta#oferta"]);
    });
  }
});
