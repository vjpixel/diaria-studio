// .claude/hooks/lib/hook-block-log-writer.mjs (#16655)
//
// Filho `detached` de `logHookBlock`: é o único que toca `data/` (link para o
// Drive). Disco travado prende este processo, não o que decide o deny.
// argv: evento (JSON só com texto do código-fonte) e raiz explícita ou "".

import { hookBlockLogRoot } from "./hook-block-log.mjs";
import { appendHookRunLog } from "./hook-run-log.mjs";

const [, , event, explicitRoot] = process.argv;
try {
  const details = JSON.parse(event);
  const root = hookBlockLogRoot({ DIARIA_HOOK_BLOCK_LOG_ROOT: explicitRoot });
  if (root !== null) appendHookRunLog(root, details.hook, "info", "hook_block", details);
} catch {
  // ninguém lê a saída deste processo
}
