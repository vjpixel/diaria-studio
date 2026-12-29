/** #17496: o nosso vídeo fica fora do CTR por categoria, e só dele. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ehNossoVideo, idsDosNossosVideos } from "../scripts/lib/link-ctr-nosso-video.ts";
import { parseCtrFromCsv } from "../scripts/update-audience.ts";
import { buildTopCategoriesFromRows } from "../scripts/build-diaria-dashboard-data.ts";

const NOSSO = "https://youtu.be/AAAAAAAAAAA";
const TERCEIRO = "https://youtu.be/BBBBBBBBBBB";
const D1 = `${NOSSO}?utm_medium=email&utm_campaign=video-d1-261117`;
const BOX0 = "https://youtu.be/CCCCCCCCCCC?utm_medium=email&utm_campaign=video-box0-261118";
const linhas = [
  { base_url: D1, clicks: 40 },
  { base_url: NOSSO, clicks: 17 }, // mesmo vídeo num box, sem campanha
  { base_url: `${NOSSO}?utm_medium=email&utm_campaign=stack-26w46`, clicks: 3 },
  { base_url: BOX0, clicks: 5 },
  { base_url: TERCEIRO, clicks: 2 },
  { base_url: `${TERCEIRO}?utm_medium=newsletter&utm_campaign=titulo-do-post`, clicks: 1 },
].map((l) => ({
  date: "2026-11-17",
  post_title: "Edicao",
  section_title: "",
  verified_clicks: String(l.clicks),
  anchor: "x",
  base_url: l.base_url,
  domain: "youtu.be",
  category: "Curiosidade",
  origin: "INT",
  unique_opens: "100",
  unique_verified_clicks: String(l.clicks),
  ctr_pct: String(l.clicks),
}));

describe("nosso vídeo x vídeo de terceiro (#17496)", () => {
  it("marca pelo id da campanha, inclusive nas linhas sem ela", () => {
    const ids = idsDosNossosVideos(linhas);
    assert.deepEqual([...ids].sort(), ["AAAAAAAAAAA", "CCCCCCCCCCC"]);
    assert.deepEqual(linhas.map((l) => ehNossoVideo(l.base_url, ids)), [true, true, true, true, false, false]);
  });

  it("perfil e afinidade: categoria, fonte e origem só com o terceiro", () => {
    const [header, ...rest] = [Object.keys(linhas[0]), ...linhas.map((l) => Object.values(l))];
    const csv = [header, ...rest].map((c) => c.join(",")).join("\n");
    const r = parseCtrFromCsv(csv, new Date("2026-11-17"))!;
    assert.equal(r.byCategory.get("Curiosidade")!.count, 2);
    assert.equal(r.byCategory.get("Curiosidade")!.clicks, 3);
    assert.equal(r.byCatOrigin.get("Curiosidade|INT")!.clicks, 3);
    for (const agg of [r.byDomain.get("youtu.be")!, r.byOrigin.get("INT")!]) {
      assert.equal(agg.count, 2);
      assert.equal(agg.clicks, 3);
    }
    assert.equal(r.filteredNossoVideo, 4);
    assert.equal(r.totalLinks, 2);
  });

  it("painel: top_categories sem o nosso vídeo", () => {
    const [cat] = buildTopCategoriesFromRows(linhas);
    assert.equal(cat.link_count, 2);
    assert.equal(cat.total_clicks, 3);
  });
});
