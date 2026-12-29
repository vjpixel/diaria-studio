/**
 * #17634: no gate da Etapa 4, troca de box, remoção de item e troca de frase
 * em um item não podem redespachar fact-check e dedup além do que mudou. O que
 * não afrouxa: veredito nenhum vale para texto mudado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeUnitHashes,
  parseUnitHashes,
  planFactCheckScope,
  poolDelta,
  type UnitSourceInputs,
} from "../scripts/lib/fact-check-units.ts";
import {
  currentStamps,
  mergePartialIntoResult,
  nonePlanStamps,
  planScopeForEdition,
  type FactClaim,
} from "../scripts/run-fact-checker.ts";
import { finalizeDedup, prepareDedup, type DedupDeps } from "../scripts/stage4-dedup.ts";
import { readDedupBlock, type DedupPairsFile } from "../scripts/lib/stage4-dedup.ts";

const item = (name: string, body: string) => `**[Item ${name}](https://example.com/${name})**\n${body}`;
const A = item("a", "A multa é de 100 mil euros por dia.");
const B = item("b", "A coleta começou em 29 de setembro.");
const box = (text: string) => `**${text}**\n\n[Abrir](https://example.com/box)`;

function newsletter(o: { radar?: string[]; box?: string; intro?: string } = {}): string {
  const radar = o.radar ?? [A, B];
  const d = (n: number) =>
    `**DESTAQUE ${n} | X**\n\n**[Título ${n}](https://example.com/d${n})**\n\nCorpo ${n}.\n\nPor que isso importa:\n\nImporta ${n}.\n\n---\n`;
  return [
    "TÍTULO\n\nTítulo\n\n---",
    `${o.intro ?? "Selecionei os 5 mais relevantes."}\n\n---\n`,
    d(1),
    `${box(o.box ?? "Guia de prompts por 9 reais")}\n\n---\n`,
    d(2),
    d(3),
    `**📡 RADAR**\n\n${radar.join("\n\n")}\n\n---\n`,
    "**🎁 SORTEIO**\n\nResponda e concorra.\n",
  ].join("\n");
}
const social = "## d1\n\nx\n\n## d2\n\ny\n\n## d3\n\nz\n";
const src: UnitSourceInputs = { approvedUrls: [], manifest: [], extras: [] };
const stampOf = (md: string) => computeUnitHashes(md, social, src);

const claim = (context: string, text: string): FactClaim => ({
  destaque: "secondary",
  claim_type: "number",
  text,
  context,
  sources: ["newsletter"],
  verdict: "SUSTAINED",
});
const claimA = claim("A multa é de 100 mil euros por dia.", "100 mil euros");
const claimB = claim("A coleta começou em 29 de setembro.", "29 de setembro");
const headline: FactClaim = { ...claimA, destaque: 1, claim_type: "headline", text: "Título 1", context: "Título 1" };
const claims = [headline, claimA, claimB];

const plan = (before: string, after: string, previousClaims: FactClaim[] = claims) =>
  planFactCheckScope(stampOf(before), stampOf(after), { hasPreviousResult: true, previousClaims });

describe("#17634: escopo do fact-check", () => {
  it("troca de box não muda o hash do pool nem pede agente", () => {
    const after = newsletter({ box: "Clube por 10 reais" });
    assert.equal(stampOf(after).units.pool, stampOf(newsletter()).units.pool);
    assert.equal(plan(newsletter(), after).mode, "none");
  });

  it("claim do box trocado sai; os dos itens ficam", () => {
    const boxClaim = claim("Guia de prompts por 9 reais", "9 reais");
    const d = poolDelta(stampOf(newsletter()), stampOf(newsletter({ box: "Outro" })), [...claims, boxClaim])!;
    assert.equal(d.full, null);
    assert.deepEqual(d.dropped, [boxClaim]);
  });

  it("item removido: sem agente, mesmo com a contagem da intro ajustada", () => {
    const after = newsletter({ radar: [A], intro: "Selecionei os 4 mais relevantes." });
    const scope = plan(newsletter(), after);
    assert.equal(scope.mode, "none");
    assert.equal(scope.pool_dropped, 1);
    assert.deepEqual(poolDelta(stampOf(newsletter()), stampOf(after), claims)!.kept, [headline, claimA]);
  });

  it("troca de frase em um item e item novo: só eles vão ao agente", () => {
    const changed = newsletter({ radar: [A, B.replace("29", "30")] });
    assert.deepEqual(plan(newsletter(), changed).pool_items, ["https://example.com/b"]);
    const added = newsletter({ radar: [A, B, item("c", "São 3 casos.")] });
    assert.deepEqual(plan(newsletter(), added).pool_items, ["https://example.com/c"]);
  });

  it("claim sem dono, texto fora dos itens mudado ou carimbo antigo: pool inteiro", () => {
    const removed = newsletter({ radar: [A] });
    const orphan = claim("paráfrase que não está no texto", "paráfrase");
    for (const scope of [
      plan(newsletter(), removed, [...claims, orphan]),
      plan(newsletter(), newsletter({ intro: "Hoje são 7 novidades." })),
      planFactCheckScope({ units: stampOf(newsletter()).units, global: stampOf(newsletter()).global }, stampOf(removed), {
        hasPreviousResult: true,
        previousClaims: claims,
      }),
    ]) {
      assert.deepEqual(scope.units, ["pool"]);
      assert.equal(scope.pool_items, undefined);
    }
  });

  it("trecho repetido num item intacto e num removido: o intacto é checado de novo", () => {
    const twin = item("c", "A coleta começou em 29 de setembro.");
    const scope = plan(newsletter({ radar: [A, B, twin] }), newsletter({ radar: [A, twin] }));
    assert.deepEqual(scope.pool_items, ["https://example.com/c"]);
  });

  it("`---` no meio de um destaque não vira box fora do hash", () => {
    const split = (tail: string) =>
      newsletter().replace("Importa 1.\n", `Importa 1.\n\n---\n\n${tail} [fonte](https://example.com/f)\n`)
        .replace(`${box("Guia de prompts por 9 reais")}`, "Por que isso importa: resto.");
    assert.notEqual(stampOf(split("São 10.")).units.pool, stampOf(split("São 99.")).units.pool);
  });

  it("carimbo em disco: segmentos que não batem com o hash são descartados", () => {
    const stamp = JSON.parse(JSON.stringify(stampOf(newsletter())));
    assert.deepEqual(parseUnitHashes(stamp)!.pool_segments, stamp.pool_segments);
    stamp.pool_segments.pop();
    stamp.pool_segments.shift();
    assert.equal(parseUnitHashes(stamp)!.pool_segments, undefined);
  });
});

function edition(md: string) {
  const dir = mkdtempSync(join(tmpdir(), "gate-17634-"));
  const internal = join(dir, "_internal");
  mkdirSync(internal, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), md);
  writeFileSync(join(dir, "03-social.md"), social);
  const stamps = currentStamps(dir, md, social);
  writeFileSync(join(internal, "fact-check.json"), JSON.stringify({ claims, checked_at: "x", ...stamps }));
  return { dir, internal, stamps, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("#17634: passo 2", () => {
  it("plano NENHUMA recarimba só com os claims do item removido descartados", () => {
    const e = edition(newsletter());
    try {
      writeFileSync(join(e.dir, "02-reviewed.md"), newsletter({ radar: [A] }));
      assert.equal(planScopeForEdition(e.dir).mode, "none");
      const none = nonePlanStamps(e.internal, e.stamps.unit_hashes, claims)!;
      assert.deepEqual(none.claims, [headline, claimA]);
      assert.notDeepEqual(none.content_hash, e.stamps.content_hash);
    } finally {
      e.done();
    }
  });

  it("merge por item mantém os intactos, troca o alterado e exige o eco de pool_items", () => {
    const e = edition(newsletter());
    try {
      writeFileSync(join(e.dir, "02-reviewed.md"), newsletter({ radar: [A, B.replace("29", "30")] }));
      const scope = planScopeForEdition(e.dir);
      const fresh = claim("A coleta começou em 30 de setembro.", "30 de setembro");
      const path = join(e.internal, "fact-check.partial.json");
      writeFileSync(path, JSON.stringify({ units: ["pool"], claims: [fresh] }));
      assert.throws(() => mergePartialIntoResult(e.dir, path, "261229", null), /pool_items/);
      writeFileSync(path, JSON.stringify({ units: ["pool"], pool_items: scope.pool_items, claims: [fresh] }));
      const merged = mergePartialIntoResult(e.dir, path, "261229", null);
      assert.deepEqual(merged.claims.map((c) => c.text), ["Título 1", "100 mil euros", "30 de setembro"]);
    } finally {
      e.done();
    }
  });
});

describe("#17634: dedup reaproveita veredito por conteúdo", () => {
  const past = `## 2026-12-24\n\n- https://example.org/multa — Multa de euros por dia na coleta\n`;
  const radar = [
    item("a", "Multa de euros por dia contra a coleta de dados."),
    item("b", "Outra multa de euros por dia contra coleta de dados."),
  ];
  const deps: DedupDeps = { runPreset: () => [], log: () => {} };
  const pairsOf = (dir: string) =>
    JSON.parse(readFileSync(join(dir, "_internal/04-dedup-pairs.json"), "utf8")) as DedupPairsFile;

  it("item removido não chama o agente; frase trocada manda só os pares dele", () => {
    const root = mkdtempSync(join(tmpdir(), "dedup-17634-"));
    try {
      const dir = join(root, "261229");
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const md = (items: string[]) => writeFileSync(join(dir, "02-reviewed.md"), newsletter({ radar: items }));
      const pastPath = join(root, "past.md");
      writeFileSync(pastPath, past);
      const opts = { pastPath, editionsDir: join(root, "nada") };
      md(radar);
      assert.equal(prepareDedup(dir, opts, deps).needs_agent, true);
      const list = pairsOf(dir);
      writeFileSync(
        join(dir, "_internal/04-dedup-verdicts.json"),
        JSON.stringify({
          pairs_id: list.pairs_id,
          verdicts: list.pairs.map((p) => ({ id: p.id, class: "repeticao", repeats: "a multa", recommendation: "cortar" })),
        }),
      );
      const total = finalizeDedup(dir, deps)!.findings.length;
      assert.ok(total >= 3, "o cenário precisa de pares dos dois itens");

      md([radar[0]]);
      const afterCut = prepareDedup(dir, opts, deps);
      assert.equal(afterCut.needs_agent, false);
      assert.match(readDedupBlock(dir), /REPETIÇÃO/);
      assert.ok(afterCut.pairs! < total);

      md([radar[0], radar[1].replace("Outra", "Nova")]);
      assert.equal(prepareDedup(dir, opts, deps).needs_agent, true);
      const again = pairsOf(dir);
      assert.ok(again.pairs.every((p) => [p.a.url, p.b.url].includes("https://example.com/b")));
      assert.ok(again.reused!.count > 0);

      assert.equal(prepareDedup(dir, { ...opts, force: true }, deps).needs_agent, true);
      assert.equal(pairsOf(dir).reused!.count, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
