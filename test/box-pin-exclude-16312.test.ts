/**
 * test/box-pin-exclude-16312.test.ts
 *
 * #16312: `exclude_files` de um pin vale mesmo quando a caixa dele não sai.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  parseScheduledPins,
  resolveBoxesForEdition,
  type SlotNumber,
} from "../scripts/select-boxes-by-clicks.ts";

describe("#16312 exclude_files vale mesmo quando a caixa do pin não sai", () => {
  function run(header: string, slot: 1 | 2, destaqueCount: number) {
    const root = mkdtempSync(join(tmpdir(), "box-16312-"));
    const editionsDir = join(root, "editions");
    const snippetsDir = join(root, "snippets");
    mkdirSync(editionsDir, { recursive: true });
    mkdirSync(snippetsDir, { recursive: true });
    for (const [file, h] of [["oferta.md", header], ["aula.md", ""]]) {
      writeFileSync(join(snippetsDir, file), `<!--\nnome: ${file}\n${h}-->\n**📚 ${file}**\n\n[Link](https://x.com/${file})\n`);
    }
    try {
      return resolveBoxesForEdition({
        aammdd: "270104",
        boxesCfg: { slot0: null, slot1: "aula.md", slot2: null },
        autoCfg: {
          enabled: true,
          pinnedSlots: new Set<SlotNumber>(),
          recentWindow: 3,
          priorWindow: 3,
          lastN: 20,
          scheduledPins: parseScheduledPins([
            { slot, file: "oferta.md", from: "2027-01-04", until: "2027-01-04", exclude_files: ["aula.md"] },
          ]),
        },
        editionsDir,
        snippetsDir,
        postsDir: join(root, "posts"),
        kitBroadcastsDir: join(root, "kit"),
        destaqueCount,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("caixa do pin vencida", () => {
    assert.notEqual(run("expires: 2026-12-31\n", 1, 3).effective.slot1, "aula.md");
  });

  it("slot 2 inativo (edição com 2 destaques)", () => {
    assert.notEqual(run("", 2, 2).effective.slot1, "aula.md");
  });
});
