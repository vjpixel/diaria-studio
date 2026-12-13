/**
 * test/shorts-corte-guided-sem-mp4-15491.test.ts (#15491)
 *
 * O Instagram guiado do corte (vídeo acima do teto da API na conta autora) não
 * pode depender do mp4 estar no disco do 300. O mp4 não chega ao 300 pelo
 * `data/` (#15477) e o vídeo do Instagram guiado nem sobe ao R2 (o dono dele é
 * o agente, não o timer). Antes, sem o arquivo, `corteGuidedTimerDestinations`
 * devolvia `[]`, o Instagram voltava para o `run` do filho e
 * `corteApprovalCheck` alarmava `missing-video` em TODOS os destinos pendentes
 * (YouTube, LinkedIn, Threads), de hora em hora, até o `late`.
 *
 * O `--publish` confirmado grava a duração do vídeo do Instagram na impressão
 * digital aprovada (`publish_confirmed_content.instagram_duration_seconds`) e o
 * timer decide "guiado" por ela quando o arquivo falta. Diferente do teste do
 * #15411, aqui o mp4 do Instagram NÃO é gravado na pasta.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  corteGuidedTimerDestinations,
  runCorteTimerFor,
  type CorteGuidedInstagramDeps,
  type CorteTimerAlarmKey,
  type CorteTimerRunDeps,
} from "../scripts/shorts-corte-timer.ts";
import { CORTE_SPEC_FILE, parseCorteSpec, withCortePublishAuthorization, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";
import { authorizeCortePublish } from "../scripts/publish-shorts/run-corte.ts";
import { restoreCorteAuthorizationAfterUpdate } from "../scripts/publish-shorts/corte.ts";

const SLUG = "quiz-e-dica-2";
const AT = "2026-12-12T21:00:00.000Z"; // 18:00 BRT de 261212
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const MIN = 60_000;
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const shorts = {
  facebook_pages: ["diaria"],
  instagram: true,
  instagram_author_page: null,
  linkedin_profile: true,
  linkedin_page_repost: false,
  x: false,
  threads_profile: true,
  linkedin_profile_via_timer: true,
  threads_profile_via_timer: true,
  instagram_backend: "timer-300",
  instagram_api_max_seconds_by_account: { diaria: null, vjpixel: 40 },
  corte_via_timer: true,
};
const CONFIG = { publishing: { shorts } };
const IG_CAPTION = "Qual é o seu nível de domínio de IA?\n\nComente QUIZ que eu te mando o link.";

/** Corte com o Instagram próprio (`--video-for instagram=...`) de 55 s, autorizado no Neo. */
const SPEC: CorteSpec = {
  slug: SLUG,
  date: "261212",
  hhmm: "18:00",
  title: "Qual é o seu nível de domínio de IA?",
  hook: "Criei um quiz que mede seu nível de domínio de IA e explica cada resposta.",
  video: "quiz.mp4",
  videos: { instagram: "quiz--instagram.mp4" },
  captions: { instagram: IG_CAPTION },
  instagram_author_page: "vjpixel",
  instagram_collaborators: ["diar.ia.br"],
  publish_confirmed_at: "2026-12-12T17:14:34.176Z",
  publish_confirmed_destinations: ["instagram", "linkedin_profile", "threads_profile"],
  publish_confirmed_content: {
    video_sha256: sha("mp4"),
    cover_sha256: null,
    videos_sha256: { instagram: sha("ig-mp4") },
    instagram_duration_seconds: 55,
  },
};

/** A pasta do corte como o 300 a vê: o vídeo comum chegou, o do Instagram não. */
function corteDirOn300(spec: CorteSpec = SPEC, opts: { commonVideo?: boolean } = {}): string {
  const root = mkdtempSync(join(tmpdir(), "corte-guided-15491-"));
  const dir = join(root, SLUG);
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(spec));
  if (opts.commonVideo !== false) writeFileSync(join(dir, spec.video), "mp4");
  writeFileSync(join(dir, "_internal", "06-shorts-published.json"), JSON.stringify({ aammdd: spec.date, entries: [] }));
  return dir;
}

describe("#15491 Instagram guiado sem o mp4 no 300", () => {
  it("cenário da issue: o filho roda sem o instagram, sem missing-video em ninguém, e o Reel é procurado na conta", async () => {
    const dir = corteDirOn300();
    const alarms: Array<{ destination: string; key: CorteTimerAlarmKey; reason: string }> = [];
    const spawned: string[][] = [];
    const reads: string[] = [];
    const durationReads: string[] = [];
    const guidedInstagram: CorteGuidedInstagramDeps = {
      readMedia: async (authorPage) => {
        reads.push(String(authorPage));
        return { data: [], windowCovered: true, account: "@vjpixel" };
      },
    };
    const deps: CorteTimerRunDeps = {
      config: CONFIG,
      now: at(10 * MIN),
      notify: { cwd: dir },
      r2: null,
      videoDurationSeconds: (p) => {
        durationReads.push(p);
        return 55;
      },
      guidedInstagram,
      alarm: async (_d, _s, destination, key, reason) => {
        alarms.push({ destination, key, reason });
        return true;
      },
      runScript: (a) => {
        spawned.push(a);
        return { status: 0, stdout: "{}", stderr: "" };
      },
    };
    await runCorteTimerFor(dir, false, deps);
    assert.deepEqual(alarms.filter((a) => a.key === "missing-video"), [], "sem missing-video: o Instagram guiado não entra no run do filho");
    assert.equal(alarms.some((a) => a.destination === "instagram"), false);
    assert.equal(spawned.length, 1, "os destinos de API saem nesta execução");
    assert.equal(spawned[0][spawned[0].indexOf("--only") + 1], "linkedin_profile,threads_profile");
    assert.deepEqual(reads, ["vjpixel"], "o timer procura o Reel guiado na conta autora");
    assert.deepEqual(durationReads, [], "sem o arquivo, a duração vem do que foi aprovado");
  });

  it("vídeo comum no Instagram e ausente antes da recuperação do R2: guiado pela duração aprovada", () => {
    const spec: CorteSpec = { ...SPEC, videos: undefined, publish_confirmed_content: { video_sha256: sha("mp4"), cover_sha256: null, instagram_duration_seconds: 55 } };
    delete spec.videos;
    const dir = corteDirOn300(spec, { commonVideo: false });
    assert.deepEqual(corteGuidedTimerDestinations(dir, spec, { config: CONFIG, now: at(10 * MIN) }), ["instagram"]);
  });

  it("duração aprovada dentro do teto: não é guiado (segue pela API e pelo R2)", () => {
    const spec: CorteSpec = { ...SPEC, publish_confirmed_content: { ...SPEC.publish_confirmed_content!, instagram_duration_seconds: 30 } };
    assert.deepEqual(corteGuidedTimerDestinations(corteDirOn300(spec), spec, { config: CONFIG, now: at(10 * MIN) }), []);
  });

  it("autorização antiga sem a duração e sem o arquivo: comportamento de antes (não guiado)", () => {
    const { instagram_duration_seconds: _d, ...content } = SPEC.publish_confirmed_content!;
    const spec: CorteSpec = { ...SPEC, publish_confirmed_content: content };
    assert.deepEqual(corteGuidedTimerDestinations(corteDirOn300(spec), spec, { config: CONFIG, now: at(10 * MIN) }), []);
  });

  it("arquivo presente: a duração medida vale sobre a aprovada", () => {
    const dir = corteDirOn300();
    writeFileSync(join(dir, "quiz--instagram.mp4"), "ig-mp4");
    assert.deepEqual(corteGuidedTimerDestinations(dir, SPEC, { config: CONFIG, now: at(10 * MIN), videoDurationSeconds: () => 30 }), []);
  });
});

describe("#15491 o --publish confirmado grava a duração do vídeo do Instagram", () => {
  const { publish_confirmed_at: _a, publish_confirmed_destinations: _d, publish_confirmed_content: _c, ...UNAUTHORIZED } = SPEC;

  it("authorizeCortePublish grava instagram_duration_seconds no corte.json", () => {
    const dir = corteDirOn300(UNAUTHORIZED as CorteSpec);
    const refused = authorizeCortePublish({
      corte: UNAUTHORIZED as CorteSpec,
      dir,
      file: Buffer.from("mp4"),
      coverBytes: null,
      destinationVideoHashes: { instagram: sha("ig-mp4") },
      instagramDurationSeconds: 55,
      coverUnreadable: undefined,
      requireCorteAuth: false,
      onlyArg: "instagram,linkedin_profile,threads_profile",
      onlyList: ["instagram", "linkedin_profile", "threads_profile"],
      known: new Set(["instagram", "linkedin_profile", "threads_profile", "youtube_shorts"]),
      publishedEntries: [],
    });
    assert.equal(refused, null);
    const written = parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
    assert.equal(written.publish_confirmed_content?.instagram_duration_seconds, 55);
  });

  it("re-autorizar uma autorização antiga (sem a duração) com o mesmo conteúdo grava a duração", () => {
    const { instagram_duration_seconds: _x, ...content } = SPEC.publish_confirmed_content!;
    const old = withCortePublishAuthorization(UNAUTHORIZED as CorteSpec, ["instagram"], content, "2026-12-12T10:00:00.000Z").spec;
    assert.equal(old.publish_confirmed_content?.instagram_duration_seconds, undefined);
    const next = withCortePublishAuthorization(old, ["instagram"], SPEC.publish_confirmed_content!, "2026-12-12T11:00:00.000Z");
    assert.equal(next.changed, true);
    assert.equal(next.spec.publish_confirmed_content?.instagram_duration_seconds, 55);
  });

  it("duração ilegível (null) não é gravada", () => {
    const dir = corteDirOn300(UNAUTHORIZED as CorteSpec);
    authorizeCortePublish({
      corte: UNAUTHORIZED as CorteSpec, dir, file: Buffer.from("mp4"), coverBytes: null,
      destinationVideoHashes: { instagram: sha("ig-mp4") }, instagramDurationSeconds: null,
      coverUnreadable: undefined, requireCorteAuth: false, onlyArg: "instagram", onlyList: ["instagram"],
      known: new Set(["instagram"]),
      publishedEntries: [],
    });
    const written = parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
    assert.ok(written.publish_confirmed_at);
    assert.equal("instagram_duration_seconds" in (written.publish_confirmed_content ?? {}), false);
  });

  it("o --update-scheduled que devolve o \"pode publicar\" (queda plan) mantém a duração aprovada", () => {
    const { publish_confirmed_at: _a2, publish_confirmed_destinations: _d2, publish_confirmed_content: approved, ...rest } = SPEC;
    const revoked = {
      ...rest,
      publish_revoked_at: "2026-12-12T18:00:00.000Z",
      publish_revoked_destinations: ["instagram", "linkedin_profile", "threads_profile"],
      publish_revoked_reason_kind: "plan",
      publish_revoked_content: approved,
    } as CorteSpec;
    const dir = corteDirOn300(revoked);
    writeFileSync(join(dir, "quiz--instagram.mp4"), "ig-mp4");
    const r = restoreCorteAuthorizationAfterUpdate(dir, "2026-12-12T18:30:00.000Z", new Set(["instagram", "linkedin_profile", "threads_profile"]), null, () => {});
    assert.equal(r.restored, true);
    const written = parseCorteSpec(readFileSync(join(dir, CORTE_SPEC_FILE), "utf8"), "corte.json");
    assert.equal(written.publish_confirmed_content?.instagram_duration_seconds, 55);
  });

  it("parseCorteSpec recusa duração malformada", () => {
    for (const bad of [-1, 0, "55", Number.POSITIVE_INFINITY]) {
      const raw = JSON.stringify({ ...SPEC, publish_confirmed_content: { ...SPEC.publish_confirmed_content, instagram_duration_seconds: bad } });
      // Infinity vira null no JSON.stringify: null também é recusado.
      assert.throws(() => parseCorteSpec(raw, "corte.json"), /instagram_duration_seconds|publish_confirmed_content/);
    }
  });
});
