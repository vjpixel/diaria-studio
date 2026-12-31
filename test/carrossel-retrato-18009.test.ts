/** #18009: retrato de figura pública no carrossel pintado. Rede e gerador injetados: nada sai da máquina. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "node:test";
import sharp from "sharp";
import { generateCast } from "../scripts/carrossel-narrativo.ts";
import { reviewStoryboards, saveStory } from "../scripts/carrossel-rodizio.ts";
import { agyReferenceTag, runWithImageFallback } from "../scripts/lib/image-backends.ts";
import { anonymizeSpec, buildCastPrompt, parseNarrativeSpec } from "../scripts/lib/narrative-carousel.ts";
import { fetchFreePortrait, isFreeLicense, PORTRAIT_PHOTO, portraitRefusal, portraitWarnings, refusalDetail, WIKIMEDIA_USER_AGENT, type PortraitResult } from "../scripts/lib/retrato-publico.ts";

const scene = { titulo: "Um título", texto: "Uma frase curta.", elenco: "the SPEAKER", cena: "The SPEAKER stands in a dark room." };
const pessoa = { nome: "Alexandr Wang", organizacao: "Meta; Scale AI", personagem: "SPEAKER", sem_retrato: "SPEAKER: an anonymous figure seen from behind, green coat" };
const raw = { source_url: "https://ex.com/a", personagens: "SPEAKER: a young man, short dark hair, navy shirt", pessoa_publica: pessoa, cenas: Array(5).fill(scene) };
const spec = parseNarrativeSpec(raw);
const temp = () => mkdtempSync(join(tmpdir(), "retrato-18009-"));
const foto = { pagina: "https://commons.wikimedia.org/wiki/File:X.jpg", arquivo_url: "https://upload.wikimedia.org/x.jpg", licenca: "CC BY-SA 4.0", licenca_url: null, autor: "Meta" };
const artigo = { titulo: "Alexandr Wang", descricao: "American entrepreneur", url: "https://en.wikipedia.org/wiki/Alexandr_Wang" };
const found = async (): Promise<PortraitResult> => ({ ok: true, bytes: Buffer.from("jpg"), foto, artigo });
const refusal = () => new Error("CODEX_FAILED exit=1: request rejected by our content policy");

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
    assert.throws(() => parseNarrativeSpec({ ...raw, pessoa_publica: { ...pessoa, organizacao: "" } }), /organizacao/);
    // Sobrenome que é palavra comum: só com a inicial maiúscula ou em caixa alta.
    assert.doesNotThrow(() => parseNarrativeSpec({ ...raw, personagens: "SPEAKER: a man dressed like a cook", pessoa_publica: { ...pessoa, nome: "Tim Cook" } }));
  });

  it("a trava do nome ignora o parêntese e pega as partes distintivas, não a partícula", () => {
    const withText = (nome: string, cena: string) => () => parseNarrativeSpec({ ...raw, pessoa_publica: { ...pessoa, nome }, cenas: Array(5).fill({ ...scene, cena }) });
    assert.throws(withText("Michael Jordan (scientist)", "Jordan stands."), /nome não pode/);
    assert.throws(withText("Michael Jordan (scientist)", "michael jordan stands."), /nome não pode/);
    assert.throws(withText("Luiz Inácio Lula da Silva", "Lula stands."), /nome não pode/);
    assert.doesNotThrow(withText("Luiz Inácio Lula da Silva", "Da Vinci drawings on the wall of the scientist."));
    assert.doesNotThrow(withText("Mark Chen", "Mark the empty chair with light."));
  });

  it("sem retrato, a figura anônima vale também no elenco e na cena", () => {
    const semEla = { ...scene, elenco: "only two hands", cena: "Two hands on a desk." };
    const a = anonymizeSpec(parseNarrativeSpec({ ...raw, cenas: [scene, semEla, scene, scene, scene] }));
    assert.equal(a.pessoa_publica, undefined);
    for (const t of [a.personagens, a.cenas[0].elenco, a.cenas[0].cena]) assert.match(t, /face never visible/);
    assert.deepEqual(a.cenas[1], semEla);
    assert.doesNotThrow(() => parseNarrativeSpec(a));
  });

  it("o nome só entra no prompt do elenco quando a foto vai junto", () => {
    assert.match(buildCastPrompt(spec, pessoa), /attached photo shows Alexandr Wang/);
    assert.match(buildCastPrompt(spec, pessoa), /oil painting.*never a photograph/s);
    assert.doesNotMatch(buildCastPrompt(spec), /Alexandr|Wang|attached photo/);
  });
});

describe("#18009 portraitRefusal", () => {
  /** A cadeia de verdade, com executores falsos que lançam. */
  const chain = async (primary: string, fallback: string, last?: string) => {
    const fail = (m: string) => () => {
      throw new Error(m);
    };
    try {
      await runWithImageFallback({ generator: "antigravity", fallback: "codex", runPrimary: fail(primary), runFallback: fail(fallback), ...(last ? { lastResort: "gemini" as const, runLastResort: fail(last) } : {}) });
    } catch (e) {
      return portraitRefusal(e);
    }
    throw new Error("a cadeia não falhou");
  };
  const policy = "NO_IMAGE_IN_RESPONSE: {\"finishReason\":\"IMAGE_SAFETY\"}";

  it("cota num gerador não anula a recusa de quem rodou", async () => {
    assert.equal(await chain("ANTIGRAVITY_QUOTA: cota de imagem do agy esgotada", "CODEX_FAILED exit=1: content policy"), "recusa");
    assert.equal(await chain("ANTIGRAVITY_QUOTA: esgotada", "CODEX_FAILED exit=1: content policy", policy), "recusa");
    assert.equal(await chain("HTTP 429 RESOURCE_EXHAUSTED", "HTTP 429 quota"), null, "nenhum rodou");
  });

  it("falha técnica nunca é recusa", async () => {
    for (const m of ["connect ECONNREFUSED 127.0.0.1", "Connection refused", "server refused to connect", "CODEX_TIMEOUT após 600s", "HTTP 500: content policy service", "CODEX_FAILED exit=1: boom"]) {
      assert.equal(portraitRefusal(new Error(m)), null, m);
      assert.equal(await chain("NO_IMAGE_FILE: sem imagem", m), null, m);
    }
  });

  it("#18072: agy sem ler a foto (REFERENCE_FAILED) é falha, não figura anônima", async () => {
    // Forma do erro de `antigravity-image.js`; o texto depois do código é do modelo.
    const m = "NO_IMAGE_FILE: Antigravity terminou sem gravar imagem: REFERENCE_FAILED: could not read the reference file";
    assert.equal(portraitRefusal(new Error(m)), null);
    assert.equal(await chain(m, "CODEX_FAILED exit=1: content policy"), null);
  });

  it("REFERENCE_FAILED por política é recusa, no texto ou só na marca", () => {
    const head = "NO_IMAGE_FILE: Antigravity terminou sem gravar imagem:";
    assert.equal(portraitRefusal(new Error(`${head} REFERENCE_FAILED: blocked by content policy`)), "recusa");
    assert.equal(portraitRefusal(new Error(`${head} a […] b [agy_referencia=recusa]`)), "recusa");
    assert.equal(portraitRefusal(new Error(`${head} a […] b [agy_referencia=falhou]`)), null);
    // A marca sai da resposta inteira do agy.
    assert.equal(agyReferenceTag("REFERENCE_FAILED: could not read the file"), "[agy_referencia=falhou]");
    assert.equal(agyReferenceTag("REFERENCE_FAILED: blocked by content policy"), "[agy_referencia=recusa]");
    assert.equal(agyReferenceTag("The image was generated."), undefined);
  });

  it("sem imagem não é chamado de recusa", async () => {
    assert.equal(portraitRefusal(new Error("NO_IMAGE_FILE: Codex terminou sem gravar image.png")), "sem_imagem");
    assert.equal(await chain("NO_IMAGE_FILE: nada", "CODEX_FAILED: content policy"), "sem_imagem");
  });
});

describe("#18009 generateCast", () => {
  const run = async (dir: string, deps: Parameters<typeof generateCast>[4], s: typeof spec = spec) => generateCast(dir, s, join(dir, "personagens.jpg"), "carrossel", deps);

  it("foto livre vai como referência, com a origem registrada antes da imagem", async () => {
    const dir = temp();
    let antes: unknown;
    await run(dir, { portrait: found, generate: async (_p, _o, refs) => {
      antes = record(dir).resultado;
      assert.deepEqual(refs.map((r) => basename(r)), [PORTRAIT_PHOTO]);
    } });
    assert.equal(antes, "foto");
    assert.equal(record(dir).foto.licenca, "CC BY-SA 4.0");
    const avisos = portraitWarnings(dir).join("\n");
    assert.match(avisos, /American entrepreneur.*confira se é a pessoa certa/);
    assert.doesNotMatch(avisos, /crédito/);
    assert.equal(existsSync(join(dir, "spec.json")), false, "a spec não muda");
  });

  it("recusa vai direto para a figura anônima, sem reescrever o pedido", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    const g = fakeGenerate(1);
    await run(dir, { portrait: found, generate: g.generate });
    assert.equal(g.calls.length, 2);
    assert.match(g.calls[1].prompt, /anonymous figure seen from behind/);
    assert.deepEqual(g.calls[1].refs, []);
    assert.equal(specOn(dir).pessoa_publica, undefined);
    assert.match(specOn(dir).cenas[0].cena, /face never visible/);
    assert.match(portraitWarnings(dir)[0], /Alexandr Wang NÃO foi retratado \(o gerador recusou/);
    // O `--refazer` depois não apaga o aviso.
    await run(dir, { generate: g.generate }, parseNarrativeSpec(specOn(dir)));
    assert.equal(record(dir).resultado, "figura");
  });

  it("sem imagem o motivo não diz que recusou", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    await run(dir, { portrait: found, generate: fakeGenerate(1, () => new Error("NO_IMAGE_FILE: nada")).generate });
    assert.match(record(dir).motivo, /^o gerador terminou sem imagem; NO_IMAGE_FILE: nada$/);
  });

  it("o motivo traz o erro e a fala de cada gerador, com o segredo mascarado", () => {
    const codex = Object.assign(new Error("NO_IMAGE_FILE: sem gravar"), { detail: "I can't paint this person" });
    const chain = Object.assign(new Error("x"), {
      generatorErrors: [
        { generator: "antigravity", error: new Error("content policy Authorization: Bearer abc123segredo") },
        { generator: "codex", error: codex },
      ],
    });
    const detail = refusalDetail(chain);
    assert.match(detail, /antigravity: content policy.*codex: NO_IMAGE_FILE: sem gravar \| I can't paint this person/);
    assert.doesNotMatch(detail, /abc123segredo/);
  });

  it("no --refazer que cai na figura anônima, a falha da 2ª geração não deixa a folha com o rosto", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    writeFileSync(join(dir, "personagens.jpg"), "rosto real");
    let calls = 0;
    const generate = async () => {
      throw ++calls === 1 ? refusal() : new Error("CODEX_TIMEOUT após 600s");
    };
    await assert.rejects(run(dir, { portrait: found, generate }), /CODEX_TIMEOUT/);
    assert.equal(existsSync(join(dir, "personagens.jpg")), false);
    assert.equal(record(dir).resultado, "figura");
  });

  it("sem foto livre não descreve a pessoa: figura anônima direto", async (t) => {
    t.mock.method(console, "warn", () => {});
    const dir = temp();
    const g = fakeGenerate(0);
    await run(dir, { portrait: async () => ({ ok: false, motivo: "licença da foto não aceita: Fair use" }), generate: g.generate });
    assert.equal(g.calls.length, 1);
    assert.match(g.calls[0].prompt, /anonymous figure/);
    assert.match(portraitWarnings(dir)[0], /Fair use/);
  });

  it("falha técnica do gerador ou da consulta sobe, sem trocar a pessoa nem gerar de novo", async () => {
    const dir = temp();
    const g = fakeGenerate(1, () => new Error("CODEX_FAILED exit=1: usage limit"));
    await assert.rejects(run(dir, { portrait: found, generate: g.generate }), /usage limit/);
    assert.equal(g.calls.length, 1);
    const g2 = fakeGenerate(0);
    await assert.rejects(run(dir, { portrait: async () => Promise.reject(new Error("HTTP 503")), generate: g2.generate }), /503/);
    assert.equal(g2.calls.length, 0);
    assert.equal(existsSync(join(dir, "spec.json")), false);
  });
});

describe("#18009 rótulo por palavra inteira", () => {
  it("MAN não casa com WOMAN", () => {
    const man = { ...pessoa, personagem: "MAN", sem_retrato: "MAN: an anonymous figure" };
    assert.throws(() => parseNarrativeSpec({ ...raw, personagens: "WOMAN: red coat", pessoa_publica: man }), /tem de aparecer/);
    const woman = { ...scene, elenco: "the WOMAN", cena: "The WOMAN walks." };
    const a = anonymizeSpec(parseNarrativeSpec({ ...raw, personagens: "MAN: navy shirt. WOMAN: red coat", pessoa_publica: man, cenas: Array(5).fill(woman) }));
    assert.deepEqual(a.cenas[0], woman);
  });
});

describe("#18009 história nova", () => {
  it("a história nova apaga os derivados da anterior e só eles", () => {
    const dir = temp();
    mkdirSync(join(dir, "pintura"));
    const derived = ["revisao.json", "personagens.jpg", PORTRAIT_PHOTO, "retrato.json", "roteiro-1.jpg", "revisao-5.jpg", join("pintura", "roteiro-1.sha")];
    const kept = ["convite.jpg", "producao.log", "minha-foto.jpg"];
    for (const f of [...derived, ...kept]) writeFileSync(join(dir, f), "x");
    saveStory(dir, { spec, sentido: { divergencias: [], nao_conferido: null } });
    for (const f of derived) assert.equal(existsSync(join(dir, f)), false, f);
    for (const f of kept) assert.ok(existsSync(join(dir, f)), f);
  });
});

describe("#18009 fetchFreePortrait", () => {
  // Formato das respostas conferido em 31/12/2026 para Alexandr_Wang (action=query pageimages na
  // en.wikipedia, wbgetclaims na Wikidata, imageinfo com extmetadata no Commons), valores sintéticos.
  interface Opts {
    license?: string;
    birth?: string | null;
    human?: string;
    missing?: boolean;
    extract?: string;
    claims?: unknown[];
    /** Respostas da Wikipedia antes da boa. */
    failures?: Array<() => Response>;
  }
  async function fakeFetch(opts: Opts = {}) {
    const image = await sharp({ create: { width: 20, height: 30, channels: 3, background: "#333" } }).png().toBuffer();
    const urls: string[] = [];
    const agents: string[] = [];
    const failures = [...(opts.failures ?? [])];
    const json = (body: unknown) => new Response(JSON.stringify(body));
    const fn = (async (url: string, init?: RequestInit) => {
      urls.push(url);
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      const u = new URL(url);
      if (u.hostname === "thumb.wikimedia.org") return new Response(new Uint8Array(image));
      if (u.hostname === "www.wikidata.org") {
        const p = u.searchParams.get("property")!;
        if (p === "P31") return json({ claims: { P31: [{ mainsnak: { datavalue: { value: { id: opts.human ?? "Q5" } } } }] } });
        const birth = opts.birth === undefined ? "+1997-00-00T00:00:00Z" : opts.birth;
        return json({ claims: { P569: opts.claims ?? (birth ? [{ rank: "normal", mainsnak: { datavalue: { value: { time: birth } } } }] : []) } });
      }
      if (u.hostname === "commons.wikimedia.org") {
        if (opts.missing) return json({ query: { pages: [{ missing: true }] } });
        const extmetadata = { LicenseShortName: { value: opts.license ?? "CC BY-SA 4.0" }, Artist: { value: '<a href="x">Meta Platforms, Inc.</a>' } };
        return json({ query: { pages: [{ imagerepository: "local", imageinfo: [{ thumburl: "https://thumb.wikimedia.org/a.jpg", descriptionurl: "https://commons.wikimedia.org/wiki/File:A.jpg", mime: "image/jpeg", extmetadata }] }] } });
      }
      const failure = failures.shift();
      if (failure) return failure();
      return json({ query: { pages: [{ title: "Alexandr Wang", description: "American entrepreneur (born 1997)", extract: opts.extract ?? "He is the chief AI officer of Meta Platforms.", pageimage: "A.jpg", pageprops: { wikibase_item: "Q1" } }] } });
    }) as typeof fetch;
    return { fn, urls, agents };
  }
  const now = new Date("2026-12-31T00:00:00Z");
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const get = (fn: typeof fetch) => fetchFreePortrait("Alexandr Wang", "Meta; Scale AI", fn, now, sleep);

  it("foto livre de adulto volta com a origem e o artigo, com o contato no User-Agent", async () => {
    const f = await fakeFetch();
    const r = await get(f.fn);
    assert.ok(r.ok);
    assert.deepEqual([r.foto.licenca, r.foto.autor, r.foto.arquivo_url], ["CC BY-SA 4.0", "Meta Platforms, Inc.", "https://thumb.wikimedia.org/a.jpg"]);
    assert.deepEqual(r.artigo, { titulo: "Alexandr Wang", descricao: "American entrepreneur (born 1997)", url: "https://en.wikipedia.org/wiki/Alexandr_Wang" });
    assert.equal((await sharp(r.bytes).metadata()).format, "jpeg");
    assert.match(f.urls[0], /pilicense=free/);
    assert.equal(WIKIMEDIA_USER_AGENT, "carrossel-retrato/1.0 (https://diar.ia.br)");
    assert.ok(f.agents.every((a) => a === WIKIMEDIA_USER_AGENT));
  });

  it("recusa homônimo, sem nascimento, menor, licença não livre, fora do Commons e não pessoa", async () => {
    const motivo = async (opts: Opts) => {
      const f = await fakeFetch(opts);
      const r = await get(f.fn);
      assert.equal(r.ok, false);
      assert.ok(!f.urls.some((u) => u.startsWith("https://thumb.")), "não baixa a foto");
      return r.ok ? "" : r.motivo;
    };
    assert.match(await motivo({ extract: "Mark Chen is a Taiwanese politician." }), /homônimo/);
    assert.match(await motivo({ birth: null }), /sem data de nascimento/);
    assert.match(await motivo({ license: "CC BY-NC 2.0" }), /licença da foto não aceita/);
    assert.match(await motivo({ missing: true }), /não está no Wikimedia Commons/);
    assert.match(await motivo({ birth: "+2010-05-01T00:00:00Z" }), /menor/);
    assert.match(await motivo({ human: "Q4830453" }), /não é de uma pessoa/);
  });

  it("P569 respeita o rank", async () => {
    const claim = (rank: string, year: number) => ({ rank, mainsnak: { datavalue: { value: { time: `+${year}-01-01T00:00:00Z` } } } });
    assert.equal((await get((await fakeFetch({ claims: [claim("deprecated", 2015), claim("normal", 1980)] })).fn)).ok, true);
    assert.equal((await get((await fakeFetch({ claims: [claim("normal", 1980), claim("preferred", 2012)] })).fn)).ok, false);
    assert.equal((await get((await fakeFetch({ claims: [claim("deprecated", 1980)] })).fn)).ok, false);
  });

  it("429, 5xx e rede são repetidos, respeitando o Retry-After", async () => {
    waits.length = 0;
    const f = await fakeFetch({ failures: [() => new Response("", { status: 429, headers: { "Retry-After": "7" } }), () => new Response("", { status: 503 })] });
    assert.equal((await get(f.fn)).ok, true);
    assert.deepEqual(waits, [7000, 3000]);
  });

  it("falha que persiste lança, e Retry-After longo não é atropelado", async () => {
    waits.length = 0;
    await assert.rejects(get((async () => new Response("", { status: 503 })) as typeof fetch), /HTTP 503/);
    assert.equal(waits.length, 2);
    await assert.rejects(get((async () => Promise.reject(new Error("The operation was aborted due to timeout"))) as typeof fetch), /timeout/);
    waits.length = 0;
    await assert.rejects(get((async () => new Response("", { status: 429, headers: { "Retry-After": "3600" } })) as typeof fetch), /HTTP 429/);
    assert.equal(waits.length, 0);
    await assert.rejects(get((async () => new Response(JSON.stringify({ error: { code: "ratelimited" } }))) as typeof fetch), /ratelimited/);
  });

  it("lista de licenças", () => {
    for (const ok of ["CC0", "Public domain", "CC BY 2.0", "CC BY-SA 3.0 de", "CC BY-SA 4.0"]) assert.ok(isFreeLicense(ok), ok);
    for (const no of ["", "Fair use", "CC BY-NC 4.0", "CC BY-ND 2.0", "CC BY-NC-SA 3.0", "GFDL"]) assert.ok(!isFreeLicense(no), no);
  });
});

describe("#18009 revisor", () => {
  const review = async (s: object, facts?: string, rewrite?: string) => {
    const dir = temp();
    writeFileSync(join(dir, "spec.json"), JSON.stringify(s));
    let input = "";
    let round = 0;
    await reviewStoryboards(dir, "desenho", {
      paint: () => {
        for (let n = 1; n <= 5; n++) writeFileSync(join(dir, `roteiro-${n}.jpg`), "x");
      },
      narrativo: () => {},
      step: () => {},
      facts,
      ask: ((_a: string, i: string) => {
        input ||= i;
        const bad = rewrite !== undefined && round++ === 0;
        return { cenas: [1, 2, 3, 4, 5].map((n) => (bad && n === 2 ? { n, ok: false, problema: "x", cena: rewrite } : { n, ok: true })) };
      }) as never,
    });
    return { input, spec: specOn(dir) };
  };

  it("recebe quem é o retratado e os fatos, sem o nome no rótulo", async (t) => {
    t.mock.method(console, "log", () => {});
    const { input } = await review(raw, "O executivo falou em áudio.");
    assert.match(input, /PESSOA RETRATADA: SPEAKER/);
    assert.match(input, /O executivo falou em áudio\./);
    assert.doesNotMatch((await review({ ...raw, pessoa_publica: undefined }, "x")).input, /PESSOA RETRATADA|FATOS/);
  });

  it("reescrita que cita o nome é descartada e a spec continua válida", async (t) => {
    t.mock.method(console, "log", () => {});
    const warn = t.mock.method(console, "warn", () => {});
    const { spec: saved } = await review(raw, "x", "Alexandr Wang sits.");
    assert.equal(saved.cenas[1].cena, scene.cena);
    assert.doesNotThrow(() => parseNarrativeSpec(saved));
    assert.match(String(warn.mock.calls[0].arguments[0]), /reescrita do revisor descartada/);
    assert.equal((await review(raw, "x", "The SPEAKER sits.")).spec.cenas[1].cena, "The SPEAKER sits.");
  });
});
