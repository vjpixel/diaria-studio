#!/usr/bin/env node
/** #14566: hourly server task; local state deliberately outside synced data/. */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyAlarmReconciliation, loadAlarmIssuesState, saveAlarmIssuesState, saveState } from "./lib/alarm-issues.ts";
import { applyCliAction, type CliSpec, hasFlag, isMainModule } from "./lib/cli-args.ts";
import { dataConflictFindings, rcloneVersionWarning, scanDataConflicts } from "./lib/data-conflict-alarm.ts";
import { resolveRcloneBin } from "./lib/gdrive-quota.ts";

export const CLI_SPEC: CliSpec = {
  script: "scripts/data-conflict-alarm.ts",
  booleans: ["dry-run"],
};

export function loadConflictSnapshot(path: string): string[] {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(value) || !value.every(p => typeof p === "string")) throw new Error("snapshot inválido");
    return value;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}

/** Mesmo binário do `gdrive-bisync.sh`; `null` se não der para executá-lo. */
export function readRcloneVersion(bin = resolveRcloneBin()): string | null {
  try {
    return execFileSync(bin, ["version"], { encoding: "utf8", timeout: 30_000 });
  } catch (e) {
    console.error("data-conflict-alarm: rclone version falhou:", (e as Error).message);
    return null;
  }
}

export function main(argv = process.argv.slice(2)): void {
  const exit = applyCliAction(argv, CLI_SPEC);
  if (exit !== null) { process.exitCode = exit; return; }
  if (hostname().toLowerCase() !== "300") { console.log("data-conflict-alarm: somente no 300"); return; }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const stateDir = join(homedir(), ".cache", "diaria", "data-conflict-alarm");
  const snapshotPath = join(stateDir, "snapshot.json");
  const current = scanDataConflicts(join(root, "data"));
  const rcloneWarning = current.length ? rcloneVersionWarning(readRcloneVersion()) : null;
  const findings = dataConflictFindings(current, loadConflictSnapshot(snapshotPath), rcloneWarning);
  if (hasFlag(argv, "dry-run")) { console.log(JSON.stringify(findings, null, 2)); return; }
  const statePath = join(stateDir, "issues.json");
  const result = applyAlarmReconciliation(findings, loadAlarmIssuesState(statePath), { cwd: root, closeAfterRuns: 2 });
  saveAlarmIssuesState(result.nextState, statePath);
  if (result.findingOutcomes.some(o => o.action === "failed")) throw new Error("falha ao entregar alarme; snapshot preservado para retry");
  saveState(current, snapshotPath);
}
if (isMainModule(import.meta.url)) {
  try { main(); } catch (e) { console.error("data-conflict-alarm:", e); process.exitCode = 1; }
}
