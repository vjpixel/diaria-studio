/**
 * #17774: o `.env` carregado num processo de `scripts/` não pode seguir por
 * herança para um CLI de modelo (#17771). Guard de conjunto, por arquivo: quem
 * abre `claude`, `agy` ou `codex` chama um dos filtros de ambiente, ou está em
 * `EXCEPTIONS` com o motivo. Heurística de texto: não segue binário guardado em
 * variável fora dos helpers abaixo, nem shell script. Também não vê o CLI
 * aberto por `bash -c "claude …"`, `timeout … claude`, `npx claude`/`npx codex`
 * ou caminho absoluto literal (`spawn("/usr/bin/claude", …)`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

const OPENS_AGENT_CLI: readonly RegExp[] = [
  // Nome literal como 1º argumento: spawn("agy", …), runWithTreeKill('codex', …), execSync("claude -p …").
  /\b\w*(?:spawn|exec|run|command|tree)\w*\s*\(\s*["'`](?:claude|agy|codex)(?:\.cmd|\.exe)?(?=["'`\s])/i,
  /from\s+["'][^"']*\/resolve-claude-bin(?:\.ts)?["']/,
  // Resolvedor injetado, sem import (edition-stage-runner).
  /(?<!function )\bresolveClaudeBin(?:Fn)?\s*\(/,
  /\bcallClaudeCli\b/,
  /(?<!function )\bcodexCandidatePaths\s*\(/,
];
/** Só chamada: a definição de uma função com o nome do filtro não conta (#17776). */
const FILTERS_ENV = /(?<!function )\b(?:restrictedChildEnv|stageChildEnv|sanitizedEnv|sanitizedCodexEnv)\s*\(/;

/** Caminho relativo à raiz → por que este arquivo pode não filtrar. */
const EXCEPTIONS: Readonly<Record<string, string>> = {
  "scripts/lib/claude-cli-subprocess.ts":
    "wrapper: tira só a auth da API (`claudeCliEnv`); cada chamador de `callClaudeCli` entra neste guard",
  "scripts/lib/holistic-critique.ts": "só `distill-prompt-corrections.ts` chama, manual e fora de stage",
  "scripts/distill-prompt-corrections.ts": "ferramenta manual, fora de stage",
  "scripts/diagnose-claude-auth.ts": "só `claude auth status`, sem prompt",
  "scripts/check-video-env.ts": "só `codex --version`, sem prompt",
  "scripts/run-edition-stages.ts":
    "aqui só `claude auth status`; a etapa sai pelo `edition-stage-runner.ts`, com `stageChildEnv`",
  "scripts/edicao-agendada/run-scheduled-edicao.ts":
    "aqui só `claude auth status`; a etapa sai pelo `edition-stage-runner.ts`, com `stageChildEnv`",
};

/** Sem as linhas que são só comentário: citar um filtro não é chamá-lo. */
const code = (source: string) => source.replace(/^\s*(?:\/\/|\/\*|\*).*$/gm, "");
const opensAgentCli = (source: string) => OPENS_AGENT_CLI.some((re) => re.test(code(source)));
const filtersEnv = (source: string) => FILTERS_ENV.test(code(source));

/** `files`: caminho → conteúdo. Devolve as falhas, já com o que fazer. */
function problems(files: ReadonlyMap<string, string>, exceptions: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const [file, source] of files) {
    if (!opensAgentCli(source) || filtersEnv(source) || file in exceptions) continue;
    out.push(
      `${file}: abre claude/agy/codex sem filtrar o ambiente. Passe \`env: restrictedChildEnv(env)\` ` +
        "(`scripts/lib/stage-child-env.ts`); etapa de edição usa `stageChildEnv`, `agy` usa `sanitizedEnv` " +
        "(`antigravity-env.js`), `codex` usa `sanitizedCodexEnv` (`codex-env.js`). " +
        "Se não couber, registre em EXCEPTIONS com o motivo.",
    );
  }
  for (const file of Object.keys(exceptions)) {
    const source = files.get(file);
    if (source !== undefined && opensAgentCli(source) && !filtersEnv(source)) continue;
    out.push(`${file}: a exceção deixou de existir (arquivo sumiu, não abre mais o CLI ou já filtra); tire de EXCEPTIONS.`);
  }
  return out;
}

const scriptFiles = new Map(
  readdirSync(join(ROOT, "scripts"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.[cm]?[jt]s$/.test(e.name) && !/\.d\.[cm]?ts$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
    .map((path) => [relative(ROOT, path).replaceAll("\\", "/"), readFileSync(path, "utf8")] as const)
    .filter(([path]) => !path.includes("/node_modules/")),
);

describe("spawn de claude/agy/codex filtra o ambiente (#17774)", () => {
  it("scripts/ não tem ponto sem filtro nem exceção sobrando", () => {
    assert.deepEqual(problems(scriptFiles, EXCEPTIONS), []);
  });

  it("a varredura enxerga os pontos conhecidos", () => {
    for (const file of [
      "scripts/antigravity-image.js",
      "scripts/codex-image.js",
      "scripts/lib/agy-agent-call.ts",
      "scripts/lib/agy-stage-exec.ts",
      "scripts/lib/carousel-rotation-tools.ts",
      "scripts/lib/circle-stack-translate.ts",
      "scripts/lib/claude-agent-call.ts",
      "scripts/lib/edition-stage-runner.ts",
      "scripts/lib/geo-codex-provider.ts",
      "scripts/lib/preflight-external-locks.ts",
      "scripts/lib/topic-agy.ts",
      "scripts/lib/prompt-regression-eval.ts",
      "scripts/overnight/run-nightly-chain.ts",
      "scripts/weekly-cleanup.ts",
    ]) {
      assert.ok(opensAgentCli(scriptFiles.get(file) ?? ""), `${file} não foi detectado`);
    }
  });

  it("reprova um spawn sem filtro e diz o arquivo e a função", () => {
    for (const source of [
      'spawn("claude", ["-p"], { env: process.env });',
      "runWithTreeKill('agy', args, { cwd, env: process.env });",
      'execSync("codex exec -", { input });',
      'import { resolveClaudeBin } from "./lib/resolve-claude-bin.ts";',
      "const call = opts.call ?? callClaudeCli;",
      '// restrictedChildEnv(env) citado não vale\nspawnSync("claude", args);',
      'function restrictedChildEnv(env) { return env; }\nspawnSync("claude", args);',
    ]) {
      const found = problems(new Map([["scripts/novo.ts", source]]), {});
      assert.equal(found.length, 1, source);
      assert.match(found[0], /scripts\/novo\.ts.*restrictedChildEnv/);
    }
    assert.deepEqual(problems(new Map([["scripts/novo.ts", 'spawn("claude", a, { env: restrictedChildEnv(env) });']]), {}), []);
  });

  it("reprova exceção que deixou de existir", () => {
    for (const files of [
      new Map<string, string>(),
      new Map([["scripts/x.ts", "const a = 1;"]]),
      new Map([["scripts/x.ts", 'spawn("agy", a, { env: sanitizedEnv(env) });']]),
    ]) {
      assert.match(problems(files, { "scripts/x.ts": "motivo" })[0] ?? "", /scripts\/x\.ts: a exceção deixou de existir/);
    }
  });
});
