/**
 * test/rodizio-livros-slot-2-16243.test.ts (#16243)
 *
 * Rodízio de livros no slot 2. Trava os dois lados do mínimo de boxes: abaixo
 * dele a seleção é a de sempre; a partir dele o slot 2 recebe o livro há mais
 * tempo sem sair, sem repetir antes da volta completa, pin com janela vence, a
 * Retrospectiva passa para o slot 1 e a troca manual conta no histórico.
 *
 * Dados fictícios em diretório temporário (`data/` é gitignored, #5227).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadBoxesDivulgacaoAutoConfig,
  resolveBoxesForEdition,
  type BoxesDivulgacaoAutoConfig,
  type ScheduledBoxPin,
} from "../scripts/select-boxes-by-clicks.ts";
import {
  livroBoxProblems,
  loadCuratedBooks,
  scanLivroBoxes,
  formatLivroBoxWarnings,
  type CuratedBook,
} from "../scripts/lib/diaria/livro-rodizio.ts";
import { applyBoxSlotToEdition } from "../scripts/apply-box-slot.ts";
import { checkBoxLivroSemBox } from "../scripts/lib/invariant-checks/stage-4.ts";
import { detectBoxSelectionConfigDrift } from "../scripts/lib/box-selection-drift.ts";

const ASINS = ["AAAAAAAAA1", "AAAAAAAAA2", "AAAAAAAAA3", "AAAAAAAAA4"];
const BOOKS: CuratedBook[] = ASINS.map((asin, i) => ({
  id: `livro-${i + 1}`,
  title: `Livro ${i + 1}`,
  link: `https://www.amazon.com.br/dp/${asin}?tag=diaria-20`,
}));

const bookBox = (i: number, extra = ""): string =>
  `<!--\nlivro_id: ${BOOKS[i].id}\nnome: ${BOOKS[i].title}\ncategoria: Recomendação de Leitura\ntitulo: false\n${extra}-->\n\n` +
  `[**${BOOKS[i].title}**](${BOOKS[i].link}), de Autora Fictícia.\n\nQuem escreveu.\n\nSobre o livro.\n`;

const RETRO =
  "<!--\nnome: Retro\ncategoria: Retrospectiva\n-->\n\n**Retrospectiva**\n\nTexto.\n\n[Ler](https://retrospectiva.diar.ia.br/2611)\n";
const LOJA = "<!--\nnome: Loja\n-->\n\n**Loja**\n\nTexto.\n\n[Loja](https://x.com/loja)\n";
const OFERTA = "<!--\nnome: Oferta\n-->\n\n**Oferta**\n\nTexto.\n\n[Oferta](https://x.com/oferta)\n";
const RETRO_FILE = "retrospectiva-apoiadores.md";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function fixture(boxes = 3) {
  root = mkdtempSync(join(tmpdir(), "rodizio-livros-16243-"));
  const snippetsDir = join(root, "data", "snippets");
  const editionsDir = join(root, "data", "editions");
  const booksPath = join(root, "seed", "books", "livros-ia.json");
  mkdirSync(snippetsDir, { recursive: true });
  mkdirSync(editionsDir, { recursive: true });
  mkdirSync(join(root, "seed", "books"), { recursive: true });
  writeFileSync(booksPath, JSON.stringify({ books: BOOKS }));
  for (let i = 0; i < boxes; i++) writeFileSync(join(snippetsDir, `livro-box-${i + 1}.md`), bookBox(i));
  writeFileSync(join(snippetsDir, RETRO_FILE), RETRO);
  writeFileSync(join(snippetsDir, "loja.md"), LOJA);
  writeFileSync(join(snippetsDir, "oferta.md"), OFERTA);
  writeFileSync(
    join(root, "platform.config.json"),
    JSON.stringify({ boxes_divulgacao_auto: { enabled: true, pinned_slots: [2], rodizio_livros: { min_boxes: 3 } } }),
  );
  return { snippetsDir, editionsDir, booksPath, postsDir: join(root, "posts"), kitDir: join(root, "kit") };
}

const cfg = (over: Partial<BoxesDivulgacaoAutoConfig> = {}): BoxesDivulgacaoAutoConfig => ({
  enabled: true,
  pinnedSlots: new Set([2]),
  recentWindow: 3,
  priorWindow: 3,
  lastN: 20,
  rodizioLivros: { minBoxes: 3 },
  ...over,
});

const quiet = <T>(fn: () => T): { result: T; stderr: string } => {
  const orig = process.stderr.write.bind(process.stderr);
  let stderr = "";
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s) => ((stderr += s), true);
  try {
    return { result: fn(), stderr };
  } finally {
    process.stderr.write = orig;
  }
};

/** Resolve e, como o stitch, grava o box-selection.json da edição. */
function run(
  f: ReturnType<typeof fixture>,
  aammdd: string,
  over: Partial<BoxesDivulgacaoAutoConfig> = {},
  extra: { destaqueCount?: number; slot2?: string } = {},
) {
  const { result, stderr } = quiet(() =>
    resolveBoxesForEdition({
      aammdd,
      boxesCfg: { slot0: "", slot1: "loja.md", slot2: extra.slot2 ?? RETRO_FILE },
      autoCfg: cfg(over),
      editionsDir: f.editionsDir,
      postsDir: f.postsDir,
      kitBroadcastsDir: f.kitDir,
      snippetsDir: f.snippetsDir,
      booksPath: f.booksPath,
      destaqueCount: extra.destaqueCount,
    }),
  );
  const dir = join(f.editionsDir, aammdd.slice(0, 4), aammdd, "_internal");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "box-selection.json"), JSON.stringify(result.selection));
  return { ...result, stderr, dir: join(dir, "..") };
}

const pin = (file: string, date: string): ScheduledBoxPin => ({ slot: 2, file, from: date, until: date, excludeFiles: [] });

describe("rodízio de livros abaixo do mínimo (#16243)", () => {
  it("mantém a seleção de hoje e avisa quantos faltam", () => {
    const f = fixture(2);
    const semRodizio = run(f, "261105", { rodizioLivros: undefined });
    const comRodizio = run(f, "261105");
    assert.deepEqual(comRodizio.effective, semRodizio.effective);
    assert.deepEqual(comRodizio.selection, semRodizio.selection);
    assert.equal(comRodizio.effective.slot2, RETRO_FILE);
    assert.match(comRodizio.stderr, /INATIVO: 2 de 4 livros com box válido, mínimo 3 \(faltam 1/);
  });

  it("box quebrado não conta para o mínimo", () => {
    const f = fixture(3);
    writeFileSync(join(f.snippetsDir, "livro-box-3.md"), `<!--\nlivro_id: livro-3\n-->\n\n[**Título que não fecha…\n\nTexto.\n`);
    const r = run(f, "261105");
    assert.equal(r.effective.slot2, RETRO_FILE);
    assert.match(r.stderr, /box fora do rodízio: livro-box-3\.md/);
  });

  it("curadoria ilegível deixa o rodízio inativo, com aviso", () => {
    const f = fixture();
    writeFileSync(f.booksPath, "{");
    const r = run(f, "261105");
    assert.equal(r.effective.slot2, RETRO_FILE);
    assert.match(r.stderr, /curadoria de livros ilegível/);
  });
});

describe("rodízio de livros ativo (#16243)", () => {
  it("quem nunca saiu vem antes, depois o mais antigo; não repete antes da volta", () => {
    const f = fixture();
    const saidas = ["261116", "261117", "261118", "261119", "261120", "261121", "261122"].map(
      (d) => run(f, d).effective.slot2,
    );
    const volta = ["livro-box-1.md", "livro-box-2.md", "livro-box-3.md"];
    assert.deepEqual(saidas, [...volta, ...volta, "livro-box-1.md"]);
    // box novo (nunca saiu) passa na frente
    writeFileSync(join(f.snippetsDir, "livro-box-4.md"), bookBox(3));
    assert.equal(run(f, "261123").effective.slot2, "livro-box-4.md");
  });

  it("re-stitch da mesma edição devolve o mesmo livro", () => {
    const f = fixture();
    run(f, "261116");
    assert.equal(run(f, "261117").effective.slot2, "livro-box-2.md");
    assert.equal(run(f, "261117").effective.slot2, "livro-box-2.md");
  });

  it("pin com janela vence o rodízio, que retoma sem pular livro", () => {
    const f = fixture();
    run(f, "261116");
    const comPin = run(f, "261117", { scheduledPins: [pin("oferta.md", "2026-11-17")] });
    assert.equal(comPin.effective.slot2, "oferta.md");
    assert.equal(run(f, "261118").effective.slot2, "livro-box-2.md");
  });

  it("Retrospectiva passa para o slot 1 até o dia 15 e some depois", () => {
    const f = fixture();
    const dia10 = run(f, "261110");
    assert.equal(dia10.effective.slot1, RETRO_FILE);
    assert.equal(dia10.selection.find((s) => s.slot === 1)?.mode, "retrospectiva-slot1");
    assert.equal(dia10.effective.slot2, "livro-box-1.md");
    assert.deepEqual(
      detectBoxSelectionConfigDrift(dia10.selection, { slot1: "loja.md", slot2: RETRO_FILE }),
      [],
    );
    const dia20 = run(f, "261120");
    assert.equal(dia20.effective.slot1, "loja.md");
    assert.equal(dia20.effective.slot2, "livro-box-2.md");
  });

  it("Retrospectiva vai para o slot 1 também em edição de 2 destaques", () => {
    const f = fixture();
    const r = run(f, "261110", {}, { destaqueCount: 2 });
    assert.equal(r.effective.slot1, RETRO_FILE);
    assert.equal(r.effective.slot2, null);
  });

  it("pin com janela do slot 2 na própria Retrospectiva não a repete no slot 1", () => {
    const f = fixture();
    const r = run(f, "261110", { scheduledPins: [pin(RETRO_FILE, "2026-11-10")] });
    assert.equal(r.effective.slot2, RETRO_FILE);
    assert.equal(r.effective.slot1, "loja.md");
  });

  it("pin fixo do slot 1 vence a Retrospectiva, com aviso", () => {
    const f = fixture();
    const r = run(f, "261110", { pinnedSlots: new Set([1, 2]) });
    assert.equal(r.effective.slot1, "loja.md");
    assert.match(r.stderr, /Retrospectiva fora desta edição/);
  });

  it("outro pin manual no slot 2 é ignorado, com aviso", () => {
    const f = fixture();
    const r = run(f, "261120", {}, { slot2: "oferta.md" });
    assert.equal(r.effective.slot2, "livro-box-1.md");
    assert.match(r.stderr, /pin manual de `oferta\.md` ignorado/);
  });

  it("box de livro não disputa o slot 1", () => {
    const f = fixture();
    const r = run(f, "261120");
    assert.ok(!r.effective.slot1?.startsWith("livro-box-"), String(r.effective.slot1));
  });

  it("troca manual por apply-box-slot conta no histórico", async () => {
    const f = fixture();
    const { dir } = run(f, "261116"); // livro 1
    writeFileSync(
      join(dir, "02-reviewed.md"),
      "intro\n\n---\n\n**DESTAQUE 1 | 🚀**\n\n[T1](https://d1.com)\n\nc\n\n---\n\n**DESTAQUE 2 | 🚀**\n\n[T2](https://d2.com)\n\nc\n\n---\n\n" +
        bookBox(0).replace(/<!--[\s\S]*?-->/, "").trim() +
        "\n\n---\n\n**DESTAQUE 3 | 🚀**\n\n[T3](https://d3.com)\n\nc\n",
    );
    const applied = await applyBoxSlotToEdition({ rootDir: root, editionDir: dir, slot: 2, file: "livro-box-2.md" });
    assert.ok(applied.ok, JSON.stringify(applied));
    // 261116 passou a registrar o livro 2 (e não o 1): saem 1, 3 e só então 2.
    assert.equal(run(f, "261117").effective.slot2, "livro-box-1.md");
    const next = run(f, "261118");
    assert.equal(next.effective.slot2, "livro-box-3.md");
    // #16293: sem este `02-reviewed.md`, a edição anterior de 261119 seria a 261116.
    writeFileSync(join(next.dir, "02-reviewed.md"), "sem box\n");
    assert.equal(run(f, "261119").effective.slot2, "livro-box-2.md");
  });
});

describe("formato do box de livro e avisos (#16243)", () => {
  const problems = (content: string) => livroBoxProblems(content, BOOKS[0], "2026-11-16");

  it("aceita o formato do modelo", () => {
    assert.deepEqual(problems(bookBox(0)), []);
  });

  it("recusa o formato antigo, o link errado e o arquivo quebrado", () => {
    const antigo = bookBox(0).replace("-->\n\n", "-->\n\n**Recomendação de Leitura**\n\n");
    assert.match(problems(antigo).join(";"), /formato antigo/);
    assert.match(problems(bookBox(0).replace(ASINS[0], ASINS[1])).join(";"), /outro produto/);
    assert.match(problems(bookBox(0).replace(BOOKS[0].link, "https://link.amazon/abc")).join(";"), /link não é o longo/);
    assert.match(problems(bookBox(0).replace("**](", "…](")).join(";"), /título em negrito/);
    assert.match(problems(bookBox(0, "expires: 2026-11-01\n")).join(";"), /expirado/);
  });

  it("a nota `Livro: ...` do header não vale como livro_id", () => {
    const f = fixture(0);
    writeFileSync(join(f.snippetsDir, "nota.md"), bookBox(0).replace("livro_id: livro-1", 'Livro: "Livro 1", de Autora'));
    const inv = scanLivroBoxes({ snippetsDir: f.snippetsDir, books: loadCuratedBooks(f.booksPath), editionIsoDate: null });
    assert.equal(inv.bookIdByFile.size, 0);
    assert.equal(inv.broken.length, 0);
    assert.match(formatLivroBoxWarnings(inv, 3).join(" "), /4 livro\(s\) da curadoria sem box válido: livro-1/);
  });

  it("gate 4 avisa livro sem box; sem data/snippets (CI) fica quieto", () => {
    const f = fixture();
    const editionDir = join(f.editionsDir, "2611", "261116");
    const [v] = checkBoxLivroSemBox(editionDir, root);
    assert.equal(v.severity, "warning");
    assert.match(v.message, /livro-4/);
    writeFileSync(join(f.snippetsDir, "livro-box-4.md"), bookBox(3));
    assert.deepEqual(checkBoxLivroSemBox(editionDir, root), []);
    rmSync(f.snippetsDir, { recursive: true });
    assert.deepEqual(checkBoxLivroSemBox(editionDir, root), []);
  });

  it("o platform.config.json do repo deixa o rodízio desligado: o slot 2 não é só de livros (decisão de 22/12/2026)", () => {
    assert.equal(loadBoxesDivulgacaoAutoConfig().rodizioLivros, undefined);
  });

  it("rodízio desligado continua avisando livro sem box, e conta rascunho sem listar arquivo a arquivo", () => {
    const f = fixture();
    writeFileSync(
      join(root, "platform.config.json"),
      JSON.stringify({ boxes_divulgacao_auto: { enabled: true, rodizio_livros: { enabled: false, min_boxes: 3 } } }),
    );
    writeFileSync(join(f.snippetsDir, "livro-rascunho.md"), bookBox(3).replace("<!--\n", "<!--\nruntime: false\n"));
    const [v] = checkBoxLivroSemBox(join(f.editionsDir, "2611", "261116"), root);
    assert.match(v.message, /rodízio do slot 2 desligado/);
    assert.match(v.message, /1 box\(es\) de livro em rascunho/);
    assert.doesNotMatch(v.message, /livro-rascunho\.md|INATIVO/);
  });
});
