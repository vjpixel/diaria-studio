/**
 * script-usage.ts (#16535) — registra quais scripts rodam em cada máquina, para
 * decidir depois o que apagar. Chamado por `isMainModule` (`cli-args.ts`).
 *
 * Grava uma linha por script, origem e dia (UTC) em
 * `data/script-usage/{máquina}.jsonl`: caminho relativo ao repo, data e hora,
 * máquina e origem. Nunca argumentos, env ou caminho de fora do repo.
 *
 * Nunca lança, nunca escreve em stdout/stderr. Não grava em teste, em CI, sem
 * `data/`, nem fora do checkout principal (worktree vinculado: `.git` é
 * arquivo, e execução de quem está implementando não conta como uso).
 *
 * A dedupe não lê o `.jsonl`: um arquivo marcador em
 * `.git/diaria-script-usage/{dia}/` (local, fora do Drive). Repetição no mesmo
 * dia custa um `stat` e não toca em `data/`.
 *
 * Leitura do registro: `scripts/report-script-usage.ts`.
 * Este módulo não pode importar `cli-args.ts` (ciclo) nem nada pesado.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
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

/** Hostname como nome de arquivo seguro, também no Windows. */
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

    const ts = (options.now ?? new Date()).toISOString();
    const day = ts.slice(0, 10);
    const origin = scriptUsageOrigin(env);
    const seenRoot = join(root, ".git", "diaria-script-usage");
    // Codificação sem colisão (`a/b.ts` e `a_b.ts` têm marcadores distintos).
    const marker = join(seenRoot, day, `${origin}--${encodeURIComponent(script)}`);
    if (existsSync(marker)) return;

    // Só o checkout principal (`.git` diretório) com `data/` já montado: nem
    // `data/` nem `.git` são criados aqui.
    if (!statSync(join(root, ".git")).isDirectory()) return;
    const dataDir = join(root, "data");
    if (!statSync(dataDir).isDirectory()) return;

    const machine = scriptUsageMachine(options.host ?? hostname());
    const record: ScriptUsageRecord = { script, ts, machine, origin };
    const usageDir = join(dataDir, "script-usage");
    mkdirSync(usageDir, { recursive: true });
    // Uma chamada só, em modo append: linha curta não se intercala.
    appendFileSync(join(usageDir, `${machine}.jsonl`), `${JSON.stringify(record)}\n`);

    // Marcador só DEPOIS da linha: falha de escrita não perde o dia. Preço: duas
    // primeiras execuções simultâneas podem gravar duas linhas iguais (o
    // relatório conta uma).
    if (mkdirSync(join(seenRoot, day), { recursive: true })) pruneOldDays(seenRoot, day);
    writeFileSync(marker, "");
  } catch {
    // Registro de uso nunca interfere no script.
  }
}

/** Uma vez por dia, na criação do diretório do dia. Só apaga pastas `AAAA-MM-DD`. */
function pruneOldDays(seenRoot: string, today: string): void {
  for (const entry of readdirSync(seenRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(entry.name) || entry.name >= today) continue;
    rmSync(join(seenRoot, entry.name), { recursive: true, force: true });
  }
}
