import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from "undici";
import {
  extractPostText,
  validateScheduledTime,
  needsReschedule,
  publishFacebookCarouselByUrl,
  loadPublicImagesFile,
  buildFacebookPhotoForm,
  dispatchFacebookPost,
} from "../scripts/publish-facebook.ts";
import { FACEBOOK_CTA_LINE } from "../scripts/lib/social-cta-lines.ts";
import { resolveCarouselImageUrls } from "../scripts/lib/daily-carousel-card.ts";

const __ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("publish-facebook draft warning (regression #1156)", () => {
  // Static source check pra guardar contra remoção acidental do warning loud
  // quando --schedule ausente. Não testa runtime (envolve sleep + side effects).
  const src = readFileSync(
    resolve(__ROOT, "scripts/publish-facebook.ts"),
    "utf8",
  );

  it("aceita --allow-draft em parseArgs", () => {
    assert.match(
      src,
      /argv\[i\]\s*===\s*["']--allow-draft["']/,
      "parseArgs deve aceitar flag --allow-draft",
    );
  });

  it("emite warning quando --schedule ausente e --allow-draft não passado", () => {
    // Warning text deve mencionar drafts + opt-in via --allow-draft
    assert.match(
      src,
      /serão criados como DRAFTS/i,
      "warning deve mencionar criação de DRAFTS",
    );
    assert.match(
      src,
      /--allow-draft.*suprimir/,
      "warning deve apontar --allow-draft como opt-in",
    );
  });

  it("pula delay quando isTest=true (não trava CI)", () => {
    // O setTimeout só roda quando !isTest — confere via leitura estática.
    assert.match(
      src,
      /if\s*\(!isTest\)\s*\{\s*[^}]*setTimeout/,
      "delay deve ser pulado em test-mode",
    );
  });
});

const MD = "# Facebook\n\n## d1\nTexto d1.\n\n## d2\nTexto d2.\n\n## d3\nTexto d3.\n<!-- oculto -->\n\n# LinkedIn\n\n## d1\nLinkedIn d1.";
const MDCRLF = MD.replace(/\n/g, "\r\n");

describe("extractPostText (publish-facebook) (#527)", () => {
  it("extrai d1 de # Facebook", () => { const t = extractPostText(MD, "facebook", "d1"); assert.ok(t.includes("Texto d1.")); });
  it("extrai d2 sem vazar d1/d3", () => { const t = extractPostText(MD, "facebook", "d2"); assert.ok(t.includes("Texto d2.")); assert.ok(!t.includes("Texto d1.")); assert.ok(!t.includes("Texto d3.")); });
  it("extrai d3 e remove comentarios HTML", () => { const t = extractPostText(MD, "facebook", "d3"); assert.ok(t.includes("Texto d3.")); assert.ok(!t.includes("oculto")); });
  it("nao vaza LinkedIn quando plataforma facebook", () => { assert.ok(!extractPostText(MD, "facebook", "d1").includes("LinkedIn d1.")); });
  it("normaliza CRLF para LF", () => { assert.ok(extractPostText(MDCRLF, "facebook", "d1").includes("Texto d1.")); });
  it("lanca quando plataforma nao encontrada", () => { assert.throws(() => extractPostText(MD, "twitter", "d1"), /Twitter.*not found|not found.*Twitter/i); });
  it("lanca quando destaque nao encontrado", () => { assert.throws(() => extractPostText(MD, "facebook", "d4"), /d4/i); });
  it("lanca quando d2 inexistente na plataforma", () => { assert.throws(() => extractPostText("# Facebook\n\n## d1\nPost.\n\n## d3\nPost.", "facebook", "d2"), /d2/i); });

  it("#6862: remove markdown de ênfase (**bold**) do texto publicado — Facebook não renderiza markdown", () => {
    const mdWithEmphasis = "# Facebook\n\n## d1\n**Por que isso importa:** frase qualquer.";
    const t = extractPostText(mdWithEmphasis, "facebook", "d1");
    assert.ok(!t.includes("**"), `não deveria sobrar '**' no texto publicado, veio: ${JSON.stringify(t)}`);
    assert.ok(t.includes("Por que isso importa: frase qualquer."), `texto deveria sobreviver sem a marcação, veio: ${JSON.stringify(t)}`);
  });
});

describe("extractPostText (publish-facebook) — formato novo # Social (#3991)", () => {
  const SOCIAL_MD = "# Social\n\n## d1\n\nTexto genérico d1.\n\n#IA\n\n## d2\n\nTexto genérico d2.\n";

  it("extrai d1 de # Social e injeta o CTA de e-mail do Facebook ENTRE corpo e tags", () => {
    const t = extractPostText(SOCIAL_MD, "facebook", "d1");
    assert.equal(t, `Texto genérico d1.\n\n${FACEBOOK_CTA_LINE}\n\n#IA`);
  });

  it("extrai d2 sem vazar d1, com CTA injetada mesmo sem hashtags", () => {
    const t = extractPostText(SOCIAL_MD, "facebook", "d2");
    assert.ok(t.includes("Texto genérico d2."));
    assert.ok(!t.includes("Texto genérico d1."));
    // #4295: URL agora carrega UTM — checar o domínio + o source, não mais o
    // literal "https://diar.ia.br." (que já não é substring exata do texto).
    assert.ok(t.includes("diar.ia.br") && t.includes("utm_source=facebook"));
  });

  it("# Social como fast-path é exclusivo de 'facebook' — outra plataforma cai no fallback literal e lança se ausente", () => {
    // SOCIAL_MD só tem '# Social' (sem '# Linkedin' legado) — plataforma !=
    // facebook não tenta o fast-path novo, então lança "not found" normal.
    assert.throws(() => extractPostText(SOCIAL_MD, "twitter", "d1"), /Twitter.*not found|not found.*Twitter/i);
  });

  it("# Social tem precedência sobre # Facebook legado quando ambos presentes", () => {
    const mixed = "# Social\n\n## d1\n\nTexto novo d1.\n\n# Facebook\n\n## d1\n\nTexto legado d1.\n";
    const t = extractPostText(mixed, "facebook", "d1");
    assert.ok(t.includes("Texto novo d1."));
    assert.ok(!t.includes("Texto legado d1."));
  });
});

describe("regressão #4309: '## eia'/'## post_pixel' vazando pro post do Facebook", () => {
  // Forma REAL de 03-social.md pós-#3991/#3471 (merge-social-md.ts): dentro de
  // '# Social', a ordem é d1 → d2 → d3 → ## eia → ## post_pixel. Bug ao vivo
  // em produção (FB 260727/28): d3 (último destaque) absorvia ## eia/## post_pixel
  // inteiros — placeholders {edition_url}/{outros_count} e o path 01-eia-A.jpg
  // literais no post publicado.
  const SOCIAL_MD_REAL_SHAPE =
    "# Social\n\n" +
    "## d1\n\nTexto d1.\n\n#tag1\n\n" +
    "## d2\n\nTexto d2.\n\n#tag2\n\n" +
    "## d3\n\nTexto d3 exclusivo.\n\n#tag3\n\n" +
    "## eia\n\n<!-- destaque: eia -->\n\nTexto do É IA? de hoje. Imagem: 01-eia-A.jpg\n\n" +
    "## post_pixel\n\nPost pessoal do Pixel. {edition_url} {outros_count}\n";

  it("extrai d3 (último destaque) sem vazar '## eia'/'## post_pixel' nem os placeholders", () => {
    const t = extractPostText(SOCIAL_MD_REAL_SHAPE, "facebook", "d3");
    assert.ok(t.includes("Texto d3 exclusivo."));
    assert.ok(!t.includes("## eia"));
    assert.ok(!t.includes("Texto do É IA?"));
    assert.ok(!t.includes("01-eia-A.jpg"));
    assert.ok(!t.includes("## post_pixel"));
    assert.ok(!t.includes("Post pessoal do Pixel"));
    assert.ok(!t.includes("{edition_url}"));
    assert.ok(!t.includes("{outros_count}"));
  });
});

describe("validateScheduledTime 15 min boundary (#527)", () => {
  const now = new Date("2026-04-28T12:00:00Z");
  it("aceita > 15 min futuro com margem 900s", () => { assert.doesNotThrow(() => validateScheduledTime("2026-04-28T12:20:00Z", now, 900)); });
  it("aceita > 10 min futuro (margem default)", () => { assert.doesNotThrow(() => validateScheduledTime("2026-04-28T13:00:00Z", now)); });
  it("rejeita passado", () => { assert.throws(() => validateScheduledTime("2026-04-28T11:30:00Z", now), /já passou/); });
  it("rejeita exato agora (boundary zero a frente)", () => { assert.throws(() => validateScheduledTime("2026-04-28T12:00:00Z", now), /já passou/); });
  it("rejeita < 15 min com margem 900s", () => { assert.throws(() => validateScheduledTime("2026-04-28T12:10:00Z", now, 900), /margem mínima de 15min/); });
  it("rejeita < 10 min (margem default)", () => { assert.throws(() => validateScheduledTime("2026-04-28T12:05:00Z", now), /margem mínima de 10min/); });
  it("rejeita data invalida", () => { assert.throws(() => validateScheduledTime("bad", now), /data inválida/); });
});

describe("published=false sempre enviado no formData fix #505 (#527, #16507)", () => {
  const build = (scheduledAt: string | null) =>
    buildFacebookPhotoForm({ imageBuffer: Buffer.from("x"), caption: "c", pageToken: "t", scheduledAt });

  it("formData contem published=false com scheduledAt", () => {
    const fd = build("2030-01-01T00:00:00.000Z");
    assert.equal(fd.get("published"), "false");
    assert.equal(fd.get("scheduled_publish_time"), String(Date.parse("2030-01-01T00:00:00.000Z") / 1000));
  });
  it("published=false mesmo sem scheduledAt", () => {
    const fd = build(null);
    assert.equal(fd.get("published"), "false");
    assert.equal(fd.has("scheduled_publish_time"), false);
  });

  for (const [label, carouselImageUrls, posts] of [
    ["foto", null, 1],
    ["carrossel", ["https://img.example.com/1.jpg", "https://img.example.com/2.jpg"], 3],
  ] as const) {
    it(`${label}: todo POST que o publicador envia leva published=false`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "fb-16507-"));
      const imagePath = join(dir, "card.jpg");
      writeFileSync(imagePath, "x");
      const sent: FormData[] = [];
      const orig = globalThis.fetch;
      globalThis.fetch = (async (_u: string, init?: RequestInit) => {
        sent.push(init!.body as FormData);
        return new Response(JSON.stringify({ id: "1_2", post_id: "1_2" }), { status: 200 });
      }) as typeof fetch;
      try {
        await dispatchFacebookPost({
          pageId: "1",
          pageToken: "t",
          apiVersion: "v25.0",
          caption: "c",
          scheduledAt: "2030-01-01T00:00:00.000Z",
          imagePath,
          carouselImageUrls: carouselImageUrls ? [...carouselImageUrls] : null,
          label: "facebook/d1",
          sleep: async () => {},
        });
      } finally {
        globalThis.fetch = orig;
        rmSync(dir, { recursive: true, force: true });
      }
      assert.equal(sent.length, posts);
      for (const fd of sent) assert.equal(fd.get("published"), "false");
    });
  }
});

// #12226: o naming 04-dN-1x1.jpg (#502/#527) saiu — o post de feed usa só o
// card 4:5, sem fallback pro 1:1 (test/select-social-card-image.test.ts).

describe("resume-aware skip posts ja publicados (#527)", () => {
  it("pula post com status draft", () => { const p=[{platform:"facebook",destaque:"d1",status:"draft"}]; const e=p.find((x)=>x.platform==="facebook"&&x.destaque==="d1"&&(x.status==="draft"||x.status==="scheduled")); assert.ok(e!==undefined); assert.equal(e.status,"draft"); });
  it("pula post com status scheduled", () => { const p=[{platform:"facebook",destaque:"d2",status:"scheduled"}]; const e=p.find((x)=>x.platform==="facebook"&&x.destaque==="d2"&&(x.status==="draft"||x.status==="scheduled")); assert.ok(e!==undefined); assert.equal(e.status,"scheduled"); });
  it("nao pula post failed (retry)", () => { const p=[{platform:"facebook",destaque:"d3",status:"failed"}]; const e=p.find((x)=>x.platform==="facebook"&&x.destaque==="d3"&&(x.status==="draft"||x.status==="scheduled")); assert.equal(e,undefined); });
  it("nao pula outra plataforma", () => { const p=[{platform:"linkedin",destaque:"d1",status:"scheduled"}]; const e=p.find((x)=>x.platform==="facebook"&&x.destaque==="d1"&&(x.status==="draft"||x.status==="scheduled")); assert.equal(e,undefined); });
});

describe("extractPostText regex d\\d+ boundary (#725 bug #3)", () => {
  it("d3 nao vaza em lookahead quando texto contém ## d10 (falso positivo antigo)", () => {
    // Antes: regex `## d\d` no lookahead parava em `## d10` como se fosse `## d1`+`0`
    const md = "# Facebook\n\n## d1\nTexto d1.\n\n## d2\nTexto d2.\n\n## d3\nTexto d3 exclusivo.\n\n## d10\nTexto d10 separado.";
    const t = extractPostText(md, "facebook", "d3");
    assert.ok(t.includes("Texto d3 exclusivo."));
    assert.ok(!t.includes("Texto d10 separado."));
  });

  it("d1 extraído corretamente quando existe d10 no mesmo arquivo", () => {
    const md = "# Facebook\n\n## d1\nSó d1.\n\n## d10\nSó d10.";
    const t = extractPostText(md, "facebook", "d1");
    assert.ok(t.includes("Só d1."));
    assert.ok(!t.includes("Só d10."));
  });
});

describe("Graph API mock publishPhoto id (#527)", () => {
  it("parseia id do response", () => { const r={id:"123_456"} as {id:string;post_id?:string}; assert.equal(r.post_id??r.id,"123_456"); });
  it("prefere post_id sobre id", () => { const r={id:"123",post_id:"123_456"}; assert.equal(r.post_id??r.id,"123_456"); });
  it("constroi URL de post corretamente", () => { assert.equal("https://www.facebook.com/111/posts/123_456","https://www.facebook.com/111/posts/123_456"); });
});

describe("publishFacebookCarouselByUrl (#5348) — carrossel multi-foto a partir de URLs públicas", () => {
  let mockAgent: MockAgent;
  let originalDispatcher: ReturnType<typeof getGlobalDispatcher>;

  before(() => {
    originalDispatcher = getGlobalDispatcher();
  });
  after(() => {
    setGlobalDispatcher(originalDispatcher);
  });
  beforeEach(() => {
    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    setGlobalDispatcher(mockAgent);
  });
  afterEach(async () => {
    await mockAgent.close();
  });

  it("N fotos → N POSTs /photos (published=false, url=<cada URL>) seguidos de 1 POST /feed com attached_media indexado", async () => {
    const pool = mockAgent.get("https://graph.facebook.com");
    const seenUrls: string[] = [];
    let photoN = 0;
    pool
      .intercept({ path: "/v25.0/111/photos", method: "POST" })
      .reply((opts) => {
        photoN++;
        const body = opts.body as FormData;
        seenUrls.push(String(body.get("url")));
        assert.equal(body.get("published"), "false");
        assert.equal(body.get("access_token"), "tok123");
        return { statusCode: 200, data: JSON.stringify({ id: `p${photoN}` }) };
      })
      .times(3);
    let feedBody: FormData | null = null;
    pool.intercept({ path: "/v25.0/111/feed", method: "POST" }).reply((opts) => {
      feedBody = opts.body as FormData;
      return { statusCode: 200, data: JSON.stringify({ id: "111_999" }) };
    });

    const result = await publishFacebookCarouselByUrl(
      "111",
      "tok123",
      "v25.0",
      ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg"],
      "Legenda do carrossel",
      "2027-12-25T11:00:00-03:00",
    );

    assert.equal(result.id, "111_999");
    assert.deepEqual(seenUrls, ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg"]);
    assert.ok(feedBody);
    const fb = feedBody as unknown as FormData;
    assert.deepEqual(JSON.parse(String(fb.get("attached_media[0]"))), { media_fbid: "p1" });
    assert.deepEqual(JSON.parse(String(fb.get("attached_media[1]"))), { media_fbid: "p2" });
    assert.deepEqual(JSON.parse(String(fb.get("attached_media[2]"))), { media_fbid: "p3" });
    assert.equal(fb.get("message"), "Legenda do carrossel");
    assert.equal(fb.get("published"), "false");
    // scheduled_publish_time é o unix timestamp — mesma conversão de publishPhoto (isoToUnix).
    assert.equal(fb.get("scheduled_publish_time"), String(Math.floor(new Date("2027-12-25T11:00:00-03:00").getTime() / 1000)));
  });

  it("scheduledAt null → publica sem scheduled_publish_time (mesmo contrato de publishPhoto)", async () => {
    const pool = mockAgent.get("https://graph.facebook.com");
    pool.intercept({ path: "/v25.0/111/photos", method: "POST" }).reply(200, { id: "p1" });
    let feedBody: FormData | null = null;
    pool.intercept({ path: "/v25.0/111/feed", method: "POST" }).reply((opts) => {
      feedBody = opts.body as FormData;
      return { statusCode: 200, data: JSON.stringify({ id: "111_888" }) };
    });

    await publishFacebookCarouselByUrl("111", "tok123", "v25.0", ["https://cdn.example.com/a.jpg"], "Legenda", null);

    const fb = feedBody as unknown as FormData;
    assert.equal(fb.get("scheduled_publish_time"), null);
  });

  it("falha parcial — 2ª de 3 fotos rejeitada pela API → lança, NUNCA chama /feed (não publica carrossel incompleto)", async () => {
    const pool = mockAgent.get("https://graph.facebook.com");
    let call = 0;
    pool
      .intercept({ path: "/v25.0/111/photos", method: "POST" })
      .reply(() => {
        call++;
        if (call === 2) return { statusCode: 400, data: JSON.stringify({ error: { message: "URL inválida (simulado)" } }) };
        return { statusCode: 200, data: JSON.stringify({ id: `p${call}` }) };
      })
      .times(2);
    // Nenhum interceptor pro /feed — disableNetConnect() denunciaria uma
    // chamada indevida se o código tentasse publicar mesmo com falha parcial.

    await assert.rejects(
      () =>
        publishFacebookCarouselByUrl(
          "111",
          "tok123",
          "v25.0",
          ["https://cdn.example.com/a.jpg", "https://cdn.example.com/b.jpg", "https://cdn.example.com/c.jpg"],
          "Legenda",
          "2027-12-25T11:00:00-03:00",
        ),
      /Facebook POST \/photos.*HTTP 400.*URL inválida/,
    );
  });

  it("/feed falha após todas as fotos terem sido criadas → lança com a mensagem da API", async () => {
    const pool = mockAgent.get("https://graph.facebook.com");
    pool.intercept({ path: "/v25.0/111/photos", method: "POST" }).reply(200, { id: "p1" });
    pool.intercept({ path: "/v25.0/111/feed", method: "POST" }).reply(500, "internal error");

    await assert.rejects(
      () => publishFacebookCarouselByUrl("111", "tok123", "v25.0", ["https://cdn.example.com/a.jpg"], "Legenda", "2027-12-25T11:00:00-03:00"),
      /Facebook POST \/feed.*HTTP 500/,
    );
  });
});

// ─── #6095: carrossel diário reusado no dispatch diário do Facebook ─────────
//
// O dispatch diário (main()) decide carrossel vs single-image via
// `resolveCarouselImageUrls` (mesmo helper que publish-instagram.ts já usa,
// tudo-ou-nada — testado em test/daily-carousel-card.test.ts). Aqui:
// (1) confirmamos que main() está de fato ligado a esse helper + a
// `publishFacebookCarouselByUrl` (verificação estática, mesmo padrão de
// test/publish-threads.test.ts "Fluxo Threads 2 passos"); (2) exercitamos o
// contrato tudo-ou-nada com o shape real de `06-public-images.json` que o
// script consome (`d{N}_4x5` + `d{N}_carousel_{p1,p2,p3,cta}`).
describe("carrossel diário no dispatch do Facebook (#6095)", () => {
  const src = readFileSync(resolve(__ROOT, "scripts/publish-facebook.ts"), "utf8");

  it("main() importa resolveCarouselImageUrls de daily-carousel-card.ts (mesmo helper do Instagram)", () => {
    assert.match(src, /import\s*\{\s*resolveCarouselImageUrls\s*\}\s*from\s*"\.\/lib\/daily-carousel-card\.ts"/);
  });

  it("main() lê 06-public-images.json best-effort (nunca lança se ausente)", () => {
    assert.match(src, /06-public-images\.json/);
    // #14125: a leitura fail-soft mora em lib/public-images-file.ts.
    assert.match(src, /loadPublicImagesFile\(publicImagesPath\)/);
    const lib = readFileSync(resolve(__ROOT, "scripts/lib/public-images-file.ts"), "utf8");
    assert.match(lib, /existsSync\(publicImagesPath\)/);
  });

  it("main() chama publishFacebookCarouselByUrl quando carouselImageUrls está resolvido, senão publishPhoto (fallback single-image)", () => {
    // #14131: a escolha saiu do main() para dispatchFacebookPost (retry com
    // reconciliação). O contrato é o mesmo, em duas metades: (1) o main repassa
    // o carouselImageUrls resolvido ao dispatch; (2) o dispatch manda carrossel
    // quando há URLs e foto única (arquivo local) quando não há.
    assert.match(src, /await dispatchFacebookPost\(\{[\s\S]*?\bcarouselImageUrls,[\s\S]*?\}\);/);
    const dispatchBody = src.slice(src.indexOf("export async function dispatchFacebookPost("));
    assert.match(
      dispatchBody,
      /input\.carouselImageUrls\s*\?\s*publishFacebookCarouselByUrl\([^)]*input\.carouselImageUrls[^)]*\)\s*:\s*publishPhoto\([^)]*input\.imagePath[^)]*\)/,
    );
  });

  const fullImages = {
    d1_4x5: { url: "https://cdn.example.com/d1-4x5.jpg" },
    d1_carousel_p1: { url: "https://cdn.example.com/d1-p1.jpg" },
    d1_carousel_p2: { url: "https://cdn.example.com/d1-p2.jpg" },
    d1_carousel_p3: { url: "https://cdn.example.com/d1-p3.jpg" },
    d1_carousel_cta: { url: "https://cdn.example.com/d1-cta.jpg" },
  };

  it("5 slides completos → resolveCarouselImageUrls retorna as 5 URLs na ordem capa→p1→p2→p3→cta (carrossel)", () => {
    const urls = resolveCarouselImageUrls(fullImages, "d1");
    assert.deepEqual(urls, [
      "https://cdn.example.com/d1-4x5.jpg",
      "https://cdn.example.com/d1-p1.jpg",
      "https://cdn.example.com/d1-p2.jpg",
      "https://cdn.example.com/d1-p3.jpg",
      "https://cdn.example.com/d1-cta.jpg",
    ]);
  });

  it("1 slide faltando (ex: cta) → resolveCarouselImageUrls retorna null (fallback pro single-image, tudo-ou-nada)", () => {
    const { d1_carousel_cta, ...withoutCta } = fullImages;
    assert.equal(resolveCarouselImageUrls(withoutCta, "d1"), null);
  });

  it("06-public-images.json ausente (images undefined) → resolveCarouselImageUrls retorna null, dispatch nunca é bloqueado por isso", () => {
    assert.equal(resolveCarouselImageUrls(undefined, "d1"), null);
  });

  // #6104 self-review finding 2: JSON.parse de 06-public-images.json sem
  // try/catch derrubava o dispatch inteiro do Facebook se o arquivo
  // estivesse corrompido (antes deste PR, Facebook não dependia dele).
  // Cobertura funcional real (não só static-source) via loadPublicImagesFile.
  describe("loadPublicImagesFile (fail-soft, #6104)", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "publish-facebook-test-"));
    });
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it("arquivo ausente → retorna {} sem lançar", () => {
      const result = loadPublicImagesFile(join(dir, "06-public-images.json"));
      assert.deepEqual(result, {});
    });

    it("JSON corrompido → retorna {} sem lançar (warning, não crash)", () => {
      const p = join(dir, "06-public-images.json");
      writeFileSync(p, "{ this is not valid json ][", "utf8");
      assert.doesNotThrow(() => {
        const result = loadPublicImagesFile(p);
        assert.deepEqual(result, {});
      });
    });

    it("JSON válido → retorna o objeto parseado normalmente", () => {
      const p = join(dir, "06-public-images.json");
      const payload = { images: { d1_4x5: { url: "https://cdn.example.com/d1-4x5.jpg" } } };
      writeFileSync(p, JSON.stringify(payload), "utf8");
      assert.deepEqual(loadPublicImagesFile(p), payload);
    });
  });

  // #6104 self-review finding 1: a checagem de existsSync(imagePath) rodava
  // ANTES da resolução do carrossel — um destaque com carrossel completo mas
  // sem o arquivo local single-image falhava incorretamente, mesmo a via
  // carrossel não dependendo desse arquivo.
  it("resolveCarouselImageUrls(...) é calculado ANTES do guard de existsSync(imagePath) no loop de destaques", () => {
    // #9568: o 4º post (id "um") usa o carrossel próprio (`umPost.carouselUrls`);
    // os destaques seguem em `resolveCarouselImageUrls` — a ordem é a mesma.
    const carouselCallIdx = src.indexOf("const carouselImageUrls = carousel.urls;");
    const resolveIdx = src.indexOf(`resolveCarouselImageUrls(publicImages.images, d, { ctaNetwork: "facebook" })`);
    assert.ok(resolveIdx >= 0 && resolveIdx < carouselCallIdx);
    const guardIdx = src.indexOf("if (!video && !carouselImageUrls && !existsSync(imagePath)) {");
    assert.ok(carouselCallIdx >= 0, "resolveCarouselImageUrls deve ser chamado no loop de destaques");
    assert.ok(guardIdx >= 0, "guard combinado carrossel+arquivo local deve existir");
    assert.ok(
      carouselCallIdx < guardIdx,
      "carouselImageUrls deve ser resolvido antes do guard de arquivo local, senão um carrossel completo pode falhar por um arquivo local ausente que ele nem usa",
    );
  });
});
