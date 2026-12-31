/**
 * test/build-annual-page-relink-18127.test.ts (#18127)
 *
 * A página web da anual publicava os links da fonte original: só o e-mail
 * passava pelo relink.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, prepareAnnualPages, relinkPushBlockers, renderAnnualPages } from "../scripts/build-annual-page.ts";

describe("build-annual-page — relink pra edição diária", () => {
  it("troca o link da fonte pela edição Kit, com UTM de página", async () => {
    const root = mkdtempSync(join(tmpdir(), "anual-page-18127-"));
    try {
      const annual = join(root, "data/annual/2026-janeiro");
      const beehiiv = join(root, "data/beehiiv-cache/posts");
      const kit = join(root, "data/kit-cache/broadcasts");
      for (const d of [join(annual, "_internal"), beehiiv, kit]) mkdirSync(d, { recursive: true });
      writeFileSync(
        join(annual, "draft.md"),
        ["**INTRO**", "", "Ano.", "", "**TEMA 1 | ENERGIA**", "", "Título", "", "Leia [a matéria](https://exemplo.com/materia-x).", ""].join("\n"),
      );
      writeFileSync(
        join(annual, "_internal/raw-destaques.json"),
        JSON.stringify({ destaques: [{ url: "https://exemplo.com/materia-x", edition: "261105" }] }),
      );
      // Forma do broadcast: https://developers.kit.com/api-reference/broadcasts/list-broadcasts
      // (mesmos campos gravados em data/kit-cache/broadcasts/).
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

      await main(["--slug", "2026-janeiro", "--out", "page.html"], root);

      const html = readFileSync(join(root, "page.html"), "utf8");
      assert.ok(
        html.includes(
          "https://diar.ia.br/p/edicao-x?utm_source=retrospectiva-anual-edicoes&amp;utm_medium=web&amp;utm_campaign=anual-2026-janeiro",
        ),
        html,
      );
      assert.ok(!html.includes("exemplo.com/materia-x"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("renderAnnualPages — completo e trecho passam pelo relink (#18127)", () => {
  const opts = { windowLabel: "2026", tipo: "janeiro" as const, images: {} };
  const draft = [
    "**INTRO**",
    "",
    "Ano.",
    "",
    "**TEMA 1 | ENERGIA**",
    "",
    "Título",
    "",
    `Leia [a matéria](https://exemplo.com/materia-x). ${"Texto do tema um. ".repeat(40)}`,
    "",
    "**TEMA 2 | CHIPS**",
    "",
    "Outro",
    "",
    "Corpo.",
    "",
  ].join("\n");
  const relink = (html: string) => html.replaceAll("https://exemplo.com/materia-x", "https://diar.ia.br/p/edicao-x");

  it("o trecho, aberto sem trava, sai com o link da edição", () => {
    const pages = renderAnnualPages(draft, "2026-janeiro", opts, relink);
    assert.equal(pages.trechoErro, null);
    for (const html of [pages.completo, pages.trecho ?? ""]) {
      assert.ok(html.includes("https://diar.ia.br/p/edicao-x"));
      assert.ok(!html.includes("exemplo.com/materia-x"));
    }
  });

  it("draft sem corte possível devolve só o completo, com o motivo", () => {
    const pages = renderAnnualPages(draft.split("**TEMA 2")[0], "2026-janeiro", opts, relink);
    assert.equal(pages.trecho, null);
    assert.match(pages.trechoErro ?? "", /trecho/);
  });
});

describe("relinkPushBlockers — relink degradado sem exceção recusa o --push (#18127)", () => {
  const ok = { relinked: 3, naoMapeado: 1, semUrlEdicao: 0, edicoesSemUrl: [] as string[] };
  const draft = "Leia [x](https://exemplo.com/x).";

  it("relink saudável não bloqueia", () => {
    assert.deepEqual(relinkPushBlockers(ok, 10, draft), []);
  });

  it("raw-destaques vazio bloqueia", () => {
    assert.equal(relinkPushBlockers(ok, 0, draft).length, 1);
  });

  it("edição sem URL pública bloqueia e é nomeada", () => {
    const r = relinkPushBlockers({ ...ok, semUrlEdicao: 2, edicoesSemUrl: ["261105"] }, 10, draft);
    assert.match(r.join(), /261105/);
  });

  it("relink parcial bloqueia: 3 reescritos, 66 sem mapeamento", () => {
    assert.match(relinkPushBlockers({ ...ok, naoMapeado: 66 }, 60, draft).join(), /66 de 69/);
  });

  it("até 3 sem mapeamento, ou até 10% do total, passa", () => {
    assert.deepEqual(relinkPushBlockers({ ...ok, relinked: 0, naoMapeado: 3 }, 10, draft), []);
    assert.deepEqual(relinkPushBlockers({ ...ok, relinked: 68, naoMapeado: 1 }, 10, draft), []);
    assert.deepEqual(relinkPushBlockers({ ...ok, relinked: 90, naoMapeado: 10 }, 10, draft), []);
    assert.equal(relinkPushBlockers({ ...ok, relinked: 89, naoMapeado: 11 }, 10, draft).length, 1);
  });

  it("um link /p/ no draft conta como resolvido, sem desligar a checagem", () => {
    const comLink = `${draft} [y](https://diar.ia.br/p/y)`;
    assert.match(relinkPushBlockers({ ...ok, relinked: 0, naoMapeado: 4 }, 10, comLink).join(), /4 de 5/);
    const muitos = "[y](https://diar.ia.br/p/y) ".repeat(60);
    assert.deepEqual(relinkPushBlockers({ ...ok, relinked: 0, naoMapeado: 4 }, 10, muitos), []);
  });
});

describe("prepareAnnualPages — o que recusa o --push (#18127, #18133)", () => {
  function comDraft(
    extra: string[],
    raw: unknown,
    run: (blockers: string[], logs: string, html: string) => void,
    page?: { edition: string; state: unknown },
  ): void {
    const root = mkdtempSync(join(tmpdir(), "anual-page-18133-"));
    try {
      const annual = join(root, "data/annual/2026-janeiro");
      for (const d of [join(annual, "_internal"), join(root, "data/beehiiv-cache/posts")]) mkdirSync(d, { recursive: true });
      const temas = [1, 2, 3].flatMap((n) => [`**TEMA ${n} | T${n}**`, "", "Título", "", "Corpo.", ""]);
      writeFileSync(join(annual, "draft.md"), ["**INTRO**", "", "Ano.", "", ...temas, ...extra].join("\n"));
      if (raw !== undefined) writeFileSync(join(annual, "_internal/raw-destaques.json"), JSON.stringify(raw));
      if (page) {
        const dir = join(root, "data/editions", page.edition.slice(0, 4), page.edition, "_internal");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "site-page-published.json"), JSON.stringify(page.state));
      }
      const logs: string[] = [];
      const r = prepareAnnualPages("2026-janeiro", root, (m) => logs.push(m));
      assert.ok(r);
      run(r.blockers, logs.join("\n"), r.pages.completo);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const raw = { destaques: [{ url: "https://exemplo.com/x", edition: "261105" }] };

  it("draft íntegro não bloqueia", () => {
    comDraft([], raw, (blockers) => assert.deepEqual(blockers, []));
  });

  it("seção desconhecida bloqueia e é nomeada no log", () => {
    comDraft(["**BASTIDORES**", "", "Sumiria do HTML.", ""], raw, (blockers, logs) => {
      assert.match(blockers.join(), /lint reprovado/);
      assert.match(logs, /BASTIDORES/);
    });
  });

  it("seção proibida bloqueia", () => {
    comDraft(["**RADAR**", "", "Item.", ""], raw, (blockers) => assert.match(blockers.join(), /lint reprovado/));
  });

  it("sem raw-destaques.json bloqueia", () => {
    comDraft([], undefined, (blockers) => assert.match(blockers.join(), /relink pulado/));
  });

  it("relink parcial bloqueia e os links sem mapa saem por URL no log", () => {
    const links = [1, 2, 3, 4].map((n) => `[m${n}](https://exemplo.com/sem-mapa-${n})`).join(" ");
    comDraft(["**PARA ENCERRAR**", "", links, ""], raw, (blockers, logs) => {
      assert.match(blockers.join(), /4 de 4/);
      assert.match(logs, /https:\/\/exemplo\.com\/sem-mapa-4/);
    });
  });

  it("edição fora do cache resolve pelo registro da página publicada", () => {
    const registro = { published: true, merged: true, slug: "edicao-260827" };
    comDraft(
      ["**PARA ENCERRAR**", "", "Ver [x](https://exemplo.com/x).", ""],
      { destaques: [{ url: "https://exemplo.com/x", edition: "260827" }] },
      (blockers, logs, html) => {
        assert.deepEqual(blockers, []);
        assert.ok(html.includes("https://diar.ia.br/p/edicao-260827?"), logs);
      },
      { edition: "260827", state: registro },
    );
  });

  it("destaque de edição sem URL pública bloqueia", () => {
    comDraft(["**PARA ENCERRAR**", "", "Ver [x](https://exemplo.com/x).", ""], raw, (blockers) =>
      assert.match(blockers.join(), /261105/),
    );
  });
});
