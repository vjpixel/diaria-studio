/**
 * carousel-cta-por-rede-16031.test.ts (#16031)
 *
 * Slide final (CTA) do carrossel diário com texto por rede, decisão do editor
 * no briefing de 21/12/2026: 1º parágrafo igual em todas; 2º parágrafo
 *  - Instagram e Threads: "Assine pelo link no perfil @diar.ia.br." (slide por destaque, sem variante)
 *  - TikTok e LinkedIn:   "Assine em diar.ia.br."
 *  - Facebook:            "O link para assinar está na legenda deste post."
 *
 * Nenhuma rede, render de verdade nem publicação: render injetado, só texto,
 * mapa de URLs e arquivos em diretório temporário. Não exercitado aqui: o
 * rasterizado real (sharp + fonte de marca Georgia), coberto em runtime pelo
 * guard `assertBrandSerifAvailable` e pela medição `measureFlatCardBody`.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCarouselCtaVariantText,
  buildDailyCarouselCtaText,
  CAROUSEL_CTA_VARIANT_NETWORKS,
  CAROUSEL_CTA_VARIANTS,
  carouselCtaVariantFor,
  DAILY_CAROUSEL_CTA_REASON,
  DAILY_CAROUSEL_CTA_TITLE,
  DAILY_CAROUSEL_LAYOUT,
  resolveCarouselImageUrls,
  TIKTOK_CAROUSEL_CTA_FILENAME,
  TIKTOK_CAROUSEL_CTA_IMAGE_KEY,
} from "../scripts/lib/daily-carousel-card.ts";
import {
  carouselCtaStampPath,
  ensureCarouselCtaVariantSlide,
  hashCarouselCtaVariant,
} from "../scripts/lib/carousel-cta-variants.ts";
import { measureFlatCardBody } from "../scripts/lib/weekly-flat-card.ts";
import { imageSpecsFor, uploadPublicImages } from "../scripts/lib/public-images-upload.ts";
import { resolveTikTokCarouselImages } from "../scripts/lib/tiktok-carousel.ts";
import { genCarouselCards } from "../scripts/gen-carousel-cards.ts";
import type { UseMelhorPostConfigState } from "../scripts/lib/use-melhor-post.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const fakeRender = (calls: string[]) => async (text: { title: string }, outPath: string) => {
  calls.push(text.title);
  writeFileSync(outPath, "arte");
  return outPath;
};

const SECOND_PARAGRAPH: Record<string, string> = {
  tiktok: "Assine em **diar.ia.br**.",
  linkedin: "Assine em **diar.ia.br**.",
  facebook: "O link para assinar está na legenda deste post.",
};

describe("tabela rede → variante do CTA (#16031)", () => {
  it("1º parágrafo igual em todas as redes, 2º parágrafo por rede (decisão de 21/12/2026)", () => {
    assert.deepEqual([...CAROUSEL_CTA_VARIANT_NETWORKS].sort(), ["facebook", "linkedin", "tiktok"]);
    for (const n of CAROUSEL_CTA_VARIANT_NETWORKS) {
      const [first, second, ...rest] = CAROUSEL_CTA_VARIANTS[n].title.split("\n\n");
      assert.equal(first, DAILY_CAROUSEL_CTA_REASON, `${n}: 1º parágrafo`);
      assert.equal(first, "As notícias de IA que importam, no seu e-mail todo dia útil. 5 minutos de leitura.");
      assert.equal(second, SECOND_PARAGRAPH[n], `${n}: 2º parágrafo`);
      assert.equal(rest.length, 0);
    }
    // Instagram e Threads: sem variante, o slide por destaque (mantém o texto).
    assert.equal(carouselCtaVariantFor("instagram"), null);
    assert.equal(carouselCtaVariantFor("threads"), null);
    assert.equal(carouselCtaVariantFor("x"), null);
    assert.match(DAILY_CAROUSEL_CTA_TITLE, /Assine pelo link no perfil \*\*@diar\.ia\.br\*\*\.$/);
    assert.equal(buildDailyCarouselCtaText().title, DAILY_CAROUSEL_CTA_TITLE);
  });

  for (const n of CAROUSEL_CTA_VARIANT_NETWORKS) {
    it(`${n}: sem seta, cabe no layout fixo (reescrito, nunca encolhido) e mantém kicker/rodapé do CTA diário`, () => {
      const t = buildCarouselCtaVariantText(n);
      assert.doesNotMatch(t.title, /[→←]/);
      assert.equal(measureFlatCardBody(t.title, DAILY_CAROUSEL_LAYOUT).overflows, false);
      assert.equal(t.kicker, buildDailyCarouselCtaText().kicker);
      assert.equal(t.footer, buildDailyCarouselCtaText().footer);
    });
  }

  it("LinkedIn nunca fala em link/perfil/@; Facebook nunca manda para o perfil", () => {
    assert.doesNotMatch(CAROUSEL_CTA_VARIANTS.linkedin.title, /link|perfil|@|bio/i);
    assert.doesNotMatch(CAROUSEL_CTA_VARIANTS.facebook.title, /perfil|@|bio/i);
  });

  it("arquivo e chave únicos por rede; os do TikTok não mudaram (edições já geradas seguem válidas)", () => {
    assert.equal(TIKTOK_CAROUSEL_CTA_FILENAME, "04-carousel-cta-tiktok-4x5.jpg");
    assert.equal(TIKTOK_CAROUSEL_CTA_IMAGE_KEY, "carousel_cta_tiktok");
    const files = CAROUSEL_CTA_VARIANT_NETWORKS.map((n) => CAROUSEL_CTA_VARIANTS[n].filename);
    const keys = CAROUSEL_CTA_VARIANT_NETWORKS.map((n) => CAROUSEL_CTA_VARIANTS[n].imageKey);
    assert.equal(new Set(files).size, files.length);
    assert.equal(new Set(keys).size, keys.length);
  });

  it("upload: cada variante é spec opcional do modo social, com chave/arquivo das constantes", () => {
    for (const n of CAROUSEL_CTA_VARIANT_NETWORKS) {
      const v = CAROUSEL_CTA_VARIANTS[n];
      const spec = imageSpecsFor("social").find((s) => s.key === v.imageKey);
      assert.ok(spec, `spec de ${n} ausente`);
      assert.equal(spec.filename, v.filename);
      assert.equal(spec.optional, true);
      assert.equal(imageSpecsFor("newsletter").some((s) => s.key === v.imageKey), false);
    }
  });
});

describe("resolveCarouselImageUrls escolhe o CTA da rede (#16031)", () => {
  const images = () => {
    const m: Record<string, { url: string }> = { d1_4x5: { url: "https://x/cover.jpg" } };
    for (const s of ["p1", "p2", "p3", "cta"]) m[`d1_carousel_${s}`] = { url: `https://x/${s}.jpg` };
    for (const n of CAROUSEL_CTA_VARIANT_NETWORKS) m[CAROUSEL_CTA_VARIANTS[n].imageKey] = { url: `https://x/cta-${n}.jpg` };
    return m;
  };

  it("sem rede (Instagram, Threads): o slide por destaque de sempre", () => {
    assert.deepEqual(resolveCarouselImageUrls(images(), "d1"), [
      "https://x/cover.jpg", "https://x/p1.jpg", "https://x/p2.jpg", "https://x/p3.jpg", "https://x/cta.jpg",
    ]);
  });

  for (const n of ["linkedin", "facebook"] as const) {
    it(`${n}: 5 slides, o último é o CTA da rede e nunca o das outras`, () => {
      const urls = resolveCarouselImageUrls(images(), "d1", { ctaNetwork: n });
      assert.ok(urls);
      assert.equal(urls.length, 5);
      assert.equal(urls.at(-1), `https://x/cta-${n}.jpg`);
      assert.deepEqual(urls.slice(0, 4), ["https://x/cover.jpg", "https://x/p1.jpg", "https://x/p2.jpg", "https://x/p3.jpg"]);
      assert.ok(!urls.includes("https://x/cta.jpg"));
      for (const other of CAROUSEL_CTA_VARIANT_NETWORKS) if (other !== n) assert.ok(!urls.includes(`https://x/cta-${other}.jpg`));
    });

    it(`${n}: sem o slide da rede, fail-soft para o CTA padrão com aviso (carrossel segue com 5 slides)`, () => {
      const m = images();
      delete m[CAROUSEL_CTA_VARIANTS[n].imageKey];
      const warns: string[] = [];
      const urls = resolveCarouselImageUrls(m, "d1", { ctaNetwork: n, warn: (w) => warns.push(w) });
      assert.equal(urls?.length, 5);
      assert.equal(urls?.at(-1), "https://x/cta.jpg");
      assert.equal(warns.length, 1);
      assert.match(warns[0], new RegExp(CAROUSEL_CTA_VARIANTS[n].imageKey));
    });
  }

  it("carrossel incompleto continua null (tudo-ou-nada), com ou sem variante", () => {
    const m = images();
    delete m.d1_carousel_p2;
    assert.equal(resolveCarouselImageUrls(m, "d1", { ctaNetwork: "linkedin" }), null);
    const m2 = images();
    delete m2.d1_carousel_cta; // a variante sozinha não completa o carrossel
    assert.equal(resolveCarouselImageUrls(m2, "d1", { ctaNetwork: "facebook" }), null);
  });

  it("TikTok segue com o CTA próprio, inalterado", () => {
    const m = images();
    for (const s of ["p1", "p2", "p3"]) m[`d1_carousel_${s}`] = { url: `https://x/${s}.jpg` };
    const r = resolveTikTokCarouselImages(m, "d1");
    assert.ok(r.ok);
    assert.equal(r.urls.at(-1), "https://x/cta-tiktok.jpg");
  });
});

describe("ensureCarouselCtaVariantSlide por rede (#16031)", () => {
  for (const n of CAROUSEL_CTA_VARIANT_NETWORKS) {
    it(`${n}: gera com o texto da rede e carimbo próprio, depois fica fresh; carimbo velho regera`, async () => {
      const dir = tmp(`cta-${n}-`);
      const calls: string[] = [];
      const v = CAROUSEL_CTA_VARIANTS[n];
      assert.equal((await ensureCarouselCtaVariantSlide(dir, n, { render: fakeRender(calls) })).status, "generated");
      assert.deepEqual(calls, [v.title]);
      assert.ok(existsSync(join(dir, v.filename)));
      assert.equal(JSON.parse(readFileSync(carouselCtaStampPath(dir, n), "utf8")).hash, hashCarouselCtaVariant(n));
      assert.equal((await ensureCarouselCtaVariantSlide(dir, n, { render: fakeRender(calls) })).status, "fresh");
      assert.equal(calls.length, 1);
      writeFileSync(carouselCtaStampPath(dir, n), JSON.stringify({ hash: "velho" }));
      assert.equal((await ensureCarouselCtaVariantSlide(dir, n, { render: fakeRender(calls) })).status, "generated");
      assert.equal(calls.length, 2);
    });

    it(`${n}: fonte de marca ausente falha sem lançar e tira a arte velha do disco`, async () => {
      const dir = tmp(`cta-${n}-font-`);
      const v = CAROUSEL_CTA_VARIANTS[n];
      writeFileSync(join(dir, v.filename), "arte velha");
      const r = await ensureCarouselCtaVariantSlide(dir, n, {
        assertFont: async () => {
          throw new Error("Georgia ausente");
        },
        render: fakeRender([]),
      });
      assert.equal(r.status, "failed");
      assert.equal(r.cause, "font_missing");
      assert.equal(existsSync(join(dir, v.filename)), false);
    });
  }

  it("carimbos e arquivos são independentes entre redes; o do TikTok mantém o nome de antes", async () => {
    assert.equal(new Set(CAROUSEL_CTA_VARIANT_NETWORKS.map((n) => hashCarouselCtaVariant(n))).size, 2, "tiktok e linkedin têm o mesmo texto, facebook outro");
    assert.ok(carouselCtaStampPath("/e", "tiktok").endsWith(join("/", "_internal", ".carousel-cta-tiktok-hash.json"))); // #17314: `\\` no Windows
    const dir = tmp("cta-indep-");
    const calls: string[] = [];
    await ensureCarouselCtaVariantSlide(dir, "linkedin", { render: fakeRender(calls) });
    assert.equal(existsSync(join(dir, CAROUSEL_CTA_VARIANTS.tiktok.filename)), false);
    assert.equal(existsSync(join(dir, CAROUSEL_CTA_VARIANTS.facebook.filename)), false);
  });
});

describe("gen-carousel-cards gera os CTAs do LinkedIn e do Facebook só quando pedido (#16031)", () => {
  const OFF: UseMelhorPostConfigState = { enabled: false, time: null, reason: "off" };
  const md = ["# Social", ""]
    .concat(...[1, 2, 3].map((n) => [`## d${n}`, "", `Legenda ${n}.`, "", `## d${n}-cards`, "", `Um ${n}.\n\nDois ${n}.\n\nTrês ${n}.`, ""]))
    .join("\n");
  const makeEdition = () => {
    const dir = tmp("cta-gen-");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ highlights: [{}, {}, {}] }));
    writeFileSync(join(dir, "03-social.md"), md, "utf8");
    return dir;
  };
  const render = async (_t: string, outPaths: Record<string, string>) => {
    for (const p of Object.values(outPaths)) writeFileSync(p, "arte");
    return outPaths as never;
  };

  it("com networkCtas: grava os dois slides com o texto da rede; sem: nada muda", async () => {
    const dir = makeEdition();
    const calls: string[] = [];
    const r = await genCarouselCards(dir, { render, useMelhorConfig: OFF, networkCtas: { render: fakeRender(calls) } });
    assert.equal(r.network_ctas?.linkedin?.status, "generated");
    assert.equal(r.network_ctas?.facebook?.status, "generated");
    assert.deepEqual(calls, [CAROUSEL_CTA_VARIANTS.linkedin.title, CAROUSEL_CTA_VARIANTS.facebook.title]);
    assert.ok(existsSync(join(dir, CAROUSEL_CTA_VARIANTS.linkedin.filename)));
    assert.ok(existsSync(join(dir, CAROUSEL_CTA_VARIANTS.facebook.filename)));
    const dir2 = makeEdition();
    const r2 = await genCarouselCards(dir2, { render, useMelhorConfig: OFF });
    assert.equal(r2.network_ctas, undefined);
    assert.equal(existsSync(join(dir2, CAROUSEL_CTA_VARIANTS.linkedin.filename)), false);
  });

  it("falha do render de uma rede é fail-soft (não lança, só registra)", async () => {
    const dir = makeEdition();
    const r = await genCarouselCards(dir, {
      render,
      useMelhorConfig: OFF,
      networkCtas: {
        render: async () => {
          throw new Error("sharp quebrou");
        },
      },
    });
    assert.equal(r.network_ctas?.linkedin?.status, "failed");
    assert.equal(r.network_ctas?.facebook?.status, "failed");
  });
});

describe("consumidores usam a variante da própria rede (#16031)", () => {
  const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
  it("publish-linkedin, publish-facebook e o reagendamento do Facebook passam ctaNetwork; Instagram e Threads não", () => {
    assert.match(read("scripts/publish-linkedin.ts"), /resolveCarouselImageUrls\(imgCache\.images, d, \{[^}]*ctaNetwork: "linkedin"/);
    assert.match(read("scripts/publish-facebook.ts"), /resolveCarouselImageUrls\(publicImages\.images, d, \{ ctaNetwork: "facebook" \}\)/);
    // #16582: o reschedule do destaque decide a mídia pelo planFacebookRepost (comportamento em narrative-social-16582).
    assert.match(read("scripts/reschedule-edition-destaque.ts"), /planFacebookRepost\(entry, /);
    assert.doesNotMatch(read("scripts/publish-instagram.ts"), /ctaNetwork/);
    assert.doesNotMatch(read("scripts/publish-threads.ts"), /ctaNetwork/);
  });
});

describe("upload dos CTAs do LinkedIn e do Facebook (#16031)", () => {
  const upload = async (ensure: (dir: string, n: "linkedin" | "facebook") => Promise<{ status: string; reason?: string }>) => {
    const dir = tmp("cta-upload-");
    for (const d of ["d1", "d2", "d3"]) writeFileSync(join(dir, `04-${d}-4x5.jpg`), d);
    writeFileSync(
      join(dir, "06-public-images.json"),
      JSON.stringify({
        images: {
          [CAROUSEL_CTA_VARIANTS.linkedin.imageKey]: { file_id: "old", url: "https://kv.test/old-li", mime_type: "image/jpeg", filename: CAROUSEL_CTA_VARIANTS.linkedin.filename },
          [CAROUSEL_CTA_VARIANTS.facebook.imageKey]: { file_id: "old", url: "https://kv.test/old-fb", mime_type: "image/jpeg", filename: CAROUSEL_CTA_VARIANTS.facebook.filename },
        },
      }),
    );
    const uploaded: string[] = [];
    const out = await uploadPublicImages({
      editionDir: dir,
      mode: "social",
      target: "cloudflare",
      uploaders: {
        uploadToCloudflare: async (p, key) => {
          uploaded.push(p);
          return `https://kv.test/${key}`;
        },
      },
      refreshUseMelhorCarousel: async () => ({ status: "skipped", reason: "sem 4º post no teste" }),
      ensureTikTokCtaSlide: async () => ({ status: "fresh" }),
      ensureNetworkCtaSlide: ensure,
    });
    const cache = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8"));
    return { out, cache, uploaded };
  };

  it("REGRESSÃO: geração falha de uma rede tira só a chave dela do cache (nunca a arte velha como atual), com aviso", async () => {
    const { out, cache } = await upload(async (_d, n) => (n === "linkedin" ? { status: "failed", reason: "fonte ausente" } : { status: "fresh" }));
    assert.equal(out.images[CAROUSEL_CTA_VARIANTS.linkedin.imageKey], undefined);
    assert.equal(cache.images[CAROUSEL_CTA_VARIANTS.linkedin.imageKey], undefined);
    assert.ok(out.warnings.some((w) => /CTA do linkedin NÃO gerado/.test(w)), out.warnings.join("\n"));
    assert.equal(cache.images[CAROUSEL_CTA_VARIANTS.facebook.imageKey]?.url, "https://kv.test/old-fb", "a outra rede segue com a URL do cache");
  });

  it("geração em dia: nenhum aviso de CTA e as chaves seguem no cache", async () => {
    const { out, cache } = await upload(async () => ({ status: "fresh" }));
    assert.ok(!out.warnings.some((w) => /CTA do (linkedin|facebook)/.test(w)));
    assert.ok(cache.images[CAROUSEL_CTA_VARIANTS.linkedin.imageKey]);
    assert.ok(cache.images[CAROUSEL_CTA_VARIANTS.facebook.imageKey]);
  });
});
