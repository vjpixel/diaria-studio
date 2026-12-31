import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ctaExpired, episodeDate, isPromisedCorte, promisedSlotAvisos, parseSeriePreset, serieAgenda } from "../scripts/lib/diaria/serie-vertical.ts";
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

  const fila = (now: string, extra: { startDate?: string; at?: string; occupied?: { slug: string; date: string; at: string }[] } = {}) => {
    const names = ["Youtube", "Instagram", "Tiktok"].map((r) => `Retrospectiva 2026_Agentes_${r}_V1.mp4`);
    return buildVerticalQueue({
      cfg: p,
      series: [{ preset: p, serieNames: ["retrospectiva-2026_1 Agentes.xml"], exports: { dir: "/s/Editados", names, mtimes: {} } }],
      avulsoDirs: [],
      published: { slugs: new Set(), shas: new Set() },
      shaOf: () => null,
      now: new Date(now),
      lastAuthorizedDate: null,
      ...extra,
    }).itens[0]!;
  };

  it("--date explícito vence a data prometida; data passada cai no horário livre", () => {
    assert.equal(fila("2027-01-05T13:00:00Z", { startDate: "270112" }).date, "270112");
    const passada = fila("2027-01-20T13:00:00Z");
    assert.equal(passada.date, "270120");
    assert.match(passada.avisos.join(), /já passou/);
  });

  it("avisa choque de horário na data prometida", () => {
    const i = fila("2027-01-05T13:00:00Z", { occupied: [{ slug: "outro", date: "270110", at: "15:00" }] });
    assert.match(i.avisos.join(), /já tem outro vertical: outro/);
  });

  it("corte na data prometida não move o cursor; fora dela move", () => {
    assert.equal(isPromisedCorte([p], "retrospectiva-2026-8", "270117"), true);
    assert.equal(isPromisedCorte([p], "retrospectiva-2026-8", "270118"), false);
    assert.equal(isPromisedCorte([p], "ia-em-1-minuto-8", "270117"), false);
  });

  it("aviso de horário de hoje já passado e recusa de data repetida", () => {
    assert.equal(promisedSlotAvisos("270110", "15:00", new Date("2027-01-10T19:00:00Z")).length, 1);
    assert.deepEqual(promisedSlotAvisos("270110", "15:00", new Date("2027-01-10T12:00:00Z")), []);
    const bad = structuredClone(CONFIG);
    bad.publishing.series[SLUG].episodios["2"].data = "2027-01-10";
    assert.throws(() => parseSeriePreset(bad, SLUG), /sem repetir/);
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
