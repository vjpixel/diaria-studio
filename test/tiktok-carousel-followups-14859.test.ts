/**
 * tiktok-carousel-followups-14859.test.ts (#14859, resíduo da PR #14874)
 *
 * 1. CTA do TikTok (decisão do editor de 06/12/2026): o último slide do
 *    carrossel no TikTok diz "Assine em diar.ia.br", nunca "link no perfil"
 *    (a bio do TikTok não tem link, #13709); Instagram/Facebook/LinkedIn
 *    seguem com o slide de sempre.
 * 2. Carrossel semanal no TikTok (variante gravada por publish-weekly-social,
 *    lida por prep-weekly-tiktok), atrás do kill switch.
 * 3. Conferência pós-envio (verify-tiktok-posts) com `classifyTikTokBufferPost`.
 *
 * Nenhuma chamada à Buffer, ao TikTok nem ao KV: render e rede injetados.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildDailyCarouselCtaText,
  buildTikTokCarouselCtaText,
  DAILY_CAROUSEL_CTA_TITLE,
  DAILY_CAROUSEL_CTA_TITLE_TIKTOK,
  DAILY_CAROUSEL_LAYOUT,
  resolveCarouselImageUrls,
  TIKTOK_CAROUSEL_CTA_FILENAME,
  TIKTOK_CAROUSEL_CTA_IMAGE_KEY,
} from "../scripts/lib/daily-carousel-card.ts";
import { measureFlatCardBody } from "../scripts/lib/weekly-flat-card.ts";
import { imageSpecsFor } from "../scripts/lib/public-images-upload.ts";
import { buildTikTokWeeklyCaption, resolveTikTokCarouselImages } from "../scripts/lib/tiktok-carousel.ts";
import { ensureTikTokCarouselCtaSlide, hashTikTokCtaSlide, tiktokCarouselEnabled, tiktokCtaStampPath } from "../scripts/lib/tiktok-carousel-cta.ts";
import { genCarouselCards } from "../scripts/gen-carousel-cards.ts";
import { buildWeeklyTikTokVariant } from "../scripts/publish-weekly-social.ts";
import { formatInstagramWeekly } from "../scripts/lib/format-weekly-social.ts";
import { prepWeeklyTikTok, weeklyCarouselManifestPath } from "../scripts/prep-weekly-tiktok.ts";
import { planWeeklyReschedule } from "../scripts/lib/weekly-social-reschedule.ts";
import { reconcileTikTokPost, verifyTikTokPublished } from "../scripts/verify-tiktok-posts.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";
import type { UseMelhorPostConfigState } from "../scripts/lib/use-melhor-post.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

describe("CTA do TikTok: 'em diar.ia.br', nunca 'link no perfil' (#14859, decisão de 06/12)", () => {
  it("texto: troca só a chamada; o motivo é o mesmo do CTA diário", () => {
    assert.match(DAILY_CAROUSEL_CTA_TITLE_TIKTOK, /Assine em \*\*diar\.ia\.br\*\*\.$/);
    assert.doesNotMatch(DAILY_CAROUSEL_CTA_TITLE_TIKTOK, /link|perfil|bio/i);
    assert.equal(DAILY_CAROUSEL_CTA_TITLE_TIKTOK.split("\n\n")[0], DAILY_CAROUSEL_CTA_TITLE.split("\n\n")[0]);
    // Instagram/Facebook/LinkedIn não mudam.
    assert.match(buildDailyCarouselCtaText().title, /link no perfil/);
    const tk = buildTikTokCarouselCtaText();
    const ig = buildDailyCarouselCtaText();
    assert.equal(tk.kicker, ig.kicker);
    assert.equal(tk.footer, ig.footer);
    assert.equal(tk.title, DAILY_CAROUSEL_CTA_TITLE_TIKTOK);
  });

  it("cabe no card com o layout fixo do CTA diário", () => {
    assert.equal(measureFlatCardBody(DAILY_CAROUSEL_CTA_TITLE_TIKTOK, DAILY_CAROUSEL_LAYOUT).overflows, false);
  });

  it("upload: o slide do TikTok é spec opcional do modo social, com chave e arquivo iguais às constantes", () => {
    const spec = imageSpecsFor("social").find((s) => s.key === TIKTOK_CAROUSEL_CTA_IMAGE_KEY);
    assert.ok(spec, "spec do CTA do TikTok ausente");
    assert.equal(spec.filename, TIKTOK_CAROUSEL_CTA_FILENAME);
    assert.equal(spec.optional, true);
    assert.equal(imageSpecsFor("newsletter").some((s) => s.key === TIKTOK_CAROUSEL_CTA_IMAGE_KEY), false);
  });

  it("REGRESSÃO: o carrossel do TikTok termina no CTA do TikTok, e o do Instagram no de sempre", () => {
    const images: Record<string, { url: string }> = { d1_4x5: { url: "https://x/c.jpg" } };
    for (const s of ["p1", "p2", "p3", "cta"]) images[`d1_carousel_${s}`] = { url: `https://x/${s}.jpg` };
    images[TIKTOK_CAROUSEL_CTA_IMAGE_KEY] = { url: "https://x/cta-tiktok.jpg" };
    const tk = resolveTikTokCarouselImages(images, "d1");
    assert.ok(tk.ok);
    assert.equal(tk.urls.at(-1), "https://x/cta-tiktok.jpg");
    assert.ok(!tk.urls.includes("https://x/cta.jpg"), "o CTA do Instagram nunca vai para o TikTok");
    assert.equal(resolveCarouselImageUrls(images, "d1")?.at(-1), "https://x/cta.jpg");
  });

  it("sem o CTA do TikTok: pula com o motivo, sem cair no CTA do Instagram", () => {
    const images: Record<string, { url: string }> = { d1_4x5: { url: "https://x/c.jpg" } };
    for (const s of ["p1", "p2", "p3", "cta"]) images[`d1_carousel_${s}`] = { url: `https://x/${s}.jpg` };
    const tk = resolveTikTokCarouselImages(images, "d1");
    assert.equal(tk.ok, false);
    assert.ok(!tk.ok && tk.reason.includes(TIKTOK_CAROUSEL_CTA_IMAGE_KEY));
  });
});

describe("ensureTikTokCarouselCtaSlide (#14859)", () => {
  const fakeRender = (calls: string[]) => async (text: { title: string }, outPath: string) => {
    calls.push(text.title);
    writeFileSync(outPath, "arte");
    return outPath;
  };

  it("gera com carimbo, depois fica 'fresh'; --force e carimbo divergente regeram", async () => {
    const dir = tmp("tiktok-cta-");
    const calls: string[] = [];
    assert.equal((await ensureTikTokCarouselCtaSlide(dir, { render: fakeRender(calls) })).status, "generated");
    assert.deepEqual(calls, [DAILY_CAROUSEL_CTA_TITLE_TIKTOK]);
    assert.ok(existsSync(join(dir, TIKTOK_CAROUSEL_CTA_FILENAME)));
    assert.equal(JSON.parse(readFileSync(tiktokCtaStampPath(dir), "utf8")).hash, hashTikTokCtaSlide());
    assert.equal((await ensureTikTokCarouselCtaSlide(dir, { render: fakeRender(calls) })).status, "fresh");
    assert.equal(calls.length, 1);
    assert.equal((await ensureTikTokCarouselCtaSlide(dir, { render: fakeRender(calls), force: true })).status, "generated");
    writeFileSync(tiktokCtaStampPath(dir), JSON.stringify({ hash: "velho" }));
    assert.equal((await ensureTikTokCarouselCtaSlide(dir, { render: fakeRender(calls) })).status, "generated");
    assert.equal(calls.length, 3);
  });

  it("fonte de marca ausente: falha sem lançar e tira do disco a arte de carimbo divergente", async () => {
    const dir = tmp("tiktok-cta-font-");
    writeFileSync(join(dir, TIKTOK_CAROUSEL_CTA_FILENAME), "arte velha");
    const r = await ensureTikTokCarouselCtaSlide(dir, {
      render: fakeRender([]),
      assertFont: async () => {
        throw new Error("Georgia ausente");
      },
    });
    assert.equal(r.status, "failed");
    assert.equal(r.cause, "font_missing");
    assert.equal(existsSync(join(dir, TIKTOK_CAROUSEL_CTA_FILENAME)), false, "arte velha não pode subir como atual");
  });

  it("arte em dia não confere a fonte (o 300 sem Georgia segue publicando a arte do Stage 3)", async () => {
    const dir = tmp("tiktok-cta-fresh-");
    await ensureTikTokCarouselCtaSlide(dir, { render: fakeRender([]) });
    const r = await ensureTikTokCarouselCtaSlide(dir, {
      assertFont: async () => {
        throw new Error("não devia ser chamado");
      },
    });
    assert.equal(r.status, "fresh");
  });

  it("render que lança vira 'failed', nunca exceção", async () => {
    const dir = tmp("tiktok-cta-err-");
    const r = await ensureTikTokCarouselCtaSlide(dir, {
      render: async () => {
        throw new Error("sharp quebrou");
      },
    });
    assert.equal(r.status, "failed");
    assert.match(r.reason ?? "", /sharp quebrou/);
  });

  it("kill switch: ausente = ligado; false = desligado", () => {
    assert.equal(tiktokCarouselEnabled({}), true);
    assert.equal(tiktokCarouselEnabled({ publishing: { social: { tiktok: { enabled: false } } } }), false);
  });
});

describe("gen-carousel-cards gera o CTA do TikTok só quando pedido (#14859)", () => {
  const OFF: UseMelhorPostConfigState = { enabled: false, time: null, reason: "off" };
  const md = ["# Social", ""]
    .concat(...[1, 2, 3].map((n) => [`## d${n}`, "", `Legenda ${n}.`, "", `## d${n}-cards`, "", `Um ${n}.\n\nDois ${n}.\n\nTrês ${n}.`, ""]))
    .join("\n");
  const makeEdition = () => {
    const dir = tmp("tiktok-gen-");
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ highlights: [{}, {}, {}] }));
    writeFileSync(join(dir, "03-social.md"), md, "utf8");
    return dir;
  };
  const render = async (_t: string, outPaths: Record<string, string>) => {
    for (const p of Object.values(outPaths)) writeFileSync(p, "arte");
    return outPaths as never;
  };

  it("com tiktokCta: grava o slide e devolve tiktok_cta; sem: nada muda", async () => {
    const dir = makeEdition();
    const tkCalls: string[] = [];
    const r = await genCarouselCards(dir, {
      render,
      useMelhorConfig: OFF,
      tiktokCta: {
        render: async (text, outPath) => {
          tkCalls.push(text.title);
          writeFileSync(outPath, "arte");
          return outPath;
        },
      },
    });
    assert.equal(r.tiktok_cta?.status, "generated");
    assert.deepEqual(tkCalls, [DAILY_CAROUSEL_CTA_TITLE_TIKTOK]);
    const dir2 = makeEdition();
    const r2 = await genCarouselCards(dir2, { render, useMelhorConfig: OFF });
    assert.equal(r2.tiktok_cta, undefined);
    assert.equal(existsSync(join(dir2, TIKTOK_CAROUSEL_CTA_FILENAME)), false);
  });
});

describe("carrossel semanal no TikTok (#14859)", () => {
  const SATURDAY = "261212";
  const DUE = "2026-12-12T19:00:00-03:00";
  const NOW = Date.parse("2026-12-12T09:00:00-03:00");
  const igCaption = formatInstagramWeekly(
    [
      { title: "OpenAI lança X", url: "https://a", editionDate: "261207", summary: "Resumo um" },
      { title: "Google faz Y", url: "https://b", editionDate: "261208" },
    ] as never,
    "highlights",
  );

  it("legenda: a do Instagram sem 'link da bio', com 'em diar.ia.br' e pontuação por linha", () => {
    assert.match(igCaption, /link da bio/);
    const c = buildTikTokWeeklyCaption(igCaption);
    assert.doesNotMatch(c, /link (da|na) bio/i);
    assert.match(c, /em diar\.ia\.br\.$/);
    assert.match(c, /1\. OpenAI lança X\.\nResumo um\./);
    assert.throws(() => buildTikTokWeeklyCaption("   "));
  });

  it("variante: mesmos slides com o CTA do TikTok no fim; falha e kill switch viram { error }", async () => {
    const base = { coverUrl: "https://k/cover.jpg", itemUrls: ["https://k/1.jpg", "https://k/2.jpg"], instagramCaption: igCaption, coverTitle: "Os principais destaques de IA da semana", scheduledAt: DUE };
    const ok = await buildWeeklyTikTokVariant({ ...base, enabled: true, generateCta: async () => "https://k/cta-tiktok.jpg" });
    assert.ok("urls" in ok);
    assert.deepEqual(ok.urls, ["https://k/cover.jpg", "https://k/1.jpg", "https://k/2.jpg", "https://k/cta-tiktok.jpg"]);
    assert.equal(ok.title, "Os principais destaques de IA da semana");
    assert.equal(ok.scheduled_at, DUE);
    const off = await buildWeeklyTikTokVariant({ ...base, enabled: false, generateCta: async () => assert.fail("não gera com o TikTok desligado") });
    assert.deepEqual(off, { error: "publishing.social.tiktok.enabled=false" });
    const err = await buildWeeklyTikTokVariant({
      ...base,
      enabled: true,
      generateCta: async () => {
        throw new Error("KV fora");
      },
    });
    assert.deepEqual(err, { error: "KV fora" });
  });

  function writeManifest(dataRoot: string, mode: "highlights" | "clicked", tiktok: unknown) {
    const p = weeklyCarouselManifestPath(dataRoot, SATURDAY, mode);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify({ urls: ["https://k/cover.jpg", "https://k/1.jpg", "https://k/cta.jpg"], tiktok }));
  }
  const variant = { urls: ["https://k/cover.jpg", "https://k/1.jpg", "https://k/cta-tiktok.jpg"], caption: "Legenda.", title: "Título", scheduled_at: DUE };
  const store = (dataRoot: string): PostEntry[] =>
    (JSON.parse(readFileSync(join(dataRoot, "weekly", SATURDAY, "06-weekly-published.json"), "utf8")) as { posts: PostEntry[] }).posts;

  it("prep: monta o post a partir da variante, no canal do vertical", () => {
    const dataRoot = tmp("tiktok-weekly-");
    writeManifest(dataRoot, "highlights", variant);
    const r = prepWeeklyTikTok(SATURDAY, ["highlights"], { dataRoot, config: CONFIG, now: NOW });
    assert.equal(r.enabled, true);
    assert.equal(r.channel_id, CONFIG.publishing.shorts.tiktok_buffer_channel_id);
    assert.deepEqual(r.posts, [{ destaque: "weekly-highlights", text: "Legenda.", title: "Título", dueAt: DUE, images: variant.urls.map((url) => ({ url })) }]);
  });

  it("prep: manifesto ausente e variante com erro → skipped com motivo e entry no store (tudo-ou-nada)", () => {
    const dataRoot = tmp("tiktok-weekly-skip-");
    writeManifest(dataRoot, "clicked", { error: "KV fora" });
    const r = prepWeeklyTikTok(SATURDAY, ["highlights", "clicked"], { dataRoot, config: CONFIG, now: NOW });
    assert.equal(r.posts.length, 0);
    assert.match(r.skipped[0].reason, /manifesto ausente/);
    assert.match(r.skipped[1].reason, /KV fora/);
    assert.deepEqual(store(dataRoot).map((p) => [p.platform, p.destaque, p.status]), [
      ["tiktok", "weekly-highlights", "skipped"],
      ["tiktok", "weekly-clicked", "skipped"],
    ]);
  });

  it("prep: retomada não reposta nem grava por cima; horário passado e >36 h não agendam", () => {
    const dataRoot = tmp("tiktok-weekly-resume-");
    writeManifest(dataRoot, "highlights", variant);
    mkdirSync(join(dataRoot, "weekly", SATURDAY), { recursive: true });
    writeFileSync(
      join(dataRoot, "weekly", SATURDAY, "06-weekly-published.json"),
      JSON.stringify({ posts: [{ platform: "tiktok", destaque: "weekly-highlights", url: null, status: "scheduled", scheduled_at: DUE, buffer_post_id: "b1" }] }),
    );
    const r = prepWeeklyTikTok(SATURDAY, ["highlights"], { dataRoot, config: CONFIG, now: NOW });
    assert.deepEqual(r.skipped, [{ destaque: "weekly-highlights", reason: "already scheduled" }]);
    assert.equal(store(dataRoot).length, 1);

    const late = prepWeeklyTikTok(SATURDAY, ["highlights"], { dataRoot: (() => { const d = tmp("tiktok-weekly-late-"); writeManifest(d, "highlights", variant); return d; })(), config: CONFIG, now: Date.parse(DUE) });
    assert.match(late.skipped[0].reason, /já passou/);
    const early = prepWeeklyTikTok(SATURDAY, ["highlights"], { dataRoot: (() => { const d = tmp("tiktok-weekly-early-"); writeManifest(d, "highlights", variant); return d; })(), config: CONFIG, now: Date.parse(DUE) - 40 * 3_600_000 });
    assert.match(early.skipped[0].reason, /^deferred_lead:/);
  });

  it("prep: kill switch desliga sem ler nada", () => {
    const r = prepWeeklyTikTok(SATURDAY, ["highlights"], {
      dataRoot: tmp("tiktok-weekly-off-"),
      config: { ...CONFIG, publishing: { ...CONFIG.publishing, social: { ...CONFIG.publishing.social, tiktok: { enabled: false } } } },
      now: NOW,
    });
    assert.equal(r.enabled, false);
    assert.equal(r.reason, "publishing.social.tiktok.enabled=false");
  });

  it("--reschedule do semanal trata o TikTok como o X: só avisa, não bloqueia", () => {
    const plan = planWeeklyReschedule(
      [{ platform: "tiktok", destaque: "weekly-highlights", url: null, status: "scheduled", scheduled_at: DUE, buffer_post_id: "b1" } as PostEntry],
      "weekly-highlights",
      new Date(NOW),
    );
    assert.ok(plan.ok);
    assert.ok(plan.ok && plan.outOfScope.some((o) => o.startsWith("tiktok")));
  });
});

describe("verify-tiktok-posts (#14859, conferência pós-envio)", () => {
  const entry: PostEntry = { platform: "tiktok", destaque: "d1", url: null, status: "scheduled", scheduled_at: "2026-12-07T18:00:00-03:00", buffer_post_id: "b1" };

  it("link público do post → published; erro → failed; 'sending' sem link → segue scheduled com nota", () => {
    const pub = reconcileTikTokPost(entry, { status: "sent", externalLink: "https://www.tiktok.com/@diar.ia.br/photo/123", sentAt: "2026-12-07T21:00:00Z" });
    assert.equal(pub.status, "published");
    assert.equal(pub.url, "https://www.tiktok.com/@diar.ia.br/photo/123");
    const fail = reconcileTikTokPost(entry, { status: "error", error: { message: "media rejected" } });
    assert.equal(fail.status, "failed");
    assert.equal(fail.failure_reason, "media rejected");
    const sending = reconcileTikTokPost(entry, { status: "sending" });
    assert.equal(sending.status, "scheduled");
    assert.match(String(sending.verification_note ?? ""), /conferir/);
    // REGRESSÃO (#573): link de PERFIL não prova publicação.
    assert.equal(reconcileTikTokPost(entry, { status: "sent", externalLink: "https://www.tiktok.com/@diar.ia.br" }).status, "scheduled");
    const q = reconcileTikTokPost(entry, { queryError: "Post not found" });
    assert.equal(q.status, "scheduled");
    assert.match(String(q.verification_note ?? ""), /Post not found/);
  });

  it("só consulta entries do TikTok em scheduled com id da Buffer", async () => {
    const asked: string[] = [];
    const { updated, changes } = await verifyTikTokPublished(
      {
        posts: [
          entry,
          { ...entry, destaque: "d2", buffer_post_id: undefined },
          { ...entry, destaque: "d3", status: "published", url: "https://www.tiktok.com/@diar.ia.br/photo/9" },
          { ...entry, platform: "twitter", destaque: "d1" },
        ],
      },
      "token",
      async (id) => {
        asked.push(id);
        return { status: "sent", externalLink: "https://www.tiktok.com/@diar.ia.br/photo/1" };
      },
    );
    assert.deepEqual(asked, ["b1"]);
    assert.equal(changes, 1);
    assert.equal(updated.posts[0].status, "published");
    assert.equal(updated.posts[1].status, "scheduled");
  });
});
