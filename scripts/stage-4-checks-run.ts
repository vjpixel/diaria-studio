#!/usr/bin/env node
/**
 * stage-4-checks-run.ts (#14599) — roda num processo só o bloco de lints e
 * validações da Etapa 4 que o playbook pedia como ~9 `npx tsx` separados.
 *
 * Cobre `.claude/agents/orchestrator-stage-4.md` §4c.2 e §4c.2b, na mesma
 * ordem e com os mesmos argumentos:
 *
 *   validate-lancamentos     validate-lancamentos.ts {md}
 *   domain-diversity         validate-domain-diversity.ts {md}
 *   amazon-affiliate-tags    validate-amazon-affiliate-tags.ts {md} --audience diaria
 *   newsletter-lint          lint-newsletter-md.ts --stage 4 --json --edition-dir {dir}
 *   erro-intencional-placeholder  lint-newsletter-md.ts --check erro-intencional-placeholder --md {md}
 *   intentional-error-flagged     lint-newsletter-md.ts --check intentional-error-flagged --md {md} [--headless true]
 *   social-lint              lint-social-md.ts --stage 4 --json --edition-dir {dir}
 *   humanizer-check          check-humanizer-social.ts --check --edition-dir {dir}/
 *   humanizer-provenance     check-humanizer-social.ts --provenance --edition-dir {dir}/
 *
 * Nenhum passo depende de resposta do editor nem escreve na edição (o único
 * efeito é o do próprio `--check` do humanizador no exit 2: um evento no
 * run-log, igual ao do comando avulso). Cada passo roda o `main(argv)`
 * exportado do script no MESMO processo (`scripts/lib/cli-in-process.ts`):
 * mesmo código, mesmo exit, mesmo stdout/stderr que o comando avulso
 * produzia. `--spawn` volta ao processo filho por passo (diagnóstico, ou se o
 * in-process der problema).
 *
 * O que o runner NÃO decide: a ação de cada falha continua a do playbook e do
 * catálogo (`context/orchestrator-stage-4-fallback.md` §4c.2/§4c.2b). O JSON
 * devolve, por passo, o exit e a saída do comando avulso; o top-level aplica
 * a mesma regra de antes indexando por `id`. Corrigido o problema, re-rodar
 * o runner inteiro ou só os passos afetados (`--only id,id`).
 *
 * Exit codes (`code` no JSON, também o exit do processo):
 *   0 — nenhum passo GATE-BLOCKING falhou (warn-only e avisos vão em `gateNotes`)
 *   1 — erro duro: argumento inválido, `--edition-dir` ausente, ou passo com
 *       exit fora do contrato (ex.: 2 = uso/arquivo ausente); `fixes[]` diz qual.
 *       Fallback: rodar os comandos avulsos do playbook.
 *   3 — pelo menos um passo GATE-BLOCKING falhou: NÃO montar o gate; `fixes[]`
 *       lista os `id`, corrigir e re-rodar (`--only` com os mesmos `id`)
 *
 * `--only` devolve `partial: true` e ecoa `only`: o `code` vale só para os
 * passos pedidos e `gateNotes` fica incompleto. A ÚLTIMA execução antes de
 * montar o gate é sempre a completa (sem `--only`): só ela libera o gate.
 *
 * Avisos que vão a `gateNotes`: warn-only dos agregadores, `⚠️` no stderr de
 * passo com exit 0 (ex.: não-produto do validate-lancamentos, categoria de
 * risco do erro intencional), tics de IA do exit 2 do humanizador e as linhas
 * da proveniência (com ⚠️ nas seções NÃO/PENDENTE/aceita sem prova).
 * Agregador com exit 0 sem o JSON esperado é `error` (code 1).
 *
 * Uso:
 *   npx tsx scripts/stage-4-checks-run.ts --edition-dir {EDITION_DIR} [--headless] [--only id,id] [--spawn]
 *
 * @see .claude/agents/orchestrator-stage-4.md §4c.2 (chamada e fallback)
 * @see scripts/stage-2-run.ts (molde dos runners de etapa)
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getStringArg, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { runCliInProcess, type InProcessCliResult } from "./lib/cli-in-process.ts";
import { main as validateLancamentosMain } from "./validate-lancamentos.ts";
import { main as validateDomainDiversityMain } from "./validate-domain-diversity.ts";
import { main as validateAmazonTagsMain } from "./validate-amazon-affiliate-tags.ts";
import { main as lintNewsletterMain } from "./lint-newsletter-md.ts";
import { main as lintSocialMain } from "./lint-social-md.ts";
import { main as humanizerSocialMain } from "./check-humanizer-social.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export type StepResult = InProcessCliResult;

/** Executa `script` com `args`; o default roda o `main` no mesmo processo. */
export type ExecFn = (scriptRelPath: string, args: string[]) => StepResult;

const IN_PROCESS_MAINS: Record<string, (argv: string[]) => void> = {
  "scripts/validate-lancamentos.ts": validateLancamentosMain,
  "scripts/validate-domain-diversity.ts": validateDomainDiversityMain,
  "scripts/validate-amazon-affiliate-tags.ts": validateAmazonTagsMain,
  "scripts/lint-newsletter-md.ts": lintNewsletterMain,
  "scripts/lint-social-md.ts": lintSocialMain,
  "scripts/check-humanizer-social.ts": humanizerSocialMain,
};

export function spawnExec(rootDir: string): ExecFn {
  return (scriptRelPath, args) => {
    const abs = resolve(rootDir, ...scriptRelPath.split("/"));
    const r = spawnSync(process.execPath, ["--import", "tsx", abs, ...args], {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    if (r.error || r.status === null) {
      return {
        code: 1,
        stdout: r.stdout ?? "",
        stderr: (r.stderr ?? "") + `\nERRO: o passo nao executou (falha de spawn): ${r.error?.message ?? "status null"}\n`,
      };
    }
    return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

export function inProcessExec(rootDir: string): ExecFn {
  const fallback = spawnExec(rootDir);
  return (scriptRelPath, args) => {
    const main = IN_PROCESS_MAINS[scriptRelPath];
    if (!main) return fallback(scriptRelPath, args);
    return runCliInProcess(() => main(args));
  };
}

// ---------------------------------------------------------------------------
// Passos.
// ---------------------------------------------------------------------------

/**
 * `ok` passou; `blocking` = falha GATE-BLOCKING (o gate não monta);
 * `warn` = passou no gate mas tem aviso para o `{violations_block}`;
 * `info` = passo informativo que falhou (vira nota, nunca bloqueia);
 * `error` = exit fora do contrato (uso, arquivo ausente, crash).
 */
export type StepStatus = "ok" | "blocking" | "warn" | "info" | "error";

export interface StepDef {
  id: string;
  script: string;
  args: string[];
  /** Exits que significam falha GATE-BLOCKING (o resto ≠ 0 é `error`). */
  blockingExits: number[];
  /** Passo só informativo: exit ≠ 0 vira `info`, nunca `error`/`blocking`. */
  informational?: boolean;
  /** Ação de conserto quando bloqueia (mesma do playbook). */
  action: string;
}

export const STEP_IDS = [
  "validate-lancamentos",
  "domain-diversity",
  "amazon-affiliate-tags",
  "newsletter-lint",
  "erro-intencional-placeholder",
  "intentional-error-flagged",
  "social-lint",
  "humanizer-check",
  "humanizer-provenance",
] as const;
export type StepId = (typeof STEP_IDS)[number];

export function buildSteps(editionDir: string, opts: { headless?: boolean } = {}): StepDef[] {
  const md = resolve(editionDir, "02-reviewed.md");
  const dirSlash = editionDir.endsWith("/") || editionDir.endsWith("\\") ? editionDir : `${editionDir}/`;
  return [
    {
      id: "validate-lancamentos",
      script: "scripts/validate-lancamentos.ts",
      args: [md],
      blockingExits: [1],
      action: "LANÇAMENTOS fora da whitelist oficial ou sem sinal de produto: reclassificar como NOTÍCIAS, trocar por link oficial ou ampliar a allowlist (stderr; fallback §4c.2)",
    },
    {
      id: "domain-diversity",
      script: "scripts/validate-domain-diversity.ts",
      args: [md],
      blockingExits: [1],
      action: "domínio acima do limite por edição: trocar os excedentes por link de outro domínio (stderr; fallback §4c.2)",
    },
    {
      id: "amazon-affiliate-tags",
      script: "scripts/validate-amazon-affiliate-tags.ts",
      args: [md, "--audience", "diaria"],
      blockingExits: [1],
      action: "link Amazon sem tag=, com tag de outra audiência ou encurtado: corrigir (stderr; fallback §4c.2)",
    },
    {
      id: "newsletter-lint",
      script: "scripts/lint-newsletter-md.ts",
      args: ["--stage", "4", "--json", "--edition-dir", editionDir],
      blockingExits: [1],
      action: "checks[] gate-blocking com ok:false: ler a entrada do id no catálogo (fallback §4c.2) e corrigir",
    },
    {
      id: "erro-intencional-placeholder",
      script: "scripts/lint-newsletter-md.ts",
      args: ["--check", "erro-intencional-placeholder", "--md", md],
      blockingExits: [1],
      action: "narrativa do erro intencional pendente: propor candidato pelas regras do §10 e do #3808 (fallback §4c.2)",
    },
    {
      id: "intentional-error-flagged",
      script: "scripts/lint-newsletter-md.ts",
      args: ["--check", "intentional-error-flagged", "--md", md, ...(opts.headless ? ["--headless", "true"] : [])],
      blockingExits: [1],
      action: "_internal/intentional-error.json ausente/incompleto ou categoria de risco: preencher antes de aprovar (fallback §4c.2)",
    },
    {
      id: "social-lint",
      script: "scripts/lint-social-md.ts",
      args: ["--stage", "4", "--json", "--edition-dir", editionDir],
      blockingExits: [1],
      action: "checks[] do social com ok:false: todos gate-blocking, ver o catálogo (fallback §4c.2b)",
    },
    {
      id: "humanizer-check",
      script: "scripts/check-humanizer-social.ts",
      args: ["--check", "--edition-dir", dirSlash],
      blockingExits: [1, 2],
      action: "selo do humanizador ausente (exit 1) ou 03-social.md editado depois dele (exit 2): re-humanizar ou re-selar, §4d.1 passo 6",
    },
    {
      id: "humanizer-provenance",
      script: "scripts/check-humanizer-social.ts",
      args: ["--provenance", "--edition-dir", dirSlash],
      blockingExits: [],
      informational: true,
      action: "proveniência do social indisponível: levar o stderr ao gate",
    },
  ];
}

export interface StepOutcome {
  id: string;
  script: string;
  args: string[];
  exit: number;
  status: StepStatus;
  /** stdout parseado quando é JSON (o mesmo que o comando avulso imprimia). */
  json?: unknown;
  /** stdout cru, só quando não é JSON. */
  stdout?: string;
  stderr: string;
}

export interface Fix {
  id: string;
  exit: number;
  action: string;
}

export interface Stage4ChecksResult {
  code: 0 | 1 | 3;
  editionDir?: string;
  steps: StepOutcome[];
  fixes: Fix[];
  /** Linhas para o resumo do gate: warn-only do agregador e proveniência do social. */
  gateNotes: string[];
  /**
   * `true` quando a execução rodou só parte dos passos (`--only`): o `code`
   * vale só para eles e `gateNotes` fica incompleto. Só a execução COMPLETA
   * libera o gate e fornece os `gateNotes` do resumo.
   */
  partial: boolean;
  /** Os `id` pedidos em `--only`, ecoados quando `partial`. */
  only?: string[];
  error?: string;
}

function parseJsonStdout(stdout: string): unknown {
  const t = stdout.trim();
  if (!t || (t[0] !== "{" && t[0] !== "[")) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

interface AggregatorCheck {
  id?: string;
  severity?: string;
  ok?: boolean;
}

function warnOnlyFailures(json: unknown): string[] {
  const checks = (json as { checks?: AggregatorCheck[] } | undefined)?.checks;
  if (!Array.isArray(checks)) return [];
  return checks.filter((c) => c && c.ok === false && c.severity === "warn-only").map((c) => String(c.id));
}

const AGGREGATOR_IDS = new Set(["newsletter-lint", "social-lint"]);

export function classifyStep(def: StepDef, r: StepResult): StepStatus {
  if (r.code === 0) {
    if (AGGREGATOR_IDS.has(def.id)) {
      // Exit 0 sem o JSON do agregador = saída fora do contrato: o gate não
      // pode tratar como "passou" um relatório que não chegou.
      const json = parseJsonStdout(r.stdout);
      if (json === undefined || !Array.isArray((json as { checks?: unknown }).checks)) return "error";
      return warnOnlyFailures(json).length > 0 ? "warn" : "ok";
    }
    // Exit 0 com aviso no stderr (categoria de risco do erro intencional,
    // não-produto do validate-lancamentos, ...) leva o aviso ao gate.
    if (!def.informational && r.stderr.includes("⚠️")) return "warn";
    return "ok";
  }
  if (def.informational) return "info";
  if (def.blockingExits.includes(r.code)) {
    // Exit 1 do agregador sem o JSON com `checks[]` é crash (o runCliInProcess
    // converte exceção em exit 1 com stdout vazio), não bloqueio do editor (#15815).
    if (AGGREGATOR_IDS.has(def.id)) {
      const json = parseJsonStdout(r.stdout);
      if (json === undefined || !Array.isArray((json as { checks?: unknown }).checks)) return "error";
    }
    return "blocking";
  }
  return "error";
}

/** Bloco de tics do exit 2 do `check-humanizer-social --check` (#2529). */
export function extractHumanizerTics(stderr: string): string[] {
  const lines = stderr.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes("TICS DE IA DETECTADOS"));
  if (start < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (l.includes("Considere re-humanizar") || l.startsWith("[check-humanizer-social]")) break;
    if (l.trim()) out.push(l.trim());
  }
  return out;
}

/** Linha da proveniência: seção sem prova, pendente ou aceita sem prova ganha ⚠️ (#11534). */
export function provenanceNote(line: string): string {
  const t = line.trim();
  if (/\bNÃO\b|PENDENTE|aceita sem prova/.test(t)) {
    // A linha já começa pelo nome da seção (`d1: humanizador ...`).
    return `⚠️ proveniência do social, ${t}`;
  }
  return t;
}

export function runStage4Checks(
  editionDir: string,
  opts: { headless?: boolean; only?: string[]; exec?: ExecFn } = {},
): Stage4ChecksResult {
  const exec = opts.exec ?? inProcessExec(ROOT);
  const all = buildSteps(editionDir, { headless: opts.headless });
  const partial = !!opts.only && opts.only.length > 0;
  const steps = partial ? all.filter((s) => opts.only!.includes(s.id)) : all;

  const outcomes: StepOutcome[] = [];
  const fixes: Fix[] = [];
  const gateNotes: string[] = [];
  let hardError = false;

  for (const def of steps) {
    const r = exec(def.script, def.args);
    const status = classifyStep(def, r);
    const json = parseJsonStdout(r.stdout);
    outcomes.push({
      id: def.id,
      script: def.script,
      args: def.args,
      exit: r.code,
      status,
      ...(json !== undefined ? { json } : { stdout: r.stdout }),
      stderr: r.stderr,
    });
    if (status === "blocking") fixes.push({ id: def.id, exit: r.code, action: def.action });
    if (status === "error") {
      hardError = true;
      fixes.push({ id: def.id, exit: r.code, action: `exit ${r.code} fora do contrato (ou exit 0 sem o JSON esperado): ler o stderr; fallback = comando avulso do playbook` });
    }
    if (status === "warn") {
      if (AGGREGATOR_IDS.has(def.id)) {
        for (const id of warnOnlyFailures(json)) gateNotes.push(`⚠️ ${def.id}: ${id} (warn-only)`);
      } else {
        gateNotes.push(`⚠️ ${def.id}: ${r.stderr.trim()}`);
      }
    }
    if (def.id === "humanizer-check" && r.code === 2) {
      const tics = extractHumanizerTics(r.stderr);
      if (tics.length > 0) {
        gateNotes.push("⚠️ Social editado pós-humanizador acusa tics de IA (lista abaixo) — considere re-humanizar");
        for (const t of tics) gateNotes.push(`  ${t}`);
      }
    }
    if (def.id === "humanizer-provenance") {
      if (status === "info") gateNotes.push(`⚠️ Proveniência do social indisponível: ${r.stderr.trim()}`);
      else for (const line of r.stderr.split(/\r?\n/)) if (line.trim()) gateNotes.push(provenanceNote(line));
    }
  }

  const code: 0 | 1 | 3 = hardError ? 1 : fixes.length > 0 ? 3 : 0;
  return { code, editionDir, steps: outcomes, fixes, gateNotes, partial, ...(partial ? { only: opts.only } : {}) };
}

/**
 * CLI testável: devolve o resultado (o JSON impresso) sem tocar o processo.
 * `exec` só para teste; o default segue `--spawn`.
 */
export function runCli(argv: string[], exec?: ExecFn): Stage4ChecksResult {
  try {
    return runCliUnsafe(argv, exec);
  } catch (e) {
    return { code: 1, steps: [], fixes: [], gateNotes: [], partial: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function runCliUnsafe(argv: string[], exec?: ExecFn): Stage4ChecksResult {
  const dirArg = getStringArg(argv, "edition-dir");
  const onlyArg = getStringArg(argv, "only");
  const only = onlyArg ? onlyArg.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
  const fail = (error: string): Stage4ChecksResult => ({ code: 1, steps: [], fixes: [], gateNotes: [], partial: false, error });
  if (!dirArg) return fail("Uso: stage-4-checks-run.ts --edition-dir {EDITION_DIR} [--headless] [--only id,id] [--spawn]");
  if (onlyArg !== undefined && (!only || only.length === 0)) return fail("--only vazio (válidos: " + STEP_IDS.join(", ") + ")");
  const unknown = (only ?? []).filter((id) => !(STEP_IDS as readonly string[]).includes(id));
  if (unknown.length > 0) return fail(`--only com id desconhecido: ${unknown.join(", ")} (válidos: ${STEP_IDS.join(", ")})`);
  const editionDir = resolve(ROOT, dirArg);
  if (!existsSync(editionDir)) return fail(`edition-dir não existe: ${editionDir}`);

  return runStage4Checks(editionDir, {
    headless: hasFlag(argv, "headless") || ["true", "1"].includes(getStringArg(argv, "headless") ?? ""),
    only,
    exec: exec ?? (hasFlag(argv, "spawn") ? spawnExec(ROOT) : inProcessExec(ROOT)),
  });
}

function main(): void {
  const result = runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  process.exitCode = result.code;
}

if (isMainModule(import.meta.url)) {
  main();
}
