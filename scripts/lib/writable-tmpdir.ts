/**
 * scripts/lib/writable-tmpdir.ts (#17453)
 *
 * No `300`, /tmp é tmpfs com cota por usuário: ao bater nela, toda escrita dá
 * EDQUOT mesmo com espaço livre no `df`. Quem precisa rodar assim mesmo troca
 * o `TMPDIR` por um diretório em disco.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

/** Escrita pequena ainda passa perto da cota; a sondagem exige folga real. */
export const TMP_PROBE_BYTES = 4 * 1024 * 1024;

export function fallbackTmpDir(): string {
  return join(homedir(), ".cache", "diaria", "tmp");
}

/** O caminho de `localLockDir`, sem criar a pasta: para constante de módulo (#17504). */
export function localLockDirPath(home: string = homedir()): string {
  return join(home, ".cache", "diaria", "locks");
}

/**
 * Diretório dos locks locais da máquina: fixo e em disco, para que todo processo
 * trave no mesmo lugar, com ou sem troca de `TMPDIR`, e a cota do /tmp não
 * impeça o lock.
 */
export function localLockDir(home: string = homedir()): string {
  const dir = localLockDirPath(home);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // quem for travar reporta o erro.
  }
  return dir;
}

export type ProbeFn = (dir: string) => void;

function defaultProbe(dir: string): void {
  const file = join(dir, `diaria-tmp-probe-${process.pid}-${Date.now()}`);
  try {
    writeFileSync(file, Buffer.alloc(TMP_PROBE_BYTES));
  } finally {
    rmSync(file, { force: true });
  }
}

/**
 * Se o diretório temporário não aceita escrita, aponta `env.TMPDIR` para a
 * reserva (processos filhos herdam). Devolve o aviso para o log, ou `null`
 * quando está tudo bem. Nunca lança.
 */
export function useWritableTmpDir(
  opts: { env?: NodeJS.ProcessEnv; current?: string; fallback?: string; probe?: ProbeFn } = {},
): string | null {
  const env = opts.env ?? process.env;
  const current = opts.current ?? tmpdir();
  const probe = opts.probe ?? defaultProbe;
  try {
    probe(current);
    return null;
  } catch (e) {
    const reason = (e as Error).message;
    const fallback = opts.fallback ?? fallbackTmpDir();
    try {
      mkdirSync(fallback, { recursive: true });
      probe(fallback);
    } catch (e2) {
      return `${current} não aceita escrita (${reason}) e a reserva ${fallback} também não (${(e2 as Error).message}); seguindo assim mesmo (#17453)`;
    }
    env.TMPDIR = fallback;
    return `${current} não aceita escrita (${reason}); TMPDIR desta execução é ${fallback} (#17453)`;
  }
}
