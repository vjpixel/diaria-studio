/**
 * script-usage.ts (#16535) — registra quais scripts rodam em cada máquina, para
 * decidir depois o que apagar. Chamado por `isMainModule` (`cli-args.ts`).
 *
 * Um registro por script, origem e dia (UTC): caminho relativo ao repo, data e
 * hora, máquina e origem. Nunca argumentos, env ou caminho de fora do repo.
 *
 * O dia corrente fica SÓ em disco local, um arquivo por registro em
 * `.git/diaria-script-usage/{dia}/`. Dia fechado é publicado uma vez em
 * `data/script-usage/{máquina}/{dia}.jsonl`, por temporário `*.tmp` (excluído
 * dos filtros do bisync) e hard link, que não sobrescreve: arquivo que cresce em
 * `data/` aborta o `rclone bisync` (#13614). Publicado, nunca é reescrito; o
 * registro local só é apagado depois de publicado. Tentativa de publicação: no
 * máximo uma por hora.
 *
 * Nunca lança, nunca escreve em stdout/stderr. Não grava em teste, em CI, sem
 * `data/`, sem escrita em `.git`, nem fora do checkout principal (worktree
 * vinculado: `.git` é arquivo, e execução de quem está implementando não conta).
 *
 * Leitura do registro: `scripts/report-script-usage.ts`.
 * Este módulo não pode importar `cli-args.ts` (ciclo) nem nada pesado.
 */
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type ScriptUsageOrigin = "claude-code" | "systemd" | "terminal";

export interface ScriptUsageRecord {
  script: string;
  ts: string;
  machine: string;
  origin: ScriptUsageOrigin;
}

export interface ScriptUsageOptions {
  env?: NodeJS.ProcessEnv;
  execArgv?: readonly string[];
  /** Raiz do checkout; default: a deste arquivo. */
  root?: string;
  host?: string;
  now?: Date;
}

const PUBLISH_RETRY_MS = 60 * 60 * 1000;
const DAY_DIR_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Teste (suíte ou `node --test`) ou CI: nada é gravado. */
export function isUnrecordedContext(env: NodeJS.ProcessEnv, execArgv: readonly string[] = []): boolean {
  const on = (v: string | undefined) => Boolean(v) && v !== "0" && v !== "false";
  return (
    on(env.CI) ||
    on(env.GITHUB_ACTIONS) ||
    env.DIARIA_TEST_SUITE === "1" ||
    Boolean(env.NODE_TEST_CONTEXT) ||
    execArgv.includes("--test")
  );
}

/**
 * Sessão do Claude Code (inclusive a aberta por uma task), task do systemd ou o
 * resto ("terminal": shell, cron, Agendador do Windows). Shell de desktop também
 * herda `INVOCATION_ID`; o que o separa de uma unit é ter `TERM`.
 */
export function scriptUsageOrigin(env: NodeJS.ProcessEnv): ScriptUsageOrigin {
  if (env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID) return "claude-code";
  if (env.INVOCATION_ID && !env.TERM) return "systemd";
  return "terminal";
}

/** Hostname como nome de pasta seguro, também no Windows. */
export function scriptUsageMachine(host: string): string {
  const name = host.toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 64) || "unknown";
  return /^(con|prn|aux|nul|com\d|lpt\d)$/.test(name) ? `m-${name}` : name;
}

export function recordScriptUsage(moduleUrl: string, options: ScriptUsageOptions = {}): void {
  try {
    const env = options.env ?? process.env;
    if (isUnrecordedContext(env, options.execArgv ?? process.execArgv)) return;

    const root = options.root ?? resolve(fileURLToPath(import.meta.url), "..", "..", "..");
    const rel = relative(root, fileURLToPath(moduleUrl));
    if (!rel || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return;
    const script = rel.split(sep).join("/");
    if (script.split("/").includes("node_modules")) return;

    const now = options.now ?? new Date();
    const ts = now.toISOString();
    const day = ts.slice(0, 10);
    const origin = scriptUsageOrigin(env);
    const machine = scriptUsageMachine(options.host ?? hostname());
    const localRoot = join(root, ".git", "diaria-script-usage");
    // O próprio registro do dia é o marcador da dedupe. Codificação sem colisão
    // (`a/b.ts` e `a_b.ts` têm nomes distintos).
    const entry = join(localRoot, day, `${origin}--${encodeURIComponent(script)}`);
    const dataDir = join(root, "data");

    if (!existsSync(entry)) {
      // Só o checkout principal (`.git` diretório) com `data/` já montado.
      if (!statSync(join(root, ".git")).isDirectory()) return;
      if (!statSync(dataDir).isDirectory()) return;
      mkdirSync(join(localRoot, day), { recursive: true });
      const record: ScriptUsageRecord = { script, ts, machine, origin };
      writeAtomic(entry, `${JSON.stringify(record)}\n`);
    }
    publishClosedDays(localRoot, dataDir, machine, now);
  } catch {
    // Registro de uso nunca interfere no script.
  }
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** Publica os dias anteriores a hoje; no máximo uma tentativa por hora. */
function publishClosedDays(localRoot: string, dataDir: string, machine: string, now: Date): void {
  // Raiz que é link apontaria a leitura e a remoção para fora do registro.
  if (!lstatSync(localRoot).isDirectory()) return;
  const stamp = join(localRoot, "last-publish-attempt");
  const ts = now.toISOString();
  let last = "";
  try {
    last = readFileSync(stamp, "utf8");
  } catch {
    // nunca tentou
  }
  if (last.slice(0, 10) === ts.slice(0, 10) && now.getTime() - Date.parse(last) < PUBLISH_RETRY_MS) return;
  writeFileSync(stamp, ts); // sem escrita em `.git`, lança aqui e `data/` fica intocado

  for (const dir of readdirSync(localRoot, { withFileTypes: true })) {
    if (!dir.isDirectory() || !DAY_DIR_RE.test(dir.name) || dir.name >= ts.slice(0, 10)) continue;
    try {
      publishDay(join(localRoot, dir.name), dir.name, dataDir, machine);
    } catch {
      // o dia local fica; a próxima tentativa é daqui a uma hora
    }
  }
}

/**
 * A linha refeita só com os quatro campos, ou `null` se não é um registro: o
 * que não valida não chega a `data/`.
 */
function normalizeRecord(line: string): string | null {
  try {
    const { script, ts, machine, origin } = JSON.parse(line);
    const valid =
      typeof script === "string" &&
      script !== "" &&
      !isAbsolute(script) &&
      !script.split(/[\\/]/).includes("..") &&
      typeof ts === "string" &&
      new Date(ts).toISOString() === ts &&
      typeof machine === "string" &&
      scriptUsageMachine(machine) === machine &&
      ["claude-code", "systemd", "terminal"].includes(origin);
    return valid ? JSON.stringify({ script, ts, machine, origin }) : null;
  } catch {
    return null;
  }
}

/**
 * Publica um dia fechado e só então apaga os arquivos lidos e publicados. O que
 * sobrar (registro tardio, linha inválida) mantém a pasta.
 */
function publishDay(src: string, day: string, dataDir: string, machine: string): void {
  const lines: string[] = [];
  const read: string[] = [];
  for (const name of readdirSync(src).sort()) {
    if (name.endsWith(".tmp")) continue;
    const raw = readFileSync(join(src, name), "utf8").split("\n").filter(Boolean);
    const valid = raw.map(normalizeRecord).filter((line): line is string => line !== null);
    lines.push(...valid);
    if (valid.length === raw.length) read.push(name);
  }

  if (lines.length > 0) {
    if (!statSync(dataDir).isDirectory()) return;
    const dir = join(dataDir, "script-usage", machine);
    mkdirSync(dir, { recursive: true });
    const content = `${lines.join("\n")}\n`;
    // O segundo nome é para outro checkout ou registro tardio: sem reescrever.
    const published = [`${day}.jsonl`, `${day}-${shortHash(content)}.jsonl`].some((name) => {
      const dest = join(dir, name);
      if (createExclusive(dest, content)) return true;
      const have = new Set(readFileSync(dest, "utf8").split("\n"));
      return lines.every((line) => have.has(line));
    });
    if (!published) return;
  }
  for (const name of read) rmSync(join(src, name), { force: true });
  rmdirSync(src); // sem recursão: falha se sobrou algo
}

/** Cria `dest` com o conteúdo inteiro; `false` se já existe (nunca sobrescreve). */
function createExclusive(dest: string, content: string): boolean {
  if (existsSync(dest)) return false;
  const tmp = `${dest}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, content);
    try {
      linkSync(tmp, dest);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      writeExclusive(dest, content); // sistema de arquivos sem hard link
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function writeExclusive(dest: string, content: string): void {
  try {
    writeFileSync(dest, content, { flag: "wx" });
  } catch (error) {
    // Escrita pela metade sai; o arquivo de outro processo fica.
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") rmSync(dest, { force: true });
    throw error;
  }
}

/** FNV-1a: só distingue nomes, sem carregar `node:crypto`. */
function shortHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}
