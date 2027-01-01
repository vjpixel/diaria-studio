/**
 * scripts/lib/scripts-sem-chamador.ts (#16522)
 *
 * Estende o corpus de `guard-never-invoked.ts` (#7137) pra TODO `scripts/**`:
 * quais scripts nenhum chamador alcança. Consumido pelo relatório mensal
 * (`scripts/dead-code-report.ts`); nunca bloqueia PR.
 *
 * Difere do guard num ponto: aqui CÓDIGO conta como chamador, então não dá
 * pra olhar só referência direta (dois scripts mortos que se importam
 * pareceriam vivos). É um grafo de alcance: parte das superfícies externas
 * (skill, agent, hook, workflow, unit do systemd, `package.json`, doc de
 * operação, `hermes/`, workers, agenda de tasks) e segue as referências de
 * script em script. Teste (`*.test.*`, inclusive dentro de `scripts/`) não é
 * candidato nem superfície. O que só se alcança por um documento de `docs/` sai
 * à parte, em `soDocs`.
 *
 * Em código TS/JS só LITERAL de string conta (import é um literal), via AST:
 * comentário e docstring não armam ninguém (mesma razão do #7137).
 *
 * Exceções declaradas no cabeçalho do script: `@uso-manual: <motivo>`,
 * `@one-off-validity` permanente ou ainda no prazo (#17321; vencido volta a
 * ser candidato, em qualquer prefixo de nome) e `@guard-de-teste: <motivo>`
 * (#18209: guard que só a suíte roda; vale apenas se um `test/**\/*.test.ts`
 * importa o arquivo, senão segue candidato).
 *
 * Nome montado em runtime (`publish-${canal}.ts`, `$canal.sh`, `{canal}` em
 * doc): o script que só casa com o molde sai em `dinamicos` (chamador dinâmico
 * possível), não em `semChamador`.
 *
 * Limites: concatenação (`"publish-" + canal + ".ts"`) não é vista, e um
 * basename citado sem diretório marca todos os homônimos como alcançados.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import * as ts from "typescript/ast";
import { parseSource } from "./ts-ast.ts";
import { KNOWN_INDIRECT_INVOCATIONS, listPrimaryCorpusFiles } from "./guard-never-invoked.ts";
import { checkOneOffScriptValidity, isExpiredMarker } from "./one-off-script-validity.ts";

const SCRIPT_EXT = /\.(ts|mts|mjs|js|cjs|sh|py|ps1)$/;
const DECLARATION_FILE = /\.d\.[mc]?ts$/;
const JS_EXT = /\.(ts|mts|mjs|js|cjs)$/;
const TEST_FILE = /\.test\.\w+$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "test", "__pycache__", "dist", ".wrangler"]);

/** Superfícies além do corpus do guard: diretórios varridos por inteiro e
 * arquivos avulsos, relativos à raiz. */
const SURFACE_DIRS = [".claude/skills", ".claude/agents", ".claude/hooks", ".github", "hermes", "infra", "workers", "context", "docs"];
const SURFACE_FILES = ["CLAUDE.md", "README.md", "package.json", ".mcp.json", "platform.config.json", ".claude/settings.json"];
/** Histórico cita script morto por definição — não conta como chamador. */
const HISTORICAL_DOC = /^docs\/(archive\/|.*historic)|^docs\/README\.md$/;

/** No começo da linha de comentário e com motivo: menção em prosa ao marcador
 * (como a deste arquivo) não declara nada. */
const USO_MANUAL = /^[ \t]*(?:\/\*\*?|\*|\/\/|#)?[ \t]*@uso-manual:[ \t]*(?!\*\/)\S/m;

const GUARD_DE_TESTE = /^[ \t]*(?:\/\*\*?|\*|\/\/|#)?[ \t]*@guard-de-teste:[ \t]*(?!\*\/)\S/m;

/** No máximo 1 espaço depois do `*`/`//`/`#`: exemplo indentado no cabeçalho
 * não é declaração (#17336). */
const VALIDITY_LINE = /^[ \t]*(?:(?:\/\*\*?|\*|\/\/|#)[ \t]?)?@one-off-validity:.*$/m;

function walk(root: string, rel: string): string[] {
  const dir = join(root, rel);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) out.push(...walk(root, child));
    } else if (e.isFile() && !TEST_FILE.test(e.name)) out.push(child);
  }
  return out;
}

/** Cabeçalho = os comentários antes do 1º código (e, em .py/.ps1, a docstring
 * ou o bloco `<# #>` do topo). */
export function headerOf(relPath: string, source: string): string {
  const src = source.replace(/^﻿/, "").replace(/^#!.*\r?\n/, "");
  if (JS_EXT.test(relPath)) {
    return (ts.getLeadingCommentRanges(src, 0) ?? []).map((r) => src.slice(r.pos, r.end)).join("\n");
  }
  const m = src.match(/^(?:[ \t]*(?:#(?!>)[^\n]*)?\r?\n|<#[\s\S]*?#>\s*|"""[\s\S]*?"""\s*)*/);
  return m ? m[0] : "";
}

export function hasUsoManual(relPath: string, source: string): boolean {
  return USO_MANUAL.test(headerOf(relPath, source));
}

export function hasGuardDeTeste(relPath: string, source: string): boolean {
  return GUARD_DE_TESTE.test(headerOf(relPath, source));
}

/** Alvos dos imports relativos de todos os `test/**\/*.test.ts`. */
function testImports(root: string): Set<string> {
  const dir = join(root, "test");
  const out = new Set<string>();
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (!e.endsWith(".test.ts")) continue;
    const file = posix.join("test", e.replace(/\\/g, "/"));
    const source = readFileSync(join(root, file), "utf8");
    for (const text of referenceTexts(file, source)) {
      if (text.startsWith(".") && !/\s/.test(text)) out.add(posix.join(posix.dirname(file), text));
    }
  }
  return out;
}

export function hasValidOneOffMarker(relPath: string, source: string, now: Date = new Date()): boolean {
  const line = headerOf(relPath, source).match(VALIDITY_LINE)?.[0];
  if (!line) return false;
  const result = checkOneOffScriptValidity(posix.basename(relPath), line, () => true);
  return result.status === "valid" && !isExpiredMarker(result.marker, now);
}

/** Texto onde procurar referência: literais (TS/JS) ou o arquivo sem linhas
 * de comentário (demais). Markdown vai inteiro: ali `#` é título. */
function referenceTexts(relPath: string, source: string): string[] {
  if (JS_EXT.test(relPath)) {
    const out: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLikeNode(node)) out.push(node.text);
      // Template inteiro, com os buracos como `${}`, pro molde de nome.
      if (ts.isTemplateExpression(node)) {
        out.push(node.head.text + node.templateSpans.map((s) => "${}" + s.literal.text).join(""));
      }
      node.forEachChild(visit);
    };
    visit(parseSource(relPath, source));
    return out;
  }
  if (relPath.endsWith(".md")) return [source];
  return [source.replace(/^[ \t]*#.*$/gm, "")];
}

const HOLE = /\$\{[^}]*\}|\{[\w-]+\}|\$\w+/g;
/** Token inteiro primeiro, extensão conferida depois: casar os dois numa regex
 * só volta atrás em texto longo (HTML, base64) e triplicava a varredura. */
const PATH_TOKEN = /(?:[\w./-]|\$\{[^}\s]*\}|\{[\w-]+\}|\$\w+)+/g;

/** Moldes de nome citados no texto. Só vale o que tem parte fixa no nome do
 * arquivo (3+ caracteres): `${nome}.ts` casaria com tudo. */
export function nameTemplates(text: string): RegExp[] {
  const out: RegExp[] = [];
  for (const [raw] of text.matchAll(PATH_TOKEN)) {
    const token = raw.replace(/[./-]+$/, "");
    const base = token.slice(token.lastIndexOf("/") + 1);
    if (!SCRIPT_EXT.test(base) || base.search(HOLE) < 0) continue;
    const stem = base.replace(HOLE, "\u0000").replace(/\.\w+$/, "");
    if (stem.replace(/[\u0000_.-]+$|^[\u0000_.-]+|\u0000/g, "").length < 3) continue;
    const source = base
      .replace(HOLE, "\u0000")
      .replace(/[.*+?^()|[\]\\]/g, "\\$&")
      .replace(/\u0000/g, "[\\w.-]+");
    out.push(new RegExp(`(?:^|/)${source}$`));
  }
  return out;
}

export interface ScriptsSemChamadorReport {
  total: number;
  /** Paths relativos à raiz, ordenados. */
  semChamador: string[];
  /** Alcançados só a partir de um documento de `docs/`. */
  soDocs: string[];
  /** Sem chamador literal, mas o nome casa com um molde montado em runtime. */
  dinamicos: string[];
  usoManual: string[];
  /** Isentos por `@one-off-validity` em vigor (sem `@uso-manual`). */
  oneOffValidity: string[];
  /** Isentos por `@guard-de-teste` com teste que os importa. */
  guardDeTeste: string[];
}

export function findScriptsSemChamador(root: string, now: Date = new Date()): ScriptsSemChamadorReport {
  const allScriptsDir = walk(root, "scripts");
  const scripts = allScriptsDir.filter((f) => SCRIPT_EXT.test(f) && !DECLARATION_FILE.test(f));
  const scriptSet = new Set(scripts);
  const byBasename = new Map<string, string[]>();
  for (const s of scripts) {
    const base = posix.basename(s);
    byBasename.set(base, [...(byBasename.get(base) ?? []), s]);
  }

  const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

  function resolveRefs(from: string, text: string): string[] {
    const found: string[] = [];
    // Import relativo, com ou sem extensão.
    if (text.startsWith(".") && !/\s/.test(text)) {
      const target = posix.join(posix.dirname(from), text);
      for (const c of [target, `${target}.ts`, `${target}/index.ts`, target.replace(/\.js$/, ".ts")]) {
        if (scriptSet.has(c)) found.push(c);
      }
      if (found.length > 0) return found;
    }
    // Caminho ou nome de arquivo citado em qualquer lugar do texto.
    for (const m of text.matchAll(/[\w.\\/-]*[\w-]\.(?:ts|mts|mjs|js|cjs|sh|py|ps1)\b/g)) {
      const token = m[0].replace(/\\+/g, "/").replace(/^(?:\.{0,2}\/)+/, "");
      const candidates = byBasename.get(posix.basename(token)) ?? [];
      if (!token.includes("/")) {
        found.push(...candidates);
        continue;
      }
      const exact = candidates.filter((c) => c === token || c.endsWith(`/${token}`));
      // Prefixo de fora do repo (`$REPO/scripts/x.sh`): casa a partir de `scripts/`.
      const at = token.indexOf("scripts/");
      found.push(...(exact.length > 0 || at < 0 ? exact : candidates.filter((c) => c === token.slice(at))));
    }
    // `scripts/x` sem extensão.
    for (const m of text.matchAll(/\bscripts\/[\w/-]*[\w-](?![\w./-]*\.\w)/g)) {
      for (const ext of [".ts", ".mjs", ".js", ".sh", ".py", ".ps1"]) {
        if (scriptSet.has(m[0] + ext)) found.push(m[0] + ext);
      }
    }
    return found;
  }

  const surfaces = new Set<string>([
    ...SURFACE_DIRS.flatMap((d) => walk(root, d)).filter((f) => !HISTORICAL_DOC.test(f)),
    ...SURFACE_FILES.filter((f) => existsSync(join(root, f))),
    ...listPrimaryCorpusFiles(root)
      .map((f) => posix.normalize(f.slice(root.length + 1).replace(/\\/g, "/")))
      // O guard varre scripts/overnight e edicao-agendada inteiros; aqui eles
      // são candidatos como os outros, só a agenda de tasks é superfície.
      .filter((f) => !f.startsWith("scripts/") || /scheduled-tasks(-table)?\.ts$/.test(f)),
    // Units, docs e páginas que moram dentro de scripts/.
    ...allScriptsDir.filter((f) => /\.(service|timer|md|html|json)$/.test(f) || f.startsWith("scripts/hooks/")),
  ]);

  const usoManual: string[] = [];
  const oneOffValidity: string[] = [];
  const guardDeTeste: string[] = [];
  let importedByTests: Set<string> | undefined;
  const reached = new Set<string>();
  const queue: string[] = [];
  const reach = (s: string): void => {
    if (reached.has(s)) return;
    reached.add(s);
    queue.push(s);
  };

  for (const s of scripts) {
    const source = read(s);
    if (hasUsoManual(s, source)) {
      usoManual.push(s);
      reach(s);
    } else if (hasValidOneOffMarker(s, source, now)) {
      oneOffValidity.push(s);
      reach(s);
    } else if (hasGuardDeTeste(s, source) && (importedByTests ??= testImports(root)).has(s)) {
      guardDeTeste.push(s);
      reach(s);
    } else if (KNOWN_INDIRECT_INVOCATIONS[posix.basename(s).replace(SCRIPT_EXT, "")]) {
      reach(s);
    }
  }
  const templates = new Map<string, RegExp>();
  const scan = (file: string): void => {
    for (const text of referenceTexts(file, read(file))) {
      resolveRefs(file, text).forEach(reach);
      for (const t of nameTemplates(text)) templates.set(t.source, t);
    }
  };
  const drain = (): void => {
    while (queue.length > 0) scan(queue.pop()!);
  };

  const dinamicos: string[] = [];
  const visitSurfaces = (files: string[]): void => {
    for (const file of files) {
      if (scriptSet.has(file)) reach(file);
      else scan(file);
    }
    drain();
    // O que casa com molde conta como possivelmente vivo, junto do que ele usa.
    for (;;) {
      const hits = scripts.filter((s) => !reached.has(s) && [...templates.values()].some((t) => t.test(s)));
      if (hits.length === 0) break;
      dinamicos.push(...hits);
      hits.forEach(reach);
      drain();
    }
  };

  // `docs/` por último: o que só ele alcança não tem chamador de execução.
  const isDoc = (f: string): boolean => f.startsWith("docs/");
  const all = [...surfaces].filter((f) => !TEST_FILE.test(f));
  visitSurfaces(all.filter((f) => !isDoc(f)));
  const semDocs = new Set(reached);
  const antesDosDocs = dinamicos.length;
  visitSurfaces(all.filter(isDoc));
  const porMolde = new Set(dinamicos.slice(antesDosDocs));

  return {
    total: scripts.length,
    semChamador: scripts.filter((s) => !reached.has(s)).sort(),
    soDocs: scripts.filter((s) => reached.has(s) && !semDocs.has(s) && !porMolde.has(s)).sort(),
    dinamicos: dinamicos.sort(),
    usoManual: usoManual.sort(),
    oneOffValidity: oneOffValidity.sort(),
    guardDeTeste: guardDeTeste.sort(),
  };
}
