// .claude/hooks/lib/hook-run-log-writer.mjs (#17681)
//
// Filho `detached` de `persistHookRunLog`: é quem toca `data/`. Disco travado
// prende este processo, não o hook.
// argv: raiz do repo, evento (JSON) e marcador de vaga (apagado ao sair).

import { unlinkSync } from "node:fs";
import { drainHookRunLogSpool, hookDataSyncMode, writeHookRunLogLine } from "./hook-run-log.mjs";

const [, , repoRoot, event, marker] = process.argv;
try {
  writeHookRunLogLine(repoRoot, JSON.parse(event));
  // Sob a suíte, o spool do tmpdir é o da máquina e aponta para `data/` real.
  if (!hookDataSyncMode()) drainHookRunLogSpool();
} catch {
  // ninguém lê a saída deste processo
}
try { if (marker) unlinkSync(marker); } catch { /* já recolhido */ }
