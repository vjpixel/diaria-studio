/** DOM mínimo para rodar o script real dos formulários de cadastro (#17707, #17714). */
import assert from "node:assert/strict";

const VOID = new Set(["input", "br", "img", "meta", "link", "hr"]);

export class El {
  children: El[] = [];
  style: { display?: string; outline?: string } = {};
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
  /** #17714: quem tem o foco e quem a página rolou até mostrar. */
  static focused: El | null = null;
  static scrolled: El | null = null;
  setAttribute(n: string, v: string): void {
    this.attrs[n] = v;
  }
  focus(): void {
    // Como no navegador: elemento comum só recebe foco com `tabindex`.
    if (this.attrs.tabindex !== undefined) El.focused = this;
  }
  scrollIntoView(): void {
    El.scrolled = this;
  }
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

export function parseForm(html: string): El {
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
