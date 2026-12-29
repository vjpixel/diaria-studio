/**
 * Desfazer troca/reordenação de destaque (#17637), motivo da troca no gate 4
 * (#17684) e `--dry-run` que não pode gravar (#17698).
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { computeEditionManualEdits } from "../scripts/edition-manual-edits.ts";
import {
  parseReasonAnswers,
  reasonQuestion,
  readReasonRecords,
  recordReasons,
  withChangeReasons,
} from "../scripts/destaque-change-reason.ts";
import { groupChanges } from "../scripts/standing-correction-issues.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "destaque-17684-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const PAST = join(tmp, "past-editions.md");
writeFileSync(PAST, "# Edições publicadas\n");

const url = (id: string): string => `https://example.com/materia-${id}`;
const md = (ids: string[]): string =>
  ids
    .map((id, i) => `**DESTAQUE ${i + 1} | 🚀 IA**\n\n**[Título ${id}](${url(id)})**\n\nCorpo ${id}.\n\nPor que isso importa:\n\nMotivo ${id}.\n`)
    .join("\n---\n\n");

function makeEdition(): string {
  const dir = mkdtempSync(join(tmp, "ed-"));
  const internal = join(dir, "_internal");
  mkdirSync(internal);
  const highlights = ["a", "b", "c"].map((id, i) => ({
    rank: i + 1,
    score: 90 - i,
    url: url(id),
    article: { url: url(id), title: `Título ${id}` },
  }));
  const data = { highlights, radar: [{ url: url("r"), title: "Título r", score: 50 }], lancamento: [], use_melhor: [], video: [], runners_up: [] };
  const json = JSON.stringify(data, null, 2) + "\n";
  for (const f of ["01-approved.json", "01-approved-capped.json", "01-categorized.json"]) writeFileSync(join(internal, f), json);
  writeFileSync(join(internal, "02-draft.md"), md(["a", "b", "c"]));
  writeFileSync(join(dir, "02-reviewed.md"), md(["a", "b", "c"]));
  writeFileSync(join(dir, "03-social.md"), "# Social\n\n## d1\n\nTexto a.\n\n## d2\n\nTexto b.\n\n## d3\n\nTexto c.\n");
  for (const n of [1, 2, 3]) {
    writeFileSync(join(dir, `04-d${n}-2x1.jpg`), `arte-${n}`);
    writeFileSync(join(internal, `02-d${n}-prompt.md`), `prompt ${n}`);
  }
  return dir;
}

/** Todos os arquivos da edição (fora de `_forensic/`) → conteúdo. */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) {
        if (e.name !== "_forensic") walk(p);
      } else out[relative(dir, p)] = readFileSync(p, "utf8");
    }
  };
  walk(dir);
  return out;
}

function run(script: string, dir: string, args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", resolve(ROOT, "scripts", script), "--edition-dir", dir, ...args], {
    encoding: "utf8",
    cwd: ROOT,
  });
}
function ok(script: string, dir: string, args: string[]): string {
  const r = run(script, dir, args);
  assert.equal(r.status, 0, `${script} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const BASE = ["--edition", "261229", "--past-editions", PAST];
const reorder = (dir: string) => ok("reorder-destaques.ts", dir, ["--edition", "261229", "--new-order", "3,1,2"]);
const swapRadar = (dir: string) => ok("swap-destaque.ts", dir, [...BASE, "--promote", "radar:0", "--demote", "d1"]);
const swapExternal = (dir: string) =>
  ok("swap-destaques.ts", dir, [...BASE, "--d3-url", url("fora"), "--d3-title", "Título fora"]);
const highlightsOf = (dir: string, file = "01-approved.json") =>
  (JSON.parse(readFileSync(join(dir, "_internal", file), "utf8")) as { highlights: Array<{ rank: number; url: string }> })
    .highlights;

describe("--dry-run que não simula não grava (#17698)", () => {
  it("--restore, --finalize-titulo e swap-destaques --dry-run=1 recusam sem mudar arquivo", () => {
    const dir = makeEdition();
    swapRadar(dir);
    writeFileSync(
      join(dir, "_internal", "swap-destaque-titulo-pending.json"),
      JSON.stringify({ pending: [{ position: 1, provisional_title: "Título r" }] }),
    );
    const before = tree(dir);
    for (const [script, args] of [
      ["swap-destaque.ts", ["--restore", "d1", "--from", "x", "--dry-run"]],
      ["swap-destaque.ts", ["--finalize-titulo", "--dry-run"]],
      ["swap-destaque.ts", ["--finalize-titulo", "--dry-run=1"]],
      ["swap-destaques.ts", [...BASE, "--d3-url", url("fora"), "--d3-title", "Fora", "--dry-run=1"]],
      ["reorder-destaques.ts", ["--edition", "261229", "--new-order", "3,1,2", "--dry-run=1"]],
    ] as const) {
      const r = run(script, dir, [...args]);
      assert.equal(r.status, 2, `${script} ${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stderr, /#1(7300|7698)/);
      assert.deepEqual(tree(dir), before, `${script} ${args.join(" ")} gravou`);
    }
  });
});

describe("desfazer troca e reordenação (#17637)", () => {
  it("sequência da 261229: reorder, swap, desfazer o swap, swap por URL de fora; ranks 1,2,3 e volta ao início", () => {
    const dir = makeEdition();
    const start = tree(dir);
    reorder(dir);
    const reordered = tree(dir);
    const artMtime = statSync(join(dir, "04-d1-2x1.jpg")).mtimeMs;
    swapRadar(dir);
    // No lugar da restauração à mão do D2/D3 originais.
    const undo = JSON.parse(ok("undo-destaque-change.ts", dir, [])) as { status: string; op: string };
    assert.deepEqual([undo.status, undo.op], ["undone", "swap-destaque"]);
    assert.deepEqual(tree(dir), reordered);
    assert.ok(Math.abs(statSync(join(dir, "04-d1-2x1.jpg")).mtimeMs - artMtime) < 5, "mtime da arte preservado");
    swapExternal(dir);
    for (const f of ["01-approved.json", "01-approved-capped.json"]) {
      assert.deepEqual(highlightsOf(dir, f).map((h) => h.rank), [1, 2, 3], f);
      assert.deepEqual(highlightsOf(dir, f).map((h) => h.url), [url("c"), url("a"), url("fora")], f);
    }
    ok("undo-destaque-change.ts", dir, []);
    ok("undo-destaque-change.ts", dir, []);
    assert.deepEqual(tree(dir), start);
    assert.equal(run("undo-destaque-change.ts", dir, []).status, 1, "nada mais a desfazer");
  });

  it("edição manual depois da troca: para sem gravar; --force desfaz e guarda a versão atual", () => {
    const dir = makeEdition();
    const start = tree(dir);
    swapRadar(dir);
    const path = join(dir, "02-reviewed.md");
    const edited = readFileSync(path, "utf8").replace("Corpo b.", "Corpo b, do editor.");
    writeFileSync(path, edited);
    const before = tree(dir);
    const refused = run("undo-destaque-change.ts", dir, []);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /02-reviewed\.md/);
    assert.deepEqual(tree(dir), before);
    ok("undo-destaque-change.ts", dir, ["--dry-run", "--force"]);
    assert.deepEqual(tree(dir), before, "--dry-run não grava");
    const forced = JSON.parse(ok("undo-destaque-change.ts", dir, ["--force"])) as { saved_current_to: string };
    assert.equal(readFileSync(join(forced.saved_current_to, "02-reviewed.md"), "utf8"), edited);
    assert.deepEqual(tree(dir), start);
  });

  it("social emendado depois do swap não é desfeito, e o comando diz qual arquivo ficou", () => {
    const dir = makeEdition();
    swapRadar(dir);
    const social = join(dir, "03-social.md");
    const spliced = readFileSync(social, "utf8").replace("Texto a.", "Texto r.");
    writeFileSync(social, spliced);
    const r = run("undo-destaque-change.ts", dir, []);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual((JSON.parse(r.stdout) as { left_as_is: string[] }).left_as_is, ["03-social.md"]);
    assert.match(r.stderr, /NÃO são desfeitos.*03-social\.md/);
    assert.equal(readFileSync(social, "utf8"), spliced);
  });

  it("--dry-run da troca não cria registro", () => {
    const dir = makeEdition();
    ok("swap-destaque.ts", dir, [...BASE, "--promote", "radar:0", "--demote", "d1", "--dry-run"]);
    assert.equal(existsSync(join(dir, "_internal", "_forensic")), false);
  });
});

describe("motivo da troca no gate 4 (#17684)", () => {
  it("sem mudança não há pergunta nem arquivo", () => {
    const dir = makeEdition();
    assert.equal(reasonQuestion(dir), "");
    assert.deepEqual(recordReasons(dir), []);
    assert.equal(existsSync(join(dir, "_internal", "destaque-change-reasons.json")), false);
  });

  it("troca feita direto no arquivo: detecta, pergunta uma vez e sem resposta grava não lido", () => {
    const dir = makeEdition();
    writeFileSync(join(dir, "02-reviewed.md"), md(["r", "c", "b"]));
    const q = reasonQuestion(dir);
    assert.match(q, /D1 trocado: "Título a" → "Título r"/);
    assert.match(q, /reordenado/);
    assert.equal(q.match(/❓/g)?.length, 1);
    const records = recordReasons(dir)!;
    assert.deepEqual(records.map((r) => r.reason), records.map(() => "nao_lido"));
    const swap = records.find((r) => r.kind === "swap")!;
    assert.deepEqual(swap.out, { url: url("a"), title: "Título a", position: 1, score: 90, rank: 1 });
    assert.deepEqual(swap.in, { url: url("r"), title: "Título r", position: 1, score: 50, rank: null });
    assert.equal(reasonQuestion(dir), "", "não pergunta de novo");
  });

  it("resposta vale para todas; uma 2ª gravação sem resposta preserva; entra nos exemplos da issue fixa", () => {
    const dir = makeEdition();
    swapRadar(dir);
    // O placeholder do swap não tem título em link: simula o writer-destaque.
    writeFileSync(join(dir, "02-reviewed.md"), md(["r", "b", "c"]));
    ok("destaque-change-reason.ts", dir, ["--record", "--answers", "repetido"]);
    ok("destaque-change-reason.ts", dir, ["--record"]);
    assert.deepEqual(readReasonRecords(dir).map((r) => r.reason), ["repetido"]);
    const measured = withChangeReasons(computeEditionManualEdits(dir, "261229"), dir);
    assert.match(groupChanges(measured, "destaque")![0], /motivo: já cobrimos ou está repetido/);
  });

  it("texto livre, resposta por índice e código inválido", () => {
    const dir = makeEdition();
    writeFileSync(join(dir, "02-reviewed.md"), md(["r", "s", "c"]));
    const text = join(dir, "_internal", "motivo.txt");
    writeFileSync(text, "editor quer pauta local\n");
    ok("destaque-change-reason.ts", dir, ["--record", "--answers", "2=outro", "--text-file", text]);
    assert.deepEqual(
      readReasonRecords(dir).map((r) => [r.reason, r.reason_text]),
      [["nao_lido", undefined], ["outro", "editor quer pauta local"]],
    );
    assert.equal(run("destaque-change-reason.ts", dir, ["--record", "--answers", "talvez"]).status, 2);
    assert.throws(() => parseReasonAnswers("3=fraca", 2), /fora de 1\.\.2/);
  });
});

describe("--dry-run=1 recusado nos demais scripts de destaque (#17698)", () => {
  const cli = (script: string, args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", resolve(ROOT, "scripts", script), ...args], { encoding: "utf8", cwd: ROOT });

  function assertRefused(script: string, dir: string, args: string[]): void {
    const before = tree(dir);
    const r = cli(script, args);
    assert.deepEqual(tree(dir), before, `${script} gravou: ${r.stderr}`);
    assert.equal(r.status, 2, `${script}: ${r.stderr}`);
    assert.match(r.stderr, /--dry-run recusado/);
  }

  it("promote-to-destaque", () => {
    const dir = makeEdition();
    const path = join(dir, "_internal", "01-approved.json");
    const data = JSON.parse(readFileSync(path, "utf8")) as { highlights: unknown[] };
    data.highlights.pop(); // promover só vale em edição com 2 destaques
    writeFileSync(path, JSON.stringify(data, null, 2) + "\n");
    writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify(data, null, 2) + "\n");
    writeFileSync(join(dir, "02-reviewed.md"), md(["a", "b"]));
    assertRefused("promote-to-destaque.ts", dir, ["--edition-dir", dir, "--url", url("r"), "--position", "3", "--dry-run=1"]);
  });

  it("reserve-destaque", () => {
    const root = mkdtempSync(join(tmp, "editions-"));
    const from = join(root, "261229");
    mkdirSync(root, { recursive: true });
    cpSync(makeEdition(), from, { recursive: true });
    assertRefused("reserve-destaque.ts", root, [
      "--from", "261229", "--dest", "d1", "--to", "261230", "--position", "1", "--editions-root", root, "--dry-run=1",
    ]);
  });

  it("swap-destaque-link", () => {
    const dir = makeEdition();
    assertRefused("swap-destaque-link.ts", dir, [
      "--edition", "261229", "--edition-dir", dir, "--destaque", "d1", "--url", url("novo"), "--skip-verify", "--dry-run=1",
    ]);
  });
});
