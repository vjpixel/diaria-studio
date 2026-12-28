/**
 * test/publish-shorts-corte-overrides-15224.test.ts (#15224)
 *
 * Série "IA em 1 minuto #1" (10/12/2026): o editor tinha legenda própria por
 * rede (link da aula no LinkedIn, Facebook e Threads; "Comenta AULA" no
 * Instagram) e precisava do Reels com a @vjpixel autora e a @diar.ia.br em
 * collab. A rota `--corte` só aceitava a legenda montada com título + gancho e
 * a autora da config global. Estes testes travam a legenda própria por destino
 * e a autora/collabs por corte, gravadas no `corte.json`. Sem rede.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planShortsPublish } from "../scripts/publish-shorts/plan.ts";
import { corteRequireAuthArgsError, corteRunSpecDrift, prepareCorteRun, type CorteRevocation } from "../scripts/publish-shorts/corte.ts";
import {
  CORTE_SPEC_FILE,
  applyCorteCaptions,
  corteCaptionProblem,
  mergeCorteSpec,
  parseCorteCaptionsFile,
  parseCorteInstagramFlags,
  parseCorteSpec,
  withCorteShortsOverrides,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { TIKTOK_NO_BIO_CTA_LINE, loadShortsConfig, resolveInstagramApiMaxSeconds } from "../scripts/lib/diaria/short-video.ts";
import type { ResolvedFacebookPage } from "../scripts/lib/facebook-pages.ts";

const SCHEDULE = { rotation_times: ["06:30", "08:00", "12:00"], rotation_start: "2026-10-26", rotation_end: "2026-11-13", default_time: "12:00" };
const shorts = {
  facebook_pages: ["diaria", "vjpixel"],
  instagram: true,
  instagram_author_page: null,
  instagram_collaborators: ["vjpixel"],
  linkedin_profile: true,
  linkedin_page_repost: false,
  x: false,
  threads_profile: true,
  linkedin_profile_via_timer: true,
  threads_profile_via_timer: true,
  instagram_backend: "timer-300",
  instagram_api_max_seconds_by_account: { vjpixel: 40, diaria: null },
  schedule: SCHEDULE,
};
const page = (slug: string): ResolvedFacebookPage => ({ slug, enabled: true, pageId: `id-${slug}`, token: "tok", missing: [], utmContent: null });
const CORTE = { slug: "ia-em-1-minuto-1", hhmm: "12:00", title: "IA em 1 minuto #1", hook: "O que é um agente de IA, em um minuto. Segunda frase." };
const CAPTIONS = {
  instagram: "Comenta AULA que eu te mando o link da aula.",
  "facebook:diaria": "Aula completa: https://exemplo.com/aula",
  linkedin_profile: "Aula completa no link: https://exemplo.com/aula",
  youtube_shorts: "Descrição própria do Short.",
};
const base = {
  aammdd: "261210",
  reviewedMd: "",
  config: { publishing: { shorts } },
  pages: [page("diaria"), page("vjpixel")],
  instagramReady: true,
  published: { aammdd: "261210", entries: [] },
  video: { path: "/videos/ia-em-1-minuto-1.mp4", exists: true, sizeBytes: 10 },
  videoDurationSeconds: 55,
  threadsPersonal: { ready: true } as const,
  linkedinPersonal: { ready: true } as const,
  publicVideo: { ready: true } as const,
  youtubeApi: { ready: true } as const,
  corte: CORTE,
};
const BEFORE = new Date("2026-12-10T03:00:00Z"); // 00:00 BRT, antes das 12:00
const itemOf = (p: ReturnType<typeof planShortsPublish>, d: string) => p.items.find((i) => i.destination === d) as any;
const AUTH = { publish_confirmed_at: "2026-12-10T01:00:00Z", publish_confirmed_destinations: ["instagram"], publish_confirmed_content: { video_sha256: "a".repeat(64), cover_sha256: null } };

describe("#15224 legenda própria por destino no plano do corte", () => {
  it("troca só a legenda dos destinos com chave; os outros seguem a montada com título + gancho", () => {
    const plain = planShortsPublish({ ...base, now: BEFORE });
    const p = planShortsPublish({ ...base, corte: { ...CORTE, captions: CAPTIONS }, now: BEFORE });
    assert.equal(itemOf(p, "instagram").caption, CAPTIONS.instagram);
    assert.equal(itemOf(p, "facebook:diaria").caption, CAPTIONS["facebook:diaria"]);
    assert.equal(itemOf(p, "linkedin_profile").caption, CAPTIONS.linkedin_profile);
    assert.equal(itemOf(p, "youtube_shorts").caption, CAPTIONS.youtube_shorts);
    // Sem chave: a legenda padrão, igual à do plano sem captions.
    assert.equal(itemOf(p, "facebook:vjpixel").caption, itemOf(plain, "facebook:vjpixel").caption);
    assert.equal(itemOf(p, "threads_profile").caption, itemOf(plain, "threads_profile").caption);
    assert.notEqual(itemOf(plain, "instagram").caption, CAPTIONS.instagram);
    assert.ok(p.premises.some((x) => x.includes("legenda própria do corte") && x.includes("instagram")), p.premises.join("\n"));
  });

  it("chave que não é destino da config recusa o plano (nunca some em silêncio)", () => {
    assert.throws(() => planShortsPublish({ ...base, corte: { ...CORTE, captions: { tiktok: "x" } }, now: BEFORE }), /captions com destino desconhecido: tiktok/);
  });

  it("applyCorteCaptions troca description/text nos itens do --update-scheduled e do --update-published", () => {
    const items = [
      { destination: "youtube_shorts", action: "update_youtube", description: "padrão", title: "T" },
      { destination: "x", action: "buffer_edit", text: "padrão" },
      { destination: "instagram", action: "skip", reason: "já no ar" },
    ];
    const out = applyCorteCaptions(items, { youtube_shorts: "própria", x: "própria x", instagram: "não tem campo" });
    assert.equal((out[0] as any).description, "própria");
    assert.equal((out[0] as any).title, "T");
    assert.equal((out[1] as any).text, "própria x");
    assert.deepEqual(out[2], items[2], "item sem texto fica como está");
    assert.equal(items[0].description, "padrão", "não muta a entrada");
  });
});

describe("#15224 validação da legenda própria", () => {
  it("tetos por rede: X ponderado, Threads, Instagram; YouTube recusa < e >", () => {
    assert.equal(corteCaptionProblem("instagram", "ok"), null);
    // #15609: TikTok sem link na legenda
    // #15642: domínio solto sem caminho é marca (diar.ia.br) e passa; com caminho é link.
    for (const bad of ["veja https://x.com/a", "acesse diar.ia.br/aula hoje", "Link na bio!", "www.foo.org"]) {
      assert.match(corteCaptionProblem("tiktok", bad)!, /não pode ter link/, bad);
    }
    assert.equal(corteCaptionProblem("tiktok", "IA no dia a dia #ia"), null);
    assert.equal(corteCaptionProblem("instagram", "https://diar.ia.br"), null);
    // #15642: a chamada oficial sem link do TikTok e nomes de marca/produto passam.
    assert.equal(corteCaptionProblem("tiktok", TIKTOK_NO_BIO_CTA_LINE), null);
    for (const ok of ["Testei o Claude.ai no trabalho", "Notícias da diar.ia.br", `IA em 1 minuto\n\n${TIKTOK_NO_BIO_CTA_LINE}`]) {
      assert.equal(corteCaptionProblem("tiktok", ok), null, ok);
    }
    for (const bad of ["https://diar.ia.br", "http://claude.ai", "www.diar.ia.br", "claude.ai/download", "link da bio", "link in bio"]) {
      assert.match(corteCaptionProblem("tiktok", bad)!, /não pode ter link/, bad);
    }
    assert.match(corteCaptionProblem("x", "a".repeat(281))!, /passou de 280/);
    assert.match(corteCaptionProblem("threads_profile", "a".repeat(501))!, /passou de 500/);
    assert.match(corteCaptionProblem("instagram", "a".repeat(2201))!, /passou de 2200/);
    assert.match(corteCaptionProblem("youtube_shorts", "veja <aqui>")!, /< e >/);
    assert.match(corteCaptionProblem("linkedin_profile", "   ")!, /vazio/);
    assert.equal(corteCaptionProblem("facebook:diaria", "a".repeat(5000)), null);
  });

  it("--captions-file: JSON inválido, não-objeto e texto acima do teto recusam", () => {
    assert.deepEqual(parseCorteCaptionsFile(JSON.stringify(CAPTIONS), "c.json"), CAPTIONS);
    assert.throws(() => parseCorteCaptionsFile("{", "c.json"), /ilegível/);
    assert.throws(() => parseCorteCaptionsFile("[]", "c.json"), /objeto/);
    assert.throws(() => parseCorteCaptionsFile(JSON.stringify({ x: "a".repeat(300) }), "c.json"), /passou de 280/);
    assert.throws(() => parseCorteCaptionsFile(JSON.stringify({ "Instagram!": "a" }), "c.json"), /não é um id de destino/);
  });

  it("corte.json com override inválido não lê (nunca vira config padrão em silêncio)", () => {
    const spec = { slug: "abc", date: "261210", hhmm: "12:00", title: "T", hook: "H.", video: "v.mp4" };
    assert.ok(parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: null, instagram_collaborators: [] }), "p"));
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "VJ Pixel" }), "p"), /instagram_author_page/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_collaborators: ["@diar.ia.br"] }), "p"), /sem @/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_collaborators: ["a", "b", "c", "d"] }), "p"), /no máximo 3/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, instagram_author_page: "vjpixel", instagram_collaborators: ["vjpixel"] }), "p"), /própria autora/);
    assert.throws(() => parseCorteSpec(JSON.stringify({ ...spec, captions: {} }), "p"), /captions vazio/);
  });

  it("--instagram-author null = conta do env; --instagram-collab none = sem collab; @ some", () => {
    assert.deepEqual(parseCorteInstagramFlags({ author: "null" }), { instagram_author_page: null });
    assert.deepEqual(parseCorteInstagramFlags({ author: "vjpixel", collab: "@diar.ia.br, outra" }), { instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br", "outra"] });
    assert.deepEqual(parseCorteInstagramFlags({ collab: "none" }), { instagram_collaborators: [] });
    assert.deepEqual(parseCorteInstagramFlags({}), {});
  });
});

describe("#15224 autora e collabs do Reels por corte", () => {
  it("withCorteShortsOverrides troca só a autora/collabs, sem mutar a config", () => {
    const config = { publishing: { shorts, outra: 1 }, raiz: true };
    const out = withCorteShortsOverrides(config, { instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"] });
    const cfg = loadShortsConfig(out);
    assert.equal(cfg.instagramAuthorPage, "vjpixel");
    assert.deepEqual(cfg.instagramCollaborators, ["diar.ia.br"]);
    assert.equal((out as any).publishing.outra, 1);
    assert.equal((out as any).raiz, true);
    assert.equal(config.publishing.shorts.instagram_author_page, null, "config original intacta");
    assert.deepEqual(config.publishing.shorts.instagram_collaborators, ["vjpixel"]);
    assert.equal(withCorteShortsOverrides(config, { captions: { x: "a" } }), config, "sem override de autora: a mesma config");
    assert.equal(withCorteShortsOverrides(config, null), config);
    // null explícito (a conta do env) também é override.
    assert.equal(loadShortsConfig(withCorteShortsOverrides({ publishing: { shorts: { ...shorts, instagram_author_page: "vjpixel" } } }, { instagram_author_page: null })).instagramAuthorPage, null);
  });

  it("teto por conta (fixture de 40 s; o real é 75, #15224): @vjpixel autora com 55 s passa do teto e vira passo guiado com a legenda própria", () => {
    const config = withCorteShortsOverrides(base.config, { instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"] });
    assert.equal(resolveInstagramApiMaxSeconds(config, "vjpixel").maxSeconds, 40);
    const p = planShortsPublish({ ...base, config, corte: { ...CORTE, captions: CAPTIONS }, now: BEFORE });
    const ig = itemOf(p, "instagram");
    assert.equal(ig.action, "guided", JSON.stringify(ig));
    assert.equal(ig.caption, CAPTIONS.instagram);
    // A autora da config global (diar.ia.br, sem teto) publicaria pela API.
    const plain = planShortsPublish({ ...base, corte: { ...CORTE, captions: CAPTIONS }, now: BEFORE });
    assert.notEqual(itemOf(plain, "instagram").action, "guided");
  });
});

describe("#15224 corte.json: gravação, mudança de plano e o filho do timer", () => {
  it("mergeCorteSpec: flag grava, ausência herda do corte.json, mudança entra no changed", () => {
    const first = mergeCorteSpec("abc", null, { date: "261210", at: "12:00", title: "T", hook: "H.", video: "v.mp4", captions: { instagram: "a" } });
    assert.ok(first.ok);
    if (!first.ok) return;
    assert.deepEqual(first.spec.captions, { instagram: "a" });
    assert.ok(first.changed.includes("captions"));
    const same = mergeCorteSpec("abc", first.spec, {});
    assert.ok(same.ok && same.changed.length === 0 && same.spec.captions?.instagram === "a", JSON.stringify(same));
    const reordered = mergeCorteSpec("abc", { ...first.spec, captions: { x: "1", instagram: "a" } }, { captions: { instagram: "a", x: "1" } });
    assert.ok(reordered.ok && reordered.changed.length === 0, "ordem das chaves não conta como mudança");
    const author = mergeCorteSpec("abc", first.spec, { instagram_author_page: "vjpixel", instagram_collaborators: ["diar.ia.br"] });
    assert.ok(author.ok);
    if (!author.ok) return;
    assert.deepEqual(author.changed, ["instagram_author_page", "instagram_collaborators"]);
    assert.equal(author.spec.captions?.instagram, "a");
  });

  it("prepareCorteRun: --captions-file grava no corte.json e derruba o \"pode publicar\" (queda plan)", () => {
    const dir = mkdtempSync(join(tmpdir(), "corte-15224-"));
    const spec = { slug: "abc", date: "261210", hhmm: "12:00", title: "T", hook: "H.", video: "v.mp4" };
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify({ ...spec, ...AUTH }));
    const captionsFile = join(dir, "..", `legendas-15224-${Date.now()}.json`);
    writeFileSync(captionsFile, JSON.stringify({ instagram: "Comenta AULA." }));
    const revoked: CorteRevocation[] = [];
    const out = prepareCorteRun({
      slug: "abc", dir, positionalDate: "", log: () => {}, onRevoked: (r) => revoked.push(r),
      values: { "captions-file": captionsFile, "instagram-author": "vjpixel", "instagram-collab": "diar.ia.br" },
    });
    assert.deepEqual(out.captions, { instagram: "Comenta AULA." });
    assert.equal(out.instagram_author_page, "vjpixel");
    const onDisk = parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
    assert.deepEqual(onDisk.captions, { instagram: "Comenta AULA." });
    assert.deepEqual(onDisk.instagram_collaborators, ["diar.ia.br"]);
    assert.equal(onDisk.publish_confirmed_at, undefined, "o pode publicar foi dado sobre a legenda antiga");
    assert.equal(revoked.length, 1);
    assert.equal(revoked[0].reason_kind, "plan");
    assert.match(revoked[0].reason, /captions/);
    // Re-execução sem flags herda os overrides e não grava nada.
    const again = prepareCorteRun({ slug: "abc", dir, values: {}, positionalDate: "", log: () => {} });
    assert.deepEqual(again.captions, out.captions);
    assert.throws(
      () => prepareCorteRun({ slug: "abc", dir, values: { "captions-file": join(dir, "nao-existe.json") }, positionalDate: "", log: () => {} }),
      /não existe/,
    );
  });

  it("o filho do timer não aceita as flags de override e vê a legenda mudada no meio da rodada como drift", () => {
    assert.match(corteRequireAuthArgsError(new Set(["require-corte-authorization", "publish"]), { corte: "abc", "captions-file": "c.json" })!, /--captions-file/);
    assert.match(corteRequireAuthArgsError(new Set(["require-corte-authorization", "publish"]), { corte: "abc", "instagram-author": "vjpixel" })!, /--instagram-author/);
    const used: CorteSpec = { slug: "abc", date: "261210", hhmm: "12:00", title: "T", hook: "H.", video: "v.mp4", captions: { instagram: "a" } };
    assert.deepEqual(corteRunSpecDrift(used, used), []);
    assert.deepEqual(corteRunSpecDrift({ ...used, captions: { instagram: "b" } }, used), ["captions"]);
    assert.deepEqual(corteRunSpecDrift({ ...used, instagram_author_page: null }, used), ["instagram_author_page"]);
  });
});
