/**
 * #16779: todo `npx tsx scripts/X.ts` citado em prompt existe, e cada `--flag`
 * do comando aparece no código do script (ou no que ele importa). Não cobre
 * flag obrigatória ausente; os casos da issue têm asserção própria.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SCOPE = [".claude/agents", ".claude/skills", "hermes/skills", "context"];
/** Scripts que repassam o argv: as flags podem viver no alvo. */
const FORWARDS: Record<string, string> = { "scripts/video-montagem-job.ts": "scripts/video-montagem.ts" };

interface Command {
  where: string;
  script: string;
  flags: string[];
}

function commandsIn(file: string, md: string): Command[] {
  const lines = md.replace(/\r/g, "").split("\n");
  const out: Command[] = [];
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let joined = lines[i];
    while (/\\\s*$/.test(joined) && i + 1 < lines.length) joined = joined.replace(/\\\s*$/, " ") + lines[++i];
    for (const m of joined.matchAll(/npx tsx (scripts\/[\w./-]+\.ts)([^`\n]*)/g)) {
      const args = m[2].replace(/"[^"]*"|'[^']*'/g, " Q ").split(/\s&&\s|\s\|\s|;\s|\s#\s/)[0];
      out.push({
        where: `${file}:${start + 1}`,
        script: m[1],
        flags: [...args.matchAll(/(?<![\w-])--([a-z][a-z0-9-]*)/g)].map((f) => f[1]),
      });
    }
  }
  return out;
}

const own = new Map<string, { code: string; imports: string[] }>();
function load(path: string) {
  let entry = own.get(path);
  if (!entry) {
    const raw = existsSync(path) ? readFileSync(path, "utf8") : "";
    const code = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/.*$/gm, "$1");
    const imports = [...code.matchAll(/(?:from\s+|import\(\s*)["'](\.[^"']+)["']/g)].map((m) => resolve(dirname(path), m[1]));
    entry = { code, imports };
    own.set(path, entry);
  }
  return entry;
}

const closures = new Map<string, string>();
function source(script: string): string {
  let text = closures.get(script);
  if (text === undefined) {
    const seen = new Set<string>();
    const queue = [join(ROOT, script)];
    text = "";
    while (queue.length) {
      const path = queue.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const { code, imports } = load(path);
      text += code;
      queue.push(...imports);
    }
    closures.set(script, text);
  }
  return text;
}

function knows(script: string, flag: string): boolean {
  const src = source(script) + (FORWARDS[script] ? source(FORWARDS[script]) : "");
  const has = (name: string) =>
    new RegExp(`--${name}(?![\\w-])|["'\`]${name}["'\`=]|(values|flags|args|opts|argv)\\??\\.${name}\\b`).test(src);
  return has(flag) || (flag.endsWith("-file") && has(flag.slice(0, -"-file".length)));
}

const commands = SCOPE.flatMap((dir) =>
  readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".md"))
    .flatMap((f) => {
      const file = `${dir}/${f.replace(/\\/g, "/")}`;
      return commandsIn(file, readFileSync(join(ROOT, file), "utf8"));
    }),
);

describe("comandos dos prompts batem com scripts/ (#16779)", () => {
  it("todo script citado existe", () => {
    assert.ok(commands.length > 500, `só ${commands.length} comandos encontrados`);
    const missing = commands.filter((c) => !existsSync(join(ROOT, c.script))).map((c) => `${c.where} ${c.script}`);
    assert.deepEqual(missing, []);
  });

  it("toda flag citada aparece no código do script", () => {
    const unknown = commands
      .filter((c) => existsSync(join(ROOT, c.script)))
      .flatMap((c) => c.flags.filter((f) => !knows(c.script, f)).map((f) => `${c.where} ${c.script} --${f}`));
    assert.deepEqual(unknown, []);
  });

  it("fallback da Etapa 1 passa as flags obrigatórias do 1s e do 1t", () => {
    const file = ".claude/agents/orchestrator-stage-1-fallback.md";
    const cmds = commandsIn(file, readFileSync(join(ROOT, file), "utf8"));
    const of = (script: string) => cmds.find((c) => c.script === script)!.flags;
    assert.ok(of("scripts/finalize-stage1.ts").includes("categorized"));
    assert.ok(of("scripts/stage-1-run.ts").includes("fallback-scored-json"));
    assert.ok(of("scripts/render-categorized-md.ts").includes("in"));
    assert.ok(of("scripts/validate-stage-1-output.ts").includes("edition"));
    assert.ok(of("scripts/check-invariants.ts").includes("rule"));
  });

  it("todo --check citado do lint-newsletter-md existe", () => {
    const code = readFileSync(join(ROOT, "scripts/lint-newsletter-md.ts"), "utf8");
    const map = code.match(/const CHECK_HANDLERS\b[\s\S]*?\n\};/)![0];
    const known = new Set([...map.matchAll(/^\s*"([a-z0-9-]+)":/gm)].map((m) => m[1]));
    const cited = SCOPE.flatMap((dir) =>
      readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".md"))
        .flatMap((f) => {
          const md = readFileSync(join(ROOT, dir, f), "utf8");
          return [...md.matchAll(/lint-newsletter-md\.ts[^`\n]*?--check[ =]([a-z0-9-]+)/g)].map((m) => m[1]);
        }),
    );
    assert.ok(cited.length > 10, `só ${cited.length} --check encontrados`);
    assert.deepEqual(cited.filter((c) => !known.has(c)), []);
  });
});
