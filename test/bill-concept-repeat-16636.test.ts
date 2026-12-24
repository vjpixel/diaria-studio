/**
 * #16636: o RADAR "Marco da IA..." (261224) repetiu fatos do D3 de 261218 sem
 * nenhum aviso. Variantes do nome do mesmo projeto de lei viram um conceito só.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { billConceptsIn } from "../scripts/lib/bill-concepts.ts";
import {
  checkSecondaryThemes,
  publishedAsPastSecondary,
  type PastSecondaryItem,
} from "../scripts/check-highlight-themes.ts";
import { findCandidatePairs, withPublishedText, type PairItem } from "../scripts/dedup-candidate-pairs.ts";
import { formatPossibleRepeat, readPossibleRepeatWarnings } from "../scripts/lib/secondary-theme-repeat.ts";
import { readPastStoryItems } from "../scripts/lib/invariant-checks/stage-4.ts";

const RADAR = {
  bucket: "radar",
  title: "Marco da IA: o que pode mudar para quem usa ChatGPT, Gemini e Claude",
  url: "https://exame.com/inteligencia-artificial/marco-ia-chatgpt-gemini-claude/",
  summary:
    "Candidato eliminado por decisão de IA pode pedir explicação gratuita, as regras valem após 12 meses e " +
    "assistentes terão de se identificar, segundo o Marco Legal da Inteligência Artificial em discussão na Câmara.",
};
const D1_261217 = "Câmara acelera Marco Legal da IA sem relatório";
const D3_261218 = "Marco da IA: 32 entidades pedem adiamento";
const URL_261218 = "https://exame.com/inteligencia-artificial/entidades-adiamento-votacao-pl-ia/";
const RADAR_261222 = "PL da IA: Após adiamento da votação na Câmara, relator defende conselho criticado por big techs";

const PAST: PastSecondaryItem[] = [
  { edition: "261217", title: D1_261217, bucket: "destaque", text: "A Câmara aprovou a urgência do projeto." },
  {
    edition: "261218",
    title: D3_261218,
    bucket: "destaque",
    text:
      "O parecer reduz de 24 para 12 meses o prazo geral de adaptação. O candidato eliminado teria direito a " +
      "explicação gratuita e a pedir revisão humana.",
  },
  { edition: "261222", title: RADAR_261222, bucket: "RADAR", text: "Votação ficou para fevereiro." },
];

describe("#16636 billConceptsIn", () => {
  for (const s of [
    "Marco da IA", "Marco Legal da IA", "marco legal da inteligência artificial", "PL da IA", "PL 2.338/2023",
    "PL 2338", "Projeto de Lei nº 2.338", "Marco de IA vai a voto",
  ]) {
    it(`variante: ${s}`, () => assert.deepEqual(billConceptsIn(s).map((c) => c.id), ["pl-2338"]));
  }
  for (const s of [
    "marco da IA generativa: modelo bate recorde", "projeto de lei da IA da Califórnia",
    "projeto de lei de inteligência artificial do Senado dos EUA", "projeto de lei da IA nos Estados Unidos",
    "Marco da inteligência artificial na China", "Marco legal da IA na União Europeia", "um marco da IA",
  ]) {
    it(`fora do conceito: ${s}`, () => assert.deepEqual(billConceptsIn(s), []));
  }
  for (const s of [
    "Brasil discute um marco legal da IA", "Marco da IA: 32 entidades pedem adiamento",
    "Marco Legal da IA na Câmara", "PL 2.338 da IA na China é citado", "Marco legal da inteligência artificial no Brasil",
  ]) {
    it(`variante real: ${s}`, () => assert.equal(billConceptsIn(s).length, 1));
  }

  it("não casa outro texto", () => {
    assert.deepEqual(billConceptsIn("Um marco histórico da IA no ChatGPT; PL 2630 das redes"), []);
  });
});

describe("#16636 checkSecondaryThemes", () => {
  it("caso 261224: possible_repeat com a 261218 como par e as outras listadas", () => {
    const { secondary_warnings } = checkSecondaryThemes([RADAR], PAST);
    assert.equal(secondary_warnings.length, 1);
    const w = secondary_warnings[0];
    assert.equal(w.possible_repeat, true);
    assert.equal(w.matched_edition, "261218");
    assert.equal(w.theme_evidence, "concept:pl-2338");
    assert.deepEqual(w.concept_matches?.map((m) => m.edition).sort(), ["261217", "261218", "261222"]);
    const msg = formatPossibleRepeat(readPossibleRepeatWarnings({ secondary_warnings })[0]);
    assert.match(msg, /261218/);
    assert.match(msg, /também saiu em: .*261217/);
  });

  it("projeto citado só no texto publicado do passado também casa", () => {
    const { secondary_warnings } = checkSecondaryThemes(
      [RADAR],
      publishedAsPastSecondary([
        { label: "D1", title: "Câmara vota urgência", url: "https://example.com/a", summary: "O PL 2.338/2023 avança.", aammdd: "261217", highlight: true },
      ]),
    );
    assert.equal(secondary_warnings[0]?.matched_edition, "261217");
    assert.equal(secondary_warnings[0]?.possible_repeat, true);
  });

  it("controle negativo: só ChatGPT/Claude em comum segue sem aviso de repetição", () => {
    const { secondary_warnings } = checkSecondaryThemes(
      [{ bucket: "radar", title: "ChatGPT e Claude ganham modo de voz", url: "https://example.com/v" }],
      [{ edition: "261215", title: "ChatGPT para analisar currículos com Claude", bucket: "RADAR" }],
    );
    assert.ok(secondary_warnings.every((w) => !w.possible_repeat && !w.concept_matches), JSON.stringify(secondary_warnings));
  });
});

describe("#16636 dedup-candidate-pairs", () => {
  const edition: PairItem[] = [{ label: "RADAR", title: RADAR.title, url: RADAR.url, extra: RADAR.summary }];
  const past: PairItem[] = [{ label: "261218", title: D3_261218, url: URL_261218, edition: "261218" }];

  it("caso 261224: lista a 261218, que só dividia 'marco'", () => {
    const pairs = findCandidatePairs(edition, past);
    assert.equal(pairs.length, 1);
    assert.equal(pairs[0].b.edition, "261218");
    assert.ok(pairs[0].shared.includes("pl-2338"));
  });

  it("controle negativo: só ChatGPT em comum não forma par", () => {
    assert.deepEqual(
      findCandidatePairs(
        [{ label: "RADAR", title: "ChatGPT ganha voz", url: "https://example.com/a" }],
        [{ label: "261215", title: "Currículos no ChatGPT", url: "https://example.com/b", edition: "261215" }],
      ),
      [],
    );
  });

  it("acha o projeto no 02-reviewed.md passado; arquivo ausente não quebra", () => {
    const root = mkdtempSync(join(tmpdir(), "bill-16636-"));
    try {
      const dir = join(root, "2612", "261217");
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "02-reviewed.md"),
        "**DESTAQUE 1 | BRASIL**\n\n**[Câmara aprova urgência](https://example.com/urg)**\n\n" +
          "Texto de abertura.\n\nO Marco Legal da IA vai ao plenário.\n\n---\n",
      );
      const items: PairItem[] = [
        { label: "261217", title: "Câmara aprova urgência", url: "https://example.com/urg", edition: "261217" },
        { label: "261216", title: "Sem arquivo", url: "https://example.com/z", edition: "261216" },
      ];
      assert.deepEqual(findCandidatePairs(edition, items), []);
      const enriched = withPublishedText(items, root);
      const pairs = findCandidatePairs(edition, enriched);
      assert.deepEqual(pairs.map((p) => p.b.edition), ["261217"]);
      assert.equal(readPastStoryItems(root, "261224", 5).length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
