// .claude/hooks/lib/hook-block-log-writer.mjs (#16655)
//
// Filho `detached` de `logHookBlock`: é o único que toca `data/` (link para o
// Drive). Disco travado prende este processo, não o que decide o deny.
// argv: evento (JSON só com texto do código-fonte), raiz explícita ou "" e
// marcador de vaga (apagado ao sair). Grava ele mesmo, sem outro processo.

import { unlinkSync } from "node:fs";
import { hookBlockLogRoot } from "./hook-block-log.mjs";
import { drainHookRunLogSpool, hookDataSyncMode, hookRunLogEvent, writeHookRunLogLine } from "./hook-run-log.mjs";

const [, , event, explicitRoot, marker] = process.argv;
try {
  const details = JSON.parse(event);
  const root = hookBlockLogRoot({ DIARIA_HOOK_BLOCK_LOG_ROOT: explicitRoot });
  if (root !== null) writeHookRunLogLine(root, hookRunLogEvent(details.hook, "info", "hook_block", details));
  // Sob a suíte, o spool do tmpdir é o da máquina e aponta para `data/` real.
  if (!hookDataSyncMode()) drainHookRunLogSpool();
} catch {
  // ninguém lê a saída deste processo
}
try { if (marker) unlinkSync(marker); } catch { /* já recolhido */ }
