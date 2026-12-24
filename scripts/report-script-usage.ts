/**
 * report-script-usage.ts (#16535) — junta `data/script-usage/*.jsonl` das
 * máquinas e diz, para um conjunto de arquivos, se rodaram, quando e de onde.
 *
 *   npx tsx scripts/report-script-usage.ts scripts/a.ts scripts/b.ts
 *   npx tsx scripts/report-script-usage.ts --from lista.md [--json]
 *     lista.md: qualquer texto com caminhos `scripts/...` (ex.: o corpo de uma
 *     issue, `gh issue view N --json body -q .body > lista.md`)
 *   --machines 300,neo,zen  máquinas esperadas (default); a sem registro sai
 *                           como "não medido"
 *   --data-dir DIR          default `data/script-usage`
 *
 * Situação por arquivo:
 *   usado       há registro em alguma máquina;
 *   sem uso     instrumentado, sem registro nas máquinas medidas (as não
 *               medidas aparecem ao lado);
 *   não medido  nenhuma máquina registrou, o arquivo não registra execução
 *               (módulo sem CLI, .py, .ps1) ou não existe no checkout.
 *
 * A contagem é de registros (1 por dia e origem), não de execuções. Só mede
 * execução direta: import por outro script não conta.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, parseArgs } from "./lib/cli-args.ts";
import { scriptUsageMachine, type ScriptUsageRecord } from "./lib/script-usage.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_MACHINES = ["300", "neo", "zen"];
const USAGE =
  "uso: npx tsx scripts/report-script-usage.ts [--from arquivo] [--machines 300,neo,zen] [--data-dir DIR] [--json] [scripts/x.ts ...]";

export interface MachineDays {
  machine: string;
  days: number;
  first: string | null;
  last: string | null;
}

export interface FileUsage {
  file: string;
  status: "usado" | "sem uso" | "não medido";
  reason?: string;
  records: number;
  last: string | null;
  origins: string[];
  byMachine: Record<string, number>;
}

export interface UsageReport {
  machines: MachineDays[];
  files: FileUsage[];
  invalidLines: number;
}

export function parseUsageLines(text: string): { records: ScriptUsageRecord[]; invalid: number } {
  const records: ScriptUsageRecord[] = [];
  let invalid = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (![r.script, r.ts, r.machine, r.origin].every((v) => typeof v === "string")) throw new Error();
      records.push(r);
    } catch {
      invalid++;
    }
  }
  return { records, invalid };
}

/** Caminhos `scripts/...` citados num texto, sem repetição. */
export function extractScriptPaths(text: string): string[] {
  return [...new Set(text.match(/\bscripts\/[\w./-]+?\.(?:ts|mjs|js|py|ps1|sh)\b/g) ?? [])];
}

/** O arquivo chama o registro? `null` quando não existe no checkout. */
export function isInstrumented(file: string, root: string = ROOT): boolean | null {
  const path = join(root, file);
  if (!existsSync(path)) return null;
  if (!/\.(ts|mjs|js)$/.test(file)) return false;
  const src = readFileSync(path, "utf8");
  // O grupo 1 é o alias de `isMainModule as x`, quando há.
  const imported = /import\s*\{[^}]*\bisMainModule\b(?:\s+as\s+(\w+))?[^}]*\}\s*from\s*["'][^"']*cli-args(?:\.ts)?["']/.exec(src);
  const calls = (name: string) => new RegExp(`\\b${name}\\(\\s*import\\.meta\\.url\\s*\\)`).test(src);
  return (imported !== null && calls(imported[1] ?? "isMainModule")) || calls("recordScriptUsage");
}

export function buildReport(
  files: string[],
  records: ScriptUsageRecord[],
  expectedMachines: string[],
  instrumented: (file: string) => boolean | null,
  invalidLines = 0,
): UsageReport {
  const names = [...new Set([...expectedMachines.map(scriptUsageMachine), ...records.map((r) => r.machine)])].sort();
  const machines = names.map((machine) => {
    const days = [...new Set(records.filter((r) => r.machine === machine).map((r) => r.ts.slice(0, 10)))].sort();
    return { machine, days: days.length, first: days[0] ?? null, last: days.at(-1) ?? null };
  });
  const measured = machines.filter((m) => m.days > 0);

  const report = files.map((file): FileUsage => {
    // Cópias de conflito do Drive repetem linhas: uma por máquina, dia e origem.
    const mine = [
      ...new Map(
        records.filter((r) => r.script === file).map((r) => [`${r.machine}|${r.ts.slice(0, 10)}|${r.origin}`, r]),
      ).values(),
    ];
    const byMachine: Record<string, number> = {};
    for (const m of measured) byMachine[m.machine] = mine.filter((r) => r.machine === m.machine).length;
    const base = {
      file,
      records: mine.length,
      last: mine.map((r) => r.ts).sort().at(-1) ?? null,
      origins: [...new Set(mine.map((r) => r.origin))].sort(),
      byMachine,
    };
    if (mine.length > 0) return { ...base, status: "usado" };
    const has = instrumented(file);
    const reason =
      has === null
        ? "arquivo não existe no checkout"
        : !has
          ? "arquivo não registra execução"
          : measured.length === 0
            ? "nenhuma máquina registrou"
            : undefined;
    return reason ? { ...base, status: "não medido", reason } : { ...base, status: "sem uso" };
  });
  return { machines, files: report, invalidLines };
}

export function formatReport(report: UsageReport): string {
  const lines = ["Dias registrados por máquina (dias e horários em UTC):"];
  for (const m of report.machines) {
    lines.push(m.days ? `  ${m.machine}: ${m.days} dia(s), de ${m.first} a ${m.last}` : `  ${m.machine}: não medido (0 dias)`);
  }
  if (report.invalidLines) lines.push(`Linhas ilegíveis ignoradas: ${report.invalidLines}`);
  const unmeasured = report.machines.filter((m) => m.days === 0).map((m) => m.machine);
  lines.push("", "Por arquivo (registro = 1 por dia e origem):");
  for (const f of report.files) {
    if (f.status === "usado") {
      const by = Object.entries(f.byMachine).map(([m, n]) => `${m}=${n}`).join(" ");
      lines.push(`  usado       ${f.file}: ${f.records} registro(s) (${by}), último ${f.last}, origem ${f.origins.join(", ")}`);
    } else if (f.status === "sem uso") {
      const rest = unmeasured.length ? ` (não medido em ${unmeasured.join(", ")})` : "";
      const lib = f.file.startsWith("scripts/lib/") ? " [módulo de lib: só execução direta conta, conferir quem importa]" : "";
      lines.push(`  sem uso     ${f.file}${rest}${lib}`);
    } else {
      lines.push(`  não medido  ${f.file}: ${f.reason}`);
    }
  }
  return lines.join("\n");
}

function main(argv: string[]): number {
  const { values, flags, positional } = parseArgs(argv);
  const unknown = [...Object.keys(values), ...flags].filter((k) => !["from", "machines", "data-dir", "json"].includes(k));
  if (flags.has("from") || flags.has("machines") || flags.has("data-dir") || unknown.length) {
    console.error(USAGE);
    return 1;
  }
  // `--json scripts/a.ts`: o parser toma o caminho como valor da flag.
  const files = [...positional, ...(values.json ? [values.json] : [])];
  if (values.from) files.push(...extractScriptPaths(readFileSync(values.from, "utf8")));
  if (files.length === 0) {
    console.error(USAGE);
    return 1;
  }
  const dir = values["data-dir"] ?? join(ROOT, "data", "script-usage");
  const names = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".jsonl")) : [];
  const parsed = names.map((f) => parseUsageLines(readFileSync(join(dir, f), "utf8")));
  const report = buildReport(
    [...new Set(files.map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "")))],
    parsed.flatMap((p) => p.records),
    values.machines ? values.machines.split(",").filter(Boolean) : DEFAULT_MACHINES,
    (f) => isInstrumented(f),
    parsed.reduce((n, p) => n + p.invalid, 0),
  );
  console.log(flags.has("json") || values.json ? JSON.stringify(report, null, 2) : formatReport(report));
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
