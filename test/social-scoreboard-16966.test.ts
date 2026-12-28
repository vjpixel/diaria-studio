/** #16966 — placar mensal, registro manual e coleta de LinkedIn/Threads. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildScoreboard, buildScoreboardMonth, seriesFromSamples, youtubeReadingsFromJsonl } from "../scripts/lib/social-scoreboard.ts";
import { parseSocialFollowersJsonl } from "../scripts/lib/social-followers.ts";
import { buildManualSample, main as record } from "../scripts/social-followers-record.ts";
import { collectSocialFollowers } from "../scripts/social-followers-collect.ts";
import { buildAdsData, clearAdsCache } from "../scripts/studio-ui/studio-ads.ts";
import { scoreboardCells } from "../scripts/studio-ui/public/ads-scoreboard.js";

const r = (date: string, count: number) => ({ date, count, origin: "API" });

describe("placar mensal (#16966)", () => {
  const series = {
    linkedin: [r("2026-12-31", 634), r("2027-01-31", 700)],
    threads: [r("2026-12-31", 11), r("2027-01-29", 15)],
    x: [r("2026-12-31", 10)],
    tiktok: [r("2026-12-24", 232), r("2027-01-31", 250)],
  };
  const jan = buildScoreboardMonth(series, [r("2026-12-31", 1207), r("2027-01-31", 1270)], "2027-01", "2027-02-02");
  const row = (c: string) => jan.rows.find((x) => x.channel === c)!;

  it("lista as 7 redes e a newsletter", () => {
    assert.deepEqual(jan.rows.map((x) => x.channel), ["linkedin", "instagram", "tiktok", "youtube", "facebook", "threads", "x"]);
    assert.equal(jan.newsletter.growth, 63);
    assert.equal(jan.newsletter.goal, 61);
    assert.equal(jan.newsletter.floor, null);
  });

  it("crescimento, meta de 10% e piso de 5% ou 10", () => {
    assert.deepEqual([row("linkedin").growth, row("linkedin").goal, row("linkedin").floor], [66, 64, 32]);
    assert.deepEqual([row("threads").growth, row("threads").goal, row("threads").floor], [4, 2, 10]);
  });

  it("sem leitura é ausente, nunca zero; base fora da tolerância não vale", () => {
    assert.equal(row("x").current, null);
    assert.equal(row("x").growth, null);
    assert.equal(row("tiktok").base, null);
    assert.equal(jan.total.growth, null);
    assert.ok(jan.total.missing.includes("X"));
    const cells = scoreboardCells(jan);
    assert.equal(cells[6][2], "ausente");
    assert.equal(cells[6][3], "—");
    assert.equal(cells.length, 9);
  });

  it("soma as redes quando todas têm base e leitura", () => {
    const all = Object.fromEntries(
      ["linkedin", "instagram", "tiktok", "youtube", "facebook", "threads", "x"].map((p) => [p, [r("2026-12-31", 200), r("2027-01-31", 220)]]),
    );
    const m = buildScoreboardMonth(all, [], "2027-01", "2027-02-01");
    assert.deepEqual(m.total, { base: 1400, current: 1540, growth: 140, goal: 140, missing: [] });
  });

  it("lista do mês corrente até dezembro de 2026", () => {
    assert.deepEqual(buildScoreboard({}, [], "2027-02-10").map((m) => m.month), ["2027-02", "2027-01", "2026-12"]);
  });

  it("YouTube sem subscriberCount não conta; Facebook só a página diaria", () => {
    assert.deepEqual(youtubeReadingsFromJsonl('{"date":"2026-12-31","subscriberCount":null}\nlixo\n'), {
      readings: [],
      invalidLines: [2],
    });
    const s = seriesFromSamples([{ date: "2026-12-31", platform: "facebook", followersCount: 3, page: "outra" }]);
    assert.equal(s.facebook, undefined);
  });

  it("falha de leitura e linha inválida aparecem; arquivo ausente não", () => {
    const root = mkdtempSync(join(tmpdir(), "scoreboard-"));
    try {
      mkdirSync(join(root, "data", "youtube-analytics"), { recursive: true });
      // Diretório no lugar do arquivo: leitura falha com erro diferente de ENOENT.
      mkdirSync(join(root, "data", "metrics", "kit-active-history.jsonl"), { recursive: true });
      writeFileSync(join(root, "data", "youtube-analytics", "channel.jsonl"), "lixo\n");
      clearAdsCache();
      const { scoreboardErrors } = buildAdsData(root);
      assert.equal(scoreboardErrors.length, 2, scoreboardErrors.join(" | "));
      assert.match(scoreboardErrors.join(" "), /channel\.jsonl.*linha\(s\) inválida\(s\) 1/);
      assert.match(scoreboardErrors.join(" "), /falha ao ler .*kit-active-history/);
    } finally {
      clearAdsCache();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("buildAdsData monta o placar das três fontes", () => {
    const root = mkdtempSync(join(tmpdir(), "scoreboard-"));
    try {
      mkdirSync(join(root, "data", "metrics"), { recursive: true });
      mkdirSync(join(root, "data", "youtube-analytics"), { recursive: true });
      writeFileSync(join(root, "data", "youtube-analytics", "channel.jsonl"), '{"date":"2026-12-25","subscriberCount":93}\n');
      writeFileSync(
        join(root, "data", "metrics", "kit-active-history.jsonl"),
        '{"dia":"2026-12-25","captured_at":"2026-12-25T10:00:00Z","count":1192,"asOf":null}\n' +
          '{"dia":"2026-12-25","captured_at":"2026-12-25T11:00:00Z","count":1,"asOf":null}\n',
      );
      clearAdsCache();
      const dec = buildAdsData(root, { now: () => new Date("2026-12-26T12:00:00Z") }).scoreboard[0];
      assert.equal(dec.month, "2026-12");
      assert.equal(dec.rows.find((x) => x.channel === "youtube")!.current!.count, 93);
      assert.equal(dec.newsletter.current!.count, 1192);
      assert.equal(dec.rows.find((x) => x.channel === "x")!.current, null);
    } finally {
      clearAdsCache();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("registro manual (#16966)", () => {
  const now = new Date("2026-12-31T20:00:00Z");

  it("exige origem, inteiro e data não futura", () => {
    for (const argv of [
      ["--platform", "tiktok", "--count", "232"],
      ["--platform", "tiktok", "--count", "2.5", "--origin", "perfil"],
      ["--platform", "orkut", "--count", "1", "--origin", "perfil"],
      ["--platform", "x", "--count", "10", "--origin", "perfil", "--date", "2027-01-01"],
      ["--platform", "x", "--count", "10", "--origin", "perfil", "--date", "2026-02-30"],
    ]) {
      assert.ok("error" in buildManualSample(argv, now), argv.join(" "));
    }
  });

  it("não cria data/ inexistente", () => {
    const dir = mkdtempSync(join(tmpdir(), "record-"));
    try {
      const out = join(dir, "data", "metrics", "f.jsonl");
      assert.equal(record(["--platform", "x", "--count", "10", "--origin", "perfil"], out, now), 1);
      assert.equal(existsSync(join(dir, "data")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("grava com a origem e não cola em linha sem quebra final", () => {
    const dir = mkdtempSync(join(tmpdir(), "record-"));
    try {
      const out = join(dir, "f.jsonl");
      writeFileSync(out, '{"date":"2026-12-30","platform":"instagram","followersCount":387}');
      assert.equal(record(["--platform", "x", "--count", "10", "--origin", "perfil"], out, now), 0);
      const { samples, errors } = parseSocialFollowersJsonl(readFileSync(out, "utf8"));
      assert.equal(errors.length, 0);
      assert.deepEqual(samples[1], { source: "manual", origin: "perfil", date: "2026-12-31", platform: "x", followersCount: 10 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("coleta LinkedIn e Threads (#16966)", () => {
  const env = {
    LINKEDIN_AUTHOR_URN: "urn:li:organization:123",
    LINKEDIN_ACCESS_TOKEN: "li",
    THREADS_USER_ID: "999",
    THREADS_ACCESS_TOKEN: "th",
  };
  // Formatos da doc oficial: networkSizes (Organization Lookup API, "Retrieve
  // Organization Follower Count") e total value metrics de threads/insights.
  const fetchImpl = (async (url: string) => {
    const body = url.includes("linkedin")
      ? { firstDegreeSize: 634 }
      : { data: [{ name: "followers_count", period: "day", total_value: { value: 11 } }] };
    return { ok: true, status: 200, json: async () => body } as unknown as Response;
  }) as unknown as typeof fetch;

  it("grava os dois totais", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collect-"));
    try {
      const out = join(dir, "f.jsonl");
      await collectSocialFollowers({ now: () => new Date("2026-12-31T10:00:00Z"), outputPath: out, env, fetchImpl, config: {} });
      const { samples } = parseSocialFollowersJsonl(readFileSync(out, "utf8"));
      assert.deepEqual(samples.map((s) => [s.platform, s.followersCount]), [["linkedin", 634], ["threads", 11]]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("URN vai codificado no path do networkSizes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collect-"));
    try {
      const urls: string[] = [];
      const spy = (async (url: string) => {
        urls.push(url);
        return fetchImpl(url);
      }) as unknown as typeof fetch;
      await collectSocialFollowers({ outputPath: join(dir, "f.jsonl"), env, fetchImpl: spy, config: {} });
      // Protocolo Rest.li 2.0.0: com `:` cru a API responde "Syntax exception in path variables".
      // https://learn.microsoft.com/en-us/linkedin/shared/api-guide/concepts/protocol-version
      assert.equal(
        urls.find((u) => u.includes("linkedin")),
        "https://api.linkedin.com/rest/networkSizes/urn%3Ali%3Aorganization%3A123?edgeType=COMPANY_FOLLOWED_BY_MEMBER",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("data em BRT, amostra manual sinalizada e resposta não-JSON nomeada", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collect-"));
    try {
      const out = join(dir, "f.jsonl");
      writeFileSync(out, '{"date":"2026-12-30","platform":"linkedin","followersCount":600,"source":"manual","origin":"painel"}\n');
      const html = (async () => ({ ok: true, status: 200, json: async () => Promise.reject(new Error("html")) }) as unknown as Response) as typeof fetch;
      // 01:00 UTC de 31/12 ainda é 30/12 em BRT.
      const res = await collectSocialFollowers({ now: () => new Date("2026-12-31T01:00:00Z"), outputPath: out, env, fetchImpl: html, config: {} });
      assert.equal(res.find((v) => v.platform === "linkedin")!.manualToday, true);
      assert.equal(res.find((v) => v.platform === "threads")!.error, "resposta não é JSON (HTTP 200)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resposta sem o campo é erro, não zero", async () => {
    const dir = mkdtempSync(join(tmpdir(), "collect-"));
    try {
      const empty = (async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) }) as unknown as Response) as typeof fetch;
      const res = await collectSocialFollowers({ outputPath: join(dir, "f.jsonl"), env, fetchImpl: empty, config: {} });
      for (const p of ["linkedin", "threads"]) {
        const x = res.find((v) => v.platform === p)!;
        assert.equal(x.followersCount, null);
        assert.equal(x.written, false);
        assert.ok(x.error);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
