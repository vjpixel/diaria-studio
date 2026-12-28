/**
 * test/visit-origin-10079.test.ts (#10079)
 *
 * As páginas do evento (hoje sem script) e `/guia/agente-ia` mandavam os
 * eventos do pixel sem a origem da visita: o total misturava newsletter e
 * anúncio, e não dava para medir a página para quem vem do anúncio. Desde o
 * #10079, `origem` (utm_source, ou "meta" com fbclid, ou "direto"),
 * `utm_campaign` e `utm_content` vão em todos os eventos.
 *
 * O `script.js` do guia é executado de verdade num `vm` com
 * `window`/`document`/`fbq` falsos: visita, rolagem e clique levam a origem.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
const GUIA_JS = readFileSync(join(process.cwd(), "workers/site/public/guia/agente-ia/script.js"), "utf8");

type FbqCall = { args: unknown[] };
type Listener = (ev: Record<string, unknown>) => void;

interface FakeLink {
  dataset: { posicao: string };
  href: string;
  hidden: boolean;
  listeners: Listener[];
  addEventListener: (type: string, fn: Listener) => void;
}

function fakeLink(posicao: string): FakeLink {
  const link: FakeLink = {
    dataset: { posicao },
    href: "",
    hidden: true,
    listeners: [],
    addEventListener: (type, fn) => {
      if (type === "click") link.listeners.push(fn);
    },
  };
  return link;
}

/** Roda um `script.js` de página num contexto isolado e devolve o que ele
 * disparou. Nada de DOM real: só o que os dois scripts usam. */
function runPageScript(
  js: string,
  opts: { search: string; fbqThrows?: boolean },
) {
  const fbqCalls: FbqCall[] = [];
  const scrollListeners: Array<() => void> = [];
  const links = [fakeLink("topo")];
  const win: Record<string, unknown> = {
    location: { search: opts.search, href: "" },
    fbq: (...args: unknown[]) => {
      fbqCalls.push({ args });
      if (opts.fbqThrows) throw new Error("fbq quebrado");
    },
    scrollY: 0,
    innerHeight: 800,
    addEventListener: (type: string, fn: () => void) => {
      if (type === "scroll") scrollListeners.push(fn);
    },
  };
  const doc = {
    documentElement: { scrollHeight: 1000 },
    querySelectorAll: (sel: string) => (sel === ".checkout-link" ? links : []),
    querySelector: () => null,
  };
  const timers: Array<() => void> = [];
  const context = vm.createContext({
    window: win,
    document: doc,
    URL,
    URLSearchParams,
    setTimeout: (fn: () => void) => {
      timers.push(fn);
      return 0;
    },
  });
  vm.runInContext(js, context);
  const click = (mods: { ctrlKey?: boolean } = {}) =>
    links[0].listeners.forEach((fn) =>
      fn({ button: 0, metaKey: false, ctrlKey: !!mods.ctrlKey, shiftKey: false, altKey: false, preventDefault: () => {} }),
    );
  const runTimers = () => timers.splice(0).forEach((fn) => fn());
  const locationHref = () => String((win.location as { href: string }).href);
  const scrollToEnd = () => {
    win.scrollY = 1000;
    scrollListeners.forEach((fn) => fn());
  };
  return { fbqCalls, click, scrollToEnd, runTimers, locationHref };
}

const AD_VISIT = "?utm_source=meta&utm_content=AD99&fbclid=teste";

describe("#10079 guia/agente-ia/script.js — origem em todos os eventos", () => {
  it("GuiaVisita, GuiaRolagem50/90 e GuiaClique levam origem=meta e utm_content", () => {
    const page = runPageScript(GUIA_JS, { search: AD_VISIT });
    page.scrollToEnd();
    page.click();
    assert.deepEqual(
      page.fbqCalls.map((c) => c.args[1]),
      ["GuiaVisita", "GuiaRolagem50", "GuiaRolagem90", "GuiaClique"],
    );
    for (const call of page.fbqCalls) {
      const params = call.args[2] as Record<string, string>;
      assert.equal(params.origem, "meta");
      assert.equal(params.utm_content, "AD99");
    }
    assert.equal((page.fbqCalls[3].args[2] as Record<string, string>).posicao, "topo");
  });

  it("visita sem parâmetros → origem=direto", () => {
    const page = runPageScript(GUIA_JS, { search: "" });
    // JSON: o objeto nasce em outro realm (vm), e deepStrictEqual compara protótipos.
    assert.deepEqual(JSON.parse(JSON.stringify(page.fbqCalls[0].args[2])), { origem: "direto" });
  });
});

const ORIGIN_FIELD_MAX = 100;
const AD_CHECKOUT = /^https:\/\/pay\.hotmart\.com\//;
const params = (page: ReturnType<typeof runPageScript>, i = 0) => page.fbqCalls[i].args[2] as Record<string, string>;

describe("#10079 casos de borda da origem", () => {
  it("só fbclid (anúncio sem UTM) → origem=meta; utm_source vence o fbclid", () => {
    assert.equal(params(runPageScript(GUIA_JS, { search: "?fbclid=abc" })).origem, "meta");
    assert.equal(params(runPageScript(GUIA_JS, { search: "?utm_source=diaria&fbclid=abc" })).origem, "diaria");
  });

  it("utm_source vazio ou só com espaços cai para a regra do fbclid", () => {
    assert.equal(params(runPageScript(GUIA_JS, { search: "?utm_source=&fbclid=x" })).origem, "meta");
    assert.equal(params(runPageScript(GUIA_JS, { search: "?utm_source=%20%20" })).origem, "direto");
  });

  it("corta cada campo no teto, sem deixar espaço no fim", () => {
    const long = "x".repeat(ORIGIN_FIELD_MAX + 40);
    const p = params(runPageScript(GUIA_JS, { search: `?utm_source=${long}&utm_content=${long}` }));
    assert.equal(p.origem.length, ORIGIN_FIELD_MAX);
    assert.equal(p.utm_content.length, ORIGIN_FIELD_MAX);
    const valor = "a".repeat(ORIGIN_FIELD_MAX - 1) + "%20b";
    const cortado = params(runPageScript(GUIA_JS, { search: `?utm_content=${valor}` })).utm_content;
    assert.equal(cortado, "a".repeat(ORIGIN_FIELD_MAX - 1));
  });

  it("fbq que lança não impede a navegação para o checkout", () => {
    const page = runPageScript(GUIA_JS, { search: AD_VISIT, fbqThrows: true });
    page.click();
    page.runTimers();
    assert.match(page.locationHref(), AD_CHECKOUT);
  });

  it("clique com modificador (nova aba) também leva a origem", () => {
    const page = runPageScript(GUIA_JS, { search: AD_VISIT });
    page.click({ ctrlKey: true });
    const last = page.fbqCalls.at(-1)!.args;
    assert.equal(last[1], "GuiaClique");
    assert.equal((last[2] as Record<string, string>).origem, "meta");
  });

  it("clique comum navega para o checkout com as UTMs depois do timer", () => {
    const page = runPageScript(GUIA_JS, { search: AD_VISIT });
    page.click();
    assert.equal(page.locationHref(), "", "não navega antes do timer");
    page.runTimers();
    const dest = new URL(page.locationHref());
    assert.equal(dest.searchParams.get("utm_content"), "AD99");
    assert.equal(dest.searchParams.get("fbclid"), "teste");
  });

  it("não declara `origin` no topo (encobriria window.origin para os outros scripts da página)", () => {
    assert.doesNotMatch(GUIA_JS, /^(?:const|let|var) origin\b/m);
  });
});
