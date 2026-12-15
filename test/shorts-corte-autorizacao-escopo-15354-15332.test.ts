/**
 * test/shorts-corte-autorizacao-escopo-15354-15332.test.ts (#15354, #15332)
 *
 * Duas quedas do "pode publicar" do corte que derrubavam destinos que não
 * mudaram:
 *  - #15354: o `--video-for` de UM destino derrubava a autorização de todos
 *    (o Short do timer, autorizado no passo 1, não saía depois do passo 2
 *    `--only instagram --video-for instagram=...`);
 *  - #15332: destino já autorizado cujo vídeo próprio falta NESTA máquina
 *    (OneDrive atrasado) caía como `content` no 2º "pode publicar" em vez de
 *    seguir autorizado e só alarmar `missing` no timer.
 * Sem rede e sem publicar nada.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORTE_SPEC_FILE,
  corteAuthorizedDestinations,
  corteRevokedDestinations,
  corteVideosChangedDestinations,
  parseCorteSpec,
  withCortePublishAuthorization,
  withoutCortePublishAuthorization,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { corteContentFingerprint } from "../scripts/lib/diaria/corte-content.ts";
import { corteRunAuthorizationError, prepareCorteRun, recordCortePublishAuthorization, type CorteRevocation } from "../scripts/publish-shorts/corte.ts";
import { knownDestinationIds, loadShortsConfig } from "../scripts/lib/diaria/short-video.ts";

const ROOT = join(import.meta.dirname, "..");
const KNOWN = knownDestinationIds(loadShortsConfig(JSON.parse(readFileSync(join(ROOT, "platform.config.json"), "utf8"))));
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const SLUG = "ia-em-1-minuto-4";
const T1 = "2026-12-12T10:00:00.000Z";
const T2 = "2026-12-12T10:10:00.000Z";
const T3 = "2026-12-12T10:20:00.000Z";
const BASE: CorteSpec = { slug: SLUG, date: "261213", hhmm: "18:00", title: "IA em 1 minuto #4", hook: "Gancho do episódio.", video: "main.mp4" };

function corteDir(spec: CorteSpec, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "corte-15354-"));
  const dir = join(root, spec.slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec, null, 2));
  writeFileSync(join(dir, "main.mp4"), "mp4-main");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
const readSpec = (dir: string) => parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
const MAIN = { video_sha256: sha("mp4-main"), cover_sha256: null };

describe("#15354 --video-for só derruba o destino cujo vídeo próprio mudou", () => {
  it("pré-condição: o config conhece os destinos usados aqui", () => {
    for (const d of ["youtube_shorts", "instagram", "x", "tiktok"]) assert.ok(KNOWN.has(d), d);
  });

  it("corteVideosChangedDestinations: arquivo trocado, ganhou ou perdeu vídeo próprio", () => {
    assert.deepEqual(corteVideosChangedDestinations(undefined, { instagram: "ig.mp4" }), ["instagram"]);
    assert.deepEqual(corteVideosChangedDestinations({ instagram: "ig.mp4", x: "x.mp4" }, { instagram: "ig2.mp4", x: "x.mp4" }), ["instagram"]);
    assert.deepEqual(corteVideosChangedDestinations({ x: "x.mp4" }, undefined), ["x"]);
    assert.deepEqual(corteVideosChangedDestinations({ x: "x.mp4" }, { x: "x.mp4" }), []);
  });

  it("withoutCortePublishAuthorization com escopo: só o destino do escopo cai; o resto segue com a mesma impressão digital", () => {
    const approved = withCortePublishAuthorization(BASE, ["youtube_shorts", "instagram"], MAIN, T1).spec;
    const r = withoutCortePublishAuthorization(approved, T2, "content", ["instagram"]);
    assert.deepEqual(r.revoked, ["instagram"]);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["youtube_shorts"]);
    assert.deepEqual(corteRevokedDestinations(r.spec), ["instagram"]);
    assert.equal(r.spec.publish_revoked_reason_kind, "content");
    assert.equal(r.spec.publish_confirmed_at, T1);
    assert.deepEqual(r.spec.publish_confirmed_content, approved.publish_confirmed_content);
    assert.doesNotThrow(() => parseCorteSpec(JSON.stringify(r.spec), "corte.json"), "a forma gravada é válida");
  });

  it("escopo sem destino autorizado não derruba nada", () => {
    const approved = withCortePublishAuthorization(BASE, ["youtube_shorts"], MAIN, T1).spec;
    const r = withoutCortePublishAuthorization(approved, T2, "content", ["instagram"]);
    assert.equal(r.revoked, null);
    assert.equal(r.spec, approved);
  });

  it("cenário da issue: Short autorizado no passo 1; o passo 2 (--video-for instagram, --only instagram) não o derruba", () => {
    const step1 = withCortePublishAuthorization(BASE, ["youtube_shorts"], MAIN, T1).spec;
    const dir = corteDir(step1, { "ig.mp4": "mp4-ig" });
    const revs: CorteRevocation[] = [];
    const log: string[] = [];
    try {
      const spec = prepareCorteRun({ slug: SLUG, dir, values: { "video-for": `instagram=${join(dir, "ig.mp4")}` }, positionalDate: "", log: (l) => log.push(l), onRevoked: (r) => revs.push(r), now: () => new Date(T2) });
      assert.deepEqual(revs, [], "o --video-for do instagram não derruba o youtube_shorts");
      assert.deepEqual(corteAuthorizedDestinations(spec), ["youtube_shorts"]);
      assert.deepEqual(corteAuthorizedDestinations(readSpec(dir)), ["youtube_shorts"]);
      recordCortePublishAuthorization(dir, "instagram", KNOWN, corteContentFingerprint(dir, readSpec(dir)), T3, (l) => log.push(l));
      const after = readSpec(dir);
      assert.deepEqual(corteAuthorizedDestinations(after), ["youtube_shorts", "instagram"]);
      assert.deepEqual(corteRevokedDestinations(after), []);
      // O timer do Short confere e publica (não alarma revoked).
      assert.equal(corteRunAuthorizationError(after, ["youtube_shorts"], corteContentFingerprint(dir, after)), null);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("--video-for de um destino JÁ autorizado derruba só ele, como content", () => {
    const step1 = withCortePublishAuthorization(BASE, ["youtube_shorts", "instagram"], MAIN, T1).spec;
    const dir = corteDir(step1, { "ig.mp4": "mp4-ig" });
    const revs: CorteRevocation[] = [];
    try {
      prepareCorteRun({ slug: SLUG, dir, values: { "video-for": `instagram=${join(dir, "ig.mp4")}` }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r), now: () => new Date(T2) });
      const spec = readSpec(dir);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["youtube_shorts"]);
      assert.deepEqual(corteRevokedDestinations(spec), ["instagram"]);
      assert.equal(spec.publish_revoked_reason_kind, "content");
      assert.deepEqual(revs.map((r) => [r.destinations, r.reason_kind]), [[["instagram"], "content"]]);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("--video-for junto com outra mudança de plano (título) segue derrubando todos", () => {
    const step1 = withCortePublishAuthorization(BASE, ["youtube_shorts", "instagram"], MAIN, T1).spec;
    const dir = corteDir(step1, { "ig.mp4": "mp4-ig" });
    try {
      prepareCorteRun({ slug: SLUG, dir, values: { "video-for": `instagram=${join(dir, "ig.mp4")}`, title: "Outro título" }, positionalDate: "", log: () => {}, now: () => new Date(T2) });
      const spec = readSpec(dir);
      assert.equal(corteAuthorizedDestinations(spec), null);
      assert.deepEqual(corteRevokedDestinations(spec), ["youtube_shorts", "instagram"]);
      assert.equal(spec.publish_revoked_reason_kind, "content");
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("#15607 --video (comum) só derruba os destinos sem vídeo próprio", () => {
  it("troca do vídeo comum derruba o destino que o usa e mantém o que tem vídeo próprio", () => {
    const base: CorteSpec = { ...BASE, videos: { instagram: "ig.mp4" } };
    const fp = { video_sha256: sha("mp4-main"), cover_sha256: null, videos_sha256: { instagram: sha("mp4-ig") } };
    const step1 = withCortePublishAuthorization(base, ["youtube_shorts", "instagram"], fp, T1).spec;
    const dir = corteDir(step1, { "ig.mp4": "mp4-ig", "new.mp4": "mp4-new" });
    const revs: CorteRevocation[] = [];
    try {
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "new.mp4") }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r), now: () => new Date(T2) });
      const spec = readSpec(dir);
      assert.deepEqual(corteRevokedDestinations(spec), ["youtube_shorts"]);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["instagram"]);
      assert.equal(spec.publish_revoked_reason_kind, "content");
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts"]]);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });

  it("vídeo comum junto com título segue derrubando todos", () => {
    const base: CorteSpec = { ...BASE, videos: { instagram: "ig.mp4" } };
    const fp = { video_sha256: sha("mp4-main"), cover_sha256: null, videos_sha256: { instagram: sha("mp4-ig") } };
    const step1 = withCortePublishAuthorization(base, ["youtube_shorts", "instagram"], fp, T1).spec;
    const dir = corteDir(step1, { "ig.mp4": "mp4-ig", "new.mp4": "mp4-new" });
    try {
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "new.mp4"), title: "Outro" }, positionalDate: "", log: () => {}, now: () => new Date(T2) });
      assert.deepEqual(corteRevokedDestinations(readSpec(dir)), ["youtube_shorts", "instagram"]);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});

describe("#15332 destino autorizado com vídeo próprio ausente nesta máquina não cai como content", () => {
  const WITH_VIDEOS: CorteSpec = { ...BASE, videos: { x: "x.mp4", tiktok: "tt.mp4" } };
  const BOTH = { ...MAIN, videos_sha256: { x: sha("x"), tiktok: sha("tt") } };

  it("withCortePublishAuthorization: o sha aprovado do x segue adiante e o x continua autorizado", () => {
    const step1 = withCortePublishAuthorization(WITH_VIDEOS, ["x", "tiktok"], BOTH, T1).spec;
    const r = withCortePublishAuthorization(step1, ["tiktok"], { ...MAIN, videos_sha256: { x: null, tiktok: sha("tt") } }, T2);
    assert.deepEqual(r.carried, ["x"]);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["x", "tiktok"]);
    assert.deepEqual(corteRevokedDestinations(r.spec), []);
    assert.equal(r.spec.publish_revoked_reason_kind, undefined);
    assert.deepEqual(r.spec.publish_confirmed_content?.videos_sha256, { x: sha("x"), tiktok: sha("tt") });
  });

  it("x ausente e fora da autorização anterior: a chave sai (nunca grava null) e nada é carregado", () => {
    const step1 = withCortePublishAuthorization(WITH_VIDEOS, ["tiktok"], { ...MAIN, videos_sha256: { tiktok: sha("tt") } }, T1).spec;
    const r = withCortePublishAuthorization(step1, ["instagram"], { ...MAIN, videos_sha256: { x: null, tiktok: sha("tt") } }, T2);
    assert.deepEqual(r.carried, []);
    assert.deepEqual(corteAuthorizedDestinations(r.spec), ["tiktok", "instagram"]);
    assert.deepEqual(r.spec.publish_confirmed_content?.videos_sha256, { tiktok: sha("tt") });
    assert.doesNotThrow(() => parseCorteSpec(JSON.stringify(r.spec), "corte.json"));
  });

  it("trocar (não faltar) o vídeo do x autorizado segue derrubando o x como content", () => {
    const step1 = withCortePublishAuthorization(WITH_VIDEOS, ["x", "tiktok"], BOTH, T1).spec;
    const r = withCortePublishAuthorization(step1, ["tiktok"], { ...MAIN, videos_sha256: { x: sha("x-v2"), tiktok: sha("tt") } }, T2);
    assert.deepEqual(r.carried, []);
    assert.deepEqual(corteRevokedDestinations(r.spec), ["x"]);
    assert.equal(r.spec.publish_revoked_reason_kind, "content");
  });

  it("de ponta a ponta: --only tiktok no 300 sem o mp4 do x mantém o x; o timer do x alarma missing, não revoked", () => {
    const step1 = withCortePublishAuthorization(WITH_VIDEOS, ["x", "tiktok"], { ...MAIN, videos_sha256: { x: sha("mp4-x"), tiktok: sha("mp4-tt") } }, T1).spec;
    // O mp4 do x não chegou nesta máquina; o vídeo do tiktok sim.
    const dir = corteDir(step1, { "tt.mp4": "mp4-tt" });
    const log: string[] = [];
    try {
      // 2º "pode publicar" com --only tiktok, rodado onde o mp4 do x ainda não chegou.
      recordCortePublishAuthorization(dir, "tiktok", KNOWN, corteContentFingerprint(dir, readSpec(dir)), T2, (l) => log.push(l));
      const spec = readSpec(dir);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["x", "tiktok"]);
      assert.deepEqual(corteRevokedDestinations(spec), []);
      assert.match(log.join("\n"), /vídeo próprio de x ausente nesta máquina/);
      assert.equal(corteRunAuthorizationError(spec, ["x"], corteContentFingerprint(dir, spec))?.refused, "missing-content");
      // Quando o mp4 do x chega (o mesmo aprovado), o timer do x publica.
      writeFileSync(join(dir, "x.mp4"), "mp4-x");
      assert.equal(corteRunAuthorizationError(spec, ["x"], corteContentFingerprint(dir, spec)), null);
    } finally {
      rmSync(join(dir, ".."), { recursive: true, force: true });
    }
  });
});
