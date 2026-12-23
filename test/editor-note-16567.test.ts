import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, signEditorNote } from "../scripts/set-editor-note.ts";

const body = "**DESTAQUE 1 | NOTÍCIA**\n\nCorpo.\n";
function fixture(fn: (root: string, run: (...args: string[]) => { code: number; result: any; warnings: string[] }) => void) {
  const root = mkdtempSync(join(tmpdir(), "notes-16567-"));
  const log = console.log, error = console.error;
  try {
    const run = (...args: string[]) => {
      let output = "";
      const warnings: string[] = [];
      console.log = (text: string) => { output += text; };
      console.error = (text: string) => { warnings.push(text); };
      const code = main(["--notes-dir", join(root, "editor-notes"), ...args]);
      return { code, result: output ? JSON.parse(output) : null, warnings };
    };
    fn(root, run);
  } finally {
    console.log = log; console.error = error;
    rmSync(root, { recursive: true, force: true });
  }
}
function edition(root: string, date: string, text = body) {
  const dir = join(root, "editions", date);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), text);
  return dir;
}

test("nota guardada antes da Etapa 1 aparece no gate, uma vez, preservando BOM/CRLF", () => fixture((root, run) => {
  const file = join(root, "approved.md");
  writeFileSync(file, "Mudamos a política de privacidade.");
  assert.equal(run("--edition", "261224", "--text-file", file).code, 0);
  assert.equal(existsSync(join(root, "editions")), false);
  assert.equal(run("--list").result.notes[0].edition, "261224");
  const dir = edition(root, "261224", "\uFEFF" + body.replaceAll("\n", "\r\n"));
  const args = ["--edition-dir", dir, "--show"];
  assert.equal(run(...args).result.note, signEditorNote("Mudamos a política de privacidade."));
  const first = readFileSync(join(dir, "02-reviewed.md"), "utf8");
  assert.ok(first.startsWith("\uFEFF"));
  assert.ok(!/(?<!\r)\n/.test(first));
  run(...args);
  assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), first);
}));

test("nota ditada prevalece; remoção explícita não ressuscita nota guardada", () => fixture((root, run) => {
  run("--edition", "261224", "--text", "Antecipada.");
  const dir = edition(root, "261224");
  run("--edition-dir", dir, "--text", "Ditada agora.");
  assert.equal(run("--edition-dir", dir, "--show").result.note, signEditorNote("Ditada agora."));
  run("--edition-dir", dir, "--remove");
  assert.equal(run("--edition-dir", dir, "--show").result.note, null);
  run("--edition", "261224", "--text", "Nova aprovação.");
  assert.equal(run("--edition-dir", dir, "--show").result.note, signEditorNote("Nova aprovação."));
}));

test("edição anterior sem nota gera aviso na seguinte; usadas e futuras não", () => fixture((root, run) => {
  run("--edition", "261222", "--text", "Não saiu.");
  run("--edition", "261223", "--text", "Saiu.");
  run("--edition", "261226", "--text", "Futura.");
  edition(root, "261222");
  const used = edition(root, "261223");
  run("--edition-dir", used, "--show");
  const dir = edition(root, "261224");
  const shown = run("--edition-dir", dir, "--show");
  assert.deepEqual(shown.result.unused_notes.map((n: any) => n.edition), ["261222"]);
  assert.ok(shown.warnings.some((w) => w.includes("261222")));
  assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), body);
}));

test("valida data, modos e conteúdo antes de gravar", () => fixture((root, run) => {
  for (const date of ["261332", "260229", "../foo", "261231/.."])
    assert.equal(run("--edition", date, "--text", "Nota.").code, 2);
  assert.equal(run("--edition", "261224", "--text", "# Cabeçalho").code, 1);
  assert.equal(run("--list", "--text", "Nota.").code, 2);
  assert.equal(existsSync(join(root, "editor-notes")), false);
}));

test("show protege parágrafo manual da abertura antiga", () => fixture((root, run) => {
  run("--edition", "261224", "--text", "Nota aprovada.");
  const md = "Olá! Eu sou o [Pixel](https://example.com), editor desta newsletter.\n\nTexto manual.\n\n---\n\n" + body;
  const dir = edition(root, "261224", md);
  assert.equal(run("--edition-dir", dir, "--show").code, 1);
  assert.equal(readFileSync(join(dir, "02-reviewed.md"), "utf8"), md);
}));

test("notes-dir padrão resolve ao lado de editions", () => fixture((root, run) => {
  run("--edition", "261224", "--text", "Guardada.");
  const dir = edition(root, "261224");
  assert.equal(main(["--edition-dir", dir, "--show"]), 0);
  assert.ok(readFileSync(join(dir, "02-reviewed.md"), "utf8").includes("Guardada."));
}));

test("gate consulta nota antecipada antes de consumir aprovação com hash antigo", () => {
  const gate = readFileSync(new URL("../.claude/agents/orchestrator-stage-4-gate.md", import.meta.url), "utf8");
  const note = gate.indexOf("scripts/set-editor-note.ts --edition-dir {EDITION_DIR} --show");
  assert.ok(note >= 0 && note < gate.indexOf("scripts/lib/stage4-decision.ts"));
  assert.ok(gate.includes("unused_notes"));
  assert.ok(gate.includes("re-renderizar pela receita M"));
});
