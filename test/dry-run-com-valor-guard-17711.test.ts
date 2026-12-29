/**
 * #17711: `--dry-run=1` vai para `values`, não para `flags`, e o script que só
 * testa `has("dry-run")` agia de verdade. Este guard só LÊ o código de
 * `scripts/` (nada é importado nem executado): quem lê `--dry-run` do argv
 * precisa chamar `refuseDryRunValue`, declarar `dry-run` numa CLI estrita
 * (`applyCliAction`/`resolveCliAction` já recusam valor) ou estar em
 * `EXCEPTIONS` com o motivo. Ele não confere a POSIÇÃO da chamada no script.
 *
 * #17730: o inverso também. Script que age com flag de efeito (`--push`,
 * `--send`, `--apply`…) e nem lê `--dry-run` precisa recusar a combinação
 * (`refuseDryRun`), ter CLI estrita ou estar em `EFFECT_EXCEPTIONS`. Limite:
 * só as flags de `EFFECT_NAMES`, e quem LÊ `--dry-run` não tem a precedência
 * conferida aqui.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { refuseDryRun } from "../scripts/lib/cli-args.ts";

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

const EFFECT_NAMES =
  "push|send|apply|execute|write|write-kv|confirm|publish|arm|disarm|send-now|send-test|schedule|reschedule|create|import|live|record|fix|aplicar|approve|revoke|upload|update-html|run-now|apply-to-code|open-apply-issue|apply-post-schedule-edit|clear-sending";
const FLAG = `["'\`](?:--)?(?:${EFFECT_NAMES})["'\`]`;

const EFFECT_PATTERNS: RegExp[] = [
  new RegExp(`\\b(?:has|hasFlag|includes|indexOf)\\s*\\((?:[^()\\n]|\\([^()\\n]*\\))*?${FLAG}`, "g"),
  new RegExp(`[=!]==?\\s*["'\`]--(?:${EFFECT_NAMES})["'\`]`, "g"),
  new RegExp(`["'\`]--(?:${EFFECT_NAMES})["'\`]\\s*[=!]==?`, "g"),
  new RegExp(`\\[\\s*["'](?:${EFFECT_NAMES})["']\\s*\\](?!\\s*=[^=])`, "g"),
  new RegExp(`\\bcase\\s+["']--(?:${EFFECT_NAMES})["']`, "g"),
  new RegExp(`["'](?:${EFFECT_NAMES})["']\\s*:\\s*\\{\\s*type`, "g"),
  // `.push(`/`.write(` é método, não a flag.
  new RegExp(`\\b(?:values|flags)\\.(?:${EFFECT_NAMES})\\b(?!\\s*\\(|-)`, "g"),
];

const EFFECT_EXCEPTIONS: Record<string, string> = {
  "cohort-retention.ts": "--live escolhe a fonte (API, só leitura, em vez do snapshot); não é flag de efeito",
  "gmail-reply.ts": "parser próprio: qualquer flag fora da lista, --dry-run incluído, sai 2 antes de tocar no Gmail",
  "meta-publicos-remove-cancelados.ts": "parser próprio: só aceita --write e --reenviar; qualquer outro argumento é recusado",
  "video-medicoes.ts": "--record é o caminho do registro LIDO como entrada, não uma flag de efeito",
  "lib/diaria/publica-phases.ts": "`upload` aqui é nome de parte de fase comparado em dado, não flag do argv",
  "lib/metrics/acquisition-class.ts": "`import` aqui é valor de origem de cadastro comparado em dado, não flag do argv",
  "publish-shorts/corte.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/run.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/run-args.ts": "módulo de publish-shorts.ts, que recusa --dry-run com as flags de efeito no entrypoint",
  "publish-shorts/update-published.ts": "módulo de publish-shorts.ts (--confirm recusado junto de --dry-run no entrypoint)",
};

function effectFlagsRead(source: string): string[] {
  const src = code(source);
  const name = new RegExp(`(?:["'\`](?:--)?|\\.)(${EFFECT_NAMES})(?![\\w-])`);
  const found = EFFECT_PATTERNS.flatMap((re) => [...src.matchAll(re)].map((m) => m[0].match(name)?.[1]));
  return [...new Set(found.filter((f): f is string => f !== undefined))].sort();
}

/** `undefined` = o script não chama `refuseDryRun`; `null` = chama sem lista (recusa sempre). */
function refusedEffects(source: string): string[] | null | undefined {
  const call = code(source).match(/\brefuseDryRun\(\s*[^;]*?,\s*["'][^"']+["']\s*(?:,\s*\[([^\]]*)\])?\s*\)/);
  if (!call) return undefined;
  return call[1] === undefined ? null : [...call[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
}

/** Flags de efeito que o script lê e que passariam junto de `--dry-run`. */
function uncovered(source: string): string[] {
  const read = effectFlagsRead(source);
  if (!read.length || readsDryRun(source)) return [];
  if (/\b(?:applyCliAction|resolveCliAction|findUnknownFlags)\s*\(/.test(code(source))) return [];
  const refused = refusedEffects(source);
  if (refused === null) return [];
  return read.filter((f) => !refused?.includes(f));
}

const all = scripts().map((path) => ({ rel: relative(SCRIPTS, path).replaceAll("\\", "/"), source: readFileSync(path, "utf8") }));

describe("#17730 guard: flag de efeito junto de --dry-run é recusada", () => {
  it("todo script com flag de efeito recusa --dry-run ou está em EFFECT_EXCEPTIONS", () => {
    const missing = all
      .filter((f) => !(f.rel in EFFECT_EXCEPTIONS) && uncovered(f.source).length)
      .map((f) => `${f.rel}: ${uncovered(f.source).join(",")}`);
    assert.deepEqual(missing, [], "chame refuseDryRun(argv, script, [flags]) no entrypoint (scripts/lib/cli-args.ts)");
  });

  it("nenhuma exceção sobrando", () => {
    const needed = new Set(all.filter((f) => uncovered(f.source).length).map((f) => f.rel));
    assert.deepEqual(Object.keys(EFFECT_EXCEPTIONS).filter((rel) => !needed.has(rel)), []);
    assert.ok(Object.values(EFFECT_EXCEPTIONS).every((reason) => reason.length > 20));
  });

  // Só lê o código: nenhum script é importado nem executado.
  it("a lista de cada script recusa o par e deixa passar cada flag sozinha", () => {
    let checked = 0;
    for (const f of all) {
      const flags = refusedEffects(f.source);
      if (!flags) continue;
      for (const flag of flags) {
        const quiet = () => {};
        for (const dry of ["--dry-run", "--dry-run=1"]) assert.equal(refuseDryRun([`--${flag}`, dry], f.rel, flags, quiet), true, f.rel);
        assert.equal(refuseDryRun([`--${flag}`], f.rel, flags, quiet), false, f.rel);
        checked++;
      }
      assert.equal(refuseDryRun(["--dry-run"], f.rel, flags, () => {}), false, f.rel);
    }
    assert.ok(checked > 100, `só ${checked} flags conferidas`);
  });

  it("os scripts da issue recusam --push junto de --dry-run antes do entrypoint", () => {
    for (const rel of ["voto-tema-open.ts", "voto-tema-close.ts", "voto-tema-lembrete.ts"]) {
      const source = readFileSync(join(SCRIPTS, rel), "utf8");
      assert.deepEqual(refusedEffects(source), ["push"], rel);
      assert.ok(source.indexOf("refuseDryRun(process.argv") < source.search(/^if \(isMainModule\(import\.meta\.url\)\) \{/m), rel);
    }
  });

  it("o detector reprova um script novo com --push que ignore --dry-run", () => {
    const novo = `const push = hasFlag(argv, "push");`;
    assert.deepEqual(uncovered(novo), ["push"]);
    assert.deepEqual(uncovered(`${novo}\nif (refuseDryRun(argv, "x.ts", ["push"])) process.exit(2);`), []);
    assert.deepEqual(uncovered(`${novo}\nif (refuseDryRun(argv, "x.ts", ["send"])) process.exit(2);`), ["push"]);
    assert.deepEqual(uncovered(`out.push(x); flags.push(y); process.stdout.write(z);`), []);
  });
});
