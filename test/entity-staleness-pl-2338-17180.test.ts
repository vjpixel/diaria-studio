/**
 * #17180: o alarme de entidade não listou as edições de 18/12 e 22/12/2026
 * sobre o PL 2338. Duas causas: o padrão estreito não casava "Marco da IA"
 * (18/12) e a idade contada da 1ª detecção deixava a edição publicada na
 * semana fora do alarme semanal (22/12, detectada com `ageDays: 0`). Usa o
 * HTML arquivado em `workers/site/public/p/`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { ENTITY_KEYWORD_PATTERNS, ENTITY_FULLTEXT_SCAN_SINCE } from "../scripts/lib/entities/patterns.ts";
import { findFullTextStaleMentions, loadSiteEditions } from "../scripts/lib/entity-fulltext-scan.ts";
import { computeAgedStale, computeFirstSeenMap, filterOverdue } from "../scripts/lib/entity-staleness-check.ts";

const SITE = resolve(dirname(fileURLToPath(import.meta.url)), "../workers/site/public/p");
const DEC_18 = "hackers-admitem-usar-chatgpt-e-claude-em-extorsoes";
const DEC_22 = "agentes-da-openai-largam-tarefa-por-poesia-e-casamento";

const editions = loadSiteEditions(SITE).filter((e) => e.editionSlug === DEC_18 || e.editionSlug === DEC_22);
const scan = () =>
  findFullTextStaleMentions(editions, ENTITY_KEYWORD_PATTERNS, { "pl-2338": ENTITY_FULLTEXT_SCAN_SINCE["pl-2338"] }, { "pl-2338": new Set() }).stale;

describe("alarme do PL 2338 nas edições de 18 e 22/12/2026 (#17180)", () => {
  it("o scanner de texto completo lista as duas", () => {
    assert.deepEqual(scan().map((e) => e.editionSlug), [DEC_18, DEC_22]);
  });

  it("a 1ª corrida semanal depois da publicação (27/12) já as dá por vencidas", () => {
    const stale = scan();
    const aged = computeAgedStale(stale, computeFirstSeenMap(stale, {}, "2026-12-27"), "2026-12-27");
    assert.deepEqual(filterOverdue(aged, 1).map((e) => e.editionSlug), [DEC_18, DEC_22]);
  });

  it("edição publicada no dia da corrida ainda não vence", () => {
    const stale = [{ entitySlug: "pl-2338", editionSlug: "x", date: "2026-12-27", matchedHeadlines: [] }];
    const aged = computeAgedStale(stale, computeFirstSeenMap(stale, {}, "2026-12-27"), "2026-12-27");
    assert.equal(filterOverdue(aged, 1).length, 0);
  });

  it("'marco' com adjetivo de ênfase é uso genérico (#17211)", () => {
    for (const t of ["Um grande marco da IA", "O maior marco da IA ate hoje", "Outro marco da inteligencia artificial", "um importante marco da IA"]) {
      assert.equal(ENTITY_KEYWORD_PATTERNS["pl-2338"].test(t), false, t);
    }
  });

  it("'Marco da IA' como projeto de lei segue casando (#17211, #17180)", () => {
    for (const t of ["Marco da IA avanca na Camara", "Relator adia o Marco da IA", "O novo Marco da IA", "um grande marco legal da IA"]) {
      assert.equal(ENTITY_KEYWORD_PATTERNS["pl-2338"].test(t), true, t);
    }
  });

  it("uso genérico e projeto de outro país seguem fora", () => {
    for (const t of ["Um marco da IA generativa", "O marco da IA da California", "Marco legal das criptomoedas"]) {
      assert.equal(ENTITY_KEYWORD_PATTERNS["pl-2338"].test(t), false, t);
    }
  });
});
