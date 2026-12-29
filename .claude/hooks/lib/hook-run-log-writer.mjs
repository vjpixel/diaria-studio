// .claude/hooks/lib/hook-run-log-writer.mjs (#17681)
//
// Filho `detached` de `persistHookRunLog`: é quem toca `data/`. Disco travado
// prende este processo, não o hook.
// argv: raiz do repo e evento (JSON).

import { writeHookRunLogLine } from "./hook-run-log.mjs";

const [, , repoRoot, event] = process.argv;
try {
  writeHookRunLogLine(repoRoot, JSON.parse(event));
} catch {
  // ninguém lê a saída deste processo
}
