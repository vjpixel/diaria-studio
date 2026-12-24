import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, signEditorNote } from "../scripts/set-editor-note.ts";

const body = "**DESTAQUE 1 | NOTÍCIA**\n\nCorpo.\n";

function fixture(fn: (dir: string, reviewed: string, run: (...args: string[]) => { result: any; warnings: string[] }) => void) {
  const root = mkdtempSync(join(tmpdir(), "notes-16671-"));
  const log = console.log, error = console.error;
  try {
    const dir = join(root, "editions", "261224");
    mkdirSync(dir, { recursive: true });
    const reviewed = join(dir, "02-reviewed.md");
    writeFileSync(reviewed, body);
    const run = (...args: string[]) => {
      let output = "";
      const warnings: string[] = [];
      console.log = (text: string) => { output += text; };
      console.error = (text: string) => { warnings.push(text); };
      assert.equal(main(["--notes-dir", join(root, "editor-notes"), ...args]), 0);
      return { result: JSON.parse(output), warnings };
    };
    fn(dir, reviewed, run);
  } finally {
    console.log = log; console.error = error;
    rmSync(root, { recursive: true, force: true });
  }
}

test("#16671: reviewed regenerado informa a nota dispensada em todo --show, sem reaplicar", () => fixture((dir, reviewed, run) => {
  run("--edition", "261224", "--text", "Aprovada.");
  const show = () => run("--edition-dir", dir, "--show");
  const applied = show();
  assert.equal(applied.result.applied, true);
  assert.equal(applied.result.stored_dismissed, undefined);
  writeFileSync(reviewed, body); // Etapa 2 refeita
  for (let i = 0; i < 2; i++) {
    const again = show();
    assert.equal(again.result.stored_dismissed, true);
    assert.equal(again.result.stored_note, signEditorNote("Aprovada."));
    assert.ok(again.warnings.some((w) => w.includes("regenerado") && w.includes("Aprovada.")));
    assert.equal(readFileSync(reviewed, "utf8"), body);
  }
  // Regravada com o sim do editor: o aviso some.
  run("--edition-dir", dir, "--text", "Aprovada.");
  assert.equal(show().result.stored_dismissed, undefined);
}));

test("#16671: o §4d do gate manda mostrar a nota guardada que difere ou foi dispensada", () => {
  const gate = readFileSync(new URL("../.claude/agents/orchestrator-stage-4-gate.md", import.meta.url), "utf8");
  const line = gate.split("\n").find((l) => l.includes("set-editor-note.ts --edition-dir {EDITION_DIR} --show")) ?? "";
  for (const term of ["`stored_differs`", "`stored_dismissed`", "`stored_note`", "oferecer regravar"])
    assert.ok(line.includes(term), `§4d não cita ${term}`);
});

test("#16671: nota ditada na hora não marca a guardada como dispensada a mostrar", () => fixture((dir, _reviewed, run) => {
  run("--edition", "261224", "--text", "Antecipada.");
  run("--edition-dir", dir, "--text", "Ditada.");
  assert.equal(run("--edition-dir", dir, "--show").result.stored_dismissed, undefined);
}));
