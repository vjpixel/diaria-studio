/**
 * #16174: a troca automática deduzia o box do HTML no ar pelo draft. Com um box
 * intermediário no draft (troca para B falhou enquanto o editor salvava) e a
 * agenda já em C, a imagem/link do box A contava como perda e o preview
 * reprovava para sempre. Agora o preview grava o box que renderizou.
 *
 * Só diretório temporário e dublês de rede; nada sobe e nada toca `data/`.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractProdutoBoxText, PRODUTO_BOX_RECORD, PRODUTO_BOX_RENDERED } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { previousHtmlRegressions } from "../scripts/lib/mensal/monthly-preview-strict.ts";
import { runMonthlyPreview, type PreviewDeps } from "../scripts/monthly-preview-cloudflare.ts";
import { refreshStaleProdutoBox, type RenderPreviewContext, type RenderPreviewResult } from "../scripts/monthly-produto-box.ts";

const CYCLE = "2611-12";
const snippet = (text: string, url: string) => `<!--\nexpires: 2026-12-31\n-->\n\n**DIVULGAÇÃO**\n\n${text}\n\n→ [Quero](${url})\n`;
const A = snippet("Box A, a aula", "https://diar.ia.br/p/aula");
const B = snippet("Box B, o curso", "https://pay.example.com/b");
const C = snippet("Box C, o assistente", "https://pay.example.com/c");
const config = (name: string) => ({ monthly_produto_box: { snippet: name } });
const draftWith = (box: string) =>
  `**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n${box.replace(/<!--[\s\S]*?-->\s*/, "")}\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n`;
const toyHtml = (draft: string) =>
  `<html>${[...draft.matchAll(/\]\((https?:[^)]+)\)/g)].map((m) => `<a href="${m[1]}">x</a>`).join("")}<pre>${draft}</pre></html>`;

const deps: PreviewDeps = {
  uploadEia: async () => ({}),
  uploadDestaques: async () => ({}),
  uploadLivros: async () => undefined,
  fetchPrevResultLine: async () => null,
  relink: (html) => ({ html, relinked: 0, servico: 0, naoMapeado: 0, campaign: "c", log: [], skipped: [], beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0, semUrlEdicao: 0, edicoesSemUrl: [], ambiguous: [], resolverNotes: [] }),
};

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

async function preview(root: string, dir: string, dryRun = false) {
  const orig = console.error;
  console.error = () => {};
  try {
    return await runMonthlyPreview({ cycle: CYCLE, monthlyDir: dir, root, dryRun, deps });
  } finally {
    console.error = orig;
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), "box-render-16174-"));
  roots.push(root);
  const dir = join(root, "data", "monthly", CYCLE);
  const internal = join(dir, "_internal");
  mkdirSync(internal, { recursive: true });
  mkdirSync(join(root, "data", "snippets"), { recursive: true });
  for (const [name, text] of [["a.md", A], ["b.md", B], ["c.md", C]]) writeFileSync(join(root, "data", "snippets", name), text);
  writeFileSync(join(internal, PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "a.md", expires: "2026-12-31" }));
  writeFileSync(join(dir, "draft.md"), draftWith(A));
  return { root, dir, internal, html: join(internal, "cloudflare-preview.html"), rendered: join(internal, PRODUTO_BOX_RENDERED) };
}

/** O que o filho estrito faz: compara com o HTML no ar e, se passar, grava HTML e box. */
function strictRender(s: ReturnType<typeof setup>) {
  return (_cycle: string, ctx?: RenderPreviewContext): RenderPreviewResult => {
    const draft = readFileSync(join(s.dir, "draft.md"), "utf8");
    const next = toyHtml(draft);
    const boxes = ctx?.previousBox ? { previousBox: ctx.previousBox, nextBox: extractProdutoBoxText(draft) } : undefined;
    const problems = previousHtmlRegressions(readFileSync(s.html, "utf8"), next, boxes);
    if (problems.length) return { ok: false, detail: problems.join("; ") };
    writeFileSync(s.html, next);
    writeFileSync(s.rendered, JSON.stringify({ body: extractProdutoBoxText(draft) }));
    return { ok: true, detail: "ok" };
  };
}

describe("#16174 o box descontado é o do último render aprovado", () => {
  it("o preview grava o box que renderizou; dry-run não grava", async () => {
    const s = setup();
    await preview(s.root, s.dir, true);
    assert.equal(existsSync(s.rendered), false);
    assert.equal((await preview(s.root, s.dir)).ok, true);
    assert.equal(JSON.parse(readFileSync(s.rendered, "utf8")).body, extractProdutoBoxText(draftWith(A)));
  });

  it("troca para B falha com o editor salvando o draft, a agenda passa a C: C entra no ar", async () => {
    const s = setup();
    await preview(s.root, s.dir);
    const first = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: s.root,
      config: config("b.md"),
      renderPreview: () => {
        writeFileSync(join(s.dir, "draft.md"), readFileSync(join(s.dir, "draft.md"), "utf8") + "\nedicao do editor\n");
        return { ok: false, detail: "KV fora" };
      },
    });
    assert.equal(first.status, "failed", first.message ?? "");
    assert.match(readFileSync(join(s.dir, "draft.md"), "utf8"), /Box B/);
    assert.match(readFileSync(s.html, "utf8"), /Box A/);

    const second = refreshStaleProdutoBox(CYCLE, "2026-12-20", { rootDir: s.root, config: config("c.md"), renderPreview: strictRender(s) });
    assert.equal(second.status, "refreshed", second.message ?? "");
    const live = readFileSync(s.html, "utf8");
    assert.match(live, /Box C/);
    assert.doesNotMatch(live, /Box A|Box B/);
    assert.match(readFileSync(s.rendered, "utf8"), /Box C/);
  });

  it("render que grava o registro e falha depois: o registro volta junto com o HTML", async () => {
    const s = setup();
    await preview(s.root, s.dir);
    const before = readFileSync(s.rendered, "utf8");
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: s.root,
      config: config("b.md"),
      renderPreview: () => {
        writeFileSync(s.rendered, JSON.stringify({ body: "outro" }));
        return { ok: false, detail: "morto no meio" };
      },
    });
    assert.equal(r.status, "failed");
    assert.equal(readFileSync(s.rendered, "utf8"), before);
  });

  it("ciclo antigo sem o registro: deduz pelo draft, como antes", () => {
    const s = setup();
    writeFileSync(s.html, toyHtml(draftWith(A)));
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: s.root, config: config("b.md"), renderPreview: strictRender(s) });
    assert.equal(r.status, "refreshed", r.message ?? "");
    assert.match(readFileSync(s.html, "utf8"), /Box B/);
  });
});
