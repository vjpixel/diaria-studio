/**
 * #14631 item 2 — teste de CLI do caminho `mirrorCappedSwapFallback` com a
 * contagem do #14539 (PR #14540).
 *
 * `swap-destaque.ts --promote radar:N` com o item promovido FORA do
 * `01-approved-capped.json` (o capped corta o RADAR do approved): o destaque
 * do capped recebe o item do `01-approved.json` (#11497/#2521) e a projeção de
 * contagem (`swapCappedCountWarnings`) roda a mesma `applySwapToCapped` numa
 * cópia. Até aqui só havia teste de CLI com o promovido presente no capped.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const PROMOVIDO = "https://example.com/r50";
const D3 = "https://example.com/d3";

const HIGHLIGHTS = [1, 2, 3].map((n) => ({
  rank: n,
  bucket: "radar",
  url: `https://example.com/d${n}`,
  title: `D${n}`,
}));

const radar = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => ({ url: `https://example.com/r${from + i}`, title: `R${from + i}` }));

/** Pool aprovado no gate 1, antes dos caps: RADAR com 80 itens (r50 no índice 50). */
const APPROVED = { highlights: HIGHLIGHTS, runners_up: [], lancamento: [], radar: radar(80), use_melhor: [], video: [] };

type Item = { url?: string; article?: { url?: string } };
const hUrl = (h: Item) => h.url ?? h.article?.url;

function makeEdition(capped: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "swap-14631-"));
  mkdirSync(join(dir, "_internal"), { recursive: true });
  writeFileSync(join(dir, "_internal", "01-approved.json"), JSON.stringify(APPROVED, null, 2));
  writeFileSync(join(dir, "_internal", "01-approved-capped.json"), JSON.stringify(capped, null, 2));
  return dir;
}

function run(dir: string, extra: string[] = []) {
  return spawnSync(
    process.execPath,
    [
      "--import", "tsx", resolve(ROOT, "scripts", "swap-destaque.ts"),
      "--edition", "261202", "--edition-dir", dir,
      "--promote", "radar:50", "--demote", "d3", ...extra,
    ],
    { encoding: "utf8", cwd: ROOT },
  );
}

const countWarnings = (stdout: string): string[] =>
  (JSON.parse(stdout).warnings ?? []).filter((w: string) => /> cap|conteúdos depois do swap/.test(w));

const readCapped = (dir: string) =>
  JSON.parse(readFileSync(join(dir, "_internal", "01-approved-capped.json"), "utf8")) as {
    highlights: Item[];
    radar: { url: string }[];
    use_melhor: { url: string }[];
  };

describe("swap-destaque --promote radar:N fora do capped (#14631, mirrorCappedSwapFallback)", () => {
  it("run real: D3 do capped recebe o item do approved, rebaixado vai ao RADAR do capped, com aviso", () => {
    const dir = makeEdition({ ...APPROVED, radar: radar(5) });
    try {
      const r = run(dir);
      assert.equal(r.status, 0, r.stderr);
      const capped = readCapped(dir);
      assert.equal(hUrl(capped.highlights[2]), PROMOVIDO);
      assert.equal(capped.radar[0].url, D3);
      assert.equal(capped.radar.length, 6);
      assert.ok(!capped.radar.some((it) => it.url === PROMOVIDO));
      assert.match(`${r.stderr}\n${r.stdout}`, /não está no bucket "radar" de\s+01-approved-capped\.json/);
      // RADAR 5 + rebaixado = 6, cap 9: sem aviso de contagem.
      assert.deepEqual(countWarnings(r.stdout), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("projeção de contagem pelo fallback: capped RADAR 9 vira 10 > cap 9; com 8, nenhum aviso", () => {
    for (const [n, expected] of [[9, /RADAR: 10 > cap 9/], [8, null]] as const) {
      const dir = makeEdition({ ...APPROVED, radar: radar(n, 100) });
      try {
        const r = run(dir, ["--dry-run"]);
        assert.equal(r.status, 0, r.stderr);
        const w = countWarnings(r.stdout);
        if (expected) assert.match(w.join("\n"), expected);
        else assert.deepEqual(w, [], `RADAR ${n}: ${w.join("\n")}`);
        // Nunca a contagem do approved (80 itens).
        assert.doesNotMatch(w.join("\n"), /RADAR: 8\d/);
        // --dry-run não grava o capped.
        assert.equal(readCapped(dir).radar.length, n);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("promovido em OUTRO bucket do capped sai do pool e não conta duas vezes", () => {
    const capped = { ...APPROVED, radar: radar(8, 100), use_melhor: [{ url: PROMOVIDO, title: "R50 como use melhor" }] };
    const dir = makeEdition(capped);
    try {
      const dry = run(dir, ["--dry-run"]);
      assert.equal(dry.status, 0, dry.stderr);
      // 3 destaques + RADAR 9 (8 + rebaixado), USE MELHOR 0 depois da limpeza: dentro dos tetos.
      assert.deepEqual(countWarnings(dry.stdout), []);
      const r = run(dir);
      assert.equal(r.status, 0, r.stderr);
      const out = readCapped(dir);
      assert.equal(hUrl(out.highlights[2]), PROMOVIDO);
      assert.deepEqual(out.use_melhor, []);
      assert.equal(out.radar.length, 9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
