/**
 * #14599 (resíduo do Stage 4): `scripts/stage-4-local-run.ts` roda no mesmo
 * processo os blocos locais e determinísticos que o playbook pedia como vários
 * `npx tsx` (invariantes + snapshot do §4b; d1-previews + captura do §4c.1b/c).
 * Equivalência: o bloco in-process produz o mesmo resultado e os mesmos
 * arquivos que o mesmo bloco por processo filho (`--spawn`) e que a sequência
 * avulsa que o playbook usava.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fatalAsExit2, runCliInProcess } from "../scripts/lib/cli-in-process.ts";
import { inProcessStepExec, spawnStepExec, type ExecFn } from "../scripts/lib/cli-step-exec.ts";
import {
  editionsDirArgs,
  loadMains,
  runBlock,
  runCli,
  runD1PreviewsBlock,
  runInvariantsBlock,
  type LocalRunResult,
} from "../scripts/stage-4-local-run.ts";

const REPO = resolve(import.meta.dirname, "..");
const TSX = import.meta.resolve("tsx");

function tmp(t: { after: (fn: () => void) => void }, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Troca o diretório temporário pelo token nas 3 grafias (crua, escapada de JSON, com `/`). */
function scrub(text: string, root: string): string {
  return text
    .replaceAll(JSON.stringify(root).slice(1, -1), "<ROOT>")
    .replaceAll(root, "<ROOT>")
    .replaceAll(root.replaceAll("\\", "/"), "<ROOT>");
}

function normalizeResult(r: LocalRunResult, root: string): string {
  return scrub(JSON.stringify(r, null, 1), root).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ISO>");
}

function readTree(dir: string, root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    if (!existsSync(d)) return;
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(dir.length).replaceAll("\\", "/")] = scrub(readFileSync(p, "utf8"), root).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<ISO>");
    }
  };
  walk(dir);
  return out;
}

const D1_BODY = "A OpenAI anunciou um modelo novo que reduz pela metade o custo por consulta em tarefas de código.";
function reviewedMd(d1Body: string): string {
  return [
    "DESTAQUE 1 | PRODUTO",
    "Modelo novo corta custo pela metade",
    "https://example.com/d1",
    "",
    d1Body,
    "",
    "Por que isso importa:",
    "Impacto.",
    "",
    "---",
    "",
    "DESTAQUE 2 | REGULACAO",
    "Outro título",
    "https://example.com/d2",
    "",
    "Corpo do D2.",
    "",
    "Por que isso importa:",
    "Impacto 2.",
  ].join("\n");
}

/** Cria `{root}/2612/261215` (layout aninhado) e devolve o dir da edição. */
function makeEdition(root: string, md?: string): string {
  const dir = join(root, "2612", "261215");
  mkdirSync(join(dir, "_internal"), { recursive: true });
  if (md !== undefined) writeFileSync(join(dir, "02-reviewed.md"), md);
  return dir;
}

async function inProc(block: "invariants" | "d1-previews"): Promise<ExecFn> {
  return inProcessStepExec(REPO, await loadMains(block));
}

// --- d1-previews ----------------------------------------------------------

for (const [label, body, emptyMeta] of [
  ["com prosa", D1_BODY, false],
  ["sem prosa aproveitável (sugestão vazia é valor legítimo)", "[só um link](https://example.com/x)", true],
] as const) {
  test(`d1-previews ${label}: in-process == spawn == sequência avulsa do playbook (#14599)`, async (t) => {
    const rootA = tmp(t, "s4l-d1-spawn-");
    const rootB = tmp(t, "s4l-d1-inproc-");
    const rootC = tmp(t, "s4l-d1-avulso-");
    const [a, b, c] = [rootA, rootB, rootC].map((r) => makeEdition(r, reviewedMd(body)));

    const viaSpawn = runD1PreviewsBlock(a, "261215", spawnStepExec(REPO));
    const viaInProc = runD1PreviewsBlock(b, "261215", await inProc("d1-previews"));
    assert.equal(viaSpawn.code, 0, viaSpawn.error ?? JSON.stringify(viaSpawn.steps));
    assert.equal(normalizeResult(viaInProc, rootB), normalizeResult(viaSpawn, rootA));
    assert.equal(viaInProc.meta_description_suggestion === "", emptyMeta);

    // Sequência avulsa do playbook (3 comandos, valores em dois argumentos).
    const spawn = spawnStepExec(REPO);
    const prev = spawn("scripts/stage4-d1-previews.ts", ["--edition-dir", c, "--edition", "261215"]);
    assert.equal(prev.code, 0, prev.stderr);
    const j = JSON.parse(prev.stdout);
    assert.equal(spawn("scripts/lib/stage4-capture-state.ts", ["--edition-dir", c, "--whatsapp-url", j.whatsapp_url]).code, 0);
    assert.equal(spawn("scripts/lib/stage4-capture-state.ts", ["--edition-dir", c, "--meta-description-suggestion", j.meta_description_suggestion]).code, 0);

    const stateOf = (dir: string, root: string) => readTree(join(dir, "_internal"), root)["/stage4-capture-state.json"];
    assert.ok(stateOf(b, rootB), "estado gravado no in-process");
    assert.equal(stateOf(b, rootB), stateOf(a, rootA));
    assert.equal(stateOf(b, rootB), stateOf(c, rootC));
    const state = JSON.parse(readFileSync(join(b, "_internal", "stage4-capture-state.json"), "utf8"));
    assert.equal(state.whatsappUrl, viaInProc.whatsapp_url);
    assert.equal(state.metaDescriptionSuggestion, viaInProc.meta_description_suggestion); // "" não vira null
  });
}

test("d1-previews: 02-reviewed.md ausente ou sem DESTAQUE 1 = code 1, nada gravado, igual ao spawn (#14599)", async (t) => {
  for (const md of [undefined, "texto sem destaque"]) {
    const rootA = tmp(t, "s4l-d1-fail-spawn-");
    const rootB = tmp(t, "s4l-d1-fail-inproc-");
    const a = makeEdition(rootA, md);
    const b = makeEdition(rootB, md);
    const viaSpawn = runD1PreviewsBlock(a, "261215", spawnStepExec(REPO));
    const viaInProc = runD1PreviewsBlock(b, "261215", await inProc("d1-previews"));
    assert.equal(viaInProc.code, 1);
    assert.equal(normalizeResult(viaInProc, rootB), normalizeResult(viaSpawn, rootA));
    assert.equal(viaInProc.steps.length, 1, "sem valor, não grava o estado");
    assert.equal(existsSync(join(b, "_internal", "stage4-capture-state.json")), false);
  }
});

test("d1-previews: preserva o campo já capturado e atualiza capturedAt (upsert, #5414) (#14599)", async (t) => {
  const root = tmp(t, "s4l-d1-upsert-");
  const dir = makeEdition(root, reviewedMd(D1_BODY));
  writeFileSync(join(dir, "_internal", "stage4-capture-state.json"), JSON.stringify({ whatsappUrl: "velha", metaDescriptionSuggestion: "velha", capturedAt: "2020-01-01T00:00:00.000Z" }));
  const r = runD1PreviewsBlock(dir, "261215", await inProc("d1-previews"));
  assert.equal(r.code, 0);
  const state = JSON.parse(readFileSync(join(dir, "_internal", "stage4-capture-state.json"), "utf8"));
  assert.equal(state.whatsappUrl, r.whatsapp_url);
  assert.notEqual(state.capturedAt, "2020-01-01T00:00:00.000Z");
});

test("d1-previews: falha ao gravar o estado = code 1, valor segue no JSON e nada é dado por persistido (#14599)", () => {
  const exec: ExecFn = (script) => {
    if (script === "scripts/stage4-d1-previews.ts") {
      return { code: 0, stdout: JSON.stringify({ edition: "261215", d1_title: "T", whatsapp_url: "https://w", meta_description_suggestion: "" }) + "\n", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "boom" };
  };
  const r = runD1PreviewsBlock("/x/261215", "261215", exec);
  assert.equal(r.code, 1);
  assert.equal(r.whatsapp_url, "https://w");
  assert.match(r.error ?? "", /NÃO foi persistido/);
  assert.equal(r.steps.length, 2, "para na 1ª gravação que falha");
});

test("d1-previews: exit fora do contrato do previews ou JSON incompleto = code 2 (#14599)", () => {
  const bad: ExecFn = () => ({ code: 3, stdout: "", stderr: "x" });
  assert.equal(runD1PreviewsBlock("/x/261215", "261215", bad).code, 2);
  const noJson: ExecFn = () => ({ code: 0, stdout: "não é json\n", stderr: "" });
  const r = runD1PreviewsBlock("/x/261215", "261215", noJson);
  assert.equal(r.code, 2);
  assert.match(r.error ?? "", /sem o JSON esperado/);
});

// --- invariants -----------------------------------------------------------

test("invariants: edição vazia (violations error) in-process == spawn, COM snapshot (paridade com a sequência avulsa, #14599)", async (t) => {
  const rootA = tmp(t, "s4l-inv-spawn-");
  const rootB = tmp(t, "s4l-inv-inproc-");
  const a = makeEdition(rootA);
  const b = makeEdition(rootB);
  const viaSpawn = runInvariantsBlock(a, "261215", spawnStepExec(REPO), REPO);
  const viaInProc = runInvariantsBlock(b, "261215", await inProc("invariants"), REPO);
  assert.equal(viaSpawn.code, 1, viaSpawn.error ?? viaSpawn.steps[0]?.stderr);
  assert.equal(viaInProc.code, 1);
  assert.deepEqual(viaInProc.steps.map((s) => s.id), ["check-invariants", "snapshot-stage4"], "exit 1 também grava o snapshot (errors interativos se resolvem no gate)");
  assert.ok(viaInProc.steps[0].json, "stdout do check-invariants parseado");
  assert.equal(normalizeResult(viaInProc, rootB), normalizeResult(viaSpawn, rootA));
});

test("invariants: exit 0 segue para o snapshot com --editions-dir fora do repo; falha do snapshot só avisa (#14599)", () => {
  const calls: string[][] = [];
  const mk = (snapCode: number): ExecFn => (script, args) => {
    calls.push([script, ...args]);
    if (script === "scripts/check-invariants.ts") return { code: 0, stdout: '{"passed":true,"violations":[]}\n', stderr: "" };
    return { code: snapCode, stdout: "", stderr: snapCode ? "snapshot falhou" : "" };
  };
  const logged: string[] = [];
  const ok = runInvariantsBlock("/tmp/ed/2612/261215", "261215", mk(0), REPO);
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.steps.map((s) => s.id), ["check-invariants", "snapshot-stage4"]);
  assert.deepEqual(calls[0], ["scripts/check-invariants.ts", "--stage", "4", "--edition-dir", "/tmp/ed/2612/261215/"]);
  assert.deepEqual(calls[1].slice(0, 4), ["scripts/derive-editor-requests.ts", "snapshot-stage4", "--edition", "261215"]);
  assert.equal(calls[1][4], "--editions-dir");

  const warned = runInvariantsBlock("/tmp/ed/2612/261215", "261215", mk(2), REPO, (m) => logged.push(m));
  assert.equal(warned.code, 0, "snapshot nunca bloqueia");
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0], /snapshot-stage4 saiu 2: snapshot falhou/);
  assert.equal(logged.length, 1, "falha do snapshot também vai ao run-log (warn)");
  assert.match(logged[0], /snapshot-stage4 saiu 2/);
});

test("invariants: exit 1 com JSON de violations ainda grava o snapshot e segue code 1 (#14599)", () => {
  const calls: string[] = [];
  const exec: ExecFn = (script) => {
    calls.push(script);
    if (script === "scripts/check-invariants.ts") return { code: 1, stdout: '{"passed":false,"violations":[{"rule":"source-not-read","severity":"error"}]}\n', stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const r = runInvariantsBlock("/tmp/ed/2612/261215", "261215", exec, REPO);
  assert.equal(r.code, 1);
  assert.deepEqual(calls, ["scripts/check-invariants.ts", "scripts/derive-editor-requests.ts"]);
});

test("invariants: exit 1 sem JSON de violations (crash/saída truncada) = code 2, sem snapshot (#14599)", () => {
  const calls: string[] = [];
  const exec: ExecFn = (script) => {
    calls.push(script);
    return { code: 1, stdout: "", stderr: "Error: boom\n    at stack" };
  };
  const r = runInvariantsBlock("/tmp/ed/2612/261215", "261215", exec, REPO);
  assert.equal(r.code, 2);
  assert.deepEqual(calls, ["scripts/check-invariants.ts"]);
});

test("invariants: exit 0 só vale com passed:true (#14599)", () => {
  const exec: ExecFn = () => ({ code: 0, stdout: '{"passed":false,"violations":[]}\n', stderr: "" });
  assert.equal(runInvariantsBlock("/tmp/ed/2612/261215", "261215", exec, REPO).code, 2);
});

test("crash do main: in-process e spawn devolvem o mesmo code (2) com Fatal no stderr (#14599)", (t) => {
  const boom = (): void => {
    throw new Error("boom");
  };
  const inProc = runCliInProcess(() => fatalAsExit2(boom)());
  assert.equal(inProc.code, 2);
  assert.match(inProc.stderr, /Fatal:/);
  // sem o wrapper, a exceção cairia em exit 1 ("violations" para o playbook)
  assert.equal(runCliInProcess(boom).code, 1);
  // exit explícito do main passa intacto pelo wrapper
  assert.equal(runCliInProcess(() => fatalAsExit2(() => process.exit(1))()).code, 1);
});

test("crash REAL do check-invariants: in-process (loadMains) e spawn devolvem code 2 com Fatal (#14599)", async (t) => {
  // 02-reviewed.md como DIRETÓRIO faz o readFileSync de uma regra estourar EISDIR:
  // crash de verdade do check-invariants, não um script sintético.
  const rootA = tmp(t, "s4l-realcrash-spawn-");
  const rootB = tmp(t, "s4l-realcrash-inproc-");
  const dirs = [rootA, rootB].map((r) => {
    const d = makeEdition(r);
    mkdirSync(join(d, "02-reviewed.md"));
    return d;
  });
  const args = (d: string): string[] => ["--stage", "4", "--edition-dir", d];
  const spawned = spawnStepExec(REPO)("scripts/check-invariants.ts", args(dirs[0]));
  const inProcessed = (await inProc("invariants"))("scripts/check-invariants.ts", args(dirs[1]));
  assert.equal(spawned.code, 2, "spawn: o isMainModule do check-invariants converte o crash em exit 2");
  assert.equal(inProcessed.code, spawned.code);
  assert.match(spawned.stderr, /Fatal:/);
  assert.match(inProcessed.stderr, /Fatal:/);
  assert.match(spawned.stderr, /EISDIR/);
  assert.match(inProcessed.stderr, /EISDIR/);
  assert.equal(runInvariantsBlock(dirs[1], "261215", await inProc("invariants"), REPO).code, 2, "o bloco trata o crash como code 2, sem snapshot");
});

test("loadMains(invariants): o main do check-invariants entra embrulhado (crash = 2), o derive não (#14599)", async () => {
  const mains = await loadMains("invariants");
  const inv = await import("../scripts/check-invariants.ts");
  const derive = await import("../scripts/derive-editor-requests.ts");
  assert.notEqual(mains["scripts/check-invariants.ts"], inv.main);
  assert.equal(mains["scripts/derive-editor-requests.ts"], derive.main);
});

test("invariants: exit fora do contrato (2) = code 2 e sem snapshot (#14599)", () => {
  const calls: string[] = [];
  const exec: ExecFn = (script) => {
    calls.push(script);
    return { code: 2, stdout: "", stderr: "uso" };
  };
  const r = runInvariantsBlock("/tmp/ed/2612/261215", "261215", exec, REPO);
  assert.equal(r.code, 2);
  assert.deepEqual(calls, ["scripts/check-invariants.ts"]);
});

test("snapshot-stage4: in-process == spawn, criado e depois imutável (#7964, #14599)", async (t) => {
  const rootA = tmp(t, "s4l-snap-spawn-");
  const rootB = tmp(t, "s4l-snap-inproc-");
  const dirs = [rootA, rootB].map((r) => {
    const d = makeEdition(r);
    writeFileSync(join(d, "_internal", "newsletter-final.html"), "<html>v1</html>");
    writeFileSync(join(d, "_internal", "social-preview.html"), "<html>social v1</html>");
    return d;
  });
  const execs: ExecFn[] = [spawnStepExec(REPO), await inProc("invariants")];
  const roots = [rootA, rootB];
  for (const round of [1, 2]) {
    const outs = dirs.map((d, i) => execs[i]("scripts/derive-editor-requests.ts", ["snapshot-stage4", "--edition", "261215", ...editionsDirArgs(d, REPO)]));
    assert.equal(outs[0].code, 0, outs[0].stderr);
    assert.equal(outs[1].code, outs[0].code);
    assert.equal(scrub(outs[1].stdout, rootB), scrub(outs[0].stdout, rootA), `stdout da rodada ${round}`);
    assert.equal(scrub(outs[1].stderr, rootB), scrub(outs[0].stderr, rootA), `stderr da rodada ${round}`);
    assert.deepEqual(readTree(dirs[1], roots[1]), readTree(dirs[0], roots[0]), `arquivos depois da rodada ${round}`);
    // muda o HTML entre as rodadas: a 2ª não pode regravar o snapshot
    for (const d of dirs) writeFileSync(join(d, "_internal", "newsletter-final.html"), "<html>v2</html>");
  }
  assert.match(outsText(dirs[1]), /v1/, "o snapshot da 1ª rodada sobrevive à 2ª");
  assert.doesNotMatch(outsText(dirs[1]), /v2/);
});

function outsText(dir: string): string {
  const snaps = readTree(dir, dir);
  return Object.entries(snaps).filter(([k]) => k.includes("stage4-pre-render") && k.endsWith("newsletter-final.html")).map(([, v]) => v).join("\n");
}

// --- roteamento e CLI -----------------------------------------------------

test("editionsDirArgs: o data/editions do repo não leva flag; outro layout leva (#14599)", () => {
  assert.deepEqual(editionsDirArgs(join(REPO, "data", "editions", "2612", "261215"), REPO), []);
  const root = join(tmpdir(), "x-editions");
  assert.deepEqual(editionsDirArgs(join(root, "2612", "261215"), REPO), ["--editions-dir", root]);
  assert.deepEqual(editionsDirArgs(join(root, "261215"), REPO), ["--editions-dir", root]); // layout plano
});

test("runCli: argumentos inválidos = code 2 com a mensagem de uso (#14599)", async (t) => {
  const root = tmp(t, "s4l-cli-");
  const dir = makeEdition(root, reviewedMd(D1_BODY));
  assert.equal((await runCli([])).code, 2);
  assert.match((await runCli(["--block", "d1-previews"])).error ?? "", /Uso:/);
  assert.match((await runCli(["--block", "outro", "--edition-dir", dir])).error ?? "", /desconhecido/);
  assert.match((await runCli(["--block", "d1-previews", "--edition-dir", join(root, "nao-existe")])).error ?? "", /não existe/);
  assert.match((await runCli(["--block", "d1-previews", "--edition-dir", dir, "--edition", "abc"])).error ?? "", /diverge/);
  const other = await runCli(["--block", "invariants", "--edition-dir", dir, "--edition", "261216"], { exec: () => { throw new Error("não deveria executar"); } });
  assert.equal(other.code, 2);
  assert.match(other.error ?? "", /diverge do nome da pasta/);
  // pasta com nome que não é AAMMDD e sem --edition: continua inválida
  const bad = join(root, "2612", "abc");
  mkdirSync(bad, { recursive: true });
  assert.match((await runCli(["--block", "d1-previews", "--edition-dir", bad])).error ?? "", /inválida/);
});

test("CLI do runner: processo real imprime o JSON e sai com o code do bloco (#14599)", (t) => {
  const root = tmp(t, "s4l-proc-");
  const dir = makeEdition(root, reviewedMd(D1_BODY));
  const r = spawnSync(process.execPath, ["--import", TSX, join(REPO, "scripts", "stage-4-local-run.ts"), "--block", "d1-previews", "--edition-dir", dir, "--edition", "261215"], { cwd: REPO, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as LocalRunResult;
  assert.equal(out.code, 0);
  assert.equal(out.block, "d1-previews");
  assert.match(out.whatsapp_url ?? "", /utm_campaign=261215/);
  assert.ok(existsSync(join(dir, "_internal", "stage4-capture-state.json")));
  // sem 02-reviewed.md: exit 1
  const empty = makeEdition(tmp(t, "s4l-proc-empty-"));
  const r2 = spawnSync(process.execPath, ["--import", TSX, join(REPO, "scripts", "stage-4-local-run.ts"), "--block", "d1-previews", "--edition-dir", empty, "--edition", "261215"], { cwd: REPO, encoding: "utf8" });
  assert.equal(r2.status, 1);
  assert.equal(JSON.parse(r2.stdout).code, 1);
});

test("runBlock despacha pelo id do bloco (#14599)", () => {
  const seen: string[] = [];
  const exec: ExecFn = (script) => {
    seen.push(script);
    return { code: 1, stdout: "", stderr: "" };
  };
  runBlock("invariants", "/x/261215", "261215", exec, REPO);
  runBlock("d1-previews", "/x/261215", "261215", exec, REPO);
  assert.deepEqual(seen, ["scripts/check-invariants.ts", "scripts/stage4-d1-previews.ts"]);
});
