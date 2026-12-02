/**
 * #14558: resíduos do review do `swap-destaque --restore --from` (#14519/#14520).
 *
 * - avisos `CORRIGIR ANTES DO GATE` do swap filho abrem o `next_steps` do restore;
 * - `warnings[]` do swap filho chegam ao JSON do restore;
 * - o passo de re-seleção do 4º post social atravessa o restore;
 * - falha do swap filho depois do seed no RADAR desfaz o seed.
 */
import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  buildRestoreSteps,
  displacedRestoreInfo,
  rollbackRestoreSeed,
  GATE_BLOCKING_STEP_PREFIX,
} from "../scripts/swap-destaque.ts";
import { useMelhorPostStatePath } from "../scripts/lib/use-melhor-post.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ANDROID = "https://example.com/android";

function makeEdition(): string {
  const dir = mkdtempSync(join(tmpdir(), "swap-14558-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  const highlights = [1, 2, 3].map((n) => ({
    rank: n,
    score: 90 - n,
    bucket: "radar",
    url: n === 3 ? ANDROID : `https://example.com/d${n}`,
    article: { url: n === 3 ? ANDROID : `https://example.com/d${n}`, title: n === 3 ? "Android" : `D${n}` },
    title_options: [n === 3 ? "Android" : `Título D${n}`],
  }));
  const approved = {
    highlights,
    runners_up: [],
    lancamento: [],
    radar: [{ url: "https://example.com/radar-0", title: "Item RADAR 0" }],
    use_melhor: [],
    video: [],
  };
  writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(approved, null, 2));
  writeFileSync(join(dir, "06-public-images.json"), JSON.stringify({ images: {} }, null, 2));
  writeFileSync(join(dir, "04-d3-2x1.jpg"), "arte-2x1-android");
  writeFileSync(join(dir, "_internal", "02-d3-draft.md"), "**DESTAQUE 3 | ANDROID**\n\ntexto");
  return dir;
}

function runSwap(args: string[]): { stdout: string; stderr: string; status: number } {
  try {
    const stdout = execFileSync(
      process.execPath,
      ["--import", "tsx", resolve(ROOT, "scripts", "swap-destaque.ts"), ...args],
      { encoding: "utf8", cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    return { stdout, stderr: "", status: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? String(e), status: err.status ?? 1 };
  }
}

it("buildRestoreSteps: CORRIGIR ANTES DO GATE do swap filho abre a lista (#14558)", () => {
  const urgent = `${GATE_BLOCKING_STEP_PREFIX} (#9961): url-bucket acusa x duplicada`;
  const steps = buildRestoreSteps("/e", 3, true, ["Incluir o destaque rebaixado ...", urgent]);
  assert.equal(steps[0], urgent);
  assert.equal(steps.filter((s) => s === urgent).length, 1, "não duplica");
  assert.ok(steps.indexOf("Incluir o destaque rebaixado ...") > 1, "o resto segue depois dos passos do restore");
  // Sem displaced, a lista segue começando pelo placeholder.
  assert.match(buildRestoreSteps("/e", 3, true)[0], /^Trocar o placeholder do DESTAQUE 3/);
});

it("displacedRestoreInfo repassa warnings[] do swap filho (#14558)", () => {
  const child = JSON.stringify({
    demoted: { position: "d3", url: "u", title: "t", dropped: false, to_bucket: "radar" },
    rerenders_needed: [],
    warnings: ["RADAR com 14 itens (acima de 13); nenhum item foi descartado automaticamente.", 42],
  });
  assert.deepEqual(displacedRestoreInfo("/e", 3, child).child_warnings, [
    "RADAR com 14 itens (acima de 13); nenhum item foi descartado automaticamente.",
  ]);
  assert.deepEqual(displacedRestoreInfo("/e", 3, "x").child_warnings, []);
});

it("--restore --from: warnings do swap filho e passo do 4º post social chegam ao JSON (#14558)", () => {
  const dir = makeEdition();
  try {
    const first = runSwap(["--edition", "261130", "--edition-dir", dir, "--promote", "radar:0", "--demote", "d3"]);
    assert.equal(first.status, 0, first.stderr);
    const backup = JSON.parse(first.stdout).backup.dir;
    // O Android (agora no RADAR) é o item escolhido para o 4º post social.
    writeFileSync(useMelhorPostStatePath(dir), JSON.stringify({ item: { url: ANDROID, title: "Android" } }));
    // RADAR acima de 13 depois do swap filho → aviso no warnings[] dele.
    const path = join(dir, "_internal/01-approved.json");
    const data = JSON.parse(readFileSync(path, "utf8"));
    data.radar = [...data.radar, ...Array.from({ length: 13 }, (_, n) => ({ url: `https://example.com/r${n}`, title: `R${n}` }))];
    writeFileSync(path, JSON.stringify(data, null, 2));
    // #14539/#14540: o aviso de contagem é medido no 01-approved-capped.json
    // projetado (o 01-approved.json é o pool antes dos caps), então o RADAR
    // inflado precisa estar também no capped.
    writeFileSync(join(dir, "_internal/01-approved-capped.json"), JSON.stringify(data, null, 2));

    const restored = runSwap(["--restore", "d3", "--edition-dir", dir, "--from", backup]);
    assert.equal(restored.status, 0, restored.stderr);
    const out = JSON.parse(restored.stdout);
    assert.ok(Array.isArray(out.warnings), `restore sem warnings: ${restored.stdout}`);
    // Só "RADAR": a redação do aviso muda com a #14540 ("RADAR com N itens" → "RADAR: N > cap M").
    assert.match(out.warnings.join("\n"), /RADAR/);
    assert.ok(
      out.next_steps.some((s: string) => s.startsWith("O item promovido era o do 4º post social")),
      `next_steps sem o passo do 4º post: ${JSON.stringify(out.next_steps)}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("--restore --from: swap filho falhando depois do seed desfaz o seed no RADAR (#14558)", () => {
  const dir = makeEdition();
  try {
    // --drop: o Android sai de todos os buckets, então o restore precisa do seed.
    const first = runSwap(["--edition", "261130", "--edition-dir", dir, "--promote", "radar:0", "--demote", "d3", "--drop"]);
    assert.equal(first.status, 0, first.stderr);
    const backup = JSON.parse(first.stdout).backup.dir;
    const path = join(dir, "_internal/01-approved.json");
    const before = readFileSync(path, "utf8");
    assert.ok(!JSON.parse(before).radar.some((i: { url: string }) => i.url === ANDROID));
    // Capped ilegível: o restore não o lê, o swap filho sai 1 ao parsear.
    writeFileSync(join(dir, "_internal/01-approved-capped.json"), "{ não é json");

    const restored = runSwap(["--restore", "d3", "--edition-dir", dir, "--from", backup]);
    assert.equal(restored.status, 1);
    assert.match(restored.stderr, /swap filho do --restore --from falhou/);
    assert.match(restored.stderr, /Seed .* desfeito/);
    assert.equal(readFileSync(path, "utf8"), before, "01-approved.json volta ao estado anterior");
    assert.ok(!existsSync(join(dir, "04-d3-2x1.jpg")), "nada restaurado");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rollbackRestoreSeed não desfaz quando o swap filho já escreveu (#14558)", () => {
  const dir = mkdtempSync(join(tmpdir(), "swap-14558-rb-"));
  try {
    const path = join(dir, "01-approved.json");
    writeFileSync(path, "escrito-pelo-filho");
    assert.match(rollbackRestoreSeed(path, { original: "orig", seeded: "seed" }), /NÃO foi desfeito/);
    assert.equal(readFileSync(path, "utf8"), "escrito-pelo-filho");
    assert.match(rollbackRestoreSeed(path, null), /não foi tocado/);
    writeFileSync(path, "seed");
    assert.match(rollbackRestoreSeed(path, { original: "orig", seeded: "seed" }), /desfeito/);
    assert.equal(readFileSync(path, "utf8"), "orig");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
