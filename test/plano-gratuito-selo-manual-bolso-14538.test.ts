/**
 * test/plano-gratuito-selo-manual-bolso-14538.test.ts (#14538)
 *
 * Selo "Plano gratuito: sim/não" no Manual de Bolso (o 3º formato; Claude em
 * Dia e Atualiza AI estão em `plano-gratuito-selo-14538.test.ts`), mais a
 * direção do trecho na lib comum (fleet da PR #14672):
 *   - direção: "não" com trecho que inclui o gratuito, "sim" com teste grátis,
 *     "todos os planos pagos" ou negação depois de "free", "pro" coloquial;
 *   - leitura do selo no guia: ênfase markdown, âncora de linha (texto
 *     corrido não é selo), "Alternativa gratuita:" só no começo da linha,
 *     trecho da linha Fonte ou do que vem depois do link, `- Fonte:` em lista;
 *   - lint do guia (`guideSeloProblems`): link oficial, trecho literal,
 *     direção, trecho presente na página, fonte que não abre com URL e motivo;
 *   - `checkGuideSelos`: busca só link oficial, modo "offline" explícito;
 *   - CLI `check-plano-gratuito-selo.ts`;
 *   - gate da publicação (`publish-manual-de-bolso.ts`): recusa antes de
 *     gravar, também no dry-run; sequência de valores HTML × .md.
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
  htmlSeloValores,
  htmlSelosForaDeLinha,
  isSeloForaDeLinhaPropria,
  parseGuideSelos,
  planoGratuitoSeloProblems,
  planoGratuitoSourceText,
  trechoCitaPlanoPago,
  trechoIncluiPlanoGratuito,
  type GuideSourceText,
} from "../scripts/lib/plano-gratuito-selo.ts";
import { isPlanoGratuitoSourceUrl } from "../scripts/lib/plano-gratuito-fontes.ts";
import { checkGuideSelos, type FetchSourceHtml } from "../scripts/lib/plano-gratuito-guia.ts";
import { main as checkGuideMain } from "../scripts/check-plano-gratuito-selo.ts";
import {
  checkManualDeBolsoSelos,
  pickManualDeBolsoMarkdown,
  runPublishManualDeBolso,
  type PublishManualDeBolsoDeps,
} from "../scripts/publish-manual-de-bolso.ts";

const PRICING = "https://claude.com/pricing";
const HELP = "https://support.claude.com/en/articles/1";
const FREE_TRECHO = "Free plan includes chat on web, iOS and Android";
const PAID_TRECHO = "Projects are available on Pro and Max plans";
const PAGE_HTML = `<html><body><script>var x = "lixo";</script><h1>Plans</h1><p>${FREE_TRECHO}.</p><p>${PAID_TRECHO}.</p></body></html>`;
const okFetch: FetchSourceHtml = async () => ({ html: PAGE_HTML });

const pages = (map: Record<string, string | { erro: string }>) =>
  new Map<string, GuideSourceText>(
    Object.entries(map).map(([u, h]) => [u, typeof h === "string" ? { texto: planoGratuitoSourceText(h) } : h]),
  );

const GUIA_OK = [
  "# Guia de prompts",
  "",
  "Plano gratuito: sim",
  `Fonte: ${PRICING} — “${FREE_TRECHO}”`,
  "",
  "## Passo 1",
  "",
  "Use Projetos.",
  `Planos: Pro e Max (fonte: ${PRICING}, "${PAID_TRECHO}")`,
  "",
  `Alternativa gratuita: colar o contexto no início da conversa. Plano gratuito: sim`,
  `Fonte: ${PRICING} "${FREE_TRECHO}"`,
  "",
].join("\n");

const lint = (md: string, map?: Record<string, string | { erro: string }>) =>
  guideSeloProblems(md, isPlanoGratuitoSourceUrl, map ? { sourceTextsByUrl: pages(map) } : {});

describe("direção do trecho na lib comum (#14538, fleet #14672)", () => {
  const check = (valor: "sim" | "nao", trecho: string) =>
    planoGratuitoSeloProblems({ valor, trecho }, { url: PRICING, isOfficialUrl: () => true, sourceTexts: [trecho], where: "item" });

  it("A: 'não' com trecho que inclui o plano gratuito é recusado", () => {
    assert.match(check("nao", "Available on Free, Pro and Max plans").join("\n"), /inclui o plano gratuito/);
    assert.deepEqual(check("nao", "Not available on the Free plan; requires Pro or Max"), []);
  });

  it("B: teste grátis e 'todos os planos pagos' não sustentam 'sim'", () => {
    assert.equal(trechoIncluiPlanoGratuito("Start a free trial of Claude Max today"), false);
    assert.equal(trechoIncluiPlanoGratuito("Disponível em todos os planos pagos"), false);
    assert.equal(trechoIncluiPlanoGratuito("Available to all paid plans"), false);
    assert.match(check("sim", "Start a free trial of Claude Max today").join("\n"), /não menciona o plano gratuito/);
    assert.notDeepEqual(check("sim", "Disponível em todos os planos pagos"), []);
  });

  it("B: negação depois de 'free' também exclui o gratuito", () => {
    assert.equal(trechoIncluiPlanoGratuito("Free plan users cannot access Projects"), false);
    assert.match(check("sim", "Free plan users cannot access Projects").join("\n"), /exclui o plano gratuito/);
    assert.equal(trechoIncluiPlanoGratuito("Free plan includes chat on web"), true);
    assert.equal(trechoIncluiPlanoGratuito("Disponível em todos os planos, inclusive o gratuito"), true);
  });

  it("re-review 2: perda de acesso, 'no longer' e upgrade obrigatório excluem o gratuito", () => {
    for (const t of [
      "No longer available to free users",
      "Free users will no longer have access",
      "Free users lose access starting today",
      "Free users must upgrade to Pro to access",
      "Free tier users will need to upgrade",
      "Free users need to upgrade to use it",
      "Usuários gratuitos precisam assinar o Pro",
    ]) {
      assert.equal(trechoIncluiPlanoGratuito(t), false, t);
      assert.notDeepEqual(check("sim", t), [], t);
    }
  });

  it("re-review 3: gratuito futuro ou condicional não derruba um 'não' legítimo", () => {
    for (const t of [
      "Available for Pro and Max users, coming soon to Free",
      "Now available on Pro, Max, Team and Enterprise plans, with Free plan support coming later",
      "Disponível para assinantes Pro; usuários gratuitos terão acesso em breve",
      "Available in beta for Max users. Free and Pro users can join the waitlist",
      "Exclusive to Max subscribers; free users will get it later",
      "Claude Code is available on Pro and Max plans; Free users can upgrade",
      "Coming to Pro users first, then free users",
    ]) {
      assert.deepEqual(check("nao", t), [], t);
      assert.notDeepEqual(check("sim", t), [], t);
    }
  });

  it("P3: 'all users on paid plans' e 'todos os usuários de planos pagos' não são o gratuito", () => {
    assert.equal(trechoIncluiPlanoGratuito("Available to all users on paid plans"), false);
    assert.equal(trechoIncluiPlanoGratuito("Disponível para todos os usuários de planos pagos"), false);
    assert.equal(trechoIncluiPlanoGratuito("Available on all plans, including Free, and paid add-ons"), true);
  });

  it("B: 'pro' coloquial não é plano pago; 'Pro' e 'plano Pro' são", () => {
    assert.equal(trechoCitaPlanoPago("a pro tip for better prompts"), false);
    assert.equal(trechoCitaPlanoPago("Available for Pro users"), true);
    assert.equal(trechoCitaPlanoPago("exclusivo do plano pro"), true);
    assert.equal(trechoCitaPlanoPago("only on paid plans"), true);
    assert.match(check("nao", "a pro tip for better prompts here").join("\n"), /não menciona plano pago/);
  });

  it("#14689: 'all free and paid users' não engole o 'free'; 'não' é recusado, 'sim' aceito", () => {
    for (const t of [
      "Available to all free and paid users",
      "Available on all plans including Free and paid tiers",
      "Disponível para todos os usuários gratuitos e pagos",
      "Disponível em todos os planos, gratuitos e pagos",
    ]) {
      assert.equal(trechoIncluiPlanoGratuito(t), true, t);
      assert.match(check("nao", t).join("\n"), /inclui o plano gratuito/, t);
      assert.deepEqual(check("sim", t), [], t);
    }
    // O ramo segue tirando o "todos os planos pagos" de verdade.
    assert.equal(trechoIncluiPlanoGratuito("Available to all users on paid plans"), false);
    assert.equal(trechoIncluiPlanoGratuito("Disponível em todos os planos pagos"), false);
  });

  it("#14679 item 5: negação que não exclui o gratuito não recusa o 'sim'", () => {
    for (const t of [
      "Free plan users don't need to pay for it",
      "Free users don't need to upgrade to use it",
      "Usuários gratuitos não precisam pagar nada",
      "Free users, not just paid ones, can use it",
      "Usuários gratuitos, não só os pagantes, podem usar",
    ]) {
      assert.equal(trechoIncluiPlanoGratuito(t), true, t);
      assert.deepEqual(check("sim", t), [], t);
    }
    // A negação de verdade continua excluindo, também ao lado de uma benigna.
    for (const t of [
      "Free users need to upgrade to use it",
      "Free users don't need to wait: it is not available on the Free plan",
      "Usuários gratuitos não podem usar, só os pagantes",
    ]) {
      assert.equal(trechoIncluiPlanoGratuito(t), false, t);
    }
  });
});

describe("Manual de Bolso: leitura dos selos do guia (#14538)", () => {
  it("lê valor, trecho, links e alternativa", () => {
    assert.deepEqual(
      parseGuideSelos(GUIA_OK).map((x) => [x.line, x.valor, x.trecho, x.urls, x.alternativa]),
      [
        [3, "sim", FREE_TRECHO, [PRICING], false],
        [9, "nao", PAID_TRECHO, [PRICING], false],
        // #15501: a linha `Planos: …` é o "não" do guia.
        [11, "sim", FREE_TRECHO, [PRICING], true],
      ],
    );
    assert.deepEqual(guideSeloSourceUrls(GUIA_OK), [PRICING]);
  });

  it("E: ênfase markdown no selo é lida", () => {
    for (const l of ["**Plano gratuito:** sim", "Plano gratuito: **sim**", "*Plano gratuito*: sim", "_Plano gratuito:_ não"]) {
      assert.equal(parseGuideSelos(l).length, 1, l);
    }
    assert.match(lint("**Plano gratuito:** sim\n\nTexto.").join("\n"), /sem fonte/);
  });

  it("G: texto corrido com 'plano gratuito:' não é selo", () => {
    assert.deepEqual(parseGuideSelos("No plano gratuito: não há Projects."), []);
    assert.deepEqual(parseGuideSelos("Plano gratuito: não há Projects."), []);
    assert.deepEqual(lint("No plano gratuito: não há Projects."), []);
    assert.equal(parseGuideSelos("> Plano gratuito: sim").length, 1);
    assert.equal(parseGuideSelos("- Plano gratuito: não (fonte: x)").length, 1);
  });

  it("H: trecho vem da linha Fonte; na linha do selo, só depois do link", () => {
    const md = `Plano gratuito: sim — use o botão "Novo projeto"\nFonte: ${PRICING} "${FREE_TRECHO}"`;
    assert.equal(parseGuideSelos(md)[0].trecho, FREE_TRECHO);
    const soBotao = `Plano gratuito: sim — clique em "Novo projeto agora" (${PRICING})`;
    assert.equal(parseGuideSelos(soBotao)[0].trecho, "");
    assert.equal(parseGuideSelos(`Plano gratuito: sim (${PRICING}, "${FREE_TRECHO}")`)[0].trecho, FREE_TRECHO);
  });

  it("H: '- Fonte:' em lista e '**Fonte:**' são aceitos", () => {
    assert.equal(parseGuideSelos(`- Plano gratuito: sim\n- Fonte: ${PRICING} "${FREE_TRECHO}"`)[0].trecho, FREE_TRECHO);
    assert.deepEqual(parseGuideSelos(`Plano gratuito: sim\n**Fonte:** ${PRICING} "${FREE_TRECHO}"`)[0].urls, [PRICING]);
  });

  it("selo no topo = antes da primeira seção ##, e alternativa não conta", () => {
    assert.equal(guideHasTopSelo(GUIA_OK), true);
    assert.equal(guideHasTopSelo("# Guia\n\n## Passo 1\n\nPlano gratuito: sim"), false);
    assert.equal(guideHasTopSelo("# Guia\nAlternativa gratuita: x. Plano gratuito: sim\n## Passo"), false);
  });

  it("o texto da página tira script, tags e entidades (inclusive Latin-1)", () => {
    assert.equal(planoGratuitoSourceText("<p>Free&nbsp;plan &amp; Pro&#8217;s</p><script>x</script>"), "Free plan & Pro’s");
    assert.equal(planoGratuitoSourceText("<p>Dispon&iacute;vel no plano gratuito, sem cart&atilde;o</p>"), "Disponível no plano gratuito, sem cartão");
    assert.equal(planoGratuitoSourceText("&amp;lt;"), "&lt;");
  });

  it("valores do HTML com a mesma regra de linha do .md", () => {
    assert.deepEqual(htmlSeloValores("<p>Plano gratuito: sim</p><li>x</li><li><b>Plano gratuito:</b> não</li>"), ["sim", "nao"]);
    assert.equal(countHtmlSelos("<p>No plano gratuito: não há Projects.</p>"), 0);
    // Markdown com quebra simples junta selo e Fonte num <p>: ainda é 1 selo.
    assert.deepEqual(htmlSeloValores(`<p>Plano gratuito: sim Fonte: ${PRICING} "x"</p>`), ["sim"]);
  });
});

describe("Manual de Bolso: lint do guia (#14538)", () => {
  it("guia com link oficial e trecho literal da página passa", () => {
    assert.deepEqual(lint(GUIA_OK, { [PRICING]: PAGE_HTML }), []);
  });

  it("selo sem link, ou com link não oficial, é recusado", () => {
    assert.match(lint("Plano gratuito: sim\n\nTexto do guia.")[0], /sem fonte/);
    assert.match(lint(`Plano gratuito: sim (fonte: https://techcrunch.com/x, "${FREE_TRECHO}")`)[0], /não é oficial/);
  });

  it("selo com link oficial mas sem o trecho entre aspas é recusado", () => {
    const p = lint(`Plano gratuito: sim (fonte: ${PRICING})`);
    assert.ok(p.some((x) => /sem fonte \(falta o trecho/.test(x)), p.join("\n"));
  });

  it("trecho que não está na página é recusado (suposição)", () => {
    const p = lint(`Plano gratuito: sim\nFonte: ${PRICING} "Free users get everything for free forever"`, { [PRICING]: PAGE_HTML });
    assert.ok(p.some((x) => /não está na fonte/.test(x)), p.join("\n"));
  });

  it("J: fonte que não abriu sai com URL e motivo", () => {
    const p = lint(GUIA_OK, { [PRICING]: { erro: "HTTP 403" } });
    assert.ok(p.some((x) => x.includes(`não consegui abrir ${PRICING}: HTTP 403`)), p.join("\n"));
  });

  it("selo com 2 links: um que não abre e outro que abre vale pelo que abriu", () => {
    const md = `Plano gratuito: sim\nFonte: ${HELP} e ${PRICING} "${FREE_TRECHO}"`;
    assert.deepEqual(lint(md, { [HELP]: { erro: "timeout de 20s" }, [PRICING]: PAGE_HTML }), []);
  });

  it("trecho na direção errada é recusado", () => {
    assert.match(lint(`Plano gratuito: sim (fonte: ${PRICING}, "${PAID_TRECHO}")`).join("\n"), /não menciona o plano gratuito/);
    assert.match(lint(`Plano gratuito: não (fonte: ${PRICING}, "${FREE_TRECHO}")`).join("\n"), /não menciona plano pago/);
  });

  it("re-review 1: selo fora de linha própria é recusado (meio de frase, heading, tabela, código)", () => {
    const f = `\nFonte: ${PRICING} "${FREE_TRECHO}"`;
    for (const l of [
      "Este passo vale. Plano gratuito: sim",
      "Este passo vale. Plano gratuito: sim (fonte: x)",
      "### Plano gratuito: sim",
      `| Plano gratuito: sim | ${PRICING} |`,
      "Rode `Plano gratuito: sim` no prompt",
    ]) {
      assert.ok(isSeloForaDeLinhaPropria(l), l);
      assert.match(lint(l + f, { [PRICING]: PAGE_HTML }).join("\n"), /fora de linha própria/, l);
    }
    assert.equal(isSeloForaDeLinhaPropria("Plano gratuito: sim"), false);
    assert.equal(isSeloForaDeLinhaPropria("No plano gratuito: não há Projects."), false);
    assert.equal(isSeloForaDeLinhaPropria(`Alternativa gratuita: X. Plano gratuito: sim`), false);
  });

  it("P3: heading '## Alternativa gratuita:' não escapa", () => {
    assert.match(lint("## Alternativa gratuita: o app").join("\n"), /Alternativa gratuita:" sem o selo/);
  });

  it("F: 'Alternativa gratuita:' sem selo, ou com 'não', é recusada; frase corrida passa", () => {
    assert.match(lint("## Passo 1\n\nAlternativa gratuita: usar o Gemini.")[0], /Alternativa gratuita:" sem o selo/);
    assert.match(lint(`Alternativa gratuita: X. Plano gratuito: não (fonte: ${PRICING}, "${PAID_TRECHO}")`).join("\n"), /precisa ser "Plano gratuito: sim"/);
    assert.deepEqual(lint("Não há alternativa gratuita para este passo."), []);
  });
});

describe("checkGuideSelos (#14538)", () => {
  it("busca cada fonte oficial uma vez e confere o trecho contra a página", async () => {
    const buscadas: string[] = [];
    const r = await checkGuideSelos(GUIA_OK, async (u) => {
      buscadas.push(u);
      return { html: PAGE_HTML };
    });
    assert.deepEqual(r, { problems: [], semSeloNoTopo: false, verificadoNaFonte: true });
    assert.deepEqual(buscadas, [PRICING]);
  });

  it("link não oficial nunca é buscado", async () => {
    const r = await checkGuideSelos(`Plano gratuito: sim (fonte: https://techcrunch.com/x, "${FREE_TRECHO}")`, async (u) =>
      assert.fail(`buscou ${u}`),
    );
    assert.match(r.problems.join("\n"), /não é oficial/);
  });

  it("K: 'offline' é explícito no resultado", async () => {
    const r = await checkGuideSelos(`Plano gratuito: sim\nFonte: ${PRICING} "Free users get everything for free forever"`, "offline");
    assert.deepEqual(r.problems, []);
    assert.equal(r.verificadoNaFonte, false);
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
    const err = console.error;
    const log = console.log;
    const avisos: string[] = [];
    console.error = (m: string) => avisos.push(String(m));
    console.log = () => {};
    try {
      assert.equal(await checkGuideMain(["--file", bad], okFetch), 1);
      assert.equal(await checkGuideMain(["--file", good], okFetch), 0);
      assert.equal(await checkGuideMain(["--file", fora], okFetch), 1);
      avisos.length = 0;
      assert.equal(await checkGuideMain(["--file", fora, "--offline"], async () => assert.fail("não devia buscar")), 0);
      assert.ok(avisos.some((a) => /NÃO foi conferido/.test(a)), avisos.join("\n"));
      assert.equal(await checkGuideMain(["--file", bad, "--offline"], okFetch), 1);
      assert.equal(await checkGuideMain([], okFetch), 2);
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

function pubDeps(opts: { files: string[]; md?: string; html: string; fetch?: FetchSourceHtml }) {
  const calls: string[] = [];
  const logs: string[] = [];
  const kv = new Map<string, string>();
  const deps: PublishManualDeBolsoDeps = {
    rootDir: "/repo",
    // `resolve` vira `C:\guias\...` no Windows: compara pelo fim do caminho.
    exists: (p) => p.replace(/\\/g, "/").endsWith(DIR),
    listDir: () => opts.files,
    readText: (p) => (p.endsWith(".md") ? (opts.md ?? "") : opts.html),
    readBytes: () => new Uint8Array(PDF),
    loadEnv: () => calls.push("env"),
    namespaceId: () => "ns",
    upload: async (v, key) => {
      calls.push(`upload ${key}`);
      kv.set(key, v);
    },
    read: async (key) => kv.get(key) ?? null,
    uploadBinary: async (_b, key) => {
      calls.push(`uploadBinary ${key}`);
    },
    readBinary: async () => null,
    fetchSourceHtml: async (u) => {
      calls.push(`fetch ${u}`);
      return (opts.fetch ?? okFetch)(u);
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

  it("--push aprovado com .md: confere o selo e só então grava", async () => {
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md: GUIA_OK, html: htmlFrom(GUIA_OK) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 0, t.logs.join("\n"));
    assert.deepEqual(t.calls, [`fetch ${PRICING}`, "env", "upload manual-de-bolso:2612:pdf", "upload manual-de-bolso:2612"]);
  });

  it("selo sem fonte recusa com exit 2 antes de qualquer gravação, também no --push", async () => {
    const md = "# Guia\n\nPlano gratuito: sim\n\n## Passo 1\n";
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md, html: htmlFrom(md) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 2);
    assert.ok(!t.calls.some((c) => c === "env" || c.startsWith("upload")), t.calls.join(","));
    assert.match(t.logs.join("\n"), /selo de plano gratuito recusado/);
  });

  it("fonte que não abre recusa o --push com URL e motivo", async () => {
    const t = pubDeps({
      files: ["guia.md", "guia.html", "guia.pdf"],
      md: GUIA_OK,
      html: htmlFrom(GUIA_OK),
      fetch: async () => ({ erro: "HTTP 503" }),
    });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 2);
    assert.match(t.logs.join("\n"), /não consegui abrir https:\/\/claude\.com\/pricing: HTTP 503/);
    assert.ok(!t.calls.some((c) => c.startsWith("upload")));
  });

  it("I: HTML com selo a mais, ou com valor trocado, é recusado", async () => {
    const extra = await checkManualDeBolsoSelos("# Guia\n", "<html><body><p>Plano gratuito: sim</p></body></html>", okFetch);
    assert.match(extra.problems.join("\n"), /HTML \(Plano gratuito: sim\) não batem com os do \.md \(nenhum\)/);
    const trocado = await checkManualDeBolsoSelos(GUIA_OK, htmlFrom(GUIA_OK.replace("Planos: Pro e Max", "Plano gratuito: sim")), okFetch);
    assert.match(
      trocado.problems.join("\n"),
      /HTML \(Plano gratuito: sim; Plano gratuito: sim; Plano gratuito: sim\) não batem com os do \.md \(Plano gratuito: sim; Planos: Pro e Max; Plano gratuito: sim\)/,
    );
  });

  it("re-review 1: selo no meio de frase do HTML recusa, com ou sem .md", async () => {
    const html = "<html><body><p>Este passo vale. Plano gratuito: sim</p></body></html>";
    assert.deepEqual(htmlSelosForaDeLinha(html), ["Este passo vale. Plano gratuito: sim"]);
    assert.match((await checkManualDeBolsoSelos("# Guia\n", html, okFetch)).problems.join("\n"), /fora de linha própria/);
    assert.match((await checkManualDeBolsoSelos(null, html, okFetch)).problems.join("\n"), /fora de linha própria/);
    const md = "# Guia\n\nEste passo vale. Plano gratuito: sim\n";
    const t = pubDeps({ files: ["guia.md", "guia.html", "guia.pdf"], md, html: htmlFrom(md) });
    assert.equal(await runPublishManualDeBolso(["--aamm", "2612", "--dir", DIR, "--push"], t.deps), 2);
    assert.ok(!t.calls.some((c) => c.startsWith("upload")));
  });

  it("sem .md: HTML com selo é recusado; HTML sem selo só avisa", async () => {
    const comSelo = await checkManualDeBolsoSelos(null, "<p>Plano gratuito: sim</p>", okFetch);
    assert.match(comSelo.problems[0], /não tem o \.md fonte/);
    const semSelo = await checkManualDeBolsoSelos(null, "<p>guia</p>", okFetch);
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
