/**
 * test/shorts-corte-troca-video-comum-15668.test.ts (#15668, resíduo da PR #15615 / #15607)
 *
 * A troca do vídeo comum de um corte só derruba os destinos sem vídeo próprio.
 * Aqui ficam as lacunas que o review da #15615 apontou e as três quedas
 * residuais:
 *  1. testes: capa do 1º frame com `--video` (rebaseia `cover_sha256`),
 *     `--video` + `--video-for` na mesma rodada, todos os destinos com vídeo
 *     próprio (`scope=[]`) e a conferência do rebase pelo filho do timer;
 *  2. `--from-drive`: a queda tinha escopo mas a referência não era rebaseada e
 *     a reconferência pós-download (`run-drive`) derrubava todos;
 *  3. vídeo comum novo ausente nesta máquina: sem rebase, o timer acusava
 *     mudança quando o arquivo chegava;
 *  4. o motivo do log chamava de "comum" os destinos de vídeo próprio.
 * Também: `--video` com `--cover` na mesma rodada não rebaseia a capa manual
 * (ela vale para todos os destinos). Sem rede, sem ffmpeg, sem publicar nada.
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
  corteContentCheck,
  corteRevokedDestinations,
  corteVideoFileName,
  parseCorteSpec,
  withCortePublishAuthorization,
  type CorteSpec,
} from "../scripts/lib/diaria/short-corte.ts";
import { corteContentFingerprint } from "../scripts/lib/diaria/corte-content.ts";
import { SHORT_COVER_FILE } from "../scripts/lib/diaria/short-cover.ts";
import { refreshCorteFirstFrameCovers, type CorteFirstFrameIo } from "../scripts/lib/diaria/corte-first-frame-cover.ts";
import { corteRunAuthorizationError, corteVideoRevocationReason, prepareCorteRun, type CorteRevocation } from "../scripts/publish-shorts/corte.ts";
import { syncCorteAfterDriveDownload } from "../scripts/publish-shorts/run-drive.ts";

const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const SLUG = "ia-em-1-minuto-5";
const T1 = "2026-12-15T10:00:00.000Z";
const T2 = "2026-12-15T10:10:00.000Z";
const BASE: CorteSpec = { slug: SLUG, date: "261216", hhmm: "18:00", title: "IA em 1 minuto #5", hook: "Gancho do episódio.", video: "main.mp4" };

function corteDir(spec: CorteSpec, files: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "corte-15668-"));
  const dir = join(root, spec.slug);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec, null, 2));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}
const readSpec = (dir: string) => parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
const writeSpec = (dir: string, spec: CorteSpec) => writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec, null, 2));
const cleanup = (dir: string) => rmSync(join(dir, ".."), { recursive: true, force: true });

/** Autoriza `destinations` com a impressão digital do que está no disco agora (o "pode publicar"). */
function authorizeFromDisk(dir: string, destinations: string[]): CorteSpec {
  const spec = readSpec(dir);
  const next = withCortePublishAuthorization(spec, destinations, corteContentFingerprint(dir, spec), T1).spec;
  writeSpec(dir, next);
  return next;
}

/** O filho do timer: o `--only` pode sair com o conteúdo do disco agora? */
function timerChildRefusal(dir: string, only: string[]) {
  const spec = readSpec(dir);
  return corteRunAuthorizationError(spec, only, corteContentFingerprint(dir, spec));
}

/** ffmpeg falso: o "1º frame" é um JPEG cujo corpo é o conteúdo do vídeo (capa muda com o vídeo). */
const fakeFfmpeg: CorteFirstFrameIo = {
  runFfmpeg: (args) => {
    const video = args[args.indexOf("-i") + 1];
    const out = args[args.length - 1];
    writeFileSync(out, Buffer.concat([Buffer.from([0xff, 0xd8]), readFileSync(video)]));
    return { ok: true };
  },
};

describe("#15668 item 1: capa do 1º frame com --video", () => {
  it("rebaseia video_sha256 e cover_sha256 de quem tem vídeo próprio; o filho do timer aceita", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "ig.mp4" } }, { "main.mp4": "mp4-main", "ig.mp4": "mp4-ig", "new.mp4": "mp4-new" });
    try {
      refreshCorteFirstFrameCovers(fakeFfmpeg, { dir, spec: readSpec(dir), log: () => {} });
      const coverBefore = sha(readFileSync(join(dir, SHORT_COVER_FILE)));
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "new.mp4") }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r), now: () => new Date(T2), firstFrameCover: fakeFfmpeg });
      const spec = readSpec(dir);
      const coverAfter = sha(readFileSync(join(dir, SHORT_COVER_FILE)));
      assert.notEqual(coverAfter, coverBefore, "pré-condição: a capa do 1º frame do vídeo comum foi regerada");
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts"]]);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["instagram"]);
      assert.equal(spec.publish_confirmed_content?.video_sha256, sha("mp4-new"));
      assert.equal(spec.publish_confirmed_content?.cover_sha256, coverAfter);
      assert.equal(timerChildRefusal(dir, ["instagram"]), null);
    } finally {
      cleanup(dir);
    }
  });

  it("--video com --cover na mesma rodada: a capa manual vale para todos, não é rebaseada e derruba quem tem vídeo próprio", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "ig.mp4" } }, { "main.mp4": "mp4-main", "ig.mp4": "mp4-ig", "new.mp4": "mp4-new", "manual.jpg": "jpg-manual" });
    try {
      writeFileSync(join(dir, SHORT_COVER_FILE), "jpg-old");
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "new.mp4"), cover: join(dir, "manual.jpg") }, positionalDate: "", log: () => {}, now: () => new Date(T2) });
      const spec = readSpec(dir);
      assert.equal(corteAuthorizedDestinations(spec), null, "a capa nova não herda o \"pode publicar\"");
      assert.deepEqual(corteRevokedDestinations(spec), ["youtube_shorts", "instagram"]);
      assert.equal(spec.publish_revoked_reason_kind, "content");
    } finally {
      cleanup(dir);
    }
  });
});

describe("#15668 item 1 + 4: --video e --video-for na mesma rodada", () => {
  it("cai quem usa o vídeo comum e quem teve o vídeo próprio trocado; o motivo separa comum de próprio", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "ig.mp4", x: "x.mp4" } }, { "main.mp4": "mp4-main", "ig.mp4": "mp4-ig", "ig2.mp4": "mp4-ig2", "x.mp4": "mp4-x", "new.mp4": "mp4-new" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram", "x"]);
      const revs: CorteRevocation[] = [];
      prepareCorteRun({
        slug: SLUG,
        dir,
        values: { video: join(dir, "new.mp4"), "video-for": `instagram=${join(dir, "ig2.mp4")}` },
        positionalDate: "",
        log: () => {},
        onRevoked: (r) => revs.push(r),
        now: () => new Date(T2),
      });
      const spec = readSpec(dir);
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts", "instagram"]]);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["x"]);
      const reason = revs[0].reason;
      // instagram tem vídeo próprio: nunca entra na lista do "vídeo comum".
      assert.match(reason, /^o vídeo comum de youtube_shorts e o vídeo próprio de instagram mudaram/);
      assert.equal(spec.publish_confirmed_content?.video_sha256, sha("mp4-new"));
      assert.equal(timerChildRefusal(dir, ["x"]), null);
    } finally {
      cleanup(dir);
    }
  });

  it("corteVideoRevocationReason: só comum, só próprio, os dois", () => {
    assert.equal(corteVideoRevocationReason(["youtube_shorts"], [], ["video"]), "o vídeo comum de youtube_shorts mudou (video)");
    assert.equal(corteVideoRevocationReason([], ["instagram"], ["videos"]), "o vídeo próprio de instagram mudou (videos)");
    assert.equal(
      corteVideoRevocationReason(["youtube_shorts"], ["instagram"], ["video", "videos"]),
      "o vídeo comum de youtube_shorts e o vídeo próprio de instagram mudaram (video, videos)",
    );
  });
});

describe("#15668 item 1: todos os destinos com vídeo próprio (scope=[])", () => {
  it("--video não derruba ninguém e rebaseia o vídeo comum", () => {
    const dir = corteDir({ ...BASE, videos: { youtube_shorts: "yt.mp4", instagram: "ig.mp4" } }, { "main.mp4": "mp4-main", "yt.mp4": "mp4-yt", "ig.mp4": "mp4-ig", "new.mp4": "mp4-new" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "new.mp4") }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r), now: () => new Date(T2) });
      const spec = readSpec(dir);
      assert.deepEqual(revs, []);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["youtube_shorts", "instagram"]);
      assert.deepEqual(corteRevokedDestinations(spec), []);
      assert.equal(spec.publish_confirmed_content?.video_sha256, sha("mp4-new"));
      assert.equal(timerChildRefusal(dir, ["youtube_shorts", "instagram"]), null);
    } finally {
      cleanup(dir);
    }
  });
});

describe("#15668 item 2: --from-drive rebaseia como o --video", () => {
  it("caminho novo: a queda de prepareCorteRun tem escopo e a reconferência pós-download não derruba o destino de vídeo próprio", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "ig.mp4" } }, { "main.mp4": "mp4-main", "ig.mp4": "mp4-ig" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      const io = { log: () => {}, onRevoked: (r: CorteRevocation) => revs.push(r) };
      prepareCorteRun({ slug: SLUG, dir, values: { "from-drive": "abcdefghijklmnop" }, positionalDate: "", ...io, now: () => new Date(T2) });
      // O download do run-drive grava o vídeo comum na pasta do corte.
      writeFileSync(join(dir, corteVideoFileName(SLUG)), "mp4-drive");
      const spec = syncCorteAfterDriveDownload(dir, T2, io);
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts"]]);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["instagram"]);
      assert.equal(readSpec(dir).publish_confirmed_content?.video_sha256, sha("mp4-drive"));
      assert.equal(timerChildRefusal(dir, ["instagram"]), null);
    } finally {
      cleanup(dir);
    }
  });

  it("mesmo caminho, bytes novos: só cai quem usa o vídeo comum, com motivo de vídeo comum", () => {
    const file = corteVideoFileName(SLUG);
    const dir = corteDir({ ...BASE, video: file, videos: { instagram: "ig.mp4" } }, { [file]: "mp4-old", "ig.mp4": "mp4-ig" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      const io = { log: () => {}, onRevoked: (r: CorteRevocation) => revs.push(r) };
      prepareCorteRun({ slug: SLUG, dir, values: { "from-drive": "abcdefghijklmnop" }, positionalDate: "", ...io, now: () => new Date(T2) });
      assert.equal(revs.length, 0, "pré-condição: o plano não mudou (mesmo caminho)");
      writeFileSync(join(dir, file), "mp4-new");
      const spec = syncCorteAfterDriveDownload(dir, T2, io);
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts"]]);
      assert.match(revs[0].reason, /o vídeo comum de youtube_shorts/);
      assert.equal(revs[0].reason_kind, "content");
      assert.deepEqual(corteAuthorizedDestinations(spec), ["instagram"]);
      assert.equal(readSpec(dir).publish_confirmed_content?.video_sha256, sha("mp4-new"));
    } finally {
      cleanup(dir);
    }
  });

  it("mesmos bytes: ninguém cai", () => {
    const file = corteVideoFileName(SLUG);
    const dir = corteDir({ ...BASE, video: file, videos: { instagram: "ig.mp4" } }, { [file]: "mp4-same", "ig.mp4": "mp4-ig" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      const spec = syncCorteAfterDriveDownload(dir, T2, { log: () => {}, onRevoked: (r) => revs.push(r) });
      assert.deepEqual(revs, []);
      assert.deepEqual(corteAuthorizedDestinations(spec), ["youtube_shorts", "instagram"]);
    } finally {
      cleanup(dir);
    }
  });
});

describe("#15668 item 3: vídeo comum novo ausente nesta máquina", () => {
  it("não derruba quem tem vídeo próprio quando o arquivo chega depois (timer)", () => {
    const dir = corteDir({ ...BASE, videos: { instagram: "ig.mp4" } }, { "main.mp4": "mp4-main", "ig.mp4": "mp4-ig" });
    try {
      authorizeFromDisk(dir, ["youtube_shorts", "instagram"]);
      const revs: CorteRevocation[] = [];
      prepareCorteRun({ slug: SLUG, dir, values: { video: join(dir, "later.mp4") }, positionalDate: "", log: () => {}, onRevoked: (r) => revs.push(r), now: () => new Date(T2) });
      assert.deepEqual(revs.map((r) => r.destinations), [["youtube_shorts"]]);
      assert.deepEqual(corteAuthorizedDestinations(readSpec(dir)), ["instagram"]);
      assert.equal(readSpec(dir).publish_confirmed_content?.video_sha256, sha("mp4-main"), "sem o arquivo não há sha para rebasear");
      // O OneDrive traz o vídeo comum novo; o timer confere instagram.
      writeFileSync(join(dir, "later.mp4"), "mp4-later");
      assert.equal(timerChildRefusal(dir, ["instagram"]), null);
    } finally {
      cleanup(dir);
    }
  });

  it("corteContentCheck: o vídeo comum não conta quando todos os destinos têm vídeo próprio; conta com um destino sem", () => {
    const approved = { video_sha256: sha("a"), cover_sha256: null, videos_sha256: { instagram: sha("ig") } };
    const current = { video_sha256: sha("b"), cover_sha256: null, videos_sha256: { instagram: sha("ig") } };
    assert.deepEqual(corteContentCheck(approved, current, ["instagram"]), { kind: "ok" });
    assert.equal(corteContentCheck(approved, current, ["youtube_shorts", "instagram"]).kind, "changed");
    assert.equal(corteContentCheck(approved, current, null).kind, "changed", "sem escopo confere todos");
    assert.equal(corteContentCheck(approved, current, []).kind, "changed", "escopo vazio não vale como 'todos com vídeo próprio'");
    // Vídeo próprio trocado segue contando.
    assert.equal(corteContentCheck(approved, { ...current, videos_sha256: { instagram: sha("ig2") } }, ["instagram"]).kind, "changed");
  });
});
