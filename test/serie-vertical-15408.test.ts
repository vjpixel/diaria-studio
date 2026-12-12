/**
 * test/serie-vertical-15408.test.ts (#15408)
 *
 * Achados P3 do review da PR #15398 (`/diaria-serie-vertical`):
 *   1. a cópia de conflito do Drive (`Dica_Instagram_V2 (1).mp4`) entra na
 *      escolha (ambígua com o original, aviso quando sozinha) em vez de sumir;
 *   2. com o editor pendente, o array `command` sai `null` como o `command_line`
 *      (nunca com `{VIDEO_AUSENTE}`);
 *   3. o erro de um campo herdado de `vertical_por_rede` cita essa chave, não a
 *      da série.
 * Sem rede e sem disco.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseSeriePreset, pickSerieExports, planCommandOutput, planVerticalAvulso, parseVerticalDefaults } from "../scripts/lib/diaria/serie-vertical.ts";
import { buildVerticalQueue } from "../scripts/lib/diaria/serie-vertical-fila.ts";

const CONFIG = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
const DIR = "I:/Meu Drive/diaria-studio-video/CONTEÚDOS/Quiz e dica";

describe("#15408 cópia ' (1)' do Drive", () => {
  it("original e cópia no mesmo V: rede ambígua (o editor escolhe)", () => {
    const p = pickSerieExports(["Dica_Instagram_V2.mp4", "Dica_Instagram_V2 (1).mp4", "Dica_Tiktok_V1.mp4"], "", "Dica");
    assert.deepEqual(p.ambiguous.instagram, ["Dica_Instagram_V2 (1).mp4", "Dica_Instagram_V2.mp4"]);
    assert.equal(p.picked.instagram, undefined);
  });

  it("cópia sozinha no maior V: escolhida, com aviso (nunca some em silêncio)", () => {
    const p = pickSerieExports(["Dica_Instagram_V1.mp4", "Dica_Instagram_V2 (1).mp4"], "", "Dica");
    assert.equal(p.picked.instagram?.file, "Dica_Instagram_V2 (1).mp4");
    assert.equal(p.picked.instagram?.version, 2);
    assert.deepEqual(p.driveCopies, ["Dica_Instagram_V2 (1).mp4"]);
    // .mp4.mp4 do Premiere com a cópia do Drive no meio.
    assert.equal(pickSerieExports(["Dica_Youtube_V3.mp4 (2).mp4"], "", "Dica").picked.youtube?.version, 3);
  });

  it("o aviso chega ao plano do avulso e à fila", () => {
    const cfg = parseVerticalDefaults(CONFIG);
    const names = ["Dica_Instagram_V2 (1).mp4", "Dica_Tiktok_V1.mp4", "Dica_Youtube_V1.mp4"];
    const plan = planVerticalAvulso({ cfg, nome: "Dica", slug: "dica-261215", dir: DIR, names, date: "261215", at: "12:00", corteDir: "C:/repo/data/cortes/dica-261215" });
    assert.ok(plan.avisos.some((a) => a.includes("cópia do Drive") && a.includes("Dica_Instagram_V2 (1).mp4")));
    assert.equal(plan.exports.instagram, `${DIR}/Dica_Instagram_V2 (1).mp4`);
    const fila = buildVerticalQueue({
      cfg,
      series: [],
      avulsoDirs: [{ dir: DIR, names, mtimes: {} }],
      published: { slugs: new Set(), shas: new Set() },
      shaOf: () => null,
      now: new Date("2026-12-12T12:00:00Z"),
      lastAuthorizedDate: null,
    });
    const item = fila.itens.find((i) => i.nome === "Dica");
    assert.ok(item, JSON.stringify(fila.fora));
    assert.ok(item!.avisos.some((a) => a.includes("cópia do Drive")));
  });
});

describe("#15408 command com placeholder", () => {
  it("editor pendente (ou {VIDEO_AUSENTE} no array): command e command_line saem null", () => {
    const cfg = parseVerticalDefaults(CONFIG);
    const plan = planVerticalAvulso({ cfg, nome: "Dica", slug: "dica-261215", dir: DIR, names: ["Dica_Instagram_V1.mp4", "Dica_Youtube_V1.mp4"], date: "261215", at: "12:00", corteDir: "C:/c" });
    assert.ok(plan.missing.includes("tiktok"));
    assert.ok(plan.command.includes("{VIDEO_AUSENTE}"));
    assert.deepEqual(planCommandOutput(plan.command, true), { command: null, command_line: null });
    assert.deepEqual(planCommandOutput(plan.command, false), { command: null, command_line: null }, "o placeholder nunca sai, nem por engano no needsEditor");
    const ok = planCommandOutput(["npx", "tsx", "x.ts", "--title", "{TITULO}"], false);
    assert.deepEqual(ok.command, ["npx", "tsx", "x.ts", "--title", "{TITULO}"]);
    assert.equal(ok.command_line, 'npx tsx x.ts --title "{TITULO}"');
  });

  it("o CLI usa o helper (o array não vaza com o editor pendente)", () => {
    const src = readFileSync(new URL("../scripts/serie-vertical.ts", import.meta.url), "utf8");
    assert.match(src, /\.\.\.planCommandOutput\(plan\.command, needsEditor\)/);
    assert.doesNotMatch(src, /command_line: needsEditor \? null : shellJoin/);
  });
});

describe("#15408 erro de campo herdado cita a chave de onde o valor veio", () => {
  const d = CONFIG.publishing.vertical_por_rede;
  const serie = { nome: "S", pasta: "P", export_prefix: "", projeto_prefix: "s" };
  it("valor herdado inválido aponta vertical_por_rede; valor da série aponta a série", () => {
    const herdado = { publishing: { vertical_por_rede: { ...d, horario: "25:00" }, series: { s: serie } } };
    assert.throws(() => parseSeriePreset(herdado, "s"), (e: Error) => /^publishing\.vertical_por_rede\.horario/.test(e.message));
    const proprio = { publishing: { vertical_por_rede: d, series: { s: { ...serie, horario: "25:00" } } } };
    assert.throws(() => parseSeriePreset(proprio, "s"), (e: Error) => /^publishing\.series\.s\.horario/.test(e.message));
    const ctaHerdado = { publishing: { vertical_por_rede: { ...d, cta: { texto: "t", url: "http://x" } }, series: { s: serie } } };
    assert.throws(() => parseSeriePreset(ctaHerdado, "s"), /publishing\.vertical_por_rede\.cta\.url/);
  });
});
