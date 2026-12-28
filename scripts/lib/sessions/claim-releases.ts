/**
 * scripts/lib/sessions/claim-releases.ts (#17445)
 *
 * Marcador de claim solta, em `data/sessions/.claim-releases/`. O sync de
 * `data/` pode trocar o registro da sessão por uma cópia anterior ao
 * `unclaim`; o marcador é um arquivo por liberação, nunca reescrito, então
 * versão antiga nenhuma o desfaz.
 *
 * O nome carrega tudo: `{sessionId}__{issue}__{ms}.json`, onde `ms` é o
 * `claimed_issues_at` da claim solta. Vale para claims feitas ATÉ `ms`:
 * reivindicar de novo grava um carimbo maior (`claimStampAfterReleases`,
 * mesmo com o relógio recuado) e passa. Compara só carimbos de
 * claim, nunca o relógio de quem lê.
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic-write.ts";
import type { SessionRecord } from "./types.ts";

const RELEASES_DIR = ".claim-releases";
/** Bem acima da retenção de claim e da idade máxima de sessão. */
const PRUNE_AFTER_MS = 30 * 24 * 60 * 60_000;

function prefixFor(sessionId: string, issue: number | string): string {
  return `${encodeURIComponent(sessionId)}__${encodeURIComponent(String(issue))}__`;
}

function releaseStamp(name: string): number {
  return Number(/__(\d+)\.json$/.exec(name)?.[1] ?? NaN);
}

/**
 * Carimbo de uma claim nova: `now`, ou 1 ms depois do maior marcador da mesma
 * sessão+issue. Sem isso, relógio que recua grava uma claim já filtrada.
 */
export function claimStampAfterReleases(
  sessionsDirPath: string,
  sessionId: string,
  issue: number | string,
  now: string,
): string {
  let names: string[];
  try {
    names = readdirSync(join(sessionsDirPath, RELEASES_DIR));
  } catch {
    return now; // sem diretório legível, a leitura também não filtra
  }
  const prefix = prefixFor(sessionId, issue);
  const floor = Math.max(...names.filter((n) => n.startsWith(prefix)).map((n) => releaseStamp(n) + 1));
  return floor > Date.parse(now) ? new Date(floor).toISOString() : now;
}

/**
 * Grava o marcador de cada issue solta. `copies` são os registros do grupo
 * (real + cópias de conflito): o carimbo é o da claim mais nova entre eles.
 * Lança se não conseguir gravar.
 */
export function writeClaimReleases(
  sessionsDirPath: string,
  sessionId: string,
  issues: readonly (number | string)[],
  copies: readonly SessionRecord[],
  now: string,
): void {
  const dir = join(sessionsDirPath, RELEASES_DIR);
  mkdirSync(dir, { recursive: true });
  for (const issue of issues) {
    const stamps = copies
      .map((r) =>
        Date.parse(
          (typeof issue === "number" ? r.claimed_issues_at : r.claimed_foreign_issues_at)?.[String(issue)] ?? "",
        ),
      )
      .filter(Number.isFinite);
    const ms = stamps.length > 0 ? Math.max(...stamps) : Date.parse(now);
    writeFileAtomic(join(dir, `${prefixFor(sessionId, issue)}${ms}.json`), "{}", { fsync: false });
  }
  prune(dir, Date.parse(now));
}

function prune(dir: string, nowMs: number): void {
  try {
    // Idade do marcador (mtime), não a da claim que o nome carrega.
    for (const name of readdirSync(dir)) {
      const file = join(dir, name);
      if (nowMs - statSync(file).mtimeMs > PRUNE_AFTER_MS) rmSync(file, { force: true });
    }
  } catch {
    // poda é melhor-esforço
  }
}

/**
 * Tira de um registro lido de `recordPath` as claims já soltas. Devolve o
 * próprio objeto quando não há o que tirar.
 */
export function withoutReleasedClaims<T>(recordPath: string, value: T): T {
  const record = value as SessionRecord | null;
  if (!record?.sessionId || !(record.claimed_issues?.length || record.claimed_foreign_issues?.length)) return value;
  const dir = join(dirname(recordPath), RELEASES_DIR);
  if (!existsSync(dir)) return value;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    process.stderr.write(
      `session-registry: não li "${dir}" (${(e as Error).message}) — claim já solta pode reaparecer (#17445).\n`,
    );
    return value;
  }

  let changed = false;
  const filter = <K extends number | string>(claims: K[] | undefined, at: Record<string, string>): K[] | undefined =>
    claims?.filter((issue) => {
      const prefix = prefixFor(record.sessionId, issue);
      const released = names.filter((n) => n.startsWith(prefix)).map(releaseStamp);
      const claimedAt = Date.parse(at[String(issue)] ?? "");
      if (!released.some((ms) => !Number.isFinite(claimedAt) || claimedAt <= ms)) return true;
      delete at[String(issue)];
      changed = true;
      return false;
    });

  const at = { ...(record.claimed_issues_at ?? {}) };
  const foreignAt = { ...(record.claimed_foreign_issues_at ?? {}) };
  const claimed = filter(record.claimed_issues, at);
  const foreign = filter(record.claimed_foreign_issues, foreignAt);
  if (!changed) return value;
  return {
    ...record,
    ...(claimed ? { claimed_issues: claimed, claimed_issues_at: at } : {}),
    ...(foreign ? { claimed_foreign_issues: foreign, claimed_foreign_issues_at: foreignAt } : {}),
  } as T;
}
