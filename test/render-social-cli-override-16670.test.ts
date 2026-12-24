/**
 * #16670: a prévia gerada pelo CLI (`render-social-html.ts --md ... --out ...`)
 * não passava o `editionDir` e ignorava `_internal/instagram-test.json`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

test("#16670: o CLI mostra a legenda de teste do Instagram na prévia", () => {
  const dir = mkdtempSync(join(tmpdir(), "render-16670-"));
  try {
    mkdirSync(join(dir, "_internal"));
    writeFileSync(join(dir, "_internal", "instagram-test.json"), JSON.stringify({ caption: "Legenda de teste 16670." }));
    const md = join(dir, "03-social.md");
    writeFileSync(md, "# Social\n\n## d1\n\nTexto gerado do destaque.\n");
    const out = join(dir, "preview.html");
    const run = spawnSync(
      process.execPath,
      ["--import", "tsx", resolve(ROOT, "scripts/render-social-html.ts"), "--md", md, "--out", out],
      { cwd: ROOT, encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr);
    const html = readFileSync(out, "utf8");
    assert.ok(html.includes("Legenda de teste 16670."), "override ausente na prévia do CLI");
    // LinkedIn e Facebook seguem com o texto gerado (#8809).
    assert.ok(html.includes("Texto gerado do destaque."));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
