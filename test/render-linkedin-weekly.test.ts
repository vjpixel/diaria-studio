/**
 * test/render-linkedin-weekly.test.ts (#5536)
 *
 * Cobre a cópia mecânica da imagem de capa (`04-d1-2x1.jpg`, da edição de
 * origem da manchete #1) que `render-linkedin-weekly.ts` passou a fazer no
 * Passo 7 da skill — antes do #5536 nenhum passo produzia essa imagem
 * (copiada manualmente 2x, ciclos 26w32/26w33, fora de qualquer script).
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as renderMain, resolveCoverImageSourcePath, COVER_IMAGE_FILENAME, DEFAULT_OPENING, DEFAULT_CLOSING } from "../scripts/render-linkedin-weekly.ts";

const originalArgv = process.argv;
after(() => {
  process.argv = originalArgv;
});

function mkTmpRoot(): string {
  return mkdtempSync(join(tmpdir(), "render-linkedin-weekly-test-"));
}

function writeSelection(root: string, cycle: string, headlineOneEditionDate: string, destaqueN?: number): void {
  const dir = join(root, "data/weekly", cycle, "_internal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "ln-selection.json"),
    JSON.stringify(
      {
        cycle,
        headlines: [
          { title: "Manchete 1", body: "Corpo 1", why: "", editionDate: headlineOneEditionDate, ...(destaqueN ? { destaqueN } : {}) },
          { title: "Manchete 2", body: "Corpo 2", why: "", editionDate: "260811" },
        ],
        useMelhor: null,
        weeklyEditions: [],
      },
      null,
      2,
    ),
    "utf8",
  );
}

function runRender(root: string, cycle: string): void {
  process.argv = [
    "node",
    "render-linkedin-weekly.ts",
    "--cycle",
    cycle,
    "--opening",
    "Abertura de teste.",
    "--closing",
    "Fecho de teste.",
  ];
  renderMain(root);
}

describe("render-linkedin-weekly.ts — imagem de capa (#5536)", () => {
  it("copia 04-d1-2x1.jpg da edição de origem da manchete #1 quando o arquivo existe", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w34", "260810");
      const editionDir = join(root, "data/editions/260810");
      mkdirSync(editionDir, { recursive: true });
      writeFileSync(join(editionDir, COVER_IMAGE_FILENAME), Buffer.from("fake-jpg-bytes"));

      runRender(root, "26w34");

      const expectedCoverPath = join(root, "data/weekly/26w34", COVER_IMAGE_FILENAME);
      assert.ok(existsSync(expectedCoverPath), "esperava a imagem de capa copiada pra data/weekly/{cycle}/");
      assert.equal(readFileSync(expectedCoverPath, "utf8"), "fake-jpg-bytes");

      const meta = JSON.parse(readFileSync(join(root, "data/weekly/26w34/ln-26w34.json"), "utf8"));
      assert.equal(meta.coverImagePath, expectedCoverPath);
      assert.ok(!meta.warnings.some((w: string) => w.includes("#5536")), "não deveria haver warning de capa ausente");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fail-soft: edição de origem sem 04-d1-2x1.jpg — não trava o render, warning explícito (#5536)", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w35", "260810");
      // Edição existe mas sem a imagem (arquivada / nunca gerada).
      mkdirSync(join(root, "data/editions/260810"), { recursive: true });

      runRender(root, "26w35");

      const expectedCoverPath = join(root, "data/weekly/26w35", COVER_IMAGE_FILENAME);
      assert.ok(!existsSync(expectedCoverPath), "não deveria ter copiado nada — fonte ausente");
      assert.ok(existsSync(join(root, "data/weekly/26w35/ln-26w35.html")), "o render do artigo não deve travar por causa da capa");

      const meta = JSON.parse(readFileSync(join(root, "data/weekly/26w35/ln-26w35.json"), "utf8"));
      assert.equal(meta.coverImagePath, null);
      assert.ok(
        meta.warnings.some((w: string) => w.includes("#5536") && w.includes("não encontrada")),
        "esperava warning explícito de capa ausente",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("sem manchetes na seleção — não tenta copiar capa, não lança", () => {
    const root = mkTmpRoot();
    try {
      const dir = join(root, "data/weekly/26w36/_internal");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "ln-selection.json"),
        JSON.stringify({ cycle: "26w36", headlines: [], useMelhor: null, weeklyEditions: [] }, null, 2),
        "utf8",
      );

      runRender(root, "26w36");

      const meta = JSON.parse(readFileSync(join(root, "data/weekly/26w36/ln-26w36.json"), "utf8"));
      assert.equal(meta.coverImagePath, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("render-linkedin-weekly.ts — abertura/fecho padrão sem pergunta (#8025)", () => {
  it("--opening/--closing omitidos caem no texto padrão, com banner no stdout", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w40", "260810");
      process.argv = ["node", "render-linkedin-weekly.ts", "--cycle", "26w40"];
      renderMain(root);

      const html = readFileSync(join(root, "data/weekly/26w40/ln-26w40.html"), "utf8");
      // Checa trechos do opening padrão (a menção "diar.ia.br" sai em texto
      // puro desde o #15085).
      assert.match(html, /5 minutos por dia para se manter atualizado e usar melhor as IAs\./);
      assert.match(html, /Você viu a semana inteira espremida em três matérias\./);
      assert.match(html, /Desde o ano passado, escrevo a .*diar\.ia\.br.*, newsletter de IA/s);
      assert.match(html, /mais renderam cliques na semana\./);
      assert.ok(!/matérias\. Na edição diária[^<]*Assine grátis\.<\/p>/.test(html), "fecho padrão não termina mais em 'Assine grátis.'");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("#11776: abertura padrão em 2 parágrafos, sem 'Assine grátis.' e CTA 'Assinar a edição diária grátis'", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w45", "260810");
      process.argv = ["node", "render-linkedin-weekly.ts", "--cycle", "26w45"];
      renderMain(root);

      const html = readFileSync(join(root, "data/weekly/26w45/ln-26w45.html"), "utf8");
      // 1. Dois parágrafos: o 1º fecha em "usar melhor as IAs.", o 2º abre em "Aqui no LinkedIn".
      assert.match(html, /usar melhor as IAs\.<\/p>\n<p>Aqui no LinkedIn, trago toda segunda/);
      // #13819: fixture sem edição listada no fim — a frase sobre as edições sai junto com a seção.
      assert.match(html, /<p>Aqui no LinkedIn, trago toda segunda os três destaques que mais renderam cliques na semana\.<\/p>/);
      // 2. "Assine grátis." sumiu do texto da abertura.
      assert.ok(!DEFAULT_OPENING.includes("Assine grátis"), "DEFAULT_OPENING não termina mais em 'Assine grátis.'");
      assert.ok(!html.includes("fim do post. Assine grátis."), "abertura renderizada sem 'Assine grátis.'");
      // 3. CTA da abertura com o rótulo novo, UTM cta-abertura preservado.
      assert.match(html, /<p><a href="[^"]*utm_content=cta-abertura">Assinar a edição diária grátis<\/a><\/p>/);
      // #15085: a menção ao wordmark sai em texto puro, sem link para a página.
      assert.match(html, /escrevo a diar\.ia\.br, newsletter de IA/);
      assert.ok(!/linkedin\.com\/company\/diar\.ia\.br/.test(html), "menção da abertura não é mais link (#15085)");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("--opening/--closing explícitos continuam sobrescrevendo o default", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w41", "260810");
      process.argv = ["node", "render-linkedin-weekly.ts", "--cycle", "26w41", "--opening", "Abertura customizada.", "--closing", "Fecho customizado."];
      renderMain(root);

      const html = readFileSync(join(root, "data/weekly/26w41/ln-26w41.html"), "utf8");
      assert.match(html, /Abertura customizada\./);
      assert.match(html, /Fecho customizado\./);
      assert.ok(!html.includes(DEFAULT_OPENING.slice(0, 30)), "não deveria conter o default quando override foi passado");
      assert.ok(!html.includes(DEFAULT_CLOSING), "não deveria conter o default quando override foi passado");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("DEFAULT_OPENING/DEFAULT_CLOSING não geram warning de 'ausente/vazio' (são sempre não-vazios)", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w42", "260810");
      process.argv = ["node", "render-linkedin-weekly.ts", "--cycle", "26w42"];
      renderMain(root);

      const meta = JSON.parse(readFileSync(join(root, "data/weekly/26w42/ln-26w42.json"), "utf8"));
      assert.ok(!(meta.warnings as string[]).some((w) => /ausente\/vazi[ao]/i.test(w)), JSON.stringify(meta.warnings));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("render-linkedin-weekly.ts — capa segue o destaque da manchete #1 (#13823)", () => {
  for (const n of [2, 3]) {
    it(`manchete #1 vinda do D${n}: copia 04-d${n}-2x1.jpg, não a do D1`, () => {
      const root = mkTmpRoot();
      try {
        const cycle = `26w4${n}`;
        writeSelection(root, cycle, "261116", n);
        const editionDir = join(root, "data/editions/261116");
        mkdirSync(editionDir, { recursive: true });
        writeFileSync(join(editionDir, "04-d1-2x1.jpg"), "d1");
        writeFileSync(join(editionDir, `04-d${n}-2x1.jpg`), `d${n}`);

        runRender(root, cycle);

        const cover = join(root, "data/weekly", cycle, COVER_IMAGE_FILENAME);
        assert.equal(readFileSync(cover, "utf8"), `d${n}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("imagem do D2 ausente: sem capa e warning nomeando 04-d2-2x1.jpg (sem cair no D1)", () => {
    const root = mkTmpRoot();
    try {
      writeSelection(root, "26w47", "261116", 2);
      const editionDir = join(root, "data/editions/261116");
      mkdirSync(editionDir, { recursive: true });
      writeFileSync(join(editionDir, "04-d1-2x1.jpg"), "d1");

      runRender(root, "26w47");

      assert.ok(!existsSync(join(root, "data/weekly/26w47", COVER_IMAGE_FILENAME)));
      const meta = JSON.parse(readFileSync(join(root, "data/weekly/26w47/ln-26w47.json"), "utf8"));
      assert.equal(meta.coverImagePath, null);
      assert.ok(meta.warnings.some((w: string) => w.includes("#5536") && w.includes("04-d2-2x1.jpg")));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("resolveCoverImageSourcePath", () => {
  it("retorna o path quando a imagem existe (layout flat de edição)", () => {
    const root = mkTmpRoot();
    try {
      const editionsRootDir = join(root, "data/editions");
      mkdirSync(join(editionsRootDir, "260810"), { recursive: true });
      writeFileSync(join(editionsRootDir, "260810", COVER_IMAGE_FILENAME), "x");
      const resolved = resolveCoverImageSourcePath(editionsRootDir, "260810");
      assert.equal(resolved, join(editionsRootDir, "260810", COVER_IMAGE_FILENAME));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retorna null quando a edição/imagem não existe", () => {
    const root = mkTmpRoot();
    try {
      const editionsRootDir = join(root, "data/editions");
      const resolved = resolveCoverImageSourcePath(editionsRootDir, "260810");
      assert.equal(resolved, null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
