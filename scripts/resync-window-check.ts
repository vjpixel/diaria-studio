/**
 * resync-window-check.ts (#17221)
 *
 * Diz ao `scripts/systemd/gdrive-bisync.sh` se o `--resync` MANUAL de data/
 * pode começar: não pode com rodada ativa (overnight, develop, contínuo)
 * gravando em data/. Só lê o registro de sessões; não grava nada.
 *
 * Exit 0 = nenhuma rodada ativa. Exit 10 = há rodada ativa. Exit 20 = "não
 * sei" (registro ausente ou ilegível); o chamador trata qualquer outro exit
 * como 20. O stdout diz quem segura e o que só é informativo.
 *
 * "Ativa" = registro sem `stale` (heartbeat dentro de `softStaleMsForKind`):
 * sessão morta fica listada por 24h e não pode segurar o resync esse tempo
 * todo. Sessão `interactive` nunca segura (quem roda o resync costuma ser
 * uma), só é citada.
 *
 * Uso: npx tsx scripts/resync-window-check.ts [--root DIR] [--ignore-session=ID]
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isMainModule } from "./lib/cli-args.ts";
import { checkSessionsScanHealth } from "./lib/sessions/registry.ts";
import { listSessionJsonFiles, sessionsDir } from "./lib/sessions/store.ts";
import { listActiveSessions } from "./lib/session-registry.ts";
import { isSyncConflictCopyName } from "./lib/sync-conflict-copy.ts";

export const EXIT_CLEAR = 0;
export const EXIT_BUSY = 10;
export const EXIT_UNKNOWN = 20;

/** `continuo-review` é parte do contínuo e grava o mesmo registro. */
const ROUND_KINDS = new Set(["overnight", "develop", "continuo", "continuo-review"]);
const ROUND_FILE_RE = /^(overnight|develop|continuo|continuo-review)-.*\.json$/;

export interface ResyncWindow {
  code: number;
  lines: string[];
}

export function evaluateResyncWindow(
  repoRoot: string,
  opts: { ignoreSessions?: readonly string[]; now?: number } = {},
): ResyncWindow {
  const now = opts.now ?? Date.now();
  const dir = sessionsDir(repoRoot);
  const unknown = (why: string): ResyncWindow => ({ code: EXIT_UNKNOWN, lines: [why] });

  // Ausente (worktree, clone, junction caída) não é "nenhuma sessão".
  if (!existsSync(dir)) return unknown(`registro de sessões ausente: ${dir}`);
  const health = checkSessionsScanHealth(repoRoot, { quiet: true });
  if (!health.ok) return unknown(`registro de sessões ilegível: ${dir} (${health.error})`);

  // `listActiveSessions` pula arquivo corrompido em silêncio; aqui ele poderia
  // ser justamente a rodada ativa.
  for (const name of listSessionJsonFiles(repoRoot)) {
    if (!ROUND_FILE_RE.test(name) || isSyncConflictCopyName(name)) continue;
    try {
      JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      return unknown(`registro de sessão ilegível: ${join(dir, name)}`);
    }
  }

  const ignored = new Set(opts.ignoreSessions ?? []);
  const holding: string[] = [];
  const notes: string[] = [];
  for (const s of listActiveSessions(repoRoot, now)) {
    const minutes = Math.max(0, Math.round((now - Date.parse(s.lastHeartbeat ?? s.startedAt)) / 60_000));
    const who = `${s.kind} ${s.sessionId} (máquina ${s.machineTag}, último sinal há ${minutes} min)`;
    if (ignored.has(s.sessionId)) notes.push(`ignorada por --ignore-session: ${who}`);
    else if (s.stale) notes.push(`sem sinal recente, não segura: ${who}`);
    else if (ROUND_KINDS.has(s.kind)) holding.push(`rodada ativa: ${who}`);
    else notes.push(`sessão interativa aberta, não segura (evite gravar em data/ durante o resync): ${who}`);
  }
  return { code: holding.length > 0 ? EXIT_BUSY : EXIT_CLEAR, lines: [...holding, ...notes] };
}

if (isMainModule(import.meta.url)) {
  let root = resolve(import.meta.dirname, "..");
  const ignoreSessions: string[] = [];
  const argv = process.argv.slice(2);
  let result: ResyncWindow | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--root" && argv[i + 1]) root = resolve(argv[++i]);
    else if (a.startsWith("--ignore-session=")) ignoreSessions.push(a.slice("--ignore-session=".length));
    else result = { code: EXIT_UNKNOWN, lines: [`argumento desconhecido: ${a}`] };
  }
  try {
    result ??= evaluateResyncWindow(root, { ignoreSessions });
  } catch (e) {
    result = { code: EXIT_UNKNOWN, lines: [`falha ao ler o registro de sessões: ${(e as Error).message}`] };
  }
  for (const line of result.lines) console.log(line);
  process.exitCode = result.code;
}
