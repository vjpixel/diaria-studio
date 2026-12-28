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

const LOCK_TMPDIR_ENV = "DIARIA_LOCK_TMPDIR";

/**
 * Diretório de lock entre processos: sempre o temporário original, mesmo depois
 * da troca. Se cada processo travasse no seu, o lock não excluiria ninguém.
 */
export function lockTmpDir(env: NodeJS.ProcessEnv = process.env): string {
  return env[LOCK_TMPDIR_ENV] || tmpdir();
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
    env[LOCK_TMPDIR_ENV] ??= current;
    env.TMPDIR = fallback;
    return `${current} não aceita escrita (${reason}); TMPDIR desta execução é ${fallback} (#17453)`;
  }
}
