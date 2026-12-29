/**
 * #17707: depois do cadastro, sobra só a mensagem (antes, `input` e `button`
 * sumiam e rótulos/consentimento ficavam soltos). Roda o script real de cada
 * formulário contra um DOM mínimo montado do markup que o gerador produz.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import vm from "node:vm";
import { buildAssinarHtml } from "../scripts/lib/site-assinar-page.ts";
import { renderSignupForm, signupFormScript } from "../scripts/lib/site-home-page.ts";
import {
  renderCuradoriaCtaSubscribeForm,
  renderCuradoriaCtaSubscribeScript,
} from "../scripts/lib/shared/curadoria-page.ts";
import { renderSubscribeCta, renderSubscribeCtaScript } from "../scripts/build-livros-page.ts";
import { inlineSignupScript, renderInlineSignupFormBlock } from "../workers/poll/src/jogar.ts";
import { El, parseForm } from "./_helpers/signup-mini-dom.ts";

async function submit(page: string, script: string, status: number) {
  const form = parseForm(page);
  const root = new El("#root", {});
  root.children = [form];
  const body = /<script[^>]*>([\s\S]*)<\/script>/.exec(script)?.[1];
  assert.ok(body, "sem <script>");
  const fetch = async () => ({ status, json: async () => ({ ok: status === 200, confirm: false }) });
  const document = {
    cookie: "",
    referrer: "",
    querySelectorAll: (s: string) => (s.startsWith("form") || s.startsWith(".") ? root.querySelectorAll(s) : []),
    getElementById: (id: string) => root.querySelector(`#${id}`),
    querySelector: (s: string) => root.querySelector(s),
    addEventListener() {},
    get activeElement() {
      return El.focused;
    },
  };
  El.focused = null;
  El.scrolled = null;
  const window: Record<string, unknown> = { fetch, location: { search: "", hostname: "diar.ia.br" } };
  vm.runInNewContext(body, {
    window,
    document,
    fetch,
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout() {},
  });
  assert.ok(form.listeners.submit, "submit não foi ligado");
  form.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  return form;
}

const assinar = buildAssinarHtml();
const assinarCommitted = readFileSync(
  resolve(import.meta.dirname, "..", "workers/site/public/assinar/index.html"),
  "utf8",
);
/** O script do cadastro em /assinar é o `<script>` que liga o `assinar-form`. */
function assinarScript(html: string): string {
  const found = (html.match(/<script>[\s\S]*?<\/script>/g) ?? []).find((s) => s.includes('"assinar-form"'));
  assert.ok(found);
  return found;
}
const variant = { id: "t-form", source: "apex", heading: "Assine" };

const FORMS: Array<[string, string, string]> = [
  ["/assinar (gerador)", assinar, assinarScript(assinar)],
  ["/assinar (HTML publicado)", assinarCommitted, assinarScript(assinarCommitted)],
  ["home e /p/", renderSignupForm({ id: "masthead-form" }), signupFormScript()],
  ["curadoria", renderCuradoriaCtaSubscribeForm(variant, "hero"), renderCuradoriaCtaSubscribeScript()],
  ["livros", renderSubscribeCta({ ...variant, source: "livros-hero" }, "hero"), renderSubscribeCtaScript()],
  ["jogar", renderInlineSignupFormBlock(false), inlineSignupScript("jogar")],
];

describe("estado de sucesso dos formulários de cadastro (#17707)", () => {
  for (const [name, page, script] of FORMS) {
    it(`${name}: sucesso deixa só a mensagem`, async () => {
      const form = await submit(page, script, 200);
      const visible = form.children.filter((c) => c.style.display !== "none");
      assert.equal(visible.length, 1, visible.map((c) => `${c.tag}.${c.className}`).join(", "));
      assert.match(visible[0].className, /status ok$/);
      assert.match(visible[0].textContent, /Pronto!/);
    });

    it(`${name}: sucesso leva o foco e a rolagem até a mensagem, sem anúncio duplo (#17714)`, async () => {
      const form = await submit(page, script, 200);
      const status = form.querySelector('[role="status"]');
      assert.equal(El.focused, status);
      assert.equal(El.scrolled, status);
      assert.equal(status?.getAttribute("aria-live"), "off");
      assert.equal(status?.style.outline, "none");
      assert.equal(form.querySelector('button[type="submit"]')?.style.outline, undefined);
    });

    it(`${name}: erro mantém o formulário inteiro`, async () => {
      const form = await submit(page, script, 500);
      assert.deepEqual(
        form.all().filter((c) => c.style.display === "none"),
        [],
      );
      assert.equal(form.querySelector('button[type="submit"]')?.disabled, false);
      assert.match(form.querySelector('[role="status"]')?.className ?? "", /status err$/);
      assert.equal(El.focused, null);
    });
  }
});
