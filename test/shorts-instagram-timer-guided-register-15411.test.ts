/**
 * test/shorts-instagram-timer-guided-register-15411.test.ts (#15411)
 *
 * Resíduo da #15411 (o corte saiu no PR #15440): o Reels GUIADO da edição
 * diária (vídeo acima do teto da API, postado à mão pelo Chrome) passa a ser
 * registrado sozinho pelo timer do Instagram, sem `--confirm-instagram`. As
 * mesmas regras conservadoras do corte: vídeo, a até 90 min do horário do
 * vertical, legenda começando pelo título do D1, com permalink; um candidato
 * registra, nenhum tenta de novo (e alarma `guided-unregistered` depois de
 * 3 h), dois ou mais alarmam `guided-ambiguous` sem gravar.
 *
 * Leitura da conta com fixture (nunca a Graph de verdade), `gh` e e-mail falsos.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  INSTAGRAM_TIMER_ALARM_STATE_FILE,
  alarmSeverity,
  alarmSuppressed,
  buildInstagramTimerAlarm,
  instagramGuidedD1Title,
  runInstagramTimer,
  type InstagramGuidedRegisterDeps,
  type InstagramTimerRunDeps,
} from "../scripts/shorts-instagram-timer.ts";
import { SHORTS_INSTAGRAM_TIMER_LEDGER_FILE, readShortsRegistry } from "../scripts/lib/diaria/shorts-published-store.ts";
import { shortInstagramVideoFileName } from "../scripts/lib/diaria/short-video.ts";
import { MAX_FIRE_LATENESS_MS } from "../scripts/lib/linkedin-personal.ts";
import type { GhSpawnResult } from "../scripts/lib/shared/gh-run.ts";

const SCHEDULE = { rotation_times: ["06:30", "08:00", "12:00"], rotation_start: "2026-10-26", rotation_end: "2026-11-13", default_time: "12:00" };
const SHORTS = {
  facebook_pages: [],
  instagram: true,
  instagram_author_page: null,
  instagram_collaborators: ["vjpixel"],
  instagram_api_max_seconds_by_account: { vjpixel: 40, diaria: 30 },
  linkedin_profile: false,
  linkedin_page_repost: false,
  x: false,
  threads_profile: false,
  schedule: SCHEDULE,
};
const CFG = { publishing: { shorts: SHORTS } };
// 261027 (terça): 2º dia do teste → 08:00 BRT = 11:00Z.
const AAMMDD = "261027";
const AT = "2026-10-27T11:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(AT) + ms);
const MIN = 60_000;
const H = 60 * MIN;
const TITLE = "OpenAI lança modelo que lê planilhas";
const CAPTION = `${TITLE}\n\nA OpenAI lançou hoje um modelo novo.\n\nLink na bio.\n\n#ia #shorts`;
const igTs = (ms: number) => new Date(Date.parse(AT) + ms).toISOString().replace(/\.\d{3}Z$/, "+0000");

function edition(): string {
  const dir = mkdtempSync(join(tmpdir(), "shorts-ig-guided-15411-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(
    join(dir, "02-reviewed.md"),
    `DESTAQUE 1 | PRODUTO\n\n[OpenAI lança **modelo** que lê planilhas](https://a.com/x)\n\nA OpenAI lançou hoje um modelo novo. Mais texto.\n\nPor que isso importa:\n\nPorque sim.\n`,
  );
  return dir;
}

function fakeNotify() {
  const issues: { number: number; url: string; title: string; body: string; state: string }[] = [];
  const emails: string[] = [];
  const ghRun = (args: string[]): GhSpawnResult => {
    if (args[0] === "issue" && args[1] === "list") return { status: 0, stdout: JSON.stringify(issues), stderr: "" };
    if (args[0] === "issue" && args[1] === "create") {
      const n = 900 + issues.length;
      issues.push({ number: n, url: `https://github.com/vjpixel/diaria-studio/issues/${n}`, title: args[args.indexOf("--title") + 1] ?? "", body: args[args.indexOf("--body") + 1] ?? "", state: "OPEN" });
      return { status: 0, stdout: `${issues.at(-1)!.url}\n`, stderr: "" };
    }
    if (args[0] === "issue" && (args[1] === "comment" || args[1] === "edit" || args[1] === "reopen")) return { status: 0, stdout: "", stderr: "" };
    throw new Error(`gh inesperado: ${args.join(" ")}`);
  };
  const sendPush = async (m: { subject: string }) => {
    emails.push(m.subject);
    return { ok: true };
  };
  return { issues, emails, deps: { ghRun, sendPush, emailPolicy: "urgent_only" as const, log: () => true } };
}

/** Leitura da conta autora com resposta fixa; `fail` lança como a Graph fora do ar. */
function fakeAccount(data: unknown[] | "fail", windowCovered = true) {
  const reads: Array<{ authorPage: string | null; sinceIso: string }> = [];
  const gi: InstagramGuidedRegisterDeps = {
    readMedia: async (authorPage, sinceIso) => {
      reads.push({ authorPage, sinceIso });
      if (data === "fail") throw new Error("GET /media: 500 erro da Graph");
      return { data, windowCovered, account: "@diar.ia.br" };
    },
  };
  return { gi, reads };
}

function runDeps(now: Date, gi: InstagramGuidedRegisterDeps | undefined, durations: Record<string, number | null> = {}, notify = fakeNotify()) {
  const scripts: string[][] = [];
  const deps: InstagramTimerRunDeps = {
    config: CFG,
    now,
    lookupInstagramCut: () => ({ kind: "none", reason: "nada" }),
    lookupGenericVertical: () => ({ kind: "none", reason: "nada" }),
    runScript: (args) => {
      scripts.push(args);
      throw new Error("publish inesperado: o Reels guiado nunca sai pela API");
    },
    notify: notify.deps,
    videoDurationSeconds: (p) => durations[p] ?? null,
    ...(gi ? { guidedInstagram: gi } : {}),
  };
  return { deps, scripts, notify };
}

const reel = (id: string, offsetMs: number, caption = CAPTION, extra: Record<string, unknown> = {}) => ({
  id,
  media_type: "VIDEO",
  media_product_type: "REELS",
  permalink: `https://www.instagram.com/reel/${id}/`,
  timestamp: igTs(offsetMs),
  caption,
  ...extra,
});

const guidedState = (dir: string) => writeFileSync(join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE), JSON.stringify({ aammdd: AAMMDD, alarmed: ["guided"], emailPending: [] }));
const instagramEntries = (dir: string) => readShortsRegistry(dir, AAMMDD).entries.filter((e) => e.destination === "instagram");
const alarmedIds = (dir: string): string[] => JSON.parse(readFileSync(join(dir, INSTAGRAM_TIMER_ALARM_STATE_FILE), "utf8")).alarmed;

describe("#15411: Reels guiado da edição registrado sozinho pelo timer", () => {
  it("título do D1 sem markdown (abre a legenda do Reels)", () => {
    const dir = edition();
    try {
      assert.equal(instagramGuidedD1Title(dir), TITLE);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("um candidato (lembrete guided já saiu, dentro das 3 h): grava permalink + id no registro do timer, sem alarme e sem publicar", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      const account = fakeAccount([reel("OUTRO", -5 * H, "Outro post qualquer da conta"), reel("REEL1", 2 * MIN)]);
      const { deps, scripts, notify } = runDeps(at(30 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      const entries = instagramEntries(dir);
      assert.equal(entries.length, 1);
      assert.equal(entries[0].status, "published");
      assert.equal(entries[0].id, "REEL1");
      assert.equal(entries[0].url, "https://www.instagram.com/reel/REEL1/");
      assert.ok(existsSync(join(dir, SHORTS_INSTAGRAM_TIMER_LEDGER_FILE)), "grava no registro próprio do timer");
      assert.equal(scripts.length, 0);
      assert.equal(notify.issues.length, 0);
      // Conta autora da edição (null = @diar.ia.br do env), lida desde 90 min antes do horário.
      assert.deepEqual(account.reads, [{ authorPage: null, sinceIso: new Date(Date.parse(AT) - 90 * MIN).toISOString() }]);
      // Execução seguinte: já registrado, nada a fazer (não relê a conta).
      const again = runDeps(at(90 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, again.deps), 0);
      assert.equal(account.reads.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nenhum candidato antes das 3 h: não grava nem alarma (tenta na próxima execução)", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      // Legenda de outra edição perto do horário; a desta edição fora da janela de 90 min.
      const account = fakeAccount([reel("OUTRA", 5 * MIN, "Google mostra agente que agenda reuniões\n\n..."), reel("LONGE", -3 * H)]);
      const { deps, notify } = runDeps(at(45 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      assert.equal(instagramEntries(dir).length, 0);
      assert.equal(notify.issues.length, 0);
      assert.equal(account.reads.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("nenhum candidato depois das 3 h (corte acima do teto no disco): guided-unregistered uma vez, nunca late; o Reels que aparece depois é registrado", async () => {
    const dir = edition();
    try {
      const cut = join(dir, shortInstagramVideoFileName(AAMMDD));
      writeFileSync(cut, "x");
      const empty = fakeAccount([]);
      const first = runDeps(at(MAX_FIRE_LATENESS_MS + 10 * MIN), empty.gi, { [cut]: 50 });
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, first.deps), 0);
      assert.equal(first.notify.issues.length, 1);
      assert.match(first.notify.issues[0].title, /sem registro 3 h depois/);
      assert.match(first.notify.issues[0].body, /NÃO reposte sem conferir/);
      assert.deepEqual(alarmedIds(dir), ["guided-unregistered"]);
      assert.equal(alarmSuppressed(JSON.stringify({ alarmed: ["guided-unregistered"] }), "late"), true, "late nunca sai depois dele");
      // Próxima hora: segue procurando, sem repetir o alarme.
      const second = runDeps(at(MAX_FIRE_LATENESS_MS + 70 * MIN), empty.gi, { [cut]: 50 }, first.notify);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, second.deps), 0);
      assert.equal(first.notify.issues.length, 1);
      assert.equal(empty.reads.length, 2);
      // O Reels aparece (postado no horário, processado atrasado): registrado sozinho.
      const found = fakeAccount([reel("REEL9", 20 * MIN)]);
      const third = runDeps(at(MAX_FIRE_LATENESS_MS + 130 * MIN), found.gi, { [cut]: 50 }, first.notify);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, third.deps), 0);
      assert.equal(instagramEntries(dir)[0]?.id, "REEL9");
      assert.equal(first.notify.issues.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dois candidatos: guided-ambiguous (acao) com os candidatos, nada gravado", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      const account = fakeAccount([reel("REEL_A", 10 * MIN), reel("REEL_B", -10 * MIN)]);
      const { deps, notify } = runDeps(at(40 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      assert.equal(instagramEntries(dir).length, 0);
      assert.equal(notify.issues.length, 1);
      assert.match(notify.issues[0].body, /REEL_A/);
      assert.match(notify.issues[0].body, /REEL_B/);
      assert.equal(alarmSeverity("guided-ambiguous"), "acao");
      assert.equal(notify.emails.length, 0, "acao não manda e-mail com urgent_only");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leitura incompleta (teto de páginas) não registra nem um match único", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      const account = fakeAccount([reel("REEL1", 2 * MIN)], false);
      const { deps, notify } = runDeps(at(30 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      assert.equal(instagramEntries(dir).length, 0);
      assert.equal(notify.issues.length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("match sem permalink não registra (o registro precisa da URL)", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      const account = fakeAccount([reel("REEL1", 2 * MIN, CAPTION, { permalink: undefined })]);
      const { deps } = runDeps(at(30 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      assert.equal(instagramEntries(dir).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leitura da conta que falha depois das 3 h vira guided-unregistered (urgente), sem gravar", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      // O corte no disco (o lembrete guided saiu por ele); duração ilegível: o lembrete já basta para seguir guiado.
      writeFileSync(join(dir, shortInstagramVideoFileName(AAMMDD)), "x");
      const account = fakeAccount("fail");
      const { deps, notify } = runDeps(at(MAX_FIRE_LATENESS_MS + 5 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, false, deps), 0);
      assert.equal(instagramEntries(dir).length, 0);
      assert.equal(notify.issues.length, 1);
      assert.match(notify.issues[0].body, /leitura da conta autora .* falhou/);
      assert.equal(alarmSeverity("guided-unregistered"), "urgente");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dry-run não lê a conta nem grava", async () => {
    const dir = edition();
    try {
      guidedState(dir);
      const account = fakeAccount([reel("REEL1", 2 * MIN)]);
      const { deps } = runDeps(at(30 * MIN), account.gi);
      assert.equal(await runInstagramTimer(AAMMDD, dir, true, deps), 0);
      assert.equal(account.reads.length, 0);
      assert.equal(instagramEntries(dir).length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("o lembrete guided diz que o timer registra sozinho; os alarmes novos nunca oferecem publicar pela API", () => {
    const guided = buildInstagramTimerAlarm({ aammdd: AAMMDD, key: "guided", reason: "acima do teto", videoArg: null, verticalHhmm: "08:00" });
    assert.match(guided.body, /registra sozinho/);
    for (const key of ["guided-ambiguous", "guided-unregistered"] as const) {
      const { body } = buildInstagramTimerAlarm({ aammdd: AAMMDD, key, reason: "x", videoArg: "data/x.mp4" });
      assert.doesNotMatch(body, /--publish/);
      assert.match(body, /--confirm-instagram/);
    }
  });
});
