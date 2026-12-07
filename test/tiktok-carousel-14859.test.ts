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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { prepTikTokPosts } from "../scripts/prep-tiktok-posts.ts";
import { buildTikTokEntry } from "../scripts/append-tiktok-published.ts";
import { computeScheduledAt } from "../scripts/compute-social-schedule.ts";
import { parseSkipFlag, parseEditorResponse, tiktokPublishEnabled, autoApproveConsent, hasAnyAutoChannel } from "../scripts/lib/publish-consent.ts";
import { analyzePrevSocial } from "../scripts/lib/prev-social-status.ts";
import { clearTikTokDueAtsFromVertical, tiktokVerticalTime } from "../scripts/lib/diaria/vertical-social-clearance.ts";
import { writeUseMelhorPostState } from "../scripts/lib/use-melhor-post.ts";
import { readUseMelhorCarouselStamp } from "../scripts/lib/use-melhor-carousel.ts";
import { genCarouselCards } from "../scripts/gen-carousel-cards.ts";
import type { PostEntry } from "../scripts/lib/social-published-store.ts";
import {
  buildTikTokCarouselCaption,
  buildTikTokTitle,
  classifyTikTokBufferPost,
  ensureTerminalPunctuation,
  isTikTokPostUrl,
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

// #14859 (decisão do editor de 06/12): o TikTok usa o CTA próprio ("Assine em diar.ia.br"), um por edição.
const TIKTOK_CTA = { carousel_cta_tiktok: { url: "https://img.example/cta_tiktok.jpg" } };
const ALL = { ...slides("d1"), ...slides("d2"), ...slides("d3"), ...TIKTOK_CTA };

function readStore(dir: string): PostEntry[] {
  return (JSON.parse(readFileSync(join(dir, "_internal", "06-social-published.json"), "utf8")) as { posts: PostEntry[] }).posts;
}

describe("prepTikTokPosts (#14859)", () => {
  it("monta D1/D2/D3 com os 5 slides, canal da Buffer do vertical e dueAt da grade compartilhada", () => {
    const dir = makeEdition(ALL);
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.equal(r.enabled, true);
    assert.equal(r.channel_id, CONFIG.publishing.shorts.tiktok_buffer_channel_id);
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d1", "d2", "d3"]);
    const d1 = r.posts[0];
    assert.deepEqual(d1.images.map((i) => i.url), ["d1_4x5", "d1_p1", "d1_p2", "d1_p3", "cta_tiktok"].map((k) => `https://img.example/${k}.jpg`));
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

  it("--skip tiktok no consent desliga o canal; consent antigo sem a chave e origem auto = auto", () => {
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
    // só o TikTok auto (chave ausente) ainda é canal auto (#14859, item 12 do review)
    const onlyTiktok = { ...parseSkipFlag("newsletter,linkedin,facebook,instagram,threads,twitter,brevo")! } as Record<string, unknown>;
    delete onlyTiktok.tiktok;
    assert.equal(hasAnyAutoChannel(onlyTiktok as never), true);
  });

  it("REGRESSÃO #14898: consent antigo de resposta numérica (editor_response_1_3) sem a chave tiktok NÃO agenda", () => {
    const legacy = { ...parseEditorResponse("1,3")! } as Record<string, unknown>;
    delete legacy.tiktok;
    const dir = makeEdition(ALL);
    writeFileSync(join(dir, "_internal", "05-publish-consent.json"), JSON.stringify(legacy));
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.equal(r.enabled, false);
    assert.match(r.reason ?? "", /sem a chave tiktok \(source=editor_response_1_3/);
    assert.equal(r.posts.length, 0);
    // o mesmo consent antigo vindo de `all` segue ligando
    const all = { ...parseEditorResponse("all")! } as Record<string, unknown>;
    delete all.tiktok;
    const dir2 = makeEdition(ALL);
    writeFileSync(join(dir2, "_internal", "05-publish-consent.json"), JSON.stringify(all));
    assert.equal(prepTikTokPosts(dir2, { now: NOW, config: CONFIG }).enabled, true);
  });

  it("publishing.social.tiktok.enabled=false desliga", () => {
    const cfg = structuredClone(CONFIG);
    cfg.publishing.social.tiktok = { enabled: false };
    const r = prepTikTokPosts(makeEdition(ALL), { now: NOW, config: cfg });
    assert.equal(r.enabled, false);
  });

  it("fila do plano free: post a mais de 36 h é ADIADO com entry deferred_lead no store e WARN no run-log", () => {
    const early = Date.parse("2027-01-12T12:00:00-03:00");
    const dir = makeEdition(ALL);
    const logRoot = mkdtempSync(join(tmpdir(), "tiktok-14859-log-"));
    const r = prepTikTokPosts(dir, { now: early, config: CONFIG, logRoot });
    assert.equal(r.posts.length, 0);
    assert.equal(r.skipped.length, 3);
    assert.ok(r.skipped.every((s) => /^deferred_lead: .*fila de 10 posts\/canal.*rode de novo depois de /.test(s.reason)), JSON.stringify(r.skipped));
    const store = readStore(dir);
    assert.deepEqual(store.filter((p) => p.platform === "tiktok").map((p) => [p.destaque, p.status]), [["d1", "skipped"], ["d2", "skipped"], ["d3", "skipped"]]);
    const log = readFileSync(join(logRoot, "data", "run-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(log.length, 3);
    assert.ok(log.every((e) => e.level === "warn" && e.agent === "prep-tiktok-posts"));
    // a retomada refaz o adiado: `skipped` não está em RESUME_SKIP_STATUSES
    assert.deepEqual(prepTikTokPosts(dir, { now: NOW, config: CONFIG, logRoot }).posts.map((p) => p.destaque), ["d1", "d2", "d3"]);
  });

  it("REGRESSÃO caso misto: Etapa 5 às 08:00 BRT da véspera → D1/D2 em posts, D3 (37 h) adiado e registrado", () => {
    const morning = Date.parse("2027-01-14T08:00:00-03:00");
    const dir = makeEdition(ALL);
    const logRoot = mkdtempSync(join(tmpdir(), "tiktok-14859-log-"));
    const r = prepTikTokPosts(dir, { now: morning, config: CONFIG, logRoot });
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d1", "d2"]);
    assert.equal(r.skipped.length, 1);
    assert.equal(r.skipped[0].destaque, "d3");
    // dueAt 21:00 BRT do dia 15 − 36 h = 09:00 BRT do dia 14 (12:00 UTC)
    assert.match(r.skipped[0].reason, /rode de novo depois de 2027-01-14T12:00:00\.000Z/);
    const d3 = readStore(dir).find((p) => p.platform === "tiktok" && p.destaque === "d3");
    assert.equal(d3?.status, "skipped");
    assert.match(String(d3?.reason), /^deferred_lead: /);
  });

  it("REGRESSÃO #14897: D3 adiado (deferred_lead) e nunca reexecutado vira achado do check 0l a partir do horário de reexecução", () => {
    const morning = Date.parse("2027-01-14T08:00:00-03:00");
    const dir = makeEdition(ALL);
    const logRoot = mkdtempSync(join(tmpdir(), "tiktok-14897-log-"));
    prepTikTokPosts(dir, { now: morning, config: CONFIG, logRoot });
    const store = readStore(dir);
    // antes do "rode de novo depois de" (09:00 BRT do dia 14) ainda não dava para refazer: sem achado
    assert.deepEqual(analyzePrevSocial(store, new Date("2027-01-14T08:30:00-03:00")).findings, []);
    // Stage 0 seguinte roda ANTES do dueAt (21:00 BRT do dia 15): já acusa, ainda dá para rodar o prep
    assert.deepEqual(
      analyzePrevSocial(store, new Date("2027-01-15T20:00:00-03:00")).findings.map((f) => [f.platform, f.destaque, f.reason]),
      [["tiktok", "d3", "deferred-pending-rerun"]],
    );
    // depois do dueAt, a entry ainda `skipped` é acusada como post que não saiu
    const after = analyzePrevSocial(store, new Date("2027-01-16T08:00:00-03:00"));
    assert.deepEqual(
      after.findings.map((f) => [f.platform, f.destaque, f.reason]),
      [["tiktok", "d3", "deferred-never-rerun"]],
    );
    assert.equal(Date.parse(String(after.findings[0].scheduled_at)), Date.parse("2027-01-15T21:00:00-03:00"));
  });

  it("REGRESSÃO --no-skip-existing: skip do prep nunca sobrescreve entry scheduled (mantém buffer_post_id)", () => {
    const dir = makeEdition(ALL);
    writeFileSync(
      join(dir, "_internal", "06-social-published.json"),
      JSON.stringify({ posts: [{ platform: "tiktok", destaque: "d2", url: null, status: "scheduled", scheduled_at: "2027-01-15T14:00:00-03:00", buffer_post_id: "keep-me" }] }),
    );
    const images = { ...ALL };
    delete (images as Record<string, unknown>).d2_carousel_p1;
    writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG, skipExisting: false });
    assert.ok(r.skipped.some((s) => s.destaque === "d2" && /d2_carousel_p1/.test(s.reason)));
    const d2 = readStore(dir).find((p) => p.platform === "tiktok" && p.destaque === "d2");
    assert.equal(d2?.status, "scheduled");
    assert.equal(d2?.buffer_post_id, "keep-me");
  });

  it("retomada: send_unknown não é repostado (exige conferência na Buffer antes)", () => {
    const dir = makeEdition(ALL);
    writeFileSync(
      join(dir, "_internal", "06-social-published.json"),
      JSON.stringify({ posts: [{ platform: "tiktok", destaque: "d1", url: null, status: "send_unknown", scheduled_at: null, reason: "timeout" }] }),
    );
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.deepEqual(r.posts.map((p) => p.destaque), ["d2", "d3"]);
    assert.deepEqual(r.skipped, [{ destaque: "d1", reason: "already send_unknown" }]);
  });

  it("REGRESSÃO: schedule_error grava failed com reason (igual ao X), não skipped", () => {
    const cfg = structuredClone(CONFIG);
    cfg.publishing.social.fallback_schedule.d3_time = "xx";
    const dir = makeEdition(ALL);
    const r = prepTikTokPosts(dir, { now: NOW, config: cfg });
    assert.ok(!r.posts.some((p) => p.destaque === "d3"));
    const d3 = readStore(dir).find((p) => p.platform === "tiktok" && p.destaque === "d3");
    assert.equal(d3?.status, "failed");
    assert.match(String(d3?.reason), /^schedule_error: /);
  });

  it("06-public-images.json corrompido: motivo diz ilegível com a mensagem do parse, não 'slides faltando'", () => {
    const dir = makeEdition(ALL);
    writeFileSync(join(dir, "06-public-images.json"), "{ nope", "utf8");
    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.equal(r.posts.length, 0);
    for (const s of r.skipped) {
      assert.match(s.reason, /06-public-images\.json ilegível \(.+\)/, s.reason);
      assert.ok(!/faltam/.test(s.reason));
    }
    const dir2 = makeEdition(ALL);
    rmSync(join(dir2, "06-public-images.json"));
    assert.ok(prepTikTokPosts(dir2, { now: NOW, config: CONFIG }).skipped.every((s) => /ausente — rode upload-images-public/.test(s.reason)));
  });

  it("REGRESSÃO vertical no TikTok: D2 não cai a menos de 2 h do vertical; as outras redes não mudam", () => {
    const cfg = structuredClone(CONFIG);
    // Só o TikTok recebe o vertical: as 5 redes do Stage 5 não disputam conta com ele.
    cfg.publishing.shorts.instagram = false;
    cfg.publishing.shorts.x = false;
    cfg.publishing.shorts.facebook_pages = [];
    assert.equal(tiktokVerticalTime(cfg, EDITION), "12:00");
    const ig = computeScheduledAt({ config: cfg, editionDate: EDITION, destaque: "d2", platform: "instagram", now: NOW });
    assert.equal(ig, "2027-01-15T12:00:00-03:00", "grade das outras redes intacta");
    const r = prepTikTokPosts(makeEdition(ALL), { now: NOW, config: cfg });
    const d2 = r.posts.find((p) => p.destaque === "d2");
    assert.ok(d2);
    const gap = Math.abs(Date.parse(d2.dueAt) - Date.parse("2027-01-15T12:00:00-03:00")) / 60_000;
    assert.ok(gap >= 120, `D2 do TikTok a ${gap} min do vertical (${d2.dueAt})`);
    assert.ok(r.notes?.some((n) => n.includes("tiktok/d2")), JSON.stringify(r.notes));
    // os posts do TikTok ficam a ≥ 2 h uns dos outros e do vertical
    const mins = [...r.posts.map((p) => Date.parse(p.dueAt)), Date.parse("2027-01-15T12:00:00-03:00")].sort((a, b) => a - b);
    for (let i = 1; i < mins.length; i++) assert.ok(mins[i] - mins[i - 1] >= 120 * 60_000);
  });
});

describe("clearTikTokDueAtsFromVertical (#14859)", () => {
  it("post longe do vertical fica; post colado desvia pro horário livre mais perto (empate: o mais cedo)", () => {
    const out = clearTikTokDueAtsFromVertical(
      [
        { destaque: "d2", dueAt: "2027-01-15T12:00:00-03:00" },
        { destaque: "d1", dueAt: "2027-01-15T18:00:00-03:00" },
      ],
      "12:00",
      "2027-01-15",
      { now: NOW },
    );
    assert.equal(out[1].shifted, false);
    assert.equal(out[0].shifted, true);
    assert.equal(out[0].dueAt, "2027-01-15T10:00:00-03:00");
    assert.equal(out[0].original, "2027-01-15T12:00:00-03:00");
  });

  it("sem vertical no TikTok ou post de outro dia: nada muda", () => {
    const p = [{ destaque: "d2", dueAt: "2027-01-15T12:00:00-03:00" }];
    assert.equal(clearTikTokDueAtsFromVertical(p, null, "2027-01-15")[0].shifted, false);
    assert.equal(clearTikTokDueAtsFromVertical(p, "12:00", "2027-01-16", { now: NOW })[0].shifted, false);
  });
});

describe("4º post (Use Melhor) no TikTok (#14859)", () => {
  const URL = "https://www.jotform.com/ai/what-is-a-custom-gpt/";
  const UM_TITLE = "O que é um GPT personalizado";
  const ITEM = { url: URL, title: UM_TITLE, summary: "", score: 45 };
  const P = (x: string) => `${x} **Trecho em negrito.** Fim do parágrafo.`;
  const D = [P("Primeiro."), P("Segundo."), P("Terceiro."), "#IA"].join("\n\n");
  const UM = [P("GPT personalizado em três passos."), P("Abra o editor."), "#IA"].join("\n\n");
  const SOCIAL = ["# Social", "", "## d1", "", D, "", "## d2", "", D, "", "## d3", "", D, "", "## um", "", UM, "", "# Curto", "", "## d1", "", "x", ""].join("\n");

  it("caminho `um`: carrossel do carimbo, legenda do `## um` sem repetir o título (que vai no title)", async () => {
    const dir = join(mkdtempSync(join(tmpdir(), "tiktok-14859-um-")), EDITION);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify({ use_melhor: [ITEM] }));
    writeFileSync(join(dir, "02-reviewed.md"), `**USE MELHOR**\n\n**[${UM_TITLE}](${URL})**\nDescrição. (5 min)\n`);
    writeUseMelhorPostState(dir, { enabled: true, time: "09:00", item: ITEM, generated_at: "x" });
    writeFileSync(join(dir, "03-social.md"), SOCIAL);
    await genCarouselCards(dir, {
      render: (async (_t: string, outPaths: Record<string, string>) => {
        for (const p of Object.values(outPaths)) writeFileSync(p, "x");
        return outPaths;
      }) as never,
      useMelhorConfig: { enabled: true, time: "09:00" },
      renderUseMelhor: async (d, sl) => {
        for (const x of sl) writeFileSync(join(d, `04-um-carousel-${x.slot}-4x5.jpg`), "x");
        return [];
      },
    });
    const slots = readUseMelhorCarouselStamp(dir)?.slots ?? [];
    assert.ok(slots.length >= 3, JSON.stringify(slots));
    const images: Record<string, { url: string }> = { ...ALL };
    for (const slot of slots) images[`um_carousel_${slot}`] = { url: `https://img.example/um_${slot}.jpg` };
    writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");

    const r = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    const um = r.posts.find((p) => p.destaque === "um");
    assert.ok(um, JSON.stringify({ skipped: r.skipped, use_melhor: r.use_melhor }));
    assert.equal(r.use_melhor?.status, "ready");
    assert.deepEqual(um.images.map((i) => i.url), slots.map((s) => `https://img.example/um_${s}.jpg`));
    assert.equal(um.title, buildTikTokTitle(UM_TITLE));
    assert.ok(!um.text.includes(UM_TITLE), "título só no title do TikTok, não repetido na legenda");
    assert.ok(um.text.startsWith("GPT personalizado em três passos."), um.text);
    assert.ok(!um.text.includes("**"));

    // carrossel incompleto do `um` → pula com motivo, sem fallback de imagem única
    delete images[`um_carousel_${slots[1]}`];
    writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images }), "utf8");
    const r2 = prepTikTokPosts(dir, { now: NOW, config: CONFIG });
    assert.ok(!r2.posts.some((p) => p.destaque === "um"));
    assert.equal(r2.use_melhor?.status, "skip");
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

  it("REGRESSÃO: linha que termina em hashtag, URL ou emoji não ganha ponto", () => {
    assert.equal(ensureTerminalPunctuation("Veja mais #ia"), "Veja mais #ia");
    assert.equal(ensureTerminalPunctuation("Leia em https://diar.ia.br/p/x"), "Leia em https://diar.ia.br/p/x");
    assert.equal(ensureTerminalPunctuation("Leia em www.diar.ia.br"), "Leia em www.diar.ia.br");
    assert.equal(ensureTerminalPunctuation("Bom dia 🚀"), "Bom dia 🚀");
    assert.equal(ensureTerminalPunctuation("Bom dia 👍🏽"), "Bom dia 👍🏽");
    assert.equal(ensureTerminalPunctuation("Bom dia ❤️"), "Bom dia ❤️");
    assert.equal(ensureTerminalPunctuation("Texto comum"), "Texto comum.");
    assert.equal(ensureTerminalPunctuation("Versão 2"), "Versão 2.");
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

  it("REGRESSÃO: link de PERFIL do TikTok não prova publicação; post e link curto sim", () => {
    assert.equal(classifyTikTokBufferPost({ status: "sent", externalLink: "https://www.tiktok.com/@diar.ia.br" }).status, "scheduled");
    assert.equal(isTikTokPostUrl("https://www.tiktok.com/@diar.ia.br"), false);
    assert.equal(isTikTokPostUrl("https://www.tiktok.com/@diar.ia.br/"), false);
    assert.equal(isTikTokPostUrl("https://www.tiktok.com/"), false);
    assert.equal(isTikTokPostUrl("https://www.tiktok.com/@diar.ia.br/video/7350000000000000000"), true);
    assert.equal(isTikTokPostUrl("https://www.tiktok.com/@diar.ia.br/photo/7350000000000000000?lang=pt"), true);
    assert.equal(isTikTokPostUrl("https://vm.tiktok.com/ZMabc123/"), true);
    assert.equal(buildTikTokEntry({ destaque: "d1", status: "published", url: "https://www.tiktok.com/@diar.ia.br" }).ok, false);
  });

  it("send_unknown: aceito com --reason (envio ambíguo), recusado sem", () => {
    assert.equal(buildTikTokEntry({ destaque: "d1", status: "send_unknown" }).ok, false);
    const r = buildTikTokEntry({ destaque: "d1", status: "send_unknown", reason: "timeout do MCP" });
    assert.ok(r.ok);
    assert.equal(r.entry.status, "send_unknown");
    assert.equal(r.entry.reason, "timeout do MCP");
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
