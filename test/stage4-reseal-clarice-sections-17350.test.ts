/**
 * #17350 — `seal --sections X --clarice-no-suggestions` registrava a Clarice em
 * todas as seções do social, porque o `--record-run --step clarice` do `seal`
 * não repassava `--sections`. Scripts reais por spawn, edição temporária.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { POST_HUMANIZER_SNAPSHOT, realDeps, runSeal } from "../scripts/stage4-social-reseal.ts";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "scripts", "check-humanizer-social.ts");

function cli(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { encoding: "utf8", cwd: ROOT });
}

const PRE = "# Social\n\n## d1\nTexto um antigo.\n\n## um\nItem antigo.\n";
const POST = "# Social\n\n## d1\nTexto um.\n\n## um\nItem novo.\n";

describe("#17350 seal --sections restringe o registro da Clarice", () => {
  it("seção fora do --sections e sem prova da Clarice continua pendente no --provenance", () => {
    const dir = mkdtempSync(join(tmpdir(), "reseal-17350-"));
    mkdirSync(join(dir, "_internal"), { recursive: true });
    const pre = join(dir, "_internal", "pre.md");
    writeFileSync(pre, PRE);
    writeFileSync(join(dir, POST_HUMANIZER_SNAPSHOT), POST);
    // Selo anterior (Stage 2) sobre o texto antigo; a Etapa 4 reescreveu as duas seções.
    writeFileSync(join(dir, "03-social.md"), PRE);
    const seed = cli(["--write", "--edition-dir", dir]);
    assert.equal(seed.status, 0, seed.stderr);
    writeFileSync(join(dir, "03-social.md"), POST);

    // O humanizador provou as duas seções; a Clarice só vai rodar em main_d1.
    const h = cli(["--record-run", "--step", "humanizador", "--pre", pre, "--post", join(dir, "03-social.md"), "--edition-dir", dir]);
    assert.equal(h.status, 0, h.stderr);

    const r = runSeal(dir, { reason: "r", sections: ["main_d1"], clariceNoSuggestions: true }, realDeps());
    // O --write recusa: main_um não tem prova da Clarice.
    assert.equal(r.exit, 3, JSON.stringify(r));

    const p = cli(["--provenance", "--edition-dir", dir]);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stderr, /main_d1: humanizador sim · Clarice sim/);
    assert.match(p.stderr, /main_um: humanizador sim · Clarice NÃO/);
  });
});
