/**
 * test/serie-vertical-x-profile-15519.test.ts (#15519)
 *
 * Decisão do editor (13/12/2026): o X dos verticais com versão por rede é o
 * @vjpixel (3º canal da Buffer, destino `x_profile`) e o TikTok entra pela
 * Buffer. O canal sai de `list_channels` (handle); sem ele, a skill PARA com
 * erro explícito (nada de Chrome). `x_profile` só entra com `--only` (o
 * vertical diário não o inclui). Sem rede e sem disco.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSeriePreset, parseVerticalDefaults } from "../scripts/lib/diaria/serie-vertical.ts";
import { knownDestinationIds, listShortDestinations, loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { buildMarkEntry, parseMarkArg } from "../scripts/publish-shorts/run-checks.ts";
import { applyCorteCaptions, corteCaptionProblem } from "../scripts/lib/diaria/short-corte.ts";
import { planScheduledUpdates } from "../scripts/lib/diaria/short-scheduled-update.ts";
import type { ShortPublishedEntry } from "../scripts/lib/diaria/short-video.ts";
import { parseDestaques } from "../scripts/extract-destaques.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));

const REVIEWED = `DESTAQUE 1 | SEGURANÇA

[Titulo do destaque](https://alignment.openai.com/x)

Um modelo gastou o saldo de terceiros. O caso foi descoberto depois.

Por que isso importa: porque sim.
`;

function plan(only?: string[], shorts: Record<string, unknown> = {}, publicVideo: unknown = { ready: true }) {
  return planShortsPublish({
    aammdd: "261215",
    reviewedMd: REVIEWED,
    config: {
      publishing: {
        shorts: {
          facebook_pages: [], instagram: false, linkedin_profile: false, linkedin_page_repost: false, threads_profile: false,
          x: true, x_profile: true, tiktok: false, facebook_profile: false,
          schedule: { rotation_times: ["12:00"], rotation_start: "2026-10-22", rotation_end: "2026-11-04", default_time: "12:00" },
          ...shorts,
        },
      },
    },
    pages: [],
    instagramReady: false,
    linkedinPersonal: { ready: false } as const,
    threadsPersonal: { ready: false } as const,
    publicVideo,
    published: { aammdd: "261215", entries: [] },
    video: { path: "v.mp4", exists: true, sizeBytes: 10 },
    editionUrl: "https://diar.ia.br/p/x",
    now: new Date("2026-12-14T03:00:00Z"),
    ...(only ? { only } : {}),
    horizontalVideo: { recordTitle: null, noVideo: true, url: null, ctaVertical: false },
  } as unknown as Parameters<typeof planShortsPublish>[0]);
}

describe("#15519 destinos padrão", () => {
  it("vertical_por_rede e as séries trazem x, x_profile e tiktok", () => {
    const cfg = parseVerticalDefaults(CONFIG);
    for (const d of ["x", "x_profile", "tiktok"]) assert.ok(cfg.destinos.includes(d), d);
    for (const slug of Object.keys(CONFIG.publishing.series).filter((k) => !k.endsWith("_note"))) {
      const p = parseSeriePreset(CONFIG, slug);
      assert.ok(p.destinos.includes("x_profile") && p.destinos.includes("tiktok"), slug);
    }
  });

  it("todo destino padrão é conhecido do publish-shorts", () => {
    const known = knownDestinationIds(loadShortsConfig(CONFIG));
    assert.deepEqual(parseVerticalDefaults(CONFIG).destinos.filter((d) => !known.has(d)), []);
  });

  it("x_profile liga por config e o handle default é vjpixel", () => {
    const on = loadShortsConfig(CONFIG);
    assert.equal(on.xProfile, true);
    assert.equal(on.xProfileHandle, "vjpixel");
    const off = loadShortsConfig({ publishing: { shorts: { ...CONFIG.publishing.shorts, x_profile: false } } });
    assert.ok(!listShortDestinations(off).some((d) => d.id === "x_profile"));
  });

  it("handle inválido falha explícito", () => {
    assert.throws(() => loadShortsConfig({ publishing: { shorts: { ...CONFIG.publishing.shorts, x_profile_handle: "@com espaço" } } }), /x_profile_handle/);
  });
});

describe("#15519 plano", () => {
  it("sem --only o vertical diário NÃO inclui o x_profile", () => {
    const p = plan();
    assert.ok(p.items.some((i) => i.destination === "x"));
    assert.ok(!p.items.some((i) => i.destination === "x_profile"));
  });

  it("com --only x_profile sai um item buffer para o handle, mandando parar se o canal não existir", () => {
    const p = plan(["x_profile"]);
    const item = p.items.find((i) => i.destination === "x_profile") as { action: string; channelHandle?: string; detail: string };
    assert.equal(item.action, "buffer");
    assert.equal(item.channelHandle, "vjpixel");
    assert.match(item.detail, /list_channels/);
    assert.match(item.detail, /PARE com erro explícito/);
    assert.match(item.detail, /nunca Chrome/);
    assert.match(item.detail, /--mark x_profile=buffer:/);
  });

  it("sem URL pública do vídeo o x_profile pula com motivo (não some em silêncio)", () => {
    const p = plan(["x_profile"], {}, { ready: false, reason: "R2 fora" });
    const item = p.items.find((i) => i.destination === "x_profile") as { action: string; detail: string };
    assert.equal(item.action, "skip_missing_credentials");
    assert.match(item.detail, /R2 fora/);
  });
});

describe("#15519 --mark e legenda", () => {
  it("x_profile=buffer:ID vira scheduled", () => {
    const m = parseMarkArg("x_profile=buffer:6b1e1dc0cc218f1d97829f9d");
    assert.equal(m.destination, "x_profile");
    const r = buildMarkEntry(m, "2026-12-15T15:00:00.000Z", "2026-12-14T10:00:00.000Z");
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.entry.destination, "x_profile");
      assert.equal(r.entry.status, "scheduled");
    }
  });

  it("a legenda do x_profile respeita 280 ponderados, como o x", () => {
    assert.equal(corteCaptionProblem("x_profile", "curto https://diar.ia.br/x"), null);
    assert.match(corteCaptionProblem("x_profile", "a".repeat(300))!, /passou de 280/);
  });
});

// P2 do review do PR #15601: o --update-scheduled não pode sobrescrever a legenda
// da série/corte no x_profile. update-scheduled.ts aplica planScheduledUpdates e
// depois applyCorteCaptions; o teste reproduz essa composição.
describe("#15519 --update-scheduled do x_profile", () => {
  const entries: ShortPublishedEntry[] = [
    { destination: "x_profile", status: "scheduled", id: "buffer:bxp1", scheduled_at: "2026-12-15T15:00:00.000Z", at: "t" },
  ];
  const now = new Date("2026-12-14T10:00:00.000Z");
  const d1 = parseDestaques(REVIEWED).find((d) => d.n === 1)!;
  const known = knownDestinationIds(loadShortsConfig(CONFIG));

  it("mantém a legenda própria do corte (captions.x_profile), não volta ao texto do vertical diário", () => {
    const items = applyCorteCaptions(planScheduledUpdates({ entries, d1, now, coverPresent: false, known }), { x_profile: "Legenda da série" }, known);
    const item = items[0] as { action: string; text: string; bufferId: string };
    assert.equal(item.action, "buffer_edit");
    assert.equal(item.bufferId, "bxp1");
    assert.equal(item.text, "Legenda da série");
  });

  it("sem legenda própria, o texto da troca é o mesmo que o publish agendou", () => {
    const published = plan(["x_profile"]).items.find((i) => i.destination === "x_profile") as { caption: string };
    const items = planScheduledUpdates({ entries, d1, now, coverPresent: false, known, horizontalLink: null });
    assert.equal((items[0] as { text: string }).text, published.caption);
  });
});
