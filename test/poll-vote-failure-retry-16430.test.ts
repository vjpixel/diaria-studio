/**
 * #16430: com o limite por IP em /vote, uma resposta 429 (ou 5xx, ou falha de
 * rede) não pode deixar a edição marcada como votada nem sumir com o form.
 * Roda os scripts inline de /jogar (par único e sequência) e /embed num DOM
 * mínimo, sem jsdom.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderJogarPageHtml, renderJogarSequencePageHtml } from "../workers/poll/src/jogar.ts";
import { renderEmbedPageHtml } from "../workers/poll/src/embed.ts";

function makeElement(): any {
  const el: any = new EventTarget();
  const buttons = [{ disabled: false }, { disabled: false }];
  el.hidden = false;
  el.innerHTML = "";
  el.textContent = "";
  el.value = "";
  el.buttons = buttons;
  el.querySelector = () => null;
  el.querySelectorAll = () => buttons;
  el.submit = () => {};
  return el;
}

type FetchStub = (url: string) => Promise<unknown>;

/** Roda o <script> da página que contém `marker`. */
function runPage(html: string, marker: string, voteResponse: () => Promise<unknown>) {
  const js = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1])
    .find((s) => s.includes(marker));
  assert.ok(js, `script com "${marker}" não encontrado`);
  const elements = new Map<string, any>();
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, makeElement());
    return elements.get(id);
  };
  const store = new Map<string, string>();
  const fetchStub: FetchStub = (url) =>
    url.startsWith("/vote?")
      ? voteResponse()
      : Promise.resolve({ ok: true, status: 200, json: async () => [], text: async () => "" });
  const location = { href: "inicio", search: "" };
  const win: any = {
    fetch: fetchStub,
    location,
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      key: () => null,
      length: 0,
    },
  };
  const doc = { cookie: "", getElementById: byId };
  class Parser {
    parseFromString() {
      return { querySelector: () => null, querySelectorAll: () => [] };
    }
  }
  class Img {
    src = "";
  }
  const quiet = { error: () => {}, log: () => {}, warn: () => {} };
  new Function("window", "document", "fetch", "DOMParser", "Image", "console", js)(
    win, doc, fetchStub, Parser, Img, quiet,
  );
  return { byId, store, location };
}

const flush = () => new Promise((r) => setTimeout(r, 10));
const FAILURES: Array<[string, () => Promise<unknown>]> = [
  ["429", async () => ({ ok: false, status: 429, text: async () => "limite" })],
  ["503", async () => ({ ok: false, status: 503, text: async () => "erro" })],
  ["rede", () => Promise.reject(new Error("offline"))],
];

const SINGLE = [
  {
    name: "/jogar par único",
    html: () => renderJogarPageHtml({ edition: "260701", revealed: true }),
    prefix: "jogar",
    votedKey: "eia_web_voted_260701",
  },
  {
    name: "/embed",
    html: () => renderEmbedPageHtml({ edition: "260701", revealed: true, partnerSlug: "embed" }),
    prefix: "embed",
    votedKey: "eia_embed_voted_260701",
  },
];

for (const page of SINGLE) {
  describe(`${page.name}: voto recusado permite nova tentativa (#16430)`, () => {
    for (const [label, response] of FAILURES) {
      it(label, async () => {
        const { byId, store, location } = runPage(page.html(), `${page.prefix}-result-slot`, response);
        const form = byId(`${page.prefix}-form`);
        const submit = new Event("submit", { cancelable: true });
        Object.defineProperty(submit, "submitter", { value: { value: "A" } });
        form.dispatchEvent(submit);
        await flush();
        assert.equal(store.has(page.votedKey), false, "marca de já votou removida");
        assert.equal(form.hidden, false, "form continua visível");
        assert.ok(form.buttons.every((b: any) => !b.disabled), "botões habilitados");
        assert.match(byId(`${page.prefix}-result-slot`).innerHTML, /Tente de novo/);
        assert.equal(location.href, "inicio", "não navega para o /vote");
      });
    }
  });
}

describe("/jogar sequência: voto recusado não pula a rodada (#16430)", () => {
  for (const [label, response] of FAILURES) {
    it(label, async () => {
      const html = renderJogarSequencePageHtml(["260701", "260702"]);
      const { byId, location } = runPage(html, "seq-round-result", response);
      await flush(); // seq-state
      const choices = byId("seq-choices");
      const pair = choices.innerHTML;
      const click = new Event("click");
      Object.defineProperty(click, "target", {
        value: { closest: () => ({ getAttribute: () => "A" }) },
      });
      choices.dispatchEvent(click);
      await flush();
      assert.equal(choices.innerHTML, pair, "mesmo par na tela");
      assert.equal(byId("seq-progress").textContent, "Par 1 de 2");
      assert.ok(choices.buttons.every((b: any) => !b.disabled), "botões habilitados");
      assert.equal(byId("seq-round-result").hidden, false);
      assert.match(byId("seq-round-result").innerHTML, /Tente de novo/);
      assert.equal(location.href, "inicio");
    });
  }
});
