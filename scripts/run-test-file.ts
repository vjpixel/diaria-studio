/**
 * run-test-file.ts (#16618) — roda arquivos de teste avulsos sob a mesma
 * barreira da suíte (`suiteChildEnv`: sem credencial, sem rede externa, sem
 * escrita em `data/`, sem `.env`).
 *
 *   npm run test:file -- test/a.test.ts [test/b.test.ts ...]
 *   npm run test:file -- --test-name-pattern "padrão" test/a.test.ts
 *   npm run test:file -- --update-snapshots test/orchestrator-prompt.test.ts
 *
 * Roda SÓ os arquivos passados (caminhos relativos ao diretório atual; pelo
 * `npm run`, a raiz do repo). Sem arquivo, ou com arquivo inexistente, é erro:
 * `node --test` sem operando descobriria a suíte inteira.
 */
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { isMainModule, refuseDryRunEntrypoint } from "./lib/cli-args.ts";
import { suiteChildEnv } from "./run-tests.ts";
import { useRunTmpDir } from "./lib/run-tmpdir.ts";
refuseDryRunEntrypoint(import.meta.url, "run-test-file.ts"); // #17821

const USAGE = "uso: npm run test:file -- [--test-* ...] [--update-snapshots] arquivo.test.ts [...]";

/** Flags do `node --test` cujo valor pode vir no argumento seguinte. */
const VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-concurrency",
  "--test-timeout",
  "--test-shard",
]);

export interface TestFileArgs {
  flags: string[];
  files: string[];
  updateSnapshots: boolean;
}

const TEST_FILE_RE = /\.test\.[cm]?[jt]s$/;

const isFile =(path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isFile() === true;

/**
 * Separa flags e arquivos. Só `--test-*` passa adiante: uma flag do node como
 * `--env-file` é lida antes do preload e furaria a barreira.
 */
export function parseTestFileArgs(argv: string[], exists: (path: string) => boolean = isFile): TestFileArgs {
  const flags: string[] = [];
  const files: string[] = [];
  let updateSnapshots = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--update-snapshots") updateSnapshots = true;
    else if (arg.startsWith("--test-")) {
      flags.push(arg);
      if (VALUE_FLAGS.has(arg)) {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} sem valor. ${USAGE}`);
        flags.push(value);
      }
    } else if (arg.startsWith("-")) throw new Error(`flag não aceita: ${arg}. ${USAGE}`);
    else files.push(arg);
  }
  if (files.length === 0) throw new Error(`nenhum arquivo de teste. ${USAGE}`);
  const missing = files.filter((f) => !exists(f));
  if (missing.length > 0) throw new Error(`arquivo inexistente: ${missing.join(", ")}`);
  const notTests = files.filter((f) => !TEST_FILE_RE.test(f));
  if (notTests.length > 0) throw new Error(`não é arquivo de teste (.test.ts/.js): ${notTests.join(", ")}`);
  return { flags, files, updateSnapshots };
}

// CLI guard (#cli-guard): só roda como main; importável em testes sem disparar.
if (isMainModule(import.meta.url)) {
  let parsed: TestFileArgs | null = null;
  try {
    parsed = parseTestFileArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`run-test-file: ${(error as Error).message}`);
    process.exitCode = 2;
  }
  if (parsed) {
    useRunTmpDir(); // #16932: antes do suiteChildEnv, que copia o ambiente
    const env = suiteChildEnv();
    if (parsed.updateSnapshots) env.NODE_TEST_SNAPSHOTS = "1";
    const result = spawnSync(process.execPath, ["--import", "tsx", "--test", ...parsed.flags, ...parsed.files], {
      stdio: "inherit",
      env,
      windowsHide: true,
    });
    if (result.error) console.error(`run-test-file: ${result.error.message}`);
    process.exitCode = result.status ?? 1;
  }
}
