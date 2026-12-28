/**
 * temp-dir.ts (#16932) — `mkdtemp` em `tmpdir()` que é apagado quando o
 * processo do arquivo de teste sai, sem depender de `after` em cada caso.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const created: string[] = [];

export function tempDir(prefix: string): string {
  if (created.length === 0) {
    process.once("exit", () => {
      for (const dir of created) {
        try {
          rmSync(dir, { recursive: true, force: true });
        } catch (e) {
          console.warn(`[temp-dir] sobrou ${dir}: ${(e as Error).message}`);
        }
      }
    });
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
}
