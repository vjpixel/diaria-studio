/**
 * #16169 + #16164: três defeitos da troca automática do box de produto (#16109,
 * modo estrito do #16161).
 *
 * 1. A comparação com o HTML no ar reprovava a troca quando o box que SAI tinha
 *    imagem do KV ou link `/p/` e o novo não: o box vencido ficava no ar para sempre.
 * 2. O rollback tratava qualquer diferença contra o snapshot como escrita da
 *    própria troca e apagava o `draft.md` que o editor salvou durante o upload.
 * 3. O preview real rodava sem limite de tempo (#16164).
 *
 * Só diretório temporário e dublês: nenhum script de preview/box é executado de
 * verdade, nada sobe imagem e nada toca `data/`. O "filho" do item 3 é um
 * script falso dentro de uma raiz temporária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { extractProdutoBoxText, PRODUTO_BOX_RECORD } from "../scripts/lib/mensal/monthly-produto-box.ts";
import { previousHtmlRegressions } from "../scripts/lib/mensal/monthly-preview-strict.ts";
import { eiaEditionFromYymm } from "../scripts/lib/mensal/monthly-render.ts";
import { parseMonthlyCycleArg } from "../scripts/lib/mensal/monthly-paths.ts";
import { previewFlagsProblem, runMonthlyPreview, type PreviewDeps } from "../scripts/monthly-preview-cloudflare.ts";
import { realRenderPreview, refreshStaleProdutoBox } from "../scripts/monthly-produto-box.ts";

const CYCLE = "2611-12";
const KV = (n: string) => `https://eia.example.test/img/img-261231-${n}`;
const P = (slug: string, utm = "") => `https://diar.ia.br/p/${slug}${utm}`;
const UTM = "?utm_source=clarice&amp;utm_medium=email&amp;utm_campaign=clarice-2611-12-inline-divulgacao";

describe("#16169 item 1: o box que sai não reprova a troca", () => {
  const BOX_OLD = `**DIVULGAÇÃO**\n\nAula gratuita ![capa](${KV("box-aula.jpg")}) [veja a edição](${P("aula")})\n\n→ [Quero a aula](https://diar.ia.br/aula)\n`;

  it("imagem do KV que vinha só do box antigo: a troca passa; sem o box antigo informado, reprova (como antes)", () => {
    const prev = `<html><a href="${KV("box-aula.jpg")}">capa</a><img src="${KV("04-d1-2x1.jpg")}"></html>`;
    const next = `<html><img src="${KV("04-d1-2x1.jpg")}"></html>`;
    assert.match(previousHtmlRegressions(prev, next).join(), /perdeu 1 imagem/, "caminho sem box segue estrito");
    assert.deepEqual(previousHtmlRegressions(prev, next, { previousBox: BOX_OLD, nextBox: null }), []);
  });

  it("a imagem do box antigo também aparece na parte editorial: perdê-la lá reprova", () => {
    const prev = `<html><img src="${KV("repetida.jpg")}"><a href="${KV("repetida.jpg")}">box</a></html>`;
    const box = `**DIVULGAÇÃO**\n\n![x](${KV("repetida.jpg")})\n`;
    const out = previousHtmlRegressions(prev, "<html>sem nada</html>", { previousBox: box, nextBox: null });
    assert.match(out.join(), /perdeu 1 imagem/);
    // e se o editorial ainda a tem, passa
    const next = `<html><img src="${KV("repetida.jpg")}"></html>`;
    assert.deepEqual(previousHtmlRegressions(prev, next, { previousBox: box, nextBox: null }), []);
  });

  it("a imagem do box NOVO não esconde a perda de uma imagem editorial igual", () => {
    const prev = `<html><img src="${KV("repetida.jpg")}"></html>`; // só editorial
    const nextBox = `**DIVULGAÇÃO**\n\n![x](${KV("repetida.jpg")})\n`;
    const next = `<html><a href="${KV("repetida.jpg")}">novo box</a></html>`;
    assert.match(previousHtmlRegressions(prev, next, { previousBox: "**DIVULGAÇÃO**\n\nsem imagem [a](https://x.test/a)\n", nextBox }).join(), /perdeu 1 imagem/);
  });

  it("link /p/: desconta só a quantidade que o box tinha, mesmo com UTM e host beehiiv no box", () => {
    const box = `**DIVULGAÇÃO**\n\n[a](https://diaria.beehiiv.com/p/aula) e [b](${P("aula")})\n\n→ [Quero](https://diar.ia.br/aula)\n`;
    // no ar: 2 links do box (um por UTM), 2 editoriais
    const prev = [P("aula", UTM), P("aula", UTM), P("ed-1", UTM), P("ed-2", UTM)].map((u) => `<a href="${u}">x</a>`).join("");
    const keep = [P("ed-1", UTM), P("ed-2", UTM)].map((u) => `<a href="${u}">x</a>`).join("");
    assert.deepEqual(previousHtmlRegressions(prev, keep, { previousBox: box, nextBox: null }), []);
    assert.match(previousHtmlRegressions(prev, keep).join(), /relink/, "sem box informado reprova");
    // perdeu um link EDITORIAL: reprova mesmo com o desconto do box
    const lost = `<a href="${P("ed-1", UTM)}">x</a>`;
    assert.match(previousHtmlRegressions(prev, lost, { previousBox: box, nextBox: null }).join(), /tem 1 link.*tinha 2/);
  });

  it("link /p/ do box que o relink já reescreveu no HTML no ar: o relink do fragmento acha o link", () => {
    const box = `**DIVULGAÇÃO**\n\n[ver](https://terceiro.example.test/artigo)\n`;
    const prev = `<a href="${P("reescrito", UTM)}">x</a><a href="${P("ed-1", UTM)}">y</a>`;
    const next = `<a href="${P("ed-1", UTM)}">y</a>`;
    const relinkFragment = (h: string) => h.replace("https://terceiro.example.test/artigo", P("reescrito", "?utm_term=ver"));
    assert.deepEqual(previousHtmlRegressions(prev, next, { previousBox: box, nextBox: null, relinkFragment }), []);
    assert.match(previousHtmlRegressions(prev, next, { previousBox: box, nextBox: null }).join(), /relink/, "sem o relink do fragmento não há como saber");
  });

  it("o desconto é limitado ao que o HTML no ar tem (box do draft que o HTML nunca teve)", () => {
    const prev = `<a href="${P("ed-1", UTM)}">y</a>`;
    const box = `**DIVULGAÇÃO**\n\n[a](${P("so-no-draft")}) [b](${P("so-no-draft-2")})\n`;
    assert.match(previousHtmlRegressions(prev, "<p>nada</p>", { previousBox: box, nextBox: null }).join(), /tem 0 link.*tinha 1/);
  });

  it("link de voto e '% acertaram' continuam reprovando com o box informado", () => {
    const prev = `<a href="https://eia.example.test/vote/${eiaEditionFromYymm("2611")}/A">A</a><p>70% acertaram</p>`;
    const out = previousHtmlRegressions(prev, "<p>novo</p>", { previousBox: BOX_OLD, nextBox: null }).join(" | ");
    assert.match(out, /link de voto/);
    assert.match(out, /acertaram/);
  });

  it("extractProdutoBoxText acha o box entre D2 e D3 (e só ele)", () => {
    const draft = `**DESTAQUE 1 | A**\n\num.\n\n---\n\n**DESTAQUE 2 | B**\n\ndois.\n\n---\n\n${BOX_OLD}\n---\n\n**DESTAQUE 3 | C**\n\ntres.\n`;
    const box = extractProdutoBoxText(draft) ?? "";
    assert.match(box, /Aula gratuita/);
    assert.doesNotMatch(box, /DESTAQUE 3|dois\./);
    assert.equal(extractProdutoBoxText("**DESTAQUE 1 | A**\n\num.\n"), null);
  });

  it("ponta a ponta: runMonthlyPreview estrito com o box antigo informado grava; sem ele, reprova e nada é gravado", async () => {
    const root = mkdtempSync(join(tmpdir(), "troca-box-16169-"));
    const dir = join(root, "data", "monthly", CYCLE);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const draft = "**DESTAQUE 1 | A**\n\nTexto um.\n\n---\n\n**DESTAQUE 2 | B**\n\nTexto dois.\n\n---\n\n**DIVULGAÇÃO**\n\nNovo produto [Quero](https://pay.example.test/novo)\n\n---\n\n**DESTAQUE 3 | C**\n\nTexto tres.\n";
    writeFileSync(join(dir, "draft.md"), draft);
    const livePath = join(dir, "_internal", "cloudflare-preview.html");
    const live = `<html><a href="${KV("box-aula.jpg")}">capa</a><a href="${P("aula", UTM)}">box</a></html>`;
    writeFileSync(livePath, live);
    const deps: PreviewDeps = {
      uploadEia: async () => ({}),
      uploadDestaques: async () => ({}),
      uploadLivros: async () => undefined,
      fetchPrevResultLine: async () => null,
      relink: (html) => ({ html, relinked: 0, servico: 0, naoMapeado: 0, campaign: "c", log: [], skipped: [], beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0, semUrlEdicao: 0, edicoesSemUrl: [], ambiguous: [], resolverNotes: [] }),
    };
    const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
      const orig = console.error;
      console.error = () => {};
      try {
        return await fn();
      } finally {
        console.error = orig;
      }
    };
    const sem = await quiet(() => runMonthlyPreview({ cycle: CYCLE, monthlyDir: dir, root, dryRun: false, strict: true, deps }));
    assert.equal(sem.ok, false);
    assert.equal(readFileSync(livePath, "utf8"), live, "reprovado não grava");
    const com = await quiet(() => runMonthlyPreview({ cycle: CYCLE, monthlyDir: dir, root, dryRun: false, strict: true, previousBox: BOX_OLD, deps }));
    assert.deepEqual(com.problems, []);
    assert.equal(com.ok, true);
    assert.match(readFileSync(livePath, "utf8"), /Novo produto/);
    rmSync(root, { recursive: true, force: true });
  });

  it("--previous-box-body só vale junto com --require-images (caminho manual intacto)", () => {
    assert.match(previewFlagsProblem({ strict: false, dryRun: false, hasPreviousBox: true, previousBox: "x" }) ?? "", /só vale junto com --require-images/);
    assert.match(previewFlagsProblem({ strict: true, dryRun: false, hasPreviousBox: true }) ?? "", /exige o texto/);
    assert.equal(previewFlagsProblem({ strict: true, dryRun: false, hasPreviousBox: true, previousBox: "x" }), null);
    assert.equal(previewFlagsProblem({ strict: false, dryRun: false, hasPreviousBox: false }), null);
    assert.match(previewFlagsProblem({ strict: true, dryRun: true, hasPreviousBox: false }) ?? "", /não combina com --dry-run/);
  });
});

describe("#16169 item 2: o rollback só desfaz o que a troca gravou", () => {
  const AULA = `<!--\nexpires: 2026-12-17\n-->\n\nAula gratuita de 17/12\n\n[Quero a aula](https://diar.ia.br/aula?utm_source=diaria)\n`;
  const NEWS65 = `<!--\nexpires: 2026-12-31\ncupom: NEWS65\n-->\n\n**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)\n`;
  const CONFIG = { monthly_produto_box: { snippet: "news65.md", schedule: [{ snippet: "aula.md", until: "2026-12-17" }], utm_source: "clarice" } };
  const OLD_DRAFT = "**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula gratuita de 17/12\n\n→ [Quero a aula](https://diar.ia.br/aula?utm_source=clarice)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n";
  const OLD_HTML = "<html>HTML antigo com imagens</html>";
  const EDIT = "\n\nParagrafo novo que o editor escreveu.\n";

  function setupBox() {
    const root = mkdtempSync(join(tmpdir(), "rollback-16169-"));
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
  const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");
  const record = (dir: string) => JSON.parse(read(dir, `_internal/${PRODUTO_BOX_RECORD}`)).snippet as string;
  const ok = { ok: true, detail: "ok" };
  const count = (s: string, sub: string) => s.split(sub).length - 1;

  it("snippet renomeado com o MESMO corpo: atualiza só o registro, sem tocar draft/HTML nem renderizar", () => {
    const { root, dir } = setupBox();
    writeFileSync(join(root, "data", "snippets", "aula-mensal.md"), AULA.replace("<!--\n", "<!--\ncopia sem tag\n"));
    writeFileSync(join(root, "platform.config.json"), JSON.stringify({ monthly_produto_box: { snippet: "aula-mensal.md", utm_source: "clarice" } }));
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-15", {
      rootDir: root,
      renderPreview: () => {
        throw new Error("não devia renderizar");
      },
    });
    assert.deepEqual(r, { status: "fresh", message: null });
    assert.equal(record(dir), "aula-mensal.md");
    assert.equal(read(dir, "draft.md"), OLD_DRAFT);
    assert.equal(read(dir, "_internal/cloudflare-preview.html"), OLD_HTML);
    rmSync(root, { recursive: true, force: true });
  });

  it("editor salvou o draft (com o box novo + edição) durante o render que falhou: o draft é preservado e o relatório diz o que conferir", () => {
    const { root, dir } = setupBox();
    let seenBox: string | null = "(nao chamado)";
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: (_c, ctx) => {
        seenBox = ctx?.previousBox ?? null;
        writeFileSync(join(dir, "draft.md"), read(dir, "draft.md") + EDIT); // o editor salva durante o upload
        return { ok: false, detail: "exit 1: preview reprovado (modo estrito)" };
      },
    });
    assert.equal(r.status, "failed");
    assert.match(seenBox ?? "", /Aula gratuita de 17\/12/, "o render recebe o box que está saindo");
    assert.match(read(dir, "draft.md"), /Paragrafo novo que o editor escreveu/, "a edição do editor sobrevive");
    assert.match(read(dir, "draft.md"), /NEWS65/);
    assert.equal(record(dir), "aula.md", "registro volta: o próximo envio tenta de novo");
    assert.equal(read(dir, "_internal/cloudflare-preview.html"), OLD_HTML);
    assert.match(r.message ?? "", /^ATENCAO:/);
    assert.match(r.message ?? "", /draft\.md mudou depois da troca.*NAO foi restaurado.*conferir o box entre D2 e D3/);
    assert.match(r.message ?? "", /Voltaram ao estado anterior: produto-box\.json/);
    assert.doesNotMatch(r.message ?? "", /Draft, registro e HTML voltaram ao estado anterior/, "não afirma o que não aconteceu");

    // a tentativa seguinte funciona: reaplica o box sobre o draft como está e não duplica nem perde texto
    const r2 = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: () => ok });
    assert.equal(r2.status, "refreshed");
    assert.equal(record(dir), "news65.md");
    assert.match(read(dir, "draft.md"), /Paragrafo novo que o editor escreveu/);
    assert.equal(count(read(dir, "draft.md"), "Um assistente que escreve seus posts"), 1);
    assert.equal(count(read(dir, "draft.md"), "Aula gratuita"), 0);
    rmSync(root, { recursive: true, force: true });
  });

  it("editor salvou uma cópia antiga do draft (box antigo + edição): preservada; a tentativa seguinte troca o box e mantém a edição", () => {
    const { root, dir } = setupBox();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(join(dir, "draft.md"), OLD_DRAFT + EDIT); // editor tinha o draft antigo aberto
        return { ok: false, detail: "exit 1: x" };
      },
    });
    assert.equal(r.status, "failed");
    assert.equal(read(dir, "draft.md"), OLD_DRAFT + EDIT);
    assert.match(r.message ?? "", /draft\.md mudou depois da troca/);
    const r2 = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: () => ok });
    assert.equal(r2.status, "refreshed");
    assert.match(read(dir, "draft.md"), /Paragrafo novo que o editor escreveu/);
    assert.match(read(dir, "draft.md"), /Um assistente que escreve seus posts/);
    assert.doesNotMatch(read(dir, "draft.md"), /Aula gratuita/);
    rmSync(root, { recursive: true, force: true });
  });

  it("o catch (renderPreview que lança) também preserva o draft alterado", () => {
    const { root, dir } = setupBox();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(join(dir, "draft.md"), read(dir, "draft.md") + EDIT);
        throw new Error("spawn quebrou");
      },
    });
    assert.equal(r.status, "failed");
    assert.match(read(dir, "draft.md"), /Paragrafo novo que o editor escreveu/);
    assert.equal(record(dir), "aula.md");
    assert.match(r.message ?? "", /spawn quebrou.*draft\.md mudou depois da troca.*NAO foi restaurado/);
    rmSync(root, { recursive: true, force: true });
  });

  it("registro alterado por outra via depois da troca: preservado e avisado; o draft da troca volta", () => {
    const { root, dir } = setupBox();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "news65.md", editado: "a mao" }));
        return { ok: false, detail: "exit 1: x" };
      },
    });
    assert.equal(r.status, "failed");
    assert.equal(JSON.parse(read(dir, `_internal/${PRODUTO_BOX_RECORD}`)).editado, "a mao");
    assert.equal(read(dir, "draft.md"), OLD_DRAFT);
    assert.match(r.message ?? "", /produto-box\.json mudou fora da troca e NAO foi restaurado/);
    assert.match(r.message ?? "", /Voltaram ao estado anterior: draft\.md/);
    rmSync(root, { recursive: true, force: true });
  });

  it("HTML regravado fora da janela do render (mtime antigo) é preservado; o que o filho gravou na janela volta", () => {
    const { root, dir } = setupBox();
    const htmlPath = join(dir, "_internal", "cloudflare-preview.html");
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(htmlPath, "<html>regerado por outra via</html>");
        const old = new Date(Date.now() - 600_000);
        utimesSync(htmlPath, old, old);
        writeFileSync(join(dir, "_internal", "public-images.json"), '{"images":{"d1":"filho"}}'); // dentro da janela
        return { ok: false, detail: "exit 1: x" };
      },
    });
    assert.equal(r.status, "failed");
    assert.equal(read(dir, "_internal/cloudflare-preview.html"), "<html>regerado por outra via</html>");
    assert.equal(read(dir, "_internal/public-images.json"), '{"images":{}}');
    assert.match(r.message ?? "", /cloudflare-preview\.html foi regravado fora desta troca e NAO foi restaurado/);
    rmSync(root, { recursive: true, force: true });
  });

  it("sem mudança alheia, o rollback segue completo (mensagem de sempre)", () => {
    const { root, dir } = setupBox();
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: () => ({ ok: false, detail: "exit 1: x" }) });
    assert.equal(r.status, "failed");
    assert.equal(read(dir, "draft.md"), OLD_DRAFT);
    assert.equal(record(dir), "aula.md");
    assert.match(r.message ?? "", /Draft, registro e HTML voltaram ao estado anterior/);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("#16164: o render real tem limite de tempo", () => {
  /** Raiz temporária com um `scripts/monthly-preview-cloudflare.ts` FALSO (nunca o real). */
  function fakeRoot(scriptBody: string): string {
    const root = mkdtempSync(join(tmpdir(), "render-timeout-16164-"));
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "monthly-preview-cloudflare.ts"), scriptBody);
    symlinkSync(resolve(import.meta.dirname, "..", "node_modules"), join(root, "node_modules"), "dir"); // só para o `--import tsx`
    return root;
  }
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  it("filho que não termina: ok:false dentro do limite, morto, e sem gravar depois do rollback", async () => {
    // #16313: a tentativa só vale se o filho SINALIZOU que subiu (gravou o
    // `pid`) antes do kill. Morto ainda no boot do tsx (máquina carregada),
    // o limite dobra; os relógios do filho contam a partir do sinal.
    const root = fakeRoot(`
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.FAKE_PID_FILE, String(process.pid));
      setTimeout(() => writeFileSync(process.env.FAKE_LATE_FILE, "gravou depois"), Number(process.env.FAKE_LATE_MS));
      setTimeout(() => process.exit(0), 120000);
    `);
    process.env.FAKE_PID_FILE = join(root, "pid");
    process.env.FAKE_LATE_FILE = join(root, "late.html");
    let timeoutMs = 800;
    let r: { ok: boolean; detail?: string };
    let took: number;
    for (;;) {
      process.env.FAKE_LATE_MS = String(timeoutMs + 1500);
      const t0 = Date.now();
      r = realRenderPreview(root, { timeoutMs })(CYCLE);
      took = Date.now() - t0;
      if (existsSync(join(root, "pid")) || timeoutMs >= 25_600) break;
      timeoutMs *= 2;
    }
    assert.ok(existsSync(join(root, "pid")), `o filho não subiu nem com ${timeoutMs} ms`);
    assert.equal(r.ok, false);
    assert.match(r.detail ?? "", /nao terminou em \d+s e foi encerrado \(SIGKILL\)/);
    assert.ok(took < 100_000, `devolveu em ${took} ms, antes de o filho terminar sozinho`);
    const pid = Number(readFileSync(join(root, "pid"), "utf8"));
    assert.throws(() => process.kill(pid, 0), /ESRCH/, "o filho já morreu quando o spawnSync devolve");
    await sleep(timeoutMs + 1800);
    assert.equal(existsSync(join(root, "late.html")), false, "nada é gravado depois do kill");
    delete process.env.FAKE_PID_FILE;
    delete process.env.FAKE_LATE_FILE;
    delete process.env.FAKE_LATE_MS;
    rmSync(root, { recursive: true, force: true });
  });

  it("render legítimo dentro do limite segue ok e o box que sai vai como --previous-box-body", () => {
    const root = fakeRoot(`
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify(process.argv.slice(2)));
      console.log(JSON.stringify({ warnings: ["aviso do filho"] }));
    `);
    process.env.FAKE_ARGV_FILE = join(root, "argv.json");
    const r = realRenderPreview(root, { timeoutMs: 20_000 })(CYCLE, { previousBox: "**DIVULGAÇÃO**\n\nbox que sai" });
    assert.equal(r.ok, true);
    assert.deepEqual(r.warnings, ["aviso do filho"]);
    const argv = JSON.parse(readFileSync(join(root, "argv.json"), "utf8")) as string[];
    assert.ok(argv.includes("--require-images"));
    assert.equal(argv[argv.indexOf("--previous-box-body") + 1], "**DIVULGAÇÃO**\n\nbox que sai");
    // sem box: o argumento não vai
    realRenderPreview(root, { timeoutMs: 20_000 })(CYCLE, { previousBox: null });
    assert.ok(!(JSON.parse(readFileSync(join(root, "argv.json"), "utf8")) as string[]).includes("--previous-box-body"));
    delete process.env.FAKE_ARGV_FILE;
    rmSync(root, { recursive: true, force: true });
  });

  it("estouro do limite na troca: a troca é desfeita e o relatório diz que o preview foi encerrado", () => {
    const root = fakeRoot(`setTimeout(() => process.exit(0), 6000);`);
    mkdirSync(join(root, "data", "monthly", CYCLE, "_internal"), { recursive: true });
    mkdirSync(join(root, "data", "snippets"), { recursive: true });
    const dir = join(root, "data", "monthly", CYCLE);
    writeFileSync(join(root, "data", "snippets", "aula.md"), "<!--\nexpires: 2026-12-17\n-->\n\nAula\n\n[Quero](https://diar.ia.br/aula)\n");
    writeFileSync(join(root, "data", "snippets", "news65.md"), "<!--\nexpires: 2026-12-31\n-->\n\n**DIVULGAÇÃO**\n\nNovo\n\n→ [Quero](https://pay.example.test/x)\n");
    const OLD = "**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula\n\n→ [Quero](https://diar.ia.br/aula)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n";
    writeFileSync(join(dir, "draft.md"), OLD);
    writeFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "aula.md" }));
    writeFileSync(join(root, "platform.config.json"), JSON.stringify({ monthly_produto_box: { snippet: "news65.md", schedule: [{ snippet: "aula.md", until: "2026-12-17" }] } }));
    const res = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: realRenderPreview(root, { timeoutMs: 700 }) });
    assert.equal(res.status, "failed");
    assert.match(res.message ?? "", /DESFEITA.*nao terminou em 1s e foi encerrado/);
    assert.equal(readFileSync(join(dir, "draft.md"), "utf8"), OLD);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("#16169 revisão: o box a descontar é o do HTML no ar, não o do draft", () => {
  const IMG_BOX = KV("box-aula.jpg");
  const AULA = `<!--\nexpires: 2026-12-17\n-->\n\nAula gratuita de 17/12 ![capa](${IMG_BOX})\n\n[Quero a aula](https://diar.ia.br/aula?utm_source=diaria)\n`;
  const NEWS65 = `<!--\nexpires: 2026-12-31\ncupom: NEWS65\n-->\n\n**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)\n`;
  const CONFIG = { monthly_produto_box: { snippet: "news65.md", schedule: [{ snippet: "aula.md", until: "2026-12-17" }], utm_source: "clarice" } };
  const OLD_DRAFT = `**DESTAQUE 1 | A**\n\nT1.\n\n---\n\n**DESTAQUE 2 | B**\n\nT2.\n\n---\n\n**DIVULGAÇÃO**\n\nAula gratuita de 17/12 ![capa](${IMG_BOX})\n\n→ [Quero a aula](https://diar.ia.br/aula?utm_source=clarice)\n\n---\n\n**DESTAQUE 3 | C**\n\nT3.\n`;
  const LIVE_HTML = `<html><img src="${KV("04-d1-2x1.jpg")}"><a href="${IMG_BOX}">capa</a></html>`;
  const EDIT = "\n\nParagrafo novo que o editor escreveu.\n";
  const DEPS: PreviewDeps = {
    uploadEia: async () => ({}),
    uploadDestaques: async () => ({ 1: KV("04-d1-2x1.jpg") }),
    uploadLivros: async () => undefined,
    fetchPrevResultLine: async () => null,
    relink: (html) => ({ html, relinked: 0, servico: 0, naoMapeado: 0, campaign: "c", log: [], skipped: [], beehiivNormalizados: 0, pollNormalizados: 0, ctaSuffixRemovidos: 0, semUrlEdicao: 0, edicoesSemUrl: [], ambiguous: [], resolverNotes: [] }),
  };

  function setup(opts: { snippets?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), "prevbox-16169-"));
    const dir = join(root, "data", "monthly", CYCLE);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    mkdirSync(join(root, "data", "snippets"), { recursive: true });
    if (opts.snippets !== false) writeFileSync(join(root, "data", "snippets", "aula.md"), AULA);
    writeFileSync(join(root, "data", "snippets", "news65.md"), NEWS65);
    writeFileSync(join(dir, "_internal", PRODUTO_BOX_RECORD), JSON.stringify({ snippet: "aula.md", expires: "2026-12-17" }));
    writeFileSync(join(dir, "draft.md"), OLD_DRAFT);
    writeFileSync(join(dir, "_internal", "cloudflare-preview.html"), LIVE_HTML);
    writeFileSync(join(root, "platform.config.json"), JSON.stringify(CONFIG));
    return { root, dir };
  }
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const orig = console.error;
    console.error = () => {};
    try {
      return await fn();
    } finally {
      console.error = orig;
    }
  };

  it("tentativa 1 falha com o editor salvando o draft já com o box novo; a 2 (preview estrito real) termina refreshed", async () => {
    const { root, dir } = setup();
    const r1 = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: () => {
        writeFileSync(join(dir, "draft.md"), readFileSync(join(dir, "draft.md"), "utf8") + EDIT);
        return { ok: false, detail: "exit 1: x" };
      },
    });
    assert.equal(r1.status, "failed");
    assert.match(readFileSync(join(dir, "draft.md"), "utf8"), /NEWS65/, "draft preservado já tem o box novo");

    let captured: string | null | undefined;
    const r2 = refreshStaleProdutoBox(CYCLE, "2026-12-19", {
      rootDir: root,
      renderPreview: (_c, ctx) => {
        captured = ctx?.previousBox;
        return { ok: true, detail: "ok" };
      },
    });
    assert.equal(r2.status, "refreshed");
    assert.match(captured ?? "", /Aula gratuita de 17\/12/, "desconta o box do HTML no ar (snippet do registro), não o do draft");
    assert.doesNotMatch(captured ?? "", /assistente/);
    assert.match(readFileSync(join(dir, "draft.md"), "utf8"), /Paragrafo novo que o editor escreveu/);

    // o preview estrito real, com o box informado, aceita a troca contra o HTML antigo no ar
    const real = await quiet(() => runMonthlyPreview({ cycle: CYCLE, monthlyDir: dir, root, dryRun: false, strict: true, previousBox: captured, deps: DEPS }));
    assert.deepEqual(real.problems, []);
    assert.equal(real.ok, true);
    rmSync(root, { recursive: true, force: true });
  });

  it("draft com os dois boxes: usa só o snippet antigo (não soma as fontes)", () => {
    const { root, dir } = setup();
    writeFileSync(join(dir, "draft.md"), OLD_DRAFT.replace("---\n\n**DESTAQUE 3", `---\n\n**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)\n\n---\n\n**DESTAQUE 3`));
    let captured: string | null | undefined;
    refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: (_c, ctx) => ((captured = ctx?.previousBox), { ok: true, detail: "ok" }) });
    assert.match(captured ?? "", /Aula gratuita/);
    assert.equal((captured ?? "").split(IMG_BOX).length - 1, 1, "a imagem do box antigo conta uma vez só");
    rmSync(root, { recursive: true, force: true });
  });

  it("draft com o box antigo (caso normal): usa o box do draft; sem box no slot, cai no snippet antigo", () => {
    const a = setup();
    let c1: string | null | undefined;
    refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: a.root, renderPreview: (_c, ctx) => ((c1 = ctx?.previousBox), { ok: true, detail: "ok" }) });
    assert.match(c1 ?? "", /Aula gratuita/);
    rmSync(a.root, { recursive: true, force: true });
    const b = setup();
    writeFileSync(join(b.dir, "draft.md"), OLD_DRAFT.replace(/\*\*DIVULGAÇÃO\*\*[\s\S]*?\n---\n\n(?=\*\*DESTAQUE 3)/, ""));
    let c2: string | null | undefined = "(nao chamado)";
    refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: b.root, renderPreview: (_c, ctx) => ((c2 = ctx?.previousBox), { ok: true, detail: "ok" }) });
    assert.match(c2 ?? "", /Aula gratuita|^$/, "sem box no draft vale o snippet antigo");
    rmSync(b.root, { recursive: true, force: true });
  });

  it("snippet antigo ausente e draft já com o box novo: avisa na mensagem, não lança", () => {
    const { root, dir } = setup({ snippets: false });
    writeFileSync(join(dir, "draft.md"), OLD_DRAFT.replace(/\*\*DIVULGAÇÃO\*\*[\s\S]*?\n---\n\n(?=\*\*DESTAQUE 3)/, `**DIVULGAÇÃO**\n\nUm assistente que escreve seus posts\n\n→ [Quero montar meu assistente](https://pay.hotmart.com/U107768057V?off=lhwtb1jf&offDiscount=NEWS65)\n\n---\n\n`));
    let captured: string | null | undefined = "(nao chamado)";
    const r = refreshStaleProdutoBox(CYCLE, "2026-12-19", { rootDir: root, renderPreview: (_c, ctx) => ((captured = ctx?.previousBox), { ok: true, detail: "ok" }) });
    assert.equal(captured, null);
    assert.equal(r.status, "refreshed");
    assert.match(r.message ?? "", /box antigo \(aula\.md\) nao foi encontrado.*pode reprovar/);
    rmSync(root, { recursive: true, force: true });
  });

  it("o texto do box em argv nunca vira opção nem ciclo: --cycle vence e `--` inicial não é enviado", () => {
    const argv = ["--cycle", CYCLE, "--require-images", "--previous-box-body", "**DIVULGAÇÃO**\n\n2611 --dry-run [a](https://x.test)"];
    assert.equal(parseMonthlyCycleArg(argv), CYCLE);
    assert.equal(argv.includes("--dry-run"), false);
    assert.equal(argv.includes("--require-images"), true);
    const root = mkdtempSync(join(tmpdir(), "argv-16169-"));
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "monthly-preview-cloudflare.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(process.env.FAKE_ARGV_FILE, JSON.stringify(process.argv.slice(2)));\n`);
    symlinkSync(resolve(import.meta.dirname, "..", "node_modules"), join(root, "node_modules"), "dir");
    process.env.FAKE_ARGV_FILE = join(root, "argv.json");
    realRenderPreview(root, { timeoutMs: 20_000 })(CYCLE, { previousBox: "--dry-run" });
    assert.ok(!(JSON.parse(readFileSync(join(root, "argv.json"), "utf8")) as string[]).includes("--previous-box-body"));
    delete process.env.FAKE_ARGV_FILE;
    rmSync(root, { recursive: true, force: true });
  });
});
