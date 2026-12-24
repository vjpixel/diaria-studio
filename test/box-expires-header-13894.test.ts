/**
 * #13894 — `expires:` no header de um box e a seleção que pula a caixa vencida
 * (#10174). O script que gravava o campo no box do Artigo Especial saiu no
 * #16524; `update-retrospectiva-box.ts` segue usando `upsertBoxHeaderField`.
 *
 * Tudo em diretório temporário: `data/snippets/` é gitignored (#5227).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBoxHeaderField, readSnippetExpiry, upsertBoxHeaderField } from "../scripts/lib/shared/snippet-header.ts";
import { resolveBoxesForEdition, type BoxesDivulgacaoAutoConfig } from "../scripts/select-boxes-by-clicks.ts";

const EXISTING = `<!--
nome: Artigo Especial Agosto
categoria: Artigo Especial
alt: Artigo Especial de agosto
-->

**Artigo Especial de Agosto**

O Artigo Especial desse mês é: **"Velho"**. Gancho velho.

Quem apoia a partir de R$10/mês recebe um Artigo Especial todo mês.

[Ler o Artigo Especial](https://especial.diar.ia.br/2026/velho/)`;

describe("upsertBoxHeaderField (#13894)", () => {
  it("insere o campo como 1ª linha do header, sem tocar no resto", () => {
    const out = upsertBoxHeaderField(EXISTING, "expires", "2026-09-30");
    assert.ok(out.startsWith("<!--\nexpires: 2026-09-30\nnome: Artigo Especial Agosto\n"));
    assert.equal(out.replace("expires: 2026-09-30\n", ""), EXISTING);
  });

  it("troca a linha existente (idempotente no 2º reuso)", () => {
    const once = upsertBoxHeaderField(EXISTING, "expires", "2026-09-30");
    const twice = upsertBoxHeaderField(once, "expires", "2026-10-31");
    assert.equal(parseBoxHeaderField(twice, "expires"), "2026-10-31");
    assert.equal((twice.match(/expires:/g) ?? []).length, 1);
  });

  it("sem header, cria um no topo", () => {
    const out = upsertBoxHeaderField("**Box**\n\ntexto", "expires", "2026-09-30");
    assert.equal(parseBoxHeaderField(out, "expires"), "2026-09-30");
    assert.ok(out.endsWith("**Box**\n\ntexto"));
  });

  it("valor com quebra de linha lança", () => {
    assert.throws(() => upsertBoxHeaderField(EXISTING, "expires", "2026\n-09"));
  });
});

describe("readSnippetExpiry com o campo gravado (#13894)", () => {
  it("dentro do mês vale; edição do mês seguinte já está vencida", () => {
    const out = upsertBoxHeaderField(EXISTING, "expires", "2026-09-30");
    assert.equal(readSnippetExpiry(out, "2026-09-30").status, "valid");
    assert.equal(readSnippetExpiry(out, "2026-10-01").status, "expired");
  });
});

function auto(pinned: number[]): BoxesDivulgacaoAutoConfig {
  return { enabled: true, pinnedSlots: new Set(pinned as (1 | 2 | 3)[]), recentWindow: 3, priorWindow: 3, lastN: 20 };
}

describe("seleção pula o box do Artigo Especial vencido (#13894)", () => {
  it("pinado no slot 2: sai na última edição do mês, não na seguinte", () => {
    const dir = mkdtempSync(join(tmpdir(), "artigo-13894-"));
    try {
      const editionsDir = join(dir, "editions");
      const postsDir = join(dir, "posts");
      const snippetsDir = join(dir, "data", "snippets");
      for (const d of [editionsDir, postsDir, snippetsDir]) mkdirSync(d, { recursive: true });
      writeFileSync(join(snippetsDir, "artigo-especial-apoiadores.md"), upsertBoxHeaderField(EXISTING, "expires", "2026-09-30"));
      const opts = {
        boxesCfg: { slot0: "", slot1: null, slot2: "artigo-especial-apoiadores.md", slot3: null },
        autoCfg: auto([2]),
        editionsDir,
        postsDir,
        snippetsDir,
      };
      const orig = process.stderr.write.bind(process.stderr);
      (process.stderr as unknown as { write: (s: string) => boolean }).write = () => true;
      try {
        const inside = resolveBoxesForEdition({ ...opts, aammdd: "260930" });
        assert.equal(inside.effective.slot2, "artigo-especial-apoiadores.md");
        const after = resolveBoxesForEdition({ ...opts, aammdd: "261124" });
        assert.equal(after.effective.slot2, null, "box vencido não chega ao stitch");
        const rec2 = after.selection.find((s) => s.slot === 2)!;
        assert.equal(rec2.rejectReason, "expirado");
      } finally {
        process.stderr.write = orig;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
