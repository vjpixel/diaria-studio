/**
 * test/skip-use-melhor-post-14956.test.ts
 *
 * #14956 — edição 261207: o editor pediu "deixe o social sem o Use Melhor" e
 * a omissão foi feita à mão (apagar `## um` de `# Social` e `# Curto`, mover
 * os slides `04-um-carousel-*.jpg` e o estado, tirar as chaves `um_carousel_*`,
 * refazer o selo do humanizador). `scripts/skip-use-melhor-post.ts` faz tudo
 * num passo, com backup em `_internal/_forensic/`, e registra a omissão
 * (`editor_off`) para o Stage 5 pular o `um` em silêncio (info) e os
 * invariantes `use-melhor-*` ficarem inertes.
 *
 * Edição fixture em diretório temporário — nunca `data/editions`.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";

import { readUseMelhorPostState, describeUseMelhorPostStatus, type UseMelhorPostConfigState } from "../scripts/lib/use-melhor-post.ts";
import { gatherUseMelhorStatusInput } from "../scripts/lib/use-melhor-status.ts";
import { planUseMelhorDispatch, planUseMelhorDispatchFrom, useMelhorDispatchIds } from "../scripts/lib/use-melhor-dispatch.ts";
import { useMelhorSlideFilename } from "../scripts/lib/use-melhor-slide-files.ts";
import {
  isUseMelhorSkipNoop,
  listUseMelhorCarouselFiles,
  skipUseMelhorForensicDirName,
  skipUseMelhorNextSteps,
} from "../scripts/lib/skip-use-melhor-post.ts";
import { skipUseMelhorPost, DEFAULT_SKIP_REASON } from "../scripts/skip-use-melhor-post.ts";
import { checkSentinel, writeSentinel } from "../scripts/check-humanizer-social.ts";
import {
  STAGE_4_RULES,
  checkUseMelhorCarouselStaleAtGate,
  checkUseMelhorCoverTitlePt,
  checkUseMelhorIsca,
  checkUseMelhorPostItemRendered,
  checkUseMelhorPublicImageKeysHaveFiles,
  checkUseMelhorSocialSource,
} from "../scripts/lib/invariant-checks/stage-4.ts";

const ON: UseMelhorPostConfigState = { enabled: true, time: "09:00" };
const CONFIG_ON = { publishing: { social: { use_melhor_time: "09:00" } } };

const ITEM = { url: "https://exemplo.com/gemini-preco", title: "Gemini vigia o preço", summary: "Alerta de preço.", score: 70 };
const SLOTS = ["cover", "p1", "p2", "p3", "cta"];

const SOCIAL = [
  "# Social",
  "",
  "## d1",
  "",
  "Texto do D1 no LinkedIn.",
  "",
  "## um",
  "",
  "Na Black Friday, o Gemini vigia o preço por você.",
  "",
  "#Gemini",
  "",
  "# Curto",
  "",
  "## d1",
  "",
  "Curto do D1.",
  "",
  "## um",
  "",
  "Curto do 4º post.",
  "",
].join("\n");

const IMAGES = {
  images: {
    d1_4x5: { url: "https://eia.diar.ia.br/img/d1.jpg" },
    ...Object.fromEntries(SLOTS.map((s) => [`um_carousel_${s}`, { url: `https://eia.diar.ia.br/img/um-${s}.jpg` }])),
  },
};

const REVIEWED = ["**🛠️ USE MELHOR**", "", `**[${ITEM.title}](${ITEM.url})**`, ITEM.summary, ""].join("\n");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Edição como estava na 261207 antes da omissão manual. */
function mkEdition(): string {
  const dir = mkdtempSync(join(tmpdir(), "skip-um-14956-"));
  dirs.push(dir);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  const approved = { use_melhor: [ITEM], highlights: [] };
  writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved));
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify(approved));
  writeFileSync(join(dir, "02-reviewed.md"), REVIEWED);
  writeFileSync(join(dir, "03-social.md"), SOCIAL);
  writeFileSync(join(dir, "06-public-images.json"), JSON.stringify(IMAGES, null, 2) + "\n");
  writeFileSync(
    join(dir, "_internal", "use-melhor-post.json"),
    JSON.stringify({ enabled: true, time: "09:00", item: ITEM, selected_from: "approved", generated_at: "2026-12-06T20:00:00Z" }),
  );
  writeFileSync(join(dir, "_internal", ".use-melhor-carousel-hash.json"), JSON.stringify({ hash: "abc", slots: SLOTS }));
  for (const s of SLOTS) writeFileSync(join(dir, useMelhorSlideFilename(s)), "jpg");
  writeFileSync(join(dir, "04-d1-4x5.jpg"), "jpg do D1");
  writeSentinel(dir);
  return dir;
}

const NOW = new Date("2026-12-07T01:02:03.456Z");

describe("#14956 — partes puras", () => {
  it("listUseMelhorCarouselFiles casa só os slides do 4º post, no mesmo nome de useMelhorSlideFilename", () => {
    const names = [...SLOTS.map(useMelhorSlideFilename), "04-d1-4x5.jpg", "04-d1-carousel-p1-4x5.jpg", "04-um-carousel-p1-4x5.png"];
    assert.deepEqual(listUseMelhorCarouselFiles(names), SLOTS.map(useMelhorSlideFilename).sort());
  });

  it("nome da pasta de backup é UTC sem ':'", () => {
    assert.equal(skipUseMelhorForensicDirName(NOW), "skip-use-melhor-20261207T010203Z");
  });

  it("no-op só com a omissão completa", () => {
    const done = { editorOff: true, umSections: 0, umImageKeys: 0, carouselFiles: 0, hasStamp: false, hasPending: false };
    assert.equal(isUseMelhorSkipNoop(done), true);
    for (const patch of [{ editorOff: false }, { umSections: 1 }, { umImageKeys: 2 }, { carouselFiles: 5 }, { hasStamp: true }, { hasPending: true }]) {
      assert.equal(isUseMelhorSkipNoop({ ...done, ...patch }), false, JSON.stringify(patch));
    }
  });

  it("próximos passos citam o re-render do preview e o --on", () => {
    const steps = skipUseMelhorNextSteps("data/editions/261207/").join("\n");
    assert.match(steps, /render-social-html\.ts --md data\/editions\/261207\/03-social\.md/);
    assert.match(steps, /refresh-use-melhor-post\.ts --edition-dir data\/editions\/261207\/ --on/);
  });
});

describe("#14956 — skip-use-melhor-post (caso 261207)", () => {
  it("antes: o Stage 5 despacharia o `um`", () => {
    const dir = mkEdition();
    assert.deepEqual(checkSentinel(dir), { ok: true });
    const plan = planUseMelhorDispatch(dir, CONFIG_ON);
    assert.equal(plan.status, "ready");
    assert.deepEqual(useMelhorDispatchIds(plan), ["um"]);
  });

  it("faz todos os passos da omissão manual, com backup", () => {
    const dir = mkEdition();
    const socialBefore = readFileSync(join(dir, "03-social.md"), "utf8");
    const imagesBefore = readFileSync(join(dir, "06-public-images.json"), "utf8");
    const stateBefore = readFileSync(join(dir, "_internal", "use-melhor-post.json"), "utf8");

    const r = skipUseMelhorPost(dir, "editor pediu o social sem o Use Melhor", ON, { now: NOW });
    assert.equal(r.status, "skipped");
    assert.equal(r.off?.removed_sections, 2);
    assert.equal(r.off?.removed_image_keys.length, 5);
    assert.equal(r.off?.seal, "resealed");

    // (1) `## um` fora de # Social e # Curto; o resto intacto.
    const social = readFileSync(join(dir, "03-social.md"), "utf8");
    assert.doesNotMatch(social, /^## um$/m);
    assert.match(social, /Texto do D1 no LinkedIn\./);
    assert.match(social, /Curto do D1\./);
    // (2) slides e carimbo movidos para o backup; arte dos destaques fica.
    assert.deepEqual(listUseMelhorCarouselFiles(readdirSync(dir)), []);
    assert.equal(existsSync(join(dir, "_internal", ".use-melhor-carousel-hash.json")), false);
    assert.equal(existsSync(join(dir, "04-d1-4x5.jpg")), true);
    // (3) chaves um_carousel_* fora.
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(dir, "06-public-images.json"), "utf8")).images), ["d1_4x5"]);
    // (4) selo do humanizador em dia.
    assert.deepEqual(checkSentinel(dir), { ok: true });
    // Registro da omissão.
    const state = readUseMelhorPostState(dir)!;
    assert.equal(state.item, null);
    assert.equal(state.editor_off, true);
    assert.equal(state.off_item_url, ITEM.url);

    // Backup com os originais.
    const forensic = join(dir, "_internal", "_forensic", "skip-use-melhor-20261207T010203Z");
    assert.equal(r.forensic_dir, forensic);
    assert.equal(readFileSync(join(forensic, "03-social.md"), "utf8"), socialBefore);
    assert.equal(readFileSync(join(forensic, "06-public-images.json"), "utf8"), imagesBefore);
    assert.equal(readFileSync(join(forensic, "use-melhor-post.json"), "utf8"), stateBefore);
    for (const s of SLOTS) assert.equal(existsSync(join(forensic, useMelhorSlideFilename(s))), true, s);
    assert.equal(existsSync(join(forensic, ".use-melhor-carousel-hash.json")), true);
    assert.equal(r.moved.length, SLOTS.length + 1);
  });

  it("depois: o Stage 5 pula o `um` em nível info, e o gate mostra a omissão sem ⚠️", () => {
    const dir = mkEdition();
    skipUseMelhorPost(dir, "motivo do editor", ON, { now: NOW });
    const plan = planUseMelhorDispatch(dir, CONFIG_ON);
    assert.equal(plan.status, "skip");
    assert.equal(plan.status === "skip" && plan.level, "info");
    assert.deepEqual(useMelhorDispatchIds(plan), []);

    const status = describeUseMelhorPostStatus(gatherUseMelhorStatusInput(dir, ON));
    assert.equal(status.level, "off");
    assert.doesNotMatch(status.lines.join("\n"), /⚠️/);
    assert.match(status.lines.join("\n"), /omitido pelo editor.*motivo do editor/);
  });

  it("depois: invariantes `use-melhor-*` do Stage 4 em silêncio", () => {
    const dir = mkEdition();
    skipUseMelhorPost(dir, "motivo", ON, { now: NOW });
    assert.deepEqual(checkUseMelhorIsca(dir, ON), []);
    assert.deepEqual(checkUseMelhorSocialSource(dir, ON), []);
    assert.deepEqual(checkUseMelhorPostItemRendered(dir, ON), []);
    assert.deepEqual(checkUseMelhorCoverTitlePt(dir, ON), []);
    assert.deepEqual(checkUseMelhorCarouselStaleAtGate(dir, ON), []);
    assert.deepEqual(checkUseMelhorPublicImageKeysHaveFiles(dir), []);
    const rules = STAGE_4_RULES.filter((r) => r.id.startsWith("use-melhor-"));
    assert.ok(rules.length >= 6);
    for (const rule of rules) {
      const out = rule.run ? rule.run(dir) : [];
      assert.deepEqual(Array.isArray(out) ? out : [], [], rule.id);
    }
  });

  it("estado já com item: null sem editor_off segue avisando (só a decisão do editor silencia)", () => {
    const plan = planUseMelhorDispatchFrom({
      config: CONFIG_ON,
      state: { enabled: true, time: "09:00", item: null, reason: "sem item elegível", generated_at: "x" },
      reviewedMd: REVIEWED,
      approved: {},
      socialUm: null,
      stamp: null,
      ctaOverride: null,
    });
    assert.equal(plan.status, "skip");
    assert.equal(plan.status === "skip" && plan.level, undefined);
  });

  it("idempotente: segunda rodada é no-op, sem backup novo", () => {
    const dir = mkEdition();
    skipUseMelhorPost(dir, "motivo", ON, { now: NOW });
    const r2 = skipUseMelhorPost(dir, "motivo", ON, { now: new Date("2026-12-07T05:00:00Z") });
    assert.equal(r2.status, "noop");
    assert.deepEqual(readdirSync(join(dir, "_internal", "_forensic")), ["skip-use-melhor-20261207T010203Z"]);
  });

  it("omissão parcial anterior (--off sem mover os slides) é completada", () => {
    const dir = mkEdition();
    skipUseMelhorPost(dir, "motivo", ON, { now: NOW });
    writeFileSync(join(dir, useMelhorSlideFilename("cover")), "sobra");
    const r = skipUseMelhorPost(dir, "motivo", ON, { now: new Date("2026-12-07T05:00:00Z") });
    assert.equal(r.status, "skipped");
    assert.deepEqual(r.moved, [useMelhorSlideFilename("cover")]);
  });

  it("falha no selo: nada fica gravado nem movido, backup apagado", () => {
    const dir = mkEdition();
    const before = readFileSync(join(dir, "03-social.md"), "utf8");
    assert.throws(
      () =>
        skipUseMelhorPost(dir, "motivo", ON, {
          now: NOW,
          deps: {
            writeSeal: () => {
              throw new Error("selo recusou");
            },
          },
        }),
      /nada gravado/,
    );
    assert.equal(readFileSync(join(dir, "03-social.md"), "utf8"), before);
    assert.equal(listUseMelhorCarouselFiles(readdirSync(dir)).length, SLOTS.length);
    assert.equal(existsSync(join(dir, "_internal", "_forensic", "skip-use-melhor-20261207T010203Z")), false);
  });

  it("CLI: sem --edition-dir sai 2; com ele omite e usa o motivo default", () => {
    const script = resolve(import.meta.dirname, "..", "scripts", "skip-use-melhor-post.ts");
    const bad = spawnSync(process.execPath, ["--import", "tsx", script], { encoding: "utf8" });
    assert.equal(bad.status, 2, bad.stderr);
    const dir = mkEdition();
    const ok = spawnSync(process.execPath, ["--import", "tsx", script, "--edition-dir", dir], { encoding: "utf8" });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).status, "skipped");
    assert.match(ok.stderr, /render-social-html\.ts/);
    assert.match(readUseMelhorPostState(dir)!.reason!, new RegExp(DEFAULT_SKIP_REASON.slice(0, 30)));
  });
});
