/**
 * #14955 — a troca de destaque no gate da Etapa 4 (swap-destaque, swap-destaques,
 * promote-to-destaque) mandava gerar só a arte 2:1. Sem `04-d{N}-4x5-nativo.jpg`
 * o card 4:5 saía recortado da 2:1 (edição 261207, D3 trocado). O `next_steps`
 * dos três precisa gerar a nativa 4:5 (`--ratio 4x5 --force`) depois da 2:1 e
 * compor o card a partir dela, encadeado com `&&`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { destaqueImageGenSteps } from "../scripts/lib/destaque-image-steps.ts";
import { buildSwapDestaqueSteps } from "../scripts/swap-destaque.ts";
import { buildSwapNextSteps } from "../scripts/swap-destaques.ts";
import { promoteToDestaque } from "../scripts/promote-to-destaque.ts";

const NATIVE_RE = (d: string) =>
  new RegExp(
    `image-generate\\.ts --editorial \\S+/_internal/02-${d}-prompt\\.md --out-dir \\S+/ --destaque ${d} --ratio 4x5 --force && npx tsx scripts/gen-social-card-4x5\\.ts --edition-dir \\S+/ --destaque ${d}`,
  );
const WIDE_RE = (d: string) =>
  new RegExp(`image-generate\\.ts --editorial \\S+/_internal/02-${d}-prompt\\.md --out-dir \\S+/ --destaque ${d}$`);

/** Índices do passo 2:1 e do passo nativo 4:5 de `d` — o 2:1 vem antes. */
function assertNativeAfterWide(steps: string[], d: string): void {
  const wide = steps.findIndex((s) => WIDE_RE(d).test(s));
  const native = steps.findIndex((s) => NATIVE_RE(d).test(s));
  assert.ok(wide >= 0, `passo 2:1 de ${d} ausente:\n${steps.join("\n")}`);
  assert.ok(native >= 0, `passo da nativa 4:5 de ${d} ausente:\n${steps.join("\n")}`);
  assert.ok(wide < native, `nativa 4:5 de ${d} precisa vir depois da 2:1`);
}

describe("destaqueImageGenSteps (#14955)", () => {
  it("2:1 e depois a nativa 4:5 com --force encadeada ao card", () => {
    const steps = destaqueImageGenSteps("/ed/261207/", 3);
    assert.equal(steps.length, 2);
    assertNativeAfterWide(steps, "d3");
    assert.ok(steps.every((s) => !s.includes("261207//")), "barra final normalizada");
    assert.ok(!steps[0].includes("--keep-4x5-nativo"), "2:1 roda sozinho, antes do 4:5");
  });
});

describe("next_steps das trocas de destaque geram a nativa 4:5 (#14955)", () => {
  it("swap-destaque.ts (buildSwapDestaqueSteps)", () => {
    const steps = buildSwapDestaqueSteps("/ed/261207", 3, "Robô aprende a soldar");
    assertNativeAfterWide(steps, "d3");
    const native = steps.findIndex((s) => NATIVE_RE("d3").test(s));
    const crop = steps.findIndex((s) => s.startsWith("Refazer image-crop-reviewer"));
    assert.ok(native < crop, "revisão de crop depois do card 4:5 novo");
  });

  it("swap-destaques.ts (buildSwapNextSteps), um par por slot", () => {
    const steps = buildSwapNextSteps("/ed/261207", [
      { position: 1, url: "https://a.com/x", title: "x" },
      { position: 3, url: "https://b.com/y", title: "y" },
    ]);
    assertNativeAfterWide(steps, "d1");
    assertNativeAfterWide(steps, "d3");
  });

  it("promote-to-destaque.ts (next_steps do JSON)", () => {
    const url = "https://c.com/r2";
    const dir = mkdtempSync(join(tmpdir(), "diaria-14955-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const approved = {
        highlights: [
          { rank: 1, score: 90, bucket: "noticias", url: "https://a.com/d1", article: { url: "https://a.com/d1", title: "D1" } },
          { rank: 2, score: 80, bucket: "noticias", url: "https://b.com/d2", article: { url: "https://b.com/d2", title: "D2" } },
        ],
        radar: [{ url, title: "R2", score: 70, category: "noticias" }],
        use_melhor: [],
      };
      writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved));
      writeFileSync(join(dir, "02-reviewed.md"), "**DESTAQUE 1 | IA**\n\nt1\n\n---\n\n**DESTAQUE 2 | IA**\n\nt2\n");
      writeFileSync(join(dir, "03-social.md"), "# Social\n\n## d1\n\ns1\n\n## d2\n\ns2\n");
      const r = promoteToDestaque(dir, url, 3);
      assertNativeAfterWide(r.next_steps, "d3");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
