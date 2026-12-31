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
 */
export function denyImageGenerator(home: string): void {
  const dir = join(home, ".gemini", "config");
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "deny-generate-image.mjs");
  writeFileSync(script, `import { readFileSync } from "node:fs";\nreadFileSync(0); // consome o evento: sair antes de ler pode derrubar o hook, e aí ele libera\nconsole.log(JSON.stringify({ decision: "deny", reason: "generate_image não é permitido neste agente" }));\n`);
  const hook = { type: "command", command: `"${process.execPath}" "${script}"`, timeout: 30 };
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
 * Mesma leitura de `readGeneratorImagePaths` (`antigravity-image.js`, que `lib/` não
 * pode importar, #14001), mas aqui o normal é não haver chamada nenhuma.
 */
function scanLogs(brain: string): { problem?: string; args: unknown[] } {
  let problem: string | undefined;
  let lines = 0;
  const args: unknown[] = [];
  let dirs: string[] = [];
  try { dirs = readdirSync(brain); } catch { return { problem: "registro ausente", args }; }
  for (const dir of dirs) {
    const file = join(brain, dir, ".system_generated", "logs", "transcript_full.jsonl");
    if (!existsSync(file)) {
      if (CONVERSATION_ID.test(dir)) problem = "conversa sem registro";
      continue;
    }
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { problem = "registro ilegível"; continue; }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { tool_calls?: { name?: string; args?: unknown }[] };
        if (Array.isArray(entry?.tool_calls)) {
          for (const call of entry.tool_calls) if (call?.name === "generate_image") args.push(call.args);
        }
        lines++;
      } catch { problem = "registro com linha ilegível"; }
    }
  }
  return { problem: problem ?? (lines ? undefined : "registro ausente"), args };
}

/** Forma literal e resolvida: link que aponta para fora não passa. */
function forms(p: string): string[] {
  const out = [resolve(p)];
  try { out.push(realpathSync.native(p)); } catch { /* arquivo já não existe */ }
  return out;
}

function isInside(file: unknown, dirs: readonly string[]): boolean {
  let p = file;
  if (typeof p === "string" && /^file:/i.test(p)) {
    try { p = fileURLToPath(p); } catch { return false; }
  }
  if (typeof p !== "string" || !isAbsolute(p)) return false;
  const roots = dirs.flatMap(forms);
  return forms(p).every((form) => roots.some((root) => {
    const rel = relative(root, form);
    return rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
  }));
}

/** Permitido: a pasta de trabalho (cópias de `--image`) e o que a própria execução gravou no `brain/`. */
export function checkGeneratorCalls(home: string, cwd: string): GeneratorCheck {
  const brain = join(home, ".gemini", "antigravity-cli", "brain");
  try {
    const { problem, args } = scanLogs(brain);
    const foreign: string[] = [];
    let unknown = false;
    for (const a of args) {
      if (!a || typeof a !== "object" || Array.isArray(a)) { unknown = true; continue; }
      if (Object.keys(a).some((k) => !KNOWN_IMAGE_ARGS.includes(k))) unknown = true;
      for (const f of [(a as { ImagePaths?: unknown }).ImagePaths ?? []].flat()) {
        if (f !== "" && !isInside(f, [cwd, brain])) foreign.push(typeof f === "string" ? basename(f) : typeof f);
      }
    }
    return { foreign, unverified: problem ?? (unknown ? "argumentos de generate_image em formato novo" : undefined) };
  } catch (e) {
    return { foreign: [], unverified: `falha ao conferir: ${(e as Error).message}` };
  }
}
