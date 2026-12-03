/** #14698: cada máquina escreve seu próprio JSONL; leitores unem legado,
 * shards e cópias de conflito sem reescrever fontes sincronizadas pelo Drive. */
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { rcloneConflictOriginalName } from "./sync-conflict-copy.ts";

export function readSessionLifecycleLog(logPath: string): string {
  const dir = dirname(logPath);
  const base = basename(logPath);
  const stem = base.replace(/\.jsonl$/, "");
  const paths = new Set([logPath]);
  try {
    for (const name of readdirSync(dir).sort()) {
      const original = rcloneConflictOriginalName(name) ?? name;
      if (original === base || (original.startsWith(`${stem}.`) && original.endsWith(".jsonl"))) {
        paths.add(join(dir, name));
      }
    }
  } catch { /* diretório ausente: evidência opcional */ }
  const lines = new Set<string>();
  for (const path of paths) {
    try {
      for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
        if (line.trim()) lines.add(line.trim());
      }
    } catch { /* uma fonte ilegível não apaga as demais */ }
  }
  return [...lines].join("\n");
}
