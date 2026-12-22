/**
 * #16161: a troca automática do box de produto (#16109) regerava o HTML da
 * mensal aceitando só o exit 0 do preview, que tratava falha de upload como
 * aviso: HTML sem imagens, sem link de voto do "É IA?", gravado por cima do
 * HTML de produção. Modo estrito (`--require-images`) + rollback completo.
 *
 * Só diretório temporário e dublês de upload: nada sobe imagem nem toca `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PRODUTO_BOX_RECORD } from "../scripts/lib/mensal/monthly-produto-box.ts";
import {
  expectedImages,
  isPublicImageUrl,
  previousHtmlRegressions,
  strictImageProblems,
} from "../scripts/lib/mensal/monthly-preview-strict.ts";
import { eiaEditionFromYymm } from "../scripts/lib/mensal/monthly-render.ts";
import { runMonthlyPreview, type PreviewDeps } from "../scripts/monthly-preview-cloudflare.ts";
import { parsePreviewWarnings, refreshStaleProdutoBox } from "../scripts/monthly-produto-box.ts";

const CYCLE = "2611-12";
const DRAFT = "**DESTAQUE 1 | A**\n\nTexto um.\n\n---\n\n**DESTAQUE 2 | B**\n\nTexto dois.\n\n---\n\n**DESTAQUE 3 | C**\n\nTexto tres.\n\n---\n\n**É IA?**\n\nLegenda do jogo.\n";
const DRAFT_LIVROS = `${DRAFT}\n---\n\n**LIVROS**\n\nlivros\n`;
const EIA_ED = eiaEditionFromYymm("2611");
const IMG = (n: string) => `https://eia.example.test/img/img-261231-${n}`;
const OK_UPLOADS: PreviewDeps = {
  uploadEia: async () => ({ a: IMG("01-eia-A.jpg"), b: IMG("01-eia-B.jpg"), aFilename: "01-eia-A.jpg", bFilename: "01-eia-B.jpg" }),
  uploadDestaques: async (dir) => {
    const out: Record<number, string> = {};
    for (const n of [1, 2, 3]) if (existsSync(join(dir, `04-d${n}-2x1.jpg`))) out[n] = IMG(`04-d${n}-2x1.jpg`);
    return out;
  },
  uploadLivros: async () => IMG("04-livros-promo.jpg"),
  fetchPrevResultLine: async () => null,
  relink: (html) => ({ html, relinked: 0, servico: 0, naoMapeado: 0, campaign: "c", log: [], skipped: [], beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0, semUrlEdicao: 0, edicoesSemUrl: [], ambiguous: [], resolverNotes: [] }),
};

function setup(opts: { draft?: string; files?: string[]; previousHtml?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "preview-strict-16161-"));
  const dir = join(root, "data", "monthly", CYCLE);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "draft.md"), opts.draft ?? DRAFT);
  for (const f of opts.files ?? []) writeFileSync(join(dir, f), "jpg");
  const htmlPath = join(dir, "_internal", "cloudflare-preview.html");
  const manifestPath = join(dir, "_internal", "public-images.json");
  if (opts.previousHtml !== undefined) {
    writeFileSync(htmlPath, opts.previousHtml);
    writeFileSync(manifestPath, '{"images":{"d1":{"url":"antigo"}}}');
  }
  return { root, dir, htmlPath, manifestPath };
}
const run = (s: ReturnType<typeof setup>, deps: Partial<PreviewDeps>, strict = true) =>
  runMonthlyPreview({ cycle: CYCLE, monthlyDir: s.dir, root: s.root, dryRun: false, strict, deps: { ...OK_UPLOADS, ...deps } });
const withQuiet = async <T>(fn: () => Promise<T>): Promise<T> => {
  const orig = console.error;
  console.error = () => {};
  try {
    return await fn();
  } finally {
    console.error = orig;
  }
};

describe("#16161 modo estrito: o que é imagem esperada", () => {
  it("ciclo sem imagem no disco e sem box de livros: nada esperado, nunca erro", () => {
    const s = setup();
    const exp = expectedImages(s.dir, DRAFT);
    assert.deepEqual(exp, { eia: false, destaques: [], livros: false });
    assert.deepEqual(strictImageProblems(exp, { eia: {}, destaqueImages: {} }, []), []);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("livros só é esperado com **LIVROS** no draft E o arquivo no disco", () => {
    const sem = setup({ draft: DRAFT_LIVROS });
    assert.equal(expectedImages(sem.dir, DRAFT_LIVROS).livros, false, "arquivo ausente = box sem imagem legítimo");
    const com = setup({ draft: DRAFT_LIVROS, files: ["04-livros-promo.jpg"] });
    assert.equal(expectedImages(com.dir, DRAFT_LIVROS).livros, true);
    const semBox = setup({ files: ["04-livros-promo.jpg"] });
    assert.equal(expectedImages(semBox.dir, DRAFT).livros, false, "draft sem **LIVROS** não usa a imagem");
    for (const x of [sem, com, semBox]) rmSync(x.root, { recursive: true, force: true });
  });

  it("par É IA? incompleto no disco não é esperado; o legado 01-eai-* conta", () => {
    const meio = setup({ files: ["01-eia-A.jpg"] });
    assert.equal(expectedImages(meio.dir, DRAFT).eia, false);
    const legado = setup({ files: ["01-eai-A.jpg", "01-eai-B.jpg"] });
    assert.equal(expectedImages(legado.dir, DRAFT).eia, true);
    for (const x of [meio, legado]) rmSync(x.root, { recursive: true, force: true });
  });

  it("upload que volta sem URL (string vazia, undefined, não-http) não conta como subido", () => {
    assert.equal(isPublicImageUrl(""), false);
    assert.equal(isPublicImageUrl(undefined), false);
    assert.equal(isPublicImageUrl("img/x.jpg"), false);
    assert.equal(isPublicImageUrl("https://eia.example.test/img/x.jpg"), true);
    const exp = { eia: true, destaques: [1, 2], livros: true };
    const p = strictImageProblems(exp, { eia: { a: "https://x/a" }, destaqueImages: { 1: "https://x/1", 2: "" }, livrosImageUrl: undefined }, []);
    assert.equal(p.length, 3);
  });
});

describe("#16161 runMonthlyPreview estrito: upload que falha não grava nada", () => {
  const PREV = `<html><img src="${IMG("04-d1-2x1.jpg")}"><a href="https://eia.example.test/vote/${EIA_ED}/A?x=1">A</a></html>`;

  it("upload dos destaques LANÇA: ok:false, HTML e manifesto de produção intactos", async () => {
    const s = setup({ files: ["04-d1-2x1.jpg"], previousHtml: PREV });
    const r = await withQuiet(() => run(s, { uploadDestaques: async () => { throw new Error("Cloudflare 403"); } }));
    assert.equal(r.ok, false);
    assert.match(r.problems.join(" | "), /imagens de destaque falhou — Cloudflare 403/);
    assert.match(r.problems.join(" | "), /destaque D1 esperada/);
    assert.equal(readFileSync(s.htmlPath, "utf8"), PREV);
    assert.equal(readFileSync(s.manifestPath, "utf8"), '{"images":{"d1":{"url":"antigo"}}}');
    rmSync(s.root, { recursive: true, force: true });
  });

  it("upload volta SEM URL e sem lançar (o caso que o preview antigo engolia): ok:false", async () => {
    const s = setup({ files: ["04-d1-2x1.jpg"], previousHtml: PREV });
    const r = await withQuiet(() => run(s, { uploadDestaques: async () => ({}) }));
    assert.equal(r.ok, false);
    assert.match(r.problems.join(" | "), /destaque D1 esperada e sem URL/);
    assert.equal(readFileSync(s.htmlPath, "utf8"), PREV);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("sem HTML anterior e upload falhando: nenhum artefato é criado", async () => {
    const s = setup({ files: ["04-d1-2x1.jpg", "01-eia-A.jpg", "01-eia-B.jpg"] });
    const r = await withQuiet(() => run(s, { uploadEia: async () => ({}) , uploadDestaques: async () => { throw new Error("rede"); } }));
    assert.equal(r.ok, false);
    assert.equal(existsSync(s.htmlPath), false);
    assert.equal(existsSync(s.manifestPath), false);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("imagem de livros esperada que não subiu reprova; sem arquivo de livros, passa", async () => {
    const falha = setup({ draft: DRAFT_LIVROS, files: ["04-livros-promo.jpg"] });
    const r1 = await withQuiet(() => run(falha, { uploadLivros: async () => undefined }));
    assert.equal(r1.ok, false);
    assert.match(r1.problems.join(" | "), /livros/);
    const legit = setup({ draft: DRAFT_LIVROS });
    const r2 = await withQuiet(() => run(legit, { uploadLivros: async () => undefined }));
    assert.equal(r2.ok, true);
    for (const x of [falha, legit]) rmSync(x.root, { recursive: true, force: true });
  });

  it("ciclo legitimamente sem imagens: grava normalmente", async () => {
    const s = setup();
    const r = await withQuiet(() => run(s, {}));
    assert.equal(r.ok, true);
    assert.equal(existsSync(s.htmlPath), true);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("tudo sobe: grava HTML com as imagens e o manifesto", async () => {
    const s = setup({ files: ["04-d1-2x1.jpg", "01-eia-A.jpg", "01-eia-B.jpg"], previousHtml: PREV });
    const r = await withQuiet(() => run(s, {}));
    assert.equal(r.ok, true, r.problems.join(" | "));
    assert.ok(readFileSync(s.htmlPath, "utf8").includes(IMG("04-d1-2x1.jpg")));
    assert.ok(JSON.parse(readFileSync(s.manifestPath, "utf8")).images.d1.url.includes("04-d1-2x1.jpg"));
    rmSync(s.root, { recursive: true, force: true });
  });

  it("caminho manual (sem strict) segue como antes: upload falho vira aviso, ok e HTML gravado", async () => {
    const s = setup({ files: ["04-d1-2x1.jpg"], previousHtml: PREV });
    const r = await withQuiet(() => run(s, { uploadDestaques: async () => { throw new Error("Cloudflare 403"); } }, false));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(" | "), /imagens de destaque falhou/);
    assert.notEqual(readFileSync(s.htmlPath, "utf8"), PREV);
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe("#16161 barreira 2: o HTML novo não perde nada do HTML no ar", () => {
  it("par É IA? sumiu do disco (sync parcial): a barreira 1 não esperaria, a 2 reprova", async () => {
    const prev = `<html><img src="${IMG("01-eia-A.jpg")}"><a href="https://eia.example.test/vote/${EIA_ED}/A?e=1">x</a></html>`;
    const s = setup({ previousHtml: prev }); // sem 01-eia-* no disco
    const r = await withQuiet(() => run(s, { uploadEia: async () => ({}) }));
    assert.equal(r.ok, false);
    assert.match(r.problems.join(" | "), /perdeu 1 imagem/);
    assert.match(r.problems.join(" | "), /link de voto/);
    assert.equal(readFileSync(s.htmlPath, "utf8"), prev);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("previousHtmlRegressions: acertaram e relink só contam se o HTML no ar tinha", () => {
    assert.deepEqual(previousHtmlRegressions("<p>nada</p>", "<p>novo</p>"), []);
    assert.match(previousHtmlRegressions("<p>82% acertaram</p>", "<p>novo</p>").join(), /acertaram/);
    const comLink = '<a href="https://diar.ia.br/p/abc?utm_term=x">a</a>';
    assert.match(previousHtmlRegressions(comLink, "<a href=\"https://outro.test\">a</a>").join(), /relink/);
    assert.deepEqual(previousHtmlRegressions(comLink, comLink), []);
  });

  it("fetch do '% acertaram' que falha: só aviso quando o HTML no ar não tinha a linha", async () => {
    const s = setup({ previousHtml: "<html>sem linha</html>" });
    const r = await withQuiet(() => run(s, { fetchPrevResultLine: async () => { throw new Error("poll fora"); } }));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(" | "), /acertaram.*poll fora/);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("fetch que falha com o HTML no ar tendo a linha: reprova", async () => {
    const s = setup({ previousHtml: "<html>Resultado da última edição: 70% acertaram</html>" });
    const r = await withQuiet(() => run(s, { fetchPrevResultLine: async () => { throw new Error("poll fora"); } }));
    assert.equal(r.ok, false);
    assert.match(r.problems.join(" | "), /acertaram/);
    rmSync(s.root, { recursive: true, force: true });
  });

  it("relink que falha: aviso quando o HTML no ar não tinha links relinkados", async () => {
    const s = setup({ previousHtml: "<html>sem links</html>" });
    const r = await withQuiet(() => run(s, { relink: () => { throw new Error("sem raw-destaques"); } }));
    assert.equal(r.ok, true);
    assert.match(r.warnings.join(" | "), /relink.*sem raw-destaques/);
    rmSync(s.root, { recursive: true, force: true });
  });
});

describe("#16161 refreshStaleProdutoBox: falha desfaz a troca inteira", () => {
  const AULA = `<!--\nexpires: 2026-12-17\n-->\n\nAula gratuita de 17/12\n\n[Quero a aula](https://diar.ia.br/aula?utm_source=diaria)\n`;
  const NEWS65 = `<!--\nexpires: 2026-12-31\ncupom: NEWS65\n-->\n\n**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)\n`;
  const CONFIG = { monthly_produto_box: { snippet: "news65.md", schedule: [{ snippet: "aula.md", until: "2026-12-17" }], utm_source: "clarice" } };
  const OLD_DRAFT = "**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula gratuita de 17/12\n\n→ [Quero a aula](https://diar.ia.br/aula?utm_source=clarice)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n";
  const OLD_HTML = "<html>HTML antigo com imagens</html>";

  function setupBox() {
    const root = mkdtempSync(join(tmpdir(), "refresh-16161-"));
    const dir = join(root, "data", "monthly", CYCLE);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    mkdirSync(join(root, "data", "snippets"), { recursive: true });
    writeFileSync(join(root, "data", "snippets", "aula.md"), AULA);
    writeFileSync(join(root, "data", "snippets", "news65.md"), NEWS65);
    writeFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "aula.md", expires: "2026-12-17" }));
    writeFileSync(join(dir, "draft.md"), OLD_DRAFT);
    writeFileSync(join(dir, "_internal", "cloudflare-preview.html"), OLD_HTML);
    writeFileSync(join(dir, "_internal", "public-images.json"), '{"images":{}}');
    writeFileSync(join(root, "platform.config.json"), JSON.stringify(CONFIG));
    return { root, dir };
  }
  const state = (dir: string) => ({
    draft: readFileSync(join(dir, "draft.md"), "utf8"),
    record: JSON.parse(readFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), "utf8")).snippet,
    html: readFileSync(join(dir, "_internal", "cloudflare-preview.html"), "utf8"),
  });

  it("render reprovado: draft, registro e HTML voltam; a próxima tentativa troca de novo", () => {
    const { root, dir } = setupBox();
    const r1 = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        // O preview estrito sai 1 sem gravar; o dublê ainda suja o HTML para provar o restauro.
        writeFileSync(join(dir, "_internal", "cloudflare-preview.html"), "<html>quebrado</html>");
        return { ok: false, detail: "exit 1: preview reprovado (modo estrito): imagem esperada" };
      },
    });
    assert.equal(r1.status, "failed");
    assert.match(r1.message ?? "", /^ATENCAO:.*DESFEITA.*modo estrito.*HTML antigo.*voltaram ao estado anterior/);
    assert.deepEqual(state(dir), { draft: OLD_DRAFT, record: "aula.md", html: OLD_HTML });
    // nova tentativa do envio seguinte: troca inteira, sem depender de resíduo
    const r2 = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: true, detail: "ok", warnings: ["relink ambíguo"] }) });
    assert.equal(r2.status, "refreshed");
    assert.match(r2.message ?? "", /Avisos do preview: relink ambíguo/);
    assert.equal(state(dir).record, "news65.md");
    assert.match(state(dir).draft, /NEWS65/);
    rmSync(root, { recursive: true, force: true });
  });

  it("renderPreview que LANÇA: o catch restaura o que já foi gravado e não lança", () => {
    const { root, dir } = setupBox();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        throw new Error("spawn quebrou");
      },
    });
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /spawn quebrou.*voltaram ao estado anterior/);
    assert.deepEqual(state(dir), { draft: OLD_DRAFT, record: "aula.md", html: OLD_HTML });
    rmSync(root, { recursive: true, force: true });
  });

  it("escrita do draft que lança (registro já gravado): o catch devolve o registro antigo", (t) => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return t.skip("root escreve em arquivo somente leitura");
    const { root, dir } = setupBox();
    chmodSync(join(dir, "draft.md"), 0o444);
    let rendered = false;
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: () => ((rendered = true), { ok: true, detail: "ok" }) });
    chmodSync(join(dir, "draft.md"), 0o644);
    assert.equal(r.status, "failed");
    assert.equal(rendered, false);
    assert.equal(state(dir).record, "aula.md", "registro não pode ficar apontando o snippet novo");
    assert.equal(state(dir).draft, OLD_DRAFT);
    assert.doesNotMatch(r.message ?? "", /restauro.*FALHOU/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("#16161 fiação", () => {
  it("realRenderPreview passa --require-images; o stdout do preview traz os avisos", () => {
    const src = readFileSync(new URL("../scripts/monthly-produto-box.ts", import.meta.url), "utf8");
    assert.match(src, /"--cycle", cycle, "--require-images"/);
    assert.deepEqual(parsePreviewWarnings('{"warnings":["a","b"],"x":1}'), ["a", "b"]);
    assert.deepEqual(parsePreviewWarnings("lixo"), []);
    const prev = readFileSync(new URL("../scripts/monthly-preview-cloudflare.ts", import.meta.url), "utf8");
    assert.match(prev, /--require-images não combina com --dry-run/);
  });
});
