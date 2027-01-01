#!/usr/bin/env npx tsx
/**
 * scripts/dead-code-report.ts (#16522)
 *
 * Relatório mensal de código morto, rodado pelo
 * `.github/workflows/monthly-unused-sweep.yml`. Junta quatro listas:
 *
 *   1. script de `scripts/**` sem chamador (`lib/scripts-sem-chamador.ts`);
 *   2. arquivo/export que só teste usa (knip com `knip.sem-testes.json`);
 *   3. script one-off vencido (`list-expired-one-off-scripts.ts`);
 *   4. `backfill-`/`migrate-`/`fix-`/`repair-` sem `@one-off-validity`.
 *
 * Não bloqueia PR e não apaga nada. Com `--publish`, abre ou atualiza UMA
 * issue (dedup pela label `dead-code-report`); sem ela, só imprime o corpo.
 *
 * Uso:
 *   npx tsx scripts/dead-code-report.ts
 *   npx tsx scripts/dead-code-report.ts --publish   # usa `gh`
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { hasFlag, isMainModule, refuseDryRun } from "./lib/cli-args.ts";
import { checkOneOffScriptValidity, REPORT_ONLY_ONE_OFF_NAME_PATTERN } from "./lib/one-off-script-validity.ts";
import { findScriptsSemChamador } from "./lib/scripts-sem-chamador.ts";
import {
  findExpiredOneOffScripts,
  readReportedOneOffScripts,
  type ExpiredOneOffScript,
} from "./list-expired-one-off-scripts.ts";

const LOG_PREFIX = "[dead-code-report]";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const LABEL = "dead-code-report";
export const KNIP_CONFIG = "knip.sem-testes.json";
/** O GitHub recusa corpo acima de 65.536 caracteres. */
export const MAX_BODY_CHARS = 60_000;

export interface KnipSemTestes {
  files: string[];
  /** `arquivo: nome`. */
  exports: string[];
}

export interface DeadCodeData {
  totalScripts: number;
  semChamador: string[];
  /** Único chamador é um documento em `docs/`: conferir, não é morto. */
  soDocs: string[];
  /** Nome casa com molde montado em runtime: não é contado como morto. */
  dinamicos: string[];
  usoManual: number;
  oneOffValidity: number;
  guardDeTeste: number;
  /** `null` = o knip falhou: "não medido", nunca zero. */
  knip: KnipSemTestes | null;
  knipError?: string;
  expired: ExpiredOneOffScript[];
  semValidade: string[];
}

interface KnipIssue {
  file: string;
  files?: unknown[];
  exports?: { name: string }[];
  types?: { name: string }[];
}

export function parseKnipJson(stdout: string, stderr = ""): KnipSemTestes {
  // O knip sai 1 também por erro de config: o motivo só está no stderr.
  const fail = (what: string): Error => new Error(`${what}; stderr: ${stderr.trim().slice(0, 500) || "(vazio)"}`);
  let parsed: { issues?: KnipIssue[] };
  try {
    parsed = JSON.parse(stdout);
  } catch (e) {
    throw fail(stdout.trim() ? `JSON do knip inválido (${(e as Error).message})` : "knip sem saída no stdout");
  }
  if (!Array.isArray(parsed?.issues)) throw fail("JSON do knip sem `issues`");
  const out: KnipSemTestes = { files: [], exports: [] };
  for (const issue of parsed.issues) {
    if (issue.files?.length) out.files.push(issue.file);
    for (const e of [...(issue.exports ?? []), ...(issue.types ?? [])]) out.exports.push(`${issue.file}: ${e.name}`);
  }
  out.files.sort();
  out.exports.sort();
  return out;
}

export function runKnipSemTestes(root: string, knipBin = join(ROOT, "node_modules", "knip", "bin", "knip.js")): KnipSemTestes {
  const r = spawnSync(process.execPath, [knipBin, "-c", KNIP_CONFIG, "--reporter", "json"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  // 0 = limpo, 1 = achados; qualquer outro é falha do knip.
  if (r.status !== 0 && r.status !== 1) {
    throw new Error(`knip saiu ${r.status ?? r.signal}: ${(r.stderr || r.error?.message || "").slice(0, 500)}`);
  }
  return parseKnipJson(r.stdout, r.stderr);
}

export function collect(root: string = ROOT, now: Date = new Date()): DeadCodeData {
  const scan = findScriptsSemChamador(root, now);
  const oneOff = readReportedOneOffScripts(join(root, "scripts"));
  const semValidade = Object.entries(oneOff)
    .filter(([name, source]) => {
      if (!REPORT_ONLY_ONE_OFF_NAME_PATTERN.test(name)) return false;
      const { status } = checkOneOffScriptValidity(name, source, () => true);
      return status === "missing" || status === "malformed";
    })
    .map(([name]) => `scripts/${name}`)
    .sort();
  let knip: KnipSemTestes | null = null;
  let knipError: string | undefined;
  try {
    knip = runKnipSemTestes(root);
  } catch (e) {
    knipError = (e as Error).message;
  }
  return {
    totalScripts: scan.total,
    semChamador: scan.semChamador,
    soDocs: scan.soDocs,
    dinamicos: scan.dinamicos,
    usoManual: scan.usoManual.length,
    oneOffValidity: scan.oneOffValidity.length,
    guardDeTeste: scan.guardDeTeste.length,
    knip,
    knipError,
    expired: findExpiredOneOffScripts(oneOff, now),
    semValidade,
  };
}

/** Seção com teto de caracteres; o que não coube é contado. */
function section(title: string, items: string[], budget: number): string {
  const head = `## ${title}: ${items.length}\n\n`;
  if (items.length === 0) return head + "Nenhum.\n";
  const lines: string[] = [];
  let used = 0;
  for (const item of items) {
    const line = `- \`${item}\``;
    if (used + line.length + 1 > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  const left = items.length - lines.length;
  const tail = left > 0 ? `\n\n${left} ficaram de fora deste corpo (limite do GitHub).` : "";
  return `${head}${lines.join("\n")}${tail}\n`;
}

export function renderBody(data: DeadCodeData, date: string): string {
  const intro =
    `**São CANDIDATOS, não veredito.** Varredura mensal de código morto (${date}); nada aqui bloqueia PR nem é apagado sozinho.\n\n` +
    `A varredura não vê: nome montado por concatenação, timer instalado só numa máquina (fora do repo) e uso manual pelo editor. ` +
    `Antes de remover qualquer item, conferir os timers do \`300\` (\`systemctl --user list-timers\`) e o relatório de uso de scripts (#16535).\n\n` +
    `Caso a caso: ligar num chamador, declarar \`@uso-manual: motivo\` no cabeçalho do script ou, por último, apagar. ` +
    `${data.totalScripts} scripts varridos, ${data.usoManual} com \`@uso-manual\`, ${data.oneOffValidity} com \`@one-off-validity\` em vigor, ${data.guardDeTeste} com \`@guard-de-teste\`. ` +
    `Lista completa: \`npx tsx scripts/dead-code-report.ts\`.\n`;
  const knipSections = data.knip
    ? [
        section("Arquivos que só teste usa", data.knip.files, 8_000),
        section("Exports que só teste usa", data.knip.exports, 17_000),
      ]
    : [`## Só teste usa: não medido\n\nO knip falhou: ${(data.knipError ?? "").slice(0, 500)}\n`];
  return [
    intro,
    section("Scripts sem chamador", data.semChamador, 18_000),
    section("Citado só em docs (não contado como morto)", data.soDocs, 4_000),
    section("Chamador dinâmico possível (nome montado em runtime, conferir antes)", data.dinamicos, 3_000),
    ...knipSections,
    section(
      "One-off vencidos",
      data.expired.map((e) => `${e.path} (expirou em ${e.expiresAt})`),
      4_000,
    ),
    section("backfill/migrate/fix/repair sem @one-off-validity (só aviso)", data.semValidade, 4_000),
  ]
    .join("\n")
    .slice(0, MAX_BODY_CHARS);
}

export function isClean(data: DeadCodeData): boolean {
  return (
    data.knip !== null &&
    [data.semChamador, data.knip.files, data.knip.exports, data.expired, data.semValidade].every((l) => l.length === 0)
  );
}

export type GhFn = (args: string[]) => string;

const realGh: GhFn = (args) => {
  const r = spawnSync("gh", args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} falhou: ${r.stderr || r.error?.message}`);
  return r.stdout;
};

export type PublishOutcome = "created" | "updated" | "skipped";

/** Uma issue só: atualiza a aberta com a label; sem nenhuma, cria. Falha na
 * consulta lança (criar às cegas duplicaria). */
export function publish(data: DeadCodeData, date: string, gh: GhFn = realGh): PublishOutcome {
  const open = JSON.parse(gh(["issue", "list", "--label", LABEL, "--state", "open", "--json", "number"])) as {
    number: number;
  }[];
  if (open.length === 0 && isClean(data)) return "skipped";

  const dir = mkdtempSync(join(tmpdir(), "dead-code-report-"));
  try {
    const bodyFile = join(dir, "body.md");
    writeFileSync(bodyFile, renderBody(data, date), "utf8");
    const title = `unused-code: relatório mensal de código morto (${date})`;
    if (open.length > 0) {
      gh(["issue", "edit", String(open[0].number), "--title", title, "--body-file", bodyFile]);
      return "updated";
    }
    gh(["label", "create", LABEL, "--color", "fbca04", "--description", "Relatório mensal de código morto (#16522)", "--force"]);
    gh(["issue", "create", "--title", title, "--label", `enhancement,P3,maintainability,${LABEL}`, "--body-file", bodyFile]);
    return "created";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function main(): void {
  const date = new Date().toISOString().slice(0, 10);
  const data = collect();
  if (hasFlag(process.argv.slice(2), "publish")) {
    console.log(`${LOG_PREFIX} issue: ${publish(data, date)}`);
  } else {
    console.log(renderBody(data, date));
  }
  // O job fica vermelho quando uma lista não foi medida (a issue já saiu).
  if (data.knip === null) {
    console.error(`${LOG_PREFIX} knip falhou: ${data.knipError}`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "dead-code-report.ts", ["publish"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) {
  main();
}
