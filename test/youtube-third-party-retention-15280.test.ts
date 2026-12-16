/**
 * #15280 (item d) — expiração de 30 dias do dado de vídeos de outros canais
 * (YouTube API Services III.E.4.d): pesquisa de títulos reduzida a agregados,
 * pasta do benchmark de capas apagada, varredura ligada aos dois coletores.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  THIRD_PARTY_RETENTION_DAYS,
  aggregateTitleResearchVideos,
  isExpired,
  parseCollectedAt,
  reduceTitleResearch,
} from "../scripts/lib/diaria/youtube-third-party-retention.ts";
import {
  dataDirFromEditionDir,
  editionInternalDirs,
  expireThirdPartyYouTubeDataSoft,
  sweepThirdPartyYouTubeData,
} from "../scripts/expire-youtube-third-party-data.ts";
import { formatGateBlock, type YouTubeTitleResearch } from "../scripts/lib/diaria/youtube-title-research.ts";

const NOW = new Date("2026-12-11T12:00:00Z");

const video = (over: Record<string, unknown> = {}) => ({
  videoId: "abc123XYZ_0",
  title: "Título de outro canal",
  channel: "Canal Terceiro",
  views: 1000,
  durationSec: 600,
  language: "pt-BR",
  publishedAt: "2026-10-01T00:00:00Z",
  query: "q",
  ...over,
});

const research = (generatedAt: string, over: Record<string, unknown> = {}) => ({
  schema_version: 1,
  edition: "261001",
  generated_at: generatedAt,
  status: "ok",
  reason: null,
  d1: { title: "Nosso D1", url: "https://exemplo.com/d1" },
  queries: ["q1"],
  published_after: "2026-09-27T00:00:00Z",
  videos: [video(), video({ videoId: "def456", title: "Outro", channel: "Canal 2", views: 3000, language: "en" })],
  top_terms: [{ term: "claude", count: 2 }],
  warnings: ["algo"],
  ...over,
});

test("isExpired: só MAIS de 30 dias expira; data futura nunca", () => {
  assert.equal(THIRD_PARTY_RETENTION_DAYS, 30);
  assert.equal(isExpired(new Date("2026-11-11T12:00:00Z"), NOW), false); // exatamente 30 dias
  assert.equal(isExpired(new Date("2026-11-11T11:59:59Z"), NOW), true);
  assert.equal(isExpired(new Date("2026-12-10T00:00:00Z"), NOW), false);
  assert.equal(isExpired(new Date("2027-01-01T00:00:00Z"), NOW), false);
  assert.equal(isExpired(new Date("2026-12-01T00:00:00Z"), NOW, 5), true);
});

test("parseCollectedAt aceita ISO e AAAA-MM-DD, recusa lixo e data inexistente", () => {
  assert.equal(parseCollectedAt("2026-11-17")?.toISOString(), "2026-11-17T00:00:00.000Z");
  assert.equal(parseCollectedAt("2026-11-17T10:00:00.000Z")?.toISOString(), "2026-11-17T10:00:00.000Z");
  assert.equal(parseCollectedAt("2026-02-31"), null);
  assert.equal(parseCollectedAt("ontem"), null);
  assert.equal(parseCollectedAt(""), null);
  assert.equal(parseCollectedAt(undefined), null);
  assert.equal(parseCollectedAt(20261117), null);
});

test("reduceTitleResearch tira título, ID e canal e guarda só agregados", () => {
  const r = reduceTitleResearch(research("2026-10-01T00:00:00Z"), NOW);
  const s = JSON.stringify(r);
  assert.ok(!s.includes("abc123XYZ_0") && !s.includes("def456"), "ID de vídeo vazou");
  assert.ok(!s.includes("Título de outro canal") && !s.includes("Canal Terceiro"), "título/canal vazou");
  assert.equal(r.status, "expired");
  assert.equal(r.original_status, "ok");
  assert.deepEqual(r.videos, []);
  assert.deepEqual(r.aggregates, { videos: 2, videos_pt: 1, channels: 2, views_total: 4000, views_median: 2000, duration_median_sec: 600 });
  // o que é nosso fica
  assert.deepEqual(r.d1, { title: "Nosso D1", url: "https://exemplo.com/d1" });
  assert.deepEqual(r.queries, ["q1"]);
  assert.equal(r.generated_at, "2026-10-01T00:00:00Z");
  assert.equal(r.expired_at, NOW.toISOString());
  // idempotente
  assert.equal(reduceTitleResearch(r, new Date("2027-01-01T00:00:00Z")), r);
});

test("aggregateTitleResearchVideos tolera lista ausente e campos nulos", () => {
  assert.deepEqual(aggregateTitleResearchVideos(undefined), { videos: 0, videos_pt: 0, channels: 0, views_total: 0, views_median: null, duration_median_sec: null });
  const a = aggregateTitleResearchVideos([video({ views: null, durationSec: null, language: null })]);
  assert.equal(a.views_median, null);
  assert.equal(a.videos_pt, 0);
});

test("formatGateBlock trata o arquivo expirado como indisponível, sem quebrar", () => {
  const r = reduceTitleResearch(research("2026-10-01T00:00:00Z"), NOW) as unknown as YouTubeTitleResearch;
  assert.match(formatGateBlock(r), /indisponível/);
});

function withTmp(fn: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "yt-retention-15280-"));
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("varredura: reduz a pesquisa vencida (layout aninhado e plano), mantém a recente, apaga o benchmark vencido", () => {
  withTmp((data) => {
    const oldNested = join(data, "editions", "2610", "261001", "_internal");
    const fresh = join(data, "editions", "2612", "261210", "_internal");
    const oldFlat = join(data, "editions", "260901", "_internal");
    for (const d of [oldNested, fresh, oldFlat]) mkdirSync(d, { recursive: true });
    writeFileSync(join(oldNested, "youtube-title-research.json"), JSON.stringify(research("2026-10-01T00:00:00Z")));
    writeFileSync(join(oldNested, "youtube-title-research-roteiro.json"), JSON.stringify(research("2026-10-02T00:00:00Z")));
    writeFileSync(join(oldNested, "01-approved.json"), "{}"); // outro arquivo do _internal: intocado
    writeFileSync(join(fresh, "youtube-title-research.json"), JSON.stringify(research("2026-12-10T00:00:00Z")));
    writeFileSync(join(oldFlat, "youtube-title-research.json"), JSON.stringify(research("2026-09-01T00:00:00Z")));

    const benchOld = join(data, "youtube-capa-benchmark", "2026-11-01");
    const benchNew = join(data, "youtube-capa-benchmark", "2026-12-01");
    mkdirSync(join(benchOld, "thumbs"), { recursive: true });
    writeFileSync(join(benchOld, "thumbs", "abc123XYZ_0.jpg"), "x");
    writeFileSync(join(benchOld, "benchmark.json"), "{}");
    writeFileSync(join(benchOld, "texto-medicao.json"), "{}");
    mkdirSync(benchNew, { recursive: true });
    writeFileSync(join(benchNew, "benchmark.json"), "{}");

    assert.equal(editionInternalDirs(join(data, "editions")).length, 3);

    // dry-run não toca em nada
    const dry = sweepThirdPartyYouTubeData({ dataDir: data, now: NOW, dryRun: true });
    assert.equal(dry.reduced.length, 3);
    assert.deepEqual(dry.deleted, [benchOld]);
    assert.equal(JSON.parse(readFileSync(join(oldNested, "youtube-title-research.json"), "utf8")).status, "ok");
    assert.ok(existsSync(benchOld));

    const r = sweepThirdPartyYouTubeData({ dataDir: data, now: NOW });
    assert.deepEqual(r.errors, []);
    assert.equal(r.reduced.length, 3);
    for (const p of r.reduced) {
      const j = JSON.parse(readFileSync(p, "utf8"));
      assert.equal(j.status, "expired");
      assert.ok(!JSON.stringify(j).includes("abc123XYZ_0"));
    }
    assert.equal(JSON.parse(readFileSync(join(fresh, "youtube-title-research.json"), "utf8")).status, "ok");
    assert.equal(readFileSync(join(oldNested, "01-approved.json"), "utf8"), "{}");
    assert.ok(!existsSync(benchOld), "benchmark vencido (com miniaturas e medição) continua no disco");
    assert.ok(existsSync(benchNew));

    // 2ª passada: nada a fazer
    const again = sweepThirdPartyYouTubeData({ dataDir: data, now: NOW });
    assert.deepEqual([again.reduced, again.deleted], [[], []]);
  });
});

test("varredura: sem generated_at usa a data de modificação; JSON ilegível vencido é apagado", () => {
  withTmp((data) => {
    const internal = join(data, "editions", "2610", "261005", "_internal");
    mkdirSync(internal, { recursive: true });
    const semData = join(internal, "youtube-title-research.json");
    const quebrado = join(internal, "youtube-title-research-roteiro.json");
    writeFileSync(semData, JSON.stringify(research("", { generated_at: undefined })));
    writeFileSync(quebrado, "{não é json");
    const old = new Date("2026-10-05T00:00:00Z");
    utimesSync(semData, old, old);
    utimesSync(quebrado, old, old);
    const benchSemData = join(data, "youtube-capa-benchmark", "rodada-x");
    mkdirSync(benchSemData, { recursive: true });
    writeFileSync(join(benchSemData, "benchmark.json"), JSON.stringify({ generated_at: "2026-10-20T00:00:00Z" }));

    const r = sweepThirdPartyYouTubeData({ dataDir: data, now: NOW });
    assert.deepEqual(r.reduced, [semData]);
    assert.ok(r.deleted.includes(quebrado) && !existsSync(quebrado));
    assert.ok(r.deleted.includes(benchSemData) && !existsSync(benchSemData));
  });
});

test("varredura sem data/editions nem benchmark não falha", () => {
  withTmp((data) => {
    assert.deepEqual(sweepThirdPartyYouTubeData({ dataDir: join(data, "nada"), now: NOW }), { dry_run: false, reduced: [], deleted: [], errors: [] });
    const msgs: string[] = [];
    expireThirdPartyYouTubeDataSoft(join(data, "nada"), NOW, (m) => msgs.push(m));
    assert.deepEqual(msgs, []);
  });
});

test("dataDirFromEditionDir acha o data/ de uma edição e devolve null fora de editions/", () => {
  assert.equal(dataDirFromEditionDir("/x/repo/data/editions/2612/261211/"), resolve("/x/repo/data"));
  assert.equal(dataDirFromEditionDir("/x/repo/data/editions/261211"), resolve("/x/repo/data"));
  assert.equal(dataDirFromEditionDir("/tmp/qualquer/261211"), null);
});

test("os dois coletores chamam a varredura no início (#15280)", () => {
  const research = readFileSync("scripts/youtube-title-research.ts", "utf8");
  assert.match(research, /expireThirdPartyYouTubeDataSoft\(dataDir/);
  const bench = readFileSync("scripts/youtube-capa-benchmark.ts", "utf8");
  assert.match(bench, /expireThirdPartyYouTubeDataSoft\(join\(ROOT, "data"\)/);
  // e o benchmark expira ANTES de gravar a coleta nova
  assert.ok(bench.indexOf("expireThirdPartyYouTubeDataSoft(") < bench.indexOf("mkdirSync(outDir"));
});
