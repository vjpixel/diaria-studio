#!/usr/bin/env node
/**
 * scripts/cleanup-round-tmp.ts (#16788)
 *
 * Pasta temporária única por rodada autônoma, em `~/.cache/diaria-rodadas/{rodada}/`
 * (fora do `/tmp`, que no `300` é tmpfs). Clone, cópia do repo e cache de agente
 * moram ali; esta é a única limpeza deles. É o caminho permitido ao agente, que
 * tem `rm -rf` negado.
 *
 * Armadilhas cobertas:
 * - link `node_modules` apontando para o checkout principal: todo link simbólico
 *   é solto (`unlink`, nunca seguido) ANTES de qualquer remoção;
 * - caminho fora da área: só se aceita um filho direto da área; a área e a
 *   pasta não podem ser link; diretório em outro dispositivo (montagem) recusa.
 *
 * Uso:
 *   npx tsx scripts/cleanup-round-tmp.ts --round 261224 --create   # cria e imprime o caminho
 *   npx tsx scripts/cleanup-round-tmp.ts --round 261224 [--dry-run] [--report data/overnight/261224/report.md]
 *
 * `{rodada}` é o nome do diretório do `plan.json` (ex.: `261224`, `261224b`).
 * Saída: 0 limpo ou nada a limpar; 1 recusado ou falha.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import type { Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { getArg, hasFlag, isMainModule, applyCliAction, refuseDryRun } from "./lib/cli-args.ts";
import { resolveAgainstMainCheckout } from "./lib/main-checkout-root.ts";

const LOG_PREFIX = "[cleanup-round-tmp]";
const ROUND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const REPORT_START = "<!-- pasta-temporaria-da-rodada -->";
export const REPORT_END = "<!-- /pasta-temporaria-da-rodada -->";

export function defaultRoundTmpRoot(): string {
  return join(homedir(), ".cache", "diaria-rodadas");
}

/**
 * Aceita o nome da rodada ou o caminho absoluto da pasta. Lança para qualquer
 * coisa que não seja um filho direto de `root`.
 */
export function resolveRoundDir(input: string, root: string): string {
  const base = resolve(root);
  const target = resolve(base, input);
  const name = target.slice(dirname(target).length).replace(/^[\\/]/, "");
  if (dirname(target) !== base || !ROUND_NAME_RE.test(name)) {
    throw new Error(`recusado: "${input}" não é uma pasta de rodada dentro de ${base}`);
  }
  return target;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

export interface RoundScan {
  links: string[];
  bytes: number;
}

/**
 * Percorre `dir` sem seguir link: lista os links e soma o espaço ocupado.
 * Diretório ilegível lança: sem ver o conteúdo não há como garantir que os
 * links foram soltos.
 */
export function scanRoundDir(dir: string): RoundScan {
  const rootStat = lstatSync(dir);
  const links: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  const count = (st: Stats): void => {
    const key = `${st.dev}:${st.ino}`;
    if (st.ino && seen.has(key)) return;
    seen.add(key);
    bytes += st.blocks ? st.blocks * 512 : st.size;
  };
  count(rootStat);
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const name of readdirSync(current)) {
      const full = join(current, name);
      const st = lstatOrNull(full);
      if (!st) continue;
      count(st);
      if (st.isSymbolicLink()) links.push(full);
      else if (st.isDirectory()) {
        if (st.dev !== rootStat.dev) throw new Error(`recusado: ${full} está em outro dispositivo (montagem)`);
        stack.push(full);
      }
    }
  }
  return { links, bytes };
}

export interface RoundCleanupResult {
  dir: string;
  existed: boolean;
  unlinked: number;
  freedBytes: number;
}

export function cleanupRoundTmp(input: string, root: string, dryRun = false): RoundCleanupResult {
  const dir = resolveRoundDir(input, root);
  if (lstatOrNull(resolve(root))?.isSymbolicLink()) throw new Error(`recusado: a área ${root} é um link`);
  const st = lstatOrNull(dir);
  if (!st) return { dir, existed: false, unlinked: 0, freedBytes: 0 };
  if (!st.isDirectory()) throw new Error(`recusado: ${dir} não é um diretório real (link ou arquivo)`);
  const scan = scanRoundDir(dir);
  if (!dryRun) {
    // Falha num unlink lança e impede a remoção recursiva.
    for (const link of scan.links) unlinkSync(link);
    rmSync(dir, { recursive: true, force: true });
  }
  return { dir, existed: true, unlinked: scan.links.length, freedBytes: scan.bytes };
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(bytes / 1024 ** 2)} MB`;
}

export function reportSection(result: RoundCleanupResult): string {
  const body = result.existed
    ? `Liberados ${formatBytes(result.freedBytes)} (${result.dir}; ${result.unlinked} link(s) soltos antes da remoção).`
    : `Nada a limpar: ${result.dir} não existia.`;
  return `${REPORT_START}\n## Pasta temporária da rodada\n\n${body}\n${REPORT_END}\n`;
}

/** Substitui o bloco se já existir (rodar de novo não duplica). */
export function upsertReportSection(report: string, section: string): string {
  const start = report.indexOf(REPORT_START);
  const end = report.indexOf(REPORT_END);
  if (start >= 0 && end > start) {
    return report.slice(0, start) + section + report.slice(end + REPORT_END.length).replace(/^\n/, "");
  }
  return `${report.replace(/\n*$/, "")}\n\n${section}`;
}

function main(argv: string[]): number {
  // #17443: `--round X --help` ou um typo de `--dry-run` apagavam a pasta.
  const exit = applyCliAction(argv, {
    script: "scripts/cleanup-round-tmp.ts",
    booleans: ["create", "dry-run"],
    values: ["round", "report"],
    usage: [
      "uso: npx tsx scripts/cleanup-round-tmp.ts --round {rodada} [--create | --dry-run] [--report <caminho>] [--help | -h]",
      "Sem --create nem --dry-run APAGA a pasta temporária da rodada.",
    ].join("\n"),
  });
  if (exit !== null) return exit;
  const round = getArg(argv, "round");
  if (!round) {
    console.error(`${LOG_PREFIX} uso: --round {rodada} [--create | --dry-run] [--report caminho]`);
    return 1;
  }
  const root = defaultRoundTmpRoot();
  try {
    if (hasFlag(argv, "create")) {
      const dir = resolveRoundDir(round, root);
      mkdirSync(dir, { recursive: true });
      console.log(dir);
      return 0;
    }
    const dryRun = hasFlag(argv, "dry-run");
    const result = cleanupRoundTmp(round, root, dryRun);
    console.log(
      result.existed
        ? `${LOG_PREFIX} ${dryRun ? "--dry-run: liberaria" : "liberados"} ${formatBytes(result.freedBytes)} em ${result.dir} (${result.unlinked} link(s))`
        : `${LOG_PREFIX} nada a limpar: ${result.dir} não existe`,
    );
    const reportArg = getArg(argv, "report");
    if (reportArg && !dryRun) {
      const report = resolveAgainstMainCheckout(reportArg); // #18113
      if (existsSync(report)) writeFileSync(report, upsertReportSection(readFileSync(report, "utf8"), reportSection(result)));
      else console.error(`${LOG_PREFIX} aviso: relatório ${report} não existe; nada gravado`);
    }
    return 0;
  } catch (err) {
    console.error(`${LOG_PREFIX} ${(err as Error).message}`);
    return 1;
  }
}

if (isMainModule(import.meta.url) && refuseDryRun(process.argv.slice(2), "cleanup-round-tmp.ts", ["create"])) process.exit(2); // #17730
if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
