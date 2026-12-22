/**
 * #16290: o 2º box de divulgação (entre USE MELHOR e RADAR) era texto solto e o
 * convite a um evento seguiu nos envios depois da data. Só diretório temporário
 * e dados fictícios: sem rede, sem `data/` nem render real.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshStaleSegundoBox, runSegundoBox } from "../scripts/monthly-produto-box.ts";
import { extractSegundoBox } from "../scripts/lib/mensal/monthly-segundo-box.ts";
import { cycleCirculationWindow, findBoxDatesInCirculation } from "../scripts/lint-monthly-draft.ts";

const CONFIG = {
  monthly_segundo_box: { snippet: "evento.md", fallback: "livros.md", fallback_title: "Livros", utm_source: "clarice" },
};
const DRAFT = "**USE MELHOR**\n\nTutorial.\n\n---\n\n**RADAR**\n\nNota.\n";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "segundo-box-16290-"));
  const snippets = join(root, "data/snippets");
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(snippets, { recursive: true });
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(snippets, "evento.md"), "<!--\nexpires: 2026-12-15\n-->\n\nAula ao vivo\n\nDia 15/12.\n\n[Inscrever](https://example.com/aula?utm_source=diaria)\n");
  writeFileSync(join(snippets, "livros.md"), "**Curadoria. [Ver livros](https://example.com/livros?utm_source=diaria).**\n");
  writeFileSync(join(dir, "draft.md"), DRAFT);
  const draft = () => readFileSync(join(dir, "draft.md"), "utf8");
  const html = join(dir, "_internal/cloudflare-preview.html");
  const render = (ok: boolean) => () => {
    if (ok) writeFileSync(html, draft());
    return { ok, detail: ok ? "ok" : "exit 1" };
  };
  const insert = () => {
    runSegundoBox({ cycle: "2611-12", monthlyDir: dir, config: CONFIG, snippetsRoot: snippets, dryRun: false, todayIso: "2026-12-01", log: () => {} });
    writeFileSync(html, draft());
  };
  const refresh = (date: string, ok = true) =>
    refreshStaleSegundoBox("2611-12", date, { rootDir: root, config: CONFIG, renderPreview: render(ok) });
  return { dir, html, draft, insert, refresh };
}

describe("#16290 segundo box da mensal", () => {
  it("vencido no draft é trocado pelo fallback antes do envio", () => {
    const s = setup();
    s.insert();
    assert.match(s.draft(), /Aula ao vivo/);
    assert.equal(s.refresh("2026-12-15").status, "fresh", "no dia ainda vale");
    const r = s.refresh("2026-12-16");
    assert.equal(r.status, "refreshed", r.message ?? "");
    assert.equal(extractSegundoBox(s.draft()), "**DIVULGAÇÃO**\n\nLivros\n\nCuradoria. [Ver livros](https://example.com/livros?utm_source=clarice).");
    assert.doesNotMatch(readFileSync(s.html, "utf8"), /example\.com\/aula/);
    assert.match(s.draft(), /\*\*RADAR\*\*\n\nNota\./);
    assert.equal(s.refresh("2026-12-17").status, "fresh");
  });

  it("render falhando: tudo volta e o aviso destaca", () => {
    const s = setup();
    s.insert();
    const before = [s.draft(), readFileSync(join(s.dir, "_internal/segundo-box.json"), "utf8")];
    const r = s.refresh("2026-12-16", false);
    assert.equal(r.status, "failed");
    assert.match(r.message ?? "", /ATENCAO.*DESFEITA/);
    assert.deepEqual([s.draft(), readFileSync(join(s.dir, "_internal/segundo-box.json"), "utf8")], before);
  });

  it("box trocado à mão pelo editor (draft e HTML) não é sobrescrito", () => {
    const s = setup();
    s.insert();
    const mine = DRAFT.replace("**RADAR**", "**DIVULGAÇÃO**\n\nMeu texto. [aqui](https://example.com/outro)\n\n---\n\n**RADAR**");
    writeFileSync(join(s.dir, "draft.md"), mine);
    writeFileSync(s.html, "html do editor");
    assert.equal(s.refresh("2026-12-16").status, "fresh");
    assert.equal(s.draft(), mine);
    assert.equal(readFileSync(s.html, "utf8"), "html do editor");
  });
});

describe("#16290 lint: data em box dentro da circulação", () => {
  const window = cycleCirculationWindow("2611-12", undefined);
  const box = (texto: string) => `**DIVULGAÇÃO**\n\n${texto}\n`;

  it("janela do 2611-12 vai de dezembro até o envio seguinte", () => {
    assert.equal(window.from, "2026-12-01");
    assert.match(window.to, /^2027-01-0\d$/);
  });

  it("acusa dd/mm e por extenso; ignora fora da janela, fora de box e URL", () => {
    assert.equal(findBoxDatesInCirculation(box("Hora Prática em 15/12, às 20h."), window).length, 1);
    assert.equal(findBoxDatesInCirculation(box("Dia 15 de dezembro de 2026."), window).length, 1);
    assert.equal(findBoxDatesInCirculation(box("Lançado em 15/11 e 15/12/2025. Suporte 24/7."), window).length, 0);
    assert.equal(findBoxDatesInCirculation(box("[link](https://example.com/15/12)"), window).length, 0);
    assert.equal(findBoxDatesInCirculation("**RADAR**\n\nEm 15/12.\n", window).length, 0);
  });
});
