/**
 * test/swap-destaque-domain-diversity-14727.test.ts (#14727)
 *
 * Cenário da edição 261204: o D1 trocado no gate passou a apontar para
 * openai.com, com o D3 (openai.com) e o USE MELHOR (help.openai.com) já na
 * edição — 3 URLs do mesmo domínio registrável (limite 2, #5735). Nada avisava
 * na troca; só o stage4-post-edit-checks acusava, já depois do `sim`. A troca
 * agora devolve o passo gate-blocking e sugere a fonte da mesma história em
 * outro domínio (a página da Anthropic, que estava nas extras do D1).
 *
 * Sem rede: swap-destaque-link roda com `skipVerify` e refresh stubado.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { domainDiversityStepsAfterDestaqueChange } from "../scripts/validate-domain-diversity.ts";
import { runSwapLink } from "../scripts/swap-destaque-link.ts";

const OPENAI_D1 = "https://openai.com/index/joint-statement";
const ANTHROPIC_D1 = "https://www.anthropic.com/news/joint-statement";
const OPENAI_D3 = "https://openai.com/index/outro-anuncio";
const HELP_OPENAI = "https://help.openai.com/en/articles/123";

function edicaoMd(d1Url: string): string {
  return `Intro texto.

---

**DESTAQUE 1 | 🚀 LANÇAMENTO**

**[Declaração conjunta](${d1Url})**

Texto do destaque 1. Por que isso importa: relevância 1.

---

**DESTAQUE 2 | 📡 RADAR**

**[Artigo D2](https://example.com/d2)**

Texto do destaque 2. Por que isso importa: relevância 2.

---

**DESTAQUE 3 | 📡 RADAR**

**[Outro anúncio](${OPENAI_D3})**

Texto do destaque 3. Por que isso importa: relevância 3.

---

**USE MELHOR**

[Como usar o recurso](${HELP_OPENAI})

Descrição.
`;
}

describe("domainDiversityStepsAfterDestaqueChange (#14727)", () => {
  const base = { edition: "261204", position: 1 as const, mdPath: "/x/02-reviewed.md" };

  it("edição dentro do limite → nenhum passo", () => {
    assert.deepEqual(
      domainDiversityStepsAfterDestaqueChange({ ...base, md: edicaoMd(ANTHROPIC_D1), newUrl: ANTHROPIC_D1 }),
      [],
    );
  });

  it("troca que estoura o limite → passo gate-blocking com a fonte alternativa e o comando", () => {
    const steps = domainDiversityStepsAfterDestaqueChange({
      ...base,
      md: edicaoMd(OPENAI_D1),
      newUrl: OPENAI_D1,
      // a 1ª alternativa é do mesmo domínio e não serve
      alternatives: ["https://openai.com/blog/joint", ANTHROPIC_D1],
    });
    assert.equal(steps.length, 1);
    assert.match(steps[0], /openai\.com aparece 3× na edição \(limite 2\)/);
    assert.match(steps[0], /#5735/);
    assert.ok(steps[0].includes(`swap-destaque-link.ts --edition 261204 --destaque d1 --url '${ANTHROPIC_D1}'`));
    assert.ok(!steps[0].includes("https://openai.com/blog/joint"));
    assert.ok(steps[0].includes("validate-domain-diversity.ts /x/02-reviewed.md"));
  });

  it("alternativa cujo domínio também estouraria o limite não é sugerida", () => {
    const md = edicaoMd(OPENAI_D1).replace(
      "https://example.com/d2",
      "https://www.anthropic.com/news/a",
    ) + "\n[Outro](https://www.anthropic.com/news/b)\n";
    const steps = domainDiversityStepsAfterDestaqueChange({
      ...base,
      md,
      newUrl: OPENAI_D1,
      alternatives: [ANTHROPIC_D1],
    });
    assert.equal(steps.length, 1);
    assert.ok(!steps[0].includes("--url"));
    assert.match(steps[0], /não há fonte da mesma história em outro domínio/);
  });

  it("violação de outro domínio (não causada pela URL nova) também é listada, sem sugestão de troca do destaque", () => {
    const md = edicaoMd(ANTHROPIC_D1) + "\n[a](https://exemplo.com.br/1)\n[b](https://exemplo.com.br/2)\n[c](https://exemplo.com.br/3)\n";
    const steps = domainDiversityStepsAfterDestaqueChange({ ...base, md, newUrl: ANTHROPIC_D1 });
    assert.equal(steps.length, 1);
    assert.match(steps[0], /exemplo\.com\.br aparece 3×/);
    assert.ok(!steps[0].includes("swap-destaque-link.ts"));
  });
});

describe("swap-destaque-link.ts — next_steps de diversidade (#14727)", () => {
  function makeEdition(): string {
    const dir = mkdtempSync(join(tmpdir(), "swap-link-14727-"));
    const internal = join(dir, "_internal");
    mkdirSync(join(internal, "fact-check-sources"), { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), edicaoMd("https://canaltech.com.br/materia"));
    writeFileSync(
      join(internal, "01-approved.json"),
      JSON.stringify({
        highlights: [
          { rank: 1, url: "https://canaltech.com.br/materia", title_options: ["Declaração conjunta"] },
          { rank: 2, url: "https://example.com/d2", title_options: ["Artigo D2"] },
          { rank: 3, url: OPENAI_D3, title_options: ["Outro anúncio"] },
        ],
        use_melhor: [{ url: HELP_OPENAI, title: "Como usar o recurso" }],
      }),
    );
    writeFileSync(
      join(internal, "fact-check-sources", "extras.json"),
      JSON.stringify([
        {
          destaque: 1, k: 1, url: ANTHROPIC_D1, origin: "editor", primary_url: "https://canaltech.com.br/materia",
          status: "ok", erro: null, bytes: 100, fetched_at: "2026-12-03T00:00:00Z",
        },
      ]),
    );
    return dir;
  }
  const stubRefresh = async () => ({ stale_before: false, refetched: false, failed: [], sources: [] });

  for (const dryRun of [true, false]) {
    it(`trocar o D1 para openai.com avisa e sugere a página da Anthropic (dry-run=${dryRun})`, async () => {
      const dir = makeEdition();
      try {
        const result = await runSwapLink(
          { edition: "261204", editionDir: dir, destaque: "d1", url: OPENAI_D1, dryRun, skipVerify: true },
          undefined,
          stubRefresh,
        );
        assert.ok(result.next_steps && result.next_steps.length === 1, JSON.stringify(result.next_steps));
        assert.match(result.next_steps[0], /openai\.com aparece 3×/);
        assert.ok(result.next_steps[0].includes(`--destaque d1 --url '${ANTHROPIC_D1}'`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  it("troca que mantém o limite → sem next_steps", async () => {
    const dir = makeEdition();
    try {
      const result = await runSwapLink(
        { edition: "261204", editionDir: dir, destaque: "d1", url: ANTHROPIC_D1, dryRun: false, skipVerify: true },
        undefined,
        stubRefresh,
      );
      assert.equal(result.next_steps, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("swap-destaque.ts — diversidade no rerenders_needed (#14727)", () => {
  it("promover item de openai.com a D1 põe o passo à frente e sugere o cluster em outro domínio", () => {
    const dir = mkdtempSync(join(tmpdir(), "swap-14727-"));
    const internal = join(dir, "_internal");
    try {
      mkdirSync(internal);
      writeFileSync(join(dir, "02-reviewed.md"), edicaoMd("https://canaltech.com.br/materia"));
      writeFileSync(
        join(internal, "01-approved.json"),
        JSON.stringify({
          highlights: [
            { rank: 1, bucket: "radar", url: "https://canaltech.com.br/materia", title: "Declaração conjunta" },
            { rank: 2, bucket: "radar", url: "https://example.com/d2", title: "Artigo D2" },
            { rank: 3, bucket: "radar", url: OPENAI_D3, title: "Outro anúncio" },
          ],
          radar: [
            {
              url: OPENAI_D1,
              title: "Declaração conjunta oficial",
              cluster_sources: [{ url: ANTHROPIC_D1 }],
            },
          ],
          runners_up: [], lancamento: [], use_melhor: [{ url: HELP_OPENAI, title: "Como usar o recurso" }], video: [],
        }),
      );
      const run = (extra: string[]) =>
        JSON.parse(
          execFileSync(
            process.execPath,
            [
              "--import", "tsx", resolve("scripts/swap-destaque.ts"),
              "--edition", "261204", "--edition-dir", dir, "--promote", "radar:0", "--demote", "d1", "--drop", ...extra,
            ],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
          ),
        );
      for (const extra of [["--dry-run"], []]) {
        const result = run(extra);
        const first = String(result.rerenders_needed[0]);
        assert.match(first, /Diversidade de domínio \(#5735/, `${extra.join(" ")}: ${first}`);
        assert.match(first, /openai\.com aparece 3×/);
        assert.ok(first.includes(`--destaque d1 --url '${ANTHROPIC_D1}'`));
        assert.deepEqual(result.next_steps, result.rerenders_needed);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
