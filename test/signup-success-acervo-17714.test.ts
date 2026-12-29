/**
 * #17714: as páginas `/p/` já publicadas mostram só a mensagem depois do
 * cadastro, e a troca do script não muda o que o rastreio registra.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { El, parseForm } from "./_helpers/signup-mini-dom.ts";
import { patchSignupSuccess } from "../scripts/migrate-p-signup-success.ts";

const PUBLIC = resolve(import.meta.dirname, "..", "workers/site/public");
const asset = (name: string) => readFileSync(resolve(PUBLIC, "assets/comum", name), "utf8");

/** Versão publicada antes da #17714 → versão que as páginas usam agora. */
const VERSIONS: Array<[string, string]> = [
  ["ae61ccf04717f4bd.js", "cbde2e5c79922fc6.js"],
  ["bb1b54311f5bf116.js", "3995ebe8dc4ea766.js"],
  ["f845f3fffd2a7653.js", "b0e852191d008229.js"],
  ["c697b02522636ede.js", "1dbbdf657a63d5e7.js"],
  ["d9dd28d23b27784b.js", "7ca7900ba024ee5f.js"],
];

/** Cadastra pelo script dado e devolve o form e tudo o que saiu para fora (POST e dataLayer). */
async function submit(formHtml: string, js: string) {
  const form = parseForm(formHtml);
  const sent: unknown[] = [];
  El.focused = null;
  const fetch = async (url: string, opts: { body: string }) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { status: 200, json: async () => ({ ok: true, confirm: false, event_id: "ev-1" }) };
  };
  const document = {
    cookie: "_fbc=fbc-1; _fbp=fbp-1",
    referrer: "https://exemplo.test/",
    querySelectorAll: () => [form],
    get activeElement() {
      return El.focused;
    },
  };
  const window: Record<string, unknown> = {
    fetch,
    __DIA_VID__: "vid-1",
    location: { search: "?utm_source=x&gclid=g1", hostname: "diar.ia.br" },
  };
  vm.runInNewContext(js, { window, document, URLSearchParams, setTimeout: () => 0, clearTimeout() {} });
  form.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  return { form, tracked: JSON.stringify({ sent, dataLayer: window.dataLayer }) };
}

/** Todo par (script de cadastro, markup do form) que existe no acervo. */
function publishedForms(): Map<string, { slug: string; js: string; formHtml: string }> {
  const found = new Map<string, { slug: string; js: string; formHtml: string }>();
  for (const slug of readdirSync(resolve(PUBLIC, "p"))) {
    const file = resolve(PUBLIC, "p", slug, "index.html");
    if (!existsSync(file)) continue;
    const html = readFileSync(file, "utf8");
    const scripts = [...html.matchAll(/<script src="\/assets\/comum\/([0-9a-f]+\.js)">/g)].map((m) => m[1]);
    const js = scripts.find((n) => asset(n).includes("wireSignupForm"));
    if (!js) continue;
    for (const [formHtml] of html.matchAll(/<form class="signup"[\s\S]*?<\/form>/g)) {
      const key = js + formHtml.replace(/\s(id|for|value)="[^"]*"/g, "");
      if (!found.has(key)) found.set(key, { slug, js, formHtml });
    }
  }
  return found;
}

describe("cadastro nas páginas /p/ já publicadas (#17714)", () => {
  it("todo formulário do acervo deixa só a mensagem, com o foco nela", async () => {
    const forms = publishedForms();
    assert.ok(forms.size > 0, "nenhum formulário encontrado em p/");
    for (const { slug, js, formHtml } of forms.values()) {
      const { form } = await submit(formHtml, asset(js));
      const visible = form.children.filter((c) => c.style.display !== "none");
      assert.equal(visible.length, 1, `${slug} (${js}): sobrou ${visible.map((c) => c.tag).join(", ")}`);
      assert.equal(El.focused, visible[0], `${slug} (${js}): foco fora da mensagem`);
      assert.equal(visible[0].style.outline, "none", `${slug} (${js}): mensagem com contorno`);
    }
  });

  for (const [before, after] of VERSIONS) {
    it(`${before} → ${after}: POST e dataLayer idênticos`, async () => {
      const [formHtml] = [...publishedForms().values()].map((f) => f.formHtml);
      const a = await submit(formHtml, asset(before));
      const b = await submit(formHtml, asset(after));
      assert.match(a.tracked, /signedUp/);
      assert.equal(b.tracked, a.tracked);
    });
  }

  it("patchSignupSuccess é idempotente", () => {
    const once = patchSignupSuccess(asset(VERSIONS[0][0]));
    assert.ok(once);
    assert.equal(patchSignupSuccess(once), null);
  });
});
