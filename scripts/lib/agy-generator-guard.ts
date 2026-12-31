/**
 * #18046: o gerador de imagem do `agy` lê os caminhos de `ImagePaths` mesmo com
 * `read_file` negado, inclusive chamado por subagente. Duas camadas para o
 * agente do projeto: um hook no HOME isolado nega `generate_image` (hook que
 * quebra no `agy` LIBERA a ação), e o registro das conversas é conferido depois.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Hook global do `agy` (`~/.gemini/config/hooks.json`,
 * https://antigravity.google/docs/cli/hooks). Negação medida no Linux, agy 1.6.5,
 * também em subagente; no Windows não foi medida. Só para HOME descartável.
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

const CONVERSATION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KNOWN_IMAGE_ARGS = ["AspectRatio", "ImageName", "ImagePaths", "Prompt"];

/**
 * Argumentos de cada `generate_image` em todas as conversas, subagentes inclusive.
 * Mesma leitura de `scanGeneratorCalls` (`antigravity-image.js`, que `lib/` não
 * pode importar, #14001), mas aqui o normal é não haver chamada nenhuma.
 */
function scanLogs(brain: string): { problem?: string; args: unknown[] } {
  const problems = new Set<string>();
  let lines = 0;
  const args: unknown[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(brain); } catch { return { problem: "registro ausente", args }; }
  for (const dir of dirs) {
    const file = join(brain, dir, ".system_generated", "logs", "transcript_full.jsonl");
    if (!existsSync(file)) {
      if (CONVERSATION_ID.test(dir)) problems.add("conversa sem registro");
      continue;
    }
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { problems.add("registro ilegível"); continue; }
    if (!text.trim()) problems.add("registro vazio");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { tool_calls?: { name?: string; args?: unknown }[] };
        if (Array.isArray(entry?.tool_calls)) {
          for (const call of entry.tool_calls) if (call?.name === "generate_image") args.push(call.args);
        }
        lines++;
      } catch { problems.add("registro com linha ilegível"); }
    }
  }
  if (!lines && !problems.size) problems.add("registro ausente");
  return { problem: [...problems].join("; ") || undefined, args };
}

type Realpath = (p: string) => string;

/** Forma literal e resolvida das raízes, que são nossas. */
function forms(p: string, realpath: Realpath): string[] {
  const out = [resolve(p)];
  try { out.push(realpath(p)); } catch { /* pasta já não existe */ }
  return out;
}

const within = (roots: readonly string[], form: string) => roots.some((root) => {
  const rel = relative(root, form);
  return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
});

/**
 * A forma literal é comparada antes de qualquer `realpath`: resolver um caminho
 * de fora (UNC vindo do modelo) faria o nosso processo ir à rede. Relativo vale
 * contra o `cwd` e só se o arquivo existir (`~/x` e `%VAR%\x` não passam).
 */
function isInside(file: unknown, cwd: string, dirs: readonly string[], realpath: Realpath): boolean {
  let p = file;
  if (typeof p === "string" && /^file:/i.test(p)) {
    try { p = fileURLToPath(p); } catch { return false; }
  }
  if (typeof p !== "string") return false;
  const relativeName = !isAbsolute(p);
  const full = relativeName ? resolve(cwd, p) : p;
  const roots = dirs.flatMap((d) => forms(d, realpath));
  if (!within(roots, resolve(full))) return false;
  // Link que aponta para fora não passa.
  try { return within(roots, realpath(full)); } catch { return !relativeName; }
}

/** Permitido: a pasta de trabalho (cópias de `--image`) e o que a própria execução gravou no `brain/`. */
export function checkGeneratorCalls(home: string, cwd: string, realpath: Realpath = realpathSync.native): GeneratorCheck {
  const brain = join(home, ".gemini", "antigravity-cli", "brain");
  try {
    const { problem, args } = scanLogs(brain);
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
