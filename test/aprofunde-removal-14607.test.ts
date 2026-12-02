/**
 * #14607 — rede de remoção do "Aprofunde:" aposentado (#14529).
 *
 * 1. itens em formato não reconhecido pela regex antiga (`1. [A](url)`,
 *    `• [A](url)`, `**[A](url)** - Fonte`) saíam sem o cabeçalho e vazavam
 *    para o "Por que isso importa";
 * 2. a remoção era silenciosa (agora conta, e o stitch loga);
 * 3. o draft devolvido pelo `--restore` do swap não passava pela remoção;
 * 4. linha de prosa que começa com "aprofunde:" sumia inteira.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeAprofundeBlocks, removeAprofundeBlocksCounted } from "../scripts/lib/aprofunde-removal.ts";
import { removeAprofundeBlocks as stitchReexport } from "../scripts/stitch-newsletter.ts";
import { backupDemotedDestaque, findSwapBackupForUrl, restoreSwapBackup } from "../scripts/lib/swap-destaque-forensic.ts";

const BODY = "[Título](https://primary.org)\n\nCorpo.\n\nPor que isso importa:\n\nImpacto.\n\n";
const TAIL = "---\n\n**DESTAQUE 2 | IA**";

describe("#14607 item 1: itens em qualquer formato saem com o cabeçalho", () => {
  for (const [nome, itens] of [
    ["lista numerada", "1. [A](https://a.org) - Fonte\n2. [B](https://b.org)\n"],
    ["bullet •", "• [A](https://a.org)\n• [B](https://b.org) - Fonte\n"],
    ["link em negrito", "**[A](https://a.org)** - Fonte\n"],
    ["numeração com parêntese e URL crua", "1) https://a.org/x\n"],
  ] as const) {
    it(nome, () => {
      const out = removeAprofundeBlocks(BODY + "Aprofunde:\n\n" + itens + "\n" + TAIL);
      assert.equal(out, BODY + TAIL);
      assert.doesNotMatch(out, /a\.org|b\.org/);
    });
  }

  it("bloco no fim do draft, sem terminador, sai inteiro", () => {
    assert.equal(removeAprofundeBlocks(BODY + "**Aprofunde:**\n1. [A](https://a.org)\n2. [B](https://b.org)"), BODY);
  });

  it("para na 1ª linha com texto sem link e preserva o hub", () => {
    const hub = "Saiba mais:\n\n[Hub](https://hub.org)\n\n";
    assert.equal(removeAprofundeBlocks(BODY + "Aprofunde:\n• [A](https://a.org)\n\n" + hub + TAIL), BODY + hub + TAIL);
    assert.equal(
      removeAprofundeBlocks("Corpo.\n\nAprofunde:\n1. [A](https://a.org)\n\nTexto comum que segue.\n"),
      "Corpo.\n\nTexto comum que segue.\n",
    );
  });

  it("idempotente e CRLF preservado", () => {
    const md = "Texto\r\n\r\nAprofunde:\r\n1. [A](https://a.org)\r\n\r\n---";
    const once = removeAprofundeBlocks(md);
    assert.equal(once, "Texto\r\n\r\n---");
    assert.equal(removeAprofundeBlocks(once), once);
  });

  it("stitch-newsletter reexporta a mesma função", () => {
    assert.equal(stitchReexport, removeAprofundeBlocks);
  });
});

describe("#14607 item 2: a remoção é contada", () => {
  it("conta blocos removidos e zero quando não há bloco", () => {
    assert.equal(removeAprofundeBlocksCounted(BODY + TAIL).removed, 0);
    assert.equal(removeAprofundeBlocksCounted(BODY + "Aprofunde:\n* [A](https://a.org)\n\n" + TAIL).removed, 1);
    const dois = "Aprofunde:\n* [A](https://a.org)\n\nMeio.\n\nAprofunde: [B](https://b.org)\n";
    const r = removeAprofundeBlocksCounted(dois);
    assert.equal(r.removed, 2);
    assert.equal(r.text, "Meio.\n\n");
  });
});

describe("#14607 item 4: prosa que começa com a palavra não é cabeçalho", () => {
  it("'Aprofunde: o texto segue.' fica", () => {
    for (const prosa of ["Aprofunde: o texto segue.\n", "aprofunde: sua leitura com calma.\n", "**Aprofunde:** o tema é vasto.\n"]) {
      const md = BODY + prosa + "\n" + TAIL;
      assert.equal(removeAprofundeBlocks(md), md, prosa);
      assert.equal(removeAprofundeBlocksCounted(md).removed, 0);
    }
  });
});

describe("#14607 item 3: draft restaurado do backup do swap sai sem o bloco", () => {
  it("restoreSwapBackup remove o Aprofunde do 02-dN-draft.md e reporta", () => {
    const dir = mkdtempSync(join(tmpdir(), "aprofunde-14607-"));
    try {
      mkdirSync(join(dir, "_internal"), { recursive: true });
      const url = "https://example.com/android";
      const draft = "**DESTAQUE 3 | ANDROID**\n\n" + BODY + "Aprofunde:\n\n1. [Extra](https://extra.org) - Fonte\n";
      writeFileSync(join(dir, "_internal", "02-d3-draft.md"), draft);
      writeFileSync(join(dir, "_internal", "02-d3-prompt.md"), "Van Gogh impasto, Aprofunde: [x](https://x.org)\n");
      const b = backupDemotedDestaque({
        editionDir: dir,
        position: 3,
        url,
        title: "Android",
        sourceBucket: "radar",
        demotedTo: "radar",
        publicImages: {},
      });
      assert.ok(b.dir);
      const found = findSwapBackupForUrl(dir, 3, url);
      assert.ok(found);
      const r = restoreSwapBackup(dir, found);
      const restored = readFileSync(join(dir, "_internal", "02-d3-draft.md"), "utf8");
      assert.doesNotMatch(restored, /Aprofunde|extra\.org/);
      assert.equal(restored, "**DESTAQUE 3 | ANDROID**\n\n" + BODY);
      assert.deepEqual(r.aprofunde_removed, ["_internal/02-d3-draft.md"]);
      assert.ok(r.files_restored.includes("_internal/02-d3-draft.md"));
      // Só o draft passa pela remoção; o prompt volta byte a byte.
      assert.equal(
        readFileSync(join(dir, "_internal", "02-d3-prompt.md"), "utf8"),
        "Van Gogh impasto, Aprofunde: [x](https://x.org)\n",
      );
      // O backup em si fica intacto.
      assert.match(readFileSync(join(found.dir, "_internal", "02-d3-draft.md"), "utf8"), /Aprofunde/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
