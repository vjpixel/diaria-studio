/**
 * #17821: todo script de linha de comando responde a `--dry-run`. Quem tem efeito
 * (escrita, envio, gasto, remoção, execução) recusa com `refuseDryRunEntrypoint`
 * logo depois dos imports, lê a flag ou tem CLI estrita. Quem só lê está
 * declarado em `test/fixtures/dry-run-classes-17821.json`. Script novo fora das
 * duas classes falha. Só LÊ o código: nada é importado nem executado, exceto
 * `cli-args.ts`.
 *
 * Limites: é texto, não AST; a escrita de um script `read_only` feita por função
 * de `lib/` ou por processo filho não é vista; CLI em `scripts/lib/` só conta
 * com sinal de entrypoint.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPTS = join(ROOT, "scripts");

interface Classes {
  /** Só leitura: nada no disco, na rede nem em processo que grave. */
  read_only: string[];
  /** Só leitura na CLI, mas o arquivo tem código de escrita que a CLI não alcança. */
  read_only_with_write_code: Record<string, string>;
  /** Tem efeito (ou não é CLI) e não usa a recusa, com o motivo. */
  exceptions: Record<string, string>;
}
const classes: Classes = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "dry-run-classes-17821.json"), "utf8"));
const readOnly = [...classes.read_only, ...Object.keys(classes.read_only_with_write_code)];

const code = (source: string): string =>
  source
    .split("\n")
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join("\n");

const CLI_SIGNS: RegExp[] = [
  /^#!/,
  /\bisMainModule\(import\.meta\.url\)/,
  /process\.argv\[1\]/,
  /^(?:export )?(?:const|let|var)\b[^\n]*=[^\n]*\bprocess\.argv\b/m,
  /^(?:await |void )?(?:main|runCli|run|launch)\(/m,
];
/** Fora de `lib/`, instrução solta no topo do módulo também é entrypoint. */
const TOP_LEVEL = /^(?:if \(|try \{|for \(|console\.|process\.|await |\(async|\(\(\) =>)/m;

function isCli(rel: string, source: string): boolean {
  if (rel.startsWith("studio-ui/public/")) return false; // JavaScript do navegador
  const src = code(source);
  return CLI_SIGNS.some((re) => re.test(src)) || (!rel.startsWith("lib/") && TOP_LEVEL.test(src));
}

/** Lê a flag (mesmas formas do guard #17711), recusa, ou tem CLI estrita. */
const HANDLES: RegExp[] = [
  /\b(?:has|hasFlag|includes|indexOf)\s*\((?:[^()\n]|\([^()\n]*\))*?["'`](?:--)?dry-run["'`=]/,
  /[=!]==?\s*["'`]--dry-run\b/,
  /["'`]--dry-run["'`]\s*[=!]==?/,
  /\[\s*["']dry-run["']\s*\](?!\s*=[^=])/,
  /\bcase\s+["']--dry-run["']/,
  /["']dry-run["']\s*:\s*\{\s*type/,
  /\bbooleans\s*:\s*\[[^\]]*["']dry-run["']/,
  /\bstartsWith\(\s*["'`]--dry-run/,
  /\brefuseDryRun\w*\s*\(/,
  /\b(?:findUnknownFlags|applyCliAction|resolveCliAction)\s*\(/,
];
const handles = (source: string): boolean => HANDLES.some((re) => re.test(code(source)));

/** Primitivas de escrita escritas no próprio arquivo. */
const WRITE_CODE = /(?<![\w.])(?:writeFileSync|appendFileSync|writeFile|appendFile|mkdirSync|rmSync|unlinkSync|renameSync|copyFileSync|cpSync|createWriteStream)\s*\(|\bmethod\s*:\s*["'`](?:PUT|PATCH|DELETE)\b|\b(?:INSERT INTO|DELETE FROM)\b/;

const files = (function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(path);
    return /\.(ts|mts|cts|js|mjs|cjs)$/.test(e.name) && !/\.d\.[mc]?ts$/.test(e.name) ? [path] : [];
  });
})(SCRIPTS).map((path) => ({ rel: relative(SCRIPTS, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }));
const byRel = new Map(files.map((f) => [f.rel, f.source]));

const REFUSAL_LINE = /^(?: {2}\(await import\("\.\/lib\/cli-args\.ts"\)\)\.)?refuseDryRunEntrypoint\(import\.meta\.url, "([^"\n]+)"/m;

describe("#17821 guard: script com efeito não ignora --dry-run", () => {
  it("todo CLI lê ou recusa --dry-run, ou está classificado como só leitura", () => {
    const missing = files
      .filter((f) => isCli(f.rel, f.source) && !handles(f.source))
      .map((f) => f.rel)
      .filter((rel) => !readOnly.includes(rel) && !(rel in classes.exceptions));
    assert.deepEqual(
      missing,
      [],
      'com efeito: chame refuseDryRunEntrypoint(import.meta.url, "<nome>") depois dos imports; só leitura: acrescente a test/fixtures/dry-run-classes-17821.json',
    );
  });

  it("a lista não tem sobra, repetição nem motivo vazio", () => {
    const all = [...readOnly, ...Object.keys(classes.exceptions)];
    assert.equal(new Set(all).size, all.length, "repetido");
    const stale = all.filter((rel) => {
      const source = byRel.get(rel);
      return source === undefined || !isCli(rel, source) || handles(source);
    });
    assert.deepEqual(stale, []);
    const reasons = [...Object.values(classes.exceptions), ...Object.values(classes.read_only_with_write_code)];
    assert.ok(reasons.every((r) => r.length > 20));
  });

  it("script só leitura não tem escrita no próprio arquivo sem motivo declarado", () => {
    assert.deepEqual(classes.read_only.filter((rel) => WRITE_CODE.test(code(byRel.get(rel) ?? ""))), []);
  });

  it("a recusa vem logo depois dos imports e cita o próprio arquivo", () => {
    let checked = 0;
    for (const f of files) {
      const src = code(f.source);
      const m = src.match(REFUSAL_LINE);
      if (!m || f.rel === "lib/cli-args.ts") continue;
      checked++;
      assert.equal(m[1], f.rel);
      if (m[0].startsWith(" ")) continue; // import dinâmico, dentro do bloco do entrypoint
      // Antes da chamada só declarações, constantes e carga de env: nada de main().
      const before = src.slice(0, m.index);
      assert.doesNotMatch(before, /^(?:await |void )?(?:main|runCli|run|launch)\(|^(?:if \(|try \{|for \(|await )/m, f.rel);
    }
    assert.ok(checked > 300, `só ${checked} scripts conferidos`);
  });

  it("o detector reprova um script novo que grava e ignora --dry-run", () => {
    const novo = `const out = process.argv[2];\nwriteFileSync(out, "x");`;
    assert.ok(isCli("novo.ts", novo) && !handles(novo) && WRITE_CODE.test(novo));
    assert.ok(handles(`refuseDryRunEntrypoint(import.meta.url, "novo.ts");\n${novo}`));
    assert.ok(!handles(`${novo}\nconsole.log("rode com --dry-run");`));
  });

  it("refuseDryRunEntrypoint: entrypoint sai 2 antes do que vem depois; importado não faz nada", () => {
    const lib = JSON.stringify(pathToFileURL(join(SCRIPTS, "lib", "cli-args.ts")).href);
    // argv[1] é forjado para o módulo sintético se ver como entrypoint. Caminho
    // derivado do repo: `file:///tmp/...` não é absoluto no Windows.
    const fake = join(ROOT, "x-17821.ts");
    const run = (argv: string[], entry: boolean, sep = false) =>
      spawnSync(
        process.execPath,
        [
          "--import", "tsx", "--input-type=module", "-e",
          `const { refuseDryRunEntrypoint } = await import(${lib});
           process.argv = [process.argv[0], ${JSON.stringify(entry ? fake : `${fake}.outro`)}, ...${JSON.stringify(argv)}];
           refuseDryRunEntrypoint(${JSON.stringify(pathToFileURL(fake).href)}, "x.ts", { beforeSeparator: ${sep} });
           console.log("seguiu");`,
        ],
        { cwd: ROOT, encoding: "utf8" },
      );
    const refused = run(["--dry-run"], true);
    assert.equal(refused.status, 2, refused.stderr);
    assert.equal(refused.stdout, "");
    assert.match(refused.stderr, /x\.ts\] --dry-run recusado/);
    assert.equal(run(["--dry-run"], false).stdout, "seguiu\n");
    assert.equal(run(["--x"], true).stdout, "seguiu\n");
    // wrapper: o --dry-run do comando filho passa.
    assert.equal(run(["--", "cmd", "--dry-run"], true, true).stdout, "seguiu\n");
    assert.equal(run(["--dry-run", "--", "cmd"], true, true).status, 2);
  });
});
