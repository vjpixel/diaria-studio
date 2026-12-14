/**
 * test/serie-vertical-sem-versao-15554.test.ts (#15554)
 *
 * Em 13/12/2026 os episódios 3 (Tokens) e 4 (Modelo) da "IA em 1 minuto"
 * estavam prontos em `Editados/` com nome sem sufixo de versão
 * (`IA em 1 minuto_Modelo_Tiktok.mp4`), e um deles com a rede digitada errado
 * (`IA em 1 minuto_Tokens_Instaram.mp4`). A fila respondeu "nenhum vertical
 * pronto", sem nada em `fora`, e o modo explícito deu exit 3 com as três redes
 * em `missing`. Agora: sem versão = V1 com aviso; rede não reconhecida vai
 * para `fora` com o motivo, nunca some.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseSeriePreset,
  parseVerticalDefaults,
  pickSerieExports,
  planSerieEpisode,
  unrecognizedSerieExports,
} from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue, trioLabels, type FilaDirListing } from "../scripts/lib/diaria/serie-vertical-fila.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const CFG = parseVerticalDefaults(CONFIG);
const IA = parseSeriePreset(CONFIG, "ia-em-1-minuto");
const QUIZ = parseSeriePreset(CONFIG, "quiz-e-dica");

const P = "IA em 1 minuto";
// Os nomes do corpo da issue (episódios 3 Tokens e 4 Modelo).
const SERIE_NAMES = ["ia-em-1-minuto_3 Tokens.xml", "ia-em-1-minuto_4 Modelo.xml"];
const EDITADOS = [
  `${P}_Modelo_Youtube.mp4`,
  `${P}_Modelo_Instagram.mp4`,
  `${P}_Modelo_Tiktok.mp4`,
  `${P}_Tokens_Youtube.mp4`,
  `${P}_Tokens_Instaram.mp4`,
  `${P}_Tokens_Tiktok.mp4`,
];
const listing = (dir: string, names: string[]): FilaDirListing => ({ dir, names, mtimes: Object.fromEntries(names.map((n) => [n, 1000])) });
const NONE = { slugs: new Set<string>(), shas: new Set<string>() };
const MANHA = new Date("2026-12-14T13:00:00Z");

describe("export sem sufixo de versão (#15554)", () => {
  it("pickSerieExports lê `{rótulo}_{Rede}.mp4` como V1, com aviso", () => {
    const r = pickSerieExports(EDITADOS, P, "Modelo");
    assert.deepEqual(Object.keys(r.picked).sort(), ["instagram", "tiktok", "youtube"]);
    assert.equal(r.picked.tiktok!.file, `${P}_Modelo_Tiktok.mp4`);
    assert.equal(r.picked.tiktok!.version, 1);
    assert.deepEqual(r.semVersao, [`${P}_Modelo_Instagram.mp4`, `${P}_Modelo_Tiktok.mp4`, `${P}_Modelo_Youtube.mp4`]);
    assert.deepEqual(r.unversioned, r.semVersao);
    assert.deepEqual(r.ambiguous, {});
  });

  it("sem versão + _V2 na mesma rede: vale a V2", () => {
    const r = pickSerieExports([`${P}_Modelo_Tiktok.mp4`, `${P}_Modelo_Tiktok_V2.mp4`], P, "Modelo");
    assert.equal(r.picked.tiktok!.file, `${P}_Modelo_Tiktok_V2.mp4`);
    assert.deepEqual(r.semVersao, []);
  });

  it("sem versão + _V1 na mesma rede: ambíguo (dois V1)", () => {
    const r = pickSerieExports([`${P}_Modelo_Tiktok.mp4`, `${P}_Modelo_Tiktok_V1.mp4`], P, "Modelo");
    assert.deepEqual(r.ambiguous.tiktok, [`${P}_Modelo_Tiktok.mp4`, `${P}_Modelo_Tiktok_V1.mp4`]);
  });

  it("trioLabels enxerga o rótulo sem versão", () => {
    assert.deepEqual(trioLabels(EDITADOS), [`${P}_Modelo`, `${P}_Tokens`]);
  });

  it("`_1080` (número sem V) segue valendo como antes", () => {
    const r = pickSerieExports(["Dica_Youtube_1.mp4"], "", "Dica");
    assert.equal(r.picked.youtube!.version, 1);
    assert.deepEqual(r.semVersao, []);
    assert.deepEqual(r.unversioned, ["Dica_Youtube_1.mp4"]);
  });
});

describe("rede não reconhecida vai para `fora` (#15554)", () => {
  it("unrecognizedSerieExports aponta `Instaram` e ignora o que casa com o padrão", () => {
    const u = unrecognizedSerieExports([...EDITADOS, "BR5A8339.MP4", "outra coisa.mp4"], P);
    assert.deepEqual(u.map((x) => [x.file, x.label, x.rede]), [[`${P}_Tokens_Instaram.mp4`, "Tokens", "Instaram"]]);
    assert.match(u[0]!.motivo, /^rede não reconhecida: Instaram/);
  });

  it("prefixo vazio: bruto da câmera sem `_` não vira ruído; rede errada com versão vira", () => {
    const u = unrecognizedSerieExports(["BR5A8339.MP4", "Dica_Youtube_V1.mp4", "Dica_Instagam_V2.mp4"], "");
    assert.deepEqual(u.map((x) => [x.file, x.label, x.rede]), [["Dica_Instagam_V2.mp4", "Dica", "Instagam"]]);
  });

  it("fila com os seis nomes da issue: Tokens e Modelo, nada some", () => {
    const f = buildVerticalQueue({
      cfg: CFG,
      series: [{ preset: IA, serieNames: SERIE_NAMES, exports: listing("V:/IA/Editados", EDITADOS) }],
      avulsoDirs: [],
      published: NONE,
      shaOf: () => null,
      now: MANHA,
      lastAuthorizedDate: null,
    });
    // Modelo (ep. 4) completo, sem versão: entra na fila com aviso.
    assert.deepEqual(f.itens.map((i) => [i.serie, i.episodio, i.tema]), [["ia-em-1-minuto", 4, "Modelo"]]);
    assert.ok(f.itens[0]!.avisos.some((a) => a === `export sem versão no nome, lido como V1: ${P}_Modelo_Tiktok.mp4`));
    // Tokens (ep. 3): trio incompleto (instagram) e o arquivo com a rede errada, ambos em `fora`.
    const tokens = f.fora.filter((x) => x.episodio === 3);
    assert.ok(tokens.some((x) => /trio incompleto: falta instagram/.test(x.motivo)), JSON.stringify(f.fora));
    const instaram = f.fora.find((x) => x.nome === `${P}_Tokens_Instaram.mp4`);
    assert.ok(instaram, JSON.stringify(f.fora));
    assert.equal(instaram!.serie, "ia-em-1-minuto");
    assert.equal(instaram!.episodio, 3);
    assert.match(instaram!.motivo, /rede não reconhecida: Instaram/);
    assert.ok(!f.avisos.includes("nenhum vertical pronto e não publicado nas pastas varridas"));
  });

  it("série sem prefixo (quiz-e-dica): o bruto da câmera não entra em `fora`", () => {
    const names = ["BR5A8339.MP4", "Dica_Youtube_V1.mp4", "Dica_Instagram_V1.mp4", "Dica_Tiktok_V1.mp4", "quiz-e-dica_3 Dica facil.xml"];
    const f = buildVerticalQueue({ cfg: CFG, series: [{ preset: QUIZ, serieNames: names, exports: listing("V:/Quiz", names) }], avulsoDirs: [], published: NONE, shaOf: () => null, now: MANHA, lastAuthorizedDate: null });
    assert.deepEqual(f.fora, []);
    assert.equal(f.itens.length, 1);
  });
});

describe("modo explícito (#15554)", () => {
  it("--episodio 4 com exports sem versão: plano completo, sem missing", () => {
    const plan = planSerieEpisode({
      preset: IA,
      serieDir: "V:/IA",
      names: SERIE_NAMES,
      editadosNames: EDITADOS,
      episodio: 4,
      date: "261215",
      at: "12:00",
      corteDir: "D:/data/cortes/ia-em-1-minuto-4",
    });
    assert.deepEqual(plan.missing, []);
    assert.ok(plan.avisos.some((a) => a.startsWith("export sem versão no nome, lido como V1")));
  });

  it("--episodio 3 com `Instaram`: missing instagram e aviso com o arquivo ignorado", () => {
    const plan = planSerieEpisode({
      preset: IA,
      serieDir: "V:/IA",
      names: SERIE_NAMES,
      editadosNames: EDITADOS,
      episodio: 3,
      date: "261215",
      at: "12:00",
      corteDir: "D:/data/cortes/ia-em-1-minuto-3",
    });
    assert.deepEqual(plan.missing, ["instagram"]);
    assert.ok(plan.avisos.some((a) => a.includes("rede não reconhecida: Instaram") && a.endsWith(`${P}_Tokens_Instaram.mp4`)), JSON.stringify(plan.avisos));
  });
});
