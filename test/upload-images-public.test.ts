import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mimeTypeFor,
  imageSpecsFor,
  md5OfFile,
  shouldReuseCachedUpload,
  mergeBaseFromCache,
  uploadPublicImages,
  defaultTargetFor,
  type PublicImage,
} from "../scripts/upload-images-public.ts";

const __ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("mergeBaseFromCache — merge cross-mode preservado com --no-cache (#1865)", () => {
  function setup(images: Record<string, unknown>) {
    const dir = mkdtempSync(join(tmpdir(), "merge-base-"));
    const p = join(dir, "06-public-images.json");
    writeFileSync(p, JSON.stringify({ images }), "utf8");
    return { dir, p, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("base = SEMPRE o arquivo existente (não {}), independente de --no-cache", () => {
    // newsletter mode gravou cover/eia_a/eia_b/d1.
    const { p, cleanup } = setup({
      cover: { file_id: "c", url: "u-cover", target: "cloudflare", cloudflare_url: "u-cover" },
      eia_a: { file_id: "a", url: "u-a", target: "cloudflare" },
      eia_b: { file_id: "b", url: "u-b", target: "cloudflare" },
      d1: { file_id: "d1c", url: "u-d1", target: "cloudflare", cloudflare_url: "u-d1" },
    });
    try {
      const base = mergeBaseFromCache(p);
      // Todas as chaves do newsletter mode presentes na base.
      assert.deepEqual(Object.keys(base).sort(), ["cover", "d1", "eia_a", "eia_b"]);

      // Simula o social mode (--no-cache) escrevendo por cima: spread sobre a base.
      const socialResult: Record<string, PublicImage> = {
        d1: { file_id: "d1k", url: "u-d1-new", target: "cloudflare", cloudflare_url: "u-d1-new" } as PublicImage,
        d2: { file_id: "d2k", url: "u-d2", target: "cloudflare" } as PublicImage,
        d3: { file_id: "d3k", url: "u-d3", target: "cloudflare" } as PublicImage,
      };
      const merged = { ...base, ...socialResult };
      // cover/eia_a/eia_b do newsletter NÃO somem (era o bug #1865).
      assert.ok(merged.cover, "cover preservada");
      assert.ok(merged.eia_a && merged.eia_b, "eia_a/eia_b preservadas");
      // d1/d2/d3 do social presentes.
      assert.ok(merged.d1 && merged.d2 && merged.d3, "d1/d2/d3 presentes");
      // cloudflare_url da cover/d1 preservada (não perdida pelo overwrite).
      assert.equal(merged.cover.cloudflare_url, "u-cover");
    } finally {
      cleanup();
    }
  });

  it("arquivo ausente → base vazia (sem crash)", () => {
    assert.deepEqual(mergeBaseFromCache(join(tmpdir(), "nao-existe-06.json")), {});
  });

  it("e2e: run() social --no-cache preserva cover/eia do newsletter + cloudflare_url do cover (#1865)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260605"));
    try {
      // newsletter mode já gravou cover/eia_a/eia_b (com cloudflare_url).
      writeFileSync(
        join(dir, "06-public-images.json"),
        JSON.stringify({
          images: {
            cover: { file_id: "c", url: "u-cover", target: "cloudflare", cloudflare_url: "u-cover", md5: "m1" },
            eia_a: { file_id: "a", url: "u-a", target: "cloudflare", md5: "m2" },
            eia_b: { file_id: "b", url: "u-b", target: "cloudflare", md5: "m3" },
          },
        }),
        "utf8",
      );
      // #7399: social mode não sobe mais a chave base 1x1 — só o card 4:5
      // (optional). Imagens presentes no disco forçam re-upload sob --no-cache.
      for (const f of ["04-d1-4x5.jpg", "04-d2-4x5.jpg", "04-d3-4x5.jpg"]) {
        writeFileSync(join(dir, f), `fake-jpg-bytes-${f}`, "utf8");
      }

      const kvUploads: string[] = [];
      await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        skipExisting: false, // --no-cache
        uploaders: {
          uploadToCloudflare: async (_path: string, key: string) => {
            kvUploads.push(key);
            return `https://kv.example/img/${key}`;
          },
        },
      });

      const out = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      // Cross-mode keys do newsletter PRESERVADAS (era o bug #1865).
      assert.ok(out.cover, "cover preservada");
      assert.ok(out.eia_a && out.eia_b, "eia_a/eia_b preservados");
      assert.equal(out.cover.cloudflare_url, "u-cover");
      // Social keys (4:5) re-uploadadas pro KV. #7399: sem chave base.
      assert.ok(out.d1_4x5 && out.d2_4x5 && out.d3_4x5, "d1_4x5/d2_4x5/d3_4x5 presentes");
      assert.ok(!out.d1 && !out.d2 && !out.d3, "#7399: chave base 1x1 não deve mais ser uploadada");
      assert.equal(out.d1_4x5.target, "cloudflare");
      // --no-cache forçou re-upload dos 3 (não reusou).
      assert.equal(kvUploads.length, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("#2147 regression: social mode default → cloudflare KV, sem Drive uc?id no preview", () => {
  it("defaultTargetFor('social') retorna cloudflare (não drive)", () => {
    // O bug era que social mode mandava d1/d2/d3 pro Drive, cujo uc?id quebra
    // como <img> hotlinked por cookie/referer check — exatamente o cenário do
    // preview do gate. Agora social usa cloudflare por default.
    assert.equal(defaultTargetFor("social"), "cloudflare");
  });

  it("e2e: run() social default (cloudflare) → 06-public-images.json SEM drive.google.com/uc (#2147)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260613-2147-"));
    try {
      // #7399: social mode só sobe os cards 4:5 (a chave base 1x1 foi removida).
      for (const f of ["04-d1-4x5.jpg", "04-d2-4x5.jpg", "04-d3-4x5.jpg"]) {
        writeFileSync(join(dir, f), `fake-bytes-${f}`, "utf8");
      }

      const cfUploads: string[] = [];
      const WORKER = "https://poll.diaria.workers.dev";
      await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        // target omitido → defaultTargetFor("social") = cloudflare (#2147 fix).
        // uploaders.uploadToCloudflare injetado → platform.config.json NÃO é lido
        // (isolação explícita: teste não depende de config externa — #2147 finding 6).
        uploaders: {
          uploadToCloudflare: async (imagePath: string, key: string) => {
            cfUploads.push(key);
            return `${WORKER}/img/${key}`;
          },
        },
      });

      const out = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;

      // Todos os 3 destaques (via card 4:5) presentes e via Cloudflare KV.
      for (const key of ["d1_4x5", "d2_4x5", "d3_4x5"]) {
        assert.ok(out[key], `${key} deve estar no cache`);
        // URLs de consumo NÃO contêm drive.google.com/uc (era o bug #2147).
        assert.ok(
          !out[key].url.includes("drive.google.com"),
          `${key}.url não deve ser Drive uc?id — foi: ${out[key].url}`,
        );
        // URL deve ser do Worker KV.
        assert.ok(
          out[key].url.startsWith(WORKER),
          `${key}.url deve ser Worker KV URL — foi: ${out[key].url}`,
        );
        // cloudflare_url também setado (usado pelo render-social-html via resolveSocialImageUrl).
        assert.ok(
          out[key].cloudflare_url?.startsWith(WORKER),
          `${key}.cloudflare_url deve ser Worker KV URL`,
        );
        assert.equal(out[key].target, "cloudflare");
      }
      // #7399: chave base 1x1 não deve mais existir.
      assert.ok(!out.d1 && !out.d2 && !out.d3, "#7399: chave base 1x1 não deve mais ser uploadada");
      // 3 uploads Cloudflare realizados.
      assert.equal(cfUploads.length, 3, "3 uploads CF realizados (d1_4x5/d2_4x5/d3_4x5)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("e2e: social default → 06-public-images.json preserva cover/eia do newsletter (#1865 + #2147)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260613-2147b-"));
    try {
      // newsletter mode já gravou cover/eia_a/eia_b (simulação pré-existente).
      writeFileSync(
        join(dir, "06-public-images.json"),
        JSON.stringify({
          images: {
            cover: { file_id: "cf-cover", url: "https://poll.diaria.workers.dev/img/cover", target: "cloudflare", cloudflare_url: "https://poll.diaria.workers.dev/img/cover", md5: "m1" },
            eia_a: { file_id: "cf-eia-a", url: "https://poll.diaria.workers.dev/img/eia-a", target: "cloudflare", md5: "m2" },
            eia_b: { file_id: "cf-eia-b", url: "https://poll.diaria.workers.dev/img/eia-b", target: "cloudflare", md5: "m3" },
          },
        }),
        "utf8",
      );
      for (const f of ["04-d1-4x5.jpg", "04-d2-4x5.jpg", "04-d3-4x5.jpg"]) {
        writeFileSync(join(dir, f), `fresh-${f}`, "utf8");
      }

      const WORKER = "https://poll.diaria.workers.dev";
      await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        uploaders: {
          uploadToCloudflare: async (_imagePath: string, key: string) =>
            `${WORKER}/img/${key}`,
        },
      });

      const out = JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images;
      // Cross-mode keys do newsletter preservadas.
      assert.ok(out.cover, "cover preservada");
      assert.ok(out.eia_a && out.eia_b, "eia_a/eia_b preservadas");
      // Social keys (4:5) adicionadas via KV — nenhuma URL de Drive.
      for (const key of ["d1_4x5", "d2_4x5", "d3_4x5"]) {
        assert.ok(!out[key]?.url?.includes("drive.google.com"), `${key} não deve ter Drive URL`);
        assert.ok(out[key]?.url?.startsWith(WORKER), `${key} deve ser Worker KV URL`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("upload-images-public env auto-load (regression #1157)", () => {
  it("chama loadProjectEnv() em scope top-level antes de outros imports", () => {
    const src = readFileSync(
      resolve(__ROOT, "scripts/upload-images-public.ts"),
      "utf8",
    );
    // Verifica import + chamada — guarda contra remoção acidental do loader.
    // Sem isso, chamada direta `npx tsx scripts/upload-images-public.ts`
    // falha com "CLOUDFLARE_ACCOUNT_ID undefined" mesmo com `.env` populado.
    assert.match(
      src,
      /import\s+\{\s*loadProjectEnv\s*\}\s+from\s+["']\.\/lib\/env-loader\.ts["']/,
      "scripts/upload-images-public.ts deve importar loadProjectEnv de lib/env-loader",
    );
    assert.match(
      src,
      /^loadProjectEnv\(\)/m,
      "scripts/upload-images-public.ts deve chamar loadProjectEnv() em scope top-level",
    );
  });
});

describe("#11414: ramo Drive removido — KV é o único destino", () => {
  // #14001: a lógica dividiu-se entre o CLI e `lib/public-images-upload.ts` — o guard lê os dois.
  const src = ["scripts/upload-images-public.ts", "scripts/lib/public-images-upload.ts"]
    .map((p) => readFileSync(resolve(__ROOT, p), "utf8"))
    .join("\n");

  it("o script não fala mais com a API do Drive (gFetch / drive.google.com)", () => {
    assert.doesNotMatch(src, /google-auth/, "não importa mais gFetch de google-auth.ts");
    assert.doesNotMatch(src, /googleapis\.com\/(upload\/)?drive/, "sem endpoint da Drive API");
    assert.doesNotMatch(src, /drive\.google\.com/, "sem URL uc?id / file/d do Drive");
    assert.doesNotMatch(src, /uploadToDrive|makeDrivePublic/, "seam de upload Drive removido");
  });

  it("os helpers de URL do Drive não são mais exportados", async () => {
    const mod = (await import("../scripts/upload-images-public.ts")) as Record<string, unknown>;
    assert.equal(mod.publicImageUrl, undefined);
    assert.equal(mod.publicFileViewUrl, undefined);
  });

  it("entry legada target=drive no cache é re-uploadada pro KV (nunca reusada)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260101-11414-"));
    try {
      writeFileSync(join(dir, "04-d1-4x5.jpg"), "bytes-d1", "utf8");
      writeFileSync(
        join(dir, "06-public-images.json"),
        JSON.stringify({
          images: {
            d1_4x5: {
              file_id: "drive-id",
              url: "https://drive.google.com/uc?id=drive-id&export=view",
              mime_type: "image/jpeg",
              filename: "04-d1-4x5.jpg",
              target: "drive",
              md5: md5OfFile(join(dir, "04-d1-4x5.jpg")),
            },
          },
        }),
        "utf8",
      );
      const kvUploads: string[] = [];
      const out = await uploadPublicImages({
        editionDir: dir,
        mode: "social",
        uploaders: {
          uploadToCloudflare: async (_p: string, key: string) => {
            kvUploads.push(key);
            return `https://kv.example/img/${key}`;
          },
        },
      });
      assert.equal(kvUploads.length, 1, "re-upload pro KV aconteceu (md5 igual, mas target legado)");
      for (const img of Object.values(out.images)) {
        assert.equal(img.target, "cloudflare");
        assert.doesNotMatch(img.url, /drive\.google\.com/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("mimeTypeFor", () => {
  it("jpg/jpeg → image/jpeg", () => {
    assert.equal(mimeTypeFor("foo.jpg"), "image/jpeg");
    assert.equal(mimeTypeFor("foo.jpeg"), "image/jpeg");
    assert.equal(mimeTypeFor("FOO.JPG"), "image/jpeg");
  });

  it("png → image/png", () => {
    assert.equal(mimeTypeFor("foo.png"), "image/png");
  });

  it("webp → image/webp", () => {
    assert.equal(mimeTypeFor("foo.webp"), "image/webp");
  });

  it("gif → image/gif", () => {
    assert.equal(mimeTypeFor("foo.gif"), "image/gif");
  });

  it("desconhecido → octet-stream", () => {
    assert.equal(mimeTypeFor("foo.tif"), "application/octet-stream");
    assert.equal(mimeTypeFor("foo"), "application/octet-stream");
  });
});

describe("imageSpecsFor (#192 — runtime detection A/B vs legacy)", () => {
  function makeDir(): string {
    return mkdtempSync(join(tmpdir(), "diaria-imgspec-"));
  }

  function touch(path: string): void {
    writeFileSync(path, "x");
  }

  it("newsletter mode sem editionDir → default A/B", () => {
    const specs = imageSpecsFor("newsletter");
    const keys = specs.map((s) => s.key);
    assert.ok(keys.includes("eia_a"));
    assert.ok(keys.includes("eia_b"));
    assert.ok(!keys.includes("eia_real"));
  });

  it("#7399: newsletter mode NÃO inclui mais a chave base 1x1 (d1/d2/d3) — sem consumidor real", () => {
    // #1701 originalmente subia d1/d2/d3 1x1 pro CF só pro social preview.
    // #7399: removido — publishers caem no hero 2:1 (cover/d2_2x1/d3_2x1)
    // quando o card 4:5 falta, o 1:1 nunca era de fato consultado quando o
    // 4:5 existia (sempre existe, gen-social-card-4x5.ts é bloqueante).
    const specs = imageSpecsFor("newsletter");
    const keys = specs.map((s) => s.key);
    assert.ok(!keys.includes("d1"), "d1 (base 1x1) não deve mais estar em newsletter mode");
    assert.ok(!keys.includes("d2"), "d2 (base 1x1) não deve mais estar em newsletter mode");
    assert.ok(!keys.includes("d3"), "d3 (base 1x1) não deve mais estar em newsletter mode");
    assert.ok(keys.includes("d2_2x1"), "d2 2x1 em newsletter mode (#2133/#2141)");
    assert.ok(keys.includes("d3_2x1"), "d3 2x1 em newsletter mode (#2133/#2141)");
    // #4114: cada slot de box de divulgação ganhou imagem arbitrária opcional
    // (capa de livro, header de artigo). Diferente de `livros_promo`, que só
    // vale pro box de livros: a associação aqui é POSICIONAL, serve qualquer
    // snippet que caia no slot.
    assert.deepEqual(
      keys.sort(),
      [
        "cover", "d1_play", "d2_2x1", "d3_2x1", // #10784: d1_play = hero do D1 com ícone de play
        "box_slot0_image", "box_slot1_image", "box_slot2_image", "box_slot3_image", // #4274: slot0 (introdução)
        "eia_a", "eia_b", "livros_promo",
      ].sort(),
      "newsletter = cover + d2/d3 2x1 (#7399: sem 1x1 base) + 4 box slots (#4274) + eia_a/eia_b + livros_promo",
    );
    assert.ok(
      specs.filter((s) => s.key.startsWith("box_slot")).every((s) => s.optional),
      "specs de box slot precisam ser opcionais — a maioria das edições não tem imagem em box nenhum",
    );
    // O card 4:5 é asset de FEED, não entra no e-mail (evita upload inútil).
    assert.ok(!keys.some((k) => k.endsWith("_4x5")), "4x5 é social-only, fora do newsletter mode");
    // filenames: 2x1 (wide) para hero inline.
    assert.equal(specs.find((s) => s.key === "d2_2x1")!.filename, "04-d2-2x1.jpg");
    assert.equal(specs.find((s) => s.key === "d3_2x1")!.filename, "04-d3-2x1.jpg");
    // Todos são best-effort (optional) — não bloqueiam newsletter-mode standalone
    // se ausentes; cover/eia (usados pelo email) NÃO são optional.
    assert.equal(specs.find((s) => s.key === "d2_2x1")!.optional, true, "d2_2x1 optional");
    assert.equal(specs.find((s) => s.key === "d3_2x1")!.optional, true, "d3_2x1 optional");
    assert.ok(!specs.find((s) => s.key === "cover")!.optional);
  });

  it("#1808: newsletter mode inclui o slot livros_promo (optional, com md5 cache-bust)", () => {
    const specs = imageSpecsFor("newsletter");
    const lp = specs.find((s) => s.key === "livros_promo");
    assert.ok(lp, "livros_promo deve estar em newsletter mode (produtor do box)");
    assert.equal(lp!.filename, "04-livros-promo.jpg");
    // optional: nem toda edição tem o box → não bloqueia o upload se ausente.
    assert.equal(lp!.optional, true);
    // mantém md5 cache-bust (#1584) — não opta por noCacheBust (review #1815):
    // a chave é per-edição e o md5 evita promo stale no proxy do Gmail ao regerar.
    assert.ok(!lp!.noCacheBust, "livros_promo NÃO deve ter noCacheBust (mantém md5)");
  });

  it("#7399: newsletter mode não inclui mais d1 (base 1x1) — social preview usa cover (2x1)", () => {
    const specs = imageSpecsFor("newsletter");
    assert.ok(!specs.find((s) => s.key === "d1"), "d1 (base 1x1) não deve mais estar em newsletter mode");
    const coverSpec = specs.find((s) => s.key === "cover");
    assert.ok(coverSpec, "cover spec deve estar em newsletter mode (fallback do social preview pra d1)");
    assert.equal(coverSpec!.filename, "04-d1-2x1.jpg");
  });

  it("newsletter mode com editionDir + 01-eia-A.jpg + 01-eia-B.jpg → eia_a/eia_b", () => {
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-A.jpg"));
      touch(join(dir, "01-eia-B.jpg"));
      const specs = imageSpecsFor("newsletter", dir);
      const keys = specs.map((s) => s.key);
      assert.ok(keys.includes("eia_a"));
      assert.ok(keys.includes("eia_b"));
      assert.ok(!keys.includes("eia_real"));
      const eiaA = specs.find((s) => s.key === "eia_a");
      assert.equal(eiaA?.filename, "01-eia-A.jpg");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("newsletter mode com editionDir + 01-eia-real.jpg (legacy) → eia_real/eia_ia", () => {
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-real.jpg"));
      touch(join(dir, "01-eia-ia.jpg"));
      // sem A/B
      const specs = imageSpecsFor("newsletter", dir);
      const keys = specs.map((s) => s.key);
      assert.ok(keys.includes("eia_real"));
      assert.ok(keys.includes("eia_ia"));
      assert.ok(!keys.includes("eia_a"));
      const eiaReal = specs.find((s) => s.key === "eia_real");
      assert.equal(eiaReal?.filename, "01-eia-real.jpg");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("newsletter mode com editionDir mas só 01-eia-A.jpg (sem B) → cai pra default A/B", () => {
    // Edge case: meio caminho. Default ainda é A/B; o consumer (loop)
    // vai falhar ao tentar ler 01-eia-B.jpg ausente.
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-A.jpg"));
      // sem B, sem real
      const specs = imageSpecsFor("newsletter", dir);
      const keys = specs.map((s) => s.key);
      assert.ok(keys.includes("eia_a"));
      assert.ok(keys.includes("eia_b"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("#1704: specs do É IA? têm noCacheBust=true; cover/d1 não", () => {
    // O Worker /vote monta a URL do É IA? com convenção FIXA sem hash
    // (`/img/img-{edition}-01-eia-{A|B}.jpg`). Se o upload gravar a key com
    // sufixo md5 (#1584), o /vote dá 404. eia_a/eia_b precisam de noCacheBust.
    const specs = imageSpecsFor("newsletter");
    const eiaA = specs.find((s) => s.key === "eia_a");
    const eiaB = specs.find((s) => s.key === "eia_b");
    assert.equal(eiaA?.noCacheBust, true, "eia_a deve ter noCacheBust=true");
    assert.equal(eiaB?.noCacheBust, true, "eia_b deve ter noCacheBust=true");
    // cover (newsletter/social, vai pro email → cache agressivo do Gmail
    // proxy) continua com cache-bust (noCacheBust ausente/falsy).
    const cover = specs.find((s) => s.key === "cover");
    assert.ok(!cover?.noCacheBust, "cover deve manter cache-bust");
  });

  it("#1704: specs eia legacy (real/ia) também têm noCacheBust=true", () => {
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-real.jpg"));
      touch(join(dir, "01-eia-ia.jpg"));
      const specs = imageSpecsFor("newsletter", dir);
      const eiaReal = specs.find((s) => s.key === "eia_real");
      const eiaIa = specs.find((s) => s.key === "eia_ia");
      assert.equal(eiaReal?.noCacheBust, true);
      assert.equal(eiaIa?.noCacheBust, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("social mode não inclui specs eia (independente de editionDir)", () => {
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-A.jpg"));
      touch(join(dir, "01-eia-B.jpg"));
      const specs = imageSpecsFor("social", dir);
      const keys = specs.map((s) => s.key);
      assert.ok(!keys.includes("eia_a"));
      assert.ok(!keys.includes("eia_real"));
      // #4114: os 3 cards 4:5 entram no social como specs OPCIONAIS — a edição
      // que não os gerou cai pro hero 2:1 (fallback nos publishers, #7399).
      // #6005 Parte B: 4 slides sem foto do carrossel (p1/p2/p3/cta) por
      // destaque, também opcionais (mesma razão dos cards 4:5).
      // #7399: chave base 1x1 (d1/d2/d3) removida — sem consumidor real.
      assert.deepEqual(keys, [
        "d1_4x5", "d2_4x5", "d3_4x5",
        "d1_carousel_p1", "d1_carousel_p2", "d1_carousel_p3", "d1_carousel_cta",
        "d2_carousel_p1", "d2_carousel_p2", "d2_carousel_p3", "d2_carousel_cta",
        "d3_carousel_p1", "d3_carousel_p2", "d3_carousel_p3", "d3_carousel_cta",
        // #14893: capa do carrossel com o indicador de deslize, opcional.
        "d1_carousel_cover", "d2_carousel_cover", "d3_carousel_cover",
        // #14859: CTA do carrossel no TikTok ("Assine em diar.ia.br"), um por edição.
        "carousel_cta_tiktok",
        // #16031: CTA do LinkedIn e do Facebook, um por edição e rede.
        "carousel_cta_linkedin", "carousel_cta_facebook",
      ]);
      assert.ok(
        specs.filter((s) => s.key.endsWith("_4x5") || s.key.includes("_carousel_")).every((s) => s.optional),
        "os specs 4x5/carrossel precisam ser opcionais — obrigatórios quebrariam toda edição anterior a estes existirem",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("all mode inclui social + newsletter dedup'ado, com eia detectado", () => {
    const dir = makeDir();
    try {
      touch(join(dir, "01-eia-A.jpg"));
      touch(join(dir, "01-eia-B.jpg"));
      const specs = imageSpecsFor("all", dir);
      const keys = specs.map((s) => s.key);
      // social: d{N}_4x5 (#7399: sem chave base 1x1)
      assert.ok(keys.includes("d1_4x5"));
      assert.ok(keys.includes("d2_4x5"));
      assert.ok(keys.includes("d3_4x5"));
      // newsletter: cover, d2_2x1, d3_2x1, eia_a, eia_b
      assert.ok(keys.includes("cover"));
      assert.ok(keys.includes("d2_2x1"));
      assert.ok(keys.includes("d3_2x1"));
      assert.ok(keys.includes("eia_a"));
      assert.ok(keys.includes("eia_b"));
      // sem dups
      assert.equal(keys.filter((k) => k === "d2_4x5").length, 1);
      assert.equal(keys.filter((k) => k === "d3_4x5").length, 1);
      assert.equal(keys.length, new Set(keys).size, "sem keys duplicadas");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("md5OfFile (#1418)", () => {
  it("calcula md5 hex consistente pros mesmos bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "md5-test-"));
    const path = join(dir, "a.bin");
    writeFileSync(path, "hello world");
    // md5("hello world") = 5eb63bbbe01eeed093cb22bb8f5acdc3
    assert.equal(md5OfFile(path), "5eb63bbbe01eeed093cb22bb8f5acdc3");
    rmSync(dir, { recursive: true, force: true });
  });

  it("md5 diferente quando bytes mudam", () => {
    const dir = mkdtempSync(join(tmpdir(), "md5-test-"));
    const path = join(dir, "a.bin");
    writeFileSync(path, "v1");
    const m1 = md5OfFile(path);
    writeFileSync(path, "v2");
    const m2 = md5OfFile(path);
    assert.notEqual(m1, m2);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("shouldReuseCachedUpload (#1418)", () => {
  function makeImageFile(bytes: string): { path: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), "reuse-test-"));
    const path = join(dir, "img.jpg");
    writeFileSync(path, bytes);
    return { path, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it("reuse OK quando md5 do cache bate com bytes locais", () => {
    const { path, cleanup } = makeImageFile("hello");
    const cached: PublicImage = {
      file_id: "k1",
      url: "u",
      mime_type: "image/jpeg",
      filename: "img.jpg",
      target: "cloudflare",
      md5: md5OfFile(path),
    };
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), true);
    cleanup();
  });

  it("#1418: re-upload quando bytes locais mudaram (md5 não bate)", () => {
    const { path, cleanup } = makeImageFile("v1");
    const oldMd5 = md5OfFile(path);
    const cached: PublicImage = {
      file_id: "k1",
      url: "u",
      mime_type: "image/jpeg",
      filename: "img.jpg",
      target: "cloudflare",
      md5: oldMd5,
    };
    // Sobrescreve bytes locais (caso real: eia-compose --force regerou imagem)
    writeFileSync(path, "v2");
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), false);
    cleanup();
  });

  it("re-upload quando entry pre-#1418 (cache sem md5 field) — força refresh", () => {
    const { path, cleanup } = makeImageFile("any");
    const cached: PublicImage = {
      file_id: "k1",
      url: "u",
      mime_type: "image/jpeg",
      filename: "img.jpg",
      target: "cloudflare",
      // md5 ausente
    };
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), false);
    cleanup();
  });

  it("re-upload quando target mudou (drive ↔ cloudflare)", () => {
    const { path, cleanup } = makeImageFile("any");
    const cached: PublicImage = {
      file_id: "k1",
      url: "u",
      mime_type: "image/jpeg",
      filename: "img.jpg",
      target: "drive",
      md5: md5OfFile(path),
    };
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), false);
    cleanup();
  });

  it("re-upload quando cache não tem file_id (upload anterior falhou)", () => {
    const { path, cleanup } = makeImageFile("any");
    const cached = undefined;
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), false);
    cleanup();
  });

  it("entry sem target (muito antiga, era Drive) nunca é reusada (#11414)", () => {
    const { path, cleanup } = makeImageFile("any");
    const cached: PublicImage = {
      file_id: "k1",
      url: "u",
      mime_type: "image/jpeg",
      filename: "img.jpg",
      md5: md5OfFile(path),
      // target ausente
    };
    // target ausente = drive legado → não bate com cloudflare, re-upload.
    assert.equal(shouldReuseCachedUpload(cached, path, "cloudflare"), false);
    cleanup();
  });
});

describe("uploadPublicImages — warnings (#5085): spec optional ausente com cache stale", () => {
  it("arquivo local ausente + entry cacheada pré-existente → warning explícito (não silencioso)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260812-5085-warn-"));
    try {
      // Cache pré-existente pra d2_2x1 (upload de uma rodada anterior) — simula
      // o cenário real: 04-d2-2x1.jpg sumiu do disco DEPOIS desse upload
      // (rename malsucedido sob junction OneDrive), mas 06-public-images.json
      // ainda guarda a URL antiga.
      writeFileSync(
        join(dir, "06-public-images.json"),
        JSON.stringify({
          images: {
            cover: { file_id: "c", url: "u-cover", target: "cloudflare", md5: "m0" },
            eia_a: { file_id: "a", url: "u-a", target: "cloudflare", md5: "m2" },
            eia_b: { file_id: "b", url: "u-b", target: "cloudflare", md5: "m3" },
            d2_2x1: { file_id: "d2-2x1-old", url: "u-d2-2x1-old", target: "cloudflare", md5: "m4" },
          },
        }),
        "utf8",
      );
      // cover/eia presentes no disco (não bloqueiam); d2_2x1 (optional em
      // mode=newsletter) está AUSENTE do disco.
      for (const f of ["04-d1-2x1.jpg", "01-eia-A.jpg", "01-eia-B.jpg"]) {
        writeFileSync(join(dir, f), `bytes-${f}`, "utf8");
      }
      mkdirSync(join(dir, "_internal"), { recursive: true });
      writeFileSync(
        join(dir, "_internal", "01-approved-capped.json"),
        JSON.stringify({ highlights: [{}, {}, {}] }),
        "utf8",
      );

      const result = await uploadPublicImages({
        editionDir: dir,
        mode: "newsletter",
        uploaders: {
          uploadToCloudflare: async (_imagePath: string, key: string) => `https://x/${key}`,
        },
      });

      assert.ok(
        result.warnings.some((w) => w.includes("d2_2x1") && w.includes("ausente")),
        `esperava warning sobre d2_2x1 ausente com cache stale. warnings: ${JSON.stringify(result.warnings)}`,
      );
      // Cache antigo de d2_2x1 continua servido (comportamento preservado —
      // só ficou auditável, não silencioso).
      assert.equal(result.images.d2_2x1?.url, "u-d2-2x1-old");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("spec optional ausente SEM cache prévio (caso normal) → SEM warning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "260812-5085-nowarn-"));
    try {
      // Nenhum 06-public-images.json prévio — box_slot0_image nunca foi
      // uploadado (caso comum: a maioria das edições não tem esse box).
      for (const f of ["04-d1-2x1.jpg", "01-eia-A.jpg", "01-eia-B.jpg"]) {
        writeFileSync(join(dir, f), `bytes-${f}`, "utf8");
      }
      mkdirSync(join(dir, "_internal"), { recursive: true });
      writeFileSync(
        join(dir, "_internal", "01-approved-capped.json"),
        JSON.stringify({ highlights: [{}, {}, {}] }),
        "utf8",
      );

      const result = await uploadPublicImages({
        editionDir: dir,
        mode: "newsletter",
        uploaders: {
          uploadToCloudflare: async (_imagePath: string, key: string) => `https://x/${key}`,
        },
        // #10784: os bytes fake do hero não são JPEG — o sharp real falharia e
        // geraria o warning (legítimo) da cópia com play, fora do escopo deste teste.
        ensureD1PlayImage: async () => ({ status: "no_hero", path: null }),
      });

      assert.equal(
        result.warnings.length,
        0,
        `não deveria haver warnings sem cache prévio. warnings: ${JSON.stringify(result.warnings)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
