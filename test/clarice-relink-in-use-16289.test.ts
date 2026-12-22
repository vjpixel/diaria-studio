/**
 * #16289: os envios da Clarice News usavam o `cloudflare-preview.html` gerado
 * antes da correção do relink (#16183) e nada avisava (0 links `/p/` em 2610-11
 * e 2611-12). Só diretório temporário e dados fictícios: sem rede nem `data/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relinkPreviewInUse } from "../scripts/monthly-relink-to-diaria.ts";
import { runPreflight } from "../scripts/clarice-novos-preflight.ts";

const ED = "261103";
const SLUG = "uma-edicao-ficticia";
const SRC = "https://veiculo.example.com/materia-do-destaque";
const SERVICO = "https://veiculo.example.com/tutorial";
// Texto "à mão" e normalizações do render que o relink sobre HTML em uso não toca.
const HTML =
  `<p>Frase reescrita pelo editor. <a style="x" href="${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-inline">a matéria</a> ` +
  `<a href="${SERVICO}?utm_source=clarice">tutorial</a> <a href="https://diaria.beehiiv.com/arquivo?utm_source=clarice">arquivo</a></p>` +
  `<img src="https://eia.diar.ia.br/img/x.jpg">`;

function setup(opts: { page?: boolean; raw?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "relink-16289-"));
  if (opts.page !== false) {
    const ed = join(root, "data/editions", ED.slice(0, 4), ED, "_internal");
    mkdirSync(ed, { recursive: true });
    writeFileSync(join(ed, "site-page-published.json"), JSON.stringify({ published: true, merged: true, slug: SLUG }));
  }
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  if (opts.raw !== false) {
    writeFileSync(
      join(dir, "_internal/raw-destaques.json"),
      JSON.stringify({ destaques: [{ edition: ED, url: SRC }, { edition: ED, url: SERVICO }] }),
    );
    writeFileSync(join(dir, "_internal/monthly-clicks.json"), JSON.stringify({ use_melhor: [{ url: SERVICO }] }));
  }
  const html = join(dir, "_internal/cloudflare-preview.html");
  writeFileSync(html, HTML);
  return { root, dir, html };
}

async function preflight(s: ReturnType<typeof setup>) {
  const out: string[] = [];
  const code = await runPreflight(["--cycle", "2611-12", "--html", s.html], {
    monthlyDir: s.dir,
    rootDir: s.root,
    log: (l) => out.push(l),
    err: (l) => out.push(l),
  });
  return { code, text: out.join("\n") };
}

describe("#16289 relinkPreviewInUse", () => {
  it("troca só o href do destaque e grava; 2ª rodada não mexe", () => {
    const s = setup();
    const msg = relinkPreviewInUse(s.dir, s.root);
    assert.match(msg ?? "", /relink aplicado em cloudflare-preview\.html.*1 link/);
    const after = readFileSync(s.html, "utf8");
    const expectedHref = `https://diar.ia.br/p/${SLUG}?utm_source=clarice&amp;utm_medium=email&amp;utm_campaign=clarice-2611-12&amp;utm_term=a-materia`;
    assert.equal(after, HTML.replace(`${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-inline`, expectedHref));
    const past = new Date("2026-01-01T00:00:00Z");
    utimesSync(s.html, past, past);
    assert.equal(relinkPreviewInUse(s.dir, s.root), null);
    assert.equal(statSync(s.html).mtimeMs, past.getTime(), "não regrava");
  });

  it("página da edição sem resolver: HTML intacto e aviso", () => {
    const s = setup({ page: false });
    assert.match(relinkPreviewInUse(s.dir, s.root) ?? "", /ATENCAO.*1 link\(s\) de destaque na fonte/);
    assert.equal(readFileSync(s.html, "utf8"), HTML);
  });

  it("sem raw-destaques: não lança, HTML intacto e aviso de falha", () => {
    const s = setup({ raw: false });
    assert.match(relinkPreviewInUse(s.dir, s.root) ?? "", /ATENCAO.*FALHOU/);
    assert.equal(readFileSync(s.html, "utf8"), HTML);
  });
});

describe("#16289 clarice-novos-preflight", () => {
  it("reprova o HTML sem relink e aprova o já trocado, sem gravar nada", async () => {
    const s = setup();
    const before = await preflight(s);
    assert.equal(before.code, 1, before.text);
    assert.match(before.text, /1 link\(s\) de destaque apontando para a fonte: 1 o envio/);
    assert.equal(readFileSync(s.html, "utf8"), HTML);
    relinkPreviewInUse(s.dir, s.root);
    const after = await preflight(s);
    assert.equal(after.code, 0, after.text);
  });
});
