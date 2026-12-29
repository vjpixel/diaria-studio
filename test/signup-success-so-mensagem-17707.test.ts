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

const VOID = new Set(["input", "br", "img", "meta", "link", "hr"]);

class El {
  children: El[] = [];
  style: { display?: string } = {};
  disabled = false;
  checked = true;
  hidden = false;
  textContent = "";
  value = "";
  parent?: El;
  listeners: Record<string, (ev: unknown) => void> = {};
  constructor(
    readonly tag: string,
    readonly attrs: Record<string, string>,
  ) {
    if (attrs.value !== undefined) this.value = attrs.value;
    if (attrs.name === "email") this.value = "teste@example.com";
    if (attrs.name === "name") this.value = "Teste";
  }
  get className(): string {
    return this.attrs.class ?? "";
  }
  set className(v: string) {
    this.attrs.class = v;
  }
  getAttribute(n: string): string | null {
    return this.attrs[n] ?? null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners[type] = fn;
  }
  reset(): void {}
  scrollIntoView(): void {}
  all(): El[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  matches(sel: string): boolean {
    const m = /^([a-z]*)((?:[.#][\w-]+)*)((?:\[[\w-]+="[^"]*"\])*)$/.exec(sel.trim());
    if (!m) return false;
    const [, tag, idsClasses, attrs] = m;
    if (tag && tag !== this.tag) return false;
    for (const t of idsClasses.match(/[.#][\w-]+/g) ?? []) {
      const ok = t[0] === "#" ? this.attrs.id === t.slice(1) : this.className.split(" ").includes(t.slice(1));
      if (!ok) return false;
    }
    return [...attrs.matchAll(/\[([\w-]+)="([^"]*)"\]/g)].every(([, k, v]) => this.attrs[k] === v);
  }
  querySelectorAll(sel: string): El[] {
    return this.all().filter((el) => sel.split(",").some((s) => el.matches(s)));
  }
  querySelector(sel: string): El | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

function parseForm(html: string): El {
  const markup = /<form\b[\s\S]*?<\/form>/.exec(html)?.[0];
  assert.ok(markup, "markup sem <form>");
  const root = new El("#root", {});
  let cur = root;
  for (const [, close, tag, rawAttrs] of markup.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    if (close) {
      cur = cur.parent ?? root;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const [, k, v] of rawAttrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) attrs[k] = v ?? "";
    const el = new El(tag, attrs);
    el.parent = cur;
    cur.children.push(el);
    if (!VOID.has(tag)) cur = el;
  }
  return root.children[0];
}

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
  };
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

    it(`${name}: erro mantém o formulário inteiro`, async () => {
      const form = await submit(page, script, 500);
      assert.deepEqual(
        form.all().filter((c) => c.style.display === "none"),
        [],
      );
      assert.equal(form.querySelector('button[type="submit"]')?.disabled, false);
      assert.match(form.querySelector('[role="status"]')?.className ?? "", /status err$/);
    });
  }
});
