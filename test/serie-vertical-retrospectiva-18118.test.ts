import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ctaExpired, episodeDate, isDatedSerieCorte, promisedSlotAvisos, parseSeriePreset, serieAgenda } from "../scripts/lib/diaria/serie-vertical.ts";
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
    assert.equal(ctaExpired(p, "270118"), false);
    assert.equal(ctaExpired(p, "270119"), true);
  });

  it("agenda: 9 episódios, um por dia de 10 a 18/01, e a chamada vale até o último", () => {
    const a = serieAgenda(CONFIG, SLUG);
    assert.deepEqual(a.map((e) => e.episodio), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(a.map((e) => e.data), [10, 11, 12, 13, 14, 15, 16, 17, 18].map((d) => `2027-01-${d}`));
    assert.equal(p.cta?.valido_ate, a.at(-1)?.data);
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

  it("corte de episódio datado é reconhecido, inclusive -v{M}", () => {
    assert.equal(isDatedSerieCorte([p], "retrospectiva-2026-8"), true);
    assert.equal(isDatedSerieCorte([p], "retrospectiva-2026-8-v2"), true);
    assert.equal(isDatedSerieCorte([p], "retrospectiva-2026-9"), true);
    assert.equal(isDatedSerieCorte([p], "retrospectiva-2026-10"), false);
    assert.equal(isDatedSerieCorte([p], "ia-em-1-minuto-8"), false);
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
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(fixo); } static now() { return fixo; } };
import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
if (process.env.FAKE_CONFIG) { const ler = fs.readFileSync; fs.readFileSync = (p, ...a) => ler(String(p).endsWith("platform.config.json") ? process.env.FAKE_CONFIG : p, ...a); syncBuiltinESMExports(); }`,
    );
    const episodio = (slug: string, tema: string, n = 1) => {
      const preset = parseSeriePreset(CONFIG, slug);
      const serieDir = join("video", preset.pasta);
      put(join(serieDir, `${preset.projeto_prefix}_${n} ${tema}.xml`), "x");
      const rotulo = preset.episodios[n]?.export ?? tema;
      const nome = preset.export_prefix ? `${preset.export_prefix}_${rotulo}` : rotulo;
      for (const r of ["Youtube", "Instagram", "Tiktok"]) put(join(serieDir, preset.editados_dir, `${nome}_${r}_V1.mp4`), `${slug}-${r}`);
    };
    /** Troca o conteúdo dos exports de um episódio (outro sha256). */
    const reexporta = (slug: string, tema: string, conteudo: string) => {
      const preset = parseSeriePreset(CONFIG, slug);
      const nome = preset.export_prefix ? `${preset.export_prefix}_${tema}` : tema;
      for (const r of ["Youtube", "Instagram", "Tiktok"]) put(join("video", preset.pasta, preset.editados_dir, `${nome}_${r}_V1.mp4`), conteudo);
    };
    const corte = (slug: string, date: string, hhmm?: string, publish_confirmed_content?: unknown) => {
      put(join("cortes", slug, "corte.json"), JSON.stringify({ publish_confirmed_at: "2027-01-01T00:00:00Z", date, hhmm, publish_confirmed_content }));
      put(join("cortes", slug, "serie-captions.json"), "{}");
    };
    const roda = (fakeConfig: string, now: string, args: string[]) => {
      const r = spawnSync(
        process.execPath,
        ["--import", pathToFileURL(join(root, "clock.mjs")).href, "--import", "tsx", "scripts/serie-vertical.ts", "--raiz-video", join(root, "video"), "--cortes-dir", join(root, "cortes"), ...args],
        { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", env: { ...process.env, FAKE_NOW: now, FAKE_CONFIG: fakeConfig } },
      );
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout);
    };
    const cli = (now: string, ...args: string[]) => roda("", now, args);
    /** O CLI lendo `config` no lugar do `platform.config.json`. */
    const cliCom = (config: unknown, now: string, ...args: string[]) => {
      put("config.json", JSON.stringify(config));
      return roda(join(root, "config.json"), now, args);
    };
    return { episodio, reexporta, corte, cli, cliCom };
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

  it("episódio datado reagendado (ou -v2) também não move o cursor", () => {
    for (const [slug, date] of [["retrospectiva-2026-3", "270118"], ["retrospectiva-2026-8-v2", "270117"]] as const) {
      const c = cenario();
      c.episodio("ia-em-1-minuto", "Agentes");
      c.corte(slug, date, "15:00");
      const item = c.cli(MANHA).itens[0];
      assert.deepEqual([item.date, item.at], ["270105", "12:00"], slug);
    }
  });

  const ATRASO = "2027-01-11T13:00:00Z"; // 10:00 BRT, um dia depois do episódio 1

  /** Plano e fila do episódio `n`, que têm de concordar (#18170). */
  const planoEFila = (c: ReturnType<typeof cenario>, now: string, n = 1, ...extra: string[]) => [
    c.cli(now, ...extra).itens.find((i: { episodio: number }) => i.episodio === n),
    c.cli(now, "--serie", SLUG, "--episodio", String(n), ...extra),
  ];

  it("#18170: episódio 1 vencido, 2 a 9 sem corte: sai no mesmo dia do 2, na grade geral (fila e plano)", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    for (const out of planoEFila(c, ATRASO)) {
      assert.deepEqual([out.date, out.at], ["270111", "12:00"]);
      assert.match(out.avisos.join(), /episódio #1 atrasado: data prometida 270110 já passou/);
      assert.doesNotMatch(out.avisos.join(), /depois do|já tem/);
    }
  });

  it("#18193: o plano do atrasado não avisa pasta de série sem episódio datado", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    const plano = c.cli(ATRASO, "--serie", SLUG, "--episodio", "1");
    assert.doesNotMatch(plano.avisos.join(), /pasta não existe/);
  });

  it("#18170: horário ocupado fica fora, e o aviso diz depois de qual episódio ele sai", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    c.corte("retrospectiva-2026-2", "270111", "15:00");
    c.corte("outro-270111", "270111", "12:00");
    c.corte("mais-270111", "270111", "17:30");
    for (const out of planoEFila(c, ATRASO)) {
      // 15:00 dos dias 12 a 18 é prometido; o 1º livre é o 12:00 do dia 12.
      assert.deepEqual([out.date, out.at], ["270112", "12:00"]);
      assert.match(out.avisos.join(), /vai sair depois do\(s\) episódio\(s\) #2/);
    }
  });

  it("#18170: nunca propõe horário passado; vertical de outro fluxo lá na frente não empurra", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    c.corte("outro-270120", "270120", "12:00");
    for (const out of planoEFila(c, "2027-01-11T17:00:00Z")) {
      // 14:00 BRT: 12:00 passou, 15:00 é do episódio 2.
      assert.deepEqual([out.date, out.at], ["270111", "17:30"]);
    }
  });

  it("#18170: dois atrasados saem em ordem, mesmo com o 15:00 livre", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes", 1);
    c.episodio(SLUG, "Robos", 2);
    const depois = "2027-01-20T13:00:00Z"; // série inteira vencida, 10:00 BRT
    const um = planoEFila(c, depois, 1);
    const dois = planoEFila(c, depois, 2);
    for (const out of um) assert.deepEqual([out.date, out.at], ["270120", "15:00"]);
    for (const out of dois) assert.deepEqual([out.date, out.at], ["270120", "17:30"]);
  });

  it("#18170: --at vale para o atrasado: primeiro dia livre naquele horário (fila e plano)", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    for (const out of planoEFila(c, ATRASO, 1, "--at", "15:00")) assert.deepEqual([out.date, out.at], ["270119", "15:00"]);
  });

  it("#18170: os args da fila reproduzem o horário e o aviso no plano", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    const item = c.cli(ATRASO).itens[0];
    const plano = c.cli(ATRASO, ...item.args);
    assert.deepEqual([plano.date, plano.at], [item.date, item.at]);
    assert.match(plano.avisos.join(), /episódio #1 atrasado/);
  });

  /** Nenhum par de itens da fila no mesmo (data, horário). */
  const semChoque = (itens: { date: string; at: string }[]) => assert.equal(new Set(itens.map((i) => `${i.date} ${i.at}`)).size, itens.length, JSON.stringify(itens));

  it("#18182: com --at, o prometido com vídeo reserva o horário do --at (fila e plano)", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes", 1);
    c.episodio(SLUG, "Robos", 3);
    const tarde = "2027-01-11T20:00:00Z"; // 17:00 BRT
    const itens = c.cli(tarde, "--at", "12:00").itens;
    semChoque(itens);
    assert.deepEqual(itens.map((i: { episodio: number; date: string; at: string }) => [i.episodio, i.date, i.at]).sort(), [[1, "270113", "12:00"], [3, "270112", "12:00"]]);
    for (const out of planoEFila(c, tarde, 1, "--at", "12:00")) assert.deepEqual([out.date, out.at], ["270113", "12:00"]);
  });

  it("#18182: prometido sem vídeo não muda o horário de série sem data com --at (fila e plano)", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    const dia10 = "2027-01-10T13:00:00Z"; // 10:00 BRT
    const plano = c.cli(dia10, "--serie", "ia-em-1-minuto", "--episodio", "1", "--at", "12:00");
    for (const out of [plano, c.cli(dia10, "--at", "12:00").itens[0]]) assert.deepEqual([out.date, out.at], ["270110", "12:00"]);
  });

  it("#18182: vencido sem vídeo pronto não segura horário (fila e plano)", () => {
    const c = cenario();
    c.episodio(SLUG, "Robos", 2);
    for (const out of planoEFila(c, "2027-01-12T13:00:00Z", 2)) assert.deepEqual([out.date, out.at], ["270112", "12:00"]);
    const d = cenario();
    d.episodio(SLUG, "Agentes", 8);
    for (const out of planoEFila(d, "2027-01-20T13:00:00Z", 8)) assert.deepEqual([out.date, out.at], ["270120", "15:00"]);
  });

  it("#18182: vencido já publicado sob outro slug (sha256) não segura horário (fila e plano)", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes", 1);
    c.episodio(SLUG, "Robos", 2);
    // O conteúdo de cada export do `cenario` é `{slug}-{rede}`: o mesmo nos dois episódios, então troca o do 1.
    c.reexporta(SLUG, "Agentes", "outro-conteudo");
    c.corte("outro-270111", "270111", "09:00", { video_sha256: createHash("sha256").update("outro-conteudo").digest("hex") });
    for (const out of planoEFila(c, "2027-01-12T13:00:00Z", 2)) assert.deepEqual([out.date, out.at], ["270112", "12:00"]);
  });

  it("#18182: corte -v{M} autorizado faz o episódio na fila como no plano", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes", 1);
    c.episodio(SLUG, "Robos", 2);
    c.corte("retrospectiva-2026-1-v2", "270110", "15:00");
    const fila = c.cli("2027-01-12T13:00:00Z");
    assert.deepEqual(fila.itens.map((i: { episodio: number }) => i.episodio), [2]);
    assert.deepEqual(fila.publicados.map((p: { episodio: number; por: string; ref: string }) => [p.episodio, p.por, p.ref]), [[1, "slug", "retrospectiva-2026-1-v2"]]);
    for (const out of planoEFila(c, "2027-01-12T13:00:00Z", 2)) assert.deepEqual([out.date, out.at], ["270112", "12:00"]);
  });

  it("horário reagendado continua ocupado; --at pula o dia; --date explícito só avisa", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    c.corte("retrospectiva-2026-3", "270105", "12:00");
    assert.equal(c.cli(MANHA).itens[0].at, "17:30");
    // --at 15:00 em 10/01: os dias até 18/01 são das datas prometidas.
    const d = cenario();
    d.episodio("ia-em-1-minuto", "Agentes");
    const dia10 = "2027-01-10T13:00:00Z";
    assert.equal(d.cli(dia10, "--serie", "ia-em-1-minuto", "--episodio", "1", "--at", "15:00").date, "270119");
    assert.equal(d.cli(dia10, "--at", "15:00").itens[0].date, "270119");
    const explicito = c.cli(MANHA, "--serie", "ia-em-1-minuto", "--episodio", "1", "--date", "270105", "--at", "12:00");
    assert.deepEqual([explicito.date, explicito.at], ["270105", "12:00"]);
    assert.match(explicito.avisos.join(), /já tem vertical autorizado/);
  });

  it("#18162: último horário de hoje ocupado não vira imediato num horário passado (fila e plano)", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    c.corte("retrospectiva-2026-3", "270113", "17:30");
    const tarde = "2027-01-13T16:00:00Z"; // 13:00 BRT
    const item = c.cli(tarde).itens[0];
    assert.deepEqual([item.date, item.at, item.imediato], ["270114", "12:00", false]);
    const plano = c.cli(tarde, "--serie", "ia-em-1-minuto", "--episodio", "1");
    assert.deepEqual([plano.date, plano.at], ["270114", "12:00"]);
  });

  it("#18162: sem horário futuro hoje e nada ocupado, a fila segue com imediato", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    const item = c.cli("2027-01-05T21:00:00Z").itens[0]; // 18:00 BRT
    assert.deepEqual([item.date, item.at, item.imediato], ["270105", "17:30", true]);
  });

  it("--date explícito numa data vencida não promete horário livre", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes");
    c.corte("retrospectiva-2026-2", "270111", "15:00");
    const out = c.cli("2027-01-11T13:00:00Z", "--serie", SLUG, "--episodio", "1", "--date", "270111");
    assert.doesNotMatch(out.avisos.join(), /horário livre/);
    assert.match(out.avisos.join(), /já tem vertical autorizado/);
  });

  it("o último episódio datado avisa sobre o CTA da série", () => {
    const c = cenario();
    c.episodio(SLUG, "Agentes", 9);
    assert.match(c.cli(MANHA, "--serie", SLUG, "--episodio", "9").avisos.join(), /último da série/);
  });

  it("série com erro de config vira aviso no plano das outras e falha no dela", () => {
    const c = cenario();
    c.episodio("ia-em-1-minuto", "Agentes");
    const quebrado = structuredClone(CONFIG);
    quebrado.publishing.series[SLUG].episodios["1"].tema = "";
    const out = c.cliCom(quebrado, MANHA, "--serie", "ia-em-1-minuto", "--episodio", "1");
    assert.match(out.avisos.join(), /série retrospectiva-2026 com erro de config/);
    assert.throws(() => c.cliCom(quebrado, MANHA, "--serie", SLUG, "--episodio", "1"), /tema precisa ser texto/);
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
