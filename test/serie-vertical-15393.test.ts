/**
 * test/serie-vertical-15393.test.ts (#15393)
 *
 * `/diaria-serie-vertical` fora da "IA em 1 minuto": a série "Quiz e dica"
 * (exports na raiz da pasta, sem prefixo, rótulo do export diferente do tema,
 * `_Instagram_1` sem `V`, CTA por episódio) e o vertical avulso, de série
 * nenhuma, com os defaults de `publishing.vertical_por_rede`. Nomes reais da
 * pasta em 12/12/2026. Sem rede e sem disco.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  avulsoCorteSlug,
  avulsoSrts,
  ctaExpired,
  nextEpisodeNumber,
  parseSeriePreset,
  parseVerticalDefaults,
  pickSerieExports,
  planSerieEpisode,
  planVerticalAvulso,
} from "../scripts/lib/diaria/serie-vertical.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));

const QUIZ_DIR = "I:/Meu Drive/diaria-studio-video/CONTEÚDOS/Quiz e dica";
const QUIZ_NAMES = [
  "BR5A8339.MP4",
  "Dica_Instagram_V1.mp4",
  "Dica_Tiktok_V1.mp4",
  "Dica_Youtube_V1.mp4",
  "Quiz 1_Instagram_1.mp4",
  "Quiz 1_Tiktok_V1.mp4",
  "Quiz 1_Youtube_V1.mp4",
  "quiz-e-dica_1 Quiz de nivel - legendas.srt",
  "quiz-e-dica_1 Quiz de nivel - link - legendas.srt",
  "quiz-e-dica_1 Quiz de nivel - link.xml",
  "quiz-e-dica_1 Quiz de nivel.wav",
  "quiz-e-dica_1 Quiz de nivel.xml",
  "quiz-e-dica_2 Quiz autoavaliacao - legendas.srt",
  "quiz-e-dica_2 Quiz autoavaliacao.xml",
  "quiz-e-dica_3 Dica facil - legendas.srt",
  "quiz-e-dica_3 Dica facil.xml",
];
const corte = (slug: string) => `C:/repo/data/cortes/${slug}`;
const val = (cmd: string[], f: string) => cmd[cmd.indexOf(f) + 1];

describe("serie-vertical (#15393): preset com herança", () => {
  it("as duas séries do config validam e herdam destinos e autoria de vertical_por_rede", () => {
    for (const slug of ["ia-em-1-minuto", "quiz-e-dica"]) {
      const p = parseSeriePreset(CONFIG, slug);
      assert.equal(p.rede_padrao, "tiktok");
      assert.deepEqual(p.versoes, { youtube_shorts: "youtube", instagram: "instagram" });
      assert.equal(p.instagram_author, "vjpixel");
      assert.deepEqual(p.instagram_collab, ["diar.ia.br"]);
      assert.equal(p.horario, "12:00");
    }
  });

  it("a série sobrescreve o que define (hashtags), o resto vem do default", () => {
    const cfg = {
      publishing: {
        vertical_por_rede: { horario: "12:00", destinos: ["instagram", "facebook:diaria"], rede_padrao: "tiktok", versoes: { instagram: "instagram" }, instagram_author: "vjpixel", instagram_collab: [], hashtags: ["#A"], cta: null },
        series: { s: { nome: "S", pasta: "P", export_prefix: "", projeto_prefix: "s", hashtags: ["#B"], horario: "18:00" } },
      },
    };
    const p = parseSeriePreset(cfg, "s");
    assert.deepEqual(p.hashtags, ["#B"]);
    assert.equal(p.horario, "18:00");
    assert.deepEqual(p.destinos, ["instagram", "facebook:diaria"]);
    assert.equal(p.editados_dir, "Editados");
  });

  it("sem default e sem o campo na série, recusa (nunca inventa destino)", () => {
    const cfg = { publishing: { series: { s: { nome: "S", pasta: "P", export_prefix: "", projeto_prefix: "s" } } } };
    assert.throws(() => parseSeriePreset(cfg, "s"), /horario/);
  });

  it("episodios: chave não numérica e palavra do Instagram minúscula são recusadas", () => {
    const base = CONFIG.publishing.series["quiz-e-dica"];
    const withEp = (episodios: unknown) => ({ publishing: { ...CONFIG.publishing, series: { q: { ...base, episodios } } } });
    assert.throws(() => parseSeriePreset(withEp({ um: { export: "X" } }), "q"), /número do episódio/);
    assert.throws(() => parseSeriePreset(withEp({ "1": { cta: { texto: "t", url: "https://x", palavra_instagram: "quiz" } } }), "q"), /palavra_instagram/);
  });

  it("vertical_por_rede do config valida para o avulso", () => {
    const d = parseVerticalDefaults(CONFIG);
    assert.equal(d.rede_padrao, "tiktok");
    assert.equal(d.cta, null);
    assert.throws(() => parseVerticalDefaults({ publishing: {} }), /vertical_por_rede/);
  });
});

describe("serie-vertical (#15393): exports sem prefixo e sem V", () => {
  it("prefixo vazio casa o rótulo inteiro; `_1` vale como V1 e sai em unversioned", () => {
    const { picked, ambiguous, unversioned } = pickSerieExports(QUIZ_NAMES, "", "Quiz 1");
    assert.equal(picked.instagram?.file, "Quiz 1_Instagram_1.mp4");
    assert.equal(picked.instagram?.version, 1);
    assert.equal(picked.youtube?.file, "Quiz 1_Youtube_V1.mp4");
    assert.deepEqual(ambiguous, {});
    assert.deepEqual(unversioned, ["Quiz 1_Instagram_1.mp4"]);
  });

  it("`_1` e `_V1` da mesma rede empatam: ambíguo, nunca escolha silenciosa", () => {
    const { picked, ambiguous } = pickSerieExports(["Dica_Instagram_1.mp4", "Dica_Instagram_V1.mp4"], "", "Dica");
    assert.equal(picked.instagram, undefined);
    assert.deepEqual(ambiguous.instagram, ["Dica_Instagram_1.mp4", "Dica_Instagram_V1.mp4"]);
  });

  it("rótulo de outro vertical da mesma pasta não entra", () => {
    assert.deepEqual(pickSerieExports(QUIZ_NAMES, "", "Quiz").picked, {});
  });
});

describe("serie-vertical (#15393): série Quiz e dica", () => {
  const preset = parseSeriePreset(CONFIG, "quiz-e-dica");
  const plan = (episodio: number) =>
    planSerieEpisode({ preset, episodio, serieDir: QUIZ_DIR, names: QUIZ_NAMES, editadosNames: QUIZ_NAMES, date: "261214", at: "12:00", corteDir: corte(`quiz-e-dica-${episodio}`) });

  it("episódio 1: rótulo 'Quiz 1' (tema 'Quiz de nivel'), exports na raiz, CTA do quiz", () => {
    const p = plan(1);
    assert.equal(p.tema, "Quiz de nivel");
    assert.equal(p.label, "Quiz 1");
    assert.equal(p.exports.instagram, `${QUIZ_DIR}/Quiz 1_Instagram_1.mp4`);
    assert.deepEqual(p.missing, []);
    assert.equal(p.cta?.palavra_instagram, null);
    assert.equal(p.cta?.url, "https://diar.ia.br/quiz/nivel-ia");
    assert.equal(ctaExpired(p, "270101"), false, "CTA do quiz não vence");
    assert.match(val(p.command, "--video-for")!, /instagram=C:\/repo\/data\/cortes\/quiz-e-dica-1\/quiz-e-dica-1--instagram\.mp4/);
    assert.equal(p.srts[0], `${QUIZ_DIR}/quiz-e-dica_1 Quiz de nivel - legendas.srt`);
  });

  it("episódio 3: rótulo 'Dica', CTA herdado da série", () => {
    const p = plan(3);
    assert.equal(p.label, "Dica");
    assert.equal(p.cta?.url, "https://diar.ia.br/evento/delegueclaude");
    assert.equal(val(p.command, "--video"), `${corte("quiz-e-dica-3")}/quiz-e-dica-3--tiktok.mp4`);
  });

  it("episódio 2 sem export: missing com o nome esperado (o tema, sem entrada em episodios)", () => {
    const p = plan(2);
    assert.deepEqual(p.missing, ["instagram", "tiktok", "youtube"]);
    assert.equal(p.expectedName, "Quiz autoavaliacao_{Rede}_V{n}.mp4");
  });

  it("IA em 1 minuto segue com Editados/ e prefixo", () => {
    const ia = parseSeriePreset(CONFIG, "ia-em-1-minuto");
    const p = planSerieEpisode({
      preset: ia,
      episodio: 2,
      serieDir: "I:/v/IA",
      names: ["ia-em-1-minuto_2 Prompt.xml"],
      editadosNames: ["IA em 1 minuto_Prompt_Tiktok_V1.mp4", "IA em 1 minuto_Prompt_Youtube_V1.mp4", "IA em 1 minuto_Prompt_Instagram_V1.mp4"],
      date: "261211",
      at: "12:00",
      corteDir: corte("ia-em-1-minuto-2"),
    });
    assert.equal(p.exports.tiktok, "I:/v/IA/Editados/IA em 1 minuto_Prompt_Tiktok_V1.mp4");
    assert.equal(p.expectedName, "IA em 1 minuto_Prompt_{Rede}_V{n}.mp4");
  });
});

describe("serie-vertical (#15393): vertical avulso", () => {
  const cfg = parseVerticalDefaults(CONFIG);

  it("slug = nome normalizado + data", () => {
    assert.equal(avulsoCorteSlug("Dica Fácil!", "261215"), "dica-facil-261215");
    assert.throws(() => avulsoCorteSlug("!!!", "261215"), /--slug/);
  });

  it("o trio do nome na pasta, com os defaults e sem CTA", () => {
    const p = planVerticalAvulso({ cfg, nome: "Dica", slug: "dica-261215", dir: QUIZ_DIR, names: QUIZ_NAMES, date: "261215", at: "12:00", corteDir: corte("dica-261215") });
    assert.deepEqual(p.missing, []);
    assert.equal(p.cta, null);
    assert.equal(val(p.command, "--corte"), "dica-261215");
    assert.equal(val(p.command, "--instagram-author"), "vjpixel");
    assert.equal(val(p.command, "--only"), cfg.destinos.join(","));
    assert.match(val(p.command, "--video-for")!, /(^|,)facebook:diaria=default(,|$)/);
  });

  it("legendas do avulso: .srt que começa pelo nome", () => {
    assert.deepEqual(avulsoSrts(["Dica - legendas.srt", "Dica - link - legendas.srt", "quiz-e-dica_3 Dica facil - legendas.srt", "Dica_Tiktok_V1.mp4"], "dica"), [
      "Dica - legendas.srt",
      "Dica - link - legendas.srt",
    ]);
  });
});

describe("serie-vertical (#15393): skill", () => {
  const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");
  it("documenta o modo avulso e a palavra do Instagram por CTA", () => {
    assert.match(skill, /--avulso --nome/);
    assert.match(skill, /palavra_instagram/);
    assert.match(skill, /vertical_por_rede/);
  });
});

describe("serie-vertical (#15393): achados do review da PR #15398", () => {
  const preset = parseSeriePreset(CONFIG, "quiz-e-dica");
  const base = CONFIG.publishing.series["quiz-e-dica"];
  const withSerie = (over: Record<string, unknown>) => ({ publishing: { ...CONFIG.publishing, series: { q: { ...base, ...over } } } });

  it("chave digitada errada na série ou no episódio é recusada (não vira herança)", () => {
    assert.throws(() => parseSeriePreset(withSerie({ destino: ["instagram"] }), "q"), /chave desconhecida destino/);
    assert.throws(() => parseSeriePreset(withSerie({ episodios: { "2": { export: "Quiz 2", CTA: {} } } }), "q"), /chave desconhecida CTA/);
    assert.throws(() => parseSeriePreset(withSerie({ episodios: { "2": "Quiz 2" } }), "q"), /precisa ser objeto/);
  });

  it("destino proibido no --video-for não entra em versoes; collab/hashtags ausentes nos dois níveis recusam", () => {
    const d = CONFIG.publishing.vertical_por_rede;
    const cfg = (over: Record<string, unknown>) => ({ publishing: { vertical_por_rede: { ...d, ...over } } });
    assert.throws(() => parseVerticalDefaults(cfg({ destinos: [...d.destinos, "linkedin_page_repost"], versoes: { ...d.versoes, linkedin_page_repost: "youtube" } })), /sem vídeo próprio/);
    const { instagram_collab: _c, ...semCollab } = d;
    assert.throws(() => parseVerticalDefaults({ publishing: { vertical_por_rede: semCollab } }), /instagram_collab ausente/);
  });

  it("episódio sem CTA próprio numa série com CTA por episódio: aviso de CTA herdado", () => {
    const p = planSerieEpisode({ preset, episodio: 3, serieDir: QUIZ_DIR, names: QUIZ_NAMES, editadosNames: QUIZ_NAMES, date: "261214", at: "12:00", corteDir: corte("quiz-e-dica-3") });
    assert.ok(p.avisos.some((a) => /episódio 3 sem cta próprio.*herdou o da série/.test(a)), p.avisos.join(" | "));
    const p1 = planSerieEpisode({ preset, episodio: 1, serieDir: QUIZ_DIR, names: QUIZ_NAMES, editadosNames: QUIZ_NAMES, date: "261214", at: "12:00", corteDir: corte("quiz-e-dica-1") });
    assert.ok(!p1.avisos.some((a) => /sem cta próprio/.test(a)));
    assert.ok(p1.avisos.some((a) => /sem "V".*Quiz 1_Instagram_1/.test(a)), "versão sem V vai aos avisos do gate");
  });

  it("avulso sem palavra do Instagram: aviso de que a legenda vai para o link da bio", () => {
    const p = planVerticalAvulso({ cfg: parseVerticalDefaults(CONFIG), nome: "Dica", slug: "dica-261215", dir: QUIZ_DIR, names: QUIZ_NAMES, date: "261215", at: "12:00", corteDir: corte("dica-261215") });
    assert.ok(p.avisos.some((a) => /link da bio/.test(a)));
  });

  it("número sem V misturado com _V{n} na mesma rede é ambíguo, e ambíguo não aparece como ausente", () => {
    const names = ["Dica_Instagram_V3.mp4", "Dica_Instagram_1080.mp4", "Dica_Tiktok_V1.mp4", "Dica_Youtube_V1.mp4"];
    assert.deepEqual(pickSerieExports(names, "", "Dica").ambiguous.instagram, ["Dica_Instagram_1080.mp4", "Dica_Instagram_V3.mp4"]);
    const p = planVerticalAvulso({ cfg: parseVerticalDefaults(CONFIG), nome: "Dica", slug: "dica-261215", dir: QUIZ_DIR, names, date: "261215", at: "12:00", corteDir: corte("dica-261215") });
    assert.deepEqual(p.missing, []);
    assert.ok(p.ambiguous.instagram);
  });

  it("--aceitar-faltantes guarda a rede aceita em missing_aceitos e avisa", () => {
    const names = QUIZ_NAMES.filter((n) => n !== "Dica_Instagram_V1.mp4");
    const p = planSerieEpisode({ preset, episodio: 3, serieDir: QUIZ_DIR, names, editadosNames: names, date: "261214", at: "12:00", corteDir: corte("quiz-e-dica-3"), acceptMissing: true });
    assert.deepEqual(p.missing, []);
    assert.deepEqual(p.missing_aceitos, ["instagram"]);
    assert.ok(p.avisos.some((a) => /aceitas no vídeo tiktok: instagram/.test(a)));
  });

  it("slug de avulso com data no espaço da série não vira episódio 261215", () => {
    assert.equal(nextEpisodeNumber(["quiz-e-dica-1", "quiz-e-dica-261215"], preset), 2);
  });

  it(".srt do avulso exige fronteira depois do nome", () => {
    assert.deepEqual(avulsoSrts(["Dicas extras - legendas.srt", "Dica - legendas.srt", "Dica.srt"], "Dica"), ["Dica.srt", "Dica - legendas.srt"]);
    assert.deepEqual(avulsoSrts(["quiz-e-dica_1 Quiz de nivel - legendas.srt"], "Quiz"), []);
  });
});

describe("serie-vertical (#17594): nenhuma série configurada pede comentário com palavra no Instagram", () => {
  for (const slug of Object.keys(CONFIG.publishing.series).filter((k) => !k.endsWith("_note"))) {
    it(`${slug}: série e episódios sem palavra_instagram, e o gate não pede uma`, () => {
      const preset = parseSeriePreset(CONFIG, slug);
      const ctas = [preset.cta, ...Object.values(preset.episodios).map((e) => e.cta)];
      assert.deepEqual(ctas.filter((c) => c?.palavra_instagram), []);
      const p = planSerieEpisode({ preset, episodio: 1, serieDir: QUIZ_DIR, names: [`${preset.projeto_prefix}_1 Tema.xml`], editadosNames: [], date: "261230", at: "12:00", corteDir: corte(`${slug}-1`) });
      assert.equal(p.cta?.palavra_instagram ?? null, null);
      assert.ok(p.avisos.some((a) => /link da bio/.test(a)), p.avisos.join(" | "));
      assert.ok(!p.avisos.some((a) => /pegar a palavra|Comente [A-Z]/.test(a)), p.avisos.join(" | "));
    });
  }
});
