/**
 * #16289: os caminhos manuais (`clarice-schedule-sends`/`-ramp`) mandavam o
 * `cloudflare-preview.html` gravado sem rodar o relink. Só diretório temporário
 * e dublê de PUT: nada toca `data/` real nem a Brevo.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { pushRelinkedHtmlToDrafts, relinkPreviewBeforeManualSend } from "../scripts/monthly-relink-to-diaria.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ED = "261103";
const SRC = "https://exame.com.br/ia/materia-manual";
const HTML = `<p><a href="${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-x">matéria citada</a></p>`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "relink-16289-manual-"));
  mkdirSync(join(root, "data/beehiiv-cache/posts"), { recursive: true });
  writeFileSync(
    join(root, "data/beehiiv-cache/posts/index.json"),
    JSON.stringify([{ id: "post_abcdef12", web_url: "https://diar.ia.br/p/edicao-manual" }]),
  );
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(
    join(dir, "_internal/raw-destaques.json"),
    JSON.stringify({ destaques: [{ edition: ED, url: SRC, beehiiv_post_id: "abcdef12" }] }),
  );
  const preview = join(dir, "_internal/cloudflare-preview.html");
  writeFileSync(preview, HTML);
  return { root, dir, preview };
}

describe("#16289 relinkPreviewBeforeManualSend", () => {
  it("HTML sem relink: grava com os links trocados e devolve true; a 2ª chamada devolve false", () => {
    const { root, dir, preview } = fixture();
    const log: string[] = [];
    const changed = relinkPreviewBeforeManualSend(dir, root, (m) => log.push(m));
    assert.equal(changed, true, log.join("\n"));
    const html = readFileSync(preview, "utf8");
    assert.ok(html.includes("diar.ia.br/p/edicao-manual"), html);
    assert.ok(!html.includes(SRC), html);
    assert.match(log.join("\n"), /relink aplicado/);
    assert.equal(relinkPreviewBeforeManualSend(dir, root, () => {}), false);
  });

  it("relink que falha: avisa, devolve false e não muda o HTML", () => {
    const { root, dir, preview } = fixture();
    writeFileSync(join(dir, "_internal/raw-destaques.json"), "{quebrado");
    const log: string[] = [];
    assert.equal(relinkPreviewBeforeManualSend(dir, root, (m) => log.push(m)), false);
    assert.match(log.join("\n"), /FALHOU/);
    assert.equal(readFileSync(preview, "utf8"), HTML);
  });
});

describe("#16289 pushRelinkedHtmlToDrafts", () => {
  it("regrava só rascunho criado; agendada vira aviso", async () => {
    const puts: number[] = [];
    const log: string[] = [];
    await pushRelinkedHtmlToDrafts(
      [
        { key: "d01", campaignId: 1, status: "draft" },
        { key: "d02", campaignId: 2, status: "scheduled" },
        { key: "d03", status: "imported" },
      ],
      async (id) => void puts.push(id),
      (m) => log.push(m),
    );
    assert.deepEqual(puts, [1]);
    assert.match(log.join("\n"), /ATENCAO: d02 .*já agendada/);
  });

  it("falha do PUT aborta e diz qual campanha ficou sem o HTML novo", async () => {
    const log: string[] = [];
    await assert.rejects(
      pushRelinkedHtmlToDrafts(
        [{ key: "d01", campaignId: 1, status: "draft" }],
        async () => {
          throw new Error("500");
        },
        (m) => log.push(m),
      ),
      /500/,
    );
    assert.match(log.join("\n"), /d01 .*NÃO recebeu/);
  });
});

// main() dos dois scripts resolve o HTML sob o data/ real: a ligação é conferida
// na fonte, como em clarice-amazon-affiliate-wiring.test.ts.
describe("#16289 ligação nos scripts manuais", () => {
  for (const rel of ["scripts/clarice-schedule-sends.ts", "scripts/clarice-schedule-ramp.ts"]) {
    it(`${rel}: relink antes de ler o HTML, rascunhos regravados antes do --create`, () => {
      const src = readFileSync(resolve(ROOT, rel), "utf8");
      const relink = src.indexOf("relinkPreviewBeforeManualSend(resolveMonthlyDir(cycle)");
      const read = src.indexOf("readFileSync(htmlPath");
      const push = src.indexOf("await pushRelinkedHtmlToDrafts(");
      const create = src.indexOf("if (doCreate) {", read);
      assert.ok(relink > 0 && relink < read, "relink antes da leitura");
      assert.ok(push > read && push < create, "PUT dos rascunhos antes do --create");
    });
  }
});
