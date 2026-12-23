/**
 * #7686 — a home não pode anunciar edição que ainda não foi enviada.
 *
 * O BUG: o Stage 6 (§6d-site) publica `/p/{slug}`, adiciona a entrada no
 * `sitemap.xml` e regenera a home NO MESMO COMMIT, na noite anterior ao
 * envio. O PR era mergeado ~21h BRT, `deploy-site.yml` disparava, e
 * `https://diar.ia.br/` passava a listar a edição de amanhã ~9h antes de
 * qualquer assinante recebê-la — incoerência visível justamente pra quem
 * chega pela campanha paga (#7575), que aponta pra home.
 *
 * A CORREÇÃO tem duas metades; esta suíte cobre a primeira (o filtro pelo
 * `<lastmod>`). A segunda — o workflow das 06:00 que faz a edição APARECER
 * na hora — é infraestrutura de CI, coberta pelo guard no fim do arquivo.
 *
 * `todayBrt` é injetado em todos os casos: um teste que dependesse do
 * relógio real passaria hoje e quebraria amanhã.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildHomeFeed, brtDateString } from "../scripts/lib/site-home-page.ts";
import { buildSitemapXml } from "../scripts/lib/site-archive-pages.ts";

function pageHtml(title: string): string {
  return `<!doctype html><html><head><title>${title}</title><meta name="description" content="desc de ${title}"></head><body><p>corpo da edição ${title}</p></body></html>`;
}

/** Reader que serve a mesma página pra qualquer slug pedido. */
const anyPage = (slug: string) => pageHtml(slug);

describe("#7686 buildHomeFeed — edição com envio no futuro fica fora da home", () => {
  it("CENÁRIO REAL: Stage 6 da noite de 08/09 publica a edição de 09/09 — a home de 08/09 não a mostra", () => {
    const sitemapXml = buildSitemapXml([
      { loc: "https://diar.ia.br/p/edicao-de-amanha", lastmod: "2026-09-09" },
      { loc: "https://diar.ia.br/p/edicao-de-hoje", lastmod: "2026-09-08" },
      { loc: "https://diar.ia.br/p/edicao-de-ontem", lastmod: "2026-09-07" },
    ]);

    const feed = buildHomeFeed(sitemapXml, anyPage, 10, { todayBrt: "2026-09-08" });

    assert.deepEqual(
      feed.map((e) => e.slug),
      ["edicao-de-hoje", "edicao-de-ontem"],
      "REGRESSÃO: a edição de amanhã voltou a aparecer na home antes de ser enviada",
    );
  });

  it("às 06:00 BRT do dia do envio a MESMA entrada passa a aparecer (é o que o regen-home.yml colhe)", () => {
    const sitemapXml = buildSitemapXml([
      { loc: "https://diar.ia.br/p/edicao-de-amanha", lastmod: "2026-09-09" },
      { loc: "https://diar.ia.br/p/edicao-de-hoje", lastmod: "2026-09-08" },
    ]);

    const feed = buildHomeFeed(sitemapXml, anyPage, 10, { todayBrt: "2026-09-09" });

    assert.equal(
      feed[0]?.slug,
      "edicao-de-amanha",
      "lastmod IGUAL a hoje precisa entrar — o corte é 'estritamente futuro', senão a edição nunca apareceria",
    );
    assert.equal(feed.length, 2);
  });

  it("entrada futura NÃO consome vaga do limite — publicar amanhã não pode encolher a home de hoje", () => {
    const sitemapXml = buildSitemapXml([
      { loc: "https://diar.ia.br/p/edicao-de-amanha", lastmod: "2026-09-09" },
      { loc: "https://diar.ia.br/p/edicao-de-hoje", lastmod: "2026-09-08" },
      { loc: "https://diar.ia.br/p/edicao-de-ontem", lastmod: "2026-09-07" },
    ]);

    const feed = buildHomeFeed(sitemapXml, anyPage, 2, { todayBrt: "2026-09-08" });

    assert.deepEqual(
      feed.map((e) => e.slug),
      ["edicao-de-hoje", "edicao-de-ontem"],
      "REGRESSÃO: a entrada futura foi descartada DEPOIS do corte por limit e roubou um card",
    );
  });

  it("entrada sem lastmod continua entrando (acervo legado / caminho Kit pré-#7437)", () => {
    const sitemapXml = buildSitemapXml([
      { loc: "https://diar.ia.br/p/sem-data" },
      { loc: "https://diar.ia.br/p/edicao-de-hoje", lastmod: "2026-09-08" },
    ]);

    const feed = buildHomeFeed(sitemapXml, anyPage, 10, { todayBrt: "2026-09-08" });

    assert.ok(
      feed.some((e) => e.slug === "sem-data"),
      "sem data não há como julgar 'já saiu?' — esconder silenciaria acervo antigo",
    );
  });

  it("acervo inteiro no passado passa intacto — o filtro não pode encolher a home em dia normal", () => {
    const sitemapXml = buildSitemapXml([
      { loc: "https://diar.ia.br/p/a", lastmod: "2026-08-26" },
      { loc: "https://diar.ia.br/p/b", lastmod: "2026-08-25" },
      { loc: "https://diar.ia.br/p/c", lastmod: "2026-08-24" },
    ]);

    const feed = buildHomeFeed(sitemapXml, anyPage, 10, { todayBrt: "2026-09-08" });

    assert.equal(feed.length, 3);
  });
});

describe("#7686 brtDateString — 'hoje' é o dia civil em BRT, nunca em UTC", () => {
  it("22:00 BRT de 08/09 (= 01:00 UTC de 09/09) ainda é 2026-09-08", () => {
    // Este é o horário em que o Stage 6 de fato roda. Se "hoje" viesse de
    // `toISOString()` o resultado seria 2026-09-09 e o filtro deixaria a
    // edição de amanhã passar — exatamente o bug que ele existe pra impedir.
    assert.equal(brtDateString(new Date("2026-09-09T01:00:00.000Z")), "2026-09-08");
  });

  it("06:00 BRT de 09/09 (= 09:00 UTC, o horário do cron) já é 2026-09-09", () => {
    assert.equal(brtDateString(new Date("2026-09-09T09:00:00.000Z")), "2026-09-09");
  });
});

describe("#7686 guard — o workflow que regenera a home existe e roda no horário do envio", () => {
  it("regen-home.yml tem cron na hora 09 UTC (06 BRT) e faz deploy do worker site", async () => {
    const { readFileSync } = await import("node:fs");
    const yaml = readFileSync(".github/workflows/regen-home.yml", "utf8");

    // #8126: o MINUTO deixou de ser fixo em `0` — deslocado pra fora do
    // topo-da-hora pra reduzir o atraso de scheduled workflows do GitHub
    // Actions (doc oficial: alta carga concentra no minuto 0 de cada hora).
    // O invariante do editor é a HORA (09 UTC = 06 BRT), não o minuto exato.
    assert.match(
      yaml,
      /cron:\s*'\d{1,2} 9 \* \* \*'/,
      "o horário das 06:xx BRT é a decisão do editor nesta issue — mudar a HORA sem mudar a doc do Stage 6 volta a dessincronizar home e envio",
    );
    assert.match(
      yaml,
      /worker:\s*site/,
      "sem o job de deploy o merge entra em master e produção segue servindo a home antiga (push com GITHUB_TOKEN não dispara deploy-site.yml)",
    );
  });

  // #8103: o job de deploy EXISTIA e terminava `success`, mas o checkout do
  // reutilizável pegava `github.sha` — o master de ANTES do merge da home que
  // o próprio run acabou de fazer. Republicava a home velha todo dia (14/09:
  // origem servindo 38.393 bytes contra 38.457 do index regenerado). O guard
  // acima só checava que o deploy existe; este trava DE ONDE ele deploya.
  it("o deploy do regen-home.yml faz checkout de master, não do commit que disparou o run (#8103)", async () => {
    const { readFileSync } = await import("node:fs");
    const regen = readFileSync(".github/workflows/regen-home.yml", "utf8");
    const deployJob = regen.slice(regen.search(/^ {2}deploy:\s*$/m));
    assert.match(
      deployJob,
      /uses:\s*\.\/\.github\/workflows\/deploy-worker\.yml[\s\S]*?\n\s+ref:\s*master\s*$/m,
      "sem `ref: master` o deploy republica o master de antes do merge — a home do dia só entra no próximo push humano em workers/site/**",
    );

    const reusable = readFileSync(".github/workflows/deploy-worker.yml", "utf8");
    assert.match(
      reusable,
      /- uses: actions\/checkout@[0-9a-f]{40}[^\n]*\n\s+with:\s*\n\s+ref:\s*\$\{\{\s*inputs\.ref\s*\}\}/,
      "deploy-worker.yml precisa repassar `inputs.ref` pro checkout, senão o `ref:` do caller é ignorado em silêncio",
    );
    assert.match(
      reusable,
      /ref:\s*\n(?:\s+#.*\n)*\s+description:[^\n]*\n\s+required:\s*false\s*\n\s+type:\s*string\s*\n\s+default:\s*""/,
      "o input `ref` tem que ser opcional com default vazio — os callers disparados por push (deploy-site.yml etc.) dependem do checkout default",
    );
  });
});

describe("#7686 guard — bloco `run: |` do regen-home.yml não pode ter linha em coluna 0", () => {
  // Incidente 09/09/2026: o corpo do `gh pr create --body "..."` foi escrito
  // com linhas em coluna 0 dentro do `run: |`. Em YAML isso TERMINA o bloco
  // literal, e o parser tenta ler o texto seguinte como chave — o GitHub
  // deixou de parsear o arquivo inteiro: `workflow_dispatch` respondia 422
  // "não tem o trigger", cada push a qualquer branch registrava um run
  // failure sem job nenhum, e o cron das 06:00 (o ponto do #7686) nunca
  // rodaria. Passou pelo guard acima porque ele só checa o cron e o worker
  // por regex, sem validar a estrutura. Sem lib de YAML no repo, este teste
  // trava a classe exata do defeito: toda linha não-vazia dentro de um
  // bloco `run: |` precisa estar indentada ALÉM da chave `run:`.
  it("toda linha não-vazia dentro de um `run: |` está indentada além do `run:`", async () => {
    const { readFileSync } = await import("node:fs");
    const lines = readFileSync(".github/workflows/regen-home.yml", "utf8").split(/\r?\n/);
    const violations: string[] = [];
    let blockIndent: number | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // `- run: |` (chave inline no item da lista) é tão comum quanto `run: |`
      // numa linha própria — sem o `(?:-\s+)?` o guard nem entrava no bloco.
      const runMatch = line.match(/^(\s*)(?:-\s+)?run:\s*\|/);
      if (runMatch) {
        blockIndent = runMatch[1].length;
        continue;
      }
      if (blockIndent === null) continue;
      if (line.trim() === "") continue;
      const indent = line.length - line.trimStart().length;
      if (indent > blockIndent) continue;
      // Indentação <= a do `run:` encerra o bloco. Legítimo quando é a
      // próxima chave YAML (`- name:`, `if:`, `env:`, `uses:`, `id:` ...);
      // qualquer outra coisa é texto do script vazando pra fora do bloco.
      //
      // Em COLUNA 0 a régua é mais dura (review da #7734, P2): prosa vazada
      // que comece com `Palavra:` ("Nota:", "Contexto:") passaria pela regex
      // genérica de chave. Num workflow do Actions, coluna 0 só pode ser
      // chave de TOPO — e o conjunto é fechado e pequeno. Fora dele é
      // vazamento, ponto.
      const TOP_LEVEL_KEYS = new Set(["name", "on", "env", "jobs", "concurrency", "permissions", "defaults", "run-name"]);
      const keyMatch = line.match(/^\s*(?:-\s+)?([A-Za-z_][A-Za-z0-9_-]*):(?:\s|$)/);
      const looksLikeYamlKey =
        indent === 0
          ? keyMatch !== null && TOP_LEVEL_KEYS.has(keyMatch[1])
          : keyMatch !== null || /^\s*-\s/.test(line);
      if (!looksLikeYamlKey) {
        violations.push(`linha ${i + 1}: ${line.slice(0, 60)}`);
        // NÃO encerra o bloco numa violação (review da #7734, P3): as linhas
        // seguintes do mesmo vazamento também são reportadas, em vez de só a
        // primeira — quem corrige vê o tamanho real do problema.
        continue;
      }
      blockIndent = null;
    }
    assert.deepEqual(
      violations,
      [],
      "linha de script em coluna 0 (ou abaixo da indentação do `run:`) dentro de um bloco `run: |` — " +
        "isso termina o bloco literal e invalida o YAML inteiro para o GitHub",
    );
  });
});
