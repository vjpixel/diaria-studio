// (#16639/#16629) "Esta chamada pertence à rodada /diaria-overnight em fase
// autônoma?", compartilhado pelos hooks que impedem a rodada de esperar o
// editor (`deny-permission-overnight-autonomous.mjs` e
// `block-text-question-overnight-autonomous.mjs`).
//
// Mais estrito que o guard do AskUserQuestion: exige que o marker tenha
// `session_id` IGUAL ao da chamada. Marker anônimo (formato pré-#5156) não
// casa, porque negar permissão ou devolver o turno em outra sessão da máquina,
// com o editor presente, seria pior que o comportamento atual. Subagentes da
// rodada herdam o `session_id` do coordenador (#7712; conferido no
// PermissionRequest com o Claude Code 2.1.354).

import { execFileSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  localMachineTag,
  readActiveMarkers,
  shouldBlockAskUserQuestion,
} from "../block-askuserquestion-overnight-autonomous.mjs";

export { localMachineTag, shouldBlockAskUserQuestion };

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Raiz do checkout principal a partir do projeto da sessão
 * (`CLAUDE_PROJECT_DIR`, que o Claude Code exporta para os hooks; sem ela, de
 * onde o hook mora), nunca do cwd da chamada: subagente em worktree de outro
 * repo (diaria-design) teria outro cwd e o marker não seria achado.
 */
export function studioRootFromHook() {
  const base = process.env.CLAUDE_PROJECT_DIR || join(HERE, "..", "..", "..");
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: base,
      encoding: "utf8",
      timeout: 5_000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return dirname(resolvePath(base, gitDir));
  } catch {
    return base;
  }
}

export function isOwnAutonomousRound(
  sessionId,
  { repoRoot = studioRootFromHook(), machineTag = localMachineTag(), now = Date.now() } = {},
) {
  if (!sessionId) return false;
  return readActiveMarkers(repoRoot, machineTag).some(
    (m) => m.session_id === sessionId && shouldBlockAskUserQuestion(m, now, sessionId),
  );
}
