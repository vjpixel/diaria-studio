/**
 * #17711: `--dry-run=1` vai para `values`, não para `flags`, e o script que só
 * testa `has("dry-run")` agia de verdade. Este guard só LÊ o código de
 * `scripts/` (nada é importado nem executado): quem lê `--dry-run` do argv
 * precisa chamar `refuseDryRunValue`, declarar `dry-run` numa CLI estrita
 * (`applyCliAction`/`resolveCliAction` já recusam valor) ou estar em
 * `EXCEPTIONS` com o motivo. Ele não confere a POSIÇÃO da chamada no script.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SCRIPTS = resolve(import.meta.dirname, "..", "scripts");

const EXCEPTIONS: Record<string, string> = {
  "apoiador-revogar.ts": "parser próprio: só aceita os tokens exatos --push e --dry-run; qualquer outro sai 2",
  "infra-300-heartbeat.ts": "parser próprio: qualquer token diferente de --dry-run lança antes de ler o ambiente",
  "fetch-drive-video.ts": "parser próprio: --dry-run em `values` é argumento inválido (lista `misused`)",
  "check-metrics-health.ts": "CLI estrita com `booleans: BOOLEAN_FLAGS` (constante que o regex não resolve)",
  "video/prepara-bruto-mac.ts": "parser próprio, sem dependência de cli-args (roda no Mac): --dry-run=1 e --dry-run 1 saem 2 como argumento desconhecido",
  "lib/protected-path-bash-write.mjs": "lê o --dry-run do comando git analisado, não o próprio argv",
};

const READ_PATTERNS: RegExp[] = [
  /\b(?:has|hasFlag|includes|indexOf)\s*\((?:[^()\n]|\([^()\n]*\))*?["'`](?:--)?dry-run["'`=]/,
  /[=!]==?\s*["'`]--dry-run\b/,
  /["'`]--dry-run["'`]\s*[=!]==?/,
  /\[\s*["']dry-run["']\s*\](?!\s*=[^=])/,
  /\bcase\s+["']--dry-run["']/,
  /["']dry-run["']\s*:\s*\{\s*type/,
  /\bbooleans\s*:\s*\[[^\]]*["']dry-run["']/,
  /\bstartsWith\(\s*["'`]--dry-run/,
];

/** Só linhas inteiras de comentário: tirar bloco por regex engoliria código depois de um glob em string. */
function code(source: string): string {
  return source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");
}

function readsDryRun(source: string): boolean {
  const src = code(source);
  return READ_PATTERNS.some((re) => re.test(src));
}

function refusesValue(source: string): boolean {
  const src = code(source);
  if (/\brefuseDryRunValue\s*\(/.test(src)) return true;
  return /\b(?:applyCliAction|resolveCliAction)\s*\(/.test(src) && /\bbooleans\s*:\s*\[[^\]]*["']dry-run["']/.test(src);
}

function scripts(dir = SCRIPTS): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : scripts(path);
    return /\.(ts|mts|cts|js|mjs|cjs)$/.test(e.name) && !/\.d\.[mc]?ts$/.test(e.name) ? [path] : [];
  });
}

const readers = scripts()
  .map((path) => ({ rel: relative(SCRIPTS, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }))
  .filter((f) => readsDryRun(f.source));

describe("#17711 guard: script com --dry-run recusa --dry-run com valor", () => {
  it("todo leitor de --dry-run recusa valor ou está em EXCEPTIONS", () => {
    const missing = readers.filter((f) => !refusesValue(f.source) && !(f.rel in EXCEPTIONS)).map((f) => f.rel);
    assert.deepEqual(missing, [], "chame refuseDryRunValue (scripts/lib/cli-args.ts) antes de qualquer efeito");
  });

  it("nenhuma exceção sobrando", () => {
    const needed = new Set(readers.filter((f) => !refusesValue(f.source)).map((f) => f.rel));
    assert.deepEqual(Object.keys(EXCEPTIONS).filter((rel) => !needed.has(rel)), []);
    assert.ok(Object.values(EXCEPTIONS).every((reason) => reason.length > 20));
  });

  it("o detector pega as formas de leitura que já apareceram no repo", () => {
    for (const src of [
      `flags.has("dry-run")`,
      `hasFlag(process.argv.slice(2), "dry-run")`,
      `argv.includes("--dry-run")`,
      `args["dry-run"] === "true"`,
      `if (argv[i] === "--dry-run") {`,
      `case "--dry-run":`,
      `"dry-run": { type: "boolean" },`,
    ]) {
      assert.equal(readsDryRun(src), true, src);
      assert.equal(refusesValue(src), false, src);
    }
    for (const src of [`return { mode: "dry-run" };`, `args.push("--dry-run");`, `x(hasFlag(argv, "send") ? "send" : "dry-run");`, ` * argv.includes("--dry-run")`]) {
      assert.equal(readsDryRun(src), false, src);
    }
    assert.equal(refusesValue(`import { refuseDryRunValue } from "./lib/cli-args.ts";`), false);
  });
});
