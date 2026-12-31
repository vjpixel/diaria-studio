/** #18009: retrato de figura pública no carrossel pintado. Rede e gerador injetados: nada sai da máquina. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { generateCast } from "../scripts/carrossel-narrativo.ts";
import { reviewStoryboards } from "../scripts/carrossel-rodizio.ts";
import { buildCastPrompt, parseNarrativeSpec } from "../scripts/lib/narrative-carousel.ts";
import { fetchFreePortrait, isFreeLicense, isGeneratorRefusal, PORTRAIT_PHOTO, portraitWarnings, type PortraitResult } from "../scripts/lib/retrato-publico.ts";

const scene = { titulo: "Um título", texto: "Uma frase curta.", elenco: "the SPEAKER", cena: "The SPEAKER stands in a dark room." };
const pessoa = { nome: "Alexandr Wang", personagem: "SPEAKER", sem_retrato: "SPEAKER: an invented grey-haired man, green coat" };
const raw = { source_url: "https://ex.com/a", personagens: "SPEAKER: a young man, short dark hair, navy shirt", pessoa_publica: pessoa, cenas: Array(5).fill(scene) };
const spec = parseNarrativeSpec(raw);
const temp = () => mkdtempSync(join(tmpdir(), "retrato-18009-"));
const foto = { pagina: "https://commons.wikimedia.org/wiki/File:X.jpg", arquivo_url: "https://upload.wikimedia.org/x.jpg", licenca: "CC BY-SA 4.0", licenca_url: null, autor: "Meta", credito: null, exige_credito: true };
const found = async (): Promise<PortraitResult> => ({ ok: true, bytes: Buffer.from("jpg"), foto });
const refusal = () => new Error("NO_IMAGE_FILE: Codex terminou sem gravar image.png");

/** Gerador falso: recusa as primeiras `refusals` chamadas. */
function fakeGenerate(refusals: number, error: () => Error = refusal) {
  const calls: Array<{ prompt: string; refs: string[] }> = [];
  return {
    calls,
    generate: async (prompt: string, _out: string, refs: string[]) => {
      calls.push({ prompt, refs: refs.map((r) => basename(r)) });
      if (calls.length <= refusals) throw error();
    },
  };
}
const record = (dir: string) => JSON.parse(readFileSync(join(dir, "retrato.json"), "utf8"));
const specOn = (dir: string) => JSON.parse(readFileSync(join(dir, "spec.json"), "utf8"));

describe("#18009 spec com pessoa_publica", () => {
  it("aceita a figura marcada e trata null como ausente", () => {
    assert.equal(spec.pessoa_publica?.nome, "Alexandr Wang");
    assert.equal(parseNarrativeSpec({ ...raw, pessoa_publica: null }).pessoa_publica, undefined);
  });

  it("recusa o nome na descrição, em sem_retrato ou na cena, e rótulo que não existe", () => {
    assert.throws(() => parseNarrativeSpec({ ...raw, personagens: "SPEAKER: Alexandr Wang, young man" }), /nome não pode aparecer/);
    assert.throws(() => parseNarrativeSpec({ ...raw, pessoa_publica: { ...pessoa, sem_retrato: "SPEAKER: WANG" } }), /nome não pode aparecer/);
    assert.throws(() => parseNarrativeSpec({ ...raw, cenas: Array(5).fill({ ...scene, cena: "Wang speaks." }) }), /nome não pode aparecer/);
    assert.throws(() => parseNarrativeSpec({ ...raw, pessoa_publica: { ...pessoa, personagem: "CHIEF" } }), /tem de aparecer/);
    // Sobrenome que é palavra comum: só com a inicial maiúscula ou em caixa alta.
    assert.doesNotThrow(() => parseNarrativeSpec({ ...raw, personagens: "SPEAKER: a man dressed like a cook", pessoa_publica: { ...pessoa, nome: "Tim Cook" } }));
  });

  it("o nome só entra no prompt do elenco quando a foto vai junto", () => {
    assert.match(buildCastPrompt(spec, pessoa), /attached photo shows Alexandr Wang/);
    assert.doesNotMatch(buildCastPrompt(spec), /Alexandr|Wang|attached photo/);
  });
});

describe("#18009 generateCast", () => {
  it("foto livre vai como referência e a origem fica registrada com o aviso de crédito", async () => {
    const dir = temp();
    const g = fakeGenerate(0);
    await generateCast(dir, spec, join(dir, "personagens.jpg"), "carrossel", { portrait: found, generate: g.generate });
    assert.deepEqual(g.calls.map((c) => c.refs), [[PORTRAIT_PHOTO]]);
    assert.equal(record(dir).resultado, "foto");
    assert.equal(record(dir).foto.licenca, "CC BY-SA 4.0");
    assert.match(portraitWarnings(dir).join("\n"), /exige crédito.*Foto: Meta, CC BY-SA 4\.0/s);
    assert.equal(existsSync(join(dir, "spec.json")), false, "a spec não muda");
  });

  it("recusa com foto cai na descrição, sem foto nem nome", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    const g = fakeGenerate(1);
    await generateCast(dir, spec, join(dir, "personagens.jpg"), "carrossel", { portrait: found, generate: g.generate });
    assert.deepEqual(g.calls[1].refs, []);
    assert.doesNotMatch(g.calls[1].prompt, /Wang/);
    assert.equal(record(dir).resultado, "descricao");
    assert.match(portraitWarnings(dir)[0], /só por descrição/);
  });

  it("recusa duas vezes: figura inventada, spec regravada e aviso, sem lançar", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    const g = fakeGenerate(2);
    await generateCast(dir, spec, join(dir, "personagens.jpg"), "carrossel", { portrait: found, generate: g.generate });
    assert.match(g.calls[2].prompt, /invented grey-haired man/);
    assert.equal(specOn(dir).personagens, pessoa.sem_retrato);
    assert.equal(specOn(dir).pessoa_publica, undefined);
    assert.match(portraitWarnings(dir)[0], /Alexandr Wang NÃO foi retratado/);
    // O `--refazer` depois não apaga o aviso.
    await generateCast(dir, parseNarrativeSpec(specOn(dir)), join(dir, "personagens.jpg"), "carrossel", { generate: g.generate });
    assert.equal(record(dir).resultado, "figura");
  });

  it("sem foto livre não descreve a pessoa: figura inventada direto", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    const g = fakeGenerate(0);
    await generateCast(dir, spec, join(dir, "personagens.jpg"), "carrossel", { portrait: async () => ({ ok: false, motivo: "licença da foto não aceita: Fair use" }), generate: g.generate });
    assert.equal(g.calls.length, 1);
    assert.match(g.calls[0].prompt, /invented grey-haired man/);
    assert.match(portraitWarnings(dir)[0], /Fair use/);
  });

  it("falha que não é recusa sobe e não troca a pessoa por figura inventada", async () => {
    const dir = temp();
    const g = fakeGenerate(1, () => new Error("CODEX_FAILED exit=1: usage limit"));
    await assert.rejects(generateCast(dir, spec, join(dir, "personagens.jpg"), "carrossel", { portrait: found, generate: g.generate }), /usage limit/);
    assert.equal(existsSync(join(dir, "retrato.json")), false);
    assert.equal(isGeneratorRefusal(new Error("NO_IMAGE_FILE: HTTP 429 quota")), false);
  });
});

describe("#18009 fetchFreePortrait", () => {
  // Formato das respostas conferido em 31/12/2026 para Alexandr_Wang (action=query pageimages na
  // en.wikipedia, wbgetclaims na Wikidata, imageinfo com extmetadata no Commons), valores sintéticos.
  async function fakeFetch(opts: { license?: string; birth?: string; human?: string; missing?: boolean } = {}) {
    const image = await sharp({ create: { width: 20, height: 30, channels: 3, background: "#333" } }).png().toBuffer();
    const urls: string[] = [];
    const json = (body: unknown) => new Response(JSON.stringify(body));
    const fn = (async (url: string) => {
      urls.push(url);
      const u = new URL(url);
      if (u.hostname === "thumb.wikimedia.org") return new Response(new Uint8Array(image));
      if (u.hostname === "www.wikidata.org") {
        const p = u.searchParams.get("property")!;
        const value = p === "P31" ? { id: opts.human ?? "Q5" } : { time: opts.birth ?? "+1997-00-00T00:00:00Z" };
        return json({ claims: { [p]: [{ mainsnak: { datavalue: { value } } }] } });
      }
      if (u.hostname === "commons.wikimedia.org") {
        if (opts.missing) return json({ query: { pages: [{ missing: true }] } });
        const extmetadata = { LicenseShortName: { value: opts.license ?? "CC BY-SA 4.0" }, AttributionRequired: { value: "true" }, Artist: { value: '<a href="x">Meta Platforms, Inc.</a>' } };
        return json({ query: { pages: [{ imagerepository: "local", imageinfo: [{ thumburl: "https://thumb.wikimedia.org/a.jpg", descriptionurl: "https://commons.wikimedia.org/wiki/File:A.jpg", mime: "image/jpeg", extmetadata }] }] } });
      }
      return json({ query: { pages: [{ pageimage: "A.jpg", pageprops: { wikibase_item: "Q1" } }] } });
    }) as typeof fetch;
    return { fn, urls };
  }
  const now = new Date("2026-12-31T00:00:00Z");

  it("foto livre de adulto volta com origem, autor e exigência de crédito", async () => {
    const f = await fakeFetch();
    const r = await fetchFreePortrait("Alexandr Wang", f.fn, now);
    assert.ok(r.ok);
    assert.deepEqual([r.foto.licenca, r.foto.autor, r.foto.exige_credito], ["CC BY-SA 4.0", "Meta Platforms, Inc.", true]);
    assert.equal((await sharp(r.bytes).metadata()).format, "jpeg");
    assert.match(f.urls[0], /pilicense=free/);
  });

  it("recusa licença não livre, arquivo fora do Commons, menor e artigo que não é de pessoa", async () => {
    const motivo = async (opts: Parameters<typeof fakeFetch>[0]) => {
      const f = await fakeFetch(opts);
      const r = await fetchFreePortrait("X", f.fn, now);
      assert.equal(r.ok, false);
      assert.ok(!f.urls.some((u) => u.startsWith("https://thumb.")), "não baixa a foto");
      return r.ok ? "" : r.motivo;
    };
    assert.match(await motivo({ license: "CC BY-NC 2.0" }), /licença da foto não aceita/);
    assert.match(await motivo({ missing: true }), /não está no Wikimedia Commons/);
    assert.match(await motivo({ birth: "+2010-05-01T00:00:00Z" }), /menor/);
    assert.match(await motivo({ human: "Q4830453" }), /não é de uma pessoa/);
  });

  it("falha de rede vira motivo, sem lançar", async () => {
    const r = await fetchFreePortrait("X", (async () => new Response("", { status: 503 })) as typeof fetch, now);
    assert.match(r.ok ? "" : r.motivo, /HTTP 503/);
  });

  it("lista de licenças", () => {
    for (const ok of ["CC0", "Public domain", "CC BY 2.0", "CC BY-SA 3.0 de", "CC BY-SA 4.0"]) assert.ok(isFreeLicense(ok), ok);
    for (const no of ["", "Fair use", "CC BY-NC 4.0", "CC BY-ND 2.0", "CC BY-NC-SA 3.0", "GFDL"]) assert.ok(!isFreeLicense(no), no);
  });
});

describe("#18009 revisor", () => {
  const ask = async (s: object, facts?: string) => {
    const dir = temp();
    writeFileSync(join(dir, "spec.json"), JSON.stringify(s));
    let input = "";
    await reviewStoryboards(dir, "desenho", {
      paint: () => {
        for (let n = 1; n <= 5; n++) writeFileSync(join(dir, `roteiro-${n}.jpg`), "x");
      },
      narrativo: () => {},
      step: () => {},
      facts,
      ask: ((_a: string, i: string) => {
        input = i;
        return { cenas: [1, 2, 3, 4, 5].map((n) => ({ n, ok: true })) };
      }) as never,
    });
    return input;
  };

  it("recebe quem é o retratado e os fatos, sem o nome no rótulo", async (t) => {
    t.mock.method(console, "log", () => {});
    const input = await ask(raw, "O executivo falou em áudio.");
    assert.match(input, /PESSOA RETRATADA: SPEAKER/);
    assert.match(input, /O executivo falou em áudio\./);
    assert.doesNotMatch(await ask({ ...raw, pessoa_publica: undefined }, "x"), /PESSOA RETRATADA|FATOS/);
  });
});
