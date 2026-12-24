/**
 * #16644 — a prévia das redes e o resumo do gate 4 mostram o teste de formatos
 * do Instagram (#16273), que só começa a ser produzido depois do `sim`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { coverTitleProblem } from "../scripts/carrossel-rodizio.ts";
import { editionRotationPlan, previewInstagramFormats, rotationGateLine } from "../scripts/lib/carousel-rotation-edition.ts";
import { buildSocialHtml, parsePlatforms } from "../scripts/render-social-html.ts";

const ROOT = resolve(import.meta.dirname, "..");
const MD = "# Social\n\n## d1\nTexto um.\n\n## d2\nTexto dois.\n\n## d3\nTexto três.\n";
const ON = { publishing: { social: { instagram: { rodizio_carrossel: { enabled: true, inicio: "261224" } } } } };
const URLS = ["https://a.com/1", "https://b.com/2", "https://c.com/3"];

const approve = (dir: string, urls: string[]) =>
  writeFileSync(join(dir, "_internal/01-approved.json"), JSON.stringify({ highlights: urls.map((url) => ({ url })) }));

function withEdition(edicao: string, fn: (dir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "fmt-16644-"));
  const dir = join(root, edicao);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  approve(dir, URLS);
  writeFileSync(join(dir, "03-social.md"), MD);
  try {
    fn(dir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const run = (script: string, args: string[]) =>
  spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", script), ...args], { cwd: ROOT, encoding: "utf8", windowsHide: true });

/** Prévia com o rodízio da config `ON`, sem depender do `platform.config.json` do repo. */
function preview(dir: string, config: unknown = ON): string[] {
  const root = join(dir, "..");
  writeFileSync(join(root, "platform.config.json"), JSON.stringify(config));
  const html = buildSocialHtml(parsePlatforms(MD), {}, "1", undefined, undefined, undefined, {
    instagramFormats: previewInstagramFormats(dir, root),
  });
  return html.split('<div class="post">').slice(1);
}

describe("teste de formatos do Instagram na prévia e no gate (#16644)", () => {
  it("261224: D1 e D2 rotulam o formato novo, D3 não", () => {
    withEdition("261224", (dir) => {
      const [d1, d2, d3] = preview(dir);
      assert.match(d1, /carrossel ilustrado\. Será produzido depois da aprovação/);
      assert.match(d2, /vídeo único\. Será produzido depois da aprovação/);
      assert.match(d3, /carrossel de imagens\./);
      assert.doesNotMatch(d3, /Será produzido/);
    });
  });

  it("o rótulo segue o estado.json da produção", () => {
    withEdition("261224", (dir) => {
      const plan = editionRotationPlan(dir, ON)!;
      const state = (k: number, etapa: string) => {
        const item = join(dir, "_internal/carrossel", plan.itens[k].id);
        mkdirSync(item, { recursive: true });
        writeFileSync(join(item, "estado.json"), JSON.stringify({ etapa }));
      };
      for (const [etapa, expected] of [
        ["produzindo", /Em produção/],
        ["pronto", /aguarda aprovação/],
        ["falhou", /A produção falhou/],
        ["aprovado", /Aprovado: sai no Instagram/],
        ["recusado", /Recusado: o carrossel abaixo/],
      ] as const) {
        state(0, etapa);
        const [d1, d2] = preview(dir);
        assert.match(d1, expected);
        assert.doesNotMatch(d1, /Será produzido/);
        assert.match(d2, /Será produzido/);
      }
    });
  });

  it("#16704: 'produzindo' antigo ou de processo morto sai como falha; o de outra máquina, recente, não", () => {
    withEdition("261224", (dir) => {
      const item = join(dir, "_internal/carrossel", editionRotationPlan(dir, ON)!.itens[0].id);
      mkdirSync(item, { recursive: true });
      const dead = spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid!;
      const note = (host: string, pid: number, ageMs: number) => {
        const atualizado = new Date(Date.now() - ageMs).toISOString();
        writeFileSync(join(item, "estado.json"), JSON.stringify({ etapa: "produzindo", detalhe: "x", avisos: [], pid, host, atualizado }));
        return preview(dir)[0];
      };
      assert.match(note(hostname(), process.pid, 0), /Em produção/);
      assert.match(note(hostname(), process.pid, 3 * 3600_000), /A produção falhou/);
      assert.match(note(hostname(), dead, 0), /A produção falhou/);
      assert.match(note(`${hostname()}-outra`, dead, 0), /Em produção/);
      assert.match(note(`${hostname()}-outra`, dead, 3 * 3600_000), /A produção falhou/);
    });
  });

  it("edição anterior ao início ou rodízio desligado: sem rótulo nem linha", () => {
    withEdition("261223", (dir) => {
      assert.doesNotMatch(preview(dir).join(""), /class="instagram-format"/);
      assert.equal(editionRotationPlan(dir, ON), null);
    });
    withEdition("261224", (dir) => {
      assert.doesNotMatch(preview(dir, {}).join(""), /class="instagram-format"/);
      assert.equal(rotationGateLine(editionRotationPlan(dir, {})), "");
    });
  });

  it("linha do resumo do gate, recalculada quando os destaques mudam de ordem", () => {
    withEdition("261224", (dir) => {
      assert.equal(
        rotationGateLine(editionRotationPlan(dir, ON)),
        "Teste do Instagram: D1 carrossel ilustrado, D2 vídeo único, D3 carrossel de imagens. A produção começa no `sim`; aprovação no `/diaria-carrossel`.",
      );
      // Com o plano já gravado, a notícia leva o formato dela para a nova posição.
      mkdirSync(join(dir, "_internal/carrossel"), { recursive: true });
      writeFileSync(join(dir, "_internal/carrossel/plano.json"), JSON.stringify(editionRotationPlan(dir, ON)));
      approve(dir, [URLS[1], URLS[0], URLS[2]]);
      assert.match(rotationGateLine(editionRotationPlan(dir, ON)), /D1 vídeo único, D2 carrossel ilustrado, D3 carrossel de imagens/);
    });
  });

  it("#16669: título mudado depois da produção aparece no status e recusa o aprovar", () => {
    withEdition("261224", (dir) => {
      const plan = editionRotationPlan(dir, ON)!;
      mkdirSync(join(dir, "_internal/carrossel"), { recursive: true });
      writeFileSync(join(dir, "_internal/carrossel/plano.json"), JSON.stringify(plan));
      const item = join(dir, "_internal/carrossel", plan.itens[0].id);
      mkdirSync(item, { recursive: true });
      const cena = { titulo: "Título antigo", texto: "Uma frase.", elenco: "the WOMAN", cena: "She waits." };
      writeFileSync(join(item, "spec.json"), JSON.stringify({ source_url: plan.itens[0].source_url, formato: "desenho", personagens: "WOMAN", cenas: Array(5).fill(cena) }));
      writeFileSync(join(item, "estado.json"), JSON.stringify({ etapa: "pronto", detalhe: "6 slides", avisos: [] }));
      writeFileSync(join(dir, "02-reviewed.md"), `**DESTAQUE 1 | IA**\n\n**[Título novo](${plan.itens[0].source_url})**\n\nCorpo.\n\nPor que isso importa:\n\nMotivo.\n`);
      const status = run("carrossel-rodizio.ts", ["status", "--edition-dir", dir]);
      assert.match(status.stdout, /a capa diz .*Título antigo.*Título novo.*produzir/);
      const approve = run("carrossel-rodizio.ts", ["aprovar", "--edition-dir", dir, "--destaques", "d1"]);
      assert.notEqual(approve.status, 0);
      assert.match(approve.stdout + approve.stderr, new RegExp(`produzir --edition-dir .* --item ${plan.itens[0].id}`));
    });
  });

  it("#16669: refazer tira a notícia do manifesto antes de tudo; recusar alcança o que falhou", () => {
    withEdition("261224", (dir) => {
      const plan = editionRotationPlan(dir, ON)!;
      mkdirSync(join(dir, "_internal/carrossel", plan.itens[0].id), { recursive: true });
      writeFileSync(join(dir, "_internal/carrossel/plano.json"), JSON.stringify(plan));
      const manifest = join(dir, "_internal/carrossel-narrativo.json");
      const entries = URLS.slice(0, 2).map((source_url) => ({ source_url, media: [], stills: [] }));
      const listed = () => JSON.parse(readFileSync(manifest, "utf8")).map((e: { source_url: string }) => e.source_url);
      const { id, source_url } = plan.itens[0];
      const other = entries.map((e) => e.source_url).filter((u) => u !== source_url);
      writeFileSync(manifest, JSON.stringify(entries));
      // Sem 02-reviewed.md a produção falha antes de gastar imagem: a entrada antiga já tem de ter saído.
      const produced = run("carrossel-rodizio.ts", ["produzir", "--edition-dir", dir, "--item", id]);
      assert.notEqual(produced.status, 0, produced.stdout + produced.stderr);
      assert.deepEqual(listed(), other);
      writeFileSync(manifest, JSON.stringify(entries));
      const refused = run("carrossel-rodizio.ts", ["recusar", "--edition-dir", dir]);
      assert.equal(refused.status, 0, refused.stdout + refused.stderr);
      assert.deepEqual(listed(), other);
      assert.equal(JSON.parse(readFileSync(join(dir, "_internal/carrossel", id, "estado.json"), "utf8")).etapa, "falhou");
    });
  });

  it("#16669: o comando de refazer leva o caminho com barras normais e entre aspas", () => {
    const msg = coverTitleProblem("C:\\Meu Drive\\261224", { destaque: "d1", id: "video-1", dir: "nao-existe", source_url: URLS[0] });
    assert.match(msg!, /--edition-dir "C:\/Meu Drive\/261224" --item video-1/);
  });

  it("os CLIs usam o mesmo cálculo, com o rodízio do repo ligado ou não", () => {
    withEdition("261224", (dir) => {
      const config = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
      const plan = editionRotationPlan(dir, config);
      const line = run("carrossel-rodizio.ts", ["plano", "--edition-dir", dir]);
      assert.equal(line.status, 0, line.stderr);
      assert.equal(line.stdout.trim(), rotationGateLine(plan));
      const out = join(dir, "_internal/social-preview.html");
      const r = run("render-social-html.ts", ["--md", join(dir, "03-social.md"), "--out", out]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(readFileSync(out, "utf8").includes('class="instagram-format"'), plan !== null);
    });
  });
});
