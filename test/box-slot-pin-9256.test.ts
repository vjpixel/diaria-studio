/**
 * test/box-slot-pin-9256.test.ts — pin/unpin de box de divulgação num slot e
 * serialização cirúrgica do `platform.config.json` (`scripts/lib/box-slot-pin.ts`,
 * #5979/#9256/#6748). Os casos vieram dos testes do box do Artigo Especial,
 * apagado no #16524; o nome `artigo-especial-apoiadores.md` segue como exemplo
 * de parceiro de alternância (`ARTIGO_ESPECIAL_BOX_FILENAME`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyBoxPin, serializeConfigSurgically, type BoxesDivulgacaoConfig } from "../scripts/lib/box-slot-pin.ts";
import { stitchNewsletter } from "../scripts/stitch-newsletter.ts";
import { extractBoxDivulgacao2 } from "../scripts/lib/newsletter-parse.ts";

describe("applyBoxPin (#5979)", () => {
  const base: BoxesDivulgacaoConfig = {
    boxes_divulgacao: { slot1: "recomendacao-leitura.md", slot2: "livros-divulgacao.md", slot3: "apoio-divulgacao.md" },
    boxes_divulgacao_auto: { enabled: true, pinned_slots: [] },
  };

  it("pin: seta slot3 e adiciona 3 a pinned_slots", () => {
    const next = applyBoxPin(base, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    assert.equal(next.boxes_divulgacao!.slot3, "artigo-especial-apoiadores.md");
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, [3]);
    // slot1/slot2 preservados.
    assert.equal(next.boxes_divulgacao!.slot1, "recomendacao-leitura.md");
  });

  it("pin e idempotente (rodar 2x nao duplica em pinned_slots)", () => {
    const once = applyBoxPin(base, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    const twice = applyBoxPin(once, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    assert.deepEqual(twice.boxes_divulgacao_auto!.pinned_slots, [3]);
  });

  it("pin preserva outros slots ja pinados (ex: slot1)", () => {
    const withSlot1Pinned: BoxesDivulgacaoConfig = {
      ...base,
      boxes_divulgacao_auto: { enabled: true, pinned_slots: [1] },
    };
    const next = applyBoxPin(withSlot1Pinned, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, [1, 3]);
  });

  it("--unpin remove so o slot informado de pinned_slots, sem tocar boxes_divulgacao.slot3", () => {
    const pinned: BoxesDivulgacaoConfig = {
      boxes_divulgacao: { slot3: "artigo-especial-apoiadores.md" },
      boxes_divulgacao_auto: { enabled: true, pinned_slots: [1, 3] },
    };
    const next = applyBoxPin(pinned, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: false });
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, [1]);
    assert.equal(next.boxes_divulgacao!.slot3, "artigo-especial-apoiadores.md");
  });

  it("unpin de slot ja nao-pinado e no-op seguro", () => {
    const next = applyBoxPin(base, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: false });
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, []);
  });

  it("nao muta o config original (imutavel)", () => {
    const before = JSON.stringify(base);
    applyBoxPin(base, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    assert.equal(JSON.stringify(base), before);
  });

  it("config sem boxes_divulgacao_auto previo -> pin cria a estrutura", () => {
    const bare: BoxesDivulgacaoConfig = {};
    const next = applyBoxPin(bare, { slot: 3, filename: "artigo-especial-apoiadores.md", pin: true });
    assert.deepEqual(next.boxes_divulgacao_auto!.pinned_slots, [3]);
    assert.equal(next.boxes_divulgacao!.slot3, "artigo-especial-apoiadores.md");
  });
});

// slot2 normalizado pro Artigo Especial: na config real ele alterna com a Retrospectiva
// (#9474, last-writer-wins) e estes testes não podem depender de quem ocupa o slot hoje.
// pinned_slots normalizado pra [1, 2] pelo mesmo motivo (#10303): o pin do slot 2
// vai e volta com o Artigo Especial/Retrospectiva — o teste de unpin precisa dele pinado.
const realText = readFileSync(join(import.meta.dirname, "..", "platform.config.json"), "utf8")
  .replace(/("slot2": )"[^"]*"/, '$1"artigo-especial-apoiadores.md"')
  .replace(/("pinned_slots": )\[[^\]]*\]/, "$1[1, 2]");

function changedLines(a: string, b: string): string[] {
  const la = a.split("\n");
  const lb = b.split("\n");
  assert.equal(la.length, lb.length, "número de linhas mudou — o arquivo foi reformatado");
  return lb.filter((line, i) => line !== la[i]).map((l) => l.trim());
}

function withAuto(config: BoxesDivulgacaoConfig, pinned: number[], slot1?: string): BoxesDivulgacaoConfig {
  return {
    ...config,
    boxes_divulgacao: slot1 ? { ...config.boxes_divulgacao, slot1 } : config.boxes_divulgacao,
    boxes_divulgacao_auto: { ...config.boxes_divulgacao_auto, pinned_slots: pinned },
  };
}

describe("serializeConfigSurgically (#9256)", () => {
  it("pin muda só as linhas slotN e pinned_slots (config real)", () => {
    const config = JSON.parse(realText) as BoxesDivulgacaoConfig;
    const baseCfg = withAuto(config, [], "outro.md");
    const base = serializeConfigSurgically(realText, baseCfg, 1);
    const next = applyBoxPin(baseCfg, { slot: 1, filename: "artigo-especial-apoiadores.md", pin: true });
    const out = serializeConfigSurgically(base, next, 1);
    assert.deepEqual(changedLines(base, out).sort(), ['"pinned_slots": [1],', '"slot1": "artigo-especial-apoiadores.md",'].sort());
    assert.deepEqual(JSON.parse(out), next);
  });

  it("unpin muda só pinned_slots", () => {
    const config = JSON.parse(realText) as BoxesDivulgacaoConfig;
    const next = applyBoxPin(config, { slot: 2, filename: "artigo-especial-apoiadores.md", pin: false });
    const out = serializeConfigSurgically(realText, next, 2);
    const changed = changedLines(realText, out);
    assert.equal(changed.length, 1);
    assert.match(changed[0], /^"pinned_slots": \[/);
    assert.deepEqual(JSON.parse(out), next);
  });

  it("chave ausente no texto cai no JSON.stringify completo (ainda correto)", () => {
    const text = JSON.stringify({ boxes_divulgacao_auto: { pinned_slots: [] } });
    const next = applyBoxPin(JSON.parse(text), { slot: 2, filename: "a.md", pin: true });
    assert.deepEqual(JSON.parse(serializeConfigSurgically(text, next, 2)), next);
  });

});

describe("#6748 self-review (alta confiança): pin do box de fato RENDERIZA na newsletter, cross-módulo com stitch-newsletter.ts", () => {
  // O gap que motivou este describe: os testes de `applyBoxPin` acima só
  // provam que a ESCRITA em platform.config.json está correta — nunca que o
  // valor escrito produz efeito real na edição. Antes do #6748, pinar em
  // slot3 (default antigo) já não teria efeito nenhum (slot3 eliminado), e
  // nenhum teste pegava isso porque nenhum teste ia até `stitchNewsletter`.
  // readSnippetFile (scripts/lib/shared/snippet-loader.ts) resolve
  // `{rootDir}/data/snippets/{filename}` — `snippetsRootDir` do stitch é a
  // RAIZ (equivalente a `ROOT`), não o diretório de snippets em si.
  function setupSnippet(dir: string): string {
    const snippetsDir = join(dir, "data", "snippets");
    mkdirSync(snippetsDir, { recursive: true });
    const box = "**Caixa de teste**\n\nTexto da caixa.\n\n[Ver](https://diar.ia.br)\n";
    writeFileSync(join(snippetsDir, "artigo-especial-apoiadores.md"), box, "utf8");
    return dir;
  }

  function setup3Destaques(dir: string) {
    const internalDir = join(dir, "_internal");
    mkdirSync(internalDir, { recursive: true });
    writeFileSync(join(internalDir, "02-d1-draft.md"), "**DESTAQUE 1 | 🚀**\n\n[**T1**](https://e.com/d1)\n\nbody1");
    writeFileSync(join(internalDir, "02-d2-draft.md"), "**DESTAQUE 2 | 🔬**\n\n[**T2**](https://e.com/d2)\n\nbody2");
    writeFileSync(join(internalDir, "02-d3-draft.md"), "**DESTAQUE 3 | ⚖️**\n\n[**T3**](https://e.com/d3)\n\nbody3");
    writeFileSync(join(internalDir, "01-approved-capped.json"), JSON.stringify({ coverage: { line: "cov" } }));
    return internalDir;
  }

  it("default do CLI (--slot omitido = 2, #6748) pinado via applyBoxPin: o box aparece de fato no output de stitchNewsletter (edição de 3 destaques)", () => {
    const dir = mkdtempSync(join(tmpdir(), "artigo-especial-render-"));
    try {
      const snippetsDir = setupSnippet(dir);
      const internalDir = setup3Destaques(dir);

      const pinnedConfig = applyBoxPin(
        { boxes_divulgacao: { slot1: null, slot2: null }, boxes_divulgacao_auto: { enabled: true, pinned_slots: [] } },
        { slot: 2, filename: "artigo-especial-apoiadores.md", pin: true },
      );

      const out = stitchNewsletter({
        d1Path: join(internalDir, "02-d1-draft.md"),
        d2Path: join(internalDir, "02-d2-draft.md"),
        d3Path: join(internalDir, "02-d3-draft.md"),
        approvedCappedPath: join(internalDir, "01-approved-capped.json"),
        editionDir: dir,
        snippetsRootDir: snippetsDir,
        boxesDivulgacao: {
          slot1: (pinnedConfig.boxes_divulgacao!.slot1 as string | null) ?? null,
          slot2: (pinnedConfig.boxes_divulgacao!.slot2 as string | null) ?? null,
        },
      });

      const box = extractBoxDivulgacao2(out);
      assert.ok(box, "o box deve aparecer no slot2 (D2/D3) quando pinado, edição de 3 destaques");
      assert.match(box!, /Caixa de teste/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documenta o trade-off aceito no #6748: em edição de 2 destaques (sem D3), o box pinado em slot2 NÃO aparece — diferente do antigo slot3", () => {
    const dir = mkdtempSync(join(tmpdir(), "artigo-especial-render-2d-"));
    try {
      const snippetsDir = setupSnippet(dir);
      const internalDir = join(dir, "_internal");
      mkdirSync(internalDir, { recursive: true });
      writeFileSync(join(internalDir, "02-d1-draft.md"), "**DESTAQUE 1 | 🚀**\n\n[**T1**](https://e.com/d1)\n\nbody1");
      writeFileSync(join(internalDir, "02-d2-draft.md"), "**DESTAQUE 2 | 🔬**\n\n[**T2**](https://e.com/d2)\n\nbody2");
      writeFileSync(join(internalDir, "01-approved-capped.json"), JSON.stringify({ coverage: { line: "cov" }, highlights: [{}, {}] }));

      const pinnedConfig = applyBoxPin(
        { boxes_divulgacao: { slot1: null, slot2: null }, boxes_divulgacao_auto: { enabled: true, pinned_slots: [] } },
        { slot: 2, filename: "artigo-especial-apoiadores.md", pin: true },
      );

      const out = stitchNewsletter({
        d1Path: join(internalDir, "02-d1-draft.md"),
        d2Path: join(internalDir, "02-d2-draft.md"),
        d3Path: null,
        approvedCappedPath: join(internalDir, "01-approved-capped.json"),
        editionDir: dir,
        snippetsRootDir: snippetsDir,
        boxesDivulgacao: {
          slot1: (pinnedConfig.boxes_divulgacao!.slot1 as string | null) ?? null,
          slot2: (pinnedConfig.boxes_divulgacao!.slot2 as string | null) ?? null,
        },
      });

      assert.equal(extractBoxDivulgacao2(out), null, "slot2 exige D3 — trade-off documentado no #6748/SKILL.md");
      assert.doesNotMatch(out, /Caixa de teste/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
