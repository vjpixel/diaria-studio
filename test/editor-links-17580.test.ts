import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clusterCategorized } from "../scripts/topic-cluster.ts";
import { collectAutoExtraCandidates } from "../scripts/lib/fact-check-extra-sources.ts";
import { checkEditorLinkFate, resolveEditorLinkFates } from "../scripts/lib/diaria/editor-links.ts";
import { checkSourceNotRead } from "../scripts/lib/diaria/source-readability.ts";
import { swapPoolLink, swapUnreadEditorLinks } from "../scripts/swap-pool-link.ts";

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
      assert.match(checkSourceNotRead(e.dir).map((v) => v.message).join("\n"), /\[enviado pelo editor\] /);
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
      assert.match(fate.reason!, /outro link enviado pelo editor/);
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
