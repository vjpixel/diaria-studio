/**
 * test/editor-note-15721.test.ts (#15721)
 *
 * Nota do dia no lugar do texto fixo de abertura: com nota, ela sai uma vez no
 * HTML, com links; sem nota, a edição começa no DESTAQUE 1 e o lint passa.
 * Edição com o texto antigo segue renderizando e passando no lint.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  BOX0_SENTINEL,
  EDITOR_NOTE_MARKER,
  extractContent,
  extractCoverageLine,
  findOrphanBoxWarnings,
  hasCoverageCountOpening,
} from "../scripts/lib/newsletter-parse.ts";
import { renderHTML } from "../scripts/lib/newsletter-render-html.ts";
import { checkCoverageLine } from "../scripts/lib/lint-checks/coverage-line-format.ts";
import { lintIntroCount, replaceIntroClaimedCount } from "../scripts/lib/newsletter-count.ts";
import { insertOrUpdateTituloSubtitulo } from "../scripts/insert-titulo-subtitulo.ts";
import { insertChampionsCallout } from "../scripts/inject-champions-callout.ts";
import {
  main,
  rejectEditorNote,
  removeOpening,
  setEditorNote,
  signEditorNote,
} from "../scripts/set-editor-note.ts";

const TITULO = "TÍTULO\n\nTítulo D1\n\nSUBTÍTULO\n\nTítulo D2 | Título D3\n\n---\n\n";
const CORPO = [1, 2, 3]
  .map(
    (n) =>
      `**DESTAQUE ${n} | 🚀 LANÇAMENTO**\n\n**[Título D${n}](https://example.com/d${n})**\n\nCorpo do destaque ${n}.\n\nPor que isso importa:\n\nMotivo ${n}.\n\n---\n\n`,
  )
  .join("");
const SEM_NOTA = TITULO + CORPO;
const ANTIGA =
  "Olá! Eu sou o [Pixel](https://example.com/pixel), editor desta newsletter.\n\n" +
  "Nesta edição, a IA analisou 80 conteúdos (10 enviados por mim e 70 encontrados automaticamente) e selecionei os 3 mais relevantes.\n\n" +
  "Se este trabalho faz diferença, [considere apoiar o projeto](https://example.com/apoie).";
const COM_ANTIGA = `${TITULO}${ANTIGA}\n\n---\n\n${CORPO}`;
const CONTAGEM = ANTIGA.split("\n\n")[1];
const CAIXA = "**🎉 Parabéns aos campeões.**";
const NOTA = "Testei o [agente novo](https://example.com/agente) ontem e ele errou a conta.";

const count = (s: string, sub: string) => s.split(sub).length - 1;

function withDir<T>(md: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "editor-note-"));
  try {
    writeFileSync(join(dir, "02-reviewed.md"), md);
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const html = (md: string) => withDir(md, (dir) => renderHTML(extractContent(dir)));

describe("nota do dia no HTML (#15721)", () => {
  it("com nota: aparece uma vez, com link, antes do D1, sem vazar o marcador", () => {
    const out = html(setEditorNote(SEM_NOTA, signEditorNote(NOTA)));
    assert.equal(count(out, "errou a conta"), 1);
    assert.match(out, /href="https:\/\/example\.com\/agente[^"]*"/);
    assert.ok(out.indexOf("errou a conta") < out.indexOf("Corpo do destaque 1"));
    assert.equal(count(out, EDITOR_NOTE_MARKER), 0);
  });

  it("sem nota: nenhum bloco de abertura, nem vazio", () => {
    const out = html(SEM_NOTA);
    assert.equal(count(out, "INTRO (coverage)"), 0);
    assert.equal(count(out, "Corpo do destaque 1"), 1);
  });

  it("marcador sem texto não gera bloco vazio", () => {
    assert.equal(count(html(`${TITULO}${EDITOR_NOTE_MARKER}\n\n---\n\n${CORPO}`), "INTRO (coverage)"), 0);
  });

  it("texto antigo segue renderizando", () => {
    assert.equal(count(html(COM_ANTIGA), "considere apoiar o projeto"), 1);
  });

  it("nota não é engolida nem duplicada por callout e box0", () => {
    const md = setEditorNote(
      `${TITULO}**🎉 Parabéns aos campeões do mês.**\n\n---\n\n${BOX0_SENTINEL}\nCaixa de teste: [x](https://example.com/x)\n\n---\n\n${CORPO}`,
      signEditorNote(NOTA),
    );
    const out = html(md);
    assert.equal(count(out, "errou a conta"), 1);
    assert.equal(count(out, "Parabéns aos campeões"), 1);
    assert.equal(count(out, "Caixa de teste"), 1);
    assert.deepEqual(findOrphanBoxWarnings(md), []);
    assert.equal(checkCoverageLine(md).ok, true);
  });

  it("número citado na nota nunca é reescrito", () => {
    const md = setEditorNote(SEM_NOTA, signEditorNote("Das ferramentas que usei, separei os 7 mais relevantes."));
    assert.equal(lintIntroCount(md).ok, true);
    assert.match(html(md), /os 7 mais relevantes/);
  });
});

describe("lints sem a linha de cobertura (#15721)", () => {
  it("passa com nota, sem nota e com o texto antigo", () => {
    assert.equal(checkCoverageLine(setEditorNote(SEM_NOTA, signEditorNote(NOTA))).ok, true);
    assert.equal(checkCoverageLine(SEM_NOTA).ok, true);
    assert.equal(checkCoverageLine(CORPO).ok, true);
    assert.equal(checkCoverageLine(COM_ANTIGA).ok, true);
  });

  it("reprova texto no topo sem o marcador, que sumiria do e-mail", () => {
    const md = `${TITULO}Testei ontem e gostei.\n\n---\n\n${CORPO}`;
    assert.equal(count(html(md), "Testei ontem"), 0, "pré-condição: o render descarta");
    const r = checkCoverageLine(md);
    assert.equal(r.ok, false);
    assert.equal(r.firstLine, "Testei ontem e gostei.");
  });

  it("reprova texto solto antes do marcador, no mesmo bloco", () => {
    assert.equal(checkCoverageLine(`${TITULO}Solto.\n\n${EDITOR_NOTE_MARKER}\nNota.\n\n---\n\n${CORPO}`).ok, false);
  });

  it("frase do corpo não vira abertura nem contagem", () => {
    const md = SEM_NOTA.replace(
      "Corpo do destaque 2.",
      "Para esta edição, o evento mudou.\n\nReunimos os 9 casos citados.",
    );
    assert.equal(extractCoverageLine(md), null);
    assert.equal(hasCoverageCountOpening(md), false);
    assert.equal(lintIntroCount(md).ok, true);
    assert.equal(replaceIntroClaimedCount(md, 3).changed, false);
  });
});

describe("set-editor-note (#15721)", () => {
  it("assina uma vez só", () => {
    assert.equal(signEditorNote("Oi."), "Oi.\n\nPixel");
    assert.equal(signEditorNote("Oi.\n\nPixel"), "Oi.\n\nPixel");
    assert.equal(signEditorNote("Oi. Pixel."), "Oi. Pixel.");
    assert.equal(signEditorNote("Abraço, Pixel!"), "Abraço, Pixel!");
    assert.equal(signEditorNote("Rodei no meu Pixel."), "Rodei no meu Pixel.\n\nPixel");
    assert.equal(signEditorNote("Comprei um GooglePixel"), "Comprei um GooglePixel\n\nPixel");
  });

  it("gravar, trocar e remover voltam ao mesmo arquivo", () => {
    for (const base of [SEM_NOTA, CORPO]) {
      const um = setEditorNote(base, "A.\n\nPixel");
      assert.equal(setEditorNote(um, "A.\n\nPixel"), um, "idempotente");
      const dois = setEditorNote(um, "B.\n\nPixel");
      assert.equal(extractCoverageLine(dois), "B.\n\nPixel");
      assert.equal(count(dois, EDITOR_NOTE_MARKER), 1);
      assert.equal(removeOpening(dois), base);
    }
  });

  it("substitui ou remove o texto antigo", () => {
    assert.equal(removeOpening(COM_ANTIGA), SEM_NOTA);
    assert.equal(setEditorNote(COM_ANTIGA, "A.\n\nPixel"), setEditorNote(SEM_NOTA, "A.\n\nPixel"));
  });

  it("sobrevive ao insert-titulo-subtitulo, com e sem nota", () => {
    const semTitulo = setEditorNote(CORPO, "A.\n\nPixel");
    const { md } = insertOrUpdateTituloSubtitulo(semTitulo, "Título D1", "Título D2", "Título D3");
    assert.equal(extractCoverageLine(md), "A.\n\nPixel");
    assert.equal(checkCoverageLine(md).ok, true);
    const { md: semNota } = insertOrUpdateTituloSubtitulo(CORPO, "Título D1", "Título D2", "Título D3");
    assert.ok(semNota.endsWith(CORPO), "nada do D1 é lido como frontmatter");
  });

  it("recusa o que quebraria o parse ou a regra de copy", () => {
    for (const t of ["  ", "a\n\n---\n\nb", "<!-- x --> a", "**Oi** gente", "DESTAQUE 1 | X", "veja → aqui", "# Oi", "- item", CONTAGEM]) {
      assert.ok(rejectEditorNote(t), JSON.stringify(t));
    }
    assert.equal(rejectEditorNote(NOTA), null);
  });

  it("CLI grava pelo arquivo, preserva CRLF e recusa uso inválido", () => {
    withDir(SEM_NOTA.replace(/\n/g, "\r\n"), (dir) => {
      const nota = join(dir, "nota.txt");
      writeFileSync(nota, NOTA);
      assert.equal(main(["--edition-dir", dir, "--text-file", nota]), 0);
      const saved = readFileSync(join(dir, "02-reviewed.md"), "utf8");
      assert.equal(count(saved, "\n"), count(saved, "\r\n"));
      assert.equal(count(saved, "errou a conta"), 1);
      assert.equal(main(["--edition-dir", dir, "--remove"]), 0);
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), SEM_NOTA.replace(/\n/g, "\r\n"));
      assert.equal(main(["--edition-dir", dir, "--text"]), 2, "flag sem valor");
      assert.equal(main(["--edition-dir", dir, "--text", "a", "--remove"]), 2);
      assert.equal(main(["--edition-dir", dir, "--text", " "]), 1);
    });
  });
});

describe("achados do review da PR #15728", () => {
  it("parágrafo do editor no texto antigo: recusa sem gravar; --force apaga", () => {
    const md = COM_ANTIGA.replace(CONTAGEM, `${CONTAGEM}\n\nAmanhã tem live às 19h.`);
    withDir(md, (dir) => {
      const file = join(dir, "02-reviewed.md");
      for (const modo of [["--text", "A."], ["--remove"]]) {
        assert.equal(main(["--edition-dir", dir, ...modo]), 1);
        assert.equal(readFileSync(file, "utf8"), md);
      }
      assert.equal(main(["--edition-dir", dir, "--remove", "--force"]), 0);
      assert.equal(readFileSync(file, "utf8"), SEM_NOTA);
    });
  });

  it("frase de caixa não vira abertura, não duplica e não é apagada", () => {
    const frase = "Para esta edição, teremos sorteio às 19h.";
    for (const marca of ["<!-- callout -->", BOX0_SENTINEL]) {
      const md = `${TITULO}${marca}\nAviso do editor.\n${frase}\n\n---\n\n${CORPO}`;
      assert.equal(extractCoverageLine(md), null, marca);
      assert.equal(removeOpening(md), md, marca);
      assert.equal(count(html(md), "sorteio às 19h"), 1, marca);
      assert.equal(checkCoverageLine(md).ok, true, marca);
    }
  });

  it("contagem sob o marcador da nota: lint reprova e a edição conta como tendo contagem", () => {
    const md = `${TITULO}${EDITOR_NOTE_MARKER}\nTestei.\n\nPixel\n\n${CONTAGEM}\n\n---\n\n${CORPO}`;
    assert.equal(hasCoverageCountOpening(md), true);
    assert.deepEqual(checkCoverageLine(md), { ok: false, firstLine: CONTAGEM });
  });

  it("caixa no meio do texto antigo (#3705): sai todo o texto fixo, fica a caixa", () => {
    const [ola, ...resto] = ANTIGA.split("\n\n");
    const md = `${TITULO}${ola}\n\n${CAIXA}\n\n${resto.join("\n\n")}\n\n---\n\n${CORPO}`;
    const so = `${TITULO}${CAIXA}\n\n---\n\n${CORPO}`;
    assert.equal(removeOpening(md), so);
    assert.equal(setEditorNote(md, "A.\n\nPixel"), setEditorNote(so, "A.\n\nPixel"));
  });

  it("aviso de captura falha sai com --remove e aparece no --show", () => {
    const aviso = "⚠️ contagem de submissões indisponível (invalid_client).";
    const md = `${TITULO}${aviso}\n\n---\n\n${CORPO}`;
    assert.equal(removeOpening(md), SEM_NOTA);
    const show = (texto: string) =>
      withDir(texto, (dir) => {
        const r = spawnSync(process.execPath, ["--import", "tsx", "scripts/set-editor-note.ts", "--edition-dir", dir, "--show"], { encoding: "utf8" });
        return JSON.parse(r.stdout);
      });
    assert.equal(show(md).old_opening, aviso);
    assert.deepEqual(show(COM_ANTIGA), { action: "show", applied: false, note: null, old_opening: ANTIGA });
    assert.equal(show(SEM_NOTA).old_opening, null);
  });

  it("nota colada numa caixa sai uma vez, sem vazar o marcador", () => {
    for (const caixa of ["<!-- callout -->\nCaixa.\n", `${CAIXA}\n\n---\n\n`]) {
      const md = `${TITULO}${caixa}${EDITOR_NOTE_MARKER}\n${NOTA}\n\nPixel\n\n---\n\n${CORPO}`;
      const out = html(md);
      assert.equal(count(out, "errou a conta"), 1);
      assert.equal(count(out, "!-- nota"), 0);
      assert.equal(checkCoverageLine(md).ok, true);
    }
  });

  it("caixa com `---` interno seguida de texto: o render mostra e o lint passa", () => {
    const md = `${TITULO}**🎉 Parte A\n\n---\n\nParte B**\n\n---\n\nTexto solto.\n\n---\n\n${CORPO}`;
    assert.equal(count(html(md), "Texto solto."), 1);
    assert.equal(checkCoverageLine(md).ok, true);
  });

  it("caixa dos campeões entra antes do D1 mesmo depois do frontmatter", () => {
    const fm = "---\neia_answer: A\n---\n\n";
    const r = insertChampionsCallout(fm + CORPO, "🎉 Parabéns aos campeões.");
    assert.equal(r.text, `${fm}${CAIXA}\n\n---\n\n${CORPO}`);
  });

  it("BOM: a nota entra depois do frontmatter e o BOM fica", () => {
    withDir(`\uFEFF---\neia_answer: A\n---\n\n${CORPO}`, (dir) => {
      assert.equal(main(["--edition-dir", dir, "--text", "A."]), 0);
      assert.ok(
        readFileSync(join(dir, "02-reviewed.md"), "utf8").startsWith(`\uFEFF---\neia_answer: A\n---\n\n${EDITOR_NOTE_MARKER}\nA.`),
      );
    });
  });
});

describe("pipeline sem a linha de cobertura (#15721)", () => {
  it("sync-coverage-line é no-op de sucesso, inclusive com --check", () => {
    const md = setEditorNote(SEM_NOTA, signEditorNote(NOTA));
    withDir(md, (dir) => {
      for (const extra of [[], ["--check"]]) {
        const r = spawnSync(
          process.execPath,
          ["--import", "tsx", "scripts/sync-coverage-line.ts", "--edition-dir", dir, ...extra],
          { encoding: "utf8" },
        );
        assert.equal(r.status, 0, r.stderr);
        assert.equal(JSON.parse(r.stdout).skipped, "sem_linha_de_cobertura");
      }
      assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), md);
    });
  });

  it("caixa dos campeões entra mesmo quando o arquivo começa no D1", () => {
    for (const base of [CORPO, SEM_NOTA]) {
      const r = insertChampionsCallout(base, "🎉 Parabéns aos campeões.");
      assert.ok(r.text);
      assert.equal(count(html(r.text!), "Parabéns aos campeões"), 1);
    }
  });
});
