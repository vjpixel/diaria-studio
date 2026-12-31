import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embedPreview, tryWriteEmbeddedPreview, writeEmbeddedPreview } from "../scripts/carrossel-previa-embedded.ts";

const dir = mkdtempSync(join(tmpdir(), "previa-embedded-"));
for (const f of ["a.jpg", "capa.jpg"]) writeFileSync(join(dir, f), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
after(() => rmSync(dir, { recursive: true, force: true }));

const HTML = `<h1>x</h1><ol><li><img src="a.jpg" alt="um"></li><li><video src="b.mp4" poster="a.jpg" muted playsinline preload="metadata" aria-label="dois"></video></li></ol><video class="unico" src="c.mp4" poster="capa.jpg" controls aria-label="tres"></video>`;

describe("previa-embedded.html (#18036)", () => {
  it("embute imagens e posters, e diz qual vídeo não toca", () => {
    const r = embedPreview(HTML, dir);
    assert.equal(r.html.match(/src="data:image\/jpeg;base64,/g)?.length, 3);
    assert.doesNotMatch(r.html, /<video|(src|poster)="[^"]*\.(jpg|mp4)"/);
    assert.deepEqual(r.videos_fora, ["b.mp4", "c.mp4"]);
    assert.match(r.html, /O vídeo c\.mp4 não toca neste arquivo/);
    assert.deepEqual(r.ausentes, []);
  });

  it("#18094: a foto de referência mantém o style da tag que o rodízio gera", () => {
    const source = readFileSync(new URL("../scripts/carrossel-rodizio.ts", import.meta.url), "utf8");
    const tag = source.match(/<img [^>]*alt="Foto de referência do retrato"[^>]*>/)?.[0].replace(/\$\{put\(.*?\)\}/, "a.jpg");
    assert.ok(tag && tag.includes('src="a.jpg"'), `tag da foto de referência: ${tag}`);
    const { html } = embedPreview(tag, dir);
    assert.match(html, /^<img src="data:image\/jpeg;base64,[^"]+" alt="Foto de referência do retrato" style="max-width:220px;aspect-ratio:auto">$/);
  });

  it("imagem ausente vira falha visível, sem src quebrado", () => {
    const r = embedPreview(`<img src="sumiu.jpg" alt="x">`, dir);
    assert.deepEqual(r.ausentes, ["sumiu.jpg"]);
    assert.match(r.html, /role="alert".*FALHA: imagem sumiu\.jpg/);
    assert.doesNotMatch(r.html, /<img/);
  });

  it("grava o arquivo, devolve o link file:// e mostra o item fora da prévia", () => {
    const r = writeEmbeddedPreview(dir, HTML, ["d2: slide 3 <ausente>"]);
    assert.match(r.url, /^file:\/\/.*previa-embedded\.html$/);
    assert.ok(existsSync(r.arquivo));
    assert.match(readFileSync(r.arquivo, "utf8"), /<\/h1><p role="alert"><strong>FALHA: fora da prévia: d2: slide 3 &lt;ausente&gt;/);
  });

  it("#18065: a introdução do previa.html real não promete vídeo tocando no embutido", () => {
    const template = readFileSync(new URL("../scripts/carrossel/previa.html", import.meta.url), "utf8");
    assert.match(template, /toca com som/);
    const { html } = embedPreview(template.replace("{{secoes}}", ""), dir);
    assert.doesNotMatch(html, /toca ao aparecer|toca com som/);
    assert.match(html, /os vídeos não tocam/);
  });

  it("#18065: falha ao gravar vira aviso, sem lançar", () => {
    const alvo = mkdtempSync(join(dir, "falha-"));
    mkdirSync(join(alvo, "previa-embedded.html"));
    const r = tryWriteEmbeddedPreview(alvo, HTML, []);
    assert.equal(r.embedded, undefined);
    assert.match(r.embedded_falhou ?? "", /previa-embedded\.html não foi gravado: EISDIR/);
  });

  it("#18065: falha ao gravar apaga o embutido antigo", () => {
    const alvo = mkdtempSync(join(dir, "velho-"));
    writeFileSync(join(alvo, "previa-embedded.html"), "antigo");
    mkdirSync(join(alvo, "pasta.jpg")); // imagem que é pasta: a leitura lança EISDIR
    const r = tryWriteEmbeddedPreview(alvo, `<img src="pasta.jpg" alt="x">`, []);
    assert.match(r.embedded_falhou ?? "", /não foi gravado: EISDIR/);
    assert.ok(!existsSync(join(alvo, "previa-embedded.html")));
  });
});
