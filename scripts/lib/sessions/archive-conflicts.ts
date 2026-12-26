/**
 * scripts/lib/sessions/archive-conflicts.ts (#16848)
 *
 * Move para `data/sessions/_conflitos-{AAMMDD}/` as cópias `.conflictN` de
 * registro de sessão DESTE host que o original já supera. O bisync do `300`
 * gera essas cópias em série enquanto a sessão bate heartbeat (conflito falso,
 * diagnóstico na issue). Só `rename`: nada é apagado nem sobrescrito.
 *
 * A cópia só sai quando a união que o read-path faz (`mergeSessionRecords`)
 * é a mesma com ou sem ela: heartbeat não mais novo, claims contidas nas do
 * original, sem timestamp de claim mais antigo, histórico `*_ever` contido no
 * do original, sem `merge_grant` vivo nem `endedAt` que só ela tenha. Na dúvida
 * (ilegível, outro host, sem original), fica onde está.
 *
 * Fora de `scripts/lib/sessions/`, importe de `session-registry.ts`.
 */

import { existsSync, mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ARCHIVE_DIR_PREFIX, brtStampAAMMDD, conflictChainOriginalName, isRcloneConflictName } from "../sync-conflict-copy.ts";
import { isMergeGrantLive } from "./merge-grant.ts";
import { listSessionFiles, machineTag, readJsonSafe, sessionsDir, warnIoError } from "./store.ts";
import type { SessionRecord } from "./types.ts";

export interface ArchiveConflictEntry {
  /** Nome da cópia em `data/sessions/`. */
  copy: string;
  original: string;
  /** `failed`: elegível, mas a movida deu erro. */
  action: "archived" | "kept" | "failed";
  reason: string;
  /** Caminho de destino, só quando `action === "archived"`. */
  to?: string;
}

export interface ArchiveConflictOptions {
  now?: number;
  /** Default `machineTag()` local. */
  localMachineTag?: string;
}

const heartbeatMs = (r: SessionRecord): number => Date.parse(r.lastHeartbeat ?? r.startedAt ?? "");

/** Claims de `copy` que o `original` não tem, ou tem com timestamp mais novo. */
function lostClaim<K extends number | string>(
  copyClaims: readonly K[] | undefined,
  originalClaims: readonly K[] | undefined,
  copyAt: Record<string, string> | undefined,
  originalAt: Record<string, string> | undefined,
): string | null {
  const have = new Set(originalClaims ?? []);
  for (const claim of copyClaims ?? []) {
    if (!have.has(claim)) return `claim ${claim} só existe na cópia`;
    const at = copyAt?.[String(claim)];
    // A união guarda o timestamp MAIS ANTIGO (#6436): tirar a cópia não pode rejuvenescer a claim.
    if (at && !(Date.parse(originalAt?.[String(claim)] ?? "") <= Date.parse(at))) {
      return `a cópia guarda o início mais antigo da claim ${claim}`;
    }
  }
  return null;
}

/** Por que a cópia precisa ficar; `null` quando o original já a supera. @pure */
export function conflictCopyRetentionReason(
  original: SessionRecord,
  copy: SessionRecord,
  localTag: string,
  now: number,
): string | null {
  if (original.machineTag !== localTag || copy.machineTag !== localTag) return "registro de outro host";
  if (copy.sessionId !== original.sessionId || copy.kind !== original.kind) return "identidade diferente da do original";
  if (!(heartbeatMs(copy) <= heartbeatMs(original))) return "heartbeat mais novo que o do original (ou ilegível)";
  const claim =
    lostClaim(copy.claimed_issues, original.claimed_issues, copy.claimed_issues_at, original.claimed_issues_at) ??
    lostClaim(
      copy.claimed_foreign_issues,
      original.claimed_foreign_issues,
      copy.claimed_foreign_issues_at,
      original.claimed_foreign_issues_at,
    );
  if (claim) return claim;
  // A união também soma o histórico `*_ever` (claim já solta continua nele).
  for (const field of ["claimed_issues_ever", "claimed_foreign_issues_ever"] as const) {
    const have = new Set<number | string>(original[field] ?? []);
    const lost = (copy[field] ?? []).find((c) => !have.has(c));
    if (lost !== undefined) return `claim ${lost} só existe no ${field} da cópia`;
  }
  if (copy.endedAt && !(Date.parse(original.endedAt ?? "") >= Date.parse(copy.endedAt))) {
    return "carimbo de `end` que o original não tem";
  }
  const grant = copy.merge_grant;
  if (grant) {
    const own = original.merge_grant;
    const same =
      own && own.grantedBy === grant.grantedBy && own.grantedTo === grant.grantedTo && own.grantedAt === grant.grantedAt;
    // Mesmo grant consumido só na cópia e ainda no prazo: ela é a prova de consumo.
    const inTtl = isMergeGrantLive({ ...grant, consumedAt: undefined }, grant.grantedTo, now);
    if (inTtl && (!same || (grant.consumedAt && !own?.consumedAt))) return "merge_grant no prazo que o original não reproduz";
  }
  return null;
}

/** Destino livre em `dir`: o rclone reusa o número `N` depois que a cópia sai. */
function freeDestination(dir: string, name: string): string {
  let dest = join(dir, name);
  for (let i = 2; existsSync(dest); i++) dest = join(dir, `${name}-${i}`);
  return dest;
}

function run(repoRoot: string, opts: ArchiveConflictOptions, apply: boolean): ArchiveConflictEntry[] {
  const now = opts.now ?? Date.now();
  const localTag = opts.localMachineTag ?? machineTag();
  const dir = sessionsDir(repoRoot);
  const archiveDir = join(dir, `${ARCHIVE_DIR_PREFIX}${brtStampAAMMDD(now)}`);
  const results: ArchiveConflictEntry[] = [];

  for (const name of listSessionFiles(repoRoot).filter(isRcloneConflictName).sort()) {
    // Cadeia inteira (`x.json.conflict1.conflict2`), que a listagem por `.json` não vê.
    const original = conflictChainOriginalName(name);
    if (!original?.endsWith(".json")) continue;
    const keep = (reason: string) => results.push({ copy: name, original, action: "kept", reason });
    const originalRecord = readJsonSafe<SessionRecord>(join(dir, original));
    if (!originalRecord?.sessionId) {
      keep("original ausente ou ilegível: a cópia pode ser a única");
      continue;
    }
    const copyRecord = readJsonSafe<SessionRecord>(join(dir, name));
    if (!copyRecord?.sessionId) {
      keep("cópia ilegível");
      continue;
    }
    const why = conflictCopyRetentionReason(originalRecord, copyRecord, localTag, now);
    if (why) {
      keep(why);
      continue;
    }
    const dest = freeDestination(archiveDir, name);
    if (apply) {
      try {
        mkdirSync(archiveDir, { recursive: true });
        renameSync(join(dir, name), dest);
      } catch (e) {
        warnIoError(join(dir, name), e);
        results.push({ copy: name, original, action: "failed", reason: "falha ao mover (próxima execução retenta)" });
        continue;
      }
    }
    results.push({ copy: name, original, action: "archived", reason: "superada pelo original", to: dest });
  }
  return results;
}

/** Só leitura: o que `archiveSupersededConflictCopies` faria. */
export function planArchiveSupersededConflictCopies(repoRoot: string, opts: ArchiveConflictOptions = {}): ArchiveConflictEntry[] {
  return run(repoRoot, opts, false);
}

export function archiveSupersededConflictCopies(repoRoot: string, opts: ArchiveConflictOptions = {}): ArchiveConflictEntry[] {
  return run(repoRoot, opts, true);
}
