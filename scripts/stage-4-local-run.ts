#!/usr/bin/env node
/**
 * stage-4-local-run.ts (#14599, resíduo do Stage 4) — blocos LOCAIS e
 * determinísticos da Etapa 4 que o playbook pedia como vários `npx tsx`
 * seguidos, agora num processo só. Irmão de `scripts/stage-4-checks-run.ts`
 * (que cobre §4c.2/§4c.2b): mesmo desenho, cada passo roda o `main(argv)` do
 * script no mesmo processo (`scripts/lib/cli-in-process.ts`), com o mesmo exit
 * e a mesma saída do comando avulso. `--spawn` volta ao processo filho por
 * passo (diagnóstico, ou se o in-process der problema).
 *
 * Blocos (`--block`):
 *
 *   invariants    §4b passo 5: `check-invariants.ts --stage 4 --edition-dir {dir}/`
 *                 e, com exit 0 OU 1, `derive-editor-requests.ts snapshot-stage4
 *                 --edition AAMMDD` (#5731), a mesma paridade da sequência
 *                 avulsa antiga, em que o snapshot era um passo à parte e
 *                 rodava mesmo com violation de erro (os errors interativos
 *                 `source-not-read`, `paywall-destaque-conditions` e
 *                 `image-starry-night-detected` são resolvidos NO gate, e o
 *                 `derive-editor-requests` precisa do baseline). O snapshot é
 *                 imutável por edição: a primeira gravação vence. Com o
 *                 invariante em exit 2 ou crash o snapshot NÃO roda (o estado
 *                 da edição não é confiável; o fallback avulso refaz os 2
 *                 passos). Falha do snapshot vira `warnings[]` (nunca bloqueia)
 *                 e é logada como warn no run-log.
 *   d1-previews   §4c.1b + §4c.1c: `stage4-d1-previews.ts` (#15195) e, com o
 *                 JSON dele, as duas gravações de `lib/stage4-capture-state.ts`
 *                 (#5414: `--whatsapp-url` e `--meta-description-suggestion`,
 *                 vazio é valor legítimo). `whatsapp_url` e
 *                 `meta_description_suggestion` saem também no topo do JSON.
 *
 * Fora de propósito (ver corpo da PR): `box-click-report` (um spawn por um,
 * sem bloco com que agrupar), `verify-accessibility`, `audit-newsletter-intake`,
 * `youtube-title-research`, `late-refresh-candidates` e o pré-render §4b (rede
 * ou efeitos maiores).
 *
 * Exit codes (`code` no JSON, também o exit do processo):
 *   0 — bloco concluído
 *   1 — o bloco pede ação: `invariants` com violation `error` (pausar, o editor
 *       corrige e re-roda; exige JSON com `violations` no stdout, senão é 2) ou `d1-previews` sem `02-reviewed.md`/DESTAQUE 1 ou
 *       com falha ao gravar o estado
 *   2 — erro duro: argumento inválido, `--edition-dir` ausente, `--edition`
 *       diferente do nome da pasta, exit fora do contrato do passo (inclui
 *       crash do `check-invariants`, que sai 2 no spawn e in-process). Fallback: os comandos avulsos do playbook.
 *
 * Uso:
 *   npx tsx scripts/stage-4-local-run.ts --block invariants|d1-previews \
 *     --edition-dir {EDITION_DIR} [--edition AAMMDD] [--spawn]
 *   `--edition` default: o nome da pasta (`.../2612/261215` → `261215`).
 *
 * @see .claude/agents/orchestrator-stage-4.md §4b passo 5, §4c.1b, §4c.1c
 * @see scripts/stage-4-checks-run.ts (molde)
 */
import { existsSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { fatalAsExit2 } from "./lib/cli-in-process.ts";
import { logEvent } from "./lib/run-log.ts";
import {
  inProcessStepExec,
  parseJsonStdout,
  spawnStepExec,
  type ExecFn,
  type StepResult,
} from "./lib/cli-step-exec.ts";
import { loadProjectEnvForCli } from "./lib/env-loader.ts";
loadProjectEnvForCli(import.meta.url); // #18076

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const BLOCKS = ["invariants", "d1-previews"] as const;
export type BlockId = (typeof BLOCKS)[number];

const CHECK_INVARIANTS = "scripts/check-invariants.ts";
const DERIVE_REQUESTS = "scripts/derive-editor-requests.ts";
const D1_PREVIEWS = "scripts/stage4-d1-previews.ts";
const CAPTURE_STATE = "scripts/lib/stage4-capture-state.ts";

export interface StepOutcome {
  id: string;
  script: string;
  args: string[];
  exit: number;
  json?: unknown;
  stdout?: string;
  stderr: string;
}

export interface LocalRunResult {
  code: 0 | 1 | 2;
  block?: BlockId;
  editionDir?: string;
  edition?: string;
  steps: StepOutcome[];
  warnings: string[];
  whatsapp_url?: string;
  meta_description_suggestion?: string;
  error?: string;
}

/** Os `main(argv)` síncronos que o bloco roda no mesmo processo, importados só
 * quando o bloco os usa (o grafo do `check-invariants` e do
 * `derive-editor-requests` custa o import). */
export async function loadMains(block: BlockId): Promise<Record<string, (argv: string[]) => unknown>> {
  if (block === "invariants") {
    const [inv, derive] = await Promise.all([import("./check-invariants.ts"), import("./derive-editor-requests.ts")]);
    // check-invariants: crash = exit 2 também in-process (contrato do isMainModule).
    return { [CHECK_INVARIANTS]: fatalAsExit2(inv.main), [DERIVE_REQUESTS]: derive.main };
  }
  const [previews, capture] = await Promise.all([import("./stage4-d1-previews.ts"), import("./lib/stage4-capture-state.ts")]);
  return { [D1_PREVIEWS]: previews.main, [CAPTURE_STATE]: capture.main };
}

function outcome(id: string, script: string, args: string[], r: StepResult): StepOutcome {
  const json = parseJsonStdout(r.stdout);
  return { id, script, args, exit: r.code, ...(json !== undefined ? { json } : { stdout: r.stdout }), stderr: r.stderr };
}

/** Raiz das edições e, quando não é o `data/editions` do repo, o argumento
 * `--editions-dir` que o `derive-editor-requests` precisa para achá-la. */
export function editionsDirArgs(editionDir: string, rootDir: string = ROOT): string[] {
  const abs = resolve(editionDir);
  const parent = dirname(abs);
  const editionsRoot = /^\d{4}$/.test(basename(parent)) ? dirname(parent) : parent;
  return editionsRoot === resolve(rootDir, "data", "editions") ? [] : ["--editions-dir", editionsRoot];
}

function fail(error: string, extra: Partial<LocalRunResult> = {}): LocalRunResult {
  return { code: 2, steps: [], warnings: [], error, ...extra };
}

/** Registro de aviso no run-log (injetável; o runner real usa `logEvent`). */
export type WarnLogger = (message: string, details: unknown) => void;

export function defaultWarnLogger(edition: string, rootDir: string = ROOT): WarnLogger {
  return (message, details) => {
    logEvent({ edition, stage: 4, agent: "stage-4-local-run", level: "warn", message, details }, rootDir);
  };
}

export function runInvariantsBlock(editionDir: string, edition: string, exec: ExecFn, rootDir: string = ROOT, warn?: WarnLogger): LocalRunResult {
  const dirSlash = editionDir.endsWith("/") || editionDir.endsWith("\\") ? editionDir : `${editionDir}/`;
  const steps: StepOutcome[] = [];
  const warnings: string[] = [];
  const base = { block: "invariants" as const, editionDir, edition };

  const invArgs = ["--stage", "4", "--edition-dir", dirSlash];
  const inv = exec(CHECK_INVARIANTS, invArgs);
  const invStep = outcome("check-invariants", CHECK_INVARIANTS, invArgs, inv);
  steps.push(invStep);
  const invJson = invStep.json as { passed?: unknown; violations?: unknown } | undefined;
  // Exit 1 sem JSON com `violations` não é "violations para o editor corrigir"
  // (é crash/saída truncada): trata como fora do contrato. Exit 0 só vale com
  // `passed === true`.
  const okContract =
    (inv.code === 1 && Array.isArray(invJson?.violations)) || (inv.code === 0 && invJson?.passed === true);
  if (!okContract) {
    return {
      ...base,
      code: 2,
      steps,
      warnings,
      error: `check-invariants saiu ${inv.code} fora do contrato (0 com passed:true, ou 1 com JSON de violations); fallback = comando avulso do playbook`,
    };
  }

  // Snapshot com exit 0 OU 1 (paridade com a sequência avulsa antiga, #7964/#5782).
  const snapArgs = ["snapshot-stage4", "--edition", edition, ...editionsDirArgs(editionDir, rootDir)];
  const snap = exec(DERIVE_REQUESTS, snapArgs);
  steps.push(outcome("snapshot-stage4", DERIVE_REQUESTS, snapArgs, snap));
  if (snap.code !== 0) {
    const msg = `snapshot-stage4 saiu ${snap.code}: ${snap.stderr.trim() || snap.stdout.trim()}`;
    warnings.push(msg);
    warn?.(msg, { edition, invariants_exit: inv.code, snapshot_exit: snap.code });
  }
  return { ...base, code: inv.code === 1 ? 1 : 0, steps, warnings };
}

export function runD1PreviewsBlock(editionDir: string, edition: string, exec: ExecFn): LocalRunResult {
  const steps: StepOutcome[] = [];
  const warnings: string[] = [];
  const base = { block: "d1-previews" as const, editionDir, edition };

  const prevArgs = ["--edition-dir", editionDir, "--edition", edition];
  const prev = exec(D1_PREVIEWS, prevArgs);
  steps.push(outcome("d1-previews", D1_PREVIEWS, prevArgs, prev));
  if (prev.code === 1) return { ...base, code: 1, steps, warnings };
  if (prev.code !== 0) {
    return { ...base, code: 2, steps, warnings, error: `stage4-d1-previews saiu ${prev.code} (fora do contrato: 0 ou 1); fallback = comando avulso do playbook` };
  }
  const json = parseJsonStdout(prev.stdout) as { whatsapp_url?: unknown; meta_description_suggestion?: unknown } | undefined;
  if (!json || typeof json.whatsapp_url !== "string" || typeof json.meta_description_suggestion !== "string") {
    return { ...base, code: 2, steps, warnings, error: "stage4-d1-previews saiu 0 sem o JSON esperado (whatsapp_url e meta_description_suggestion); fallback = comando avulso do playbook" };
  }
  const whatsapp = json.whatsapp_url;
  const meta = json.meta_description_suggestion;

  // Forma `--chave=valor`: vale para valor vazio e para valor que começa com `--`.
  const writes: Array<[string, string[]]> = [
    ["capture-whatsapp-url", ["--edition-dir", editionDir, `--whatsapp-url=${whatsapp}`]],
    ["capture-meta-description", ["--edition-dir", editionDir, `--meta-description-suggestion=${meta}`]],
  ];
  for (const [id, args] of writes) {
    const w = exec(CAPTURE_STATE, args);
    steps.push(outcome(id, CAPTURE_STATE, args, w));
    if (w.code !== 0) {
      return {
        ...base,
        code: 1,
        steps,
        warnings,
        whatsapp_url: whatsapp,
        meta_description_suggestion: meta,
        error: `${id} saiu ${w.code}: ${w.stderr.trim()}; o valor segue válido no JSON, mas NÃO foi persistido (#5414)`,
      };
    }
  }
  return { ...base, code: 0, steps, warnings, whatsapp_url: whatsapp, meta_description_suggestion: meta };
}

export function runBlock(block: BlockId, editionDir: string, edition: string, exec: ExecFn, rootDir: string = ROOT, warn?: WarnLogger): LocalRunResult {
  return block === "invariants" ? runInvariantsBlock(editionDir, edition, exec, rootDir, warn) : runD1PreviewsBlock(editionDir, edition, exec);
}

/** CLI testável: devolve o resultado (o JSON impresso) sem tocar o processo. */
export async function runCli(argv: string[], opts: { exec?: ExecFn; warn?: WarnLogger } = {}): Promise<LocalRunResult> {
  try {
    const blockArg = getStringArg(argv, "block");
    const dirArg = getStringArg(argv, "edition-dir");
    const usage = "Uso: stage-4-local-run.ts --block invariants|d1-previews --edition-dir {EDITION_DIR} [--edition AAMMDD] [--spawn]";
    if (!blockArg || !dirArg) return fail(usage);
    if (!(BLOCKS as readonly string[]).includes(blockArg)) return fail(`--block desconhecido: ${blockArg} (válidos: ${BLOCKS.join(", ")}). ${usage}`);
    const block = blockArg as BlockId;
    const editionDir = resolve(ROOT, dirArg);
    if (!existsSync(editionDir)) return fail(`edition-dir não existe: ${editionDir}`);
    const dirName = basename(resolve(editionDir));
    const edition = getStringArg(argv, "edition") ?? dirName;
    // `--edition` divergente da pasta gravaria o snapshot/captura na edição errada.
    if (edition !== dirName) return fail(`--edition ${edition} diverge do nome da pasta (${dirName}); passe o --edition-dir da própria edição. ${usage}`);
    if (!/^\d{6}$/.test(edition)) return fail(`edição inválida "${edition}": passe --edition AAMMDD. ${usage}`);
    const exec = opts.exec ?? (hasFlag(argv, "spawn") ? spawnStepExec(ROOT) : inProcessStepExec(ROOT, await loadMains(block)));
    return runBlock(block, editionDir, edition, exec, ROOT, opts.warn ?? defaultWarnLogger(edition));
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.code;
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "stage-4-local-run.ts")) process.exitCode = 2; // #17747
else if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(2);
  });
}
