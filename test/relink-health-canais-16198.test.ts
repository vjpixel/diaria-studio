/**
 * #16198: o aviso de relink zerado (#16183, `relinkHealthWarning`) só existia no
 * preview da Cloudflare. O e-mail Kit dos apoiadores, a página web (ambos por
 * `relinkApoiadoresKitHtml`) e o CLI de `monthly-relink-to-diaria.ts` ficavam
 * mudos com "0 reescritos". Só diretório temporário: nada toca `data/` real.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relinkApoiadoresKitHtml } from "../scripts/render-monthly-apoiadores-kit.ts";
import { main } from "../scripts/monthly-relink-to-diaria.ts";

const ED = "261103";
const SRC = "https://exame.com.br/ia/materia-do-kit";
const HTML = `<p><a href="${SRC}?utm_source=clarice&amp;utm_campaign=clarice-2611-12-x">matéria citada</a></p>`;

/** Índice da Beehiiv corrompido e edição sem registro de página: o relink zera. */
function quebrado() {
  const root = mkdtempSync(join(tmpdir(), "relink-16198-"));
  mkdirSync(join(root, "data/beehiiv-cache/posts"), { recursive: true });
  writeFileSync(join(root, "data/beehiiv-cache/posts/index.json"), "{não é json");
  const dir = join(root, "data/monthly/2611-12");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal/raw-destaques.json"), JSON.stringify({ destaques: [{ edition: ED, url: SRC, beehiiv_post_id: "" }] }));
  return { root, dir };
}

function capture<T>(fn: () => T): { out: string[]; err: string[]; value: T } {
  const out: string[] = [];
  const err: string[] = [];
  const o = console.log;
  const e = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    return { out, err, value: fn() };
  } finally {
    console.log = o;
    console.error = e;
  }
}

describe("#16198 relinkApoiadoresKitHtml (e-mail Kit dos apoiadores e página web)", () => {
  it("relink zerado com destaque mapeável: aviso em stderr, HTML devolvido igual ao de antes", () => {
    const { root, dir } = quebrado();
    const { err, value } = capture(() => relinkApoiadoresKitHtml(HTML, dir, "", root));
    const aviso = err.filter((l) => l.includes("ZEROU"));
    assert.equal(aviso.length, 1, err.join("\n"));
    assert.match(aviso[0], /aviso: relink dos destaques/);
    assert.ok(err.some((l) => l.includes("ilegível")), "inclui a nota do índice quebrado");
    assert.ok(value.includes(SRC), "o link fica na fonte, como antes");
  });

  it("artigo e trecho (duas chamadas, mesmo ciclo): o aviso sai uma vez só", () => {
    const { root, dir } = quebrado();
    const { err } = capture(() => {
      relinkApoiadoresKitHtml(HTML, dir, "[artigo] ", root);
      relinkApoiadoresKitHtml(HTML, dir, "[trecho] ", root);
    });
    assert.equal(err.filter((l) => l.includes("ZEROU")).length, 1, err.join("\n"));
  });

  it("artigo e trecho com contagens diferentes: ainda uma vez só por monthlyDir (#16206)", () => {
    const { root, dir } = quebrado();
    const { err } = capture(() => {
      relinkApoiadoresKitHtml(HTML + HTML, dir, "[artigo] ", root);
      relinkApoiadoresKitHtml(HTML, dir, "[trecho] ", root);
    });
    const avisos = err.filter((l) => l.includes("ZEROU"));
    assert.equal(avisos.length, 1, err.join("\n"));
    assert.match(avisos[0], /^\[artigo\] .*: 2 link\(s\)/);
  });

  it("outro monthlyDir no mesmo processo recebe o próprio aviso (#16206)", () => {
    const a = quebrado();
    const b = quebrado();
    const { err } = capture(() => {
      relinkApoiadoresKitHtml(HTML, a.dir, "", a.root);
      relinkApoiadoresKitHtml(HTML, b.dir, "", b.root);
    });
    assert.equal(err.filter((l) => l.includes("ZEROU")).length, 2, err.join("\n"));
  });

  it("HTML sem destaque mapeável: nenhum aviso de relink zerado", () => {
    const { root, dir } = quebrado();
    const { err } = capture(() => relinkApoiadoresKitHtml("<p>sem link</p>", dir, "", root));
    assert.equal(err.filter((l) => l.includes("ZEROU")).length, 0);
  });
});

describe("#16198 CLI de monthly-relink-to-diaria", () => {
  const cwd = process.cwd();
  afterEach(() => process.chdir(cwd));

  it("relink zerado: aviso em stderr; stdout sem o aviso", () => {
    const { root, dir } = quebrado();
    const inp = join(root, "in.html");
    const outp = join(root, "out.html");
    writeFileSync(inp, HTML);
    process.chdir(root);
    const { out, err } = capture(() => main(["--cycle", "2611-12", "--in", inp, "--out", outp]));
    assert.ok(err.some((l) => l.includes("ZEROU")), err.join("\n"));
    assert.ok(!out.some((l) => l.includes("ZEROU")), "stdout não muda");
    assert.ok(out.some((l) => l.startsWith("destaques reescritos")));
    assert.ok(dir.length > 0);
  });
});
