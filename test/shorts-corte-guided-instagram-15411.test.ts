/**
 * test/shorts-corte-guided-instagram-15411.test.ts (#15411)
 *
 * O timer do corte registra sozinho o Reel do Instagram que saiu pelo passo
 * guiado (vídeo acima do teto da API na conta autora, agendado à mão no
 * instagram.com). Sem rede: a leitura da conta (`readMedia`), o alarme e o
 * publish-shorts são injetados; as respostas são fixtures do `/media` da Graph.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCorteTimerAlarm,
  corteAlarmSeverity,
  corteGuidedTimerDestinations,
  decideCorteTimerRun,
  runCorteTimerFor,
  type CorteGuidedInstagramDeps,
  type CorteTimerAlarmKey,
  type CorteTimerRunDeps,
} from "../scripts/shorts-corte-timer.ts";
import {
  CORTE_GUIDED_IG_WINDOW_MS,
  corteGuidedCaptionMatches,
  corteInstagramAuthorPage,
  corteInstagramGuidedReason,
  decideCorteGuidedInstagram,
} from "../scripts/lib/diaria/corte-guided-instagram.ts";
import { CORTE_SPEC_FILE, type CorteSpec } from "../scripts/lib/diaria/short-corte.ts";

const SLUG = "quiz-e-dica-1";
const AT = "2026-12-12T21:00:00.000Z"; // 18:00 BRT de 261212
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const MIN = 60_000;
const HOUR = 60 * MIN;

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

const IG_CAPTION =
  "Qual é o seu nível de domínio de IA?\n\nMuita gente usa o Gemini, o ChatGPT ou o Claude todo dia e não sabe em que nível está.\n\nComente QUIZ que eu te mando o link.\n\n#InteligenciaArtificial #Claude";

const SPEC: CorteSpec = {
  slug: SLUG,
  date: "261212",
  hhmm: "18:00",
  title: "Qual é o seu nível de domínio de IA?",
  hook: "Criei um quiz que mede seu nível de domínio de IA e explica cada resposta.",
  video: "quiz.mp4",
  captions: { instagram: IG_CAPTION },
  instagram_author_page: "vjpixel",
  instagram_collaborators: ["diar.ia.br"],
  publish_confirmed_at: "2026-12-12T17:14:34.176Z",
  publish_confirmed_destinations: ["instagram", "linkedin_profile", "threads_profile"],
  publish_confirmed_content: { video_sha256: createHash("sha256").update("mp4").digest("hex"), cover_sha256: null },
};

/** Mídia no formato do `/{ig-user}/media` (fields id,permalink,timestamp,media_product_type,media_type,caption). */
const reel = (id: string, ts: string, caption: string, over: Record<string, unknown> = {}) => ({
  id,
  permalink: `https://www.instagram.com/reel/${id}/`,
  timestamp: ts,
  media_product_type: "REELS",
  media_type: "VIDEO",
  caption,
  ...over,
});
const OTHER = reel("OUTRO", "2026-12-12T15:00:05+0000", "Dica do dia: atalho no ChatGPT");

describe("#15411 casamento do Reel guiado (puro)", () => {
  it("um candidato: registra com permalink + id (como o --mark)", () => {
    const d = decideCorteGuidedInstagram({
      media: { data: [reel("R1", "2026-12-12T21:00:12+0000", IG_CAPTION), OTHER], windowCovered: true },
      expected: { caption: IG_CAPTION, title: SPEC.title },
      atIso: AT,
    });
    assert.equal(d.kind, "register");
    if (d.kind !== "register") return;
    assert.deepEqual(d.entry, { destination: "instagram", status: "published", id: "R1", url: "https://www.instagram.com/reel/R1/", scheduled_at: null, at: "2026-12-12T21:00:12.000Z" });
  });

  it("nenhum: mídia de outro tema, foto com a legenda certa, e Reel do corte fora da janela não contam", () => {
    const d = decideCorteGuidedInstagram({
      media: {
        data: [
          OTHER,
          reel("FOTO", "2026-12-12T21:00:00+0000", IG_CAPTION, { media_product_type: "FEED", media_type: "IMAGE" }),
          reel("CEDO", "2026-12-12T17:00:00+0000", IG_CAPTION),
        ],
        windowCovered: true,
      },
      expected: { caption: IG_CAPTION, title: SPEC.title },
      atIso: AT,
    });
    assert.equal(d.kind, "none");
    // O Reel com a legenda fora da janela vai pros candidatos do alarme; a foto não.
    assert.deepEqual(d.candidates.map((c) => c.id), ["CEDO"]);
  });

  it("dois: ambíguo, nada gravado, os dois listados", () => {
    const d = decideCorteGuidedInstagram({
      media: { data: [reel("R2", "2026-12-12T21:30:00+0000", IG_CAPTION), reel("R1", "2026-12-12T21:00:00+0000", IG_CAPTION)], windowCovered: true },
      expected: { caption: IG_CAPTION, title: SPEC.title },
      atIso: AT,
    });
    assert.equal(d.kind, "ambiguous");
    assert.deepEqual(d.candidates.map((c) => c.id), ["R2", "R1"]);
  });

  it("leitura que parou no teto de páginas: não registra nem um match único", () => {
    const d = decideCorteGuidedInstagram({
      media: { data: [reel("R1", "2026-12-12T21:00:00+0000", IG_CAPTION)], windowCovered: false },
      expected: { caption: IG_CAPTION, title: SPEC.title },
      atIso: AT,
    });
    assert.equal(d.kind, "incomplete");
  });

  it("Reel sem permalink: não registra (o registro precisa da URL)", () => {
    const d = decideCorteGuidedInstagram({
      media: { data: [reel("R1", "2026-12-12T21:00:00+0000", IG_CAPTION, { permalink: undefined })], windowCovered: true },
      expected: { caption: IG_CAPTION, title: SPEC.title },
      atIso: AT,
    });
    assert.equal(d.kind, "none");
  });

  it("legenda: igual, começando pelo 1º parágrafo ou pelo título casa; prefixo curto não", () => {
    const expected = { caption: IG_CAPTION, title: SPEC.title };
    assert.equal(corteGuidedCaptionMatches(IG_CAPTION.replace(/\n/g, "  \n"), expected), true);
    assert.equal(corteGuidedCaptionMatches("Qual é o seu nível de domínio de IA?\n\nTexto editado no app.", expected), true);
    assert.equal(corteGuidedCaptionMatches("qual é o seu NÍVEL de domínio de IA? e mais", { title: SPEC.title }), true);
    assert.equal(corteGuidedCaptionMatches("Outra legenda", expected), false);
    assert.equal(corteGuidedCaptionMatches("Quiz! e mais coisa", { title: "Quiz!" }), false);
    assert.equal(corteGuidedCaptionMatches(undefined, expected), false);
  });

  it("janela: ±90 min do horário", () => {
    assert.equal(CORTE_GUIDED_IG_WINDOW_MS, 90 * MIN);
    const d = decideCorteGuidedInstagram({
      media: { data: [reel("R1", "2026-12-12T22:29:00+0000", IG_CAPTION)], windowCovered: true },
      expected: { caption: IG_CAPTION },
      atIso: AT,
    });
    assert.equal(d.kind, "register");
  });

  it("guiado: o vídeo acima do teto da conta autora (a do corte, não a da config)", () => {
    assert.equal(corteInstagramAuthorPage(CONFIG, SPEC), "vjpixel");
    assert.equal(corteInstagramAuthorPage(CONFIG, { instagram_author_page: undefined }), null);
    assert.match(corteInstagramGuidedReason(CONFIG, SPEC, 55) ?? "", /55\.0 s .*vjpixel/);
    assert.equal(corteInstagramGuidedReason(CONFIG, SPEC, 38), null);
    // Autora da config (@diar.ia.br, sem teto): cabe na API.
    assert.equal(corteInstagramGuidedReason(CONFIG, { ...SPEC, instagram_author_page: undefined }, 55), null);
    // Duração ilegível: a API decide (não é guiado).
    assert.equal(corteInstagramGuidedReason(CONFIG, SPEC, null), null);
  });
});

describe("#15411 decisão do timer com o Instagram guiado", () => {
  const decide = (now: Date, guided?: string[]) => decideCorteTimerRun({ config: CONFIG, spec: SPEC, registryRaws: [], ...(guided ? { guided } : {}), now });

  it("no horário: o guiado sai de pending (o filho não o publica) e vai para `guided`", () => {
    const d = decide(at(10 * MIN), ["instagram"]);
    assert.equal(d.kind, "publish");
    if (d.kind !== "publish") return;
    assert.deepEqual(d.pending, ["linkedin_profile", "threads_profile"]);
    assert.deepEqual(d.guided, ["instagram"]);
  });

  it("3 h depois: sem `late` do Instagram guiado (antes: late à toa)", () => {
    const d = decide(at(4 * HOUR), ["instagram"]);
    assert.equal(d.kind, "late");
    if (d.kind !== "late") return;
    assert.deepEqual(d.pending, ["linkedin_profile", "threads_profile"]);
    assert.deepEqual(d.guided, ["instagram"]);
    // Sem o guiado, o Instagram entrava no late.
    const before = decide(at(4 * HOUR));
    assert.ok(before.kind === "late" && before.pending.includes("instagram"));
  });

  it("só o guiado pendente: skip com o guiado (nada para o filho)", () => {
    const raw = JSON.stringify({
      aammdd: "261212",
      entries: ["linkedin_profile", "threads_profile"].map((d) => ({ destination: d, status: "published", id: `p-${d}`, at: AT })),
    });
    const d = decideCorteTimerRun({ config: CONFIG, spec: SPEC, registryRaws: [{ path: "r.json", raw }], guided: ["instagram"], now: at(20 * MIN) });
    assert.equal(d.kind, "skip");
    assert.ok(d.kind === "skip" && d.guided?.includes("instagram"));
    assert.match(d.reason, /passo guiado/);
  });

  it("antes do horário: nada a registrar ainda", () => {
    const raw = JSON.stringify({ aammdd: "261212", entries: ["linkedin_profile", "threads_profile"].map((d) => ({ destination: d, status: "published", id: d, at: AT })) });
    const d = decideCorteTimerRun({ config: CONFIG, spec: SPEC, registryRaws: [{ path: "r.json", raw }], guided: ["instagram"], now: at(-30 * MIN) });
    assert.equal(d.kind, "skip");
    assert.equal(d.kind === "skip" ? d.guided : "x", undefined);
  });
});

describe("#15411 runCorteTimerFor registra o Reel guiado (fixtures da Graph)", () => {
  function corteDir(entries: unknown[] = []): string {
    const root = mkdtempSync(join(tmpdir(), "corte-guided-15411-"));
    const dir = join(root, SLUG);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    writeFileSync(join(dir, CORTE_SPEC_FILE), JSON.stringify(SPEC));
    writeFileSync(join(dir, SPEC.video), "mp4");
    writeFileSync(join(dir, "_internal", "06-shorts-published.json"), JSON.stringify({ aammdd: SPEC.date, entries }));
    return dir;
  }
  // linkedin e threads já saíram: a execução só cuida do Instagram guiado.
  const done = ["linkedin_profile", "threads_profile"].map((d) => ({ destination: d, status: "published", id: `p-${d}`, at: AT }));

  function run(dir: string, now: Date, data: unknown[] | Error, windowCovered = true) {
    const alarms: Array<{ destination: string; key: CorteTimerAlarmKey; reason: string }> = [];
    const reads: Array<{ authorPage: string | null; sinceIso: string }> = [];
    const spawned: string[][] = [];
    const guidedInstagram: CorteGuidedInstagramDeps = {
      readMedia: async (authorPage, sinceIso) => {
        reads.push({ authorPage, sinceIso });
        if (data instanceof Error) throw data;
        return { data, windowCovered, account: "@vjpixel" };
      },
    };
    const deps: CorteTimerRunDeps = {
      config: CONFIG,
      now,
      notify: { cwd: dir },
      videoDurationSeconds: () => 55,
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
    return { deps, alarms, reads, spawned, go: () => runCorteTimerFor(dir, false, deps) };
  }
  const registry = (dir: string) => JSON.parse(readFileSync(join(dir, "_internal", "06-shorts-published.json"), "utf8")).entries as Array<Record<string, unknown>>;

  it("cenário da issue: agendado no instagram.com e sem --mark, a 1ª execução depois do horário grava a URL", async () => {
    const dir = corteDir(done);
    const r = run(dir, at(20 * MIN), [reel("DXq1", "2026-12-12T21:00:09+0000", IG_CAPTION), OTHER]);
    assert.equal(await r.go(), 0);
    // A conta lida é a autora do corte (@vjpixel pela página vinculada), desde 90 min antes do horário.
    assert.deepEqual(r.reads, [{ authorPage: "vjpixel", sinceIso: "2026-12-12T19:30:00.000Z" }]);
    const ig = registry(dir).find((e) => e.destination === "instagram");
    assert.deepEqual(ig, { destination: "instagram", status: "published", id: "DXq1", url: "https://www.instagram.com/reel/DXq1/", scheduled_at: null, at: "2026-12-12T21:00:09.000Z" });
    assert.equal(r.alarms.length, 0);
    assert.equal(r.spawned.length, 0, "o guiado nunca vai para o publish-shorts");
    assert.equal(existsSync(join(dir, "_internal", ".shorts-corte-timer.lock")), false);
    // 2ª execução: já registrado, nem lê a conta.
    const again = run(dir, at(80 * MIN), [reel("DXq1", "2026-12-12T21:00:09+0000", IG_CAPTION)]);
    assert.equal(await again.go(), 0);
    assert.equal(again.reads.length, 0);
  });

  it("nenhum antes de 3 h: nada gravado, sem alarme (tenta na hora seguinte)", async () => {
    const dir = corteDir(done);
    const r = run(dir, at(20 * MIN), [OTHER]);
    assert.equal(await r.go(), 0);
    assert.equal(registry(dir).some((e) => e.destination === "instagram"), false);
    assert.equal(r.alarms.length, 0);
  });

  it("nenhum depois de 3 h: alarme guided-unregistered (acao), nunca late", async () => {
    const dir = corteDir(done);
    const r = run(dir, at(3 * HOUR + 10 * MIN), [OTHER]);
    assert.equal(await r.go(), 0);
    assert.deepEqual(r.alarms.map((a) => [a.destination, a.key]), [["instagram", "guided-unregistered"]]);
    assert.equal(corteAlarmSeverity("guided-unregistered"), "acao");
    assert.equal(registry(dir).some((e) => e.destination === "instagram"), false);
  });

  it("dois candidatos: alarme guided-ambiguous com os dois, nada gravado", async () => {
    const dir = corteDir(done);
    const r = run(dir, at(40 * MIN), [reel("A1", "2026-12-12T21:20:00+0000", IG_CAPTION), reel("A2", "2026-12-12T21:00:00+0000", IG_CAPTION)]);
    assert.equal(await r.go(), 0);
    assert.equal(r.alarms.length, 1);
    assert.equal(r.alarms[0].key, "guided-ambiguous");
    assert.match(r.alarms[0].reason, /reel\/A1\/.*reel\/A2\//);
    assert.equal(registry(dir).some((e) => e.destination === "instagram"), false);
  });

  it("leitura da conta que falha: retry antes de 3 h, alarme depois", async () => {
    const early = run(corteDir(done), at(20 * MIN), new Error("página vjpixel sem credencial"));
    assert.equal(await early.go(), 0);
    assert.equal(early.alarms.length, 0);
    const late = run(corteDir(done), at(3 * HOUR + 5 * MIN), new Error("página vjpixel sem credencial"));
    assert.equal(await late.go(), 0);
    assert.equal(late.alarms[0].key, "guided-unregistered");
    assert.match(late.alarms[0].reason, /sem credencial/);
  });

  it("com destinos de API pendentes, o filho roda sem o instagram no --only", async () => {
    const dir = corteDir([]);
    const r = run(dir, at(10 * MIN), [reel("DXq1", "2026-12-12T21:00:09+0000", IG_CAPTION)]);
    await r.go();
    assert.equal(r.spawned.length, 1);
    const only = r.spawned[0][r.spawned[0].indexOf("--only") + 1];
    assert.equal(only, "linkedin_profile,threads_profile");
    assert.ok(registry(dir).some((e) => e.destination === "instagram" && e.id === "DXq1"));
    // Nenhum publish-failed do Instagram por causa do passo guiado.
    assert.equal(r.alarms.some((a) => a.destination === "instagram"), false);
  });

  it("vídeo dentro do teto: não é guiado (segue pela API, sem leitura da conta)", () => {
    const dir = corteDir(done);
    assert.deepEqual(corteGuidedTimerDestinations(dir, SPEC, { config: CONFIG, now: at(10 * MIN), videoDurationSeconds: () => 30 }), []);
    assert.deepEqual(corteGuidedTimerDestinations(dir, SPEC, { config: CONFIG, now: at(10 * MIN), videoDurationSeconds: () => 55 }), ["instagram"]);
    // Antes do horário não lê o vídeo.
    let read = 0;
    corteGuidedTimerDestinations(dir, SPEC, { config: CONFIG, now: at(-10 * MIN), videoDurationSeconds: () => (read++, 55) });
    assert.equal(read, 0);
  });

  it("alarme: manda conferir a conta e registrar com --mark, nunca publicar pelo timer", () => {
    for (const key of ["guided-ambiguous", "guided-unregistered"] as const) {
      const { subject, body } = buildCorteTimerAlarm({ spec: SPEC, destination: "instagram", key, reason: "candidatos: x" });
      assert.match(subject, /quiz-e-dica-1/);
      assert.match(body, /--corte quiz-e-dica-1 --mark instagram=URL/);
      assert.match(body, /NÃO poste de novo sem conferir/);
      assert.doesNotMatch(body, /shorts-corte-timer\.ts --corte/);
    }
  });
});
