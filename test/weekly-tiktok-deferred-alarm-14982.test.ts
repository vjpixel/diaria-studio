/**
 * test/weekly-tiktok-deferred-alarm-14982.test.ts (#14982)
 *
 * `prep-weekly-tiktok.ts` grava `skipped` com `deferred_lead: ...` quando o
 * `dueAt` passa de 36 h do dispatch. A retro semanal roda na quinta à noite e
 * os dois modos saem no fim de semana, então os dois são adiados toda semana.
 * Antes deste fix o check 0l só lia o store da edição DIÁRIA anterior, e o
 * carrossel semanal sem a 2ª rodada não chegava ao TikTok sem aviso nenhum.
 *
 * O store usado aqui é gravado pelo próprio `prepWeeklyTikTok`, para o motivo
 * ter o formato real (não uma réplica escrita à mão).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { prepWeeklyTikTok, weeklyCarouselManifestPath, type WeeklyTikTokMode } from "../scripts/prep-weekly-tiktok.ts";
import { analyzeWeeklyDeferred, formatWeeklyDeferredSummary, type SocialPostLike } from "../scripts/lib/prev-social-status.ts";
import { appendSocialPosts } from "../scripts/lib/social-published-store.ts";
import { loadWeeklyStores } from "../scripts/check-prev-social-status.ts";
import { weeklyDeferredStatusNote } from "../scripts/stage-0-run.ts";

const SATURDAY = "261212";
const DUE: Record<WeeklyTikTokMode, string> = {
  highlights: "2026-12-12T19:00:00-03:00",
  clicked: "2026-12-13T19:00:00-03:00",
};
/** Quinta à noite: a retro semanal roda logo depois do Stage 2 da edição de sexta. */
const THURSDAY_NIGHT = Date.parse("2026-12-10T22:00:00-03:00");
const CONFIG = { publishing: { shorts: { tiktok_buffer_channel_id: "chan-tiktok" }, social: { tiktok: { enabled: true } } } };

function seedWeekly(dataRoot: string): void {
  for (const mode of ["highlights", "clicked"] as const) {
    const p = weeklyCarouselManifestPath(dataRoot, SATURDAY, mode);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(
      p,
      JSON.stringify({
        tiktok: {
          urls: [1, 2, 3, 4].map((i) => `https://img.example/${mode}-${i}.png`),
          caption: `legenda ${mode} em diar.ia.br`,
          title: `semana ${mode}`,
          scheduled_at: DUE[mode],
        },
      }),
    );
  }
}

function storePosts(dataRoot: string): SocialPostLike[] {
  return JSON.parse(readFileSync(join(dataRoot, "weekly", SATURDAY, "06-weekly-published.json"), "utf8")).posts;
}

describe("#14982: carrossel semanal do TikTok adiado (deferred_lead) sem 2ª rodada", () => {
  it("cenário real: prep na quinta adia os dois modos; o check do sábado acusa os dois como pendentes", () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "weekly-deferred-"));
    try {
      seedWeekly(dataRoot);
      const prep = prepWeeklyTikTok(SATURDAY, ["highlights", "clicked"], { dataRoot, config: CONFIG, now: THURSDAY_NIGHT });
      assert.equal(prep.posts.length, 0, "a quinta à noite está a mais de 36 h dos dois dueAt");
      assert.equal(prep.skipped.length, 2);
      assert.ok(prep.skipped.every((s) => s.reason.startsWith("deferred_lead:")));

      const stores = loadWeeklyStores(join(dataRoot, "weekly"));
      assert.deepEqual(stores.map((s) => s.saturday), [SATURDAY], "o diretório {sábado}-{modo} não é store");

      // Sábado 10:00: os dois já podiam ter sido reexecutados, nenhum venceu.
      const sat = analyzeWeeklyDeferred(stores, new Date("2026-12-12T10:00:00-03:00"));
      assert.deepEqual(
        sat.map((f) => [f.destaque, f.reason, f.due_at]),
        [
          ["weekly-highlights", "deferred-pending-rerun", DUE.highlights],
          ["weekly-clicked", "deferred-pending-rerun", DUE.clicked],
        ],
      );
      const summary = formatWeeklyDeferredSummary(sat) ?? "";
      assert.match(summary, /carrossel semanal: 2 post\(s\)/);
      // caminho que AGENDA (não só o prep), já com sábado e modo preenchidos
      assert.match(summary, /prep-weekly-tiktok\.ts --saturday 261212 --mode highlights/);
      assert.match(summary, /prep-weekly-tiktok\.ts --saturday 261212 --mode clicked/);
      assert.match(summary, /create_post/);
      assert.match(summary, /append-tiktok-published\.ts/);
      assert.doesNotMatch(summary, /\{sabado\}|\{modo\}/);

      // Segunda: os dois venceram sem sair.
      const mon = analyzeWeeklyDeferred(stores, new Date("2026-12-14T09:00:00-03:00"));
      assert.deepEqual(mon.map((f) => f.reason), ["deferred-never-rerun", "deferred-never-rerun"]);
      assert.match(formatWeeklyDeferredSummary(mon) ?? "", /nunca reexecutado, o carrossel semanal não saiu/);

      // Fora da janela de 7 dias: o aviso não fica para sempre no Stage 0.
      assert.deepEqual(analyzeWeeklyDeferred(stores, new Date("2026-12-22T09:00:00-03:00")), []);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("2ª rodada que agenda (append-tiktok-published faz upsert) apaga o alarme do modo", () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "weekly-deferred-"));
    try {
      seedWeekly(dataRoot);
      prepWeeklyTikTok(SATURDAY, ["highlights", "clicked"], { dataRoot, config: CONFIG, now: THURSDAY_NIGHT });
      // A 2ª rodada do Passo 4b, sábado 08:00: highlights já cabe nas 36 h.
      const rerun = prepWeeklyTikTok(SATURDAY, ["highlights"], { dataRoot, config: CONFIG, now: Date.parse("2026-12-12T08:00:00-03:00") });
      assert.equal(rerun.posts.length, 1, "skipped não está em RESUME_SKIP_STATUSES: a retomada re-prepara");
      appendSocialPosts(rerun.out_path, [
        { platform: "tiktok", destaque: "weekly-highlights", url: null, status: "scheduled", scheduled_at: DUE.highlights },
      ]);
      assert.equal(storePosts(dataRoot).filter((p) => p.destaque === "weekly-highlights").length, 1, "upsert, não duplica");

      const findings = analyzeWeeklyDeferred(loadWeeklyStores(join(dataRoot, "weekly")), new Date("2026-12-12T10:00:00-03:00"));
      assert.deepEqual(findings.map((f) => f.destaque), ["weekly-clicked"]);
    } finally {
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  it("só deferred_lead conta: scheduled vencido e skipped por outro motivo não viram alarme do semanal", () => {
    const now = new Date("2026-12-14T09:00:00-03:00");
    const findings = analyzeWeeklyDeferred(
      [
        {
          saturday: SATURDAY,
          posts: [
            { platform: "twitter", destaque: "weekly-highlights", status: "scheduled", scheduled_at: "2026-12-12T19:00:00-03:00" },
            { platform: "tiktok", destaque: "weekly-clicked", status: "skipped", scheduled_at: null, reason: "manifesto ausente" },
          ],
        },
      ],
      now,
    );
    assert.deepEqual(findings, []);
  });

  it("deferred_lead com dueAt ilegível usa o sábado da semana como âncora da janela", () => {
    const stores = [{ saturday: SATURDAY, posts: [{ platform: "tiktok", destaque: "weekly-clicked", status: "skipped", reason: "deferred_lead: formato antigo" }] }];
    assert.equal(analyzeWeeklyDeferred(stores, new Date("2026-12-14T09:00:00-03:00"))[0]?.reason, "deferred-never-rerun");
    assert.deepEqual(analyzeWeeklyDeferred(stores, new Date("2026-12-25T09:00:00-03:00")), []);
  });

  it("store ilegível é pulado sem derrubar as outras semanas", () => {
    const root = mkdtempSync(join(tmpdir(), "weekly-deferred-"));
    try {
      mkdirSync(join(root, "261205"), { recursive: true });
      writeFileSync(join(root, "261205", "06-weekly-published.json"), "{ quebrado");
      mkdirSync(join(root, SATURDAY), { recursive: true });
      writeFileSync(join(root, SATURDAY, "06-weekly-published.json"), JSON.stringify({ posts: [] }));
      assert.deepEqual(loadWeeklyStores(root).map((s) => s.saturday), [SATURDAY]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CLI: --weekly-root põe weekly_findings no JSON, mesmo sem store da edição diária", () => {
    const root = mkdtempSync(join(tmpdir(), "weekly-deferred-"));
    try {
      // O CLI usa o relógio real: dueAt de ontem cai dentro da janela de 7 dias.
      const due = new Date(Date.now() - 86_400_000).toISOString();
      mkdirSync(join(root, SATURDAY), { recursive: true });
      writeFileSync(
        join(root, SATURDAY, "06-weekly-published.json"),
        JSON.stringify({
          posts: [{ platform: "tiktok", destaque: "weekly-highlights", status: "skipped", scheduled_at: null, reason: `deferred_lead: dueAt ${due} a mais de 36 h` }],
        }),
      );
      const r = spawnSync(
        process.execPath,
        ["--import", "tsx", "scripts/check-prev-social-status.ts", "--prev-dir", join(root, "sem-edicao"), "--weekly-root", root, "--json"],
        { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
      );
      assert.equal(r.status, 0, r.stderr);
      const json = JSON.parse(r.stdout);
      assert.deepEqual(json.findings, []);
      assert.equal(json.weekly_findings.length, 1);
      assert.equal(json.weekly_findings[0].reason, "deferred-never-rerun");
      assert.equal(json.weekly_findings[0].saturday, SATURDAY);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Stage 0: weekly_findings vira nota 0l; sem achado, nada", () => {
    assert.equal(weeklyDeferredStatusNote(undefined), null);
    assert.equal(weeklyDeferredStatusNote({ findings: [], weekly_findings: [] }), null);
    const note = weeklyDeferredStatusNote({
      weekly_findings: [{ saturday: SATURDAY, platform: "tiktok", destaque: "weekly-clicked", due_at: DUE.clicked, reason: "deferred-never-rerun" }],
    });
    assert.match(note ?? "", /^⚠️ {2}0l — carrossel semanal: 1 post\(s\).*tiktok\/weekly-clicked da semana 261212/);
  });
});
