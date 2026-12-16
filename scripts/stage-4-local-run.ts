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
 *                 e, só com exit 0, `derive-editor-requests.ts snapshot-stage4
 *                 --edition AAMMDD` (#5731). O snapshot é imutável por edição:
 *                 não gravá-lo com invariante em erro, que o editor ainda vai
 *                 corrigir, é de propósito. Falha do snapshot só vira
 *                 `warnings[]` (nunca bloqueia, como no playbook).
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
 *       corrige e re-roda) ou `d1-previews` sem `02-reviewed.md`/DESTAQUE 1 ou
 *       com falha ao gravar o estado
 *   2 — erro duro: argumento inválido, `--edition-dir` ausente, exit fora do
 *       contrato do passo. Fallback: os comandos avulsos do playbook.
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
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import {
  inProcessStepExec,
  parseJsonStdout,
  spawnStepExec,
  type ExecFn,
  type StepResult,
} from "./lib/cli-step-exec.ts";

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
    return { [CHECK_INVARIANTS]: inv.main, [DERIVE_REQUESTS]: derive.main };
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

export function runInvariantsBlock(editionDir: string, edition: string, exec: ExecFn, rootDir: string = ROOT): LocalRunResult {
  const dirSlash = editionDir.endsWith("/") || editionDir.endsWith("\\") ? editionDir : `${editionDir}/`;
  const steps: StepOutcome[] = [];
  const warnings: string[] = [];
  const base = { block: "invariants" as const, editionDir, edition };

  const invArgs = ["--stage", "4", "--edition-dir", dirSlash];
  const inv = exec(CHECK_INVARIANTS, invArgs);
  steps.push(outcome("check-invariants", CHECK_INVARIANTS, invArgs, inv));
  if (inv.code === 1) return { ...base, code: 1, steps, warnings };
  if (inv.code !== 0) {
    return { ...base, code: 2, steps, warnings, error: `check-invariants saiu ${inv.code} (fora do contrato: 0 ou 1); fallback = comando avulso do playbook` };
  }

  const snapArgs = ["snapshot-stage4", "--edition", edition, ...editionsDirArgs(editionDir, rootDir)];
  const snap = exec(DERIVE_REQUESTS, snapArgs);
  steps.push(outcome("snapshot-stage4", DERIVE_REQUESTS, snapArgs, snap));
  if (snap.code !== 0) warnings.push(`snapshot-stage4 saiu ${snap.code}: ${snap.stderr.trim() || snap.stdout.trim()}`);
  return { ...base, code: 0, steps, warnings };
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

export function runBlock(block: BlockId, editionDir: string, edition: string, exec: ExecFn, rootDir: string = ROOT): LocalRunResult {
  return block === "invariants" ? runInvariantsBlock(editionDir, edition, exec, rootDir) : runD1PreviewsBlock(editionDir, edition, exec);
}

/** CLI testável: devolve o resultado (o JSON impresso) sem tocar o processo. */
export async function runCli(argv: string[], opts: { exec?: ExecFn } = {}): Promise<LocalRunResult> {
  try {
    const blockArg = getStringArg(argv, "block");
    const dirArg = getStringArg(argv, "edition-dir");
    const usage = "Uso: stage-4-local-run.ts --block invariants|d1-previews --edition-dir {EDITION_DIR} [--edition AAMMDD] [--spawn]";
    if (!blockArg || !dirArg) return fail(usage);
    if (!(BLOCKS as readonly string[]).includes(blockArg)) return fail(`--block desconhecido: ${blockArg} (válidos: ${BLOCKS.join(", ")}). ${usage}`);
    const block = blockArg as BlockId;
    const editionDir = resolve(ROOT, dirArg);
    if (!existsSync(editionDir)) return fail(`edition-dir não existe: ${editionDir}`);
    const edition = getStringArg(argv, "edition") ?? basename(editionDir);
    if (!/^\d{6}$/.test(edition)) return fail(`edição inválida "${edition}": passe --edition AAMMDD. ${usage}`);
    const exec = opts.exec ?? (hasFlag(argv, "spawn") ? spawnStepExec(ROOT) : inProcessStepExec(ROOT, await loadMains(block)));
    return runBlock(block, editionDir, edition, exec);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

async function main(): Promise<void> {
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.code;
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    console.error("Fatal:", e);
    process.exit(2);
  });
}
