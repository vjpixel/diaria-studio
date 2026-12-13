/**
 * #15478: a capa do 1º frame por destino (`04-youtube-short-capa--{destino}.jpg`,
 * #15476) fica fora da impressão digital do "pode publicar" (#11912). Trocada à
 * mão depois da geração, o envio a recusa (o sha256 não bate com o sidecar) e o
 * destino sai com o frame automático. Antes: só um `[aviso]` no stderr do filho
 * do timer, e o timer dava o destino como `done` (sem alarme). Agora a recusa
 * vira aviso no resultado do destino e alarme `cover-rejected` do timer.
 *
 * Escolha da issue: a opção menor (alarme), sem mexer no contrato da #11912.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CORTE_COVER_REJECTED_WARNING,
  corteCoverRejectedWarning,
  corteDestinationCoverFile,
  readCorteFirstFrameCovers,
  refreshCorteFirstFrameCovers,
  type CorteFirstFrameIo,
} from "../scripts/lib/diaria/corte-first-frame-cover.ts";
import { SHORT_COVER_FILE } from "../scripts/lib/diaria/short-cover.ts";
import { CORTE_SPEC_FILE, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { withCoverRejectedWarnings } from "../scripts/publish-shorts/run.ts";
import { shortsResult } from "../scripts/publish-shorts/send-context.ts";
import { buildCorteTimerAlarm, corteAlarmSeverity, interpretCorteTimerOutput } from "../scripts/shorts-corte-timer.ts";

const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const SLUG = "ia-em-1-minuto-15478";
const SPEC: CorteSpec = {
  slug: SLUG,
  date: "261213",
  hhmm: "12:00",
  title: "Capa por destino",
  hook: "Gancho.",
  video: `${SLUG}--tiktok.mp4`,
  videos: { instagram: `${SLUG}--instagram.mp4` },
};

/** ffmpeg falso: o "JPEG" é o cabeçalho + o conteúdo do vídeo. */
const fakeIo: CorteFirstFrameIo = {
  runFfmpeg: (args) => {
    const video = args[args.indexOf("-i") + 1]!;
    writeFileSync(args.at(-1)!, Buffer.concat([JPEG_HEAD, readFileSync(video)]));
    return { ok: true };
  },
};

function corteDirWithCovers(): string {
  const dir = join(mkdtempSync(join(tmpdir(), "corte-15478-")), SLUG);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(SPEC, null, 2));
  writeFileSync(join(dir, `${SLUG}--tiktok.mp4`), "video-tiktok");
  writeFileSync(join(dir, `${SLUG}--instagram.mp4`), "video-instagram");
  refreshCorteFirstFrameCovers(fakeIo, { dir, spec: SPEC, log: () => {} });
  return dir;
}

describe("#15478 capa do 1º frame trocada à mão: recusa com alarme", () => {
  it("a leitura marca a capa por destino trocada como recusada (antes: só um [aviso] no stderr)", () => {
    const dir = corteDirWithCovers();
    // O editor troca a capa do Instagram à mão depois da geração (fora da impressão digital).
    writeFileSync(join(dir, corteDestinationCoverFile("instagram")), Buffer.concat([JPEG_HEAD, Buffer.from("capa-a-mao")]));
    const log: string[] = [];
    const covers = readCorteFirstFrameCovers(dir, readFileSync(join(dir, SHORT_COVER_FILE)), (l) => log.push(l));
    assert.equal(covers.origin, "first_frame", "a capa do vídeo padrão segue a gerada");
    assert.deepEqual(Object.keys(covers.covers), ["default"]);
    assert.match(covers.rejected?.instagram ?? "", /sha256.*frame automático/);
    assert.ok(log.some((l) => /\[aviso\].*instagram/.test(l)));

    const ig = corteCoverRejectedWarning(covers, { destination: "instagram", ownVideo: true });
    assert.ok(ig?.startsWith(CORTE_COVER_REJECTED_WARNING));
    // Destino do vídeo padrão (a capa `default` está intacta): nada a avisar.
    assert.equal(corteCoverRejectedWarning(covers, { destination: "facebook:diaria", ownVideo: false }), null);
    assert.equal(corteCoverRejectedWarning(null, { destination: "instagram", ownVideo: true }), null);
    assert.equal(corteCoverRejectedWarning({ ...covers, origin: "manual" }, { destination: "instagram", ownVideo: true }), null);
  });

  it("capas intactas: nada recusado (o caso comum não alarma)", () => {
    const dir = corteDirWithCovers();
    const covers = readCorteFirstFrameCovers(dir, readFileSync(join(dir, SHORT_COVER_FILE)));
    assert.equal(covers.rejected, undefined);
    assert.equal(corteCoverRejectedWarning(covers, { destination: "instagram", ownVideo: true }), null);
  });

  it("o aviso entra só no resultado `sent` do destino recusado", () => {
    const entry = { destination: "instagram", status: "published" as const, id: "ig1", url: "https://www.instagram.com/reel/x", at: "t" };
    const results = [
      shortsResult.sent("instagram", entry, { warnings: ["outro aviso"] }),
      shortsResult.failed("threads_profile", "falhou"),
      shortsResult.sent("facebook:diaria", { ...entry, destination: "facebook:diaria" }),
    ];
    const w = `${CORTE_COVER_REJECTED_WARNING}: trocada`;
    const out = withCoverRejectedWarnings(results, new Map([["instagram", w], ["threads_profile", w]]));
    assert.deepEqual(out[0]!.warnings, ["outro aviso", w]);
    assert.equal(out[1]!.warnings, undefined, "destino que falhou não ganha o aviso da capa");
    assert.equal(out[2]!.warnings, undefined);
  });

  it("o timer do corte lê o aviso e alarma cover-rejected (antes: done em silêncio)", () => {
    const entry = { destination: "instagram", status: "published", id: "ig1", url: "https://www.instagram.com/reel/x", at: "t" };
    const out = (warnings: string[]) => JSON.stringify({ dry_run: false, results: [{ destination: "instagram", status: "sent", ok: true, entry, warnings }] });
    const [alarmed] = interpretCorteTimerOutput(0, out([`${CORTE_COVER_REJECTED_WARNING}: trocada à mão`]), ["instagram"]);
    assert.equal(alarmed!.kind, "alarm");
    assert.equal((alarmed as { key: string }).key, "cover-rejected");
    assert.match(alarmed!.detail, /frame automático.*trocada à mão/);
    const [ok] = interpretCorteTimerOutput(0, out([]), ["instagram"]);
    assert.equal(ok!.kind, "done");
  });

  it("o alarme diz que o post saiu, que não é para postar de novo e como pôr a capa própria; urgência de ação", () => {
    const a = buildCorteTimerAlarm({ spec: SPEC, destination: "instagram", key: "cover-rejected", reason: "x" });
    assert.match(a.subject, /instagram saiu sem a capa/);
    assert.match(a.body, /NÃO é para postar de novo/);
    assert.match(a.body, /--cover JPG/);
    assert.equal(corteAlarmSeverity("cover-rejected"), "acao");
  });

  it("fiação: o laço do --publish calcula a recusa por destino (fora da Buffer) e o timer não conta o alarme como falha", () => {
    const run = readFileSync(join(import.meta.dirname, "..", "scripts/publish-shorts/run.ts"), "utf8");
    const gate = run.indexOf('if (item.action !== "publish" && item.action !== "enqueue") continue;');
    const call = run.indexOf("corteCoverRejectedWarning(firstFrameCovers");
    assert.ok(gate > 0 && call > gate, "a recusa é calculada depois do desvio da Buffer (só destinos de API)");
    assert.ok(run.indexOf("withCoverRejectedWarnings(results, coverRejected)") < run.indexOf("const summary = {"), "o aviso entra antes do JSON final");
    const timer = readFileSync(join(import.meta.dirname, "..", "scripts/shorts-corte-timer.ts"), "utf8");
    assert.match(timer, /o\.key !== "late" && o\.key !== "cover-rejected"/);
  });
});
