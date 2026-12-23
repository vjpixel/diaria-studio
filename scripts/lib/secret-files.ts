/**
 * secret-files.ts (#16377) — onde moram os arquivos de credencial OAuth.
 *
 * Eles saíram de `data/` (pasta sincronizada pelo Drive) para
 * `~/.config/diaria/`, um por máquina. LEITURA DE COMPATIBILIDADE: enquanto o
 * arquivo não for movido, o caminho antigo `{repo}/data/{nome}` segue valendo,
 * para nenhuma máquina quebrar no merge.
 *
 * Ordem: `~/.config/diaria/{nome}`, se existir; senão `data/{nome}`, se
 * existir; senão o caminho novo (onde criar e o que citar no erro). Com os
 * dois presentes e o de `data/` mais novo, avisa uma vez no stderr (edição no
 * caminho antigo não tem efeito).
 *
 * O diretório novo só é consultado quando `root` é o próprio repo (ou com o
 * override `DIARIA_SECRETS_DIR`): um `root` de fixture nunca pode alcançar a
 * credencial real da máquina (mesma classe do #4344).
 *
 * `.claude/hooks/notify-continuo-askuserquestion.mjs` duplica esta resolução
 * (hook self-contained); a paridade é travada por `test/secret-files-16377.test.ts`.
 */
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Override do diretório de credenciais. Só testes setam. */
export const SECRETS_DIR_OVERRIDE_ENV = "DIARIA_SECRETS_DIR";

export const GOOGLE_CREDENTIALS_FILE = ".credentials.json";
export const FB_CREDENTIALS_FILE = ".fb-credentials.json";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export function secretsDir(): string {
  return process.env[SECRETS_DIR_OVERRIDE_ENV] || join(homedir(), ".config", "diaria");
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
  return norm(a) === norm(b);
}

const warnedStale = new Set<string>();

function warnIfLegacyNewer(current: string, legacy: string): void {
  if (warnedStale.has(legacy)) return;
  try {
    if (statSync(legacy).mtimeMs <= statSync(current).mtimeMs) return;
  } catch {
    return; // sem o antigo (caso normal) ou sem stat: nada a comparar
  }
  warnedStale.add(legacy);
  console.warn(
    `aviso: ${legacy} é mais novo que ${current}, mas só o segundo é lido (#16377). ` +
      "Se a mudança recente é a que vale, copie o arquivo para o caminho novo.",
  );
}

export function resolveSecretFile(
  name: string,
  root: string = REPO_ROOT,
  exists: (path: string) => boolean = existsSync,
): string {
  const legacy = resolve(root, "data", name);
  if (!process.env[SECRETS_DIR_OVERRIDE_ENV] && !sameDir(root, REPO_ROOT)) return legacy;
  const current = join(secretsDir(), name);
  if (exists(current)) {
    warnIfLegacyNewer(current, legacy);
    return current;
  }
  return exists(legacy) ? legacy : current;
}
