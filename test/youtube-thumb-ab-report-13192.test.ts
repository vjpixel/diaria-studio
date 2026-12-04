/**
 * test/youtube-thumb-ab-report-13192.test.ts (#13192) — o resultado do teste
 * de capa no lançamento entra no relatório do snapshot do canal (#12075), ao
 * lado da taxa de cliques medida do vídeo: insumo do item 3 da issue.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  THUMB_AB_TEST_FILE,
  applyThumbAbResult,
  buildThumbAbTestRecord,
  renderThumbAbSection,
  tallyThumbAbWinners,
  type ThumbAbTestRecord,
} from "../scripts/lib/diaria/youtube-thumb-ab-test.ts";
import { renderAnalyticsReport, type VideoSnapshotLine } from "../scripts/lib/diaria/youtube-analytics.ts";
import { buildReport, resolveThumbAbTests } from "../scripts/youtube-analytics-snapshot.ts";

const V1 = "xW7F_84f4Pc";
const V2 = "lyh6IZux4FE";
const V3 = "AAAAAAAAAA3";
const START = new Date("2026-12-02T12:00:00Z");
const LATER = new Date("2026-12-17T12:00:00Z");

function active(edition: string, videoId: string): ThumbAbTestRecord {
  return buildThumbAbTestRecord({ edition, videoId, status: "active", variants: ["atual", "van-gogh", "van-gogh-logo"], now: START });
}

function snapLine(videoId: string, edition: string, ctr: number | null, impressions: number | null): VideoSnapshotLine {
  return {
    capturedAt: "2026-12-18T10:00:00Z",
    date: "2026-12-18",
    videoId,
    title: `Horizontal ${edition}`,
    kind: "horizontal",
    edition,
    startDate: "2026-11-20",
    endDate: "2026-12-17",
    views: 100,
    estimatedMinutesWatched: 200,
    averageViewDuration: 120,
    averageViewPercentage: 40,
    subscribersGained: 2,
    subscribersLost: 0,
    thumbnailImpressions: impressions,
    thumbnailCtr: ctr,
    reachLastDay: "2026-12-16",
  };
}

describe("#13192 seção do teste de capa no relatório do snapshot", () => {
  it("lista vencedora, detalhe e CTR do vídeo por teste; conta as vencedoras dos lidos", () => {
    const lido = applyThumbAbResult(active("261202", V1), "van-gogh", "Van Gogh 52,1% · atual 30,0% · logo 17,9%", LATER);
    const semVencedor = applyThumbAbResult(active("261203", V2), "none", "Não há impressões suficientes", LATER);
    const rodando = active("261216", V3);
    const md = renderThumbAbSection([rodando, lido, semVencedor], [snapLine(V1, "261202", 0.043, 1234), snapLine(V2, "261203", null, null)]).join("\n");

    assert.match(md, /^## Teste de capa no lançamento \(#13192\)/);
    assert.match(md, /\| 261202 \| Horizontal 261202 \(xW7F_84f4Pc\) \| lido \| atual, van-gogh, van-gogh-logo \| 2026-12-16 \| fórmula Van Gogh \| Van Gogh 52,1% · atual 30,0% · logo 17,9% \| 1\.234 \| 4,3% \|/);
    assert.match(md, /\| 261203 \| .* \| lido \| .* \| sem vencedor \| Não há impressões suficientes \| — \| — \|/);
    // Vídeo fora do snapshot: id cru, métricas em branco, sem vencedora ainda.
    assert.match(md, /\| 261216 \| AAAAAAAAAA3 \| ativo \| .* \| 2026-12-16 \| — \| — \| — \| — \|/);
    // Ordem por edição.
    assert.ok(md.indexOf("| 261202 |") < md.indexOf("| 261203 |") && md.indexOf("| 261203 |") < md.indexOf("| 261216 |"));
    assert.match(md, /Testes lidos: 2\. Vencedoras: capa padrão \(a do upload\) 0, fórmula Van Gogh 1, Van Gogh \+ logo do protagonista 0, sem vencedor 1\./);
  });

  it("teste não aplicado mostra o motivo; sem nenhum lido, aponta o due", () => {
    const falhou = buildThumbAbTestRecord({ edition: "261204", videoId: V1, status: "failed", variants: ["atual", "van-gogh"], reason: "Chrome indisponível | sem login", now: START });
    const md = renderThumbAbSection([falhou], []).join("\n");
    assert.match(md, /\| 261204 \| xW7F_84f4Pc \| não aplicado \| atual, van-gogh \| — \| — \| Chrome indisponível \/ sem login \| — \| — \|/, "pipe do motivo não quebra a tabela");
    assert.match(md, /Nenhum teste lido ainda .*youtube-thumb-ab-test\.ts due/);
  });

  it("sem teste registrado a seção some (relatório de antes do #13192 inalterado)", () => {
    assert.deepEqual(renderThumbAbSection([], []), []);
    const semCampo = renderAnalyticsReport({ channel: [], daily: [], traffic: [], videos: [] });
    const vazio = renderAnalyticsReport({ channel: [], daily: [], traffic: [], videos: [], thumbAbTests: [] });
    assert.equal(vazio, semCampo);
    assert.doesNotMatch(vazio, /Teste de capa/);
  });

  it("tallyThumbAbWinners ignora testes ainda não lidos", () => {
    const t = tallyThumbAbWinners([active("261202", V1), applyThumbAbResult(active("261203", V2), "atual", "atual 60%", LATER)]);
    assert.deepEqual(t, { atual: 1, "van-gogh": 0, "van-gogh-logo": 0, none: 0 });
  });
});

describe("#13192 buildReport lê o registro do teste de cada edição com horizontal", () => {
  it("registro lido entra no relatório com o CTR do snapshot; ilegível vira aviso sem abortar", () => {
    const dataRoot = mkdtempSync(join(tmpdir(), "yta-ab-"));
    const internal = (aammdd: string) => {
      const dir = join(dataRoot, "editions", aammdd.slice(0, 4), aammdd, "_internal");
      mkdirSync(dir, { recursive: true });
      return dir;
    };
    writeFileSync(join(internal("261202"), "05-youtube-published.json"), JSON.stringify({ videoId: V1, url: `https://youtu.be/${V1}`, status: "uploaded" }));
    const lido = applyThumbAbResult(active("261202", V1), "van-gogh-logo", "logo 48% · Van Gogh 32% · atual 20%", LATER);
    writeFileSync(join(dataRoot, "editions", "2612", "261202", THUMB_AB_TEST_FILE), JSON.stringify(lido));
    writeFileSync(join(internal("261203"), "05-youtube-published.json"), JSON.stringify({ videoId: V2, url: `https://youtu.be/${V2}`, status: "uploaded" }));
    writeFileSync(join(dataRoot, "editions", "2612", "261203", THUMB_AB_TEST_FILE), "{quebrado");
    // Edição com horizontal e sem teste: nada a listar, sem aviso.
    writeFileSync(join(internal("261205"), "05-youtube-published.json"), JSON.stringify({ videoId: V3, url: `https://youtu.be/${V3}`, status: "uploaded" }));
    mkdirSync(join(dataRoot, "youtube-analytics"), { recursive: true });
    writeFileSync(join(dataRoot, "youtube-analytics", "videos.jsonl"), JSON.stringify(snapLine(V1, "261202", 0.051, 2000)) + "\n");

    const warnings: string[] = [];
    const md = buildReport(dataRoot, (m) => warnings.push(m));
    assert.match(md, /## Teste de capa no lançamento \(#13192\)/);
    assert.match(md, /\| 261202 \| Horizontal 261202 \(xW7F_84f4Pc\) \| lido \| .* \| Van Gogh \+ logo do protagonista \| logo 48% · Van Gogh 32% · atual 20% \| 2\.000 \| 5,1% \|/);
    assert.doesNotMatch(md, /\| 261203 \|.*\| lido \|/);
    assert.equal(warnings.filter((w) => /#13192/.test(w)).length, 1);
    assert.match(warnings.find((w) => /#13192/.test(w))!, /261203/);

    const recs = resolveThumbAbTests(dataRoot, new Map([[V1, { edition: "261202", kind: "horizontal" as const }]]));
    assert.deepEqual(recs.map((r) => [r.edition, r.status]), [["261202", "read"]]);
  });
});

describe("#13192 a skill aponta o placar no relatório do snapshot", () => {
  it("SKILL.md (A3b) e o reference citam o --report e a seção", () => {
    for (const p of [".claude/skills/diaria-publica/SKILL.md", ".claude/skills/diaria-publica/reference/capa-teste-van-gogh.md"]) {
      const txt = readFileSync(p, "utf8");
      assert.match(txt, /youtube-analytics-snapshot\.ts --report/, p);
      assert.match(txt, /Teste de capa no lançamento \(#13192\)/, p);
    }
  });
});
