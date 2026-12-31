/**
 * #18046: o gerador de imagem do `agy` lê os caminhos de `ImagePaths` mesmo com
 * `read_file` negado, inclusive chamado por subagente. Duas camadas para o
 * agente do projeto: um hook no HOME isolado nega `generate_image` (hook que
 * quebra no `agy` LIBERA a ação), e o registro das conversas é conferido depois.
 */
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { agyBrainDir, isWithinDirs, KNOWN_IMAGE_ARGS, localPath, scanGeneratorLog } from "./agy-generator-log.js";

/**
 * Hook global do `agy` (`~/.gemini/config/hooks.json`,
 * https://antigravity.google/docs/cli/hooks). Negação medida em subagente no Linux
 * (agy 1.6.5) e no Windows (agy 1.6.7); hook que sai com erro libera a chamada no
 * Windows (docs/antigravity-edicao.md). Só para HOME descartável.
 *
 * No Windows o hook passa por `cmd.exe`, que com o comando iniciado por aspas e
 * com mais de duas delas tira a primeira e a última: por isso `node` do PATH sem
 * aspas na frente. O caminho vai absoluto porque o cwd de hook global não é
 * documentado.
 */
export function denyImageGenerator(home: string, platform: NodeJS.Platform = process.platform): void {
  const dir = join(home, ".gemini", "config");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "deny-generate-image.mjs");
  writeFileSync(script, `import { readFileSync } from "node:fs";\n// consome o evento (sair antes de ler pode derrubar o hook); nenhum erro pode impedir o deny: hook que quebra libera\ntry { readFileSync(0); } catch {}\nconsole.log(JSON.stringify({ decision: "deny", reason: "generate_image não é permitido neste agente" }));\n`);
  const command = platform === "win32"
    ? `node ${/[\s&()^|<>,;=]/.test(script) ? `"${script}"` : script}`
    : `"${process.execPath}" "${script}"`;
  const hook = { type: "command", command, timeout: 30 };
  writeFileSync(join(dir, "hooks.json"), JSON.stringify({ "diaria-no-image": { PreToolUse: [{ matcher: "generate_image", hooks: [hook] }] } }));
}

export interface GeneratorCheck {
  /** Nomes (sem a pasta) dos arquivos de fora que o gerador recebeu. */
  foreign: string[];
  /** Por que o registro não pôde ser conferido por inteiro. */
  unverified?: string;
}

/** Texto de cada problema de `scanGeneratorLog`; `logs_dir_without_file` não vira aviso. */
const PROBLEM_TEXT: Record<string, string> = {
  brain_missing: "registro ausente",
  conversation_without_log: "conversa sem registro",
  unreadable: "registro ilegível",
  empty: "registro vazio",
  bad_line: "registro com linha ilegível",
};

/** Como em `antigravity-image.js`, mas aqui o normal é não haver chamada nenhuma. */
function scanLogs(home: string): { problem?: string; args: unknown[] } {
  const { args, problems, lines } = scanGeneratorLog(home);
  const texts = [...problems].flatMap((p) => PROBLEM_TEXT[p] ?? []);
  if (!lines && !texts.length) texts.push("registro ausente");
  return { problem: texts.join("; ") || undefined, args };
}

type Realpath = (p: string) => string;

/** Relativo vale contra o `cwd` e só se o arquivo existir (`~/x` e `%VAR%\x` não passam). */
function isInside(file: unknown, cwd: string, dirs: readonly string[], realpath: Realpath): boolean {
  const p = localPath(file);
  if (typeof p !== "string") return false;
  const relativeName = !isAbsolute(p);
  return isWithinDirs(relativeName ? resolve(cwd, p) : p, dirs, { missingOk: !relativeName, realpath });
}

/** Permitido: a pasta de trabalho (cópias de `--image`) e o que a própria execução gravou no `brain/`. */
export function checkGeneratorCalls(home: string, cwd: string, realpath: Realpath = realpathSync.native): GeneratorCheck {
  const brain = agyBrainDir(home);
  try {
    const { problem, args } = scanLogs(home);
    const foreign: string[] = [];
    let unknown = false;
    for (const a of args) {
      if (!a || typeof a !== "object" || Array.isArray(a)) { unknown = true; continue; }
      if (Object.keys(a).some((k) => !KNOWN_IMAGE_ARGS.includes(k)) || !("ImagePaths" in a || "Prompt" in a)) unknown = true;
      for (const f of [(a as { ImagePaths?: unknown }).ImagePaths ?? []].flat()) {
        if (f !== "" && !isInside(f, cwd, [cwd, brain], realpath)) foreign.push(typeof f === "string" ? basename(f) : typeof f);
      }
    }
    const reasons = [problem, unknown ? "argumentos de generate_image em formato novo" : undefined].filter(Boolean);
    return { foreign, unverified: reasons.join("; ") || undefined };
  } catch (e) {
    return { foreign: [], unverified: `falha ao conferir: ${(e as Error).message}` };
  }
}
