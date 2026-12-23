/**
 * test/swap-destaque-domain-diversity-14824.test.ts (#14824)
 *
 * Dois buracos do check de diversidade de domínio do #14727:
 *
 * 1. O destaque rebaixado ainda não está no `02-reviewed.md` quando o swap
 *    mede a diversidade: vai só para o JSON e `demotedPoolSteps` manda
 *    incluí-lo no MD depois. Cenário: D2 de openai.com, RADAR já com 2 itens
 *    de openai.com, `--demote-to radar` (default). O swap não acusava nada e o
 *    estouro só aparecia no Stage 4, depois do `sim`.
 * 2. A fonte alternativa sugerida podia ser paga (ft.com, bloomberg.com):
 *    seguir a sugestão dispararia o `paywall-destaque-conditions`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { domainDiversityStepsAfterDestaqueChange } from "../scripts/validate-domain-diversity.ts";
import { demotedPoolSteps } from "../scripts/swap-destaque.ts";
import { isPaywall } from "../scripts/lib/paywalls.ts";

const OPENAI_D2 = "https://openai.com/index/d2-anuncio";
const OPENAI_R1 = "https://openai.com/index/radar-1";
const OPENAI_R2 = "https://openai.com/index/radar-2";
const PROMOTED = "https://techcrunch.com/2026/12/05/promovido";
const FT = "https://www.ft.com/content/mesma-historia";
const THEVERGE = "https://www.theverge.com/2026/12/05/mesma-historia";

function md(d2Url: string): string {
  return `Intro.

---

**DESTAQUE 1 | 🚀 LANÇAMENTO**

**[D1](https://example.com/d1)**

Texto 1.

---

**DESTAQUE 2 | 📡 RADAR**

**[D2](${d2Url})**

Texto 2.

---

**DESTAQUE 3 | 📡 RADAR**

**[D3](https://example.org/d3)**

Texto 3.

---

**📡 RADAR**

[Radar 1](${OPENAI_R1})

Descrição 1.

[Radar 2](${OPENAI_R2})

Descrição 2.
`;
}

describe("domainDiversityStepsAfterDestaqueChange — pendingUrls (#14824 item 1)", () => {
  const base = { edition: "261206", position: 2 as const, mdPath: "/x/02-reviewed.md" };

  it("o rebaixado ainda fora do MD conta: openai.com 2 no MD + 1 pendente estoura", () => {
    const steps = domainDiversityStepsAfterDestaqueChange({
      ...base,
      md: md(PROMOTED),
      newUrl: PROMOTED,
      pendingUrls: [OPENAI_D2],
    });
    assert.equal(steps.length, 1, JSON.stringify(steps));
    assert.match(steps[0], /openai\.com aparece 3× na edição \(limite 2\)/);
    assert.ok(steps[0].includes(`${OPENAI_D2} (rebaixado, ainda a incluir no pool)`));
  });

  it("controle: sem pendingUrls o mesmo MD passa (era o bug)", () => {
    assert.deepEqual(domainDiversityStepsAfterDestaqueChange({ ...base, md: md(PROMOTED), newUrl: PROMOTED }), []);
  });

  it("URL pendente que já está no MD não conta 2×", () => {
    assert.deepEqual(
      domainDiversityStepsAfterDestaqueChange({ ...base, md: md(PROMOTED), newUrl: PROMOTED, pendingUrls: [OPENAI_R1] }),
      [],
    );
  });

  it("demotedPoolSteps pede a diversidade de novo depois de incluir o rebaixado", () => {
    const steps = demotedPoolSteps("/ed", "radar");
    assert.ok(steps.some((s) => s.includes("validate-domain-diversity.ts /ed/02-reviewed.md")), JSON.stringify(steps));
    assert.deepEqual(demotedPoolSteps("/ed", "runners_up"), []);
    assert.deepEqual(demotedPoolSteps("/ed", null), []);
  });
});

describe("domainDiversityStepsAfterDestaqueChange — fonte paga nunca sugerida (#14824 item 2)", () => {
  it("pula a alternativa paga e sugere a aberta", () => {
    const steps = domainDiversityStepsAfterDestaqueChange({
      edition: "261206",
      position: 2,
      mdPath: "/x/02-reviewed.md",
      md: md(OPENAI_D2),
      newUrl: OPENAI_D2,
      alternatives: [FT, THEVERGE],
      isPaidUrl: isPaywall,
    });
    assert.equal(steps.length, 1);
    assert.ok(!steps[0].includes(FT), steps[0]);
    assert.ok(steps[0].includes(`--destaque d2 --url '${THEVERGE}'`), steps[0]);
  });

  it("só alternativa paga → sem sugestão de troca", () => {
    const steps = domainDiversityStepsAfterDestaqueChange({
      edition: "261206",
      position: 2,
      mdPath: "/x/02-reviewed.md",
      md: md(OPENAI_D2),
      newUrl: OPENAI_D2,
      alternatives: [FT],
      isPaidUrl: isPaywall,
    });
    assert.equal(steps.length, 1);
    assert.ok(!steps[0].includes("--url"), steps[0]);
  });
});

describe("swap-destaque.ts — rebaixado entra na conta (#14824)", () => {
  function setup(): string {
    const dir = mkdtempSync(join(tmpdir(), "swap-14824-"));
    const internal = join(dir, "_internal");
    mkdirSync(internal);
    writeFileSync(join(dir, "02-reviewed.md"), md(OPENAI_D2));
    writeFileSync(
      join(internal, "01-approved.json"),
      JSON.stringify({
        highlights: [
          { rank: 1, bucket: "radar", url: "https://example.com/d1", title: "D1" },
          { rank: 2, bucket: "radar", url: OPENAI_D2, title: "D2" },
          { rank: 3, bucket: "radar", url: "https://example.org/d3", title: "D3" },
        ],
        radar: [
          { url: PROMOTED, title: "Promovido" },
          { url: OPENAI_R1, title: "Radar 1" },
          { url: OPENAI_R2, title: "Radar 2" },
        ],
        runners_up: [], lancamento: [], use_melhor: [], video: [],
      }),
    );
    return dir;
  }
  const run = (dir: string, extra: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--import", "tsx", resolve("scripts/swap-destaque.ts"),
          "--edition", "261206", "--edition-dir", dir, "--promote", "radar:0", "--demote", "d2", ...extra,
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );

  for (const extra of [["--dry-run"], []]) {
    it(`D2 openai.com rebaixado ao RADAR com 2 openai.com avisa já no swap (${extra.join(" ") || "real"})`, () => {
      const dir = setup();
      try {
        const result = run(dir, extra);
        const first = String(result.rerenders_needed[0]);
        assert.match(first, /Diversidade de domínio \(#5735/, first);
        assert.match(first, /openai\.com aparece 3×/);
        assert.ok(first.includes("rebaixado, ainda a incluir no pool"), first);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("com --drop o rebaixado não volta ao pool e não conta", () => {
    const dir = setup();
    try {
      const result = run(dir, ["--drop", "--dry-run"]);
      assert.ok(
        !result.rerenders_needed.some((s: string) => /Diversidade de domínio/.test(s)),
        JSON.stringify(result.rerenders_needed),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
