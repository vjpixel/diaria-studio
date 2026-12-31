import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

/** O CLI de verdade, com o relógio fixado por um `--import` (as datas prometidas envelhecem). */
describe("#18118 CLI: data prometida e horários ocupados", () => {
  const roots: string[] = [];
  after(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));

  function cenario() {
    const root = mkdtempSync(join(tmpdir(), "retro-18118-"));
    roots.push(root);
    const put = (rel: string, content: string) => {
      const f = join(root, rel);
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, content);
    };
    put(
      "clock.mjs",
      `const Real = Date; const fixo = Real.parse(process.env.FAKE_NOW);
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(fixo); } static now() { return fixo; } };`,
    );
    const episodio = (slug: string, tema: string) => {
      const preset = parseSeriePreset(CONFIG, slug);
      const serieDir = join("video", preset.pasta);
      put(join(serieDir, `${preset.projeto_prefix}_1 ${tema}.xml`), "x");
      const rotulo = preset.episodios[1]?.export ?? tema;
      const nome = preset.export_prefix ? `${preset.export_prefix}_${rotulo}` : rotulo;
      for (const r of ["Youtube", "Instagram", "Tiktok"]) put(join(serieDir, preset.editados_dir, `${nome}_${r}_V1.mp4`), `${slug}-${r}`);
    };
    const corte = (slug: string, date: string, hhmm?: string) => {
      put(join("cortes", slug, "corte.json"), JSON.stringify({ publish_confirmed_at: "2027-01-01T00:00:00Z", date, hhmm }));
      put(join("cortes", slug, "serie-captions.json"), "{}");
    };
    const cli = (now: string, ...args: string[]) => {
      const r = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(join(root, "clock.mjs")).href, "--import", "tsx", "scripts/serie-vertical.ts", "--raiz-video", join(root, "video"), "--cortes-dir", join(root, "cortes"), ...args],
        { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: { ...process.env, FAKE_NOW: now } },
      );
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    return { episodio, corte, cli };
  }
  const MANHA = "2027-01-05T13:00:00Z"; // 10:00 BRT

  it("episódio autorizado na data prometida não empurra os outros verticais (fila e plano)", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    c.corte("retrospectiva-2026-8", "270117", "15:00");
    const item = c.cli(MANHA).itens[0];
    assert.deepEqual([item.date, item.at], ["270105", "12:00"]);
    const plano = c.cli(MANHA, "--serie", "ia-em-1-minuto", "--episodio", "1");
    assert.deepEqual([plano.date, plano.at], ["270105", "12:00"]);
  });

  it("corte fora da data prometida segue movendo o cursor", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    c.corte("retrospectiva-2026-8", "270118", "15:00");
    assert.equal(c.cli(MANHA).itens[0].date, "270118");
  });

  for (const hhmm of ["15:00", undefined]) {
    it(`a fila avisa o choque com corte autorizado (${hhmm ?? "sem hhmm: dia inteiro"}) na data prometida`, () => {
      const c = cenario();
      c.episodio(SLUG, "Agentes");
      c.corte("outro-270110", "270110", hhmm);
      const item = c.cli(MANHA).itens[0];
      assert.deepEqual([item.date, item.at], ["270110", "15:00"]);
      assert.match(item.avisos.join(), /já tem outro vertical: outro-270110/);
    });
  }

  it("plano sem --date usa a data prometida; com os args da fila, avisa o horário de hoje já passado", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    const plano = c.cli(MANHA, "--serie", SLUG, "--episodio", "1");
    assert.deepEqual([plano.date, plano.at], ["270110", "15:00"]);
    const tarde = "2027-01-10T19:00:00Z"; // 16:00 BRT do dia prometido
    const item = c.cli(tarde).itens[0];
    const daFila = c.cli(tarde, ...item.args);
    assert.match(daFila.avisos.join(), /já passou ou está a menos/);
    assert.match(c.cli(MANHA, "--serie", SLUG, "--episodio", "1", "--date", "270112").avisos.join(), /data prometida 270110 ignorada/);
  });
});
