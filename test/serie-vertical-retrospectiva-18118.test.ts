import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ctaExpired, episodeDate, parseSeriePreset, serieAgenda } from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue } from "../scripts/lib/diaria/serie-vertical-fila.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const SLUG = "retrospectiva-2026";

describe("#18118 série retrospectiva-2026", () => {
  const p = parseSeriePreset(CONFIG, SLUG);

  it("pasta, export, horário, hashtags, autoria e CTA", () => {
    assert.equal(p.pasta, "CONTEÚDOS/RETROSPECTIVA 2026");
    assert.equal(p.export_prefix, "Retrospectiva 2026");
    assert.deepEqual(p.horarios, ["15:00"]);
    assert.deepEqual(p.hashtags, ["#Retrospectiva2026", "#InteligenciaArtificial"]);
    assert.equal(p.instagram_author, null);
    assert.deepEqual(p.instagram_collab, ["vjpixel"]);
    assert.equal(ctaExpired(p, "270117"), false);
    assert.equal(ctaExpired(p, "270118"), true);
  });

  it("agenda: um episódio por dia de 10 a 17/01", () => {
    const a = serieAgenda(CONFIG, SLUG);
    assert.deepEqual(a.map((e) => e.data), [10, 11, 12, 13, 14, 15, 16, 17].map((d) => `2027-01-${d}`));
    assert.equal(episodeDate(p, 1), "270110");
  });

  it("recusa data inválida", () => {
    const bad = structuredClone(CONFIG);
    bad.publishing.series[SLUG].episodios["1"].data = "2027-02-30";
    assert.throws(() => parseSeriePreset(bad, SLUG), /AAAA-MM-DD/);
  });

  it("a fila agenda o episódio na data prometida, não no primeiro dia livre", () => {
    const names = ["Youtube", "Instagram", "Tiktok"].map((r) => `Retrospectiva 2026_Agentes_${r}_V1.mp4`);
    const fila = buildVerticalQueue({
      cfg: p,
      series: [{ preset: p, serieNames: ["retrospectiva-2026_1 Agentes.xml"], exports: { dir: "/s/Editados", names, mtimes: {} } }],
      avulsoDirs: [],
      published: { slugs: new Set(), shas: new Set() },
      shaOf: () => null,
      now: new Date("2027-01-05T13:00:00Z"),
      lastAuthorizedDate: null,
    });
    assert.deepEqual(fila.itens.map((i) => [i.date, i.at]), [["270110", "15:00"]]);
  });
});
