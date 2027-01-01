/**
 * test/annual-links-na-fonte-18179.test.ts (#18179)
 *
 * O relink trocava o link de um ensaio pela edição que o resumia com outro
 * número. `links-na-fonte.json` deixa a URL na fonte, na página e no e-mail.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as buildPage, prepareAnnualPages, relinkPushBlockers } from "../scripts/build-annual-page.ts";
import { main as publishKit } from "../scripts/publish-annual-kit.ts";
import { inlineMarkdown } from "../scripts/lib/anual/annual-render.ts";
import { linksNaFonteForaDoDraft, loadLinksNaFonte, relinkAnnualEditionHtml } from "../scripts/lib/anual/annual-relink.ts";

const FONTE = "https://www.exemplo.com/ensaio/?utm_source=x";
const OUTRA = "https://exemplo.com/outra";
const SLUG = "2026-janeiro";

const draft = [
  "**ASSUNTO (3 OPÇÕES)**", "1. Um ano de IA", "2. Outro", "3. Mais um", "",
  "**PREVIEW**", "", "Período.", "",
  "**INTRO**", "", "Ano.", "",
  ...[1, 2, 3].flatMap((n) => [
    `**TEMA ${n} | TEMA**`, "", `Título ${n}`, "",
    n === 1 ? `Leia [o ensaio](${FONTE}) e [a matéria](${OUTRA}).` : "Corpo.", "",
  ]),
  "**PREVISÕES**", "", "Saem do período.", "",
  "**PARA ENCERRAR**", "", "Até a próxima.", "",
].join("\n");

/** Raiz temporária com draft, destaques e um broadcast Kit; `lista` é o conteúdo cru do arquivo. */
async function comRaiz(lista: string | null, fn: (root: string, log: () => string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "anual-18179-"));
  const internal = join(root, "data/annual", SLUG, "_internal");
  const kit = join(root, "data/kit-cache/broadcasts");
  for (const d of [internal, kit, join(root, "data/beehiiv-cache/posts")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(root, "platform.config.json"), "{}");
  writeFileSync(join(internal, "..", "draft.md"), draft);
  writeFileSync(
    join(internal, "raw-destaques.json"),
    JSON.stringify({ destaques: [{ url: FONTE, edition: "261105" }, { url: OUTRA, edition: "261105" }] }),
  );
  // Forma do broadcast: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
  writeFileSync(
    join(kit, "1.json"),
    JSON.stringify({
      id: 1,
      subject: "Edição",
      status: "completed",
      public: true,
      public_url: "https://diariabr.kit.com/posts/edicao-x",
      published_at: "2026-11-05T09:00:00Z",
    }),
  );
  if (lista !== null) writeFileSync(join(internal, "links-na-fonte.json"), lista);

  const realWrite = process.stderr.write.bind(process.stderr);
  let log = "";
  process.stderr.write = ((c: string) => ((log += c), true)) as typeof process.stderr.write;
  try {
    await fn(root, () => log);
  } finally {
    process.stderr.write = realWrite;
    process.exitCode = 0;
    rmSync(root, { recursive: true, force: true });
  }
}

// Mesma URL sem `www.`, barra e utm: a normalização é a do relink.
const LISTA = JSON.stringify(["https://exemplo.com/ensaio", "https://exemplo.com/nao-citada"]);

describe("página (build-annual-page)", () => {
  it("URL listada fica na fonte, sai no log e a ausente do draft avisa", async () => {
    await comRaiz(LISTA, async (root, log) => {
      await buildPage(["--slug", SLUG, "--out", "page.html"], root);
      const html = readFileSync(join(root, "page.html"), "utf8");
      assert.ok(html.includes(`href="${FONTE}"`), html);
      assert.ok(!html.includes(`href="${OUTRA}"`));
      assert.ok(html.includes("https://diar.ia.br/p/edicao-x"));
      assert.match(log(), /1 link\(s\) mantido\(s\) na fonte \(links-na-fonte\.json\): .*ensaio/);
      assert.match(log(), /nao-citada não aparece no draft\.md/);
      assert.doesNotMatch(log(), /links sem mapeamento/);
    });
  });

  it("sem o arquivo, o link é trocado como antes", async () => {
    await comRaiz(null, async (root) => {
      await buildPage(["--slug", SLUG, "--out", "page.html"], root);
      assert.ok(!readFileSync(join(root, "page.html"), "utf8").includes("exemplo.com/ensaio"));
    });
  });

  it("arquivo malformado vira motivo de recusa do --push", async () => {
    await comRaiz('{"urls": []}', async (root, log) => {
      const r = prepareAnnualPages(SLUG, root, (m) => process.stderr.write(`${m}\n`));
      assert.ok(r?.blockers.includes("links-na-fonte.json malformado"), String(r?.blockers));
      assert.match(log(), /deve ser um array de URLs/);
    });
  });
});

describe("e-mail (publish-annual-kit)", () => {
  const preview = (root: string) => join(root, "data/annual", SLUG, "_internal/04-preview.html");

  it("URL listada fica na fonte", async () => {
    await comRaiz(LISTA, async (root, log) => {
      await publishKit(["--slug", SLUG, "--dry-run"], root);
      const html = readFileSync(preview(root), "utf8");
      assert.ok(html.includes(`href="${FONTE}"`), log());
      assert.ok(!html.includes(`href="${OUTRA}"`), log());
      assert.match(log(), /mantido\(s\) na fonte/);
    });
  });

  it("malformado recusa fora do dry-run, antes de chamar o Kit", async () => {
    // Slug de aniversário: a página de janeiro já é recusada antes (#18171).
    await comRaiz(null, async (root, log) => {
      const annual = join(root, "data/annual/2026-aniversario");
      mkdirSync(join(annual, "_internal"), { recursive: true });
      writeFileSync(
        join(annual, "draft.md"),
        draft.replace("**TEMA 1 |", "**ANIVERSÁRIO**\n\nUm ano.\n\n**TEMA 1 |"),
      );
      writeFileSync(join(annual, "_internal/links-na-fonte.json"), "[");
      const realFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (async () => (calls++, new Response("{}", { status: 401 }))) as typeof fetch;
      try {
        await publishKit(["--slug", "2026-aniversario"], root);
        assert.equal(process.exitCode, 1, log());
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(calls, 0);
      assert.match(log(), /não é JSON válido/);
      assert.ok(!existsSync(join(annual, "_internal/05-published.json")));
    });
  });
});

describe("#18188: URL listada e ausente do draft recusa", () => {
  it("página: vira motivo de recusa do --push; lista certa não vira", async () => {
    await comRaiz(LISTA, async (root) => {
      const r = prepareAnnualPages(SLUG, root, () => {});
      assert.ok(r?.blockers.includes("links-na-fonte.json com 1 URL(s) ausente(s) do draft.md"), String(r?.blockers));
    });
    await comRaiz(JSON.stringify([FONTE]), async (root) => {
      const r = prepareAnnualPages(SLUG, root, () => {});
      assert.ok(!r?.blockers.some((b) => b.startsWith("links-na-fonte")), String(r?.blockers));
    });
  });

  it("e-mail: recusa fora do dry-run, antes de chamar o Kit", async () => {
    await comRaiz(null, async (root, log) => {
      const annual = join(root, "data/annual/2026-aniversario");
      mkdirSync(join(annual, "_internal"), { recursive: true });
      writeFileSync(join(annual, "draft.md"), draft.replace("**TEMA 1 |", "**ANIVERSÁRIO**\n\nUm ano.\n\n**TEMA 1 |"));
      writeFileSync(join(annual, "_internal/links-na-fonte.json"), LISTA);
      const realFetch = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (async () => (calls++, new Response("{}", { status: 401 }))) as typeof fetch;
      try {
        await publishKit(["--slug", "2026-aniversario"], root);
        assert.equal(process.exitCode, 1, log());
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(calls, 0);
      assert.match(log(), /nao-citada não aparece no draft\.md/);
      assert.match(log(), /recusando publicar, nada foi enviado ao Kit/);
      assert.ok(!existsSync(join(annual, "_internal/05-published.json")));
    });
  });

  it("URL com parênteses sai inteira também na página", async () => {
    const url = "https://exemplo.com/wiki/Modelo_(IA)";
    await comRaiz(JSON.stringify([url]), async (root) => {
      writeFileSync(join(root, "data/annual", SLUG, "draft.md"), draft.replace("Corpo.", `[verbete](${url}).`));
      const r = prepareAnnualPages(SLUG, root, () => {});
      assert.ok(r?.pages.completo.includes(`href="${url}"`), r?.pages.completo);
    });
  });

  it("URL com parênteses no draft não é acusada e sai inteira no HTML", () => {
    const url = "https://exemplo.com/wiki/Modelo_(IA)";
    const md = `Ver [o verbete](${url}) (em inglês).`;
    assert.deepEqual(linksNaFonteForaDoDraft([url], md), []);
    assert.deepEqual(linksNaFonteForaDoDraft(["https://exemplo.com/wiki/Modelo_(IX)"], md).length, 1);
    const html = inlineMarkdown(md, "#000");
    assert.ok(html.includes(`href="${url}"`), html);
    assert.ok(html.includes("</a> (em inglês)."), html);
  });
});

describe("#18193: log do que foi mantido e retagueado", () => {
  it("URL listada do nosso domínio entra em mantidos", () => {
    const href = "https://diar.ia.br/p/edicao-x";
    const r = relinkAnnualEditionHtml(`<a href="${href}">x</a>`, [], [], "anual-x", "kit", { linksNaFonte: [href] });
    assert.deepEqual(r.mantidos, [href]);
    assert.deepEqual(r.unmapped, []);
  });

  it("e-mail registra o UTM aplicado a link de edição pronto", async () => {
    await comRaiz(null, async (root, log) => {
      writeFileSync(
        join(root, "data/annual", SLUG, "draft.md"),
        draft.replace("Corpo.", "[edição](https://diar.ia.br/p/pronta)."),
      );
      await publishKit(["--slug", SLUG, "--dry-run"], root);
      assert.match(log(), /UTM do canal aplicado a 1 link\(s\) de edição/);
    });
  });
});

describe("lista, relink e limite de 10%", () => {
  const root = () => mkdtempSync(join(tmpdir(), "anual-18179-lista-"));

  it("ausente é vazia; item que não é URL é erro", () => {
    const dir = root();
    try {
      assert.deepEqual(loadLinksNaFonte(join(dir, "nao-existe.json")), []);
      writeFileSync(join(dir, "l.json"), '["exemplo.com/sem-esquema"]');
      assert.throws(() => loadLinksNaFonte(join(dir, "l.json")), /array de URLs/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compara com a normalização do relink", () => {
    assert.deepEqual(linksNaFonteForaDoDraft(["http://exemplo.com/ensaio#p2"], draft), []);
  });

  it("link de edição listado não recebe o UTM do canal", () => {
    const href = "https://diar.ia.br/p/edicao-x?utm_source=outro";
    const r = relinkAnnualEditionHtml(`<a href="${href}">x</a>`, [], [], "anual-x", "kit", { linksNaFonte: [href] });
    assert.ok(r.html.includes(href));
    assert.equal(r.retagged, 0);
  });

  it("mantido conta como resolvido no limite", () => {
    const r = { relinked: 0, naoMapeado: 4, semUrlEdicao: 0, edicoesSemUrl: [] };
    assert.equal(relinkPushBlockers(r, 1, "").length, 1);
    assert.deepEqual(relinkPushBlockers({ ...r, servico: 36 }, 1, ""), []);
  });
});
