/**
 * test/serie-vertical-fora-publicado-15579.test.ts (#15579)
 *
 * Cenário do review da rodada 261214: o editor exporta o episódio com a rede
 * digitada errado (`Tokens_Instaram`), reexporta certo como V2 e publica. O
 * arquivo com typo fica na pasta e, até o #15579, reaparecia em `fora` em todo
 * gate seguinte como item que pede ação. Episódio já publicado (slug autorizado
 * ou sha256 do trio) não manda mais a sobra para `fora`; episódio ainda não
 * publicado segue mostrando o arquivo (o comportamento do #15554).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSeriePreset, parseVerticalDefaults } from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue, type FilaDirListing, type FilaPublished } from "../scripts/lib/diaria/serie-vertical-fila.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const CFG = parseVerticalDefaults(CONFIG);
const IA = parseSeriePreset(CONFIG, "ia-em-1-minuto");

const P = "IA em 1 minuto";
const SERIE_NAMES = ["ia-em-1-minuto_3 Tokens.xml", "ia-em-1-minuto_4 Modelo.xml"];
const TYPO = `${P}_Tokens_Instaram_V1.mp4`;
const EDITADOS = [
  TYPO,
  `${P}_Tokens_Youtube_V2.mp4`,
  `${P}_Tokens_Instagram_V2.mp4`,
  `${P}_Tokens_Tiktok_V2.mp4`,
];
const DIR = "V:/IA/Editados";
const listing = (names: string[]): FilaDirListing => ({ dir: DIR, names, mtimes: Object.fromEntries(names.map((n) => [n, 1000])) });
const MANHA = new Date("2026-12-14T13:00:00Z");

function fila(published: FilaPublished, names = EDITADOS, shaOf: (p: string) => string | null = () => null) {
  return buildVerticalQueue({
    cfg: CFG,
    series: [{ preset: IA, serieNames: SERIE_NAMES, exports: listing(names) }],
    avulsoDirs: [],
    published,
    shaOf,
    now: MANHA,
    lastAuthorizedDate: null,
  });
}

describe("arquivo fora do padrão de episódio já publicado (#15579)", () => {
  it("episódio publicado por slug: o typo não vai para `fora`", () => {
    const f = fila({ slugs: new Set(["ia-em-1-minuto-3"]), shas: new Set() });
    assert.deepEqual(f.fora, []);
    assert.deepEqual(f.itens, []);
    assert.deepEqual(f.publicados.map((p) => [p.episodio, p.por]), [[3, "slug"]]);
  });

  it("episódio publicado por sha256 do trio: o typo também não vai para `fora`", () => {
    const f = fila({ slugs: new Set(), shas: new Set(["abc"]) }, EDITADOS, (p) => (p.endsWith("_V2.mp4") ? "abc" : null));
    assert.deepEqual(f.fora, []);
    assert.deepEqual(f.publicados.map((p) => [p.episodio, p.por]), [[3, "sha256"]]);
  });

  it("slug autorizado sem o trio certo na pasta (só o typo sobrou): fora de `fora`", () => {
    const f = fila({ slugs: new Set(["ia-em-1-minuto-3"]), shas: new Set() }, [TYPO]);
    assert.deepEqual(f.fora, []);
  });

  it("episódio NÃO publicado: o typo segue em `fora` com o motivo (#15554)", () => {
    const f = fila({ slugs: new Set(), shas: new Set() });
    const typo = f.fora.find((x) => x.nome === TYPO);
    assert.ok(typo, JSON.stringify(f.fora));
    assert.equal(typo!.episodio, 3);
    assert.match(typo!.motivo, /rede não reconhecida: Instaram/);
    assert.deepEqual(f.itens.map((i) => i.episodio), [3]);
  });

  it("outro episódio publicado não esconde o typo do episódio 3", () => {
    const f = fila({ slugs: new Set(["ia-em-1-minuto-4"]), shas: new Set() });
    assert.ok(f.fora.some((x) => x.nome === TYPO), JSON.stringify(f.fora));
  });
});
