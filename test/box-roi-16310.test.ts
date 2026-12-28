/** #16310: caixas escolhidas por retorno, tempo desde a última aparição e prazo. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadBoxValueTable,
  matchThemeTerms,
  scoreCandidates,
  THEME_CEIL,
  valuePerClick,
  type BoxValueRow,
  type ScoreCandidate,
} from "../scripts/lib/diaria/box-score.ts";
import {
  BOX_VALUES_PATH,
  loadBoxesDivulgacaoAutoConfig,
  readHighlightTitles,
  resolveBoxesForEdition,
} from "../scripts/select-boxes-by-clicks.ts";
import { checkBoxSemValorPorClique } from "../scripts/lib/invariant-checks/stage-4.ts";
// @ts-expect-error TS7016
import { formatBoxSlotLine } from "../scripts/studio-ui/public/rv-gate-format.js";

const row = (arquivos: string[], conversao: number): BoxValueRow => ({
  chave: arquivos[0], arquivos, conversao, valor_liquido_brl: 100, fonte: "teste", revisado_em: "2026-12-25",
});
const TABLE = [row(["a.md"], 0.01), row(["b.md"], 0.011), row(["caro.md"], 0.1)];
const cand = (file: string, over: Partial<ScoreCandidate> = {}): ScoreCandidate => ({
  file, perMille: [10, 10, 10], appearances: 3, editionsSinceLast: 3, daysToExpiry: null, ...over,
});
const order = (cands: ScoreCandidate[]): string[] =>
  scoreCandidates(cands, TABLE).sort((x, y) => y.score - x.score).map((s) => s.file);

describe("#16310 — nota da caixa", () => {
  it("parada há mais tempo passa à frente de outra com retorno parecido", () => {
    assert.deepEqual(order([cand("a.md", { editionsSinceLast: 6 }), cand("b.md", { editionsSinceLast: 2 })]), ["a.md", "b.md"]);
  });

  it("caixa sem linha usa a mediana das outras e é marcada", () => {
    const s = scoreCandidates([cand("a.md"), cand("b.md"), cand("sem-linha.md")], TABLE);
    assert.ok(Math.abs(s[2].factors.valor_por_clique_brl - 1.05) < 1e-9);
    assert.equal(s[2].factors.valor_pela_mediana, true);
    assert.equal(s[0].factors.valor_pela_mediana, false);
  });

  it("caixa nova entra com a média geral e ganha prioridade", () => {
    const [velha, nova] = scoreCandidates(
      [cand("a.md"), cand("b.md", { perMille: [], appearances: 0, editionsSinceLast: null })],
      TABLE,
    );
    assert.equal(nova.factors.cliques_por_mil, 10);
    assert.equal(nova.factors.novidade, 2);
    assert.ok(nova.score > velha.score);
  });

  it("pouco dado puxa para a média: uma edição boa não decide", () => {
    const [, sortuda] = scoreCandidates([cand("a.md", { perMille: [10, 10, 10, 10, 10, 10] }), cand("b.md", { perMille: [50] })], TABLE);
    assert.ok(sortuda.factors.cliques_por_mil < 30);
  });

  it("prazo perto do fim sobe a nota", () => {
    const [longe, perto] = scoreCandidates([cand("a.md", { daysToExpiry: 30 }), cand("a.md", { daysToExpiry: 1 })], TABLE);
    assert.equal(longe.factors.prazo, 1);
    assert.ok(perto.factors.prazo > 1.8);
  });

  it("em 60 edições nenhuma caixa domina e todas aparecem, mesmo com 10x de diferença de valor", () => {
    const files = ["a.md", "b.md", "caro.md", "x.md"];
    const last = new Map<string, number>();
    const count = new Map<string, number>(files.map((f) => [f, 0]));
    let previous: string[] = [];
    for (let ed = 1; ed <= 60; ed++) {
      const picks = order(
        files
          .filter((f) => !previous.includes(f))
          .map((f) => cand(f, { editionsSinceLast: ed - (last.get(f) ?? ed - 10), appearances: 3 })),
      ).slice(0, 2);
      for (const f of picks) {
        last.set(f, ed);
        count.set(f, count.get(f)! + 1);
      }
      previous = picks;
    }
    for (const [f, n] of count) assert.ok(n >= 5 && n <= 30, `${f}: ${n}`);
  });

  it("a tabela do repo é válida, uma régua só; venda não entra", () => {
    const table = loadBoxValueTable(BOX_VALUES_PATH);
    for (const f of ["conteudo-autentico-diaria.md", "apoio-nivel-clube.md", "livro-x.md", "clarice-divulgacao.md"]) {
      assert.ok((valuePerClick(f, table) ?? 0) > 0, f);
    }
    assert.ok(table.every((r) => !("vendas" in r)));
  });

  it("o config do repo não dá slot nem data fixa a caixa permanente", () => {
    const cfg = loadBoxesDivulgacaoAutoConfig();
    assert.equal(cfg.pinnedSlots.size, 0);
    assert.ok(!cfg.scheduledPins?.some((p) => p.file === "conteudo-autentico-diaria.md"));
  });
});

describe("#16310 — tema da edição", () => {
  it("casa termo inteiro, sem caixa nem acento, sem repetir", () => {
    const titles = ["Câmara aprova urgência da regulação de IA", "Meet Amazon Ergo"];
    assert.deepEqual(matchThemeTerms("Regulacao, amazon ergo, regulação, erg, ", titles), ["Regulacao", "amazon ergo"]);
    assert.deepEqual(matchThemeTerms(null, titles), []);
  });

  it("ignora termo que normaliza para 1 caractere", () => {
    const titles = ["Startup levanta Série C de R$ 10 bi"];
    assert.deepEqual(matchThemeTerms("C++, C#, R, c", titles), []);
    assert.deepEqual(matchThemeTerms("C++, bi", titles), ["bi"]);
  });

  it("desempata retorno igual; sem sinal é neutro; teto em THEME_CEIL", () => {
    const [sem, com, muito] = scoreCandidates(
      [cand("a.md"), cand("a.md", { themeTerms: ["x"] }), cand("a.md", { themeTerms: ["x", "y", "z", "w"] })],
      TABLE,
    );
    assert.equal(sem.factors.tema, 1);
    assert.deepEqual(sem.factors.tema_termos, []);
    assert.ok(com.score > sem.score);
    assert.equal(muito.factors.tema, THEME_CEIL);
  });

  it("não vira o critério principal: uma edição a mais de espera ainda vence", () => {
    assert.deepEqual(
      order([cand("a.md", { editionsSinceLast: 3, themeTerms: ["x", "y"] }), cand("b.md", { editionsSinceLast: 4 })]),
      ["b.md", "a.md"],
    );
  });

  it("o gate do Studio mostra o fator e o motivo só quando ele atua", () => {
    const line = (themeTerms: string[]) => {
      const [s] = scoreCandidates([cand("a.md", { themeTerms })], TABLE);
      return formatBoxSlotLine({ slot: 1, file: "a.md", mode: "auto", score: s.score, factors: s.factors });
    };
    assert.match(line(["TSE"]), / x tema 1\.10 \(TSE\)/);
    assert.doesNotMatch(line([]), /tema/);
  });

  it("títulos dos destaques: arquivo ausente ou ilegível dá lista vazia", () => {
    const root = mkdtempSync(join(tmpdir(), "box-tema-"));
    try {
      assert.deepEqual(readHighlightTitles(root), []);
      mkdirSync(join(root, "_internal"));
      writeFileSync(join(root, "_internal", "01-approved-capped.json"), "{");
      assert.deepEqual(readHighlightTitles(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolver lê o tema: do header e os destaques da edição, e grava o motivo", () => {
    const root = mkdtempSync(join(tmpdir(), "box-tema-r-"));
    try {
      const snippetsDir = join(root, "snippets");
      const internal = join(root, "editions", "261201", "_internal");
      mkdirSync(snippetsDir);
      mkdirSync(internal, { recursive: true });
      const put = (f: string, h: string) => writeFileSync(join(snippetsDir, f), box(h, `https://x.com/${f}`));
      put("a-neutra.md", "categoria: Divulgação");
      put("z-tema.md", "categoria: Divulgação\ntema: eleições");
      writeFileSync(
        join(internal, "01-approved-capped.json"),
        JSON.stringify({ highlights: [{ article: { title: "IA nas eleições de 2026" } }] }),
      );
      const r = resolveBoxesForEdition({
        aammdd: "261201",
        boxesCfg: { slot1: null, slot2: null },
        autoCfg: { enabled: true, pinnedSlots: new Set(), recentWindow: 3, priorWindow: 3, lastN: 20 },
        editionsDir: join(root, "editions"),
        postsDir: join(root, "posts"),
        kitBroadcastsDir: join(root, "kit"),
        snippetsDir,
        valuesPath: join(root, "nao-existe.json"),
        reservedFiles: new Set(),
        destaqueCount: 2,
      });
      // Sem o tema, a ordem alfabética daria a-neutra.md.
      const pick = r.selection.find((s) => s.slot === 1);
      assert.equal(pick?.file, "z-tema.md");
      assert.deepEqual(pick?.factors?.tema_termos, ["eleições"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const box = (header: string, url: string) => `<!--\n${header}\n-->\n\n**Box**\n\nTexto.\n\n[Ir](${url})\n`;

describe("#16310 — resolver", () => {
  it("caixa nova entra sem histórico, níveis contam como uma, vencida e fixa ficam fora", () => {
    const root = mkdtempSync(join(tmpdir(), "box-roi-"));
    try {
      const snippetsDir = join(root, "snippets");
      const editionsDir = join(root, "editions");
      mkdirSync(snippetsDir);
      mkdirSync(editionsDir);
      const put = (f: string, h: string) => writeFileSync(join(snippetsDir, f), box(h, `https://x.com/${f}`));
      put("apoio-nivel-clube.md", "categoria: Apoio\nevento: apoio-niveis\nnivel_apoio: apoiador");
      put("apoio-nivel-nucleo.md", "categoria: Apoio\nevento: apoio-niveis\nnivel_apoio: patrono");
      put("nova.md", "categoria: Divulgação");
      put("vencida.md", "categoria: Divulgação\nexpires: 2026-01-01");
      put("fixa.md", "categoria: Divulgação");
      const r = resolveBoxesForEdition({
        aammdd: "270110",
        boxesCfg: { slot1: null, slot2: null },
        autoCfg: { enabled: true, pinnedSlots: new Set(), recentWindow: 3, priorWindow: 3, lastN: 20 },
        editionsDir,
        postsDir: join(root, "posts"),
        kitBroadcastsDir: join(root, "kit"),
        snippetsDir,
        reservedFiles: new Set(["fixa.md"]),
      });
      const chosen = [r.effective.slot1, r.effective.slot2].sort();
      assert.deepEqual(chosen, ["apoio-nivel-clube.md", "nova.md"]);
      assert.ok(r.selection[0].factors, "nota e fatores registrados");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const resolveIn = (root: string, over: { lastN?: number; valuesPath?: string } = {}) =>
    resolveBoxesForEdition({
      aammdd: "270301",
      boxesCfg: { slot1: null, slot2: null },
      autoCfg: { enabled: true, pinnedSlots: new Set(), recentWindow: 3, priorWindow: 3, lastN: over.lastN ?? 20 },
      editionsDir: join(root, "editions"),
      postsDir: join(root, "posts"),
      kitBroadcastsDir: join(root, "kit"),
      snippetsDir: join(root, "snippets"),
      reservedFiles: new Set(),
      valuesPath: over.valuesPath,
    });

  /** `uses[f]` = há quantas edições a caixa `f` saiu (1 = a anterior). */
  const withHistory = (uses: Record<string, number[]>, run: (root: string) => void) => {
    const root = mkdtempSync(join(tmpdir(), "box-roi-hist-"));
    try {
      mkdirSync(join(root, "snippets"));
      for (const f of Object.keys(uses)) {
        writeFileSync(join(root, "snippets", f), box("categoria: Divulgação", `https://x.com/${f}`));
      }
      for (let ago = 1; ago <= 28; ago++) {
        const dir = join(root, "editions", `2702${String(29 - ago).padStart(2, "0")}`);
        mkdirSync(dir, { recursive: true });
        const boxes = Object.keys(uses)
          .filter((f) => uses[f].includes(ago))
          .map((f) => `---\n\n**Box**\n\nTexto.\n\n[Ir](https://x.com/${f})\n\n---\n\n`);
        const md = [1, 2, 3].map((d) => `**DESTAQUE ${d} | 🚀**\n\n[T](https://d${d}.com)\n\nbody\n\n${boxes[d - 1] ?? ""}`);
        writeFileSync(join(dir, "02-reviewed.md"), md.join(""));
      }
      run(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };

  it("caixa fora há mais que last_n conta o tempo real e não vira nova", () => {
    withHistory({ "antiga.md": [25, 26, 27], "recente.md": [2, 8, 14], "media.md": [20, 21, 22] }, (root) => {
      const r = resolveIn(root);
      const antiga = r.selection.find((s) => s.file === "antiga.md");
      assert.ok(antiga, "a parada há mais tempo entra");
      assert.equal(antiga.factors?.tempo, 25 ** 2);
      assert.equal(antiga.factors?.novidade, 1);
      assert.equal(antiga.editionsAppeared, 3);
    });
  });

  it("tabela ilegível: fatores batem com a nota e caixa sem histórico não zera", () => {
    withHistory({ "usada.md": [2, 3, 4], "nova.md": [] }, (root) => {
      const r = resolveIn(root, { valuesPath: join(root, "nao-existe.json") });
      const nova = r.selection.find((s) => s.file === "nova.md");
      assert.ok(nova?.factors && nova.score !== null && nova.score > 0);
      const f = nova.factors;
      assert.equal(f.sem_tabela, true);
      assert.equal(nova.score, f.retorno * f.tempo * f.novidade * f.prazo);
    });
  });

  it("gate 4 avisa caixa automática sem linha na tabela", () => {
    const root = mkdtempSync(join(tmpdir(), "box-roi-gate-"));
    try {
      mkdirSync(join(root, "seed", "boxes"), { recursive: true });
      mkdirSync(join(root, "ed", "_internal"), { recursive: true });
      writeFileSync(join(root, "seed", "boxes", "valor-por-clique.json"), JSON.stringify({ caixas: TABLE }));
      writeFileSync(
        join(root, "ed", "_internal", "box-selection.json"),
        JSON.stringify([{ mode: "auto", file: "a.md" }, { mode: "auto", file: "sem-linha.md" }]),
      );
      const v = checkBoxSemValorPorClique(join(root, "ed"), root);
      assert.equal(v.length, 1);
      assert.match(v[0].message, /sem-linha\.md/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
