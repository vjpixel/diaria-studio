/**
 * test/plano-gratuito-selo-manual-bolso-14538.test.ts (#14538)
 *
 * Selo "Plano gratuito: sim/não" no Manual de Bolso (o 3º formato; Claude em
 * Dia e Atualiza AI estão em `plano-gratuito-selo-14538.test.ts`):
 *   - lint do guia (`guideSeloProblems`): link oficial, trecho literal entre
 *     aspas, trecho que fala do plano na direção do valor e, com o texto da
 *     página, trecho presente na fonte; "Alternativa gratuita" sem selo;
 *   - CLI `check-plano-gratuito-selo.ts` (busca da página injetada, `--offline`);
 *   - gate da publicação (`publish-manual-de-bolso.ts`): selo sem fonte, trecho
 *     fora da página ou HTML com selo a mais recusam ANTES de gravar no KV,
 *     também no dry-run.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  countHtmlSelos,
  guideHasTopSelo,
  guideSeloProblems,
  guideSeloSourceUrls,
  parseGuideSelos,
  planoGratuitoSourceText,
} from "../scripts/lib/plano-gratuito-selo.ts";
import { isPlanoGratuitoSourceUrl } from "../scripts/lib/plano-gratuito-fontes.ts";
import { checkGuideSelos } from "../scripts/lib/plano-gratuito-guia.ts";
import { main as checkGuideMain } from "../scripts/check-plano-gratuito-selo.ts";
import {
  checkManualDeBolsoSelos,
  pickManualDeBolsoMarkdown,
  runPublishManualDeBolso,
  type PublishManualDeBolsoDeps,
} from "../scripts/publish-manual-de-bolso.ts";

const PRICING = "https://claude.com/pricing";
const FREE_TRECHO = "Free plan includes chat on web, iOS and Android";
const PAID_TRECHO = "Projects are available on Pro and Max plans";
const PAGE_HTML = `<html><body><script>var x = "lixo";</script><h1>Plans</h1><p>${FREE_TRECHO}.</p><p>${PAID_TRECHO}.</p></body></html>`;

const pages = (map: Record<string, string | null>) => new Map(Object.entries(map).map(([u, h]) => [u, h === null ? null : planoGratuitoSourceText(h)]));

const GUIA_OK = [
  "# Guia de prompts",
  "",
  "Plano gratuito: sim",
  `Fonte: ${PRICING} — “${FREE_TRECHO}”`,
  "",
  "## Passo 1",
  "",
  `Use Projetos. Plano gratuito: não (fonte: ${PRICING}, "${PAID_TRECHO}")`,
  "",
  `Alternativa gratuita: colar o contexto no início da conversa. Plano gratuito: sim`,
  `Fonte: ${PRICING} "${FREE_TRECHO}"`,
  "",
].join("\n");

describe("Manual de Bolso: leitura dos selos do guia (#14538)", () => {
  it("lê valor, trecho, links e alternativa, na linha do selo ou na linha Fonte", () => {
    const s = parseGuideSelos(GUIA_OK);
    assert.equal(s.length, 3);
    assert.deepEqual(
      s.map((x) => [x.line, x.valor, x.trecho, x.urls, x.alternativa]),
      [
        [3, "sim", FREE_TRECHO, [PRICING], false],
        [8, "nao", PAID_TRECHO, [PRICING], false],
        [10, "sim", FREE_TRECHO, [PRICING], true],
      ],
    );
    assert.deepEqual(guideSeloSourceUrls(GUIA_OK), [PRICING]);
  });

  it("selo no topo = antes da primeira seção ##", () => {
    assert.equal(guideHasTopSelo(GUIA_OK), true);
    assert.equal(guideHasTopSelo("# Guia\n\n## Passo 1\n\nPlano gratuito: sim"), false);
  });

  it("o texto da página tira script, tags e entidades", () => {
    const t = planoGratuitoSourceText("<p>Free&nbsp;plan &amp; Pro&#8217;s</p><script>x</script>");
    assert.equal(t, "Free plan & Pro’s");
  });

  it("conta os selos do HTML gerado", () => {
    assert.equal(countHtmlSelos("<p>Plano gratuito: sim</p><li>x <b>Plano gratuito:</b> não</li>"), 2);
    assert.equal(countHtmlSelos("<p>sem selo</p>"), 0);
  });
});

describe("Manual de Bolso: lint do guia (#14538)", () => {
  it("guia com link oficial e trecho literal da página passa", () => {
    assert.deepEqual(guideSeloProblems(GUIA_OK, isPlanoGratuitoSourceUrl, { sourceTextsByUrl: pages({ [PRICING]: PAGE_HTML }) }), []);
  });

  it("selo sem link, ou com link não oficial, é recusado", () => {
    assert.match(guideSeloProblems("Plano gratuito: sim\n\nTexto do guia.", isPlanoGratuitoSourceUrl)[0], /sem fonte/);
    assert.match(guideSeloProblems(`Plano gratuito: sim (fonte: https://techcrunch.com/x, "${FREE_TRECHO}")`, isPlanoGratuitoSourceUrl)[0], /não é oficial/);
  });

  it("selo com link oficial mas sem o trecho entre aspas é recusado (selo sem fonte)", () => {
    const p = guideSeloProblems(`Plano gratuito: sim (fonte: ${PRICING})`, isPlanoGratuitoSourceUrl);
    assert.ok(p.some((x) => /sem fonte \(falta o trecho/.test(x)), p.join("\n"));
  });

  it("trecho que não está na página é recusado (suposição)", () => {
    const md = `Plano gratuito: sim\nFonte: ${PRICING} "Free users get everything for free forever"`;
    const p = guideSeloProblems(md, isPlanoGratuitoSourceUrl, { sourceTextsByUrl: pages({ [PRICING]: PAGE_HTML }) });
    assert.ok(p.some((x) => /não está na fonte/.test(x)), p.join("\n"));
  });

  it("fonte que não abriu deixa o selo sem fonte verificável", () => {
    const p = guideSeloProblems(GUIA_OK, isPlanoGratuitoSourceUrl, { sourceTextsByUrl: pages({ [PRICING]: null }) });
    assert.ok(p.some((x) => /sem fonte verificável/.test(x)), p.join("\n"));
  });

  it("trecho na direção errada é recusado", () => {
    const sim = guideSeloProblems(`Plano gratuito: sim (fonte: ${PRICING}, "${PAID_TRECHO}")`, isPlanoGratuitoSourceUrl);
    assert.ok(sim.some((x) => /não menciona o plano gratuito/.test(x)), sim.join("\n"));
    const nao = guideSeloProblems(`Plano gratuito: não (fonte: ${PRICING}, "${FREE_TRECHO}")`, isPlanoGratuitoSourceUrl);
    assert.ok(nao.some((x) => /não menciona plano pago/.test(x)), nao.join("\n"));
  });

  it("alternativa gratuita sem selo, ou com selo 'não', é recusada", () => {
    const semSelo = guideSeloProblems("## Passo 1\n\nAlternativa gratuita: usar o Gemini.", isPlanoGratuitoSourceUrl);
    assert.match(semSelo[0], /Alternativa gratuita" sem o selo/);
    const comNao = guideSeloProblems(`Alternativa gratuita: X. Plano gratuito: não (fonte: ${PRICING}, "${PAID_TRECHO}")`, isPlanoGratuitoSourceUrl);
    assert.ok(comNao.some((x) => /precisa ser "Plano gratuito: sim"/.test(x)), comNao.join("\n"));
  });

  it("checkGuideSelos busca cada fonte uma vez e confere o trecho contra a página", async () => {
    const buscadas: string[] = [];
    const r = await checkGuideSelos(GUIA_OK, async (u) => {
      buscadas.push(u);
      return PAGE_HTML;
    });
    assert.deepEqual(r, { problems: [], semSeloNoTopo: false });
    assert.deepEqual(buscadas, [PRICING]);
  });
});

describe("Manual de Bolso: CLI check-plano-gratuito-selo (#14538)", () => {
  it("sai 1 com selo sem fonte, 0 com fonte conferida, 2 em uso errado", async () => {
    const dir = mkdtempSync(join(tmpdir(), "selo-guia-"));
    const bad = join(dir, "bad.md");
    const good = join(dir, "good.md");
    const fora = join(dir, "fora.md");
    writeFileSync(bad, "# Guia\nPlano gratuito: sim\n");
    writeFileSync(good, GUIA_OK);
    writeFileSync(fora, `# Guia\nPlano gratuito: sim\nFonte: ${PRICING} "Free users get everything for free forever"\n`);
    const page = async () => PAGE_HTML;
    const err = console.error;
    const log = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      assert.equal(await checkGuideMain(["--file", bad], page), 1);
      assert.equal(await checkGuideMain(["--file", good], page), 0);
      assert.equal(await checkGuideMain(["--file", fora], page), 1);
      // --offline não busca a página: o trecho fora dela passa (com aviso), o resto segue travado.
      assert.equal(await checkGuideMain(["--file", fora, "--offline"], async () => assert.fail("não devia buscar")), 0);
      assert.equal(await checkGuideMain(["--file", bad, "--offline"], page), 1);
      assert.equal(await checkGuideMain([], page), 2);
    } finally {
      console.error = err;
      console.log = log;
    }
  });
});

// ── Gate da publicação ────────────────────────────────────────────────────

const DIR = "/guias/2612-guia-de-prompts";
const PDF = Buffer.from("%PDF-1.4 fake");
const htmlFrom = (md: string) => `<html><body>${md.split("\n").map((l) => `<p>${l}</p>`).join("")}</body></html>`;

function pubDeps(opts: { files: string[]; md?: string; html: string; page?: string | null }) {
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: PublishManualDeBolsoDeps = {
    rootDir: "/repo",
    // `resolve` vira `C:\guias\...` no Windows: compara pelo fim do caminho.
    exists: (p) => p.replace(/\\/g, "/").endsWith(DIR),
    listDir: () => opts.files,
    readText: (p) => (p.endsWith(".md") ? (opts.md ?? "") : opts.html),
    readBytes: () => new Uint8Array(PDF),
    loadEnv: () => calls.push("env"),
    namespaceId: () => "ns",
    upload: async (_v, key) => {
      calls.push(`upload ${key}`);
    },
    read: async () => null,
    fetchSourceHtml: async (u) => {
      calls.push(`fetch ${u}`);
      return opts.page === undefined ? PAGE_HTML : opts.page;
    },
    log: (m) => logs.push(m),
    out: () => {},
  };
  return { deps, calls, logs };
}

describe("Manual de Bolso: gate do selo em publish-manual-de-bolso (#14538)", () => {
  it("guia com selo conferido passa no dry-run (busca a fonte, não grava)", async () => {
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md: GUIA_OK, html: htmlFrom(GUIA_OK) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR], t.deps), 0, t.logs.join("\n"));
    assert.deepEqual(t.calls, [`fetch ${PRICING}`]);
  });

  it("selo sem fonte recusa com exit 2 antes de qualquer gravação, também no --push", async () => {
    const md = "# Guia\n\nPlano gratuito: sim\n\n## Passo 1\n";
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md, html: htmlFrom(md) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 2);
    assert.ok(!t.calls.some((c) => c === "env" || c.startsWith("upload")), t.calls.join(","));
    assert.match(t.logs.join("\n"), /selo de plano gratuito recusado/);
  });

  it("trecho que não está na página recusa o --push", async () => {
    const md = `Plano gratuito: sim\nFonte: ${PRICING} "Free users get everything for free forever"`;
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md, html: htmlFrom(md) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 2);
    assert.ok(!t.calls.some((c) => c.startsWith("upload")));
  });

  it("HTML com selo a mais que o .md (escrito à mão) é recusado", async () => {
    const r = await checkManualDeBolsoSelos("# Guia\n", "<html><body><p>Plano gratuito: sim</p></body></html>", async () => PAGE_HTML);
    assert.match(r.problems.join("\n"), /HTML tem 1 selo.*\.md tem 0/);
  });

  it("sem .md: HTML com selo é recusado; HTML sem selo só avisa", async () => {
    const comSelo = await checkManualDeBolsoSelos(null, "<p>Plano gratuito: sim</p>", async () => PAGE_HTML);
    assert.match(comSelo.problems[0], /não tem o \.md fonte/);
    const semSelo = await checkManualDeBolsoSelos(null, "<p>guia</p>", async () => PAGE_HTML);
    assert.deepEqual(semSelo.problems, []);
    assert.match(semSelo.warnings[0], /não foi conferido/);
  });

  it("guia sem selo no topo publica, com aviso (sem fonte, fica sem selo)", async () => {
    const md = "# Guia\n\n## Passo 1\n\nTexto.";
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md, html: htmlFrom(md) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR], t.deps), 0);
    assert.match(t.logs.join("\n"), /não diz no topo se roda no plano gratuito/);
  });

  it("mais de um .md na pasta é entrada inválida", async () => {
    assert.equal(pickManualDeBolsoMarkdown(["a.html", "b.pdf"]), null);
    assert.equal(pickManualDeBolsoMarkdown(["guia.md", "a.html", "desktop.ini"]), "guia.md");
    assert.throws(() => pickManualDeBolsoMarkdown(["a.md", "b.md"]), /2 arquivos \.md/);
    const t = pubDeps({ files: ["a.md", "b.md", "guia.html", "guia.pdf"], md: "# x", html: htmlFrom("# x") });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR], t.deps), 2);
  });
});
