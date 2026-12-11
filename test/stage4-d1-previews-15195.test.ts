/**
 * test/stage4-d1-previews-15195.test.ts (#15195)
 *
 * `scripts/stage4-d1-previews.ts` substitui os dois `npx tsx -e` multilinha
 * do §4c.1b/§4c.1c do Stage 4, que no Windows saíam 0 sem executar nada. O
 * teste trava: (1) os valores batem com as funções de origem; (2) o CLI
 * sempre imprime a linha JSON no sucesso e sai != 0, sem stdout, na falha
 * (ausência de saída nunca pode ser lida como "valor vazio").
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { computeD1Previews } from "../scripts/stage4-d1-previews.ts";
import { buildWhatsappEditionUrl } from "../scripts/lib/newsletter-render-html.ts";

const root = resolve(import.meta.dirname, "..");
const SCRIPT = join(root, "scripts", "stage4-d1-previews.ts");

const D1_BODY = "A OpenAI anunciou um modelo novo que reduz pela metade o custo por consulta em tarefas de código.";
const MD = [
  "DESTAQUE 1 | PRODUTO",
  "Modelo novo corta custo pela metade",
  "https://example.com/d1",
  "",
  D1_BODY,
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

function run(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", SCRIPT, ...args], { cwd: root, encoding: "utf8" });
}

describe("computeD1Previews (#15195)", () => {
  it("whatsapp_url e meta description saem do D1 do markdown", () => {
    const out = computeD1Previews(MD, "261212");
    assert.ok(out);
    assert.equal(out.d1_title, "Modelo novo corta custo pela metade");
    assert.equal(out.whatsapp_url, buildWhatsappEditionUrl("261212", "Modelo novo corta custo pela metade"));
    assert.ok(out.meta_description_suggestion.startsWith("A OpenAI anunciou"));
  });

  it("sem DESTAQUE 1 devolve null", () => {
    assert.equal(computeD1Previews("texto sem destaque", "261212"), null);
  });
});

describe("stage4-d1-previews.ts CLI (#15195)", () => {
  it("imprime uma linha JSON e deriva a edição do nome da pasta", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "s4prev-")), "261212");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "02-reviewed.md"), MD);
    const r = run(["--edition-dir", dir]);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split("\n");
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.edition, "261212");
    assert.match(parsed.whatsapp_url, /utm_campaign=261212/);
  });

  it("02-reviewed.md ausente: exit 1 e nada no stdout", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "s4prev-")), "261212");
    mkdirSync(dir, { recursive: true });
    const r = run(["--edition-dir", dir]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
  });

  it("pasta sem AAMMDD no nome e sem --edition: exit 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4prev-"));
    writeFileSync(join(dir, "02-reviewed.md"), MD);
    const r = run(["--edition-dir", dir]);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
  });
});
