/**
 * test/box-nao-repete-16293.test.ts
 *
 * #16293: caixa que saiu numa edição não sai em nenhum slot da seguinte.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  findPreviousEditionSnippets,
  parseScheduledPins,
  resolveBoxesForEdition,
  type BoxesDivulgacaoAutoConfig,
  type SlotNumber,
} from "../scripts/select-boxes-by-clicks.ts";
import { checkBoxRepeatedFromPreviousEdition } from "../scripts/lib/invariant-checks/stage-4/boxes.ts";

const RETRO = "retrospectiva-apoiadores.md";
const url = (file: string) => `https://x.com/${file.replace(/\.md$/, "")}`;
const box = (file: string) => `**📚 ${file}**\n\n[Link](${url(file)})`;

/** Markdown com o box do slot 1 (D1/D2) e/ou 2 (D2/D3). */
function md(slot1?: string | null, slot2?: string | null): string {
  const d = (n: number) => `**DESTAQUE ${n} | 🚀**\n\n[T${n}](https://d${n}.com)\n\ncorpo`;
  return [d(1), slot1 && box(slot1), d(2), slot2 && box(slot2), d(3)].filter(Boolean).join("\n\n---\n\n") + "\n";
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "box-16293-"));
  const editionsDir = join(root, "data", "editions");
  const snippetsDir = join(root, "data", "snippets");
  const postsDir = join(root, "posts");
  for (const d of [editionsDir, snippetsDir, postsDir]) mkdirSync(d, { recursive: true });
  const snippet = (file: string, header = "") =>
    writeFileSync(join(snippetsDir, file), `<!--\nnome: ${file}\n${header}-->\n${box(file)}\n`);
  for (const f of ["a.md", "b.md", "c.md", RETRO]) snippet(f);
  const edition = (aammdd: string, reviewed: string | null, selection?: unknown) => {
    const dir = join(editionsDir, aammdd.slice(0, 4), aammdd);
    mkdirSync(join(dir, "_internal"), { recursive: true });
    if (reviewed !== null) writeFileSync(join(dir, "02-reviewed.md"), reviewed);
    if (selection) writeFileSync(join(dir, "_internal", "box-selection.json"), JSON.stringify(selection));
    return dir;
  };
  const run = (
    aammdd: string,
    slots: { slot0?: string; slot1?: string; slot2?: string },
    auto: Partial<BoxesDivulgacaoAutoConfig> = {},
  ) =>
    resolveBoxesForEdition({
      aammdd,
      boxesCfg: { slot0: slots.slot0 ?? null, slot1: slots.slot1 ?? null, slot2: slots.slot2 ?? null },
      autoCfg: {
        enabled: true,
        pinnedSlots: new Set<SlotNumber>(),
        recentWindow: 3,
        priorWindow: 3,
        lastN: 20,
        ...auto,
      },
      editionsDir,
      postsDir,
      snippetsDir,
      kitBroadcastsDir: join(root, "kit"),
    });
  return { root, edition, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function withFixture(fn: (f: ReturnType<typeof fixture>) => void) {
  const f = fixture();
  try {
    fn(f);
  } finally {
    f.cleanup();
  }
}

describe("#16293 caixa da edição anterior não sai em nenhum modo", () => {
  it("fixada: sai do slot, mesmo fixada em outro slot que o de ontem", () =>
    withFixture((f) => {
      f.edition("261208", md(null, "a.md"));
      const r = f.run("261209", { slot1: "a.md" }, { pinnedSlots: new Set<SlotNumber>([1]) });
      assert.equal(r.effective.slot1, null);
      assert.equal(r.selection.find((s) => s.slot === 1)!.rejectReason, "repetida");
    }));

  it("agendada em dias seguidos: a segunda edição não leva a caixa", () =>
    withFixture((f) => {
      const scheduledPins = parseScheduledPins([{ slot: 1, file: "a.md", from: "2026-12-08", until: "2026-12-09" }]);
      assert.equal(f.run("261208", {}, { scheduledPins }).effective.slot1, "a.md");
      f.edition("261208", md("a.md"));
      const r = f.run("261209", { slot1: "b.md" }, { scheduledPins });
      assert.equal(r.effective.slot1, "b.md");
      assert.notEqual(r.selection.find((s) => s.slot === 1)!.mode, "scheduled-pin");
    }));

  it("agendada no slot 0", () =>
    withFixture((f) => {
      f.edition("261208", md("a.md"));
      const scheduledPins = parseScheduledPins([{ slot: 0, file: "a.md", from: "2026-12-09", until: "2026-12-09" }]);
      assert.equal(f.run("261209", {}, { scheduledPins }).effective.slot0, null);
    }));

  it("fallback e automação desligada: slot sai vazio", () =>
    withFixture((f) => {
      f.edition("261208", md("a.md"));
      for (const enabled of [true, false]) {
        assert.equal(f.run("261209", { slot1: "a.md" }, { enabled }).effective.slot1, null, `enabled=${enabled}`);
      }
    }));

  it("sexta conta para segunda", () =>
    withFixture((f) => {
      f.edition("261211", md("a.md"));
      assert.equal(f.run("261214", { slot1: "a.md" }).effective.slot1, null);
    }));

  it("Retrospectiva fixada alterna: sai, não sai (seleção automática), sai", () =>
    withFixture((f) => {
      const pin = { pinnedSlots: new Set<SlotNumber>([2]) };
      f.edition("261201", md(null, "b.md"));
      assert.equal(f.run("261202", { slot2: RETRO }, pin).effective.slot2, RETRO);
      f.edition("261202", md(null, RETRO));
      const meio = f.run("261203", { slot2: RETRO }, pin);
      assert.notEqual(meio.effective.slot2, RETRO);
      f.edition("261203", md(null, meio.effective.slot2));
      assert.equal(f.run("261204", { slot2: RETRO }, pin).effective.slot2, RETRO);
    }));
});

describe("#16293 compara o que saiu (02-reviewed.md), não o registro", () => {
  // 261110: o box-selection.json de 261106 registrou a caixa do YouTube no
  // slot 1, o editor a tirou no gate e a edição saiu sem ela. A "repetição
  // automática" da issue era só do registro.
  it("caixa registrada mas removida no gate continua elegível", () =>
    withFixture((f) => {
      f.edition("261106", md(null, "b.md"), [{ slot: 1, mode: "auto", file: "a.md" }]);
      const r = f.run("261110", { slot1: "a.md" });
      assert.equal(r.effective.slot1, "a.md");
    }));

  it("caixa posta à mão conta, ainda que o registro diga outra", () =>
    withFixture((f) => {
      f.edition("261106", md("a.md"), [{ slot: 1, mode: "auto", file: "b.md" }]);
      assert.equal(f.run("261110", { slot1: "a.md" }).effective.slot1, null);
    }));

  it("edição posterior já produzida não é a anterior", () => {
    const reviewed: Record<string, string> = { "261109": md("a.md"), "261111": md("b.md") };
    const snippet = (file: string) => ({ file, nome: file, urls: [url(file)], seasonal: null });
    const files = findPreviousEditionSnippets(
      "261110",
      ["261111", "261110", "261109"],
      (a) => reviewed[a] ?? null,
      [snippet("a.md"), snippet("b.md")],
    );
    assert.deepEqual([...files], ["a.md"]);
  });
});

describe("#16293 invariante box-repetida-da-edicao-anterior", () => {
  it("acusa a troca manual que repete a caixa; sem repetição, nada", () =>
    withFixture((f) => {
      f.edition("261208", md("a.md"));
      const repetida = f.edition("261209", md("b.md", "a.md"));
      const v = checkBoxRepeatedFromPreviousEdition(repetida, f.root);
      assert.equal(v.length, 1);
      assert.match(v[0].message, /a\.md.*slot 2.*261208/s);
      const limpa = f.edition("261210", md("c.md"));
      assert.deepEqual(checkBoxRepeatedFromPreviousEdition(limpa, f.root), []);
    }));
});

describe("#16293 versões da mesma caixa e pins trocados", () => {
  const caixa = (href: string) => `**Caixa**\n\n[Link](${href})`;
  const edicao = (href: string) =>
    md(null, null).replace("**DESTAQUE 2", `${caixa(href)}\n\n---\n\n**DESTAQUE 2`);
  const grava = (root: string, file: string, href: string) =>
    writeFileSync(join(root, "data", "snippets", file), `<!--\nnome: ${file}\n-->\n${caixa(href)}\n`);

  it("outra versão com o mesmo destino é a mesma caixa (invariante e seleção)", () =>
    withFixture((f) => {
      // Mesma query nas duas pontas e o outro arquivo primeiro na ordem.
      grava(f.root, "v1.md", "https://x.com/aula?utm_source=clarice");
      grava(f.root, "v2.md", "https://x.com/aula?utm_source=diaria");
      f.edition("261208", edicao("https://x.com/aula?utm_source=diaria"));
      const atual = f.edition("261209", edicao("https://x.com/aula?utm_source=clarice"));
      assert.equal(checkBoxRepeatedFromPreviousEdition(atual, f.root).length, 1);
      assert.equal(f.run("261209", { slot1: "v1.md" }).effective.slot1, null);
    }));

  it("caixas diferentes na mesma página genérica não reprovam", () =>
    withFixture((f) => {
      grava(f.root, "p1.md", "https://apoia.se/diaria?utm_campaign=um");
      grava(f.root, "p2.md", "https://apoia.se/diaria?utm_campaign=dois");
      f.edition("261208", edicao("https://apoia.se/diaria?utm_campaign=um"));
      const atual = f.edition("261209", edicao("https://apoia.se/diaria?utm_campaign=dois"));
      assert.deepEqual(checkBoxRepeatedFromPreviousEdition(atual, f.root), []);
      assert.equal(f.run("261209", { slot1: "p2.md" }).effective.slot1, "p2.md");
    }));

  it("registra o pin fixo e o agendado trocados por repetição, inclusive no slot 0", () =>
    withFixture((f) => {
      f.edition("261208", md("a.md", "b.md"));
      const scheduledPins = parseScheduledPins([{ slot: 0, file: "b.md", from: "2026-12-09", until: "2026-12-09" }]);
      for (const enabled of [true, false]) {
        const r = f.run("261209", { slot1: "a.md" }, { enabled, pinnedSlots: new Set<SlotNumber>([1]), scheduledPins });
        assert.deepEqual(
          r.selection.flatMap((s) => s.replacedPins ?? []).map((p) => `${p.slot} ${p.kind} ${p.file}`),
          ["0 agendado b.md", "1 fixo a.md"],
          `enabled=${enabled}`,
        );
      }
    }));
});
