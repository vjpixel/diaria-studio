/**
 * agy-version.ts (#17705): idade e versão do `agy` instalado, lidas só de
 * arquivos locais, sem rodar o CLI nem tocar a rede. É aviso, nunca bloqueio.
 *
 * As chamadas com HOME isolado desligam a atualização automática (#17689), então
 * a máquina que só roda automação precisa de `agy update` à mão.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { isTestSuite } from "./test-context-guard.ts";

/**
 * Dias sem atualizar nem confirmar que é a última. O `agy` publica versões a
 * cada 1 ou 2 dias (1.6.1 a 1.6.5 entre 22 e 29/12/2026): 14 dias são várias
 * versões de atraso sem avisar a cada semana.
 */
export const AGY_MAX_AGE_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;
const UPDATE_HINT =
  "Atualizar nesta máquina, fora do horário da edição: `agy update` (docs/antigravity-image.md).";

export interface AgyVersionOptions {
  /** Só `PATH`/`Path` é lido. */
  env?: NodeJS.ProcessEnv;
  /** HOME real (não o isolado): é onde ficam os logs e o estado do atualizador. */
  home?: string;
  now?: number;
  platform?: NodeJS.Platform;
}

/** mtime do binário `agy` achado no PATH (segue link simbólico). `null` se não achar. */
function agyBinaryMtimeMs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): number | null {
  const names = platform === "win32" ? ["agy.exe", "agy.cmd"] : ["agy"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      try {
        const stat = statSync(join(dir, name));
        if (stat.isFile()) return stat.mtimeMs;
      } catch {
        // não está neste diretório
      }
    }
  }
  return null;
}

/**
 * Versão registrada no log mais novo do HOME real. Só vale log iniciado depois
 * da instalação do binário atual: um anterior é de outra versão. O início vem do
 * nome (`cli-AAAAMMDD_HHMMSS.log`, hora local).
 */
function agyLogVersion(home: string, binaryMtimeMs: number): string | undefined {
  try {
    const dir = join(home, ".gemini", "antigravity-cli", "log");
    const logs = readdirSync(dir).filter((n) => /^cli-\d{8}_\d{6}\.log$/.test(n)).sort().reverse();
    for (const name of logs) {
      const [y, mo, d, h, mi, s] = name.match(/^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})/)!.slice(1).map(Number);
      // O nome não tem milissegundos.
      if (new Date(y, mo - 1, d, h, mi, s).getTime() < Math.floor(binaryMtimeMs / 1000) * 1000) return undefined;
      // Só o número da versão sai do arquivo; o resto do log não é repassado.
      const found = readFileSync(join(dir, name), "utf8").match(/Language server version: (\d+\.\d+\.\d+)/);
      if (found) return found[1];
    }
  } catch {
    // sem logs legíveis: versão desconhecida
  }
  return undefined;
}

/** Última vez que o atualizador respondeu "já é a última versão". */
function agyConfirmedLatestMs(home: string): number | null {
  try {
    const file = join(home, ".gemini", "antigravity-cli", "updater", "update_status.json");
    const status = JSON.parse(readFileSync(file, "utf8")) as { success?: unknown; message?: unknown };
    return status.success === true && /latest version/i.test(String(status.message)) ? statSync(file).mtimeMs : null;
  } catch {
    return null;
  }
}

/** Texto do aviso, ou `null` quando o `agy` está dentro do prazo. Nunca lança. */
export function agyVersionNotice(opts: AgyVersionOptions = {}): string | null {
  try {
    const home = opts.home ?? homedir();
    const now = opts.now ?? Date.now();
    const mtime = agyBinaryMtimeMs(opts.env ?? process.env, opts.platform ?? process.platform);
    if (mtime === null) {
      return `Não deu para verificar a idade do agy (binário não encontrado no PATH). ${UPDATE_HINT}`;
    }
    const current = Math.max(mtime, agyConfirmedLatestMs(home) ?? 0);
    if (now - current <= AGY_MAX_AGE_DAYS * DAY_MS) return null;
    const version = agyLogVersion(home, mtime);
    const days = (since: number) => Math.floor((now - since) / DAY_MS);
    return (
      `agy ${version ?? "(versão não identificada)"} instalado há ${days(mtime)} dias, ` +
      `sem atualização nem confirmação de versão há ${days(current)} (limite: ${AGY_MAX_AGE_DAYS}). ${UPDATE_HINT}`
    );
  } catch (error) {
    return `Não deu para verificar a idade do agy (${(error as Error).message}). ${UPDATE_HINT}`;
  }
}

/**
 * Versão já conhecida por arquivo local, para o log de fallback. Na suíte, sem
 * `home` injetado, o perfil real não é lido.
 */
export function knownAgyVersion(opts: AgyVersionOptions = {}): string | undefined {
  if (!opts.home && isTestSuite()) return undefined;
  const mtime = agyBinaryMtimeMs(opts.env ?? process.env, opts.platform ?? process.platform);
  return mtime === null ? undefined : agyLogVersion(opts.home ?? homedir(), mtime);
}
