/**
 * atomic-write.ts (#1132 P2.3)
 *
 * Helper pra writes atômicos de outputs críticos do pipeline. Padrão:
 *   1. Escreve em temp file (`{target}.tmp-{rand}`)
 *   2. fsync pra garantir flush no disco
 *   3. rename atômico pra `{target}` (atômico em POSIX + NTFS)
 *
 * Razão: kill mid-write (Ctrl-C, crash, OOM) deixa output parcial que
 * confunde resume detector + downstream parsers. Atomic write garante que
 * `target` é ou (a) versão anterior ou (b) versão completa nova — nunca
 * partial.
 *
 * Trade-offs:
 * - Custo: ~2× syscalls vs `writeFileSync` direto. Insignificante pros
 *   outputs do pipeline (~KB-MB cada, baixa frequência).
 * - Não cobre directório (não cria dirs faltantes). Caller garante parent.
 *
 * Aplicado em outputs críticos: `01-categorized.json/.md`, `01-approved.json`,
 * `02-reviewed.md`, `03-social.md`, `05-published.json`, `06-social-published.json`,
 * `06-public-images.json`.
 */

import {
  writeFileSync,
  closeSync,
  openSync,
  fsyncSync,
  renameSync,
  existsSync,
  unlinkSync,
  readFileSync,
  statSync,
  chmodSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Gera um suffix tmp único — combina pid + epoch + random pra evitar colisão
 * entre processos concorrentes (raros mas possíveis em test runs paralelos).
 */
function tmpSuffix(): string {
  return `tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface AtomicWriteOptions {
  /** Encoding (default "utf8"). Pra binário, passar string mais explícita ou usar Buffer. */
  encoding?: BufferEncoding;
  /**
   * Se `true` (default), executa fsync no temp antes do rename. Garante
   * que bytes estão no disco antes do swap atômico. Pode desabilitar pra
   * outputs onde performance importa mais que durability (raro).
   */
  fsync?: boolean;
  /**
   * Permissão do arquivo criado (ex.: `0o600` para token, #16190). O temp é
   * criado já com ela, então nunca existe uma janela legível por outros
   * usuários. Ausente: preserva a permissão do arquivo que está sendo
   * substituído (#16377; sem isso o rename trocava um 0600 por um arquivo com
   * a umask, em geral 0644); arquivo novo usa o default do `writeFileSync`.
   * No Windows a preservação não se aplica.
   */
  mode?: number;
}

/** Permissão do arquivo que vai ser substituído; `undefined` no Windows ou se não existe. */
function existingMode(path: string): number | undefined {
  if (process.platform === "win32") return undefined;
  try {
    return statSync(path).mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/**
 * Escreve `content` em `targetPath` atomicamente.
 *
 * Implementação: `writeFileSync(tmpPath, content)` → `fsync(fd)` → `rename(tmpPath, targetPath)`.
 * Se qualquer passo falhar, tenta limpar `tmpPath` antes de re-lançar.
 *
 * @param targetPath caminho final do arquivo (absoluto recomendado)
 * @param content conteúdo a escrever (string ou Buffer)
 * @param opts encoding + fsync flag
 * @throws Error propagado de qualquer syscall que falhar; tmp file é cleanupped
 */
export function writeFileAtomic(
  targetPath: string,
  content: string | Buffer,
  opts: AtomicWriteOptions = {},
): void {
  const encoding = opts.encoding ?? "utf8";
  const wantFsync = opts.fsync ?? true;

  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  const tmpPath = resolve(dir, `.${absTarget.split(/[\\/]/).pop()}.${tmpSuffix()}`);

  try {
    const mode = opts.mode ?? existingMode(absTarget);
    // Permissão herdada leva `| 0o200`, porque o fsync abaixo abre o temp para
    // escrita. A pedida em `opts.mode` vai crua: 0444 segue recusando a escrita
    // (contrato de monthly-produto-box.ts, #16173).
    const tmpMode = opts.mode ?? (mode !== undefined ? mode | 0o200 : undefined);
    const modeOpt = tmpMode !== undefined ? { mode: tmpMode } : {};
    if (typeof content === "string") {
      writeFileSync(tmpPath, content, { encoding, ...modeOpt });
    } else {
      writeFileSync(tmpPath, content, modeOpt);
    }

    if (wantFsync) {
      // Open com 'r+' (read-write) pra suportar fsync em Windows.
      // 'r' readonly retorna EPERM em fsync no NTFS.
      const fd = openSync(tmpPath, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }

    // #16377: o mode da criação passa pela umask; o chmod deixa exato. Falha
    // (filesystem sem permissões POSIX) não perde a escrita: o temp já nasceu
    // com permissão igual ou menor que a pedida, salvo o bit de escrita do dono.
    if (mode !== undefined && process.platform !== "win32") {
      try {
        chmodSync(tmpPath, mode);
      } catch (e) {
        console.error(`[atomic-write] aviso: permissão de ${absTarget} não ajustada (${(e as Error).message}).`);
      }
    }

    // #1269: retry rename em EPERM (Windows + race do sync de data/; na época,
    // OneDrive). Com o OneDrive, o cliente segurava o target file por ~100-500ms durante operações de sync; rename
    // atômico falha com EPERM nesse window. 3 tentativas com exponential
    // backoff (100/500/2000ms) cobrem a maioria dos casos sem afetar perf
    // no caminho feliz (1ª tentativa quase sempre passa).
    renameWithRetry(tmpPath, absTarget);
  } catch (err) {
    // Cleanup temp file em caso de falha
    if (existsSync(tmpPath)) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Não-bloqueante — tmp lixo é menos pior que crash
      }
    }
    throw err;
  }
}

/**
 * Rename com retry em EPERM (#1269). Outros erros propagam imediato — só
 * EPERM/EBUSY/EACCES têm evidência empírica de serem transientes
 * (race com o cliente de sync de `data/`).
 *
 * `renameFn` é injetável pra testabilidade — default é `renameSync` de
 * node:fs. Tests passam mocks que falham N vezes antes de passar.
 */
export function renameWithRetry(
  src: string,
  dst: string,
  attempts: number[] = [0, 100, 500, 2000],
  renameFn: (s: string, d: string) => void = renameSync,
): void {
  let lastErr: unknown = null;
  for (let i = 0; i < attempts.length; i++) {
    if (attempts[i] > 0) {
      // Busy-wait sync (Atomics.wait não disponível em main thread).
      const deadline = Date.now() + attempts[i];
      while (Date.now() < deadline) { /* spin */ }
    }
    try {
      renameFn(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
        // Não é race transiente — propaga imediato
        throw err;
      }
      // Última tentativa? propaga
      if (i === attempts.length - 1) throw err;
    }
  }
  throw lastErr; // unreachable mas TS feliz
}

/**
 * Variante async (não bloqueante) usando fs/promises. Mesma semântica que
 * `writeFileAtomic` mas em promise chain.
 *
 * Não é estritamente necessário pra outputs pequenos do pipeline (sync é OK
 * dado tamanho ~KB-MB), mas exportado pra consumidores que precisam.
 */
export async function writeFileAtomicAsync(
  targetPath: string,
  content: string | Buffer,
  opts: AtomicWriteOptions = {},
): Promise<void> {
  // Implementação simples: delega pra sync wrapped em Promise (pode evoluir
  // pra fs.promises real se profile indicar gargalo).
  return new Promise<void>((resolveP, rejectP) => {
    try {
      writeFileAtomic(targetPath, content, opts);
      resolveP();
    } catch (err) {
      rejectP(err);
    }
  });
}

/**
 * Variante de `writeFileAtomic` que só toca o filesystem quando `content`
 * difere do que já está em `targetPath` (#5102). Motivação: outputs
 * DETERMINÍSTICOS (regenerados do zero a cada chamada, ex: o manifesto de
 * `extract-hub-facts.ts`) que algum caller usa como sinal de "quando foi a
 * última mudança REAL de conteúdo" via mtime — um `writeFileAtomic`
 * incondicional bumpa o mtime toda vez, mesmo sem mudança de conteúdo,
 * destruindo esse sinal (um relatório gerado ONTEM sempre pareceria "mais
 * antigo que o manifesto de agora", mesmo que o conteúdo do manifesto seja
 * idêntico ao de ontem).
 *
 * Retorna `true` se escreveu (arquivo ausente ou conteúdo divergente),
 * `false` se pulou (conteúdo idêntico — mtime preservado). Leitura do
 * arquivo existente é best-effort: qualquer erro (ENOENT, permissão,
 * conteúdo binário incompatível com `opts.encoding`) é tratado como "não dá
 * pra comparar" → escreve normalmente (mesmo fail-open de `writeFileAtomic`
 * em si, que também não silencia erros de escrita).
 */
export function writeFileAtomicIfChanged(
  targetPath: string,
  content: string,
  opts: AtomicWriteOptions = {},
): boolean {
  const absTarget = resolve(targetPath);
  if (existsSync(absTarget)) {
    try {
      const existing = readFileSync(absTarget, { encoding: opts.encoding ?? "utf8" });
      if (existing === content) return false;
    } catch {
      // Não deu pra comparar — cai no caminho normal de escrita abaixo.
    }
  }
  writeFileAtomic(absTarget, content, opts);
  return true;
}
