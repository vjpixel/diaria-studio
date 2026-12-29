import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clusterCategorized } from "../scripts/topic-cluster.ts";
import { collectAutoExtraCandidates } from "../scripts/lib/fact-check-extra-sources.ts";
import { checkEditorLinkFate, resolveEditorLinkFates } from "../scripts/lib/diaria/editor-links.ts";
import { checkSourceNotRead } from "../scripts/lib/diaria/source-readability.ts";
import { main, swapPoolLink, swapUnreadEditorLinks } from "../scripts/swap-pool-link.ts";

// #17580 (261229): dois links do editor sobre a mesma história; o ilegível
// vencia o cluster pela ordem e o legível sumia sem aviso.
const BLOCKED = "https://blocked.example.com/device-check";
const OPEN = "https://open.example.org/privacy-concerns";
const OUTSIDE = "https://outside.example.net/coverage";

const editor = (url: string, verdict: string, title: string) => ({
  url,
  title,
  summary: `Resumo de ${title}`,
  flag: "editor_submitted",
  submitted_subject: title,
  submitted_at: "2026-12-28T14:00:00.000Z",
  verify_verdict: verdict,
});
const RAW = [editor(BLOCKED, "uncertain", "Device check disabled"), editor(OPEN, "accessible", "Privacy concerns")];

const page = `<html><body><article><p>${"palavra ".repeat(600)}</p></article></body></html>`;
const fetchImpl = (async (input: string | URL | Request) =>
  String(input).includes("blocked.example.com")
    ? new Response("no", { status: 403 })
    : new Response(page, { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;

function edition(files: Record<string, unknown>, md?: string): { dir: string; done: () => void; read: (f: string) => any } {
  const dir = mkdtempSync(join(tmpdir(), "editor-links-17580-"));
  mkdirSync(join(dir, "_internal"));
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, "_internal", name), JSON.stringify(data));
  if (md !== undefined) writeFileSync(join(dir, "02-reviewed.md"), md);
  return {
    dir,
    done: () => rmSync(dir, { recursive: true, force: true }),
    read: (f) => JSON.parse(readFileSync(join(dir, "_internal", f), "utf8")),
  };
}

const clusters = [{ top_url: BLOCKED, member_urls: [BLOCKED, OPEN] }];
const blockedItem = { ...RAW[0], category: "noticias" };

describe("#17580 — cluster com dois links do editor", () => {
  it("o legível vence e o outro fica em editor_alternates", () => {
    const out = clusterCategorized(
      { lancamento: [], radar: RAW, use_melhor: [], video: [] },
      0.5,
      { lancamento: [], radar: [[0, 1]], use_melhor: [], video: [] },
    );
    assert.equal(out.radar.length, 1);
    assert.equal(out.radar[0].url, OPEN);
    assert.deepEqual((out.radar[0].editor_alternates as Array<{ url: string }>).map((a) => a.url), [BLOCKED]);
  });

  it("destaque: o outro link do editor vira candidato a fonte equivalente", () => {
    const h = { url: BLOCKED, editor_alternates: [{ url: OPEN }] };
    const got = collectAutoExtraCandidates({ highlights: [h] }, [BLOCKED]);
    assert.deepEqual(got.map((c) => c.url), [OPEN]);
  });
});

describe("#17580 — destino de cada link no gate", () => {
  it("entrou, trocado (mesma história) e cortado com motivo", () => {
    const other = editor("https://old.example.com/a", "accessible", "Old story");
    const e = edition(
      {
        "tmp-articles-raw.json": [...RAW, other],
        "tmp-clustered.json": { clusters },
        "tmp-filtered.json": { removed: [{ url: other.url, detail: "published_at antigo" }] },
        "01-approved.json": { radar: [{ ...RAW[1] }] },
        "01-approved-capped.json": { radar: [{ ...RAW[1] }] },
      },
      `**RADAR**\n\n**[Privacy concerns](${OPEN})**\nResumo.\n`,
    );
    try {
      const by = new Map(resolveEditorLinkFates(e.dir).map((f) => [f.url, f]));
      assert.equal(by.get(OPEN)!.status, "entrou");
      assert.equal(by.get(OPEN)!.where, "RADAR");
      assert.equal(by.get(BLOCKED)!.status, "trocado");
      assert.equal(by.get(BLOCKED)!.replaced_by, OPEN);
      assert.equal(by.get(other.url)!.status, "cortado");
      assert.match(by.get(other.url)!.reason!, /janela de data/);
      const [v] = checkEditorLinkFate(e.dir);
      assert.equal(v.severity, "warning");
      for (const u of [OPEN, BLOCKED, other.url]) assert.ok(v.message.includes(u), u);
    } finally {
      e.done();
    }
  });

  it("sem link do editor não gera aviso", () => {
    const e = edition({ "tmp-articles-raw.json": [] }, "");
    try {
      assert.deepEqual(checkEditorLinkFate(e.dir), []);
    } finally {
      e.done();
    }
  });
});

describe("#17580 — source-not-read marca o envio do editor", () => {
  it("item ilegível enviado pelo editor sai identificado", () => {
    const item = { ...RAW[0], source_readable: false, source_unreadable_reason: "403" };
    const e = edition(
      { "tmp-articles-raw.json": RAW, "01-approved.json": { radar: [item] } },
      `**RADAR**\n\n**[Device check disabled](${BLOCKED})**\nResumo.\n`,
    );
    try {
      const msg = checkSourceNotRead(e.dir).map((v) => v.message).join("\n");
      assert.match(msg, /\[enviado pelo editor\] /);
      assert.match(msg, /swap-pool-link\.ts [^`]*--reason-file \{ARQ_MOTIVO\}/);
    } finally {
      e.done();
    }
  });
});

describe("#17580 — swap-pool-link", () => {
  const md = `**RADAR**\n\n**[Device check disabled](${BLOCKED})**\nResumo antigo.\n`;
  const base = () => ({
    "tmp-articles-raw.json": RAW,
    "tmp-clustered.json": { clusters },
    "tmp-categorized.json": { radar: RAW },
    // Caso real: o item estava só no capped.
    "01-approved.json": { highlights: [], radar: [] },
    "01-approved-capped.json": { highlights: [], radar: [blockedItem] },
  });

  it("tenta o outro link do editor antes da fonte de fora e grava os dois approved", async () => {
    const e = edition(base(), md);
    try {
      const r = await swapPoolLink(e.dir, { url: BLOCKED, replacement: OUTSIDE, title: "Título", summary: "Nova descrição." }, { fetchImpl });
      assert.equal(r.to, OPEN);
      assert.equal(r.origin, "editor_link");
      for (const f of ["01-approved.json", "01-approved-capped.json"]) {
        assert.deepEqual(e.read(f).radar.map((i: { url: string }) => i.url), [OPEN], f);
      }
      const out = readFileSync(join(e.dir, "02-reviewed.md"), "utf8");
      assert.ok(out.includes(`**[Título](${OPEN})**\nNova descrição.`), out);
      const fate = resolveEditorLinkFates(e.dir).find((f) => f.url === BLOCKED)!;
      assert.equal(fate.replaced_by, OPEN);
      // #17633: troca manual sem motivo não alega "página não lida".
      assert.equal(fate.reason, "troca manual");
    } finally {
      e.done();
    }
  });

  it("--auto troca o item do editor cujo download falhou", async () => {
    const e = edition(base());
    try {
      mkdirSync(join(e.dir, "_internal", "pool-sources"));
      writeFileSync(
        join(e.dir, "_internal", "pool-sources", "manifest.json"),
        JSON.stringify([{ url: BLOCKED, status: "blocked", erro: "HTTP 403" }]),
      );
      const [r] = await swapUnreadEditorLinks(e.dir, { fetchImpl });
      assert.equal(r.to, OPEN);
      assert.equal(e.read("01-approved-capped.json").radar[0].url, OPEN);
      assert.equal(e.read("editor-link-swaps.json").swaps[0].reason, "página não lida; outro link enviado pelo editor");
      assert.deepEqual(r.next_steps, []);
    } finally {
      e.done();
    }
  });

  it("sem link legível não grava nada; destaque é recusado", async () => {
    const e = edition({ ...base(), "tmp-clustered.json": { clusters: [] } });
    try {
      const r = await swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl });
      assert.equal(r.swapped, false);
      assert.equal(e.read("01-approved-capped.json").radar[0].url, BLOCKED);
      writeFileSync(join(e.dir, "_internal", "01-approved.json"), JSON.stringify({ highlights: [{ url: BLOCKED }] }));
      await assert.rejects(() => swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl }), /destaque/);
    } finally {
      e.done();
    }
  });
});

describe("#17633 — motivo da troca manual e item do 4º post", () => {
  const item = { url: BLOCKED, title: "Guia antigo", summary: "Resumo." };
  const files = () => ({
    "tmp-articles-raw.json": RAW,
    "tmp-clustered.json": { clusters },
    "01-approved.json": { highlights: [], use_melhor: [item] },
    "01-approved-capped.json": { highlights: [], use_melhor: [item] },
    "use-melhor-post.json": { enabled: true, time: "12:00", item },
  });
  const md = `**USE MELHOR**\n\n**[Guia antigo](${BLOCKED})**\nResumo.\n`;

  it("o motivo do editor vai em uma linha para o registro e para o gate", async () => {
    const e = edition(files(), md);
    try {
      await swapPoolLink(e.dir, { url: BLOCKED, reason: "editor pediu\noutra fonte" }, { fetchImpl });
      assert.equal(e.read("editor-link-swaps.json").swaps[0].reason, "troca manual: editor pediu outra fonte");
      const [v] = checkEditorLinkFate(e.dir);
      assert.ok(v.message.includes("Motivo: troca manual: editor pediu outra fonte"), v.message);
      assert.ok(!v.message.includes("página não lida"), v.message);
    } finally {
      e.done();
    }
  });

  it("item do 4º post devolve o comando de refresh e não reescreve o estado", async () => {
    const e = edition(files(), md);
    try {
      const r = await swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl });
      assert.equal(r.next_steps!.length, 1);
      assert.ok(r.next_steps![0].includes(`refresh-use-melhor-post.ts --edition-dir '${e.dir}' --url '${OPEN}'`), r.next_steps![0]);
      assert.equal(e.read("use-melhor-post.json").item.url, BLOCKED);
    } finally {
      e.done();
    }
  });

  it("sem 02-reviewed.md o comando sai sem --url (o refresh o recusaria)", async () => {
    const e = edition(files());
    try {
      const r = await swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl });
      assert.match(r.next_steps![0], /refresh-use-melhor-post\.ts --edition-dir /);
      assert.ok(!r.next_steps![0].includes("--url"), r.next_steps![0]);
    } finally {
      e.done();
    }
  });

  it("CLI: --reason-file grava o motivo; com --auto é recusado sem gravar", async (t) => {
    const e = edition(files(), md);
    const errors = t.mock.method(console, "error", () => {});
    t.mock.method(console, "log", () => {});
    try {
      const reason = join(e.dir, "motivo.txt");
      writeFileSync(reason, "editor pediu outra fonte\n");
      const url = join(e.dir, "url.txt");
      writeFileSync(url, BLOCKED);
      const base = ["--edition-dir", e.dir, "--reason-file", reason];
      assert.equal(await main([...base, "--auto"], { fetchImpl }), 2);
      assert.match(String(errors.mock.calls[0].arguments[0]), /só na troca manual/);
      assert.equal(e.read("01-approved-capped.json").use_melhor[0].url, BLOCKED);
      assert.equal(await main([...base, "--url-file", url], { fetchImpl }), 0);
      assert.equal(e.read("editor-link-swaps.json").swaps[0].reason, "troca manual: editor pediu outra fonte");
    } finally {
      e.done();
    }
  });
});

describe("#17633 — substituto cortado depois da troca", () => {
  const other = "https://third.example.org/story";
  const files = (extra: Record<string, unknown> = {}) => ({
    "tmp-articles-raw.json": RAW,
    "tmp-clustered.json": { clusters },
    "editor-link-swaps.json": { swaps: [{ from: BLOCKED, to: other, reason: "troca manual: outra fonte", at: "x" }] },
    ...extra,
  });
  const md = `**RADAR**\n\n**[Outro item](${OUTSIDE})**\nResumo.\n`;
  const fate = (f: Record<string, unknown>, text?: string) => {
    const e = edition(f, text);
    try {
      return resolveEditorLinkFates(e.dir).find((x) => x.url === BLOCKED)!;
    } finally {
      e.done();
    }
  };
  const base = `trocado por ${other} (troca manual: outra fonte), e o substituto foi depois cortado do texto`;

  it("sem registro do corte, não atribui causa", () => {
    const got = fate(files(), md);
    assert.equal(got.status, "cortado");
    assert.equal(got.reason, base);
  });

  it("com o corte registrado, mostra a causa; teto anterior à troca (item no capped) não vale", () => {
    const caps = { "02-caps-removed.json": { removed: [{ url: other, reason: "radar cheio" }] } };
    assert.equal(fate(files(caps), md).reason, `${base}: teto da seção (radar cheio)`);
    const capped = { ...caps, "01-approved-capped.json": { radar: [{ url: other }] } };
    assert.equal(fate(files(capped), md).reason, base);
  });

  it("sem 02-reviewed.md não fala em corte", () => {
    assert.equal(fate(files()).reason, "troca manual: outra fonte");
  });
});

describe("#17671 — assunto do e-mail só vira título depois da limpeza", () => {
  const files = (submitted_subject: string) => {
    const open = { ...RAW[1], title: "(inbox)", submitted_subject };
    return {
      "tmp-articles-raw.json": [RAW[0], open],
      "tmp-clustered.json": { clusters },
      "01-approved.json": { highlights: [], radar: [] },
      "01-approved-capped.json": { highlights: [], radar: [blockedItem] },
    };
  };

  it("tira os prefixos antes de gravar", async () => {
    const e = edition(files("Fwd: X"));
    try {
      const r = await swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl });
      assert.equal(r.to, OPEN);
      assert.equal(e.read("01-approved-capped.json").radar[0].title, "X");
      assert.equal(e.read("01-approved.json").radar[0].title, "X");
    } finally {
      e.done();
    }
  });

  it("sem texto depois da limpeza, pede --title-file e não grava", async () => {
    const e = edition(files("Fwd:"));
    try {
      await assert.rejects(() => swapPoolLink(e.dir, { url: BLOCKED }, { fetchImpl }), /--title-file/);
      assert.equal(e.read("01-approved-capped.json").radar[0].url, BLOCKED);
    } finally {
      e.done();
    }
  });
});
