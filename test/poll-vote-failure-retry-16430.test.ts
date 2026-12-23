/**
 * #16430: com o limite por IP em /vote, uma resposta 429 (ou 5xx, ou falha de
 * rede) não pode deixar a edição marcada como votada nem sumir com o form.
 * Roda os scripts inline de /jogar (par único e sequência) e /embed num DOM
 * mínimo, sem jsdom.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
function runPage(html: string, marker: string, voteResponse: () => Promise<unknown>, msg?: string) {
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
  const cookieWrites: string[] = [];
  const doc = {
    get cookie() {
      return cookieWrites.at(-1)?.split(";")[0] ?? "";
    },
    set cookie(v: string) {
      cookieWrites.push(v);
    },
    getElementById: byId,
  };
  class Parser {
    parseFromString() {
      const msgEl = msg === undefined ? null : { textContent: msg, innerHTML: msg };
      return { querySelector: (sel: string) => (sel === ".msg" ? msgEl : null), querySelectorAll: () => [] };
    }
  }
  class Img {
    src = "";
  }
  const quiet = { error: () => {}, log: () => {}, warn: () => {} };
  new Function("window", "document", "fetch", "DOMParser", "Image", "console", js)(
    win, doc, fetchStub, Parser, Img, quiet,
  );
  return { byId, store, location, cookieWrites };
}

const flush = () => new Promise((r) => setTimeout(r, 10));
const FAILURES: Array<[string, () => Promise<unknown>]> = [
  ["429", async () => ({ ok: false, status: 429, text: async () => "limite" })],
  ["503", async () => ({ ok: false, status: 503, text: async () => "erro" })],
  ["rede", () => Promise.reject(new Error("offline"))],
];

/** #16497: texto novo; link pro /vote só na falha de rede. */
function assertFailMessage(out: string, label: string, newTab: boolean) {
  assert.match(out, /Não deu pra confirmar seu voto agora\. Tente de novo em um minuto\./);
  assert.doesNotMatch(out, /[→←—]/);
  if (label !== "rede") {
    assert.doesNotMatch(out, /<a /);
    return;
  }
  const link = out.match(/<a href="(\/vote\?[^"]*)"([^>]*)>vote por aqui<\/a>/);
  assert.ok(link, "link pro voteUrl");
  assert.match(link[1], /choice=A/);
  assert.equal(link[2], newTab ? ' target="_blank" rel="noopener"' : "");
}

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
        assertFailMessage(byId(`${page.prefix}-result-slot`).innerHTML, label, page.prefix === "embed");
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
      assertFailMessage(byId("seq-round-result").innerHTML, label, false);
      assert.equal(location.href, "inicio");
    });
  }
});

describe("/jogar sequência: já votou depois de falha aparece na tela (#16497)", () => {
  const VOTED = "Você já votou na edição de 1 de julho (escolha: A).";
  const ok = async () => ({ ok: true, status: 200, text: async () => "<p></p>" });
  const offline = () => Promise.reject(new Error("offline"));
  const e503 = async () => ({ ok: false, status: 503, text: async () => "erro" });

  async function play(responses: Array<() => Promise<unknown>>, clicks: number) {
    let n = 0;
    const page = runPage(
      renderJogarSequencePageHtml(["260701", "260702"]),
      "seq-round-result",
      () => (responses[n++] ?? ok)(),
      VOTED,
    );
    await flush();
    const click = new Event("click");
    Object.defineProperty(click, "target", { value: { closest: () => ({ getAttribute: () => "A" }) } });
    for (let i = 0; i < clicks; i++) {
      page.byId("seq-choices").dispatchEvent(click);
      await flush();
    }
    return page;
  }

  for (const [name, responses, clicks] of [
    ["clique anterior sem rede", [offline, offline, ok], 2],
    ["clique anterior com 429", [async () => ({ ok: false, status: 429, text: async () => "" }), ok], 2],
    ["retry interno após queda de rede", [offline, ok], 1],
    ["retry interno após 503", [e503, ok], 1],
  ] as const) {
    it(name, async () => {
      const { byId, cookieWrites } = await play([...responses], clicks);
      const out = byId("seq-round-result").innerHTML;
      assert.equal(byId("seq-round-result").hidden, false);
      assert.match(out, /Você já votou/);
      assert.match(out, /Próxima rodada/);
      assert.equal(byId("seq-progress").textContent, "Par 1 de 2", "não pulou");
      assert.equal(cookieWrites.filter((c) => c.startsWith("eia_web_rounds_played=")).length, 1, "rodada contada 1 vez");
    });
  }

  it("sem falha antes, segue pulando a rodada", async () => {
    const { byId } = await play([ok], 1);
    assert.equal(byId("seq-progress").textContent, "Par 2 de 2");
    assert.doesNotMatch(byId("seq-round-result").innerHTML, /Você já votou/);
  });

  it("o prefixo lido pelo script é o que o /vote emite", () => {
    const src = readFileSync(new URL("../workers/poll/src/vote.ts", import.meta.url), "utf8");
    assert.ok(src.includes("const jaVotouMsg = `Você já votou"));
  });
});

describe("scripts inline de /jogar e /embed passam no node --check (#16497)", () => {
  const pages: Array<[string, string]> = [
    ["/jogar par único", renderJogarPageHtml({ edition: "260701", revealed: true })],
    ["/jogar sequência", renderJogarSequencePageHtml(["260701", "260702"])],
    ["/embed", renderEmbedPageHtml({ edition: "260701", revealed: true, partnerSlug: "embed" })],
  ];
  for (const [name, html] of pages) {
    it(name, () => {
      const dir = mkdtempSync(join(tmpdir(), "eia-script-check-"));
      try {
        const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
        assert.ok(scripts.length > 0);
        scripts.forEach((js, i) => {
          const file = join(dir, `s${i}.js`);
          writeFileSync(file, js);
          const run = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
          assert.equal(run.status, 0, run.stderr);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
