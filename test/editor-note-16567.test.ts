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

// Layout vigente (#2463): data/editions/{AAMM}/{AAMMDD}, sem --notes-dir.
function nested(root: string, date: string, text = body) {
  const dir = join(root, "editions", date.slice(0, 4), date);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "02-reviewed.md"), text);
  return dir;
}
function bare(...args: string[]) {
  let output = "";
  const warnings: string[] = [];
  console.log = (text: string) => { output += text; };
  console.error = (text: string) => { warnings.push(text); };
  const code = main(args);
  return { code, result: output ? JSON.parse(output) : null, warnings };
}

test("layout aninhado: --show acha a nota em data/editor-notes sem --notes-dir", () => fixture((root, run) => {
  run("--edition", "261224", "--text", "Guardada.");
  const dir = nested(root, "261224");
  const shown = bare("--edition-dir", dir, "--show");
  assert.equal(shown.result.note, signEditorNote("Guardada."));
  assert.equal(shown.result.applied, true);
  assert.equal(bare("--edition-dir", dir, "--show").result.applied, false);
  bare("--edition-dir", dir, "--remove");
  assert.ok(existsSync(join(root, "editor-notes", "261224.dismissed")));
}));

test("layout aninhado: virada de mês acha a edição anterior que usou a nota", () => fixture((root, run) => {
  run("--edition", "261130", "--text", "Saiu.");
  run("--edition", "261129", "--text", "Não saiu.");
  bare("--edition-dir", nested(root, "261130"), "--show");
  const shown = bare("--edition-dir", nested(root, "261201"), "--show");
  assert.deepEqual(shown.result.unused_notes.map((n: any) => n.edition), ["261129"]);
}));

test("aviso de nota não usada ignora descartada, substituída e fora da janela", () => fixture((root, run) => {
  run("--edition", "261210", "--text", "Velha.");
  run("--edition", "261222", "--text", "Removida.");
  run("--edition", "261223", "--text", "Trocada.");
  const removed = edition(root, "261222");
  run("--edition-dir", removed, "--show");
  run("--edition-dir", removed, "--remove");
  run("--edition-dir", edition(root, "261223"), "--text", "Ditada.");
  assert.equal(run("--edition-dir", edition(root, "261224"), "--show").result.unused_notes, undefined);
}));

test("show recusado ainda imprime o JSON e o parágrafo em risco", () => fixture((root, run) => {
  run("--edition", "261222", "--text", "Não saiu.");
  run("--edition", "261224", "--text", "Nota aprovada.");
  const md = "Olá! Eu sou o [Pixel](https://example.com), editor desta newsletter.\n\nTexto manual.\n\n---\n\n" + body;
  const shown = run("--edition-dir", edition(root, "261224", md), "--show");
  assert.equal(shown.code, 1);
  assert.equal(shown.result.applied, false);
  assert.ok(shown.result.old_opening.includes("Texto manual."));
  assert.equal(shown.result.unused_notes.length, 1);
  assert.ok(shown.warnings.some((w) => w.includes("Texto manual.")));
}));

test("--edition sobre nota guardada devolve o texto anterior e avisa nota longa", () => fixture((_root, run) => {
  run("--edition", "261224", "--text", "Primeira.");
  const second = run("--edition", "261224", "--text", "x".repeat(450));
  assert.equal(second.result.action, "replaced");
  assert.equal(second.result.previous, signEditorNote("Primeira."));
  assert.ok(second.warnings.some((w) => w.includes("caracteres")));
}));

test("nota aplicada e apagada à mão não volta nem vira não usada; --edition reabre", () => fixture((root, run) => {
  run("--edition", "261223", "--text", "Aplicada.");
  const dir = edition(root, "261223");
  const reviewed = join(dir, "02-reviewed.md");
  assert.equal(run("--edition-dir", dir, "--show").result.applied, true);
  writeFileSync(reviewed, body);
  const again = run("--edition-dir", dir, "--show");
  assert.equal(again.result.applied, false);
  assert.equal(readFileSync(reviewed, "utf8"), body);
  assert.ok(again.warnings.some((w) => w.includes("Aplicada.")));
  assert.equal(run("--edition-dir", edition(root, "261224"), "--show").result.unused_notes, undefined);
  run("--edition", "261223", "--text", "Aplicada.");
  assert.equal(existsSync(join(root, "editor-notes", "261223.dismissed")), false);
  assert.equal(run("--edition-dir", dir, "--show").result.applied, true);
}));

test("nota ajustada à mão depois de aplicada não vira não usada nem gera aviso", () => fixture((root, run) => {
  run("--edition", "261223", "--text", "Original.");
  const dir = edition(root, "261223");
  const reviewed = join(dir, "02-reviewed.md");
  run("--edition-dir", dir, "--show");
  writeFileSync(reviewed, readFileSync(reviewed, "utf8").replace("Original.", "Ajustada."));
  const again = run("--edition-dir", dir, "--show");
  assert.equal(again.result.stored_differs, undefined);
  assert.equal(run("--edition-dir", edition(root, "261224"), "--show").result.unused_notes, undefined);
}));

test("show avisa quando a nota guardada difere da que está na edição", () => fixture((root, run) => {
  const dir = edition(root, "261224");
  run("--edition", "261224", "--text", "Antiga.");
  run("--edition-dir", dir, "--show");
  run("--edition", "261224", "--text", "Nova.");
  const shown = run("--edition-dir", dir, "--show");
  assert.equal(shown.result.stored_differs, true);
  assert.equal(shown.result.note, signEditorNote("Antiga."));
  assert.ok(shown.warnings.some((w) => w.includes("difere")));
}));

test("--no-gates roda o --show antes do pré-render", () => {
  const stage = readFileSync(new URL("../.claude/agents/orchestrator-stage-4.md", import.meta.url), "utf8");
  const note = stage.indexOf("scripts/set-editor-note.ts --edition-dir {EDITION_DIR} --show");
  assert.ok(note >= 0 && note < stage.indexOf("sync-intro-count.ts"));
});
