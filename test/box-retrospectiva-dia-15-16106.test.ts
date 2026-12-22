/**
 * test/box-retrospectiva-dia-15-16106.test.ts (#16106)
 *
 * Na 261222 a caixa da Retrospectiva de novembro saiu: o pin do slot 2
 * (`boxes_divulgacao_auto.pinned_slots: [2]`, `update-retrospectiva-box.ts`)
 * não tem prazo e ninguém rodou `--unpin`. Pedido do editor: a caixa nunca
 * entra depois do dia 15 do mês.
 *
 * Trava:
 *   1. `isRetrospectivaBoxBlockedForEdition`: só a Retrospectiva, só dia > 15;
 *   2. o resolver com o pin ATIVO e o header com `expires: 2026-12-31` (o
 *      estado real da 261222): 261222 não leva a Retrospectiva no slot 2, 261215
 *      leva; o slot cai na seleção automática, nunca no fallback do config;
 *   3. o invariante `box-retrospectiva-apos-dia-15` do Stage 4 acusa a caixa
 *      presente na edição com dia > 15 e fica quieto até o dia 15;
 *   4. `apply-box-slot` recusa a caixa depois do dia 15 (sem `--allow-expired`).
 *
 * Tudo em diretório temporário: `data/` é gitignored (#5227).
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isRetrospectivaBoxBlockedForEdition,
  RETROSPECTIVA_BOX_FILENAME,
} from "../scripts/lib/shared/retrospectiva-box-window.ts";
import { resolveBoxesForEdition } from "../scripts/select-boxes-by-clicks.ts";
import { checkBoxRetrospectivaAfterDay15 } from "../scripts/lib/invariant-checks/stage-4.ts";
import { applyBoxSlotToEdition } from "../scripts/apply-box-slot.ts";

const RETRO = `<!--
expires: 2026-12-31
nome: Retrospectiva do Mês
categoria: Retrospectiva
-->

**Retrospectiva de Novembro**

Os temas do mês.

[Ler a Retrospectiva](https://retrospectiva.diar.ia.br/2611)
`;
const RETRO_BODY = "**Retrospectiva de Novembro**\n\nOs temas do mês.\n\n[Ler a Retrospectiva](https://retrospectiva.diar.ia.br/2611)";
const LIVROS = "<!--\nnome: Livros\n-->\n\n**Livros**\n\nTexto.\n\n[Veja](https://livros.diar.ia.br)\n";
const LIVROS_BODY = "**Livros**\n\nTexto.\n\n[Veja](https://livros.diar.ia.br)";
const APOIO = "<!--\nnome: Apoio\n-->\n\n**Apoio**\n\nTexto.\n\n[Apoie](https://apoia.se/diaria)\n";
const LOJA = "<!--\nnome: Loja\n-->\n\n**Loja**\n\nTexto.\n\n[Loja](https://x.com/loja)\n";

const md = (box1: string, box2: string): string =>
  `intro\n\n---\n\n**DESTAQUE 1 | 🚀**\n\n[Título 1](https://d1.com)\n\ncorpo 1\n\n---\n\n${box1}\n\n---\n\n**DESTAQUE 2 | 🚀**\n\n[Título 2](https://d2.com)\n\ncorpo 2\n\n---\n\n${box2}\n\n---\n\n**DESTAQUE 3 | 🚀**\n\n[Título 3](https://d3.com)\n\ncorpo 3\n`;

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function fixture(edition: string): { editionDir: string; snippetsDir: string; editionsDir: string; postsDir: string } {
  root = mkdtempSync(join(tmpdir(), "box-retro-16106-"));
  const snippetsDir = join(root, "data", "snippets");
  const editionsDir = join(root, "data", "editions");
  const postsDir = join(root, "posts");
  mkdirSync(snippetsDir, { recursive: true });
  mkdirSync(postsDir, { recursive: true });
  writeFileSync(join(snippetsDir, RETROSPECTIVA_BOX_FILENAME), RETRO);
  writeFileSync(join(snippetsDir, "livros-divulgacao.md"), LIVROS);
  writeFileSync(join(snippetsDir, "apoio-divulgacao.md"), APOIO);
  writeFileSync(join(snippetsDir, "amazon-loja-divulgacao.md"), LOJA);
  writeFileSync(
    join(root, "platform.config.json"),
    JSON.stringify({
      boxes_divulgacao: { slot0: "", slot1: "livros-divulgacao.md", slot2: RETROSPECTIVA_BOX_FILENAME, slot3: null },
      boxes_divulgacao_auto: { enabled: true, pinned_slots: [2] },
    }),
  );
  const editionDir = join(editionsDir, edition.slice(0, 4), edition);
  mkdirSync(join(editionDir, "_internal"), { recursive: true });
  return { editionDir, snippetsDir, editionsDir, postsDir };
}

const quiet = async <T>(fn: () => T): Promise<T> => {
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = () => true;
  try {
    return fn();
  } finally {
    process.stderr.write = orig;
  }
};

describe("isRetrospectivaBoxBlockedForEdition (#16106)", () => {
  it("só a Retrospectiva, só em edição com dia > 15", () => {
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, "2026-12-15"), false);
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, "2026-12-16"), true);
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, "2026-12-22"), true);
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, "2027-01-01"), false);
    assert.equal(isRetrospectivaBoxBlockedForEdition("livros-divulgacao.md", "2026-12-22"), false);
  });

  it("data ausente ou malformada nunca bloqueia", () => {
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, null), false);
    assert.equal(isRetrospectivaBoxBlockedForEdition(RETROSPECTIVA_BOX_FILENAME, "22/12/2026"), false);
    assert.equal(isRetrospectivaBoxBlockedForEdition(null, "2026-12-22"), false);
  });
});

describe("resolver: pin da Retrospectiva sem prazo não chega depois do dia 15 (#16106)", () => {
  async function resolve(edition: string) {
    const f = fixture(edition);
    return quiet(() =>
      resolveBoxesForEdition({
        aammdd: edition,
        boxesCfg: { slot0: "", slot1: "livros-divulgacao.md", slot2: RETROSPECTIVA_BOX_FILENAME, slot3: null },
        autoCfg: { enabled: true, pinnedSlots: new Set([2]), recentWindow: 3, priorWindow: 3, lastN: 20 },
        editionsDir: f.editionsDir,
        postsDir: f.postsDir,
        snippetsDir: f.snippetsDir,
        destaqueCount: 3,
      }),
    );
  }

  it("261222 com pin ativo e expires 2026-12-31: a Retrospectiva não sai, em slot nenhum", async () => {
    const { effective, selection } = await resolve("261222");
    assert.notEqual(effective.slot1, RETROSPECTIVA_BOX_FILENAME);
    assert.notEqual(effective.slot2, RETROSPECTIVA_BOX_FILENAME, "o slot 2 pinado não pode devolver a caixa de novembro");
    assert.notEqual(selection.find((s) => s.slot === 2)?.mode, "pinned");
  });

  it("controle: 261215 (dia 15) com o mesmo pin ainda leva a Retrospectiva no slot 2", async () => {
    const { effective } = await resolve("261215");
    assert.equal(effective.slot2, RETROSPECTIVA_BOX_FILENAME);
  });
});

describe("invariante box-retrospectiva-apos-dia-15 (#16106)", () => {
  function withBoxes(edition: string, box1: string, box2: string, selection: Array<{ slot: number; mode: string; file: string }>): string {
    const { editionDir } = fixture(edition);
    writeFileSync(join(editionDir, "02-reviewed.md"), md(box1, box2));
    writeFileSync(join(editionDir, "_internal", "box-selection.json"), JSON.stringify(selection));
    return editionDir;
  }
  const SEL = [
    { slot: 1, mode: "auto", file: "livros-divulgacao.md" },
    { slot: 2, mode: "pinned", file: RETROSPECTIVA_BOX_FILENAME },
  ];

  it("261222 com a Retrospectiva no slot 2: acusa (warning, #16106)", () => {
    const dir = withBoxes("261222", LIVROS_BODY, RETRO_BODY, SEL);
    const v = checkBoxRetrospectivaAfterDay15(dir, root);
    assert.equal(v.length, 1);
    assert.equal(v[0].rule, "box-retrospectiva-apos-dia-15");
    assert.equal(v[0].severity, "warning");
    assert.equal(v[0].source_issue, "#16106");
    assert.match(v[0].message, /slot 2/);
    assert.match(v[0].message, /dia 15/);
  });

  it("261215 (dia 15) com a mesma caixa: quieto", () => {
    const dir = withBoxes("261215", LIVROS_BODY, RETRO_BODY, SEL);
    assert.deepEqual(checkBoxRetrospectivaAfterDay15(dir, root), []);
  });

  it("261222 sem a Retrospectiva na edição: quieto", () => {
    const dir = withBoxes("261222", LIVROS_BODY, "**Apoio**\n\nTexto.\n\n[Apoie](https://apoia.se/diaria)", [
      { slot: 1, mode: "auto", file: "livros-divulgacao.md" },
      { slot: 2, mode: "auto", file: "apoio-divulgacao.md" },
    ]);
    assert.deepEqual(checkBoxRetrospectivaAfterDay15(dir, root), []);
  });
});

describe("apply-box-slot recusa a Retrospectiva depois do dia 15 (#16106)", () => {
  it("261222: reason expired, com a dica do --allow-expired", async () => {
    const { editionDir } = fixture("261222");
    const reviewed = join(editionDir, "02-reviewed.md");
    writeFileSync(reviewed, md(LIVROS_BODY, "**Loja**\n\nTexto.\n\n[Loja](https://x.com/loja)"));
    writeFileSync(
      join(editionDir, "_internal", "box-selection.json"),
      JSON.stringify([
        { slot: 1, mode: "auto", file: "livros-divulgacao.md" },
        { slot: 2, mode: "auto", file: "amazon-loja-divulgacao.md" },
      ]),
    );
    const res = await applyBoxSlotToEdition({ rootDir: root, editionDir, slot: 2, file: RETROSPECTIVA_BOX_FILENAME, runUpload: () => {} });
    assert.equal(res.ok, false);
    if (res.ok) return;
    assert.equal(res.reason, "expired");
    assert.match(res.message, /dia 15/);
    assert.match(res.message, /--allow-expired/);
  });
});
