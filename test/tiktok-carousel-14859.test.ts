/**
 * tiktok-carousel-14859.test.ts (#14859)
 *
 * Carrossel diário no TikTok pela Buffer: prep determinístico + registro.
 * Nenhuma API é chamada — o `create_post` é do orchestrator (MCP), fora do
 * escopo destes scripts. Cobre os 4 critérios de regressão do dispatch:
 * slide ausente → pula com motivo; retomada não reposta; quebras de linha na
 * legenda; `--skip tiktok`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { prepTikTokPosts } from "../scripts/prep-tiktok-posts.ts";
import { buildTikTokEntry } from "../scripts/append-tiktok-published.ts";
import { computeScheduledAt } from "../scripts/compute-social-schedule.ts";
import { parseSkipFlag, tiktokPublishEnabled, autoApproveConsent } from "../scripts/lib/publish-consent.ts";
import {
  buildTikTokCarouselCaption,
  buildTikTokTitle,
  classifyTikTokBufferPost,
  TIKTOK_BLOCK_SEPARATOR,
  TIKTOK_CAROUSEL_CTA_LINE,
} from "../scripts/lib/tiktok-carousel.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"));
process.env.DIARIA_QUIET_SCHEDULE_LOG = "1";

const EDITION = "270115";
// Véspera da edição, 20:00 BRT: D3 (21:00 do dia 15) fica a 25 h.
const NOW = Date.parse("2027-01-14T20:00:00-03:00");

const SOCIAL_MD = `# Social

## d1
Primeira linha do gancho do D1
Segunda linha, ainda no mesmo bloco.

Parágrafo final com o **porquê**. Edição completa no link da bio.

#ia #tecnologia

## d1-cards
card 1

## d2
Texto do D2.

## d3
Texto do D3.
`;

function slides(d: string): Record<string, { url: string }> {
  const out: Record<string, { url: string }> = { [`${d}_4x5`]: { url: `https://img.example/${d}_4x5.jpg` } };
  for (const s of ["p1", "p2", "p3", "cta"]) out[`${d}_carousel_${s}`] = { url: `https://img.example/${d}_${s}.jpg` };
  return out;
}

function makeEdition(images: Record<string, { url: string }>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "tiktok-14859-")), EDITION);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "03-social.md"), SOCIAL_MD, "utf8");
  writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");
  return dir;
}

const ALL = { ...slides("d1"), ...slides("d2"), ...slides("d3") };

describe("prepTikTokPosts (#14859)", () => {
  it("monta D1/D2/D3 com os 5 slides, canal da Buffer do vertical e dueAt da grade compartilhada", () => {
    const dir = makeEdition(ALL);
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.equal(r.enabled, true);
    assert.equal(r.channel_id, CONFIG.publishing.shorts.tiktok_buffer_channel_id);
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d1", "d2", "d3"]);
    const d1 = r.posts[0];
    assert.deepEqual(d1.images.map((i) => i.url), ["d1_4x5", "d1_p1", "d1_p2", "d1_p3", "d1_cta"].map((k) => `https://img.example/${k}.jpg`));
    for (const p of r.posts) {
      assert.equal(p.dueAt, computeScheduledAt({ config: CONFIG, editionDate: EDITION, destaque: p.destaque as "d1", platform: "instagram", now: NOW }));
    }
    assert.ok(!/link (da|na) bio/i.test(d1.text), "nunca 'link da bio' no TikTok (#13709)");
    assert.ok(d1.text.includes(TIKTOK_CAROUSEL_CTA_LINE));
    assert.ok(!d1.text.includes("**"));
  });

  it("slide ausente → pula o destaque com motivo e grava entry skipped, sem fallback de imagem única", () => {
    const images = { ...ALL };
    delete (images as Record<string, unknown>).d2_carousel_p3;
    const dir = makeEdition(images);
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d1", "d3"]);
    const s = r.skipped.find((x) => x.destaque === "d2");
    assert.ok(s && s.reason.includes("d2_carousel_p3"), JSON.stringify(r.skipped));
    const store = JSON.parse(readFileSync(join(dir, "_internal", "06-social-published.json"), "utf8"));
    const entry = store.posts.find((p: { platform: string; destaque: string }) => p.platform === "tiktok" && p.destaque === "d2");
    assert.equal(entry.status, "skipped");
    assert.match(entry.reason, /sem fallback de imagem única/);
  });

  it("retomada: destaque já agendado não volta para posts (não reposta)", () => {
    const dir = makeEdition(ALL);
    writeFileSync(
      join(dir, "_internal", "06-social-published.json"),
      JSON.stringify({ posts: [{ platform: "tiktok", destaque: "d1", url: null, status: "scheduled", scheduled_at: "x", buffer_post_id: "abc" }] }),
    );
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d2", "d3"]);
    assert.deepEqual(r.skipped, [{ destaque: "d1", reason: "already scheduled" }]);
    // entry skipped anterior (slide faltava) é retentada
    const dir2 = makeEdition(ALL);
    writeFileSync(
      join(dir2, "_internal", "06-social-published.json"),
      JSON.stringify({ posts: [{ platform: "tiktok", destaque: "d1", url: null, status: "skipped", scheduled_at: null, reason: "x" }] }),
    );
    assert.deepEqual(prepTikTokPosts(dir2, { now: NOW, config: CONFIG }).posts.map((p) => p.destaque), ["d1", "d2", "d3"]);
  });

  it("--skip tiktok no consent desliga o canal; consent antigo sem a chave = auto", () => {
    const consent = parseSkipFlag("tiktok");
    assert.ok(consent);
    assert.equal(consent.tiktok, "manual");
    assert.equal(consent.twitter, "auto");
    const dir = makeEdition(ALL);
    writeFileSync(join(dir, "_internal", "05-publish-consent.json"), JSON.stringify(consent));
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.equal(r.enabled, false);
    assert.match(r.reason ?? "", /--skip tiktok/);
    assert.equal(r.posts.length, 0);

    const legacy = { ...autoApproveConsent() } as Record<string, unknown>;
    delete legacy.tiktok;
    assert.equal(tiktokPublishEnabled(legacy as never), true);
  });

  it("publishing.social.tiktok.enabled=false desliga", () => {
    const cfg = structuredClone(CONFIG);
    cfg.publishing.social.tiktok = { enabled: false };
    const r = prepTikTokPosts(makeEdition(ALL), { now: NOW, config: cfg });
    assert.equal(r.enabled, false);
  });

  it("fila do plano free: post a mais de 36 h do dispatch é pulado sem gravar", () => {
    const early = Date.parse("2027-01-12T12:00:00-03:00");
    const r = prepTikTokPosts(makeEdition(ALL), { now: early, config: CONFIG });
    assert.equal(r.posts.length, 0);
    assert.ok(r.skipped.every((s) => /fila do plano free/.test(s.reason)));
  });
});

describe("legenda do TikTok (#14859, quebras de linha)", () => {
  it("preserva as quebras: linha em branco entre blocos, \\n entre linhas, sem espaço no fim de linha", () => {
    const block = SOCIAL_MD.split("## d1\n")[1].split("\n## d1-cards")[0];
    const cap = buildTikTokCarouselCaption(block);
    const blocks = cap.split(TIKTOK_BLOCK_SEPARATOR);
    assert.equal(blocks.length, 4, cap);
    assert.equal(blocks[0], "Primeira linha do gancho do D1.\nSegunda linha, ainda no mesmo bloco.");
    assert.equal(blocks[1], "Parágrafo final com o porquê. Edição completa em diar.ia.br.");
    assert.equal(blocks[2], TIKTOK_CAROUSEL_CTA_LINE);
    assert.equal(blocks[3], "#ia #tecnologia");
    assert.ok(!/ \n/.test(cap), "nenhum espaço antes de quebra");
    // se o TikTok descartar as quebras, a legenda segue legível como prosa
    assert.ok(!/[^.!?:;)\s]\n/.test(cap.replace(/#[^\n]*/g, "")), "toda linha de texto termina pontuada");
  });

  it("legenda acima de 2.200 caracteres lança em vez de cortar", () => {
    assert.throws(() => buildTikTokCarouselCaption("a ".repeat(1200)), /teto do TikTok/);
  });

  it("título ≤ 90 caracteres, sem markdown", () => {
    assert.equal(buildTikTokTitle("**Curto**"), "Curto");
    const long = buildTikTokTitle("palavra ".repeat(30));
    assert.ok(Array.from(long).length <= 90);
    assert.ok(long.endsWith("…"));
  });
});

describe("estado do post e registro (#14859, #573)", () => {
  it("status 'sending' da Buffer sem link público nunca vira published", () => {
    assert.equal(classifyTikTokBufferPost({ status: "sending" }).status, "scheduled");
    assert.equal(classifyTikTokBufferPost({ status: "sent" }).status, "scheduled");
    assert.deepEqual(classifyTikTokBufferPost({ status: "sending", externalLink: "https://www.tiktok.com/@diar.ia.br/photo/1" }), {
      status: "published",
      url: "https://www.tiktok.com/@diar.ia.br/photo/1",
    });
    assert.equal(classifyTikTokBufferPost({ status: "error", error: "boom" }).status, "failed");
  });

  it("append recusa published sem link do TikTok e scheduled sem id da Buffer", () => {
    assert.equal(buildTikTokEntry({ destaque: "d1", status: "published" }).ok, false);
    assert.equal(buildTikTokEntry({ destaque: "d1", status: "published", url: "https://www.tiktok.com/pending" }).ok, false);
    assert.equal(buildTikTokEntry({ destaque: "d1", status: "scheduled" }).ok, false);
    const ok = buildTikTokEntry({ destaque: "d1", status: "scheduled", "buffer-post-id": "6b14", "scheduled-at": "2027-01-15T18:00:00-03:00" });
    assert.ok(ok.ok);
    assert.equal(ok.entry.platform, "tiktok");
    assert.equal(ok.entry.buffer_post_id, "6b14");
  });
});
